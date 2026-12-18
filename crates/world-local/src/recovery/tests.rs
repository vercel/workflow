use super::*;
use crate::{Codec, Compression, Format};
use tempfile::tempdir;
use workflow_sdk_core::{Effect, RetryingStep, Turn};

fn record(now_ms: u64, jobs: Vec<Job<Payload>>, effects: Vec<Effect<Payload>>) -> Record<Payload> {
    Record {
        turn: Turn { now_ms, jobs },
        effects,
        result: None,
        terminal: None,
    }
}

fn step(id: u32, input: i32) -> Effect<Payload> {
    Effect::Step {
        id,
        name: "next".into(),
        input: input.into(),
    }
}

fn reads() -> (usize, usize) {
    (log::ROWS.replace(0), codec::DECODES.replace(0))
}

#[test]
fn encrypted_cache_rejects_late_saves_and_stale_eviction() -> Result<()> {
    let dir = tempdir()?;
    let open = || -> Result<LocalWorld> {
        let mut world = LocalWorld::open(dir.path())?;
        world.configure(Codec::new(Compression::Zstd, Some(&[9; 32])));
        Ok(world)
    };
    let mut writer = open()?;
    let mut reader = open()?;
    let id = writer.start("cache", 0)?;
    let ms = now()?;
    let cut = writer.commit_checkpoint(&id, 1, &record(ms, vec![], vec![step(0, 0)]))?;
    let image = b"private guest bytes".repeat(2048);
    assert!(reader.load_checkpoint(&id)?.is_none());
    assert!(writer.save_checkpoint(&id, &cut, &image)? < image.len());
    let original = reader.load_checkpoint(&id)?.unwrap();
    assert_eq!(original.position, cut);
    assert_eq!(original.value.node()?, &crate::Node::Bytes(image.clone()));
    let mut wrong = open()?;
    wrong.configure(Codec::new(Compression::None, Some(&[7; 32])));
    assert!(wrong.load_checkpoint(&id).is_err());
    assert!(wrong.save_checkpoint(&id, &cut, b"other").is_err());
    let next = record(
        ms,
        vec![Job::Step {
            id: 0,
            value: 1.into(),
        }],
        vec![step(1, 1)],
    );
    let tip = writer.commit_checkpoint(&id, cut.seq, &next)?;
    assert_eq!(reader.load_checkpoint(&id)?.unwrap().position, cut);
    writer.save_checkpoint(&id, &tip, b"new")?;
    assert!(!reader.evict_checkpoint(&id, &original.generation)?);
    assert!(reader.save_checkpoint(&id, &cut, b"late").is_err());
    let current = reader.load_checkpoint(&id)?.unwrap();
    assert_eq!(current.position, tip);
    assert!(reader.evict_checkpoint(&id, &current.generation)?);
    assert!(writer.load_checkpoint(&id)?.is_none());
    writer.save_checkpoint(&id, &tip, &image)?;
    let cancel = Record {
        terminal: Some(workflow_sdk_core::Terminal::Cancelled),
        ..record(ms, vec![Job::Cancel {}], vec![])
    };
    writer.commit(&id, tip.seq, &cancel)?;
    assert!(reader.load_checkpoint(&id)?.is_none());
    assert!(reader.save_checkpoint(&id, &tip, b"reopened").is_err());
    Ok(())
}

#[test]
fn encrypted_restart_reads_one_marker_plus_the_suffix() -> Result<()> {
    let dir = tempdir()?;
    let open = || -> Result<LocalWorld> {
        let mut world = LocalWorld::open(dir.path())?;
        world.configure(Codec::new(Compression::Zstd, Some(&[3; 32])).with_format(Format::Cbor));
        Ok(world)
    };
    let mut world = open()?;
    let id = world.start("sequence", 0)?;
    let ms = now()?;
    let mut cursor = world.commit(&id, 1, &record(ms, vec![], vec![step(0, 0)]))?;
    let next = |i: u32| {
        record(
            ms,
            vec![Job::Step {
                id: i - 1,
                value: (i as i32).into(),
            }],
            vec![step(i, i as i32)],
        )
    };
    for i in 1..100 {
        cursor = world.commit(&id, cursor.seq, &next(i))?;
    }
    let position = world.commit_checkpoint(&id, cursor.seq, &next(100))?;
    drop(world);
    let mut world = open()?;
    reads();
    let exact = world.load_after(&id, &position)?;
    assert!(exact.history.is_empty());
    assert_eq!(exact.turns, 101);
    assert_eq!(reads(), (1, 1)); // anchor and authenticated run input
    world.commit(&id, exact.seq, &next(101))?;
    reads();
    let suffix = world.load_after(&id, &position)?;
    assert_eq!(reads(), (3, 3));
    assert_eq!(suffix.history, [next(101)]);
    assert_eq!(suffix.turns, 102);
    let full = world.load(&id)?;
    assert_eq!(reads(), (205, 204));
    assert_eq!(suffix.history, full.history[101..]);
    assert_eq!(
        (suffix.seq, suffix.seq_in_band),
        (full.seq, full.seq_in_band)
    );
    let mut wrong = open()?;
    wrong.configure(Codec::new(Compression::Zstd, Some(&[4; 32])).with_format(Format::Cbor));
    assert!(wrong.load_after(&id, &position).is_err());
    Ok(())
}

#[test]
fn same_run_fork_and_partial_turn_do_not_match_the_checkpoint() -> Result<()> {
    let a = tempdir()?;
    let b = tempdir()?;
    let id = LocalWorld::open(a.path())?.start("fork", 0)?;
    std::fs::copy(a.path().join("world.db"), b.path().join("world.db"))?;
    let mut left = LocalWorld::open(a.path())?;
    let mut right = LocalWorld::open(b.path())?;
    let ms = now()?;
    let pos = left.commit_checkpoint(&id, 1, &record(ms, vec![], vec![step(0, 1)]))?;
    let other = right.commit_checkpoint(&id, 1, &record(ms, vec![], vec![step(0, 2)]))?;
    assert_eq!(pos.seq, other.seq);
    assert!(right.load_after(&id, &pos).is_err());
    assert!(left.load_after(&id, &other).is_err());
    let mut forged = pos.clone();
    forged.turns += 1;
    assert!(left.load_after(&id, &forged).is_err());
    forged = pos.clone();
    forged.seq -= 1;
    assert!(left.load_after(&id, &forged).is_err());
    let live = record(
        ms,
        vec![Job::Step {
            id: 0,
            value: 3.into(),
        }],
        vec![step(1, 3)],
    );
    left.commit(&id, pos.seq, &live)?;
    left.db.execute(
        "DELETE FROM events WHERE run_id=? AND seq=?",
        params![id, pos.seq + 1],
    )?;
    assert!(left.load_after(&id, &pos).is_err());
    Ok(())
}

#[test]
fn receipts_on_both_sides_of_the_cut_keep_host_order_and_the_full_fence() -> Result<()> {
    let dir = tempdir()?;
    let mut world = LocalWorld::open(dir.path())?;
    let id = world.start("join", 0)?;
    let listen = |id, token: &str| Effect::Listen {
        id,
        token: token.into(),
    };
    let hooks = record(
        now()?,
        vec![],
        vec![listen(0, "a"), listen(1, "b"), listen(2, "c")],
    );
    world.commit(&id, 1, &hooks)?;
    world.resume(&id, "b", "b", 2)?;
    let seq = world.resume(&id, "a", "a", 1)?;
    let hook = |id, value: i32| Job::Hook {
        id,
        value: value.into(),
    };
    let first = record(now()?, vec![hook(0, 1)], vec![]);
    let pos = world.commit_checkpoint(&id, seq, &first)?;
    let old = world.load_after(&id, &pos)?;
    assert_eq!(old.receipts, [hook(1, 2)]);
    let mut other = LocalWorld::open(dir.path())?;
    other.resume(&id, "c", "c", 3)?;
    let group = record(now()?, vec![hook(2, 3), hook(1, 2)], vec![step(3, 5)]);
    assert!(world.commit_checkpoint(&id, old.seq, &group).is_err());
    let fresh = world.load_after(&id, &pos)?;
    assert_eq!(fresh.seq_in_band, old.seq_in_band);
    assert_eq!(fresh.receipts, [hook(1, 2), hook(2, 3)]);
    assert!(fresh.history.is_empty());
    world.commit(&id, fresh.seq, &group)?;
    let delta = other.load_after(&id, &pos)?;
    assert_eq!(delta.history, [group]);
    assert!(delta.receipts.is_empty());
    assert_eq!(delta.history, world.load(&id)?.history[2..]);
    Ok(())
}

#[test]
fn retry_success_after_a_cut_is_distinct_from_a_plain_step() -> Result<()> {
    let dir = tempdir()?;
    let mut world = LocalWorld::open(dir.path())?;
    let id = world.start("retry", 0)?;
    let ms = now()?;
    let attempt = |attempt| Effect::Attempt {
        id: 0,
        attempt,
        step: RetryingStep {
            name: "fetch".into(),
            input: 42.into(),
            max_retries: 1,
            delay_ms: 0,
        },
    };
    let first = world.commit_checkpoint(&id, 1, &record(ms, vec![], vec![attempt(1)]))?;
    let wrong = record(
        ms,
        vec![Job::Step {
            id: 0,
            value: 5.into(),
        }],
        vec![step(1, 5)],
    );
    assert!(world.commit(&id, first.seq, &wrong).is_err());
    assert!(world.load_after(&id, &first)?.history.is_empty());
    let failure = record(
        ms,
        vec![Job::AttemptFailed {
            id: 0,
            attempt: 1,
            retryable: true,
            reason: "busy".into(),
        }],
        vec![Effect::RetryAt {
            id: 0,
            attempt: 2,
            deadline_ms: ms,
        }],
    );
    let retry = record(
        ms,
        vec![Job::RetryDue { id: 0, attempt: 2 }],
        vec![attempt(2)],
    );
    let seq = world.commit(&id, first.seq, &failure)?.seq;
    let second = world.commit_checkpoint(&id, seq, &retry)?;
    let success = record(
        ms,
        vec![Job::AttemptSucceeded {
            id: 0,
            attempt: 2,
            value: 5.into(),
        }],
        vec![step(1, 5)],
    );
    world.commit(&id, second.seq, &success)?;
    assert_eq!(
        world.load_after(&id, &second)?.history,
        std::slice::from_ref(&success)
    );
    assert_eq!(
        world.load_after(&id, &first)?.history,
        [failure, retry, success]
    );
    Ok(())
}

#[test]
fn first_checkpoint_on_an_older_run_counts_turns_and_recovers_step_kind() -> Result<()> {
    let dir = tempdir()?;
    let mut world = LocalWorld::open(dir.path())?;
    let id = world.start("legacy", 0)?;
    let ms = now()?;
    let seq = world
        .commit(&id, 1, &record(ms, vec![], vec![step(0, 1)]))?
        .seq;
    world.db.execute(
        "UPDATE runs SET doc=json_remove(doc,'$.executionContext.coreTurns') WHERE run_id=?",
        [&id],
    )?;
    world.db.execute(
        "UPDATE steps SET doc=json_remove(doc,'$.coreRetrying') WHERE run_id=?",
        [&id],
    )?;
    let next = record(
        ms,
        vec![Job::Step {
            id: 0,
            value: 2.into(),
        }],
        vec![step(1, 2)],
    );
    let cut = world.commit_checkpoint(&id, seq, &next)?;
    assert_eq!(cut.turns, 2);
    assert_eq!(world.load_after(&id, &cut)?.turns, 2);
    let cancel = Record {
        terminal: Some(workflow_sdk_core::Terminal::Cancelled),
        ..record(ms, vec![Job::Cancel {}], vec![])
    };
    assert!(world.commit_checkpoint(&id, cut.seq, &cancel).is_err());
    world.commit(&id, cut.seq, &cancel)?;
    assert!(world.load_after(&id, &cut).is_err());
    Ok(())
}

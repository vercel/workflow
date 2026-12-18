use std::{
    collections::BTreeMap,
    fs,
    sync::{Arc, Barrier},
    thread,
};

use rusqlite::Connection;
use tempfile::tempdir;
use workflow_sdk::{Effect, Job, Record, Session, Terminal, Turn, Workflow};
use workflow_sdk_world_local::{Codec, Compression, LocalWorld, Payload};

fn round_trip(mut trace: Vec<Record<Payload>>) {
    let dir = tempdir().unwrap();
    let open = || LocalWorld::open(dir.path()).unwrap();
    let id = open().start("fixture", 10).unwrap();
    let start = open().load(&id).unwrap().now_ms;
    for record in &mut trace {
        record.turn.now_ms += start;
        for effect in &mut record.effects {
            match effect {
                Effect::Arm { deadline_ms, .. } | Effect::RetryAt { deadline_ms, .. } => {
                    *deadline_ms += start
                }
                _ => {}
            }
        }
    }
    let mut token = String::new();
    for (index, record) in trace.iter().enumerate() {
        for job in &record.turn.jobs {
            if let Job::Hook { value, .. } = job {
                open()
                    .resume(&id, &token, "receipt", value.clone())
                    .unwrap();
            }
        }
        for effect in &record.effects {
            if let Effect::Listen { token: name, .. } = effect {
                token.clone_from(name);
            }
        }
        let snapshot = open().load(&id).unwrap();
        assert_eq!(snapshot.history, trace[..index]);
        open().commit(&id, snapshot.seq, record).unwrap();
    }
    let end = open().load(&id).unwrap();
    assert_eq!(end.history, trace);
    assert!(end.pending.is_empty() && end.receipts.is_empty());
    assert_eq!(
        end.status,
        match end.history.last().unwrap().terminal {
            Some(Terminal::Cancelled) => "cancelled",
            Some(Terminal::Failed { .. }) => "failed",
            None => "completed",
        }
    );
}

#[test]
fn recovers_every_turn_from_local_events_including_empty_decisions() {
    round_trip(serde_json::from_str(include_str!("../../sdk/fixtures/reverse-join.json")).unwrap());
    for cases in [
        include_str!("../../sdk/fixtures/control.json"),
        include_str!("../../sdk/fixtures/payloads.json"),
        include_str!("../../sdk/fixtures/activation-boundaries.json"),
    ] {
        let traces: BTreeMap<String, Vec<Record<Payload>>> = serde_json::from_str(cases).unwrap();
        for trace in traces.into_values() {
            round_trip(trace);
        }
    }
}

async fn approve(cx: Workflow<Payload>) -> Payload {
    cx.hook("approval").await
}

#[test]
fn duplicate_receipts_and_racing_runners_commit_once() {
    let dir = tempdir().unwrap();
    let mut world = LocalWorld::open(dir.path()).unwrap();
    let id = world.start("approve", 0).unwrap();
    let start = world.load(&id).unwrap();
    let first = Session::new(approve)
        .deliver(
            vec![],
            Turn {
                now_ms: start.now_ms,
                jobs: vec![],
            },
        )
        .unwrap();
    world.commit(&id, start.seq, &first).unwrap();
    let before = world.load(&id).unwrap();
    let barrier = Arc::new(Barrier::new(2));
    let threads = (0..2)
        .map(|_| {
            let mut client = LocalWorld::open(dir.path()).unwrap();
            let barrier = barrier.clone();
            let id = id.clone();
            thread::spawn(move || {
                barrier.wait();
                client.resume(&id, "approval", "r1", -17).unwrap()
            })
        })
        .collect::<Vec<_>>();
    for t in threads {
        assert_eq!(t.join().unwrap(), 4);
    }
    assert!(world.resume(&id, "approval", "r1", 10).is_err());
    assert!(world.resume(&id, "approval", "r2", 10).is_err());
    let state = world.load(&id).unwrap();
    assert_eq!((state.seq, state.seq_in_band), (4, 3));
    assert_eq!(
        state.receipts,
        [Job::Hook {
            id: 0,
            value: (-17).into()
        }]
    );
    let done = Session::new(approve)
        .deliver(
            state.history,
            Turn {
                now_ms: state.now_ms,
                jobs: state.receipts,
            },
        )
        .unwrap();
    assert!(world.commit(&id, before.seq, &done).is_err());
    let mut other = LocalWorld::open(dir.path()).unwrap();
    world.commit(&id, state.seq, &done).unwrap();
    assert!(other.commit(&id, state.seq, &done).is_err());
    assert_eq!(other.resume(&id, "approval", "r1", -17).unwrap(), 4);
    let snapshot = other.load(&id).unwrap();
    assert_eq!(snapshot.history, [first, done]);
    assert_eq!((snapshot.seq, snapshot.seq_in_band), (6, 5));
}

#[test]
fn encrypted_resume_uses_logical_identity_and_rejects_wrong_key_writes() {
    let dir = tempdir().unwrap();
    let mut world = LocalWorld::open(dir.path()).unwrap();
    world.configure(Codec::new(Compression::Zstd, Some(&[1; 32])));
    let id = world.start("approve", 5).unwrap();
    let state = world.load(&id).unwrap();
    let first = Session::new(approve)
        .deliver(
            vec![],
            Turn {
                now_ms: state.now_ms,
                jobs: vec![],
            },
        )
        .unwrap();
    world.commit(&id, state.seq, &first).unwrap();
    let value =
        Payload::new(serde_json::json!({"answer": true, "body": "sample".repeat(2048)})).unwrap();
    let seq = world
        .resume(&id, "approval", "unique", value.clone())
        .unwrap();
    drop(world);

    let mut restored = LocalWorld::open(dir.path()).unwrap();
    restored.configure(Codec::new(Compression::None, Some(&[2; 32])));
    let cancelled = Record {
        turn: Turn {
            now_ms: state.now_ms,
            jobs: vec![Job::Cancel {}],
        },
        effects: vec![],
        result: None,
        terminal: Some(Terminal::Cancelled),
    };
    assert!(restored.commit(&id, seq, &cancelled).is_err());
    restored.configure(Codec::new(Compression::Gzip, Some(&[1; 32])));
    assert_eq!(
        restored
            .resume(&id, "approval", "unique", value.clone())
            .unwrap(),
        seq
    );
    assert!(restored.resume(&id, "approval", "unique", 42).is_err());
    let snapshot = restored.load(&id).unwrap();
    assert_eq!(snapshot.seq, seq);
    assert_eq!(snapshot.receipts, [Job::Hook { id: 0, value }]);
}

#[cfg(feature = "hybrid")]
#[test]
fn public_writer_can_resume_an_opaque_run_via_its_owning_host() -> anyhow::Result<()> {
    use workflow_sdk_payload::hybrid::{Context, Recipient, SealTarget};

    let dir = tempdir()?;
    let key = [7; 32];
    let open = || -> anyhow::Result<_> {
        let mut world = LocalWorld::open(dir.path())?;
        world.configure(Codec::new(Compression::Zstd, Some(&key)).with_opaque("cbor")?);
        Ok(world)
    };
    let mut world = open()?;
    let id = world.start("approve", Payload::frame(b"cbor\x01".to_vec())?)?;
    let initial = world.load(&id)?;
    let first = Session::new(approve).deliver(
        vec![],
        Turn {
            now_ms: initial.now_ms,
            jobs: vec![],
        },
    )?;
    world.commit(&id, initial.seq, &first)?;
    drop(world);

    // The writer receives only the public descriptor and routing context.
    let context = Context {
        project: "local-project",
        run: &id,
        purpose: "hook/approval",
    };
    let published = Recipient::derive(&key).target.to_bytes();
    let writer = SealTarget::from_bytes(&published)?;
    let frame = b"cbor\x43\x00\xff\x07";
    let first = writer.seal(&context, frame)?;
    let retry = writer.seal(&context, frame)?;

    // The owner authenticates before touching SQLite. A repeated delivery
    // gets a new encapsulation, but maps to the original durable receipt.
    let receive = |message: &[u8]| -> anyhow::Result<_> {
        let bytes = Recipient::derive(&key).open(&context, message)?;
        open()?.resume(&id, "approval", "same-receipt", Payload::frame(bytes)?)
    };
    assert!(receive(frame).is_err());
    assert_eq!(open()?.load(&id)?.seq, 3);
    assert_eq!(receive(&first)?, receive(&retry)?);
    let state = open()?.load(&id)?;
    assert_eq!(state.seq, 4);
    let done = Session::new(approve).deliver(
        state.history,
        Turn {
            now_ms: state.now_ms,
            jobs: state.receipts,
        },
    )?;
    open()?.commit(&id, state.seq, &done)?;
    let saved = open()?.load(&id)?;
    assert_eq!(
        saved
            .history
            .last()
            .unwrap()
            .result
            .as_ref()
            .unwrap()
            .bytes()?,
        frame
    );
    Ok(())
}

#[test]
fn token_conflict_rolls_back_every_write_and_terminal_cleanup_releases_it() {
    let dir = tempdir().unwrap();
    let mut world = LocalWorld::open(dir.path()).unwrap();
    let first = world.start("first", 0).unwrap();
    let second = world.start("second", 0).unwrap();
    let turn = Turn {
        now_ms: world.load(&second).unwrap().now_ms,
        jobs: vec![],
    };
    let record = Session::new(approve).deliver(vec![], turn.clone()).unwrap();
    world.commit(&first, 1, &record).unwrap();
    let mut conflict = record.clone();
    conflict.effects.insert(
        0,
        Effect::Step {
            id: 1,
            name: "next".into(),
            input: 1.into(),
        },
    );
    assert!(world.commit(&second, 1, &conflict).is_err());
    let unchanged = world.load(&second).unwrap();
    assert_eq!((unchanged.seq, unchanged.seq_in_band), (1, 1));
    assert_eq!(unchanged.status, "pending");
    assert!(unchanged.history.is_empty());
    let end = Session::new(approve)
        .deliver(
            vec![record],
            Turn {
                now_ms: turn.now_ms + 1,
                jobs: vec![Job::Cancel {}],
            },
        )
        .unwrap();
    world.commit(&first, 3, &end).unwrap();
    // A left-over step or token would make the identical inserts fail.
    world.commit(&second, 1, &conflict).unwrap();
    assert_eq!(world.load(&second).unwrap().pending.len(), 2);
    assert!(world.resume(&first, "approval", "late", 10).is_err());
}

#[test]
fn incompatible_directories_are_left_intact() {
    assert!(LocalWorld::open("").is_err());
    let unrelated = tempdir().unwrap();
    let foreign = Connection::open(unrelated.path().join("world.db")).unwrap();
    foreign
        .execute_batch("CREATE TABLE other (id INTEGER PRIMARY KEY)")
        .unwrap();
    for version in [0, 1, 3] {
        foreign
            .pragma_update(None, "user_version", version)
            .unwrap();
        assert!(LocalWorld::open(unrelated.path()).is_err());
        assert_eq!(
            foreign
                .pragma_query_value(None, "user_version", |r| r.get::<_, i32>(0))
                .unwrap(),
            version
        );
    }
    let dir = tempdir().unwrap();
    let runs = dir.path().join("runs");
    fs::create_dir(&runs).unwrap();
    fs::write(runs.join("example.json"), "{}").unwrap();
    assert!(LocalWorld::open(dir.path()).is_err());
    assert!(!dir.path().join("world.db").exists());
    assert_eq!(fs::read_to_string(runs.join("example.json")).unwrap(), "{}");
    let newer = tempdir().unwrap();
    let db = Connection::open(newer.path().join("world.db")).unwrap();
    db.pragma_update(None, "user_version", 42).unwrap();
    assert!(LocalWorld::open(newer.path()).is_err());
    assert_eq!(
        db.pragma_query_value(None, "user_version", |r| r.get::<_, u32>(0))
            .unwrap(),
        42
    );
}

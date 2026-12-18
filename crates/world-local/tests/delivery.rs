use anyhow::Result;
use tempfile::tempdir;
use workflow_sdk::{Effect, Job, Session, Terminal, Workflow};
use workflow_sdk_core::Input;
use workflow_sdk_world_local::{Codec, Committed, Delivery, Dispatch, LocalWorld, Payload};

fn request(id: &str, jobs: Vec<Dispatch>) -> Delivery {
    Delivery {
        run_id: id.into(),
        workflow_name: "review".into(),
        expected_seq: None,
        jobs,
    }
}

async fn review(cx: Workflow<Payload>) -> Payload {
    let value = cx.hook("approval").await;
    cx.retrying_step("store", value, 1, 0).await
}

fn drive(world: &mut LocalWorld, delivery: Delivery) -> Result<Committed> {
    let prepared = world.prepare(delivery)?;
    let Input::Deliver { history, turn } = prepared.message else {
        unreachable!()
    };
    let record = Session::new(review).deliver(history, turn)?;
    prepared.fence.commit(world, record)
}

#[test]
fn only_durable_receipts_can_be_selected_and_retries_keep_the_original_input() -> Result<()> {
    let dir = tempdir()?;
    let mut world = LocalWorld::open(dir.path())?;
    let id = world.start("review", 7)?;
    let start = drive(&mut world, request(&id, vec![]))?;
    assert_eq!(start.cursor.seq, 3);
    let receipt = || Dispatch::Receipt { receipt: 0 };
    assert!(world.prepare(request(&id, vec![receipt()])).is_err());
    let seq = world.resume(&id, "approval", "one", 42)?;
    let work = world.load(&id)?.into_work()?;
    assert_eq!(work.seq, seq);
    assert_eq!(work.receipts, [0]);
    assert_eq!(work.pending, start.effects);
    assert!(
        world
            .prepare(request(&id, vec![receipt(), receipt()]))
            .is_err()
    );
    assert!(
        world
            .prepare(request(
                &id,
                vec![Dispatch::Job(Job::Hook {
                    id: 0,
                    value: 42.into()
                })]
            ))
            .is_err()
    );
    assert!(
        world
            .prepare(Delivery {
                expected_seq: Some(3),
                ..request(&id, vec![receipt()])
            })
            .is_err()
    );
    assert_eq!(world.load(&id)?.seq, seq);
    let first = drive(&mut world, request(&id, vec![receipt()]))?;
    assert!(world.prepare(request(&id, vec![receipt()])).is_err());
    let job = |j| request(&id, vec![Dispatch::Job(j)]);
    let failed = drive(
        &mut world,
        job(Job::AttemptFailed {
            id: 1,
            attempt: 1,
            retryable: true,
            reason: "busy".into(),
        }),
    )?;
    assert!(matches!(
        &failed.effects[..],
        [Effect::RetryAt { attempt: 2, .. }]
    ));
    let second = drive(&mut world, job(Job::RetryDue { id: 1, attempt: 2 }))?;
    let [Effect::Attempt { step, .. }] = first.effects.as_slice() else {
        panic!("expected step")
    };
    assert_eq!(step.input, 42.into());
    assert_eq!(
        second.effects,
        [Effect::Attempt {
            id: 1,
            attempt: 2,
            step: step.clone()
        }]
    );
    let done = drive(
        &mut world,
        job(Job::AttemptSucceeded {
            id: 1,
            attempt: 2,
            value: Payload::default(),
        }),
    )?;
    assert_eq!(done.result, Some(Payload::default()));
    assert!(world.prepare(job(Job::Cancel {})).is_err());
    let work = world.load(&id)?.into_work()?;
    assert_eq!(work.status, "completed");
    assert!(work.receipts.is_empty() && work.pending.is_empty());
    assert_eq!(work.result, done.result);
    Ok(())
}

#[test]
fn terminal_delivery_rejects_the_wrong_workflow_and_exposes_no_effects() -> Result<()> {
    let dir = tempdir()?;
    let mut world = LocalWorld::open(dir.path())?;
    let id = world.start("review", 1)?;
    let cancel = || request(&id, vec![Dispatch::Job(Job::Cancel {})]);
    assert!(
        world
            .prepare(Delivery {
                workflow_name: "other".into(),
                ..cancel()
            })
            .is_err()
    );
    assert_eq!(world.load(&id)?.seq, 1);
    let committed = drive(&mut world, cancel())?;
    assert_eq!(committed.terminal, Some(Terminal::Cancelled));
    assert!(committed.effects.is_empty());
    assert_eq!(world.load(&id)?.status, "cancelled");
    Ok(())
}

#[test]
fn prepared_receipt_cannot_be_substituted_before_commit() -> Result<()> {
    let dir = tempdir()?;
    let mut world = LocalWorld::open(dir.path())?;
    let id = world.start("review", 7)?;
    drive(&mut world, request(&id, vec![]))?;
    let seq = world.resume(&id, "approval", "one", 42)?;
    let receipt = || request(&id, vec![Dispatch::Receipt { receipt: 0 }]);
    let prepared = world.prepare(receipt())?;
    let Input::Deliver { history, mut turn } = prepared.message else {
        unreachable!()
    };
    turn.jobs[0] = Job::Hook {
        id: 0,
        value: 99.into(),
    };
    let forged = Session::new(review).deliver(history, turn)?;
    assert!(
        prepared
            .fence
            .commit_retained(&mut world, forged.clone())
            .is_err()
    );
    assert!(world.commit(&id, seq, &forged).is_err());
    assert_eq!(world.load(&id)?.seq, seq);
    let outcome = drive(&mut world, receipt())?;
    assert!(matches!(&outcome.effects[..], [Effect::Attempt {step,..}] if step.input == 42.into()));
    Ok(())
}

#[test]
fn retained_cursor_is_bound_to_the_run_world_and_codec_generation() -> Result<()> {
    let dir = tempdir()?;
    let mut world = LocalWorld::open(dir.path())?;
    let mut other = LocalWorld::open(dir.path())?;
    for case in [
        "workflow",
        "run",
        "connection",
        "configure",
        "sequence",
        "during guest",
    ] {
        let id = world.start("review", 7)?;
        let start = world.prepare(request(&id, vec![]))?;
        let Input::Deliver { history, turn } = start.message else {
            unreachable!()
        };
        let mut session = Session::new(review);
        let record = session.deliver(history, turn)?;
        let (initial, state) = start.fence.commit_retained(&mut world, record)?;
        let state = state.unwrap();
        let cancel = || request(&id, vec![Dispatch::Job(Job::Cancel {})]);
        let mut delivery = cancel();
        match case {
            "workflow" => delivery.workflow_name = "changed".into(),
            "run" => delivery.run_id = "other".into(),
            "configure" => world.configure(Codec::default()),
            "sequence" => delivery.expected_seq = Some(initial.cursor.seq - 1),
            _ => {}
        }
        let target = if case == "connection" {
            &mut other
        } else {
            &mut world
        };
        let attempt = state.prepare(target, delivery);
        if case == "during guest" {
            let (Input::Deliver { history, turn }, fence) = attempt? else {
                unreachable!()
            };
            let record = session.deliver(history, turn)?;
            world.configure(Codec::default());
            assert!(fence.commit_retained(&mut world, record).is_err());
        } else {
            assert!(attempt.is_err(), "{case}");
        }
        assert_eq!(world.load(&id)?.seq, initial.cursor.seq);
        assert_eq!(
            drive(&mut world, cancel())?.terminal,
            Some(Terminal::Cancelled)
        );
    }
    Ok(())
}

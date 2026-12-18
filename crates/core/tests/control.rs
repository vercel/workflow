use workflow_sdk_core::{
    Action, Call, Effect, Engine, Input, Job, Record, Reply, RetryingStep, Terminal, Turn,
};

fn deliver(now_ms: u64, job: Job) -> Input {
    Input::Deliver {
        history: vec![],
        turn: Turn {
            now_ms,
            jobs: vec![job],
        },
    }
}

fn start(engine: &mut Engine, calls: Vec<Call>) -> Record {
    engine
        .advance(Input::Deliver {
            history: vec![],
            turn: Turn::default(),
        })
        .unwrap();
    commit(
        engine,
        Input::Reply(Reply {
            calls,
            result: None,
        }),
    )
}

fn commit(engine: &mut Engine, input: Input) -> Record {
    let Action::Commit(record) = engine.advance(input).unwrap() else {
        panic!("control turns must not wake the guest");
    };
    record
}

fn retrying() -> Call {
    Call::RetryingStep(RetryingStep {
        name: "save".into(),
        input: 3,
        max_retries: 1,
        delay_ms: 10,
    })
}

fn failure(retryable: bool) -> Job {
    Job::AttemptFailed {
        id: 0,
        attempt: 1,
        retryable,
        reason: "busy".into(),
    }
}

fn backoff() -> Engine {
    let mut engine = Engine::default();
    start(&mut engine, vec![retrying()]);
    let record = commit(&mut engine, deliver(5, failure(true)));
    assert_eq!(
        record.effects,
        [Effect::RetryAt {
            id: 0,
            attempt: 2,
            deadline_ms: 15
        }]
    );
    engine
}

#[test]
fn checkpoint_restores_backoff_and_replays_only_later_decisions() {
    let mut original = backoff();
    let saved = original.checkpoint().unwrap();
    assert_eq!(saved.turns(), 2);
    let due = || deliver(15, Job::RetryDue { id: 0, attempt: 2 });
    let retry = commit(&mut original, due());
    assert_eq!(commit(&mut saved.clone().restore().unwrap(), due()), retry);
    let live = Turn {
        now_ms: 16,
        jobs: vec![Job::AttemptSucceeded {
            id: 0,
            attempt: 2,
            value: 7,
        }],
    };
    let resume = |after, retry| Input::Resume {
        after,
        history: vec![retry],
        turn: live.clone(),
    };
    let mut restored = saved.clone().restore().unwrap();
    let Action::Activate { first_id, turn } = restored.advance(resume(2, retry.clone())).unwrap()
    else {
        panic!("expected only the live success to wake the guest")
    };
    assert_eq!(first_id, 1);
    assert_eq!(turn.jobs[0].value, Some(7));
    assert!(restored.checkpoint().is_none());
    let done = commit(
        &mut restored,
        Input::Reply(Reply {
            calls: vec![],
            result: Some(7),
        }),
    );
    assert_eq!(done.turn, live);
    assert!(restored.checkpoint().is_none());

    for after in [0, 1, 3] {
        let mut wrong = saved.clone().restore().unwrap();
        assert_eq!(
            wrong
                .advance(resume(after, retry.clone()))
                .unwrap_err()
                .reason,
            "checkpoint position mismatch"
        );
        assert!(wrong.checkpoint().is_none());
    }
    let mut changed = retry;
    changed.effects.clear();
    assert_eq!(
        saved
            .restore()
            .unwrap()
            .advance(resume(2, changed))
            .unwrap_err()
            .reason,
        "replay diverged"
    );
}

#[test]
fn retry_is_fenced_by_both_time_and_attempt() {
    let due = || Job::RetryDue { id: 0, attempt: 2 };
    assert!(backoff().advance(deliver(14, due())).is_err());
    assert!(
        backoff()
            .advance(deliver(15, Job::RetryDue { id: 0, attempt: 1 }))
            .is_err()
    );
    assert!(backoff().advance(deliver(15, failure(true))).is_err());
    for stale in [
        due(),
        failure(true),
        Job::AttemptSucceeded {
            id: 0,
            attempt: 1,
            value: 1,
        },
    ] {
        let mut engine = backoff();
        let record = commit(&mut engine, deliver(15, due()));
        assert!(matches!(
            record.effects.as_slice(),
            [Effect::Attempt {
                id: 0,
                attempt: 2,
                ..
            }]
        ));
        assert!(engine.advance(deliver(16, stale)).is_err());
    }
}

#[test]
fn fatal_and_unconfigured_steps_do_not_retry() {
    for (call, retryable) in [
        (retrying(), false),
        (
            Call::Step {
                name: "save".into(),
                input: 1,
            },
            true,
        ),
    ] {
        let mut engine = Engine::default();
        start(&mut engine, vec![call]);
        let failed = commit(&mut engine, deliver(1, failure(retryable)));
        assert_eq!(
            failed.terminal,
            Some(Terminal::Failed {
                id: 0,
                attempt: 1,
                reason: "busy".into(),
            })
        );
        assert!(failed.effects.is_empty());
        assert!(engine.advance(deliver(2, Job::Cancel {})).is_err());
    }
}

#[test]
fn cancelled_retry_cannot_be_restarted_by_a_late_wake() {
    let mut engine = Engine::default();
    let started = start(&mut engine, vec![retrying()]);
    let retry = commit(&mut engine, deliver(5, failure(true)));
    let cancelled = commit(&mut engine, deliver(9, Job::Cancel {}));
    assert_eq!(cancelled.terminal, Some(Terminal::Cancelled));
    assert!(cancelled.effects.is_empty());
    let late = Turn {
        now_ms: 15,
        jobs: vec![Job::RetryDue { id: 0, attempt: 2 }],
    };
    assert!(
        engine
            .advance(Input::Deliver {
                history: vec![],
                turn: late.clone()
            })
            .is_err()
    );
    let mut cold = Engine::default();
    cold.advance(Input::Deliver {
        history: vec![started, retry, cancelled],
        turn: late,
    })
    .unwrap();
    let error = cold
        .advance(Input::Reply(Reply {
            calls: vec![retrying()],
            result: None,
        }))
        .unwrap_err();
    assert_eq!(
        (error.turn_index, error.reason),
        (2, "history already completed")
    );
}

#[test]
fn retry_deadlines_are_recomputed_during_cold_replay() {
    let mut live = Engine::default();
    let first = start(&mut live, vec![retrying()]);
    let mut failed = commit(&mut live, deliver(5, failure(true)));
    failed.effects = vec![Effect::RetryAt {
        id: 0,
        attempt: 2,
        deadline_ms: 14,
    }];
    let mut cold = Engine::default();
    cold.advance(Input::Deliver {
        history: vec![first, failed],
        turn: Turn {
            now_ms: 15,
            jobs: vec![Job::RetryDue { id: 0, attempt: 2 }],
        },
    })
    .unwrap();
    let error = cold
        .advance(Input::Reply(Reply {
            calls: vec![retrying()],
            result: None,
        }))
        .unwrap_err();
    assert_eq!((error.turn_index, error.reason), (1, "replay diverged"));
}

#[test]
fn one_shot_hook_rejects_a_second_payload_while_another_hook_is_open() {
    let mut engine = Engine::default();
    start(
        &mut engine,
        ["a", "b"]
            .map(|token| Call::Hook {
                token: token.into(),
            })
            .into(),
    );
    let payload = || Job::Hook { id: 1, value: -3 };
    let Action::Activate { turn, .. } = engine.advance(deliver(1, payload())).unwrap() else {
        panic!("hook receipt should wake the guest");
    };
    assert_eq!(turn.jobs[0].value, Some(-3));
    commit(&mut engine, Input::Reply(Reply::default()));
    assert_eq!(
        engine.advance(deliver(2, payload())).unwrap_err().reason,
        "unexpected hook resolution"
    );
}

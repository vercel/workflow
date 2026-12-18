use workflow_sdk_core::{
    Action, Call, Effect, Engine, Input, Job, Record, Reply, Resolution, Turn,
};

fn deliver(history: Vec<Record>, now_ms: u64, jobs: Vec<Job>) -> Input {
    Input::Deliver {
        history,
        turn: Turn { now_ms, jobs },
    }
}

fn schedule(input: i32) -> Input {
    Input::Reply(Reply {
        calls: vec![
            Call::Step {
                name: "lookup".into(),
                input,
            },
            Call::Sleep { delay_ms: 5 },
        ],
        result: None,
    })
}

fn suspended() -> (Engine, Record) {
    let mut engine = Engine::default();
    engine.advance(deliver(vec![], 10, vec![])).unwrap();
    let Action::Commit(record) = engine.advance(schedule(1)).unwrap() else {
        panic!("expected live decision");
    };
    assert_eq!(
        record.effects[1],
        Effect::Arm {
            id: 1,
            deadline_ms: 15
        }
    );
    (engine, record)
}

#[test]
fn changed_argument_never_reaches_live_dispatch() {
    let (_, record) = suspended();
    let mut engine = Engine::default();
    engine
        .advance(deliver(vec![record], 15, vec![Job::Timer { id: 1 }]))
        .unwrap();
    let err = engine.advance(schedule(2)).unwrap_err();
    assert_eq!((err.turn_index, err.reason), (0, "replay diverged"));
    assert_eq!(
        engine.advance(schedule(1)).unwrap_err().reason,
        "session closed"
    );
}

#[test]
fn invalid_resolutions_fail_before_guest_activation() {
    let step = Job::Step { id: 0, value: 42 };
    for (at, jobs, reason) in [
        (9, vec![step.clone()], "clock moved backwards"),
        (14, vec![Job::Timer { id: 1 }], "timer fired early"),
        (
            15,
            vec![Job::Timer { id: 0 }],
            "unexpected timer resolution",
        ),
        (15, vec![step.clone(), step], "unexpected step resolution"),
    ] {
        let (_, record) = suspended();
        let mut engine = Engine::default();
        engine.advance(deliver(vec![record], at, jobs)).unwrap();
        let err = engine.advance(schedule(1)).unwrap_err();
        assert_eq!((err.turn_index, err.reason), (1, reason));
    }
}

#[test]
fn grouped_resolutions_stay_in_one_ordered_turn() {
    let (_, record) = suspended();
    let jobs = vec![Job::Timer { id: 1 }, Job::Step { id: 0, value: 42 }];
    let mut engine = Engine::default();
    engine
        .advance(deliver(vec![record], 15, jobs.clone()))
        .unwrap();
    let Action::Activate { first_id, turn } = engine.advance(schedule(1)).unwrap() else {
        panic!("replayed effects must not be committed");
    };
    assert_eq!(first_id, 2);
    assert_eq!(
        turn.jobs,
        [
            Resolution { id: 1, value: None },
            Resolution {
                id: 0,
                value: Some(42)
            }
        ]
    );
    let Action::Commit(done) = engine
        .advance(Input::Reply(Reply {
            calls: vec![],
            result: Some(42),
        }))
        .unwrap()
    else {
        panic!("terminal decision expected");
    };
    assert!(done.effects.is_empty());
    assert_eq!(done.result, Some(42));
    assert!(engine.advance(deliver(vec![], 16, vec![])).is_err());
}

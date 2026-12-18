//! Same sequential workload and virtual clock as crates/bench/history.mjs.
use std::time::Instant;
use workflow_sdk::{Effect, Job, Record, Session, Turn, Workflow};

async fn sequential(cx: Workflow, n: u32) -> i32 {
    let mut value = 0;
    for _ in 0..n {
        value = cx.step("next", value).await;
    }
    cx.sleep(1000).await;
    cx.step("save", value).await
}

fn prefix(n: u32) -> Vec<Record> {
    (0..=n)
        .map(|i| Record {
            turn: Turn {
                now_ms: u64::from(i),
                jobs: if i == 0 {
                    vec![]
                } else {
                    vec![Job::Step {
                        id: i - 1,
                        value: i as i32,
                    }]
                },
            },
            effects: vec![if i < n {
                Effect::Step {
                    id: i,
                    name: "next".into(),
                    input: i as i32,
                }
            } else {
                Effect::Arm {
                    id: i,
                    deadline_ms: u64::from(i) + 1000,
                }
            }],
            result: None,
            terminal: None,
        })
        .collect()
}

pub fn measure(n: u32, rounds: usize) {
    assert!(n <= 100_000 && rounds > 0);
    let expected = prefix(n);
    let timer = Turn {
        now_ms: u64::from(n) + 1000,
        jobs: vec![Job::Timer { id: n }],
    };
    let save = Record {
        turn: timer.clone(),
        effects: vec![Effect::Step {
            id: n + 1,
            name: "save".into(),
            input: n as i32,
        }],
        result: None,
        terminal: None,
    };
    for round in 0..=rounds {
        let mut records = Vec::with_capacity(expected.len());
        let setup = Instant::now();
        let mut live = Session::new(|cx| sequential(cx, n));
        let setup_ns = setup.elapsed().as_nanos();
        records.push(live.deliver(vec![], Turn::default()).unwrap());
        let start = Instant::now();
        for record in &expected[1..] {
            records.push(live.deliver(vec![], record.turn.clone()).unwrap());
        }
        let prefix_ns = start.elapsed().as_nanos();
        let start = Instant::now();
        let retained = live.deliver(vec![], timer.clone()).unwrap();
        let retained_ns = start.elapsed().as_nanos();
        assert_eq!(retained, save);
        drop(live);
        assert_eq!(records, expected);

        let mut fresh = Session::new(|cx| sequential(cx, n));
        let start = Instant::now();
        let recovered = fresh.deliver(records, timer.clone()).unwrap();
        let replay_ns = start.elapsed().as_nanos();
        assert_eq!(recovered, save);
        if round != 0 {
            println!(
                r#"{{"name":"rust-sdk","size":{n},"setupNs":{setup_ns},"prefixNs":{prefix_ns},"retainedNs":{retained_ns},"replayNs":{replay_ns}}}"#
            );
        }
    }
}

//! Native SDK vs. typed command control. Both use the same scripted in-memory host.
use futures_util::future::join;
use std::{hint::black_box, time::Instant};
use workflow_sdk::{Effect, Job, Record, Session, Turn, Workflow};
use workflow_sdk_core::{Action, Call, Engine, Input, Reply};

#[path = "bench/boundaries.rs"]
mod boundaries;
#[path = "bench/history.rs"]
mod history;

async fn example(cx: Workflow) -> i32 {
    let (a, b) = join(cx.step("lookup", 1), cx.step("lookup", 2)).await;
    cx.sleep(1000).await;
    cx.step("save", a * 100 + b + cx.now_ms() as i32).await
}

fn native() -> impl FnMut(Vec<Record>, Turn) -> Record {
    let mut session = Session::new(example);
    move |history, turn| session.deliver(history, turn).unwrap()
}

// Control: feed the guest's known responses directly, without a Rust future.
fn scripted() -> impl FnMut(Vec<Record>, Turn) -> Record {
    let mut engine = Engine::default();
    let mut replies = [
        Reply {
            calls: vec![
                Call::Step {
                    name: "lookup".into(),
                    input: 1,
                },
                Call::Step {
                    name: "lookup".into(),
                    input: 2,
                },
            ],
            result: None,
        },
        Reply::default(),
        Reply {
            calls: vec![Call::Sleep { delay_ms: 1000 }],
            result: None,
        },
        Reply {
            calls: vec![Call::Step {
                name: "save".into(),
                input: 2132,
            }],
            result: None,
        },
        Reply {
            calls: vec![],
            result: Some(2132),
        },
    ]
    .into_iter();
    move |history, turn| {
        let mut input = Input::Deliver { history, turn };
        loop {
            match engine.advance(input).unwrap() {
                Action::Activate { .. } => input = Input::Reply(replies.next().unwrap()),
                Action::Commit(record) => return record,
            }
        }
    }
}

fn run<F: FnMut(Vec<Record>, Turn) -> Record>(new: fn() -> F, restore: bool) -> Vec<Record> {
    let mut deliver = new();
    let mut log = Vec::new();
    let mut history = Vec::new();
    let mut turn = Turn::default();
    let mut ready = Vec::new();
    loop {
        log.push(deliver(std::mem::take(&mut history), turn));
        let record = log.last().unwrap();
        if record.result.is_some() {
            return log;
        }
        for effect in &record.effects {
            match *effect {
                Effect::Step {
                    id,
                    ref name,
                    input,
                } => {
                    let value = match name.as_str() {
                        "lookup" => input + 10,
                        "save" => input,
                        _ => panic!("unexpected step"),
                    };
                    ready.push(Job::Step { id, value });
                }
                Effect::Arm { id, .. } => ready.push(Job::Timer { id }),
                _ => panic!("unexpected effect in the reverse-join scenario"),
            }
        }
        // LIFO: resolve B before A, with one distinct logical turn for each.
        let job = ready.pop().unwrap();
        let now_ms = match record.effects.as_slice() {
            [Effect::Arm { deadline_ms, .. }] => {
                if restore {
                    drop(deliver);
                    deliver = new();
                    history = log.clone();
                }
                *deadline_ms
            }
            _ => record.turn.now_ms + 10,
        };
        turn = Turn {
            now_ms,
            jobs: vec![job],
        };
    }
}

fn verify() {
    boundaries::verify();
    let golden: Vec<Record> =
        serde_json::from_str(include_str!("../fixtures/reverse-join.json")).unwrap();
    for restore in [false, true] {
        assert_eq!(run(native, restore), golden);
        assert_eq!(run(scripted, restore), golden);
    }
}

#[test]
fn matches_shared_trace() {
    verify();
}

fn main() {
    let mut args = std::env::args().skip(1);
    if args.next().as_deref() == Some("--history") {
        let rounds = args.next().expect("rounds").parse().expect("round count");
        for size in args {
            history::measure(size.parse().expect("prefix length"), rounds);
        }
        return;
    }
    verify();
    if std::env::args().any(|arg| arg == "--check") {
        return;
    }
    type Case = (&'static str, fn(bool) -> Vec<Record>);
    for restore in [false, true] {
        let mut cases: [Case; 2] = [
            ("core", |r| run(scripted, r)),
            ("rust-sdk", |r| run(native, r)),
        ];
        for round in 0..35 {
            cases.reverse();
            for (name, run) in cases {
                let start = Instant::now();
                for _ in 0..1000 {
                    black_box(run(restore));
                }
                if round >= 5 {
                    let ns = start.elapsed().as_nanos() / 1000;
                    println!(r#"{{"name":"{name}","restore":{restore},"ns":{ns}}}"#);
                }
            }
        }
    }
}

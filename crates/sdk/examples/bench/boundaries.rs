//! The Rust equivalent of one microtask yield between the first resolution
//! and observing whether `stop` has run. No host timer or new durable call.
use futures_util::future::join;
use std::{cell::Cell, collections::BTreeMap, future::poll_fn, task::Poll};
use workflow_sdk::{Payload, Record, Session, Workflow};

async fn observe(cx: Workflow) -> i32 {
    let stopped = Cell::new(false);
    let (saved, ()) = join(
        async {
            cx.step("first", 1).await;
            let mut yielded = false;
            poll_fn(|task| {
                if yielded {
                    return Poll::Ready(());
                }
                yielded = true;
                task.waker().wake_by_ref();
                Poll::Pending
            })
            .await;
            cx.step("save", i32::from(stopped.get())).await
        },
        async {
            cx.step("stop", 2).await;
            stopped.set(true);
        },
    )
    .await;
    saved
}

async fn control(cx: Workflow) -> i32 {
    let value = cx.hook("approval").await;
    cx.retrying_step("save", value, 1, 25).await
}

async fn document(cx: Workflow<Payload>) -> Payload {
    let document = cx.hook("document").await;
    cx.step("store", document).await
}

fn check<P, F>(json: &str, program: fn(Workflow<P>) -> F)
where
    P: Clone + Default + Eq + std::fmt::Debug + serde::de::DeserializeOwned,
    F: Future<Output = P>,
{
    let traces: BTreeMap<String, Vec<Record<P>>> = serde_json::from_str(json).unwrap();
    for (name, trace) in traces {
        for cut in 0..trace.len() {
            let mut session = Session::new(program);
            let mut history = trace[..cut].to_vec();
            for expected in &trace[cut..] {
                let actual = session
                    .deliver(std::mem::take(&mut history), expected.turn.clone())
                    .unwrap();
                assert_eq!(&actual, expected, "{name} after {cut} turns");
            }
        }
    }
}

pub fn verify() {
    check(include_str!("../../fixtures/payloads.json"), document);
    check(
        include_str!("../../fixtures/activation-boundaries.json"),
        observe,
    );
    check(include_str!("../../fixtures/control.json"), control);
}

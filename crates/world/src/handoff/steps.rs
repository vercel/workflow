//! Bounded inline fan-out. Body threads have no access to the writer or
//! replay session. Only this delivery's thread can publish a completion.
use std::{collections::HashMap, sync::mpsc, thread};

use anyhow::{Context, Result, ensure};
use workflow_sdk_core::spec9::{
    Event, Kind,
    live::{Input, Invocation},
};
use workflow_sdk_payload::{Payload, storage::SdkCodec};

use super::{Change, Host, StepOutcome, World, Writer, checked};

/// Optional thread-safe body executor. The scheduler and the World stay
/// on the calling thread. Setting the width to one uses `Host::execute`.
pub trait ConcurrentSteps: Sync {
    fn max_concurrency(&self) -> usize;
    fn execute_step(&self, name: &str, correlation_id: &str, args: &Payload)
    -> Result<StepOutcome>;
}

pub(super) struct Step {
    pub id: String,
    name: String,
    args: Payload,
    attempt: u32,
    frame: Option<Vec<u8>>,
}

struct Completion {
    outcome: StepOutcome,
    frame: Vec<u8>,
}

impl Completion {
    fn encode(codec: &SdkCodec, outcome: StepOutcome) -> Result<Self> {
        let frame = match &outcome {
            StepOutcome::Completed(value) => codec.encode(&checked(value.clone())?, false)?,
            StepOutcome::Failed(error) => codec.encode_failure(error)?,
        };
        Ok(Self { outcome, frame })
    }
}

pub(super) fn prepare(
    items: Vec<Invocation<Payload>>,
    open: &HashMap<String, (String, u32)>,
    message: Option<&str>,
    budget: usize,
    host: &impl Host,
    codec: &SdkCodec,
) -> Result<Vec<Step>> {
    let width = host
        .concurrent_steps()
        .map_or(1, ConcurrentSteps::max_concurrency);
    ensure!(width > 0 && budget > 0, "empty step budget");
    let limit = items.len().min(budget).min(width);
    let mut batch = Vec::with_capacity(limit);
    // Validate ownership across the whole suspension before claiming
    // anything. Don't run a fresh sibling alongside a foreign attempt.
    for item in items {
        let Invocation::Step {
            correlation_id: id,
            step_name: name,
            args,
            has_created_event,
        } = item
        else {
            anyhow::bail!("expected only inline steps")
        };
        let attempt = if has_created_event {
            let owner = message.context("expected a new serial step or a waiting hook")?;
            let (previous, count) = open.get(&id).context("not a restartable inline step")?;
            ensure!(
                previous == owner && *count < i32::MAX as u32,
                "step belongs to another owner"
            );
            count + 1
        } else {
            1
        };
        if batch.len() < limit {
            let args = checked(args)?;
            let frame = if has_created_event {
                None
            } else {
                Some(codec.encode(&args, true)?)
            };
            batch.push(Step {
                id,
                name,
                args,
                attempt,
                frame,
            });
        }
    }
    Ok(batch)
}

impl<W: World> Writer<'_, W> {
    fn step_event(&self, id: &str, created_at: u64, kind: Kind<Payload>) -> Event<Payload> {
        Event {
            event_id: format!("evnt_{:026}", self.fence.cursor.seq),
            run_id: self.fence.run.clone(),
            spec_version: 9,
            created_at,
            consumed_through: None,
            correlation_id: Some(id.into()),
            kind,
        }
    }

    pub(super) fn steps(
        &mut self,
        codec: &SdkCodec,
        host: &mut impl Host,
        message: Option<&str>,
        batch: &mut [Step],
    ) -> Result<Input<Payload>> {
        ensure!(
            self.remaining > 2 * batch.len() as u64,
            "SDK event limit reached"
        );
        let after = self.fence.cursor.seq;
        let mut events = Vec::with_capacity(2 * batch.len());
        let manual;
        let owner = match message {
            Some(owner) => owner,
            None => {
                manual = format!("msg_{}", ulid::Ulid::new());
                &manual
            }
        };
        // Commit all claims in issue order before entering any body. A
        // partial failure here leaves restartable claims and no effects.
        for step in batch.iter_mut() {
            let Step {
                id, name, attempt, ..
            } = step;
            let first = *attempt == 1;
            let change = if first {
                Change::Start { id, name, owner }
            } else {
                Change::Restart {
                    id,
                    name,
                    owner,
                    attempt: *attempt,
                }
            };
            let at = self.append(change, step.frame.take())?;
            events.push(self.step_event(
                id,
                at,
                Kind::StepStarted {
                    step_name: Some(name.clone()),
                    inline: first.then_some(true),
                    input: first.then(|| step.args.clone()),
                    attempt: *attempt,
                },
            ));
        }
        let mut finish = |step: &Step, result: Completion| -> Result<()> {
            let id = &step.id;
            let name = &step.name;
            let attempt = step.attempt;
            let step_name = Some(name.clone());
            let (change, kind) = match result.outcome {
                StepOutcome::Completed(result) => (
                    Change::Finish { id, name, attempt },
                    Kind::StepCompleted { step_name, result },
                ),
                StepOutcome::Failed(error) => (
                    Change::Reject { id, name, attempt },
                    Kind::StepFailed {
                        step_name,
                        attempt,
                        error,
                    },
                ),
            };
            let at = self.append(change, Some(result.frame))?;
            events.push(self.step_event(id, at, kind));
            Ok(())
        };
        if let [step] = batch {
            let result = host.execute(&step.name, &step.id, &step.args)?;
            finish(step, Completion::encode(codec, result)?)?;
        } else {
            let executor = host
                .concurrent_steps()
                .context("missing concurrent step executor")?;
            run_batch(executor, codec, batch, finish)?;
        }
        Ok(Input::Append { after, events })
    }
}

fn run_batch(
    executor: &dyn ConcurrentSteps,
    codec: &SdkCodec,
    batch: &[Step],
    mut finish: impl FnMut(&Step, Completion) -> Result<()>,
) -> Result<()> {
    thread::scope(|scope| {
        let (sender, results) = mpsc::channel();
        let mut failure = None;
        for step in batch {
            let sender = sender.clone();
            let spawned = thread::Builder::new().spawn_scoped(scope, move || {
                let result = executor
                    .execute_step(&step.name, &step.id, &step.args)
                    .and_then(|result| Completion::encode(codec, result));
                // The writer drops the receiver on a rejected or uncertain write.
                let _ = sender.send((step, result));
            });
            if let Err(err) = spawned {
                failure = Some(err.into());
                break;
            }
        }
        drop(sender);
        for (step, result) in results {
            match result {
                Ok(value) => finish(step, value)?,
                Err(err) => {
                    // Preserve other successful outcomes on a body error.
                    // Redelivery retries only the remaining open claims.
                    failure.get_or_insert(err);
                }
            }
        }
        failure.map_or(Ok(()), Err)
    })
}

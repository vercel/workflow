//! Bounded inline fan-out. Body threads have no access to the writer or
//! replay session. Only this delivery's thread can publish a completion.
use std::{collections::HashMap, sync::mpsc, thread};

use anyhow::{Context, Result, ensure};
use workflow_sdk_core::spec9::{
    Event, Kind,
    live::{Input, Invocation},
};
use workflow_sdk_payload::{Payload, storage::SdkCodec};

use super::{
    Background, Change, Host, PendingStep, RetryExpiry, RetryPolicy, StepOutcome, World, Writer,
    checked, retry,
};

/// Optional thread-safe body executor. The scheduler and the World stay
/// on the calling thread. Setting the width to one uses `Host::execute`.
pub trait ConcurrentSteps: Sync {
    fn max_concurrency(&self) -> usize;
    fn execute_step(
        &self,
        name: &str,
        correlation_id: &str,
        attempt: u32,
        args: &Payload,
    ) -> Result<StepOutcome>;
}

pub(super) struct Step {
    pub id: String,
    name: String,
    args: Payload,
    attempt: u32,
    frame: Option<Vec<u8>>,
    policy: Option<RetryPolicy>,
}

pub(super) struct Completion {
    kind: Kind<Payload>,
    frame: Vec<u8>,
}

impl Completion {
    pub(super) fn encode(
        codec: &SdkCodec,
        name: &str,
        attempt: u32,
        policy: Option<RetryPolicy>,
        expiry: Option<RetryExpiry>,
        outcome: StepOutcome,
    ) -> Result<Self> {
        let step_name = Some(name.to_owned());
        let (kind, frame) = match outcome {
            StepOutcome::Completed(value) => {
                let result = checked(value)?;
                let frame = codec.encode(&result, false)?;
                (Kind::StepCompleted { step_name, result }, frame)
            }
            StepOutcome::Failed(error) => {
                let frame = codec.encode_failure(&error)?;
                (
                    Kind::StepFailed {
                        step_name,
                        attempt,
                        error,
                    },
                    frame,
                )
            }
            StepOutcome::Retry(error) => retry::outcome(
                codec,
                name,
                attempt,
                policy.context("step has no retry policy")?,
                expiry,
                error,
            )?,
        };
        Ok(Self { kind, frame })
    }

    pub(super) fn commit(
        self,
        writer: &mut Writer<'_, impl World>,
        id: &str,
        name: &str,
        attempt: u32,
        receipts: Option<&mut super::Receipts<'_>>,
    ) -> Result<Event<Payload>> {
        let change = match &self.kind {
            Kind::StepCompleted { .. } => Change::Finish { id, name, attempt },
            Kind::StepFailed { .. } => Change::Reject {
                id,
                name,
                attempt,
                started: attempt,
            },
            Kind::StepRetrying {
                retry_after: Some(at),
                ..
            } => Change::Retry {
                id,
                name,
                attempt,
                retry_after: *at,
            },
            _ => unreachable!(),
        };
        let at = writer.commit(change, Some(self.frame), receipts)?;
        Ok(writer.event(id, at, self.kind))
    }
}

pub(super) fn prepare(
    items: Vec<Invocation<Payload>>,
    open: &HashMap<String, (String, u32)>,
    background: &HashMap<String, Background>,
    message: Option<&str>,
    budget: usize,
    host: &impl Host,
    codec: &SdkCodec,
) -> Result<(Vec<Step>, Vec<PendingStep>)> {
    let width = host
        .concurrent_steps()
        .map_or(1, ConcurrentSteps::max_concurrency);
    ensure!(width > 0 && budget > 0, "empty step budget");
    let limit = items.len().min(budget).min(width);
    let mut batch = Vec::with_capacity(limit);
    let mut pending = Vec::new();
    // Validate ownership across the whole suspension before claiming
    // anything. Don't run a fresh sibling alongside a foreign attempt.
    for item in items {
        let Invocation::Step {
            correlation_id: id,
            step_name: name,
            args,
            has_created_event,
            inline_retry,
        } = item
        else {
            anyhow::bail!("expected a step-only group")
        };
        if has_created_event {
            // A sibling wake cannot take over a queued body. A promotion
            // made by this guest is newer than the loaded ownership map.
            let state = background.get(&id).cloned().or_else(|| {
                inline_retry.map(|(attempt, due)| Background::Retrying {
                    attempt,
                    due,
                    stamped_at: None,
                })
            });
            if let Some(state) = state {
                ensure!(
                    message.is_some(),
                    "a background step requires a queue delivery"
                );
                pending.push(PendingStep { id, name, state });
                continue;
            }
        }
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
                policy: host.retry_policy(&name),
                id,
                name,
                args,
                attempt,
                frame,
            });
        }
    }
    Ok((batch, pending))
}

impl<W: World> Writer<'_, W> {
    pub(super) fn steps(
        &mut self,
        codec: &SdkCodec,
        host: &mut impl Host,
        message: Option<&str>,
        batch: &mut [Step],
        waits: &mut super::waits::Group,
    ) -> Result<Input<Payload>> {
        let after = self.fence.cursor.seq;
        let mut events = Vec::with_capacity(2 * batch.len());
        waits.register(self, Some(&mut events))?;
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
            events.push(self.event(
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
        // Step starts precede wait creations, but no body may run until
        // all its sibling deadlines have been committed.
        waits.create(self, Some(&mut events))?;
        let expiry = self.world.retry_expiry();
        let mut finish = |step: &Step, result: Completion| -> Result<()> {
            let mut receipts = super::Receipts::new(codec, &mut waits.hooks);
            let event = result.commit(
                self,
                &step.id,
                &step.name,
                step.attempt,
                Some(&mut receipts),
            )?;
            events.append(&mut receipts.events);
            events.push(event);
            Ok(())
        };
        if let [step] = batch {
            let result = host.execute(&step.name, &step.id, step.attempt, &step.args)?;
            finish(
                step,
                Completion::encode(codec, &step.name, step.attempt, step.policy, expiry, result)?,
            )?;
        } else {
            let executor = host
                .concurrent_steps()
                .context("missing concurrent step executor")?;
            run_batch(executor, codec, batch, expiry, finish)?;
        }
        Ok(Input::Append { after, events })
    }
}

fn run_batch(
    executor: &dyn ConcurrentSteps,
    codec: &SdkCodec,
    batch: &[Step],
    expiry: Option<RetryExpiry>,
    mut finish: impl FnMut(&Step, Completion) -> Result<()>,
) -> Result<()> {
    thread::scope(|scope| {
        let (sender, results) = mpsc::channel();
        let mut failure = None;
        for step in batch {
            let sender = sender.clone();
            let spawned = thread::Builder::new().spawn_scoped(scope, move || {
                let result = executor
                    .execute_step(&step.name, &step.id, step.attempt, &step.args)
                    .and_then(|result| {
                        Completion::encode(
                            codec,
                            &step.name,
                            step.attempt,
                            step.policy,
                            expiry,
                            result,
                        )
                    });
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

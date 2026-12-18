//! An inline retry transfers the step to a keyed SDK execution message.
//! Only that message can start subsequent attempts. Its input and attempt
//! number are recovered from committed events, never trusted from the queue.
use anyhow::{Context, Result, bail, ensure};
use serde_json::json;
use workflow_sdk_core::spec9::{Event, Kind, dispatch};
use workflow_sdk_payload::{Payload, storage::SdkCodec};

use super::{Action, Change, Host, Outcome, World, Writer, now, steps::Completion};

#[derive(Clone, Copy)]
pub struct RetryPolicy {
    pub retries: u32,
    pub delay_ms: u64,
}

#[derive(Clone, Copy)]
pub enum RetryExpiry {
    /// The first retry creates a message after the body returns.
    RetentionSeconds(u32),
    /// A later retry keeps that same message and its original expiry.
    AtMillis(u64),
}

impl RetryExpiry {
    fn exceeded(self, now: u64, due: u64) -> bool {
        match self {
            Self::RetentionSeconds(seconds) => {
                dispatch::retry_outlives_message(Some(now), seconds, due)
            }
            Self::AtMillis(at) => {
                due > at.saturating_sub(u64::from(dispatch::RETRY_EXPIRY_SLACK_SECONDS) * 1000)
            }
        }
    }
}

#[derive(Clone)]
pub struct RetryMessage {
    pub id: String,
    pub name: String,
}

pub struct PendingRetry {
    pub id: String,
    pub name: String,
    pub attempt: u32,
    pub due: u64,
}

pub(super) fn outcome(
    codec: &SdkCodec,
    name: &str,
    attempt: u32,
    policy: RetryPolicy,
    expiry: Option<RetryExpiry>,
    error: Payload,
) -> Result<(Kind<Payload>, Vec<u8>)> {
    let now = now()?;
    let due = now
        .checked_add(policy.delay_ms)
        .filter(|at| *at <= 8_640_000_000_000_000)
        .context("invalid step retry deadline")?;
    let mut cause = error.value()?;
    ensure!(cause["name"] == "RetryableError", "invalid retry request");
    cause["retryAfter"] = due.into();
    let step_name = Some(name.to_owned());
    let retries = policy.retries;
    if attempt > retries || expiry.is_some_and(|limit| limit.exceeded(now, due)) {
        let word = if retries == 1 { "retry" } else { "retries" };
        let reason = cause["message"].as_str().context("missing retry message")?;
        let message = if attempt > retries {
            format!("Step \"{name}\" failed after {retries} {word}: {reason}")
        } else {
            format!(
                "Step \"{name}\" could not be retried: its next attempt is past the retention of its queue message: {reason}"
            )
        };
        let error = Payload::new(json!({"name":"FatalError","message":message,"cause":cause}))?;
        let frame = codec.encode_failure(&error)?;
        Ok((
            Kind::StepFailed {
                step_name,
                attempt,
                error,
            },
            frame,
        ))
    } else {
        let frame = codec.encode_failure(&Payload::new(cause)?)?;
        Ok((
            Kind::StepRetrying {
                step_name,
                attempt: Some(attempt),
                retry_after: Some(due),
            },
            frame,
        ))
    }
}

impl<W: World> Writer<'_, W> {
    pub(super) fn retry_job(
        &mut self,
        codec: &SdkCodec,
        host: &mut impl Host,
        target: RetryMessage,
        events: &[Event<Payload>],
    ) -> Result<Outcome> {
        let RetryMessage { id, name } = target;
        let policy = host
            .retry_policy(&name)
            .context("unregistered retry step")?;
        let mut input = None;
        let mut starts = 0u32;
        let mut due = None;
        let mut promoted = false;
        let mut rows = Vec::new();
        for event in events
            .iter()
            .filter(|e| e.correlation_id.as_ref() == Some(&id))
        {
            let kind = match &event.kind {
                Kind::StepStarted {
                    step_name,
                    attempt,
                    inline,
                    input: args,
                } => {
                    ensure!(
                        step_name.as_ref() == Some(&name)
                            && starts.checked_add(1) == Some(*attempt)
                            && due.is_none_or(|at| event.created_at >= at),
                        "invalid retry start"
                    );
                    let first = starts == 0;
                    if first {
                        ensure!(*inline == Some(true), "expected an inline step creation");
                        input = Some(args.as_ref().context("missing inline input")?);
                    } else {
                        ensure!(
                            args.is_none() && *inline != Some(true),
                            "unexpected retry input"
                        );
                    }
                    starts = *attempt;
                    due = None;
                    dispatch::Event::Started { inline: first }
                }
                Kind::StepRetrying {
                    step_name,
                    attempt,
                    retry_after,
                } => {
                    ensure!(
                        starts > 0
                            && due.is_none()
                            && *attempt == Some(starts)
                            && step_name.as_ref() == Some(&name)
                            && retry_after.is_some(),
                        "invalid step retry"
                    );
                    promoted = true;
                    due = *retry_after;
                    dispatch::Event::Retrying {
                        stamped: true,
                        retry_after: due,
                    }
                }
                Kind::StepCompleted { .. } | Kind::StepFailed { .. } => dispatch::Event::Terminal,
                _ => bail!("unexpected retry event"),
            };
            rows.push(dispatch::Row {
                id: id.clone(),
                at: Some(event.created_at),
                event: kind,
            });
        }
        ensure!(promoted, "step has no committed retry");
        let mut step_ids = vec![];
        let action = match dispatch::delivery(&rows, &id, policy.retries, now()?) {
            dispatch::Decision::Ack { .. } => Action::Ignored,
            dispatch::Decision::Redeliver { .. } => Action::Retrying {
                wake_at_ms: due.context("missing retry deadline")?,
                pending: vec![],
            },
            dispatch::Decision::Run { attempt, .. } => {
                ensure!(self.remaining > 2, "SDK event limit reached");
                let args = input.context("missing retry input")?;
                self.append(
                    Change::RetryStart {
                        id: &id,
                        name: &name,
                        attempt,
                        retry_after: due,
                    },
                    None,
                )?;
                let result = host.execute(&name, &id, attempt, args)?;
                let completion = Completion::encode(
                    codec,
                    &name,
                    attempt,
                    Some(policy),
                    self.world.retry_expiry(),
                    result,
                )?;
                let event = completion.commit(self, &id, &name, attempt)?;
                step_ids.push(id.clone());
                match event.kind {
                    Kind::StepRetrying {
                        retry_after: Some(wake_at_ms),
                        ..
                    } => Action::Retrying {
                        wake_at_ms,
                        pending: vec![],
                    },
                    _ => Action::Step(id),
                }
            }
            dispatch::Decision::Fail {
                reason: "max-retries",
                attempt,
                ..
            } if due.is_none() => {
                // The last allowed start committed without a result. Close
                // that claim without manufacturing another body start.
                let error = Payload::new(json!({"name":"FatalError","message":
                    format!("Step \"{name}\" exhausted its retry budget: attempt {starts} recorded no result")}))?;
                self.append(
                    Change::Reject {
                        id: &id,
                        name: &name,
                        attempt,
                        started: starts,
                    },
                    Some(codec.encode_failure(&error)?),
                )?;
                Action::Step(id)
            }
            _ => bail!("unsupported retry or incompatible step policy"),
        };
        Ok(Outcome {
            cursor: self.fence.cursor,
            action,
            step_ids,
        })
    }
}

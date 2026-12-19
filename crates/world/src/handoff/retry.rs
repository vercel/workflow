//! A background step starts from a separate creation or an inline retry.
//! The log supplies the input and attempt, even when a queue includes copies.
use anyhow::{Context, Result, bail, ensure};
use serde_json::{Value, json};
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

#[derive(Clone)]
pub struct StepMessage {
    pub id: String,
    pub name: String,
    creation: Option<String>,
    retry_hint: bool,
}

impl From<RetryMessage> for StepMessage {
    fn from(message: RetryMessage) -> Self {
        Self {
            id: message.id,
            name: message.name,
            creation: None,
            retry_hint: true,
        }
    }
}

impl StepMessage {
    /// Parse only dispatch identity. The optional event ID must match the
    /// creation in the committed log before the body can run.
    pub fn parse(payload: &Value) -> Result<Option<Self>> {
        let Some(id) = payload.get("stepId") else {
            ensure!(
                ["stepName", "stepAttempt", "stepCreatedEventId", "stepInput"]
                    .iter()
                    .all(|key| payload.get(key).is_none()),
                "missing queued step ID"
            );
            return Ok(None);
        };
        let id = id.as_str().context("invalid queued step ID")?;
        ensure!(
            id.strip_prefix("step_")
                .is_some_and(|s| s.parse::<ulid::Ulid>().is_ok())
                && payload.get("runInput").is_none()
                && payload.get("waitContinuation").is_none(),
            "invalid queued step"
        );
        let name = payload["stepName"]
            .as_str()
            .filter(|s| !s.is_empty())
            .context("missing queued step name")?;
        let hint = payload
            .get("stepAttempt")
            .map(|v| {
                v.as_u64()
                    .filter(|n| (1..=u32::MAX as u64).contains(n))
                    .context("invalid queued attempt")
            })
            .transpose()?
            .unwrap_or(1);
        let creation = payload
            .get("stepCreatedEventId")
            .map(|v| {
                v.as_str()
                    .context("invalid step creation ID")
                    .map(str::to_owned)
            })
            .transpose()?;
        Ok(Some(Self {
            id: id.into(),
            name: name.into(),
            creation,
            retry_hint: hint > 1,
        }))
    }
}

#[derive(Clone)]
pub enum Background {
    Created {
        event_id: String,
        at: u64,
    },
    Running,
    Retrying {
        attempt: u32,
        due: u64,
        stamped_at: Option<u64>,
    },
}

pub struct PendingStep {
    pub id: String,
    pub name: String,
    pub state: Background,
}

impl PendingStep {
    pub fn retry(id: &str, name: &str, attempt: u32, due: u64) -> Self {
        Self {
            id: id.into(),
            name: name.into(),
            state: Background::Retrying {
                attempt,
                due,
                stamped_at: None,
            },
        }
    }

    /// Both queue transports use SDK step identity. Re-sends refer back
    /// to the creation; they never carry another copy of the input.
    pub fn message(&self, resend: bool) -> Result<Value> {
        let mut body = json!({"stepId":self.id,"stepName":self.name});
        match &self.state {
            Background::Created { event_id, .. } => body["stepCreatedEventId"] = json!(event_id),
            Background::Retrying { attempt, .. } => {
                body["stepAttempt"] = attempt
                    .checked_add(1)
                    .context("step attempt overflow")?
                    .into()
            }
            Background::Running => bail!("cannot resend an active step"),
        }
        if resend {
            body["stepResent"] = true.into();
        }
        Ok(body)
    }

    /// A remote queue can only repair a missing send while its original
    /// key still deduplicates. Never send a second copy of a running step.
    pub fn can_resend(&self, now: u64) -> bool {
        let at = match self.state {
            Background::Created { at, .. } => at,
            Background::Retrying {
                stamped_at: Some(at),
                ..
            } => at,
            _ => return false,
        };
        now.saturating_sub(at) < dispatch::RESEND_MAX_AGE_MS
    }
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
    pub(super) fn step_job(
        &mut self,
        codec: &SdkCodec,
        host: &mut impl Host,
        target: StepMessage,
        events: &[Event<Payload>],
        queued: bool,
    ) -> Result<Outcome> {
        let StepMessage {
            id,
            name,
            creation,
            retry_hint,
        } = target;
        let policy = host
            .retry_policy(&name)
            .context("unregistered background step")?;
        let mut input = None;
        let mut starts = 0u32;
        let mut due = None;
        let mut promoted = false;
        let mut separate = false;
        let mut settled = false;
        let mut rows = Vec::new();
        for event in events
            .iter()
            .filter(|e| e.correlation_id.as_ref() == Some(&id))
        {
            ensure!(!settled, "step event after terminal result");
            let kind = match &event.kind {
                Kind::StepCreated {
                    step_name,
                    input: args,
                    input_unavailable,
                } => {
                    ensure!(
                        input.is_none()
                            && step_name == &name
                            && !input_unavailable
                            && creation
                                .as_ref()
                                .is_none_or(|expected| expected == &event.event_id),
                        "mismatched background step creation"
                    );
                    separate = true;
                    input = Some(args);
                    dispatch::Event::Created { inline: false }
                }
                Kind::StepStarted {
                    step_name,
                    attempt,
                    inline,
                    input: args,
                } => {
                    ensure!(
                        step_name.as_ref().is_none_or(|n| n == &name)
                            && starts.checked_add(1) == Some(*attempt)
                            && due.is_none_or(|at| event.created_at >= at),
                        "invalid background step start"
                    );
                    let first_inline = starts == 0 && !separate;
                    if first_inline {
                        ensure!(
                            *inline == Some(true)
                                && step_name.as_ref() == Some(&name)
                                && creation.is_none(),
                            "expected an inline step creation"
                        );
                        input = Some(args.as_ref().context("missing inline input")?);
                    } else {
                        ensure!(
                            args.is_none() && *inline != Some(true),
                            "unexpected retry input"
                        );
                    }
                    starts = *attempt;
                    due = None;
                    dispatch::Event::Started {
                        inline: first_inline,
                    }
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
                Kind::StepCompleted { step_name, .. } | Kind::StepFailed { step_name, .. } => {
                    ensure!(
                        starts > 0 && step_name.as_ref().is_none_or(|n| n == &name),
                        "mismatched background result"
                    );
                    settled = true;
                    dispatch::Event::Terminal
                }
                _ => bail!("unexpected background step event"),
            };
            rows.push(dispatch::Row {
                id: id.clone(),
                at: Some(event.created_at),
                event: kind,
            });
        }
        // A step message cannot adopt an open inline claim. Only a
        // committed retry can transfer it from its orchestrator.
        ensure!(
            (queued || settled) && (separate || (retry_hint && promoted)),
            "step has no committed background creation or retry"
        );
        let mut step_ids = vec![];
        let action = match dispatch::delivery(&rows, &id, policy.retries, now()?) {
            dispatch::Decision::Ack { .. } => Action::Ignored,
            dispatch::Decision::Redeliver { .. } => Action::Retrying {
                wake_at_ms: due.context("missing retry deadline")?,
                pending: vec![],
            },
            dispatch::Decision::Run { attempt, .. } => {
                ensure!(self.remaining > 2, "SDK event limit reached");
                let args = input.context("missing background input")?;
                self.append(
                    if attempt == 1 {
                        Change::BackgroundStart {
                            id: &id,
                            name: &name,
                        }
                    } else {
                        Change::RetryStart {
                            id: &id,
                            name: &name,
                            attempt,
                            retry_after: due,
                        }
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
                let event = completion.commit(self, &id, &name, attempt, None)?;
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
            waits: vec![],
            pending_hooks: vec![],
        })
    }
}

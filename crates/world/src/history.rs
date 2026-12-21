//! Project a storage-independent stream of SDK events onto the replay engine.
use crate::handoff::Background;
use anyhow::{Context, Result, bail, ensure};
use serde::Deserialize;
use serde_json::Value;
use std::collections::HashMap;
use workflow_sdk_core::spec9::{Clock, Event, History, Kind, Replay, Status, first_ulid};
use workflow_sdk_payload::{Node, Payload, storage::SdkCodec};

fn text(value: &Value) -> Result<&str> {
    value.as_str().context("expected SDK string")
}

fn millis(value: &Value) -> Result<u64> {
    value
        .as_u64()
        .context("expected SDK timestamp in milliseconds")
}

// Match the SDK handler: a stamped engine wins. An unstamped run uses
// the deployment's WORKFLOW_VM, defaulting to Node. Older QuickJS runs
// without the delivery-clock stamp retain their read clock.
fn clock(context: &Value) -> Result<Clock> {
    ensure!(context.is_object(), "missing SDK execution context");
    let vm = match context.get("workflowVm") {
        Some(value) => text(value)?.to_owned(),
        None => std::env::var("WORKFLOW_VM")
            .ok()
            .filter(|vm| !vm.is_empty())
            .unwrap_or_else(|| "node".into()),
    };
    match vm.as_str() {
        "node" | "rust" | "go" | "python" => Ok(Clock::Delivery),
        "quickjs" if context["quickjsClock"] == "delivery" => Ok(Clock::Delivery),
        "quickjs" => Ok(Clock::Read),
        _ => bail!("unsupported workflow VM"),
    }
}

/// Only the initial arguments and guest activations need to cross a binding.
/// The recorded output stays in the verifier until the guest has returned.
pub struct SdkReplay {
    pub workflow_name: String,
    pub arguments: Payload,
    pub spec_version: u32,
    pub seq: u64,
    pub expected_status: Option<Status>,
    pub engine: Replay<Payload>,
}

pub struct Snapshot {
    pub(crate) history: History<Payload>,
    pub(crate) arguments: Payload,
    pub(crate) context: Value,
    pub(crate) seq_in_band: u64,
    pub(crate) expected_status: Option<Status>,
    pub(crate) open_steps: HashMap<String, (String, u32)>,
    pub(crate) background: HashMap<String, Background>,
    // Presence distinguishes recorded waits from ones created in this
    // delivery, even when an older producer omitted the creator stamp.
    pub(crate) wait_creators: HashMap<String, Option<String>>,
}

pub struct Run {
    pub run_id: String,
    pub workflow_name: String,
    pub deployment_id: String,
    pub spec_version: u32,
    pub status: String,
    pub seq: u64,
    pub seq_in_band: u64,
}

/// The single opaque SDK frame in a supported event. The storage
/// envelope (e.g. CBOR tag 64) never reaches the payload decoder.
pub fn payload_field(event_type: &str) -> Option<&'static str> {
    match event_type {
        "run_created" | "step_created" | "step_started" => Some("input"),
        "run_completed" => Some("output"),
        "run_failed" | "step_failed" => Some("error"),
        "step_completed" => Some("result"),
        "hook_received" => Some("payload"),
        _ => None,
    }
}

/// Adapters normalize dates to milliseconds and detach the payload from
/// the metadata, so a binary World never has to transcode it through JSON.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Document {
    pub event_id: String,
    pub run_id: String,
    pub spec_version: u32,
    pub created_at: u64,
    pub consumed_through: Option<u64>,
    pub correlation_id: Option<String>,
    pub event_type: String,
    #[serde(default)]
    pub event_data: Value,
    #[serde(skip)]
    pub frame: Option<Vec<u8>>,
}

// Do not turn an unsupported JS object into a plausible plain dictionary.
pub(crate) fn portable(value: &Node) -> bool {
    match value {
        Node::Array(items) => items.iter().all(portable),
        Node::Object(map) => !map.contains_key("$workflow") && map.values().all(portable),
        _ => true,
    }
}

pub fn checked(value: Payload) -> Result<Payload> {
    ensure!(portable(value.node()?), "payload requires a JS reviver");
    Ok(value)
}

fn number(value: &Value) -> Result<u32> {
    Ok(value
        .as_u64()
        .context("expected unsigned integer")?
        .try_into()?)
}

impl Document {
    fn bytes(&self) -> Result<&[u8]> {
        self.frame.as_deref().context("missing SDK payload")
    }

    pub(crate) fn project(
        self,
        codec: &SdkCodec,
        workflow: &str,
        deployment: &str,
    ) -> Result<Event<Payload>> {
        let data = &self.event_data;
        let read = |step| checked(codec.decode(self.bytes()?, step)?);
        if let Some(name) = data.get("workflowName") {
            ensure!(name == workflow, "wrong workflow name");
        }
        if let Some(id) = data.get("deploymentId") {
            ensure!(id == deployment, "wrong deployment ID");
        }
        let string = |key: &str| -> Result<Option<String>> {
            data.get(key)
                .map(|v| text(v).map(str::to_owned))
                .transpose()
        };
        let kind = match self.event_type.as_str() {
            "run_created" => Kind::RunCreated {
                workflow_name: text(&data["workflowName"])?.into(),
                deployment_id: text(&data["deploymentId"])?.into(),
            },
            "run_started" => Kind::RunStarted,
            "run_cancelled" => Kind::RunCancelled,
            "run_completed" => Kind::RunCompleted {
                output: read(false)?,
            },
            "run_failed" => {
                ensure!(
                    data.get("errorCode")
                        .is_none_or(|code| code == "USER_ERROR"),
                    "unsupported SDK failure category"
                );
                Kind::RunFailed {
                    error: codec.decode_failure(self.bytes()?)?,
                }
            }
            "step_created" => Kind::StepCreated {
                step_name: text(&data["stepName"])?.into(),
                input: read(true)?,
                input_unavailable: false,
            },
            "step_started" => Kind::StepStarted {
                step_name: string("stepName")?,
                inline: data
                    .get("inline")
                    .map(|v| v.as_bool().context("invalid inline flag"))
                    .transpose()?,
                input: self.frame.as_ref().map(|_| read(true)).transpose()?,
                attempt: number(&data["attempt"])?,
            },
            "step_completed" => Kind::StepCompleted {
                step_name: string("stepName")?,
                result: read(false)?,
            },
            "step_failed" => Kind::StepFailed {
                step_name: string("stepName")?,
                attempt: number(&data["attempt"])?,
                error: codec.decode_failure(self.bytes()?)?,
            },
            "step_retrying" => Kind::StepRetrying {
                step_name: string("stepName")?,
                attempt: data.get("attempt").map(number).transpose()?,
                retry_after: data.get("retryAfter").map(millis).transpose()?,
            },
            "hook_created" => {
                ensure!(
                    data.get("isWebhook").is_none_or(|v| v == false),
                    "unsupported webhook"
                );
                ensure!(
                    data.get("isSystem").is_none_or(|v| v == false)
                        && data.get("force").is_none_or(|v| v == false)
                        && data.get("forceClaimedFrom").is_none(),
                    "unsupported system or forced hook"
                );
                Kind::HookCreated {
                    token: text(&data["token"])?.into(),
                    is_webhook: false,
                    token_retention_until: data
                        .get("tokenRetentionUntil")
                        .map(millis)
                        .transpose()?,
                }
            }
            "hook_received" => Kind::HookReceived {
                token: string("token")?,
                payload: checked(codec.decode_hook(self.bytes()?)?)?,
            },
            "hook_disposed" if data.get("forceClaimedBy").is_none() => Kind::HookDisposed {
                force_claimed_by: None,
            },
            "wait_created" => Kind::WaitCreated {
                resume_at: millis(&data["resumeAt"])?,
            },
            "wait_completed" => Kind::WaitCompleted {
                resume_at: data.get("resumeAt").map(millis).transpose()?,
            },
            "noop" => Kind::Noop,
            other => bail!("unsupported SDK event {other}"),
        };
        Ok(Event {
            event_id: self.event_id,
            run_id: self.run_id,
            spec_version: self.spec_version,
            created_at: self.created_at,
            consumed_through: self.consumed_through,
            correlation_id: self.correlation_id,
            kind,
        })
    }
}

impl Snapshot {
    pub fn open_step_ids(&self) -> impl Iterator<Item = &str> {
        self.open_steps.keys().map(String::as_str)
    }

    pub fn into_replay(self) -> Result<SdkReplay> {
        Ok(SdkReplay {
            workflow_name: self.history.workflow_name.clone(),
            arguments: self.arguments,
            spec_version: self.history.spec_version,
            seq: self.history.seq,
            expected_status: self.expected_status,
            engine: Replay::new(self.history)?.with_recorded_waits(),
        })
    }

    pub fn project(
        run: Run,
        through: Option<u64>,
        codec: &SdkCodec,
        records: impl IntoIterator<Item = Result<Document>>,
    ) -> Result<Self> {
        let Run {
            run_id,
            workflow_name,
            deployment_id,
            spec_version,
            seq: last,
            status,
            seq_in_band,
        } = run;
        let seq = through.unwrap_or(last);
        ensure!(seq > 0 && seq <= last, "invalid SDK history prefix");
        let mut events = Vec::new();
        let mut initial = None;
        let mut open_steps = HashMap::<String, (String, u32)>::new();
        let mut background = HashMap::new();
        let mut wait_creators = HashMap::new();
        for record in records {
            let slot = events.len() as u64 + 1;
            let doc = record.with_context(|| format!("slot {slot}"))?;
            ensure!(
                doc.event_id == format!("evnt_{slot:026}") && doc.run_id == run_id,
                "gap in SDK event log"
            );
            if slot == 1 {
                let data = &doc.event_data;
                let context = &data["executionContext"];
                ensure!(data.get("startHook").is_none(), "unsupported start hook");
                if let Some(flag) = context["features"].get("encryption") {
                    ensure!(
                        flag.as_bool() == Some(codec.encrypted()),
                        "run encryption key mismatch"
                    );
                }
                ensure!(
                    data["workflowName"] == workflow_name && data["deploymentId"] == deployment_id,
                    "wrong run creation"
                );
                let clock = clock(context)?;
                let args = checked(codec.decode(doc.bytes()?, false)?)?;
                ensure!(
                    matches!(args.node()?, Node::Array(_)),
                    "expected SDK argument vector"
                );
                initial = Some((args, clock, context.clone()));
            }
            // Ownership is per correlation, not the last physical event.
            // A sibling's completion leaves other in-flight claims intact.
            if let Some(id) = &doc.correlation_id {
                match doc.event_type.as_str() {
                    "wait_created" => {
                        wait_creators.insert(
                            id.clone(),
                            doc.event_data["creatorMessageId"]
                                .as_str()
                                .map(str::to_owned),
                        );
                    }
                    "wait_completed" => {
                        wait_creators.remove(id);
                    }
                    "step_created" => {
                        open_steps.remove(id);
                        // Older producers can explicitly reserve even a
                        // separate creation for an inline invocation.
                        if doc.event_data.get("inline").is_none_or(|v| v == false) {
                            background.insert(
                                id.clone(),
                                Background::Created {
                                    event_id: doc.event_id.clone(),
                                    at: doc.created_at,
                                },
                            );
                        }
                    }
                    "step_started" => {
                        if doc.event_data.get("ownerMessageId").is_some() {
                            background.remove(id);
                        } else if let Some(state) = background.get_mut(id) {
                            *state = Background::Running;
                        }
                        let previous = open_steps.remove(id);
                        if let Some(owner) = doc.event_data["ownerMessageId"].as_str() {
                            let attempt = number(&doc.event_data["attempt"])?;
                            let inline = attempt == 1 && doc.event_data["inline"] == true;
                            let retry = previous.is_some_and(|(message, n)| {
                                message == owner && n.checked_add(1) == Some(attempt)
                            });
                            if inline || retry {
                                open_steps.insert(id.clone(), (owner.into(), attempt));
                            }
                        }
                    }
                    "step_retrying" => {
                        let previous = open_steps.remove(id);
                        if let Some(due) = doc.event_data["retryAfter"].as_u64() {
                            let attempt = doc
                                .event_data
                                .get("attempt")
                                .map(number)
                                .transpose()?
                                .or_else(|| previous.map(|(_, n)| n));
                            if let Some(attempt) = attempt {
                                let stamped_at = (doc.event_data["creatorMessageId"].is_string()
                                    && !background.contains_key(id))
                                .then_some(doc.created_at);
                                background.insert(
                                    id.clone(),
                                    Background::Retrying {
                                        attempt,
                                        due,
                                        stamped_at,
                                    },
                                );
                            }
                        }
                    }
                    "step_completed" | "step_failed" => {
                        open_steps.remove(id);
                        background.remove(id);
                    }
                    _ => {}
                }
            }
            events.push(
                doc.project(codec, &workflow_name, &deployment_id)
                    .with_context(|| format!("slot {slot}"))?,
            );
        }
        ensure!(events.len() as u64 == seq, "incomplete SDK event log");
        let (arguments, clock, context) = initial.context("missing SDK run creation")?;
        let epoch = run_id
            .strip_prefix("wrun_")
            .and_then(|id| id.parse::<ulid::Ulid>().ok())
            // The high time bit marks a region-tagged run, not part of its timestamp.
            .map(|id| id.timestamp_ms() & ((1 << 47) - 1))
            .unwrap_or(events[0].created_at);
        let first_ulid = first_ulid(&run_id, &workflow_name, &deployment_id, epoch)
            .map_err(anyhow::Error::msg)?;
        let history = History {
            run_id,
            start_hook: None,
            workflow_name,
            deployment_id,
            spec_version,
            epoch,
            first_ulid,
            clock,
            seq,
            events,
        };
        let expected_status = if seq < last {
            None
        } else {
            Some(match status.as_str() {
                "pending" => Status::Pending,
                "running" => Status::Running,
                "completed" => Status::Completed,
                "failed" => Status::Failed,
                "cancelled" => Status::Cancelled,
                _ => bail!("unsupported SDK run status {status}"),
            })
        };
        Ok(Self {
            history,
            arguments,
            open_steps,
            background,
            wait_creators,
            context,
            seq_in_band,
            expected_status,
        })
    }
}

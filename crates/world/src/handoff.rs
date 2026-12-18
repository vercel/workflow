//! Serial, non-speculative handoff. Each live decision is single-use. An
//! unknown write outcome, including a lost commit response, requires reload.
use std::{
    env,
    time::{SystemTime, UNIX_EPOCH},
};

use anyhow::{Result, bail, ensure};
use semver::{Version, VersionReq};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use workflow_sdk_core::{
    Activation, Reply,
    spec9::{
        HookInterest, Kind, Progress, Status,
        live::{Decision, Input, Invocation, Session},
    },
};
use workflow_sdk_payload::{
    Payload,
    storage::{Compression, SdkCodec},
};

use crate::{Reader, history::checked};

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Receipt {
    pub token: String,
    pub resume_id: String,
    pub value: Payload,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Request {
    pub run_id: String,
    pub expected_seq: u64,
    pub receipt: Option<Receipt>,
}

/// Only `execute` runs a body, after the World has committed the claim.
pub trait Host {
    fn initialize(&mut self, name: &str, arguments: &Payload) -> Result<()>;
    fn activate(&mut self, first_id: u32, turn: &Activation<Payload>) -> Result<Reply<Payload>>;
    fn execute(&mut self, name: &str, correlation_id: &str, args: &Payload) -> Result<Payload>;
}

#[derive(Clone, Copy, Debug, Serialize)]
pub struct Cursor {
    pub seq: u64,
    pub seq_in_band: u64,
}

#[derive(Serialize)]
pub struct Outcome {
    pub cursor: Cursor,
    pub action: Action,
}

#[derive(Serialize)]
pub enum Action {
    Received,
    Waiting(String),
    Step(String),
    Completed(Payload),
}

#[non_exhaustive]
pub struct Fence {
    pub run: String,
    pub name: String,
    pub deployment: String,
    pub version: u32,
    pub context: Value,
    pub cursor: Cursor,
}

#[derive(Clone, Copy)]
pub enum Change<'a> {
    Receipt {
        id: &'a str,
        token: &'a str,
        resume_id: &'a str,
    },
    Start {
        id: &'a str,
        name: &'a str,
        owner: &'a str,
    },
    Finish {
        id: &'a str,
        name: &'a str,
    },
    Complete,
}

/// One atomic event and entity transition. Adapters wrap the same encoded
/// frame in the event and its materialized entity, including under encryption.
#[non_exhaustive]
pub struct Write<'a> {
    pub change: Change<'a>,
    pub frame: Vec<u8>,
    pub at: u64,
    pub version: u32,
    pub next: Cursor,
}

impl Write<'_> {
    pub fn event_type(&self) -> &'static str {
        match self.change {
            Change::Receipt { .. } => "hook_received",
            Change::Start { .. } => "step_started",
            Change::Finish { .. } => "step_completed",
            Change::Complete => "run_completed",
        }
    }

    pub fn correlation(&self) -> Option<&str> {
        match self.change {
            Change::Receipt { id, .. } | Change::Start { id, .. } | Change::Finish { id, .. } => {
                Some(id)
            }
            Change::Complete => None,
        }
    }

    pub fn digest(&self) -> String {
        format!("{:x}", Sha256::digest(&self.frame))
    }

    pub fn metadata(&self, workflow: &str) -> Value {
        match self.change {
            Change::Receipt { token, .. } => json!({"token":token,"workflowName":workflow}),
            Change::Start { name, owner, .. } => json!({
                "workflowName":workflow,"stepName":name,"attempt":1,"inline":true,"ownerMessageId":owner
            }),
            Change::Finish { name, .. } => json!({"workflowName":workflow,"stepName":name}),
            Change::Complete => json!({}),
        }
    }
}

/// A World must reject both a stale in-band decision and an intervening
/// external event. No transaction or delivery lock may span a host callback.
pub trait World: Reader {
    fn append(&mut self, fence: &Fence, write: &Write<'_>) -> Result<()>;
    fn event_limit(&self, _context: &Value) -> Option<u64> {
        None
    }
}

fn now() -> Result<u64> {
    Ok(SystemTime::now()
        .duration_since(UNIX_EPOCH)?
        .as_millis()
        .try_into()?)
}

// Match the target deployment's format support in core/capabilities.ts.
fn compression(context: &Value) -> Compression {
    let version = |field: &str| Version::parse(context[field].as_str()?).ok();
    if env::var("WORKFLOW_DISABLE_COMPRESSION").as_deref() == Ok("1")
        || version("workflowCoreVersion")
            .is_none_or(|v| v < Version::parse("5.0.0-beta.18").unwrap())
    {
        return Compression::None;
    }
    if env::var("WORKFLOW_COMPRESSION_CODEC").as_deref() != Ok("gzip")
        && version("nodeVersion").is_some_and(|v| {
            VersionReq::parse("^22.15.0").unwrap().matches(&v)
                || VersionReq::parse(">=23.8.0").unwrap().matches(&v)
        })
    {
        Compression::Zstd
    } else {
        Compression::Gzip
    }
}

/// Reload and drive one action. A claim and its outcome are separate
/// transactions, each authorizing only the next part of the delivery.
pub fn deliver(
    world: &mut impl World,
    request: Request,
    key: Option<&[u8; 32]>,
    host: &mut impl Host,
) -> Result<Outcome> {
    let codec = SdkCodec::new(key);
    let loaded = world.snapshot(&request.run_id, None, &codec)?;
    let codec = codec.with_compression(compression(&loaded.context));
    let history = loaded.history;
    ensure!(
        loaded.expected_status == Some(Status::Running)
            && history.seq == request.expected_seq
            && history.run_id == request.run_id,
        "stale SDK handoff; reload the run"
    );
    ensure!(
        loaded.context.get("completionParentRunId").is_none()
            && loaded.context.get("dynamicWorkflow").is_none(),
        "unsupported child or dynamic run"
    );
    ensure!(
        (2..=history.seq).contains(&loaded.seq_in_band)
            && history
                .events
                .iter()
                .any(|e| matches!(e.kind, Kind::RunStarted))
            && !history.events.iter().any(|e| matches!(
                e.kind,
                Kind::HookCreated {
                    token_retention_until: Some(_),
                    ..
                }
            )),
        "expected a started run with ordinary hooks"
    );
    let count = history
        .events
        .iter()
        .filter(|e| !matches!(e.kind, Kind::Noop))
        .count() as u64;
    let limit = world.event_limit(&loaded.context).unwrap_or(u64::MAX);
    let limit = env::var("WORKFLOW_MAX_EVENTS_OVERRIDE")
        .ok()
        .and_then(|v| v.trim().parse::<u64>().ok())
        .filter(|v| *v > 0)
        .map_or(limit, |v| limit.min(v));
    let remaining = limit.saturating_sub(count);
    ensure!(remaining > 0, "SDK event limit reached");
    let mut latest = history
        .events
        .iter()
        .map(|e| e.created_at)
        .max()
        .unwrap_or(history.epoch);
    let mut fence = Fence {
        run: history.run_id.clone(),
        name: history.workflow_name.clone(),
        deployment: history.deployment_id.clone(),
        version: history.spec_version,
        context: loaded.context,
        cursor: Cursor {
            seq: history.seq,
            seq_in_band: loaded.seq_in_band,
        },
    };
    let mut session = Session::one_shot(history)?;
    host.initialize(&fence.name, &loaded.arguments)?;
    let mut input = Input::Start;
    let decision = loop {
        match session.advance_at(input, now()?.max(latest))? {
            Progress::Activate {
                first_id,
                turn,
                rejected: false,
                hook_end: None,
                resource: None,
                ..
            } => {
                input = Input::Reply(host.activate(first_id, &turn)?, HookInterest::default());
            }
            Progress::Activate { .. } => bail!("unsupported SDK activation"),
            Progress::Verified(decision) => break decision,
        }
    };
    let mut append = |change: Change<'_>, frame| -> Result<()> {
        let in_band = !matches!(change, Change::Receipt { .. });
        let next = Cursor {
            seq: fence.cursor.seq + 1,
            seq_in_band: fence.cursor.seq_in_band + u64::from(in_band),
        };
        latest = now()?.max(latest);
        let write = Write {
            change,
            frame,
            next,
            at: latest,
            version: if in_band { 9 } else { fence.version },
        };
        world.append(&fence, &write)?;
        fence.cursor = next;
        Ok(())
    };
    let action = match decision {
        Decision::Suspend(mut items) if items.len() == 1 => match items.pop().unwrap() {
            Invocation::Hook {
                correlation_id,
                token,
                has_created_event: true,
                ..
            } => {
                if let Some(receipt) = request.receipt {
                    ensure!(remaining > 1, "SDK event limit reached");
                    ensure!(
                        receipt.token == token && !receipt.resume_id.is_empty(),
                        "invalid hook receipt"
                    );
                    append(
                        Change::Receipt {
                            id: &correlation_id,
                            token: &token,
                            resume_id: &receipt.resume_id,
                        },
                        codec.encode(&checked(receipt.value)?, false)?,
                    )?;
                    Action::Received
                } else {
                    Action::Waiting(token)
                }
            }
            Invocation::Step {
                correlation_id,
                step_name,
                args,
                has_created_event: false,
            } if request.receipt.is_none() => {
                ensure!(remaining > 2, "SDK event limit reached");
                let args = checked(args)?;
                let owner = format!("msg_{}", ulid::Ulid::new());
                append(
                    Change::Start {
                        id: &correlation_id,
                        name: &step_name,
                        owner: &owner,
                    },
                    codec.encode(&args, true)?,
                )?;
                let result = checked(host.execute(&step_name, &correlation_id, &args)?)?;
                append(
                    Change::Finish {
                        id: &correlation_id,
                        name: &step_name,
                    },
                    codec.encode(&result, false)?,
                )?;
                Action::Step(correlation_id)
            }
            _ => bail!("expected a new serial step or a waiting hook"),
        },
        Decision::Complete { output, drain } if drain.is_empty() && request.receipt.is_none() => {
            let output = checked(output)?;
            append(Change::Complete, codec.encode(&output, false)?)?;
            Action::Completed(output)
        }
        _ => bail!("unsupported SDK handoff decision"),
    };
    Ok(Outcome {
        cursor: fence.cursor,
        action,
    })
}

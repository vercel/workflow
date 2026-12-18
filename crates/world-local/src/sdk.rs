//! TypeScript Local World histories. `open` is always read-only. The
//! opt-in handoff adapter uses the full snapshot and a separate writer.
pub mod handoff;
use std::path::Path;

use anyhow::{Context, Result, bail, ensure};
use rusqlite::{Connection, OpenFlags, params};
use serde::Deserialize;
use serde_json::Value;
use workflow_sdk_core::spec9::{Clock, Event, History, Kind, Replay, Status, first_ulid};
use workflow_sdk_payload::{Node, Payload, storage::SdkCodec};

use crate::codec::{frame, millis, text};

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

struct Loaded {
    history: History<Payload>,
    arguments: Payload,
    context: Value,
    seq_in_band: u64,
    expected_status: Option<Status>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Document {
    event_id: String,
    run_id: String,
    spec_version: u32,
    created_at: Value,
    consumed_through: Option<u64>,
    correlation_id: Option<String>,
    event_type: String,
    #[serde(default)]
    event_data: Value,
}

// Do not turn an unsupported JS object into a plausible plain dictionary.
fn portable(value: &Node) -> bool {
    match value {
        Node::Array(items) => items.iter().all(portable),
        Node::Object(map) => !map.contains_key("$workflow") && map.values().all(portable),
        _ => true,
    }
}

fn checked(value: Payload) -> Result<Payload> {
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
    fn project(self, codec: &SdkCodec, workflow: &str, deployment: &str) -> Result<Event<Payload>> {
        let data = &self.event_data;
        let read = |field: &Value, step| checked(codec.decode(&frame(field)?, step)?);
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
                output: read(&data["output"], false)?,
            },
            "step_created" => Kind::StepCreated {
                step_name: text(&data["stepName"])?.into(),
                input: read(&data["input"], true)?,
                input_unavailable: false,
            },
            "step_started" => Kind::StepStarted {
                step_name: string("stepName")?,
                inline: data
                    .get("inline")
                    .map(|v| v.as_bool().context("invalid inline flag"))
                    .transpose()?,
                input: data.get("input").map(|v| read(v, true)).transpose()?,
                attempt: number(&data["attempt"])?,
            },
            "step_completed" => Kind::StepCompleted {
                step_name: string("stepName")?,
                result: read(&data["result"], false)?,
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
                payload: checked(codec.decode_hook(&frame(&data["payload"])?)?)?,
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
            created_at: millis(&self.created_at)?,
            consumed_through: self.consumed_through,
            correlation_id: self.correlation_id,
            kind,
        })
    }
}

/// Read an inclusive physical prefix from one consistent snapshot. Never
/// read event bodies beyond the requested cut, even to infer the seed.
pub fn open(
    directory: impl AsRef<Path>,
    run_id: &str,
    through: Option<u64>,
    key: Option<&[u8; 32]>,
) -> Result<SdkReplay> {
    let codec = SdkCodec::new(key);
    let mut db = Connection::open_with_flags(
        directory.as_ref().join("world.db"),
        OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
    )?;
    let loaded = load(&mut db, run_id, through, &codec, key.is_some())?;
    Ok(SdkReplay {
        workflow_name: loaded.history.workflow_name.clone(),
        arguments: loaded.arguments,
        spec_version: loaded.history.spec_version,
        seq: loaded.history.seq,
        expected_status: loaded.expected_status,
        engine: Replay::new(loaded.history)?.with_recorded_waits(),
    })
}

fn load(
    db: &mut Connection,
    run_id: &str,
    through: Option<u64>,
    codec: &SdkCodec,
    encrypted: bool,
) -> Result<Loaded> {
    let tx = db.transaction()?;
    let (workflow_name, deployment_id, spec_version, last, status, seq_in_band): (String, String, u32, u64, String, u64) =
        tx.query_row(
            "SELECT workflow_name, json_extract(doc,'$.deploymentId'), json_extract(doc,'$.specVersion'), seq, status, seq_in_band
             FROM runs WHERE run_id=? AND tag IS NULL
             AND json_extract(doc,'$.runId')=run_id AND json_extract(doc,'$.workflowName')=workflow_name
             AND json_extract(doc,'$.executionContext.workflowCore') IS NULL",
            [run_id],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?, r.get(5)?)),
        ).context("TypeScript run not found")?;
    let seq = through.unwrap_or(last);
    ensure!(seq > 0 && seq <= last, "invalid SDK history prefix");
    let mut events = Vec::new();
    let mut initial = None;
    {
        let mut query = tx.prepare("SELECT seq, event_type, correlation_id, doc FROM events WHERE run_id=? AND seq<=? ORDER BY seq")?;
        let mut rows = query.query(params![run_id, seq])?;
        while let Some(row) = rows.next()? {
            let slot: u64 = row.get(0)?;
            ensure!(slot == events.len() as u64 + 1, "gap in SDK event log");
            let doc: Document = serde_json::from_str(&row.get::<_, String>(3)?)?;
            ensure!(
                doc.event_type == row.get::<_, String>(1)?
                    && doc.correlation_id == row.get::<_, Option<String>>(2)?,
                "slot {slot}: inconsistent event columns"
            );
            if slot == 1 {
                let data = &doc.event_data;
                let context = &data["executionContext"];
                ensure!(data.get("startHook").is_none(), "unsupported start hook");
                if let Some(flag) = context["features"].get("encryption") {
                    ensure!(
                        flag.as_bool() == Some(encrypted),
                        "run encryption key mismatch"
                    );
                }
                ensure!(
                    data["workflowName"] == workflow_name && data["deploymentId"] == deployment_id,
                    "wrong run creation"
                );
                let clock = match text(&context["workflowVm"])? {
                    "node" => Clock::Delivery,
                    "quickjs" if context["quickjsClock"] == "delivery" => Clock::Delivery,
                    "quickjs" => Clock::Read,
                    _ => bail!("unsupported workflow VM"),
                };
                let args = checked(codec.decode(&frame(&data["input"])?, false)?)?;
                ensure!(
                    matches!(args.node()?, Node::Array(_)),
                    "expected SDK argument vector"
                );
                initial = Some((args, clock, context.clone()));
            }
            events.push(
                doc.project(codec, &workflow_name, &deployment_id)
                    .with_context(|| format!("slot {slot}"))?,
            );
        }
    }
    tx.commit()?;
    let (arguments, clock, context) = initial.context("missing SDK run creation")?;
    let epoch = run_id
        .strip_prefix("wrun_")
        .and_then(|id| id.parse::<ulid::Ulid>().ok())
        // The high time bit marks a region-tagged run, not part of its timestamp.
        .map(|id| id.timestamp_ms() & ((1 << 47) - 1))
        .unwrap_or(events[0].created_at);
    let first_ulid =
        first_ulid(run_id, &workflow_name, &deployment_id, epoch).map_err(anyhow::Error::msg)?;
    let history = History {
        run_id: run_id.into(),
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
            "cancelled" => Status::Cancelled,
            _ => bail!("unsupported SDK run status {status}"),
        })
    };
    Ok(Loaded {
        history,
        arguments,
        context,
        seq_in_band,
        expected_status,
    })
}

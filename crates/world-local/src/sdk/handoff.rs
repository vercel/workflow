//! One non-speculative delivery for a paused TypeScript Local World.
//! A live session, never a shadow report, authorizes each proposed write.
use std::{env, path::Path, time::Duration};

use anyhow::{Context, Result, bail, ensure};
use rusqlite::{Connection, OpenFlags, Transaction, TransactionBehavior, params};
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

use crate::{
    Cursor,
    codec::{bytes, date},
    db, log, now,
};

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

/// The host runs a body only after Rust has durably claimed its operation.
/// None of these callbacks runs inside a database transaction.
pub trait Host {
    fn initialize(&mut self, name: &str, arguments: &Payload) -> Result<()>;
    fn activate(&mut self, first_id: u32, turn: &Activation<Payload>) -> Result<Reply<Payload>>;
    fn execute(&mut self, name: &str, correlation_id: &str, args: &Payload) -> Result<Payload>;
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

struct Fence {
    run: String,
    name: String,
    deployment: String,
    version: u32,
    context: Value,
    cursor: Cursor,
    latest: u64,
}

impl Fence {
    // Unlike a queue host, this adapter does not repair a displaced
    // decision. Reject any intervening event, including external receipts.
    fn write(
        &mut self,
        db: &mut Connection,
        in_band: bool,
        apply: impl FnOnce(&Transaction<'_>, &Value, &Value) -> Result<Value>,
    ) -> Result<()> {
        let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        db::check_writer_schema(&tx)?;
        let raw: String = tx
            .query_row(
                "SELECT doc FROM runs WHERE run_id=? AND tag IS NULL AND status='running'
             AND workflow_name=? AND seq_in_band=? AND seq=?",
                params![
                    self.run,
                    self.name,
                    self.cursor.seq_in_band,
                    self.cursor.seq
                ],
                |row| row.get(0),
            )
            .context("stale SDK handoff; reload the run")?;
        let run: Value = serde_json::from_str(&raw)?;
        ensure!(
            run["runId"] == self.run
                && run["workflowName"] == self.name
                && run["status"] == "running"
                && run["deploymentId"] == self.deployment
                && run["specVersion"] == self.version
                && run["executionContext"] == self.context
                && run["executionContext"].get("workflowCore").is_none()
                && run.get("dynamicWorkflowCode").is_none()
                && run.get("dynamicWorkflowCodeRef").is_none()
                && run.get("expiredAt").is_none()
                && run.get("completedAt").is_none()
                && run.get("startedAt").is_some()
                && run.get("startHook").is_none()
                && run["attributes"].get("$retention").is_none()
                && run["attributes"].get("$parentRunId").is_none(),
            "unsupported SDK handoff run"
        );
        let resources: bool = tx.query_row(
            "SELECT EXISTS(SELECT 1 FROM lock_calls WHERE run_id=?1)
                 OR EXISTS(SELECT 1 FROM hook_tokens WHERE run_id=?1 AND retention_until IS NOT NULL)",
            [&self.run], |row| row.get(0),
        )?;
        ensure!(!resources, "unsupported SDK handoff resources");
        let ms = now()?.max(self.latest);
        let at = date(ms)?;
        let mut event = apply(&tx, &run, &at)?;
        event["createdAt"] = at;
        let cursor = Cursor {
            seq: self.cursor.seq + 1,
            seq_in_band: self.cursor.seq_in_band + u64::from(in_band),
        };
        // Ordinary in-band operations use the common version. A hook
        // sender stamps the recipient run's version.
        let version = if in_band { crate::SPEC } else { self.version };
        log::append_versioned(&tx, &self.run, cursor.seq, version, event)?;
        ensure!(
            tx.execute(
                "UPDATE runs SET seq=?,seq_in_band=? WHERE run_id=? AND seq=? AND seq_in_band=?",
                params![
                    cursor.seq,
                    cursor.seq_in_band,
                    self.run,
                    self.cursor.seq,
                    self.cursor.seq_in_band
                ],
            )? == 1,
            "lost SDK cursor"
        );
        tx.commit()?;
        self.cursor = cursor;
        self.latest = ms;
        Ok(())
    }
}

// A handoff can't write the SDK's MAX_EVENTS_EXCEEDED failure. Return
// control before claiming a step that would exhaust the remaining budget.
fn event_limit(context: &Value) -> u64 {
    let positive = |name| {
        env::var(name)
            .ok()?
            .trim()
            .parse::<u64>()
            .ok()
            .filter(|v| *v > 0)
    };
    let limit = if context["workflowVm"] == "quickjs"
        && matches!(
            context["snapshotThreshold"].as_u64(),
            Some(1..=9_007_199_254_740_991)
        ) {
        u64::MAX
    } else {
        positive("WORKFLOW_MAX_EVENTS").unwrap_or(25_000)
    };
    limit.min(positive("WORKFLOW_MAX_EVENTS_OVERRIDE").unwrap_or(u64::MAX))
}

// Match the target deployment's format support in core/capabilities.ts.
// The Python machine having zstd says nothing about the next worker.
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

/// Drive exactly one receipt, step or terminal decision. The next delivery
/// must re-read the log, including any independent writer's receipt.
pub fn deliver(
    directory: impl AsRef<Path>,
    request: Request,
    key: Option<&[u8; 32]>,
    host: &mut impl Host,
) -> Result<Outcome> {
    ensure!(
        !directory.as_ref().as_os_str().is_empty(),
        "missing Local World directory"
    );
    let mut db = Connection::open_with_flags(
        directory.as_ref().join("world.db"),
        OpenFlags::SQLITE_OPEN_READ_WRITE | OpenFlags::SQLITE_OPEN_NO_MUTEX,
    )?;
    db.busy_timeout(Duration::from_secs(5))?;
    db::check_writer_schema(&db)?;
    let codec = SdkCodec::new(key);
    let loaded = super::load(&mut db, &request.run_id, None, &codec, key.is_some())?;
    let codec = codec.with_compression(compression(&loaded.context));
    let history = loaded.history;
    ensure!(
        loaded.expected_status == Some(Status::Running) && history.seq == request.expected_seq,
        "stale SDK handoff; reload the run"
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
    let remaining = event_limit(&loaded.context).saturating_sub(count);
    ensure!(remaining > 0, "SDK event limit reached");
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
        latest: history
            .events
            .iter()
            .map(|e| e.created_at)
            .max()
            .unwrap_or(history.epoch),
    };
    let mut session = Session::one_shot(history)?;
    host.initialize(&fence.name, &loaded.arguments)?;
    let mut input = Input::Start;
    let decision = loop {
        match session.advance_at(input, now()?.max(fence.latest))? {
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
                    receive(&mut db, &mut fence, &codec, &correlation_id, receipt)?;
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
                step(
                    &mut db,
                    &mut fence,
                    &codec,
                    host,
                    &correlation_id,
                    &step_name,
                    args,
                )?;
                Action::Step(correlation_id)
            }
            _ => bail!("expected a new serial step or a waiting hook"),
        },
        Decision::Complete { output, drain } if drain.is_empty() && request.receipt.is_none() => {
            complete(&mut db, &mut fence, &codec, &output)?;
            Action::Completed(output)
        }
        _ => bail!("unsupported SDK handoff decision"),
    };
    Ok(Outcome {
        cursor: fence.cursor,
        action,
    })
}

fn receive(
    db: &mut Connection,
    fence: &mut Fence,
    codec: &SdkCodec,
    id: &str,
    receipt: Receipt,
) -> Result<()> {
    let payload = codec.encode(&super::checked(receipt.value)?, false)?;
    let digest = format!("{:x}", Sha256::digest(&payload));
    let seq = fence.cursor.seq + 1;
    fence.write(db, false, |tx, run, _| {
        let owner: bool = tx.query_row(
            "SELECT EXISTS(SELECT 1 FROM hooks h JOIN hook_tokens t
             ON h.hook_id=t.hook_id AND h.token=t.token AND h.run_id=t.run_id
             WHERE h.run_id=? AND h.hook_id=? AND h.token=? AND h.tag IS NULL)",
            params![run["runId"].as_str(), id, receipt.token], |row| row.get(0)
        )?;
        ensure!(owner, "hook no longer owned by this run");
        tx.execute(
            "INSERT INTO hook_resumes(run_id,resume_id,hook_id,seq,payload_digest) VALUES(?,?,?,?,?)",
            params![run["runId"].as_str(),receipt.resume_id,id,seq,digest],
        ).context("resume ID already used")?;
        Ok(json!({"eventType":"hook_received","correlationId":id,"resumeId":receipt.resume_id,
            "eventData":{"token":receipt.token,"workflowName":run["workflowName"],"payload":bytes(&payload)}}))
    })
}

fn step(
    db: &mut Connection,
    fence: &mut Fence,
    codec: &SdkCodec,
    host: &mut impl Host,
    id: &str,
    name: &str,
    args: Payload,
) -> Result<()> {
    let args = super::checked(args)?;
    let input = bytes(&codec.encode(&args, true)?);
    let owner = format!("msg_{}", ulid::Ulid::new());
    fence.write(db, true, |tx, run, at| {
        let step = json!({"runId":run["runId"],"stepId":id,"stepName":name,"status":"running",
            "input":input,"attempt":1,"specVersion":crate::SPEC,
            "startedAt":at,"createdAt":at,"updatedAt":at});
        tx.execute(
            "INSERT INTO steps(run_id,step_id,created_at,doc) VALUES(?,?,?,?)",
            params![
                run["runId"].as_str(),
                id,
                crate::codec::millis(at)?,
                step.to_string()
            ],
        )?;
        Ok(
            json!({"eventType":"step_started","correlationId":id,"eventData":{
            "workflowName":run["workflowName"],"stepName":name,"attempt":1,"inline":true,
            "ownerMessageId":owner,"input":input}}),
        )
    })?;
    // Guest code and external effects never hold a SQLite lock. If the
    // process stops here, the stock Local World can release the inline owner.
    let result = super::checked(host.execute(name, id, &args)?)?;
    let output = bytes(&codec.encode(&result, false)?);
    fence.write(db, true, |tx, run, at| {
        ensure!(
            tx.execute(
                "UPDATE steps SET doc=json_set(doc,'$.status','completed','$.output',json(?),
             '$.updatedAt',json(?),'$.completedAt',json(?))
             WHERE run_id=? AND step_id=? AND json_extract(doc,'$.status')='running'
             AND json_extract(doc,'$.attempt')=1 AND json_extract(doc,'$.stepName')=?",
                params![
                    output.to_string(),
                    at.to_string(),
                    at.to_string(),
                    run["runId"].as_str(),
                    id,
                    name
                ],
            )? == 1,
            "lost SDK step ownership"
        );
        Ok(
            json!({"eventType":"step_completed","correlationId":id,"eventData":{
            "workflowName":run["workflowName"],"stepName":name,"result":output}}),
        )
    })
}

fn complete(
    db: &mut Connection,
    fence: &mut Fence,
    codec: &SdkCodec,
    result: &Payload,
) -> Result<()> {
    ensure!(super::portable(result.node()?), "unsupported SDK result");
    let output = bytes(&codec.encode(result, false)?);
    fence.write(db, true, |tx, run, at| {
        let id = run["runId"].as_str();
        tx.execute(
            "UPDATE runs SET status='completed',doc=json_set(doc,'$.status','completed',
             '$.output',json(?),'$.updatedAt',json(?),'$.completedAt',json(?)) WHERE run_id=?",
            params![output.to_string(), at.to_string(), at.to_string(), id],
        )?;
        tx.execute("DELETE FROM hook_tokens WHERE run_id=?", [id])?;
        tx.execute("DELETE FROM hooks WHERE run_id=?", [id])?;
        tx.execute("DELETE FROM waits WHERE run_id=?", [id])?;
        tx.execute("DELETE FROM snapshots WHERE run_id=?", [id])?;
        Ok(json!({"eventType":"run_completed","eventData":{"output":output}}))
    })
}

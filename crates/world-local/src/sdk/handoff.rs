//! SQLite projection and transaction boundary for one SDK action.
use std::{env, path::Path, time::Duration};

use anyhow::{Context, Result, ensure};
use rusqlite::{Connection, OpenFlags, TransactionBehavior, params};
use serde_json::{Value, json};
pub use workflow_sdk_world::handoff::{
    Action, ConcurrentSteps, Host, JobResult, Outcome, Receipt, Request, RetryPolicy, StepOutcome,
};
use workflow_sdk_world::{
    handoff::{self, Change, Fence, World, Write},
    payload_field,
};

use super::Sqlite;
use crate::{
    codec::{bytes, date},
    db, log,
};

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
    let db = Connection::open_with_flags(
        directory.as_ref().join("world.db"),
        OpenFlags::SQLITE_OPEN_READ_WRITE | OpenFlags::SQLITE_OPEN_NO_MUTEX,
    )?;
    db.busy_timeout(Duration::from_secs(5))?;
    db::check_writer_schema(&db)?;
    handoff::deliver(&mut Sqlite(db), request, key, host)
}

impl World for Sqlite {
    fn event_limit(&self, context: &Value) -> Option<u64> {
        if context["workflowVm"] == "quickjs"
            && matches!(
                context["snapshotThreshold"].as_u64(),
                Some(1..=9_007_199_254_740_991)
            )
        {
            return None;
        }
        Some(
            env::var("WORKFLOW_MAX_EVENTS")
                .ok()
                .and_then(|v| v.trim().parse().ok())
                .filter(|v| *v > 0)
                .unwrap_or(25_000),
        )
    }

    fn append(&mut self, fence: &Fence, write: &Write<'_>) -> Result<()> {
        let id = &fence.run;
        let at = date(write.at)?;
        let frame = bytes(
            write
                .frame
                .as_deref()
                .context("unsupported SQLite action")?,
        );
        let mut data = write.metadata(&fence.name);
        data[payload_field(write.event_type()).unwrap()] = frame.clone();
        let mut event = json!({"eventType":write.event_type(),"createdAt":at,"eventData":data});
        if let Some(correlation) = write.correlation() {
            event["correlationId"] = json!(correlation);
        }
        let tx = self
            .0
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        db::check_writer_schema(&tx)?;
        let raw: String = tx
            .query_row(
                "SELECT doc FROM runs WHERE run_id=? AND tag IS NULL AND status='running'
             AND workflow_name=? AND seq_in_band=? AND seq=?",
                params![id, fence.name, fence.cursor.seq_in_band, fence.cursor.seq],
                |row| row.get(0),
            )
            .context("stale SDK handoff; reload the run")?;
        let run: Value = serde_json::from_str(&raw)?;
        ensure!(
            run["runId"] == *id
                && run["workflowName"] == fence.name
                && run["status"] == "running"
                && run["deploymentId"] == fence.deployment
                && run["specVersion"] == fence.version
                && run["executionContext"] == fence.context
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
            [id], |row| row.get(0),
        )?;
        ensure!(!resources, "unsupported SDK handoff resources");
        match write.change {
            Change::Receipt {
                id: hook,
                token,
                resume_id,
            } => {
                let owner: bool = tx.query_row(
                    "SELECT EXISTS(SELECT 1 FROM hooks h JOIN hook_tokens t
                     ON h.hook_id=t.hook_id AND h.token=t.token AND h.run_id=t.run_id
                     WHERE h.run_id=? AND h.hook_id=? AND h.token=? AND h.tag IS NULL)",
                    params![id, hook, token],
                    |row| row.get(0),
                )?;
                ensure!(owner, "hook no longer owned by this run");
                tx.execute(
                    "INSERT INTO hook_resumes(run_id,resume_id,hook_id,seq,payload_digest) VALUES(?,?,?,?,?)",
                    params![id, resume_id, hook, write.next.seq, write.digest()],
                ).context("resume ID already used")?;
                event["resumeId"] = json!(resume_id);
            }
            Change::Start { id: step, name, .. } => {
                let doc = json!({"runId":id,"stepId":step,"stepName":name,"status":"running",
                    "input":frame,"attempt":1,"specVersion":write.version,
                    "startedAt":at,"createdAt":at,"updatedAt":at});
                tx.execute(
                    "INSERT INTO steps(run_id,step_id,created_at,doc) VALUES(?,?,?,?)",
                    params![id, step, write.at, doc.to_string()],
                )?;
            }
            Change::Finish {
                id: step,
                name,
                attempt: 1,
            }
            | Change::Reject {
                id: step,
                name,
                attempt: 1,
                started: 1,
            } => {
                let (status, field) = if matches!(write.change, Change::Reject { .. }) {
                    ("failed", "$.error")
                } else {
                    ("completed", "$.output")
                };
                ensure!(
                    tx.execute(
                        "UPDATE steps SET doc=json_set(doc,'$.status',?1,?2,json(?3),
                     '$.updatedAt',json(?4),'$.completedAt',json(?4))
                     WHERE run_id=?5 AND step_id=?6 AND json_extract(doc,'$.status')='running'
                     AND json_extract(doc,'$.attempt')=1 AND json_extract(doc,'$.stepName')=?7",
                        params![
                            status,
                            field,
                            frame.to_string(),
                            at.to_string(),
                            id,
                            step,
                            name
                        ],
                    )? == 1,
                    "lost SDK step ownership"
                );
            }
            Change::Complete | Change::Fail => {
                let statement = if matches!(write.change, Change::Fail) {
                    "UPDATE runs SET status='failed',doc=json_set(doc,'$.status','failed',
                     '$.error',json(?1),'$.errorCode','USER_ERROR','$.updatedAt',json(?2),'$.completedAt',json(?2)) WHERE run_id=?3"
                } else {
                    "UPDATE runs SET status='completed',doc=json_set(doc,'$.status','completed',
                     '$.output',json(?1),'$.updatedAt',json(?2),'$.completedAt',json(?2)) WHERE run_id=?3"
                };
                tx.execute(statement, params![frame.to_string(), at.to_string(), id])?;
                tx.execute("DELETE FROM hook_tokens WHERE run_id=?", [id])?;
                tx.execute("DELETE FROM hooks WHERE run_id=?", [id])?;
                tx.execute("DELETE FROM waits WHERE run_id=?", [id])?;
                tx.execute("DELETE FROM snapshots WHERE run_id=?", [id])?;
            }
            _ => anyhow::bail!("unsupported SQLite action"),
        }
        log::append_versioned(&tx, id, write.next.seq, write.version, event)?;
        ensure!(
            tx.execute(
                "UPDATE runs SET seq=?,seq_in_band=? WHERE run_id=? AND seq=? AND seq_in_band=?",
                params![
                    write.next.seq,
                    write.next.seq_in_band,
                    id,
                    fence.cursor.seq,
                    fence.cursor.seq_in_band
                ],
            )? == 1,
            "lost SDK cursor"
        );
        tx.commit()?;
        Ok(())
    }
}

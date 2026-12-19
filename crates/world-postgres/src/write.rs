//! One event, its entity changes, and its Graphile wake share a commit.
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use anyhow::{Context, Result, ensure};
use postgres::Transaction;
use serde_json::json;
use workflow_sdk_world::{
    handoff::{Change, Fence, Receipts, World, Write},
    payload_field,
};

use super::{
    PostgresWorld, cbor,
    queue::{self, Claim},
};

const STALE: &str = "stale SDK handoff; reload the run";

fn check(
    tx: &mut Transaction<'_>,
    fence: &Fence,
    write: &Write<'_>,
    app: &str,
    prefix: &str,
    claim: Option<&Claim>,
    receipts: Option<&mut Receipts<'_>>,
) -> Result<u64> {
    let id = &fence.run;
    if let Some(claim) = claim {
        claim.verify(tx)?;
    }
    let expected = i32::try_from(fence.cursor.seq_in_band)?;
    // Out-of-band writes do not advance the orchestrator's counter.
    if write.in_band {
        ensure!(
            tx.execute(
                "UPDATE workflow.workflow_event_slots SET seq_in_band=seq_in_band+1
             WHERE run_id=$1 AND seq_in_band=$2",
                &[id, &expected],
            )? == 1,
            STALE
        );
    }
    let row = tx.query_opt(
        "SELECT execution_context_cbor FROM workflow.workflow_runs
         WHERE id=$1 AND name=$2 AND deployment_id=$3 AND spec_version::integer=$4
         AND app_prefix=$5 AND job_prefix=$6
         AND (($7 AND status='pending' AND started_at IS NULL)
              OR (NOT $7 AND status='running' AND started_at IS NOT NULL))
         AND completed_at IS NULL AND expired_at IS NULL AND start_hook_cbor IS NULL
         AND dynamic_workflow_code_cbor IS NULL AND NOT (attributes ?| ARRAY['$retention','$parentRunId'])
         FOR UPDATE",
        &[id,&fence.name,&fence.deployment,&i32::try_from(fence.version)?,&app,&prefix,&matches!(write.change,Change::Begin)],
    )?.context(STALE)?;
    ensure!(
        cbor::context(row.try_get(0)?)? == fence.context,
        "changed SDK execution context"
    );
    // Run at READ COMMITTED: a writer that held the run row at the start
    // of the preceding statement may have committed a receipt meanwhile.
    let row = tx.query_one(
        "SELECT (SELECT id FROM workflow.workflow_events WHERE run_id=$1 ORDER BY id DESC LIMIT 1),
         (SELECT seq_in_band FROM workflow.workflow_event_slots WHERE run_id=$1),
         EXISTS(SELECT 1 FROM workflow.workflow_run_delivery_leases WHERE run_id=$1),
         EXISTS(SELECT 1 FROM workflow.workflow_lock_calls WHERE run_id=$1)
         OR EXISTS(SELECT 1 FROM workflow.workflow_hooks WHERE run_id=$1 AND token_retention_until IS NOT NULL)
         OR EXISTS(SELECT 1 FROM workflow.workflow_invocations WHERE run_id=$1)",
        &[id],
    )?;
    ensure!(
        row.try_get::<_, i32>(1)? == i32::try_from(write.next.seq_in_band)?,
        STALE
    );
    ensure!(
        claim.is_some() || !row.try_get::<_, bool>(2)?,
        "Postgres delivery lease already held"
    );
    ensure!(
        !row.try_get::<_, bool>(3)?,
        "unsupported SDK handoff resources"
    );
    let previous = format!("evnt_{:026}", fence.cursor.seq);
    let tail = row.try_get::<_, &str>(0)?;
    if tail == previous {
        return Ok(write.next.seq);
    }
    // A step that has run must not be repeated just because a sender
    // resumed one of its sibling hooks. Verify every inserted position
    // while the run and lease are still locked. All other gaps roll back.
    let receipts = receipts.context(STALE)?;
    ensure!(claim.is_some() && write.in_band, STALE);
    let seq = tail
        .strip_prefix("evnt_")
        .and_then(|s| s.parse::<u64>().ok())
        .context(STALE)?;
    ensure!(
        seq > fence.cursor.seq
            && seq - fence.cursor.seq <= receipts.capacity()
            && tail == format!("evnt_{seq:026}"),
        STALE
    );
    let rows = super::event_rows(tx, id, &previous, tail)?;
    ensure!(rows.len() as u64 == seq - fence.cursor.seq, STALE);
    for row in rows {
        receipts.push(fence, super::document(row)?)?;
    }
    Ok(seq + 1)
}

fn materialize(
    tx: &mut Transaction<'_>,
    run: &str,
    change: Change<'_>,
    frame: Option<&[u8]>,
    at: SystemTime,
    version: i32,
) -> Result<()> {
    match change {
        Change::Begin => {
            tx.execute("UPDATE workflow.workflow_runs SET status='running',started_at=$2,updated_at=$2,wake_pending=true WHERE id=$1", &[&run,&at])?;
        }
        Change::Register { id, token } => {
            ensure!(!token.is_empty(), "missing hook token");
            tx.execute(
                "INSERT INTO workflow.workflow_hooks (run_id,hook_id,token,owner_id,project_id,environment,
                 created_at,spec_version,is_webhook,is_system,claims_token)
                 VALUES ($1,$2,$3,'','','',$4,$5,false,false,true)",
                &[&run,&id,&token,&at,&version],
            )?;
        }
        Change::Arm { id, resume_at, .. } => {
            let due = UNIX_EPOCH + Duration::from_millis(resume_at);
            tx.execute(
                "INSERT INTO workflow.workflow_waits
                 (wait_id,run_id,status,resume_at,created_at,updated_at,spec_version)
                 VALUES ($1,$2,'waiting',$3,$4,$4,$5)",
                &[&format!("{run}-{id}"), &run, &due, &at, &version],
            )?;
        }
        Change::Elapsed { id, resume_at, .. } => {
            let due = UNIX_EPOCH + Duration::from_millis(resume_at);
            ensure!(at >= due, "timer fired early");
            ensure!(tx.execute(
                "UPDATE workflow.workflow_waits SET status='completed',completed_at=$4,updated_at=$4
                 WHERE wait_id=$1 AND run_id=$2 AND status='waiting' AND resume_at=$3",
                &[&format!("{run}-{id}"), &run, &due, &at],
            )? == 1, "missing, completed or displaced SDK wait");
            tx.execute(
                "UPDATE workflow.workflow_runs SET wake_pending=true WHERE id=$1 AND NOT wake_pending",
                &[&run],
            )?;
        }
        Change::Receipt { id, token, .. } => {
            tx.query_opt(
                "SELECT hook_id FROM workflow.workflow_hooks WHERE run_id=$1 AND hook_id=$2
                 AND token=$3 AND claims_token AND NOT is_webhook AND NOT is_system
                 AND claimed_from IS NULL AND token_retention_until IS NULL FOR UPDATE",
                &[&run, &id, &token],
            )?
            .context("hook no longer owned by this run")?;
        }
        Change::Start { id, name, .. } => {
            tx.execute(
                "INSERT INTO workflow.workflow_steps
                 (run_id,step_id,step_name,input_cbor,status,attempt,spec_version,created_at,started_at,updated_at)
                 VALUES ($1,$2,$3,$4,'running',1,$5,$6,$6,$6)",
                &[&run,&id,&name,&frame,&version,&at],
            )?;
        }
        Change::Restart {
            id, name, attempt, ..
        } => {
            ensure!(tx.execute(
                "UPDATE workflow.workflow_steps SET attempt=$4,updated_at=$5
                 WHERE run_id=$1 AND step_id=$2 AND step_name=$3 AND status='running' AND attempt=$4-1",
                &[&run,&id,&name,&i32::try_from(attempt)?,&at],
            )? == 1, "lost SDK step ownership");
        }
        Change::BackgroundStart { id, name } => {
            ensure!(tx.execute(
                "UPDATE workflow.workflow_steps SET status='running',attempt=1,started_at=$4,updated_at=$4
                 WHERE run_id=$1 AND step_id=$2 AND step_name=$3 AND status='pending' AND attempt=0
                 AND started_at IS NULL AND completed_at IS NULL AND retry_after IS NULL",
                &[&run,&id,&name,&at],
            )? == 1, "missing or already claimed background step");
        }
        Change::RetryStart {
            id,
            name,
            attempt,
            retry_after,
        } => {
            let deadline = retry_after.map(|ms| UNIX_EPOCH + Duration::from_millis(ms));
            ensure!(tx.execute(
                "UPDATE workflow.workflow_steps SET status='running',attempt=$4,updated_at=$5,retry_after=NULL
                 WHERE run_id=$1 AND step_id=$2 AND step_name=$3 AND attempt=$4-1 AND completed_at IS NULL
                 AND ((status='pending' AND retry_after=$6 AND retry_after<=$5 AND retry_after<=clock_timestamp())
                   OR (status='running' AND retry_after IS NULL AND $6 IS NULL))",
                &[&run,&id,&name,&i32::try_from(attempt)?,&at,&deadline],
            )? == 1, "early retry or lost SDK step ownership");
        }
        Change::Retry {
            id,
            name,
            attempt,
            retry_after,
        } => {
            let deadline = UNIX_EPOCH + Duration::from_millis(retry_after);
            ensure!(tx.execute(
                "UPDATE workflow.workflow_steps SET status='pending',error_cbor=$4,retry_after=$5,updated_at=$6
                 WHERE run_id=$1 AND step_id=$2 AND step_name=$3 AND status='running' AND attempt=$7",
                &[&run,&id,&name,&frame,&deadline,&at,&i32::try_from(attempt)?],
            )? == 1, "lost SDK step ownership");
        }
        Change::Finish { id, name, attempt }
        | Change::Reject {
            id,
            name,
            started: attempt,
            ..
        } => {
            let (status, output, error) = if matches!(change, Change::Reject { .. }) {
                ("failed", None, frame)
            } else {
                ("completed", frame, None)
            };
            ensure!(tx.execute(
                "UPDATE workflow.workflow_steps SET status=$4::text::workflow.step_status,
                 output_cbor=$5,error_cbor=$6,completed_at=$7,updated_at=$7
                 WHERE run_id=$1 AND step_id=$2 AND step_name=$3 AND status='running' AND attempt=$8",
                &[&run,&id,&name,&status,&output,&error,&at,&i32::try_from(attempt)?],
            )? == 1, "lost SDK step ownership");
        }
        Change::Complete | Change::Fail => {
            let (status, output, error, code) = if matches!(change, Change::Fail) {
                ("failed", None, frame, Some("USER_ERROR"))
            } else {
                ("completed", frame, None, None)
            };
            tx.execute(
                "UPDATE workflow.workflow_runs SET status=$2::text::workflow.status,
                 output_cbor=$3,error_cbor=$4,error_code=$5,
                 updated_at=$6,completed_at=$6,wake_pending=false WHERE id=$1",
                &[&run, &status, &output, &error, &code, &at],
            )?;
            tx.execute(
                "DELETE FROM workflow.workflow_hooks WHERE run_id=$1",
                &[&run],
            )?;
            tx.execute(
                "DELETE FROM workflow.workflow_waits WHERE run_id=$1",
                &[&run],
            )?;
            tx.execute(
                "DELETE FROM workflow.workflow_snapshots WHERE run_id=$1",
                &[&run],
            )?;
        }
    }
    Ok(())
}

/// Keep one replaceable recovery message per run. In particular, a process
/// can die after `step_started` but before the host returns its result.
fn wake(
    tx: &mut Transaction<'_>,
    prefix: &str,
    fence: &Fence,
    change: Change<'_>,
    slot: &str,
) -> Result<()> {
    let key = format!("sdk-handoff:{}", fence.run);
    if matches!(change, Change::Complete | Change::Fail) {
        tx.query_one("SELECT graphile_worker.remove_job($1)", &[&key])?;
        return Ok(());
    }
    let message = match change {
        Change::Start { owner, .. } => owner.to_owned(),
        _ => format!("msg_{}", ulid::Ulid::new()),
    };
    let body = json!({"runId":fence.run,"runSpecVersion":fence.version,"wakeEventId":slot});
    let topic = queue::topic(&fence.context)?;
    tx.execute(
        "UPDATE workflow.workflow_runs SET wake_pending=true WHERE id=$1 AND NOT wake_pending",
        &[&fence.run],
    )?;
    queue::enqueue(tx, prefix, &topic, &fence.name, &body, &message, &key)
}

impl World for PostgresWorld {
    fn append(&mut self, fence: &Fence, write: &Write<'_>) -> Result<()> {
        self.write(fence, write, None, None)
    }
}

impl PostgresWorld {
    pub(super) fn write(
        &mut self,
        fence: &Fence,
        write: &Write<'_>,
        claim: Option<&Claim>,
        receipts: Option<&mut Receipts<'_>>,
    ) -> Result<()> {
        let frame = write.frame.as_deref().map(cbor::frame).transpose()?;
        let mut metadata = write.metadata(&fence.name);
        let field = match write.change {
            Change::Retry { .. } => {
                let owner = claim.context("a step retry requires a queue delivery")?;
                if write.in_band {
                    metadata["creatorMessageId"] = json!(owner.message);
                }
                Some("error")
            }
            _ => payload_field(write.event_type()),
        };
        let data = match write.change {
            Change::Begin => None,
            _ => Some(cbor::encode(&metadata, field.zip(frame.as_deref()))?),
        };
        let id = &fence.run;
        let at = UNIX_EPOCH + Duration::from_millis(write.at);
        let version = i32::try_from(write.version)?;
        let (resume, digest) = if let Change::Receipt { resume_id, .. } = write.change {
            (Some(resume_id), write.digest())
        } else {
            (None, None)
        };
        let mut tx = self
            .db
            .build_transaction()
            .isolation_level(postgres::IsolationLevel::ReadCommitted)
            .start()?;
        let next = check(
            &mut tx,
            fence,
            write,
            &self.app,
            &self.prefix,
            claim,
            receipts,
        )?;
        let slot = format!("evnt_{next:026}");
        materialize(&mut tx, id, write.change, frame.as_deref(), at, version)?;
        if !write.in_band && matches!(write.change, Change::Finish { .. } | Change::Reject { .. }) {
            // Startup recovery can discover a step result even if the
            // process dies before the workflow wake is acknowledged.
            tx.execute("UPDATE workflow.workflow_runs SET wake_pending=true WHERE id=$1 AND NOT wake_pending", &[id])?;
        }
        // A concurrent out-of-band appender may occupy the predicted slot.
        // Never retry the insert alone: roll back the projection and fence.
        ensure!(tx.execute(
            "INSERT INTO workflow.workflow_events
             (run_id,id,type,correlation_id,spec_version,created_at,payload_cbor,resume_id,resume_payload_digest)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) ON CONFLICT (run_id,id) DO NOTHING",
            &[id,&slot,&write.event_type(),&write.correlation(),&version,&at,&data,&resume,&digest],
        )? == 1, STALE);
        // A leased job itself remains recoverable until the acknowledgement.
        // An offline handoff needs a separate durable recovery wake.
        if write.in_band
            && matches!(
                write.change,
                Change::Retry { .. }
                    | Change::Arm { .. }
                    | Change::Elapsed {
                        successor: Some(_),
                        ..
                    }
            )
        {
            // No crash window between a new deadline and its first job.
            claim
                .context("a deadline requires a queue delivery")?
                .schedule(&mut tx, &self.prefix, fence, write.change)?;
        } else if claim.is_none() {
            wake(&mut tx, &self.prefix, fence, write.change, &slot)?;
        }
        tx.commit()?;
        // LISTEN is a latency optimization. Notification failure cannot
        // turn an acknowledged transaction into an apparent refusal.
        let _ = self
            .db
            .query_one("SELECT pg_notify('workflow_run_events',$1)", &[id]);
        if matches!(write.change, Change::Complete | Change::Fail) {
            let _ = self
                .db
                .query_one("SELECT pg_notify('workflow_run_status',$1)", &[id]);
        }
        Ok(())
    }
}

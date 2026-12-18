//! One event, its entity changes, and its Graphile wake share a commit.
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use anyhow::{Context, Result, ensure};
use base64::{Engine, engine::general_purpose::STANDARD};
use postgres::Transaction;
use serde_json::json;
use workflow_sdk_world::handoff::{Change, Fence, World, Write};

use super::{PostgresWorld, cbor};

const STALE: &str = "stale SDK handoff; reload the run";

fn check(
    tx: &mut Transaction<'_>,
    fence: &Fence,
    write: &Write<'_>,
    app: &str,
    prefix: &str,
) -> Result<()> {
    let id = &fence.run;
    let expected = i32::try_from(fence.cursor.seq_in_band)?;
    // The shipping writer locks the slots row before any entity. A receipt
    // is external: it locks only the run and hook, never advances this row.
    if !matches!(write.change, Change::Receipt { .. }) {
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
         AND app_prefix=$5 AND job_prefix=$6 AND status='running' AND started_at IS NOT NULL
         AND completed_at IS NULL AND expired_at IS NULL AND start_hook_cbor IS NULL
         AND dynamic_workflow_code_cbor IS NULL AND NOT (attributes ?| ARRAY['$retention','$parentRunId'])
         FOR UPDATE",
        &[id,&fence.name,&fence.deployment,&i32::try_from(fence.version)?,&app,&prefix],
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
        row.try_get::<_, &str>(0)? == format!("evnt_{:026}", fence.cursor.seq)
            && row.try_get::<_, i32>(1)? == i32::try_from(write.next.seq_in_band)?,
        STALE
    );
    ensure!(
        !row.try_get::<_, bool>(2)?,
        "Postgres delivery lease already held"
    );
    ensure!(
        !row.try_get::<_, bool>(3)?,
        "unsupported SDK handoff resources"
    );
    Ok(())
}

fn materialize(
    tx: &mut Transaction<'_>,
    run: &str,
    change: Change<'_>,
    frame: &[u8],
    at: SystemTime,
    version: i32,
) -> Result<()> {
    match change {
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
        Change::Finish { id, name } => {
            ensure!(tx.execute(
                "UPDATE workflow.workflow_steps SET status='completed',output_cbor=$4,completed_at=$5,updated_at=$5
                 WHERE run_id=$1 AND step_id=$2 AND step_name=$3 AND status='running' AND attempt=1",
                &[&run,&id,&name,&frame,&at],
            )? == 1, "lost SDK step ownership");
        }
        Change::Complete => {
            tx.execute(
                "UPDATE workflow.workflow_runs SET status='completed',output_cbor=$2,
                 updated_at=$3,completed_at=$3,wake_pending=false WHERE id=$1",
                &[&run, &frame, &at],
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
    if matches!(change, Change::Complete) {
        tx.query_one("SELECT graphile_worker.remove_job($1)", &[&key])?;
        return Ok(());
    }
    let message = match change {
        Change::Start { owner, .. } => owner.to_owned(),
        _ => format!("msg_{}", ulid::Ulid::new()),
    };
    let body = json!({"runId":fence.run,"runSpecVersion":fence.version,"wakeEventId":slot});
    let topic = match fence.context.get("queueNamespace") {
        None => "__wkf_workflow_".to_owned(),
        Some(value) => {
            let ns = value.as_str().context("invalid queue namespace")?;
            ensure!(
                ns.starts_with(|c: char| c.is_ascii_lowercase())
                    && ns
                        .bytes()
                        .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit()),
                "invalid queue namespace"
            );
            format!("__{ns}_wkf_workflow_")
        }
    };
    let payload = json!({"id":fence.name,"data":STANDARD.encode(serde_json::to_vec(&body)?),
        "messageId":message,"attempt":1,"jobKey":key,"prefix":topic});
    tx.execute(
        "UPDATE workflow.workflow_runs SET wake_pending=true WHERE id=$1 AND NOT wake_pending",
        &[&fence.run],
    )?;
    // Match the World queue's 49 delivery attempts plus 24 retry attempts.
    tx.query_one(
        "SELECT graphile_worker.add_job(identifier => $1, payload => $2::json,
         max_attempts => 73, job_key => $3, job_key_mode => 'preserve_run_at')",
        &[&format!("{prefix}flows"), &payload, &key],
    )?;
    Ok(())
}

impl World for PostgresWorld {
    fn append(&mut self, fence: &Fence, write: &Write<'_>) -> Result<()> {
        let frame = cbor::frame(&write.frame)?;
        let data = cbor::encode(&fence.name, write, &frame)?;
        let id = &fence.run;
        let slot = format!("evnt_{:026}", write.next.seq);
        let at = UNIX_EPOCH + Duration::from_millis(write.at);
        let version = i32::try_from(write.version)?;
        let (resume, digest) = if let Change::Receipt { resume_id, .. } = write.change {
            (Some(resume_id), Some(write.digest()))
        } else {
            (None, None)
        };
        let mut tx = self
            .db
            .build_transaction()
            .isolation_level(postgres::IsolationLevel::ReadCommitted)
            .start()?;
        check(&mut tx, fence, write, &self.app, &self.prefix)?;
        materialize(&mut tx, id, write.change, &frame, at, version)?;
        // A concurrent out-of-band appender may occupy the predicted slot.
        // Never retry the insert alone: roll back the projection and fence.
        ensure!(tx.execute(
            "INSERT INTO workflow.workflow_events
             (run_id,id,type,correlation_id,spec_version,created_at,payload_cbor,resume_id,resume_payload_digest)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) ON CONFLICT (run_id,id) DO NOTHING",
            &[id,&slot,&write.event_type(),&write.correlation(),&version,&at,&data,&resume,&digest],
        )? == 1, STALE);
        wake(&mut tx, &self.prefix, fence, write.change, &slot)?;
        tx.commit()?;
        // LISTEN is a latency optimization. Notification failure cannot
        // turn an acknowledged transaction into an apparent refusal.
        let _ = self
            .db
            .query_one("SELECT pg_notify('workflow_run_events',$1)", &[id]);
        if matches!(write.change, Change::Complete) {
            let _ = self
                .db
                .query_one("SELECT pg_notify('workflow_run_status',$1)", &[id]);
        }
        Ok(())
    }
}

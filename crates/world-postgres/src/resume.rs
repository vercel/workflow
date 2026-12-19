//! An external sender locks the run, not the worker's delivery lease. Its
//! receipt and a fresh Graphile wake become visible in the same commit.
use anyhow::{Context, Result, ensure};
use serde_json::json;
use workflow_sdk_payload::Payload;
use workflow_sdk_world::{HookResume, HookTarget};

use super::{PostgresWorld, cbor, queue};

pub struct PreparedResume {
    resume: HookResume,
    app: String,
    context: Vec<u8>,
    recipient: Option<String>,
    topic: String,
}

impl PreparedResume {
    pub fn run_id(&self) -> &str {
        &self.resume.target().run_id
    }
    pub fn resume_id(&self) -> &str {
        self.resume.resume_id()
    }
}

impl PostgresWorld {
    /// Resolve the token once. A later takeover cannot redirect this send.
    pub fn prepare_resume(
        &mut self,
        token: &str,
        value: Payload,
        namespace: Option<&str>,
    ) -> Result<PreparedResume> {
        let row = self.db.query_opt(
            "SELECT r.id,r.name,r.spec_version::integer,r.execution_context_cbor,r.encryption_public_key,h.hook_id
             FROM workflow.workflow_hooks h JOIN workflow.workflow_runs r ON h.run_id=r.id
             JOIN workflow.workflow_event_slots s ON s.run_id=r.id
             WHERE h.token=$1 AND h.claims_token AND NOT h.is_webhook AND NOT h.is_system
             AND h.claimed_from IS NULL AND h.token_retention_until IS NULL
             AND r.app_prefix=$2 AND r.deployment_id=$3 AND r.job_prefix=$4
             AND r.status='running' AND r.expired_at IS NULL AND r.start_hook_cbor IS NULL
             AND r.dynamic_workflow_code_cbor IS NULL AND NOT (r.attributes ?| ARRAY['$retention','$parentRunId'])",
            &[&token, &self.app, &self.deployment, &self.prefix],
        )?.context("ordinary hook not found in this deployment")?;
        let target = HookTarget {
            run_id: row.try_get(0)?,
            workflow: row.try_get(1)?,
            deployment: self.deployment.clone(),
            version: row.try_get::<_, i32>(2)?.try_into()?,
            token: token.into(),
            hook_id: row.try_get(5)?,
        };
        let context: Vec<u8> = row.try_get(3)?;
        let recipient: Option<String> = row.try_get(4)?;
        let metadata = cbor::context(&context)?;
        Ok(PreparedResume {
            resume: target.prepare(&metadata, recipient.as_deref(), namespace, value)?,
            app: self.app.clone(),
            context,
            recipient,
            topic: queue::topic(&metadata)?,
        })
    }

    /// Retry on a fresh connection after an uncertain commit. Even after
    /// terminal cleanup the original event proves the wake was committed.
    pub fn send_resume(&mut self, prepared: &PreparedResume) -> Result<String> {
        let resume = &prepared.resume;
        let target = resume.target();
        let id = &target.run_id;
        ensure!(
            self.app == prepared.app && self.deployment == target.deployment,
            "wrong Postgres hook deployment"
        );
        let version = i32::try_from(target.version)?;
        let data = cbor::encode(
            &json!({"token":target.token,"workflowName":target.workflow}),
            Some(("payload", &cbor::frame(resume.frame())?)),
        )?;
        let mut tx = self
            .db
            .build_transaction()
            .isolation_level(postgres::IsolationLevel::ReadCommitted)
            .start()?;
        let run = tx
            .query_opt(
                "SELECT status::text FROM workflow.workflow_runs
             WHERE id=$1 AND name=$2 AND deployment_id=$3 AND spec_version::integer=$4
             AND app_prefix=$5 AND job_prefix=$6 AND execution_context_cbor=$7
             AND encryption_public_key IS NOT DISTINCT FROM $8 AND expired_at IS NULL FOR UPDATE",
                &[
                    id,
                    &target.workflow,
                    &self.deployment,
                    &version,
                    &self.app,
                    &self.prefix,
                    &prepared.context,
                    &prepared.recipient,
                ],
            )?
            .context("changed Postgres hook target")?;
        // Re-read after acquiring the run lock: another sender may have
        // committed while we waited, including a non-native sender.
        if let Some(prior) = tx.query_opt(
            "SELECT id,correlation_id,resume_id,resume_payload_digest,payload_cbor
             FROM workflow.workflow_events WHERE run_id=$1 AND type='hook_received'
             AND (correlation_id=$2 OR resume_id=$3) ORDER BY id LIMIT 1",
            &[id, &target.hook_id, &resume.resume_id()],
        )? {
            ensure!(
                prior.try_get::<_, &str>(1)? == target.hook_id
                    && prior.try_get::<_, Option<&str>>(2)? == Some(resume.resume_id())
                    && prior.try_get::<_, Option<&str>>(3)? == Some(resume.digest())
                    && prior.try_get::<_, Option<&[u8]>>(4)? == Some(data.as_slice()),
                "one-shot hook already received a different submission"
            );
            let slot = prior.try_get(0)?;
            tx.commit()?;
            return Ok(slot);
        }
        ensure!(
            run.try_get::<_, &str>(0)? == "running",
            "hook run is no longer running"
        );
        tx.query_opt(
            "SELECT hook_id FROM workflow.workflow_hooks WHERE run_id=$1 AND hook_id=$2
             AND token=$3 AND claims_token AND NOT is_webhook AND NOT is_system
             AND claimed_from IS NULL AND token_retention_until IS NULL FOR UPDATE",
            &[id, &target.hook_id, &target.token],
        )?
        .context("hook no longer owned by this run")?;
        let tail = tx.query_one(
            "SELECT id FROM workflow.workflow_events WHERE run_id=$1 ORDER BY id DESC LIMIT 1",
            &[id],
        )?;
        let tail: &str = tail.try_get(0)?;
        let seq = tail
            .strip_prefix("evnt_")
            .and_then(|s| s.parse::<u64>().ok())
            .context("invalid hook event cursor")?;
        ensure!(
            tail == format!("evnt_{seq:026}"),
            "invalid hook event cursor"
        );
        let slot = format!(
            "evnt_{:026}",
            seq.checked_add(1).context("event cursor overflow")?
        );
        tx.execute(
            "INSERT INTO workflow.workflow_events
             (run_id,id,type,correlation_id,spec_version,created_at,payload_cbor,resume_id,resume_payload_digest)
             VALUES ($1,$2,'hook_received',$3,$4,clock_timestamp(),$5,$6,$7)",
            &[id,&slot,&target.hook_id,&version,&data,&resume.resume_id(),&resume.digest()],
        )?;
        tx.execute(
            "UPDATE workflow.workflow_runs SET wake_pending=true WHERE id=$1 AND NOT wake_pending",
            &[id],
        )?;
        let message = format!("msg_{}", ulid::Ulid::new());
        let body = json!({"runId":id,"runSpecVersion":version,"wakeEventId":slot});
        queue::enqueue(
            &mut tx,
            &self.prefix,
            &prepared.topic,
            &target.workflow,
            &body,
            &message,
            &message,
        )?;
        tx.commit()?;
        let _ = self
            .db
            .query_one("SELECT pg_notify('workflow_run_events',$1)", &[id]);
        Ok(slot)
    }
}

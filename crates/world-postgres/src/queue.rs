//! Graphile Worker 0.16, SDK flows and background steps. The Graphile
//! lock and the SDK run lease are different: a redelivery reuses the job
//! ID, but must fence its predecessor by a fresh lock holder.
mod timer;

use std::{
    sync::{Mutex, mpsc},
    thread,
    time::{Duration, SystemTime, UNIX_EPOCH},
};

use anyhow::{Context, Result, ensure};
use base64::{Engine, engine::general_purpose::STANDARD};
use postgres::{Row, Transaction};
use serde_json::{Value, json};
use workflow_sdk_payload::storage::SdkCodec;
use workflow_sdk_world::{
    Reader, Snapshot,
    handoff::{
        self, Action, Background, Delivery, Fence, Host, Outcome, PendingStep, StepMessage, World,
        Write,
    },
    step_key,
};
use zeroize::Zeroizing;

use super::{PostgresWorld, cbor};

pub(super) fn topic(context: &Value) -> Result<String> {
    match context.get("queueNamespace") {
        None => Ok("__wkf_workflow_".to_owned()),
        Some(value) => {
            let ns = value.as_str().context("invalid queue namespace")?;
            ensure!(
                ns.starts_with(|c: char| c.is_ascii_lowercase())
                    && ns
                        .bytes()
                        .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit()),
                "invalid queue namespace"
            );
            Ok(format!("__{ns}_wkf_workflow_"))
        }
    }
}

pub(super) fn enqueue(
    tx: &mut Transaction<'_>,
    prefix: &str,
    topic: &str,
    name: &str,
    body: &Value,
    message: &str,
    key: &str,
) -> Result<()> {
    let payload = json!({"id":name,"data":STANDARD.encode(serde_json::to_vec(body)?),
        "messageId":message,"attempt":1,"jobKey":key,"prefix":topic});
    add_job(tx, prefix, &payload, key, None)
}

fn add_job(
    tx: &mut Transaction<'_>,
    prefix: &str,
    payload: &Value,
    key: &str,
    run_at: Option<SystemTime>,
) -> Result<()> {
    // A repeated timer send must not replace an in-flight hop. Ordinary
    // recovery jobs can replace a pending message under the same key.
    let mode = if run_at.is_some() {
        "unsafe_dedupe"
    } else {
        "preserve_run_at"
    };
    // The SDK allows 49 delivery attempts plus 24 terminal write retries.
    tx.query_one(
        "SELECT graphile_worker.add_job(identifier => $1, payload => $2::json,
         max_attempts => 73, job_key => $3, job_key_mode => $4, run_at => coalesce($5, now()))",
        &[&format!("{prefix}flows"), payload, &key, &mode, &run_at],
    )?;
    Ok(())
}

fn send_step(
    tx: &mut Transaction<'_>,
    target: &timer::Target<'_>,
    step: &PendingStep,
    resend: bool,
) -> Result<()> {
    let key = step_key(&step.id, &step.name);
    // A peek avoids touching a locked job's revision. unsafe_dedupe
    // still prevents duplicate ownership if two sends race.
    if resend
        && tx
            .query_opt(
                "SELECT 1 FROM graphile_worker._private_jobs WHERE key=$1",
                &[&key],
            )?
            .is_some()
    {
        return Ok(());
    }
    let mut body = step.message(resend)?;
    body["runId"] = target.run.into();
    body["runSpecVersion"] = target.version.into();
    let due = match step.state {
        Background::Retrying { due, .. } => UNIX_EPOCH + Duration::from_millis(due),
        _ => SystemTime::now(),
    };
    let payload = json!({"id":target.name,"prefix":target.topic,"attempt":1,
        "messageId":format!("msg_{}",ulid::Ulid::new()),"idempotencyKey":key,
        "data":STANDARD.encode(serde_json::to_vec(&body)?)});
    add_job(tx, target.prefix, &payload, &key, Some(due))
}

pub use handoff::JobResult;

enum Pickup {
    Leased(Claim),
    Handled(JobResult),
}

pub(super) struct Claim {
    job: i64,
    worker: String,
    run: String,
    pub(super) message: String,
    terminal: bool,
    timer: Option<timer::Continuation>,
    step: Option<StepMessage>,
}

impl Claim {
    pub(super) fn schedule(
        &self,
        tx: &mut Transaction<'_>,
        prefix: &str,
        fence: &Fence,
        change: handoff::Change<'_>,
    ) -> Result<()> {
        let target = timer::Target {
            prefix,
            topic: &topic(&fence.context)?,
            name: &fence.name,
            run: &self.run,
            version: fence.version,
        };
        match change {
            handoff::Change::Retry {
                id,
                name,
                attempt,
                retry_after,
            } => send_step(
                tx,
                &target,
                &PendingStep::retry(id, name, attempt, retry_after),
                false,
            ),
            handoff::Change::Arm { id, resume_at, .. } => {
                target.schedule(tx, id, resume_at, self.timer.as_ref())
            }
            handoff::Change::Elapsed {
                successor: Some(next),
                ..
            } => {
                // The SDK may have armed only the chain head. A native
                // sibling may already have advanced to a later hop or an
                // early re-arm, whose key differs from the initial one.
                let key_prefix = format!("wait:{}:{}:", next.id, next.due);
                if tx
                    .query_opt(
                        "SELECT 1 FROM graphile_worker._private_jobs j
                     JOIN graphile_worker._private_tasks t ON j.task_id=t.id
                     WHERE starts_with(j.key,$1) AND t.identifier=$2 AND j.id<>$3
                       AND (j.attempts<j.max_attempts OR j.locked_by IS NOT NULL) LIMIT 1",
                        &[&key_prefix, &format!("{prefix}flows"), &self.job],
                    )?
                    .is_none()
                {
                    target.schedule(tx, &next.id, next.due, self.timer.as_ref())?;
                }
                Ok(())
            }
            _ => anyhow::bail!("expected a timer or inline step retry"),
        }
    }

    fn park(&self, tx: &mut Transaction<'_>, prefix: &str, outcome: &Outcome) -> Result<()> {
        // Check the tail in a separate statement after acquiring the run
        // lock, so a concurrent resume cannot lose its recovery marker.
        tx.query_one(
            "SELECT 1 FROM workflow.workflow_runs WHERE id=$1 FOR UPDATE",
            &[&self.run],
        )?;
        let row = tx.query_opt(
            "UPDATE workflow.workflow_runs SET wake_pending=false WHERE id=$1 AND status='running'
             AND (SELECT id FROM workflow.workflow_events WHERE run_id=$1 ORDER BY id DESC LIMIT 1)=$2
             RETURNING name,spec_version::integer,execution_context_cbor",
            &[&self.run,&format!("evnt_{:026}",outcome.cursor.seq)],
        )?;
        let Some(row) = row else { return Ok(()) };
        let target = timer::Target {
            prefix,
            topic: &topic(&cbor::context(row.try_get("execution_context_cbor")?)?)?,
            run: &self.run,
            name: row.try_get("name")?,
            version: row.try_get::<_, i32>("spec_version")?.try_into()?,
        };
        if let Action::Retrying { pending, .. }
        | Action::Dispatched { pending }
        | Action::Sleeping { pending, .. } = &outcome.action
        {
            // A shipping orchestrator may have exited between recording
            // creation or promotion and sending the first message. Never
            // issue a new message for an attempt in progress.
            let dispatched: std::collections::HashSet<_> = outcome.step_ids.iter().collect();
            for step in pending {
                if !dispatched.contains(&step.id) && !matches!(step.state, Background::Running) {
                    send_step(tx, &target, step, true)?;
                }
            }
        }
        // The delivered timer spent its key even if a different wait or
        // retry has the earliest deadline in this group.
        if let Some((timer, wait)) = self.open_timer(outcome) {
            target.schedule(tx, &wait.id, wait.due, Some(timer))?;
        }
        Ok(())
    }

    fn open_timer<'a>(
        &self,
        outcome: &'a Outcome,
    ) -> Option<(&timer::Continuation, &'a workflow_sdk_world::timers::Wait)> {
        let timer = self.timer.as_ref()?;
        let wait = outcome.waits.iter().find(|w| w.id == timer.id)?;
        Some((timer, wait))
    }

    /// Keep both rows locked until the event or acknowledgement commits.
    pub(super) fn verify(&self, tx: &mut Transaction<'_>) -> Result<()> {
        tx.query_opt(
            "SELECT 1 FROM graphile_worker._private_jobs j
             JOIN workflow.workflow_run_delivery_leases l ON l.owner_job_id=j.id
             WHERE j.id=$1 AND j.locked_by=$2 AND l.run_id=$3 FOR UPDATE OF j,l",
            &[&self.job, &self.worker, &self.run],
        )?
        .context("lost Postgres job or run lease")?;
        Ok(())
    }

    fn renew(&self, db: &Mutex<&mut PostgresWorld>, stopped: mpsc::Receiver<()>) -> Result<()> {
        while let Err(mpsc::RecvTimeoutError::Timeout) =
            stopped.recv_timeout(Duration::from_secs(10))
        {
            let renewed = db.lock().unwrap().db.execute(
                "UPDATE graphile_worker._private_jobs SET locked_at=now() WHERE id=$1 AND locked_by=$2",
                &[&self.job,&self.worker],
            )?;
            ensure!(renewed == 1, "lost Graphile job lock");
        }
        Ok(())
    }
}

struct Leased<'a, 'b> {
    world: &'a Mutex<&'b mut PostgresWorld>,
    claim: &'a Claim,
}

impl Reader for Leased<'_, '_> {
    fn snapshot(&mut self, id: &str, through: Option<u64>, codec: &SdkCodec) -> Result<Snapshot> {
        self.world.lock().unwrap().snapshot(id, through, codec)
    }
}

impl World for Leased<'_, '_> {
    fn append(&mut self, fence: &Fence, write: &Write<'_>) -> Result<()> {
        self.world
            .lock()
            .unwrap()
            .write(fence, write, Some(self.claim), None)
    }
    fn append_result(
        &mut self,
        fence: &Fence,
        write: &Write<'_>,
        receipts: &mut handoff::Receipts<'_>,
    ) -> Result<u64> {
        self.world
            .lock()
            .unwrap()
            .write(fence, write, Some(self.claim), Some(receipts))?;
        Ok(write.at)
    }
}

impl Delivery for Leased<'_, '_> {
    fn run_id(&self) -> &str {
        &self.claim.run
    }
    fn message_id(&self) -> &str {
        &self.claim.message
    }
    fn step_message(&self) -> Option<StepMessage> {
        self.claim.step.clone()
    }
}

// An executor request or legacy hook input stays available to the original
// runner. Queued copies of workflow and step arguments are never authoritative.
struct Flow<'a> {
    name: &'a str,
    message: &'a str,
    run: String,
    timer: Option<timer::Continuation>,
    step: Option<StepMessage>,
}

fn flow(payload: &Value) -> Option<Flow<'_>> {
    let message = payload["messageId"].as_str()?.strip_prefix("msg_")?;
    if message.is_empty() {
        return None;
    }
    let data = STANDARD.decode(payload["data"].as_str()?).ok()?;
    let body: Value = serde_json::from_slice(&data).ok()?;
    if ["hookInput", "invoke", "waitId", "completeWaits"]
        .iter()
        .any(|k| body.get(k).is_some())
    {
        return None;
    }
    let id = body["runId"].as_str()?;
    if !id.starts_with("wrun_") {
        return None;
    }
    let timer = match body.get("waitContinuation") {
        Some(value) => Some(timer::Continuation::parse(value)?),
        None => None,
    };
    let step = StepMessage::parse(&body).ok()?;
    if let Some(target) = &step {
        if payload["idempotencyKey"].as_str()? != step_key(&target.id, &target.name) {
            return None;
        }
    }
    Some(Flow {
        name: payload["id"].as_str()?,
        message: payload["messageId"].as_str()?,
        run: id.into(),
        timer,
        step,
    })
}

impl PostgresWorld {
    fn claim(&mut self, names: &[String], topic: &str, host: &impl Host) -> Result<Option<Pickup>> {
        let task = format!("{}flows", self.prefix);
        // Page past unsupported messages and held leases. Lock only one
        // candidate at a time, and recheck availability and revision then.
        let mut after: Option<(i16, SystemTime, i64)> = None;
        loop {
            let rows = self.db.query(
                "SELECT j.id,j.revision,j.payload,j.priority,j.run_at,j.key
                 FROM graphile_worker._private_jobs j
                 JOIN graphile_worker._private_tasks t ON t.id=j.task_id
                 WHERE t.identifier=$1 AND j.job_queue_id IS NULL AND j.flags IS NULL
                   AND j.run_at<=now() AND j.attempts<j.max_attempts
                   AND (j.is_available OR (j.locked_by LIKE 'sdk-rust:%' AND j.locked_at < now()-interval '300 seconds'))
                   AND j.payload->>'id'=ANY($2::text[])
                   AND COALESCE(j.payload->>'prefix','__wkf_workflow_')=$3
                   AND ($4::smallint IS NULL OR (j.priority,j.run_at,j.id)>($4,$5,$6))
                 ORDER BY j.priority,j.run_at,j.id LIMIT 32",
                &[&task,&names,&topic,&after.map(|k|k.0),&after.map(|k|k.1),&after.map(|k|k.2)],
            )?;
            let more = rows.len() == 32;
            for row in rows {
                after = Some((
                    row.try_get("priority")?,
                    row.try_get("run_at")?,
                    row.try_get("id")?,
                ));
                if let Some(claim) = self.try_claim(row, topic, host)? {
                    return Ok(Some(claim));
                }
            }
            if !more {
                return Ok(None);
            }
        }
    }

    fn try_claim(
        &mut self,
        candidate: Row,
        expected_topic: &str,
        host: &impl Host,
    ) -> Result<Option<Pickup>> {
        let payload: Value = candidate.try_get("payload")?;
        let Some(Flow {
            name,
            message,
            run,
            timer,
            step,
        }) = flow(&payload)
        else {
            return Ok(None);
        };
        if let Some(target) = &step {
            if host.retry_policy(&target.name).is_none()
                || candidate.try_get::<_, Option<&str>>("key")?
                    != payload["idempotencyKey"].as_str()
            {
                return Ok(None);
            }
        }
        let job: i64 = candidate.try_get("id")?;
        let revision: i32 = candidate.try_get("revision")?;
        let mut tx = self.db.transaction()?;
        let Some(row) = tx.query_opt(
            "SELECT r.status::text,r.execution_context_cbor,j.locked_by,r.spec_version::integer
             FROM graphile_worker._private_jobs j JOIN workflow.workflow_runs r ON r.id=$3
             WHERE j.id=$1 AND j.revision=$2 AND j.run_at<=now() AND j.attempts<j.max_attempts
               AND (j.is_available OR (j.locked_by LIKE 'sdk-rust:%' AND j.locked_at < now()-interval '300 seconds'))
               AND r.name=$4 AND r.app_prefix=$5 AND r.deployment_id=$6 AND r.job_prefix=$7
               AND r.spec_version::integer BETWEEN 9 AND 11 AND r.start_hook_cbor IS NULL
               AND r.expired_at IS NULL AND r.dynamic_workflow_code_cbor IS NULL
               AND NOT (r.attributes ?| ARRAY['$parentRunId','$retention'])
               AND NOT EXISTS(SELECT FROM workflow.workflow_invocations WHERE run_id=r.id)
             FOR UPDATE OF j SKIP LOCKED",
            &[&job,&revision,&run,&name,&self.app,&self.deployment,&self.prefix],
        )? else {return Ok(None)};
        let ctx = cbor::context(row.try_get("execution_context_cbor")?)?;
        if topic(&ctx)? != expected_topic || ctx.get("completionParentRunId").is_some() {
            return Ok(None);
        }
        let terminal = matches!(
            row.try_get::<_, &str>("status")?,
            "cancelled" | "completed" | "failed"
        );
        // An intermediate timer doesn't run workflow code. Forward and
        // acknowledge under the job row lock, independently of any owner
        // currently driving the workflow. Never coalesce this message.
        if let Some((continuation, due)) = timer
            .as_ref()
            .and_then(|t| t.deadline().map(|due| (t, due)))
        {
            if !terminal {
                let target = timer::Target {
                    prefix: &self.prefix,
                    topic: expected_topic,
                    name,
                    run: &run,
                    version: row.try_get::<_, i32>("spec_version")?.try_into()?,
                };
                target.schedule(&mut tx, &continuation.id, due, Some(continuation))?;
            }
            tx.execute(
                "DELETE FROM graphile_worker._private_jobs WHERE id=$1",
                &[&job],
            )?;
            tx.commit()?;
            return Ok(Some(Pickup::Handled(JobResult {
                run_id: run,
                outcome: None,
                forwarded_until: (!terminal).then_some(due),
            })));
        }
        // A competing job remains queued. Never replace or discard messages
        // a TypeScript worker already coalesced onto the lease.
        if tx.execute(
            "INSERT INTO workflow.workflow_run_delivery_leases AS l (run_id,owner_job_id)
             VALUES ($1,$2) ON CONFLICT (run_id) DO UPDATE
             SET owner_job_id=excluded.owner_job_id,claimed_at=now()
             WHERE l.owner_job_id=$2 OR NOT EXISTS (
                SELECT FROM graphile_worker._private_jobs owner WHERE owner.id=l.owner_job_id
                AND (owner.locked_at IS NOT NULL OR owner.attempts<owner.max_attempts))",
            &[&run, &job],
        )? != 1
        {
            return Ok(None);
        }
        let worker = format!("sdk-rust:{}", ulid::Ulid::new());
        // A Rust lock holder is unique to this claim. On takeover the
        // predecessor cannot remove its own registration any more.
        if let Some(previous) = row.try_get::<_, Option<&str>>("locked_by")? {
            tx.execute(
                "DELETE FROM workflow.workflow_job_lock_holders WHERE worker_id=$1",
                &[&previous],
            )?;
        }
        tx.execute(
            "UPDATE graphile_worker._private_jobs SET locked_at=now(),locked_by=$2,attempts=attempts+1 WHERE id=$1",
            &[&job,&worker],
        )?;
        tx.execute("INSERT INTO workflow.workflow_job_lock_holders (worker_id,renewed_at) VALUES ($1,now())", &[&worker])?;
        tx.commit()?;
        Ok(Some(Pickup::Leased(Claim {
            job,
            worker,
            run,
            message: message.into(),
            terminal,
            timer,
            step,
        })))
    }

    fn release(&mut self, claim: &Claim, result: Option<&JobResult>) -> Result<()> {
        let mut tx = self.db.transaction()?;
        claim.verify(&mut tx)?;
        // A concurrent TypeScript runner can leave an ordinary wake and
        // deferred starts on our lease. Re-publish them atomically with
        // deleting the lease, even on a failed attempt.
        tx.query_one(
            "WITH released AS (
               DELETE FROM workflow.workflow_run_delivery_leases WHERE run_id=$1 AND owner_job_id=$2
               RETURNING wake,deferred
             ), pending AS (
               SELECT jsonb_array_elements(deferred || CASE WHEN wake IS NULL THEN '[]'::jsonb
                 ELSE jsonb_build_array(wake) END) AS job FROM released
             ) SELECT count(graphile_worker.add_job(identifier => job->>'task',
                payload => (job->'payload')::json, job_key => job->>'jobKey',
                max_attempts => (job->>'maxAttempts')::integer, job_key_mode => 'preserve_run_at'))
               FROM pending",
            &[&claim.run, &claim.job],
        )?;
        if let Some(done) = result {
            let mut reschedule = None;
            if let Some(outcome) = &done.outcome {
                if let (Some(_), Action::Retrying { wake_at_ms, .. }) =
                    (&claim.step, &outcome.action)
                {
                    reschedule = Some(UNIX_EPOCH + Duration::from_millis(*wake_at_ms));
                } else if matches!(
                    outcome.action,
                    Action::Yielded | Action::Step(_) | Action::Ignored
                ) {
                    let row = tx.query_one("SELECT name,spec_version::integer,execution_context_cbor FROM workflow.workflow_runs WHERE id=$1 FOR UPDATE", &[&claim.run])?;
                    let name: &str = row.try_get("name")?;
                    let version: i32 = row.try_get("spec_version")?;
                    let topic = topic(&cbor::context(row.try_get("execution_context_cbor")?)?)?;
                    // A yield preserves inline ownership. A settled step
                    // wakes the orchestrator with a fresh message identity.
                    let job_key = format!("msg_{}", ulid::Ulid::new());
                    let message = if claim.step.is_some() {
                        &job_key
                    } else {
                        &claim.message
                    };
                    let mut body = json!({"runId":claim.run,"runSpecVersion":version});
                    // A yield moves the same delivery to a new job. Carry
                    // the spent timer identity through any further yields.
                    if let Some((timer, _)) = claim.open_timer(outcome) {
                        body["waitContinuation"] =
                            json!({"correlationId":timer.id,"attempt":timer.attempt});
                    }
                    enqueue(
                        &mut tx,
                        &self.prefix,
                        &topic,
                        name,
                        &body,
                        message,
                        &job_key,
                    )?;
                } else if matches!(
                    outcome.action,
                    Action::Waiting(_)
                        | Action::Sleeping { .. }
                        | Action::Retrying { .. }
                        | Action::Dispatched { .. }
                ) {
                    claim.park(&mut tx, &self.prefix, outcome)?;
                }
            }
            let changed = if let Some(due) = reschedule {
                // Retain the same key and message. A scheduled retry is
                // not a failed Graphile delivery. Count it in deliveryOffset
                // so a shipping worker observes a redelivery.
                tx.execute(
                    "UPDATE graphile_worker._private_jobs SET locked_by=NULL,locked_at=NULL,
                     run_at=$3,attempts=0,last_error=NULL,revision=revision+1,
                     payload=jsonb_set(payload::jsonb,'{deliveryOffset}',
                        to_jsonb(coalesce((payload->>'deliveryOffset')::integer,0)+attempts))::json
                     WHERE id=$1 AND locked_by=$2",
                    &[&claim.job, &claim.worker, &due],
                )?
            } else {
                tx.execute(
                    "DELETE FROM graphile_worker._private_jobs WHERE id=$1 AND locked_by=$2",
                    &[&claim.job, &claim.worker],
                )?
            };
            ensure!(changed == 1, "lost Graphile acknowledgement");
        } else {
            // Keep the message ID across retries, but never store guest
            // exception text (which can contain plaintext workflow data).
            ensure!(
                tx.execute(
                    "UPDATE graphile_worker._private_jobs SET locked_at=NULL,locked_by=NULL,
                 run_at=now()+make_interval(secs=>exp(least(attempts,10)::double precision)),
                 last_error='SDK delivery failed' WHERE id=$1 AND locked_by=$2",
                    &[&claim.job, &claim.worker],
                )? == 1,
                "lost Graphile retry"
            );
        }
        tx.execute(
            "DELETE FROM workflow.workflow_job_lock_holders WHERE worker_id=$1",
            &[&claim.worker],
        )?;
        tx.commit()?;
        Ok(())
    }

    /// Claim at most one due flow from this deployment. No application
    /// callback runs with a database transaction or connection mutex held.
    pub fn work_once(
        &mut self,
        names: &[String],
        namespace: Option<&str>,
        max_steps: usize,
        resolve: impl FnOnce(&str) -> Result<Option<[u8; 32]>>,
        host: &mut impl Host,
    ) -> Result<Option<JobResult>> {
        ensure!(max_steps > 0, "expected a positive step limit");
        let topic = topic(&namespace.map_or_else(|| json!({}), |ns| json!({"queueNamespace":ns})))?;
        let claim = match self.claim(names, &topic, host)? {
            None => return Ok(None),
            Some(Pickup::Handled(result)) => return Ok(Some(result)),
            Some(Pickup::Leased(claim)) => claim,
        };
        let result = if claim.terminal {
            Ok(None)
        } else {
            let world = Mutex::new(&mut *self);
            thread::scope(|scope| {
                let (stop, stopped) = mpsc::channel();
                let renewal = scope.spawn(|| claim.renew(&world, stopped));
                let delivery = resolve(&claim.run).and_then(|key| {
                    let key = key.map(Zeroizing::new);
                    let mut leased = Leased {
                        world: &world,
                        claim: &claim,
                    };
                    handoff::deliver_job(&mut leased, key.as_deref(), host, max_steps)
                });
                drop(stop);
                renewal.join().unwrap()?;
                delivery.map(Some)
            })
        }
        .map(|outcome| JobResult {
            run_id: claim.run.clone(),
            outcome,
            forwarded_until: None,
        });
        self.release(&claim, result.as_ref().ok())?;
        result.map(Some)
    }
}

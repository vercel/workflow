use anyhow::{Context, Result, bail, ensure};
use rusqlite::{Transaction, params};
use serde_json::{Value, json};
use workflow_sdk_core::{Effect, Job, Record, Terminal};
use workflow_sdk_payload::{Payload, Shape, storage::Codec};

use crate::{
    Position, Run, SPEC,
    codec::{date, decode, millis, payload},
    log::{append, correlation},
};

struct Writer<'a> {
    tx: &'a Transaction<'a>,
    run: &'a mut Run,
    codec: &'a Codec,
    at: Value,
    ms: u64,
    last: Option<Value>,
    receipts_verified: bool,
}

impl Writer<'_> {
    fn event(&mut self, mut doc: Value) -> Result<()> {
        doc["createdAt"] = self.at.clone();
        // Hold one row so a checkpoint can identify the exact end of this
        // decision without updating an event after append.
        if let Some(previous) = self.last.take() {
            append(self.tx, &self.run.id, self.run.cursor.seq, previous)?;
        } else {
            doc["coreTurn"] = json!(true);
        }
        self.run.cursor.seq += 1;
        if doc["eventType"] != "run_cancelled" {
            self.run.cursor.seq_in_band += 1;
        }
        self.last = Some(doc);
        Ok(())
    }

    fn listen(&mut self, id: u32, token: &str) -> Result<()> {
        let run = &self.run.id;
        let hook = correlation("hook", run, id);
        let doc = json!({"runId":run,"hookId":hook,"token":token,"ownerId":"local-owner",
            "projectId":"local-project","environment":"local","createdAt":self.at,
            "specVersion":SPEC,"isWebhook":false,"isSystem":false});
        self.tx
            .execute(
                "INSERT INTO hook_tokens(token,hook_id,run_id) VALUES(?,?,?)",
                params![token, hook, run],
            )
            .context("hook token is already in use")?;
        self.tx.execute(
            "INSERT INTO hooks(hook_id,run_id,token,created_at,doc) VALUES(?,?,?,?,?)",
            params![hook, run, token, self.ms, doc.to_string()],
        )?;
        self.event(json!({"eventType":"hook_created","correlationId":hook,"eventData":{"token":token,"isWebhook":false}}))
    }

    fn consume(&mut self, id: u32, value: &Payload) -> Result<()> {
        let run = &self.run.id;
        let hook = correlation("hook", run, id);
        if !self.receipts_verified {
            let doc: String = self
                .tx
                .query_row(
                    "SELECT doc FROM events WHERE run_id=? AND correlation_id=?
                 AND event_type='hook_received' ORDER BY seq LIMIT 1",
                    params![run, hook],
                    |r| r.get(0),
                )
                .context("no durable hook receipt")?;
            let receipt: Value = serde_json::from_str(&doc)?;
            ensure!(
                &decode(self.codec, &receipt["eventData"]["payload"], Shape::Value)? == value,
                "hook payload mismatch"
            );
        }
        ensure!(
            self.tx.execute(
                "DELETE FROM hooks WHERE hook_id=? AND run_id=?",
                params![hook, run]
            )? == 1,
            "hook is no longer live"
        );
        self.tx.execute(
            "DELETE FROM hook_tokens WHERE hook_id=? AND run_id=?",
            params![hook, run],
        )?;
        self.tx.execute(
            "INSERT INTO hook_disposals(hook_id,run_id) VALUES(?,?)",
            params![hook, run],
        )?;
        self.event(json!({"eventType":"hook_disposed","correlationId":hook}))
    }

    fn arm(&mut self, id: u32, deadline: u64) -> Result<()> {
        let run = &self.run.id;
        let key = correlation("wait", run, id);
        let due = date(deadline)?;
        let doc = json!({"waitId":format!("{run}-{key}"),"runId":run,"status":"waiting",
            "resumeAt":due,"createdAt":self.at,"updatedAt":self.at,"specVersion":SPEC});
        self.tx.execute(
            "INSERT INTO waits(run_id,wait_id,doc) VALUES(?,?,?)",
            params![run, key, doc.to_string()],
        )?;
        self.event(
            json!({"eventType":"wait_created","correlationId":key,"eventData":{"resumeAt":due}}),
        )
    }

    fn fire(&mut self, id: u32) -> Result<()> {
        let run = &self.run.id;
        let key = correlation("wait", run, id);
        let raw: String = self.tx.query_row(
            "SELECT doc FROM waits WHERE run_id=? AND wait_id=?",
            params![run, key],
            |r| r.get(0),
        )?;
        let mut doc: Value = serde_json::from_str(&raw)?;
        ensure!(
            doc["status"] == "waiting" && millis(&doc["resumeAt"])? <= self.ms,
            "invalid timer delivery"
        );
        doc["status"] = json!("completed");
        doc["completedAt"] = self.at.clone();
        doc["updatedAt"] = self.at.clone();
        self.tx.execute(
            "UPDATE waits SET doc=? WHERE run_id=? AND wait_id=?",
            params![doc.to_string(), run, key],
        )?;
        self.event(json!({"eventType":"wait_completed","correlationId":key,"eventData":{"resumeAt":doc["resumeAt"]}}))
    }

    fn step(&self, key: &str) -> Result<Value> {
        let raw: String = self
            .tx
            .query_row(
                "SELECT doc FROM steps WHERE run_id=? AND step_id=?",
                params![self.run.id, key],
                |r| r.get(0),
            )
            .context("unknown step")?;
        Ok(serde_json::from_str(&raw)?)
    }

    fn update_step(&self, key: &str, doc: &Value) -> Result<()> {
        self.tx.execute(
            "UPDATE steps SET doc=? WHERE run_id=? AND step_id=?",
            params![doc.to_string(), self.run.id, key],
        )?;
        Ok(())
    }

    fn start_step(
        &mut self,
        id: u32,
        name: &str,
        value: &Payload,
        attempt: u32,
        policy: Option<Value>,
    ) -> Result<()> {
        let run = &self.run.id;
        let key = correlation("step", run, id);
        let input = payload(self.codec, value, Shape::StepInput)?;
        let mut event = json!({"eventType":"step_started","correlationId":key,
            "eventData":{"stepName":name,"workflowName":self.run.name,"input":input,"attempt":attempt}});
        if let Some(policy) = policy {
            event["coreRetry"] = policy;
        }
        if attempt == 1 {
            event["eventData"]["inline"] = json!(true);
            let doc = json!({"runId":run,"stepId":key,"stepName":name,"input":input,
                "coreRetrying":event.get("coreRetry").is_some(),
                "attempt":1,"status":"running","specVersion":SPEC,
                "startedAt":self.at,"createdAt":self.at,"updatedAt":self.at});
            self.tx.execute(
                "INSERT INTO steps(run_id,step_id,created_at,doc) VALUES(?,?,?,?)",
                params![run, key, self.ms, doc.to_string()],
            )?;
        } else {
            let mut doc = self.step(&key)?;
            ensure!(
                attempt > 1
                    && doc["status"] == "pending"
                    && doc["attempt"] == attempt - 1
                    && &decode(self.codec, &doc["input"], Shape::StepInput)? == value
                    && doc["stepName"] == name
                    && millis(&doc["retryAfter"])? <= self.ms,
                "stale or early attempt"
            );
            doc["status"] = json!("running");
            doc["attempt"] = json!(attempt);
            doc["updatedAt"] = self.at.clone();
            doc.as_object_mut().unwrap().remove("retryAfter");
            self.update_step(&key, &doc)?;
        }
        self.event(event)
    }

    fn finish_step(&mut self, id: u32, retry_attempt: Option<u32>, value: &Payload) -> Result<()> {
        let key = correlation("step", &self.run.id, id);
        let mut doc = self.step(&key)?;
        ensure!(
            doc["status"] == "running" && doc["attempt"] == retry_attempt.unwrap_or(1),
            "unexpected step completion"
        );
        let retrying = match doc["coreRetrying"].as_bool() {
            Some(retrying) => retrying,
            // A step may have been scheduled by an earlier build. Find
            // its policy by correlation, without loading its input.
            None => self.tx.query_row(
                "SELECT json_type(doc,'$.coreRetry') IS NOT NULL FROM events
                 WHERE run_id=? AND correlation_id=? AND event_type='step_started'
                 ORDER BY seq DESC LIMIT 1",
                params![self.run.id, key],
                |row| row.get(0),
            )?,
        };
        ensure!(
            retrying == retry_attempt.is_some(),
            "wrong step completion kind"
        );
        doc["status"] = json!("completed");
        doc["updatedAt"] = self.at.clone();
        doc["completedAt"] = self.at.clone();
        doc["output"] = payload(self.codec, value, Shape::Value)?;
        doc.as_object_mut().unwrap().remove("error");
        self.update_step(&key, &doc)?;
        // On a cold suffix the corresponding start can precede the cut.
        self.event(
            json!({"eventType":"step_completed","correlationId":key,"coreAttempt":retry_attempt,
            "eventData":{"stepName":doc["stepName"],"result":doc["output"]}}),
        )
    }

    fn fail_step(
        &mut self,
        id: u32,
        attempt: u32,
        reason: &str,
        retryable: bool,
        record: &Record<Payload>,
    ) -> Result<()> {
        let key = correlation("step", &self.run.id, id);
        let mut doc = self.step(&key)?;
        ensure!(
            doc["status"] == "running" && doc["attempt"] == attempt,
            "unexpected step failure"
        );
        let error = payload(self.codec, &Payload::new(json!(reason))?, Shape::Failure)?;
        let mut data = json!({"stepName":doc["stepName"],"error":error,"attempt":attempt});
        let kind = match (record.effects.as_slice(), &record.terminal) {
            (
                [
                    Effect::RetryAt {
                        id: step,
                        attempt: next,
                        deadline_ms,
                    },
                ],
                None,
            ) if *step == id && Some(*next) == attempt.checked_add(1) => {
                doc["status"] = json!("pending");
                doc["retryAfter"] = date(*deadline_ms)?;
                data["retryAfter"] = doc["retryAfter"].clone();
                "step_retrying"
            }
            (
                [],
                Some(Terminal::Failed {
                    id: step,
                    attempt: n,
                    reason: message,
                }),
            ) if *step == id && *n == attempt && message == reason => {
                doc["status"] = json!("failed");
                doc["completedAt"] = self.at.clone();
                "step_failed"
            }
            _ => bail!("missing retry or failure decision"),
        };
        doc["updatedAt"] = self.at.clone();
        doc["error"] = error;
        self.update_step(&key, &doc)?;
        self.event(json!({"eventType":kind,"correlationId":key,"eventData":data,"coreRetryable":retryable}))
    }

    fn finish_run(&mut self, record: &Record<Payload>) -> Result<()> {
        let event = match (&record.terminal, &record.result) {
            (None, None) => return Ok(()),
            (None, Some(value)) => {
                self.run.doc["status"] = json!("completed");
                self.run.doc["output"] = payload(self.codec, value, Shape::Value)?;
                json!({"eventType":"run_completed","eventData":{"output":self.run.doc["output"]}})
            }
            (Some(Terminal::Cancelled), None) => {
                ensure!(
                    matches!(record.turn.jobs.as_slice(), [Job::Cancel {}]),
                    "missing cancellation"
                );
                self.run.doc["status"] = json!("cancelled");
                json!({"eventType":"run_cancelled"})
            }
            (Some(Terminal::Failed { reason, .. }), None) => {
                ensure!(
                    matches!(record.turn.jobs.as_slice(), [Job::AttemptFailed { .. }]),
                    "missing failed attempt"
                );
                self.run.doc["status"] = json!("failed");
                self.run.doc["error"] =
                    payload(self.codec, &Payload::new(json!(reason))?, Shape::Failure)?;
                json!({"eventType":"run_failed","eventData":{"error":self.run.doc["error"]}})
            }
            _ => bail!("contradictory terminal decision"),
        };
        ensure!(record.effects.is_empty(), "terminal turn has new effects");
        self.run.doc["completedAt"] = self.at.clone();
        for table in ["hook_tokens", "hooks", "waits", "snapshots"] {
            self.tx.execute(
                &format!("DELETE FROM {table} WHERE run_id=?"),
                [&self.run.id],
            )?;
        }
        self.event(event)
    }
}

pub fn commit(
    tx: &Transaction,
    run: &mut Run,
    record: &Record<Payload>,
    codec: &Codec,
    receipts_verified: bool,
    checkpoint: bool,
) -> Result<Option<Position>> {
    let ms = record.turn.now_ms;
    ensure!(
        ms >= millis(&run.doc["updatedAt"])?,
        "clock moved backwards"
    );
    let turns = Position::advance(tx, run, checkpoint)?;
    let mut writer = Writer {
        tx,
        run,
        codec,
        at: date(ms)?,
        ms,
        last: None,
        receipts_verified,
    };
    if writer.run.doc["status"] == "pending" {
        ensure!(
            record.turn.jobs.is_empty() || matches!(record.turn.jobs.as_slice(), [Job::Cancel {}]),
            "unexpected first turn"
        );
        if record.turn.jobs.is_empty() {
            writer.run.doc["status"] = json!("running");
            writer.run.doc["startedAt"] = writer.at.clone();
            writer.event(json!({"eventType":"run_started"}))?;
        }
    } else {
        ensure!(!record.turn.jobs.is_empty(), "empty resume");
    }
    for job in &record.turn.jobs {
        match job {
            Job::Step { id, value } => writer.finish_step(*id, None, value)?,
            Job::AttemptSucceeded { id, attempt, value } => {
                writer.finish_step(*id, Some(*attempt), value)?
            }
            Job::Hook { id, value } => writer.consume(*id, value)?,
            Job::Timer { id } => writer.fire(*id)?,
            Job::Attributes { .. } => bail!("attribute writes require a supporting World"),
            Job::AttemptFailed {
                id,
                attempt,
                retryable,
                reason,
            } => writer.fail_step(*id, *attempt, reason, *retryable, record)?,
            Job::RetryDue { id, attempt } => ensure!(
                matches!(record.effects.as_slice(),[Effect::Attempt{id:i,attempt:a,..}] if i==id && a==attempt && *a>1),
                "missing retry dispatch"
            ),
            Job::Cancel {} => ensure!(
                record.terminal == Some(Terminal::Cancelled),
                "missing cancellation decision"
            ),
        }
    }
    for effect in &record.effects {
        match effect {
            Effect::Step { id, name, input } => writer.start_step(*id, name, input, 1, None)?,
            Effect::Attempt { id, attempt, step } => writer.start_step(
                *id,
                &step.name,
                &step.input,
                *attempt,
                Some(json!({"maxRetries":step.max_retries,"delayMs":step.delay_ms})),
            )?,
            Effect::Arm { id, deadline_ms } => writer.arm(*id, *deadline_ms)?,
            Effect::Listen { id, token } => writer.listen(*id, token)?,
            Effect::SetAttributes { .. } => bail!("attribute writes require a supporting World"),
            Effect::Resource { .. } => bail!("resource calls require production history"),
            // Recorded together with the failure as a single step_retrying.
            Effect::RetryAt { .. } => ensure!(
                matches!(record.turn.jobs.as_slice(), [Job::AttemptFailed { .. }]),
                "missing failed attempt"
            ),
        }
    }
    writer.finish_run(record)?;
    let mut last = writer.last.context("turn produced no log entry")?;
    let position = turns.map(|turns| Position::new(writer.run, turns));
    if let Some(position) = &position {
        last["coreCheckpoint"] = serde_json::to_value(position)?;
    }
    append(tx, &writer.run.id, writer.run.cursor.seq, last)?;
    writer.run.doc["updatedAt"] = writer.at;
    Ok(position)
}

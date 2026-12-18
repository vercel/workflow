//! Turn boundaries live on the first event of each decision. There is no
//! second copy of the history, including for turns with no outgoing commands.
use std::collections::BTreeMap;

use anyhow::{Context, Result, bail, ensure};
use rusqlite::{Connection, params};
use serde_json::{Value, json};
use workflow_sdk_core::{Effect, Job, Record, RetryingStep, Terminal, Turn};
use workflow_sdk_payload::{Payload, Shape, storage::Codec};

use crate::{
    Position, Run, SPEC, Snapshot,
    codec::{decode, millis, text},
    now,
};

pub fn append(db: &Connection, run: &str, seq: u64, doc: Value) -> Result<()> {
    append_versioned(db, run, seq, SPEC, doc)
}

pub(super) fn append_versioned(
    db: &Connection,
    run: &str,
    seq: u64,
    version: u32,
    mut doc: Value,
) -> Result<()> {
    doc["eventId"] = json!(format!("evnt_{seq:026}"));
    doc["runId"] = json!(run);
    doc["specVersion"] = json!(version);
    db.execute(
        "INSERT INTO events(run_id,seq,event_type,correlation_id,doc) VALUES(?,?,?,?,?)",
        params![
            run,
            seq,
            text(&doc["eventType"])?,
            doc.get("correlationId").and_then(Value::as_str),
            doc.to_string()
        ],
    )?;
    Ok(())
}

pub fn correlation(kind: &str, run: &str, id: u32) -> String {
    format!("{kind}_{run}_{id}")
}

pub(super) fn operation(event: &Value) -> Result<u32> {
    let key = text(&event["correlationId"])?;
    let (prefix, number) = key.rsplit_once('_').context("invalid correlation id")?;
    let kind = text(&event["eventType"])?
        .split_once('_')
        .context("missing event kind")?
        .0;
    ensure!(
        prefix == format!("{kind}_{}", text(&event["runId"])?),
        "wrong correlation id"
    );
    Ok(number.parse()?)
}

#[derive(Default)]
pub(super) struct Log {
    pub history: Vec<Record<Payload>>,
    pending: BTreeMap<u32, Effect<Payload>>,
    // A hook receipt can arrive from the TypeScript World between commits.
    // Preserve arrival order instead of sorting concurrent receipts by call ID.
    pub receipts: Vec<Job<Payload>>,
    pub latest: u64,
}

impl Log {
    fn read(&mut self, event: &Value, codec: &Codec, suffix: bool) -> Result<()> {
        let at = millis(&event["createdAt"])?;
        self.latest = self.latest.max(at);
        let kind = text(&event["eventType"])?;
        let data = &event["eventData"];
        if kind == "run_created" {
            return Ok(());
        }
        if kind == "hook_received" {
            let id = operation(event)?;
            ensure!(
                matches!(self.pending.get(&id), Some(Effect::Listen { .. })),
                "receipt for inactive hook"
            );
            if !self
                .receipts
                .iter()
                .any(|job| matches!(job, Job::Hook{id: other,..} if *other == id))
            {
                self.receipts.push(Job::Hook {
                    id,
                    value: decode(codec, &data["payload"], Shape::Value)?,
                });
            }
            return Ok(());
        }
        if event["coreTurn"] == true || kind == "run_cancelled" {
            self.history.push(Record {
                turn: Turn {
                    now_ms: at,
                    jobs: vec![],
                },
                effects: vec![],
                result: None,
                terminal: None,
            });
        }
        let record = self.history.last_mut().context("missing turn boundary")?;
        let jobs = &mut record.turn.jobs;
        let effects = &mut record.effects;
        match kind {
            "run_started" => {}
            "run_completed" => record.result = Some(decode(codec, &data["output"], Shape::Value)?),
            "run_cancelled" => {
                jobs.push(Job::Cancel {});
                record.terminal = Some(Terminal::Cancelled);
            }
            "run_failed" => {
                let [
                    Job::AttemptFailed {
                        id,
                        attempt,
                        reason,
                        ..
                    },
                ] = jobs.as_slice()
                else {
                    bail!("unsupported run failure")
                };
                record.terminal = Some(Terminal::Failed {
                    id: *id,
                    attempt: *attempt,
                    reason: reason.clone(),
                });
            }
            "hook_created" => {
                let id = operation(event)?;
                let effect = Effect::Listen {
                    id,
                    token: text(&data["token"])?.into(),
                };
                self.pending.insert(id, effect.clone());
                effects.push(effect);
            }
            "hook_disposed" => {
                let id = operation(event)?;
                let index = self
                    .receipts
                    .iter()
                    .position(|job| matches!(job,Job::Hook{id: other,..} if *other==id))
                    .context("disposed hook without a receipt")?;
                jobs.push(self.receipts.remove(index));
                self.pending.remove(&id);
            }
            "wait_created" => {
                let id = operation(event)?;
                let effect = Effect::Arm {
                    id,
                    deadline_ms: millis(&data["resumeAt"])?,
                };
                self.pending.insert(id, effect.clone());
                effects.push(effect);
            }
            "wait_completed" => {
                let id = operation(event)?;
                self.pending.remove(&id);
                jobs.push(Job::Timer { id });
            }
            "step_started" => {
                let id = operation(event)?;
                let name = text(&data["stepName"])?.to_owned();
                let input = decode(codec, &data["input"], Shape::StepInput)?;
                let effect = if let Some(policy) = event.get("coreRetry") {
                    let attempt = serde_json::from_value(data["attempt"].clone())?;
                    if attempt > 1 {
                        jobs.push(Job::RetryDue { id, attempt });
                    }
                    Effect::Attempt {
                        id,
                        attempt,
                        step: RetryingStep {
                            name,
                            input,
                            max_retries: serde_json::from_value(policy["maxRetries"].clone())?,
                            delay_ms: serde_json::from_value(policy["delayMs"].clone())?,
                        },
                    }
                } else {
                    Effect::Step { id, name, input }
                };
                self.pending.insert(id, effect.clone());
                effects.push(effect);
            }
            "step_completed" => {
                let id = operation(event)?;
                let value = decode(codec, &data["result"], Shape::Value)?;
                let attempt = match self.pending.remove(&id) {
                    Some(Effect::Step { .. }) => None,
                    Some(Effect::Attempt { attempt, .. }) => Some(attempt),
                    // The restored scheduler checks this against its pending
                    // call, including the attempt number. Never guess attempt 1.
                    None if suffix => serde_json::from_value(
                        event
                            .get("coreAttempt")
                            .context("missing completion kind")?
                            .clone(),
                    )?,
                    _ => bail!("completion without a running step"),
                };
                jobs.push(match attempt {
                    Some(attempt) => Job::AttemptSucceeded { id, attempt, value },
                    None => Job::Step { id, value },
                });
            }
            "step_failed" | "step_retrying" => {
                let id = operation(event)?;
                let attempt: u32 = serde_json::from_value(data["attempt"].clone())?;
                let reason =
                    text(&decode(codec, &data["error"], Shape::Failure)?.value()?)?.to_owned();
                let retryable = event["coreRetryable"]
                    .as_bool()
                    .context("missing failure classification")?;
                jobs.push(Job::AttemptFailed {
                    id,
                    attempt,
                    retryable,
                    reason,
                });
                if kind == "step_retrying" {
                    let effect = Effect::RetryAt {
                        id,
                        attempt: attempt.checked_add(1).context("attempt overflow")?,
                        deadline_ms: millis(&data["retryAfter"])?,
                    };
                    self.pending.insert(id, effect.clone());
                    effects.push(effect);
                } else {
                    self.pending.remove(&id);
                }
            }
            _ => bail!("unsupported event: {kind}"),
        }
        Ok(())
    }
}

// A hook may have been created and even received a value before the cut,
// without being selected by the guest until a later turn. Reattach just
// that correlation through events_by_correlation, never the whole prefix.
fn reattach_hook(
    db: &Connection,
    run: &Run,
    after: u64,
    log: &mut Log,
    event: &Value,
    codec: &Codec,
) -> Result<()> {
    let id = operation(event)?;
    if log.pending.contains_key(&id) {
        return Ok(());
    }
    let mut query = db.prepare_cached(
        "SELECT doc FROM events WHERE run_id=? AND correlation_id=? AND seq<=? ORDER BY seq",
    )?;
    let mut rows = query.query(params![run.id, text(&event["correlationId"])?, after])?;
    let first = rows.next()?.context("missing checkpoint hook")?;
    #[cfg(test)]
    ROWS.set(ROWS.get() + 1);
    let creation: Value = serde_json::from_str(&first.get::<_, String>(0)?)?;
    ensure!(
        creation["eventType"] == "hook_created"
            && creation["runId"] == run.id
            && operation(&creation)? == id,
        "invalid checkpoint hook"
    );
    log.pending.insert(
        id,
        Effect::Listen {
            id,
            token: text(&creation["eventData"]["token"])?.into(),
        },
    );
    if let Some(row) = rows.next()? {
        #[cfg(test)]
        ROWS.set(ROWS.get() + 1);
        let receipt: Value = serde_json::from_str(&row.get::<_, String>(0)?)?;
        ensure!(
            receipt["eventType"] == "hook_received"
                && receipt["runId"] == run.id
                && operation(&receipt)? == id,
            "invalid checkpoint receipt"
        );
        log.read(&receipt, codec, true)?;
    }
    Ok(())
}

// Start with unselected receipts that were already present at the cut.
// Drive the lookup by the current live hooks, not by all historical events.
// Hooks disposed in the suffix are reattached by correlation during replay.
fn buffered_receipts(
    db: &Connection,
    run: &Run,
    after: u64,
    codec: &Codec,
) -> Result<Vec<Job<Payload>>> {
    let mut query = db.prepare_cached(
        "SELECT e.doc FROM hooks h INDEXED BY hooks_by_run
         CROSS JOIN events e INDEXED BY events_by_correlation
         WHERE h.run_id=? AND h.tag IS NULL AND e.run_id=h.run_id
         AND e.correlation_id=h.hook_id AND e.seq<=? AND e.event_type='hook_received'
         ORDER BY e.seq",
    )?;
    let mut rows = query.query(params![run.id, after])?;
    let mut receipts = Vec::new();
    while let Some(row) = rows.next()? {
        #[cfg(test)]
        ROWS.set(ROWS.get() + 1);
        let event: Value = serde_json::from_str(&row.get::<_, String>(0)?)?;
        ensure!(
            event["runId"] == run.id && event["eventType"] == "hook_received",
            "invalid buffered receipt"
        );
        let id = operation(&event)?;
        if !receipts
            .iter()
            .any(|j| matches!(j,Job::Hook{id:other,..} if *other==id))
        {
            receipts.push(Job::Hook {
                id,
                value: decode(codec, &event["eventData"]["payload"], Shape::Value)?,
            });
        }
    }
    Ok(receipts)
}

pub(super) fn suffix(db: &Connection, run: &Run, after: &Position, codec: &Codec) -> Result<Log> {
    let mut log = Log {
        receipts: buffered_receipts(db, run, after.seq, codec)?,
        ..Log::default()
    };
    let mut in_band = after.seq_in_band;
    tail(db, run, after.seq, |event| {
        let kind = text(&event["eventType"])?;
        ensure!(
            !matches!(
                kind,
                "run_created" | "run_started" | "run_cancelled" | "run_completed" | "run_failed"
            ),
            "unexpected run event after checkpoint"
        );
        if matches!(kind, "hook_received" | "hook_disposed") {
            reattach_hook(db, run, after.seq, &mut log, event, codec)?;
        }
        if kind != "hook_received" {
            in_band += 1;
        }
        log.read(event, codec, true)
    })?;
    ensure!(
        in_band == run.cursor.seq_in_band,
        "in-band checkpoint position mismatch"
    );
    Ok(log)
}

#[cfg(test)]
thread_local! {
    pub(crate) static ROWS: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
}

/// Read the contiguous suffix from the same SQLite snapshot as the cursor.
pub(super) fn tail(
    db: &Connection,
    run: &Run,
    after: u64,
    mut visit: impl FnMut(&Value) -> Result<()>,
) -> Result<()> {
    let mut statement =
        db.prepare_cached("SELECT seq,doc FROM events WHERE run_id=? AND seq>? ORDER BY seq")?;
    let mut rows = statement.query(params![run.id, after])?;
    let mut seq = after;
    while let Some(row) = rows.next()? {
        #[cfg(test)]
        ROWS.set(ROWS.get() + 1);
        seq += 1;
        ensure!(row.get::<_, u64>(0)? == seq, "gap in event log");
        let event = serde_json::from_str::<Value>(&row.get::<_, String>(1)?)?;
        ensure!(event["runId"] == run.id, "event belongs to another run");
        visit(&event)?;
    }
    ensure!(run.cursor.seq == seq, "run and log positions disagree");
    Ok(())
}

pub fn load(db: &Connection, mut run: Run, codec: &Codec) -> Result<(Snapshot, Value)> {
    let input = run.input(codec)?;
    let mut log = Log::default();
    tail(db, &run, 0, |event| log.read(event, codec, false))?;
    if run.active().is_err() {
        log.pending.clear();
        log.receipts.clear();
    }
    Ok((
        Snapshot {
            run_id: run.id,
            workflow_name: run.name,
            input,
            status: text(&run.doc["status"])?.into(),
            now_ms: now()?.max(log.latest),
            seq: run.cursor.seq,
            seq_in_band: run.cursor.seq_in_band,
            history: log.history,
            pending: log.pending.into_values().collect(),
            receipts: log.receipts,
        },
        run.doc["input"].take(),
    ))
}

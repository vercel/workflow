//! Native, process-independent storage for the experimental turn protocol.
mod codec;
mod db;
mod delivery;
mod log;
mod recovery;
#[cfg(feature = "sdk")]
pub mod sdk;
mod snapshots;
mod write;

use std::{
    path::Path,
    sync::Arc,
    time::{SystemTime, UNIX_EPOCH},
};

use anyhow::{Context, Result, ensure};
use rusqlite::{Connection, OptionalExtension, TransactionBehavior, params};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use workflow_sdk_core::{Effect, Job, Record};
pub use workflow_sdk_payload::{
    Format, Payload,
    storage::{Codec, Compression},
};
use workflow_sdk_payload::{Node, Shape};

use codec::{date, payload, text};
pub use delivery::{Committed, Delivery, Dispatch, Fence, Prepared, Retained};
pub use recovery::{Position, Suffix};
pub use snapshots::StoredCheckpoint;

// The event envelope follows spec 9; only this adapter understands the
// experimental turn annotations. Never adopt a run just by its workflow name.
const SPEC: u32 = 9;
const DEPLOYMENT: &str = "workflow-core-local-v1";

pub struct LocalWorld {
    db: Connection,
    codec: Codec,
    // Never reuse an in-memory continuation on a different connection or
    // with different codec settings, even when the run ID happens to match.
    generation: Arc<()>,
}

#[derive(Debug, Serialize)]
pub struct Snapshot {
    pub run_id: String,
    pub workflow_name: String,
    pub input: Payload,
    pub status: String,
    pub now_ms: u64,
    pub seq: u64,
    pub seq_in_band: u64,
    pub history: Vec<Record<Payload>>,
    pub pending: Vec<Effect<Payload>>,
    pub receipts: Vec<Job<Payload>>,
}

/// What a worker needs to select its next delivery. Keep the input, replay
/// prefix and receipt payloads in Rust, even after a process restart.
#[derive(Debug, Serialize)]
pub struct Work {
    pub workflow_name: String,
    pub status: String,
    pub seq: u64,
    pub now_ms: u64,
    pub pending: Vec<Effect<Payload>>,
    pub receipts: Vec<u32>,
    pub result: Option<Payload>,
    pub terminal: Option<workflow_sdk_core::Terminal>,
}

impl Snapshot {
    pub fn into_work(mut self) -> Result<Work> {
        let last = self.history.pop();
        Ok(Work {
            workflow_name: self.workflow_name,
            status: self.status,
            seq: self.seq,
            now_ms: self.now_ms,
            pending: self.pending,
            receipts: self
                .receipts
                .into_iter()
                .map(|job| match job {
                    Job::Hook { id, .. } => Ok(id),
                    _ => anyhow::bail!("expected a durable hook receipt"),
                })
                .collect::<Result<_>>()?,
            result: last.as_ref().and_then(|record| record.result.clone()),
            terminal: last.and_then(|record| record.terminal),
        })
    }
}

#[derive(Clone, Copy, Debug, Serialize)]
pub struct Cursor {
    pub seq: u64,
    pub seq_in_band: u64,
}

struct Run {
    id: String,
    name: String,
    doc: Value,
    cursor: Cursor,
}

fn now() -> Result<u64> {
    Ok(SystemTime::now()
        .duration_since(UNIX_EPOCH)?
        .as_millis()
        .try_into()?)
}

impl Run {
    fn get(db: &Connection, id: &str, codec: &Codec) -> Result<Self> {
        let (doc, status, cursor) = db
            .query_row(
                "SELECT doc, status, seq, seq_in_band FROM runs WHERE run_id=? AND tag IS NULL",
                [id],
                |r| {
                    Ok((
                        r.get::<_, String>(0)?,
                        r.get::<_, String>(1)?,
                        Cursor {
                            seq: r.get(2)?,
                            seq_in_band: r.get(3)?,
                        },
                    ))
                },
            )
            .context("run not found")?;
        let doc: Value = serde_json::from_str(&doc)?;
        ensure!(
            doc["deploymentId"] == DEPLOYMENT
                && doc["executionContext"]["workflowCore"] == 1
                && doc["specVersion"] == SPEC
                && doc["runId"] == id
                && doc["status"] == status,
            "not a supported Workflow Core run"
        );
        ensure!(
            doc["executionContext"]["opaqueFormat"] == json!(codec.opaque_format())
                && doc["executionContext"]["payloadFormat"]
                    == match codec.payload_format() {
                        Format::Devl => Value::Null,
                        Format::Cbor => json!("cbor"),
                    },
            "payload codec mismatch"
        );
        Ok(Self {
            id: id.into(),
            name: text(&doc["workflowName"])?.into(),
            doc,
            cursor,
        })
    }

    fn input(&self, codec: &Codec) -> Result<Payload> {
        codec::decode(codec, &self.doc["input"], Shape::WorkflowInput)
    }

    fn active(&self) -> Result<()> {
        ensure!(
            self.doc["status"] == "running" || self.doc["status"] == "pending",
            "run already ended"
        );
        Ok(())
    }

    fn save(&self, db: &Connection) -> Result<()> {
        db.execute(
            "UPDATE runs SET status=?, seq=?, seq_in_band=?, doc=? WHERE run_id=?",
            params![
                text(&self.doc["status"])?,
                self.cursor.seq,
                self.cursor.seq_in_band,
                self.doc.to_string(),
                self.id
            ],
        )?;
        Ok(())
    }
}

impl LocalWorld {
    pub fn open(dir: impl AsRef<Path>) -> Result<Self> {
        Ok(Self {
            db: db::open(dir.as_ref())?,
            codec: Codec::default(),
            generation: Arc::new(()),
        })
    }

    /// Host-only settings. A keyed handle is scoped to a single run's key.
    pub fn configure(&mut self, codec: Codec) {
        self.codec = codec;
        self.generation = Arc::new(());
    }

    /// Discover interrupted runs without adopting ordinary TypeScript runs
    /// or another test's tagged data. `load` rechecks ownership and status.
    pub fn active_runs(&self) -> Result<Vec<String>> {
        let mut statement = self.db.prepare(
            "SELECT run_id FROM runs WHERE tag IS NULL AND status IN ('pending','running')
             AND json_extract(doc,'$.deploymentId')=?
             AND json_extract(doc,'$.executionContext.workflowCore')=1
             AND json_extract(doc,'$.specVersion')=?
             ORDER BY created_at,run_id",
        )?;
        let rows = statement.query_map(params![DEPLOYMENT, SPEC], |row| row.get(0))?;
        Ok(rows.collect::<rusqlite::Result<_>>()?)
    }

    pub fn start(&mut self, name: &str, input: impl Into<Payload>) -> Result<String> {
        ensure!(!name.is_empty(), "missing workflow name");
        let input = payload(&self.codec, &input.into(), Shape::WorkflowInput)?;
        let tx = self
            .db
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        let ms = now()?;
        let created = date(ms)?;
        let id = format!("wrun_{}", ulid::Ulid::new());
        let mut creation = json!({
            "workflowName": name,
            "deploymentId": DEPLOYMENT,
            "executionContext": {"workflowCore": 1, "coreTurns": 0},
            "input": input,
        });
        if let Some(format) = self.codec.opaque_format() {
            creation["executionContext"]["opaqueFormat"] = json!(format);
        }
        if self.codec.payload_format() == Format::Cbor {
            creation["executionContext"]["payloadFormat"] = json!("cbor");
        }
        let mut doc = creation.clone();
        doc["runId"] = json!(id);
        doc["status"] = json!("pending");
        doc["specVersion"] = json!(SPEC);
        doc["attributes"] = json!({});
        doc["createdAt"] = created.clone();
        doc["updatedAt"] = created.clone();
        tx.execute(
            "INSERT INTO runs(run_id,workflow_name,status,created_at,seq,seq_in_band,doc)
            VALUES (?,?,'pending',?,1,1,?)",
            params![id, name, ms, doc.to_string()],
        )?;
        log::append(
            &tx,
            &id,
            1,
            json!({"createdAt":created,"eventType":"run_created","eventData":creation}),
        )?;
        tx.commit()?;
        Ok(id)
    }

    /// Recover work from committed events, including hook writes that have not
    /// yet reached a runner. A process-local queue is never the authority.
    pub fn load(&mut self, run_id: &str) -> Result<Snapshot> {
        self.snapshot(run_id).map(|(state, _)| state)
    }

    fn snapshot(&mut self, run_id: &str) -> Result<(Snapshot, Value)> {
        let tx = self.db.transaction()?;
        let run = Run::get(&tx, run_id, &self.codec)?;
        let snapshot = log::load(&tx, run, &self.codec)?;
        tx.commit()?;
        Ok(snapshot)
    }

    /// A decision is based on the complete snapshot, so an intervening
    /// out-of-band receipt also requires the runner to reload.
    pub fn commit(
        &mut self,
        run_id: &str,
        expected_seq: u64,
        record: &Record<Payload>,
    ) -> Result<Cursor> {
        self.commit_inner(run_id, expected_seq, record, None, false)
            .map(|(cursor, _)| cursor)
    }

    fn commit_inner(
        &mut self,
        run_id: &str,
        expected_seq: u64,
        record: &Record<Payload>,
        prepared: Option<&Retained>,
        checkpoint: bool,
    ) -> Result<(Cursor, Option<Position>)> {
        let tx = self
            .db
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        let mut run = Run::get(&tx, run_id, &self.codec)?;
        run.active()?;
        ensure!(
            run.cursor.seq == expected_seq,
            "stale log position; reload the run"
        );
        if let Some(state) = prepared {
            state.check_run(&run)?;
        } else {
            // Unbound writers must authenticate before mixing envelopes.
            run.input(&self.codec)?;
        }
        let position = write::commit(
            &tx,
            &mut run,
            record,
            &self.codec,
            prepared.is_some(),
            checkpoint,
        )?;
        run.save(&tx)?;
        tx.commit()?;
        Ok((run.cursor, position))
    }

    /// Resume IDs are scoped to a run. Check the committed answer before
    /// consulting live ownership so a lost reply can be retried after disposal.
    pub fn resume(
        &mut self,
        run_id: &str,
        token: &str,
        resume_id: &str,
        value: impl Into<Payload>,
    ) -> Result<u64> {
        ensure!(!resume_id.is_empty(), "missing resume id");
        let value = value.into();
        let tx = self
            .db
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        let mut run = Run::get(&tx, run_id, &self.codec)?;
        run.input(&self.codec)?;
        let prior = tx.query_row(
            "SELECT e.seq,e.doc FROM hook_resumes h JOIN events e ON e.run_id=h.run_id AND e.seq=h.seq
             WHERE h.run_id=? AND h.resume_id=?",
            params![run_id, resume_id],
            |r| Ok((r.get::<_, u64>(0)?, r.get::<_, String>(1)?)),
        ).optional()?;
        if let Some((seq, doc)) = prior {
            let e: Value = serde_json::from_str(&doc)?;
            ensure!(
                e["eventData"]["token"] == token
                    && codec::decode(&self.codec, &e["eventData"]["payload"], Shape::Value)?
                        == value,
                "resume id reused with different hook or payload"
            );
            return Ok(seq);
        }
        run.active()?;
        let hook: String = tx
            .query_row(
                "SELECT h.hook_id FROM hooks h JOIN hook_tokens t ON h.hook_id=t.hook_id
                 WHERE t.token=? AND t.run_id=? AND h.run_id=t.run_id AND h.token=t.token AND h.tag IS NULL",
                params![token, run_id],
                |r| r.get(0),
            )
            .context("hook not found")?;
        let existing: bool = tx.query_row(
            "SELECT EXISTS(SELECT 1 FROM events WHERE run_id=? AND correlation_id=? AND event_type='hook_received')",
            params![run_id, hook],
            |r| r.get(0),
        )?;
        ensure!(!existing, "one-shot hook already received a payload");
        let frame = self.codec.encode(&value, Shape::Value)?;
        let digest = format!("{:x}", Sha256::digest(&frame));
        run.cursor.seq += 1;
        let seq = run.cursor.seq;
        log::append(
            &tx,
            run_id,
            seq,
            json!({
                "createdAt": date(now()?)?,
                "eventType": "hook_received",
                "correlationId": hook,
                "resumeId": resume_id,
                "eventData": {"token": token, "payload": codec::bytes(&frame), "workflowName": run.name}
            }),
        )?;
        tx.execute(
            "INSERT INTO hook_resumes(run_id,resume_id,hook_id,seq,payload_digest) VALUES(?,?,?,?,?)",
            params![run_id, resume_id, hook, seq, digest],
        )?;
        run.save(&tx)?;
        tx.commit()?;
        Ok(seq)
    }
}

/// Common request contract for native bindings and the single-request CLI.
#[derive(Deserialize)]
#[serde(tag = "op", rename_all = "snake_case")]
pub enum Request {
    Configure {
        #[serde(default)]
        compression: Compression,
        key: Option<[u8; 32]>,
        opaque: Option<String>,
        format: Option<Format>,
    },
    ActiveRuns,
    Start {
        workflow_name: String,
        input: Payload,
    },
    Load {
        run_id: String,
    },
    Work {
        run_id: String,
    },
    LoadAfter {
        run_id: String,
        after: Position,
    },
    CommitCheckpoint {
        run_id: String,
        expected_seq: u64,
        record: Record<Payload>,
    },
    SaveCheckpoint {
        run_id: String,
        position: Position,
        value: Payload,
    },
    LoadCheckpoint {
        run_id: String,
    },
    EvictCheckpoint {
        run_id: String,
        generation: String,
    },
    Resume {
        run_id: String,
        token: String,
        resume_id: String,
        value: Payload,
    },
    Commit {
        run_id: String,
        expected_seq: u64,
        record: Record<Payload>,
    },
}

/// Serialize typed responses directly, especially the potentially large log
/// in a snapshot. Building an intermediate JSON document would copy every turn.
#[derive(Serialize)]
#[serde(untagged)]
pub enum Response {
    Configured { encrypted: bool },
    ActiveRuns(Vec<String>),
    Started { run_id: String },
    Loaded(Snapshot),
    Work(Work),
    Suffix(Suffix),
    Checkpoint(Position),
    Stored { stored_bytes: usize },
    Restored(Option<StoredCheckpoint>),
    Evicted { evicted: bool },
    Resumed { seq: u64 },
    Committed(Cursor),
}

impl Request {
    pub fn execute(self, world: &mut LocalWorld) -> Result<Response> {
        Ok(match self {
            Self::Configure {
                compression,
                key,
                opaque,
                format,
            } => {
                ensure!(
                    opaque.is_none() || format.is_none(),
                    "choose format or opaque"
                );
                let mut codec =
                    Codec::new(compression, key.as_ref()).with_format(format.unwrap_or_default());
                if let Some(format) = opaque {
                    codec = codec.with_opaque(&format)?;
                }
                world.configure(codec);
                Response::Configured {
                    encrypted: world.codec.encrypted(),
                }
            }
            Self::ActiveRuns => Response::ActiveRuns(world.active_runs()?),
            Self::Start {
                workflow_name,
                input,
            } => Response::Started {
                run_id: world.start(&workflow_name, input)?,
            },
            Self::Load { run_id } => Response::Loaded(world.load(&run_id)?),
            Self::Work { run_id } => Response::Work(world.load(&run_id)?.into_work()?),
            Self::LoadAfter { run_id, after } => {
                Response::Suffix(world.load_after(&run_id, &after)?)
            }
            Self::CommitCheckpoint {
                run_id,
                expected_seq,
                record,
            } => Response::Checkpoint(world.commit_checkpoint(&run_id, expected_seq, &record)?),
            Self::SaveCheckpoint {
                run_id,
                position,
                value,
            } => {
                let Node::Bytes(bytes) = value.node()? else {
                    anyhow::bail!("expected checkpoint bytes")
                };
                Response::Stored {
                    stored_bytes: world.save_checkpoint(&run_id, &position, bytes)?,
                }
            }
            Self::LoadCheckpoint { run_id } => Response::Restored(world.load_checkpoint(&run_id)?),
            Self::EvictCheckpoint { run_id, generation } => Response::Evicted {
                evicted: world.evict_checkpoint(&run_id, &generation)?,
            },
            Self::Resume {
                run_id,
                token,
                resume_id,
                value,
            } => Response::Resumed {
                seq: world.resume(&run_id, &token, &resume_id, value)?,
            },
            Self::Commit {
                run_id,
                expected_seq,
                record,
            } => Response::Committed(world.commit(&run_id, expected_seq, &record)?),
        })
    }
}

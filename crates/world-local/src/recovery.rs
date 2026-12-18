//! A checkpoint is a cache of a particular immutable prefix. Two copies of
//! one database can commit different turns at identical sequence numbers.
use anyhow::{Context, Result, ensure};
use rusqlite::{Connection, params};
use serde::{Deserialize, Serialize};
use serde_json::json;
use workflow_sdk_core::{Job, Record};

use crate::{LocalWorld, Payload, Run, codec, log, now};

#[cfg(test)]
mod tests;

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct Position {
    pub seq: u64,
    pub seq_in_band: u64,
    pub turns: u64,
    token: String,
}

impl Position {
    pub(super) fn new(run: &Run, turns: u64) -> Self {
        Self {
            seq: run.cursor.seq,
            seq_in_band: run.cursor.seq_in_band,
            turns,
            token: ulid::Ulid::new().to_string(),
        }
    }

    /// All writers advance the logical count, including ordinary decisions
    /// between two captures. Only checkpoint writes mint a persistent marker.
    pub(super) fn advance(db: &Connection, run: &mut Run, checkpoint: bool) -> Result<Option<u64>> {
        let count = &mut run.doc["executionContext"]["coreTurns"];
        let previous = match count.as_u64() {
            Some(turns) => turns,
            // Older runs have no count. Bootstrap once, on the first opt-in
            // write, before appending any rows for this turn.
            None if checkpoint => db.query_row(
                "SELECT count(*) FROM events WHERE run_id=? AND json_extract(doc,'$.coreTurn')=1",
                [&run.id],
                |row| row.get(0),
            )?,
            None => return Ok(None),
        };
        let turns = previous.checked_add(1).context("turn count overflow")?;
        *count = json!(turns);
        Ok(checkpoint.then_some(turns))
    }

    pub(super) fn verify(&self, db: &Connection, run: &Run) -> Result<()> {
        ensure!(
            self.turns > 0
                && self.seq <= run.cursor.seq
                && self.seq_in_band <= run.cursor.seq_in_band,
            "checkpoint ahead of log"
        );
        // A point lookup against the (run_id,seq) primary key. The event's
        // payload never leaves SQLite, even for a large encrypted step.
        let marker: Option<String> = db
            .query_row(
                "SELECT json_extract(doc,'$.coreCheckpoint') FROM events WHERE run_id=? AND seq=?",
                params![run.id, self.seq],
                |row| row.get(0),
            )
            .context("missing checkpoint boundary")?;
        #[cfg(test)]
        log::ROWS.set(log::ROWS.get() + 1);
        ensure!(
            marker
                .as_deref()
                .map(serde_json::from_str::<Position>)
                .transpose()?
                .as_ref()
                == Some(self),
            "checkpoint prefix mismatch"
        );
        Ok(())
    }
}

/// Replay inputs only. The caller restores the pending operations from its
/// scheduler checkpoint. This is not a replacement for full work discovery.
#[derive(Debug, Serialize)]
pub struct Suffix {
    pub workflow_name: String,
    pub now_ms: u64,
    pub seq: u64,
    pub seq_in_band: u64,
    pub turns: u64,
    pub history: Vec<Record<Payload>>,
    pub receipts: Vec<Job<Payload>>,
}

impl LocalWorld {
    pub fn commit_checkpoint(
        &mut self,
        run_id: &str,
        expected_seq: u64,
        record: &Record<Payload>,
    ) -> Result<Position> {
        ensure!(
            record.result.is_none() && record.terminal.is_none(),
            "checkpoint requires a blocked decision"
        );
        let (_, position) = self.commit_inner(run_id, expected_seq, record, None, true)?;
        Ok(position.expect("checkpoint requested"))
    }

    pub fn load_after(&mut self, run_id: &str, after: &Position) -> Result<Suffix> {
        let tx = self.db.transaction()?;
        let run = Run::get(&tx, run_id, &self.codec)?;
        run.active()?;
        run.input(&self.codec)?;
        after.verify(&tx, &run)?;
        let suffix = log::suffix(&tx, &run, after, &self.codec)?;
        let turns = after
            .turns
            .checked_add(suffix.history.len() as u64)
            .context("turn count overflow")?;
        ensure!(
            run.doc["executionContext"]["coreTurns"] == turns,
            "checkpoint turn count mismatch"
        );
        let now_ms = now()?
            .max(suffix.latest)
            .max(codec::millis(&run.doc["updatedAt"])?);
        tx.commit()?;
        Ok(Suffix {
            workflow_name: run.name,
            now_ms,
            seq: run.cursor.seq,
            seq_in_band: run.cursor.seq_in_band,
            turns,
            history: suffix.history,
            receipts: suffix.receipts,
        })
    }
}

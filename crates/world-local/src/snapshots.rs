//! Optional encrypted cache. The TypeScript World can read the WSNP wrapper
//! as opaque data. Only this codec can interpret the checkpoint body.
use anyhow::{Context, Result, ensure};
use rusqlite::{Connection, OptionalExtension, TransactionBehavior, params};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use workflow_sdk_payload::{MAX_BYTES, Node, Payload};

use crate::{LocalWorld, Position, Run, codec, now};

const ENGINE: &str = "workflow-core-checkpoint-v1";
const MAGIC: &[u8] = b"WSNP\x01";
const MAX_HEADER: usize = 65536;

// Match SnapshotMetadataSchema's field order so a TypeScript read/save of
// the unmodified envelope reproduces the exact authenticated header.
#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Metadata {
    events_cursor: Option<String>,
    created_at: String,
    event_count: u64,
    engine_version: String,
    position: Position,
}

#[derive(Serialize)]
pub struct StoredCheckpoint {
    pub generation: String,
    pub position: Position,
    pub value: Payload,
}

fn header(position: &Position) -> Result<Vec<u8>> {
    let metadata = serde_json::to_vec(&Metadata {
        events_cursor: None,
        created_at: codec::text(&codec::date(now()?)?["value"])?.to_owned(),
        event_count: position.seq,
        engine_version: ENGINE.into(),
        position: position.clone(),
    })?;
    ensure!(
        metadata.len() <= MAX_HEADER - 9,
        "checkpoint metadata too large"
    );
    let mut bytes = MAGIC.to_vec();
    bytes.extend_from_slice(&(metadata.len() as u32).to_le_bytes());
    bytes.extend(metadata);
    Ok(bytes)
}

fn read(db: &Connection, run_id: &str) -> Result<Option<Vec<u8>>> {
    Ok(db
        .query_row(
            "SELECT envelope FROM snapshots WHERE run_id=? AND length(envelope)<=?",
            params![run_id, MAX_HEADER + MAX_BYTES + 32],
            |row| row.get(0),
        )
        .optional()?)
}

fn generation(bytes: &[u8]) -> String {
    format!("{:x}", Sha256::digest(bytes))
}

impl LocalWorld {
    /// Compress and seal outside the write lock. A delayed save may coexist
    /// with new receipts, but cannot overwrite a later decision or completion.
    pub fn save_checkpoint(
        &mut self,
        run_id: &str,
        position: &Position,
        data: &[u8],
    ) -> Result<usize> {
        // Reserve the root node's budget on the binary response path too.
        ensure!(data.len() <= MAX_BYTES - 32, "checkpoint too large");
        let mut envelope = header(position)?;
        let sealed = self.codec.seal_checkpoint(run_id, &envelope, data)?;
        envelope.extend(sealed);
        let tx = self
            .db
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        let run = Run::get(&tx, run_id, &self.codec)?;
        run.active()?;
        run.input(&self.codec)?;
        ensure!(
            run.cursor.seq_in_band == position.seq_in_band,
            "superseded checkpoint"
        );
        position.verify(&tx, &run)?;
        tx.execute(
            "INSERT INTO snapshots(run_id,envelope) VALUES(?,?)
             ON CONFLICT(run_id) DO UPDATE SET envelope=excluded.envelope",
            params![run_id, envelope],
        )?;
        tx.commit()?;
        Ok(envelope.len())
    }

    pub fn load_checkpoint(&self, run_id: &str) -> Result<Option<StoredCheckpoint>> {
        let Some(bytes) = read(&self.db, run_id)? else {
            return Ok(None);
        };
        ensure!(
            bytes.starts_with(MAGIC) && bytes.len() >= 9,
            "invalid snapshot envelope"
        );
        let size = u32::from_le_bytes(bytes[5..9].try_into()?) as usize;
        ensure!(
            size <= MAX_HEADER - 9 && size <= bytes.len() - 9,
            "invalid checkpoint header"
        );
        let (header, sealed) = bytes.split_at(9 + size);
        // Authenticate the exact header before interpreting its fields.
        let raw = self.codec.open_checkpoint(run_id, header, sealed)?;
        let meta: Metadata =
            serde_json::from_slice(&header[9..]).context("invalid checkpoint metadata")?;
        ensure!(
            meta.engine_version == ENGINE && meta.position.seq == meta.event_count,
            "incompatible checkpoint"
        );
        Ok(Some(StoredCheckpoint {
            generation: generation(&bytes),
            position: meta.position,
            value: Payload::from_node(Node::Bytes(raw))?,
        }))
    }

    /// A rejected restore must not evict a newer cache entry.
    pub fn evict_checkpoint(&mut self, run_id: &str, expected: &str) -> Result<bool> {
        let tx = self
            .db
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        let Some(bytes) = read(&tx, run_id)? else {
            return Ok(false);
        };
        if generation(&bytes) != expected {
            return Ok(false);
        }
        Run::get(&tx, run_id, &self.codec)?.input(&self.codec)?;
        tx.execute("DELETE FROM snapshots WHERE run_id=?", [run_id])?;
        tx.commit()?;
        Ok(true)
    }
}

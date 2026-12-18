//! Existing TypeScript Local World histories. Neither path creates a
//! database or runs migrations. Only the handoff opens a writer.
pub mod handoff;
use std::path::Path;

use anyhow::{Context, Result, ensure};
use rusqlite::{Connection, OpenFlags, params};
use serde_json::Value;
use workflow_sdk_payload::storage::SdkCodec;
pub use workflow_sdk_world::SdkReplay;
use workflow_sdk_world::{Document, Reader, Run, Snapshot, payload_field};

use crate::codec::{frame, millis};

pub(super) struct Sqlite(Connection);

pub fn open(
    directory: impl AsRef<Path>,
    run_id: &str,
    through: Option<u64>,
    key: Option<&[u8; 32]>,
) -> Result<SdkReplay> {
    let db = Connection::open_with_flags(
        directory.as_ref().join("world.db"),
        OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
    )?;
    Sqlite(db).replay(run_id, through, key)
}

fn document(raw: &str) -> Result<Document> {
    let mut doc: Value = serde_json::from_str(raw)?;
    doc["createdAt"] = millis(&doc["createdAt"])?.into();
    let mut doc: Document = serde_json::from_value(doc)?;
    let data = &mut doc.event_data;
    if let Some(value) = payload_field(&doc.event_type).and_then(|field| data.get_mut(field)) {
        doc.frame = Some(frame(&value.take())?);
    }
    for field in ["retryAfter", "resumeAt", "tokenRetentionUntil"] {
        if let Some(value) = data.get_mut(field) {
            *value = millis(value)?.into();
        }
    }
    Ok(doc)
}

impl Reader for Sqlite {
    fn snapshot(&mut self, id: &str, through: Option<u64>, codec: &SdkCodec) -> Result<Snapshot> {
        let tx = self.0.transaction()?;
        let run = tx.query_row(
            "SELECT workflow_name, json_extract(doc,'$.deploymentId'), json_extract(doc,'$.specVersion'), seq, status, seq_in_band
             FROM runs WHERE run_id=? AND tag IS NULL
             AND json_extract(doc,'$.runId')=run_id AND json_extract(doc,'$.workflowName')=workflow_name
             AND json_extract(doc,'$.executionContext.workflowCore') IS NULL",
            [id],
            |r| Ok(Run {
                run_id: id.into(), workflow_name: r.get(0)?, deployment_id: r.get(1)?,
                spec_version: r.get(2)?, seq: r.get(3)?, status: r.get(4)?, seq_in_band: r.get(5)?,
            }),
        ).context("TypeScript run not found")?;
        let snapshot = {
            let mut query = tx.prepare("SELECT seq, event_type, correlation_id, doc FROM events WHERE run_id=? AND seq<=? ORDER BY seq")?;
            let mut rows = query.query(params![id, through.unwrap_or(run.seq)])?;
            let records = std::iter::from_fn(|| {
                rows.next().transpose().map(|row| {
                    let row = row?;
                    let doc = document(&row.get::<_, String>(3)?)?;
                    ensure!(
                        doc.event_type == row.get::<_, String>(1)?
                            && doc.correlation_id == row.get::<_, Option<String>>(2)?
                            && doc.event_id == format!("evnt_{:026}", row.get::<_, u64>(0)?),
                        "inconsistent event columns"
                    );
                    Ok(doc)
                })
            });
            Snapshot::project(run, through, codec, records)?
        };
        tx.commit()?;
        Ok(snapshot)
    }
}

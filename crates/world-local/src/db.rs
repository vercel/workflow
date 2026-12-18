use std::{fs, path::Path, time::Duration};

use anyhow::{Result, ensure};
use rusqlite::{Connection, TransactionBehavior};

include!(concat!(env!("OUT_DIR"), "/migrations.rs"));

#[cfg(feature = "sdk")]
pub(crate) fn check_writer_schema(db: &Connection) -> Result<()> {
    let version: usize = db.pragma_query_value(None, "user_version", |row| row.get(0))?;
    ensure!(version == MIGRATIONS.len(), "unsupported SDK writer schema");
    Ok(())
}

pub fn open(dir: &Path) -> Result<Connection> {
    ensure!(!dir.as_os_str().is_empty(), "missing Local World directory");
    let path = dir.join("world.db");
    if !path.exists() {
        for entry in [
            "runs",
            "events",
            "hooks",
            "steps",
            "waits",
            "streams",
            "snapshots",
            ".locks",
        ] {
            ensure!(
                !dir.join(entry).is_dir(),
                "legacy workflow directory; choose a separate data directory"
            );
        }
    }
    fs::create_dir_all(dir)?;
    let mut db = Connection::open(path)?;
    db.busy_timeout(Duration::from_secs(30))?;
    let version = |db: &Connection| -> Result<usize> {
        let v: usize = db.pragma_query_value(None, "user_version", |row| row.get(0))?;
        ensure!(
            v <= MIGRATIONS.len(),
            "unsupported newer Local World schema {v}"
        );
        Ok(v)
    };
    let current = version(&db)?;
    if current > 0 {
        // user_version alone does not identify a Local World database.
        db.prepare("SELECT run_id,seq,seq_in_band,doc FROM runs LIMIT 0")?;
        db.prepare("SELECT run_id,seq,event_type,correlation_id,doc FROM events LIMIT 0")?;
    }
    if current < MIGRATIONS.len() {
        if current == 0 {
            let tables: i64 = db.query_row(
                "SELECT count(*) FROM sqlite_schema WHERE type='table'",
                [],
                |row| row.get(0),
            )?;
            if tables == 0 {
                db.pragma_update(None, "auto_vacuum", "INCREMENTAL")?;
            }
        }
        let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        // Another process can finish initialization between the two reads.
        let current = version(&tx)?;
        if current == 0 {
            let existing: bool = tx.query_row(
                "SELECT EXISTS(SELECT 1 FROM sqlite_schema WHERE type='table')",
                [],
                |row| row.get(0),
            )?;
            ensure!(!existing, "refusing to migrate an unrelated database");
        }
        for sql in &MIGRATIONS[current..] {
            tx.execute_batch(sql)?;
        }
        tx.pragma_update(None, "user_version", MIGRATIONS.len())?;
        tx.commit()?;
    }
    db.execute_batch(
        "PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL;
        PRAGMA journal_size_limit=67108864; PRAGMA secure_delete=ON; PRAGMA foreign_keys=ON;",
    )?;
    Ok(db)
}

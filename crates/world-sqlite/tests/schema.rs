//! Functional tests of the schema every World connection installs, ported
//! from the TS local World's `src/db/schema.test.ts`.

use std::{error::Error, path::Path, thread, time::Duration};

use rusqlite::Connection;
use workflow_world_sqlite::{Config, World};

type TestResult = Result<(), Box<dyn Error>>;

/// The TS local World's `SCHEMA_VERSION`: how many migrations it has.
const SCHEMA_VERSION: i32 = 2;

fn world_at(data_dir: &Path) -> workflow_world_sqlite::Result<World> {
    let mut config = Config::from_env();
    config.data_dir = data_dir.into();
    World::new(config)
}

fn inspect(data_dir: &Path) -> rusqlite::Result<Connection> {
    Connection::open(data_dir.join("world.db"))
}

fn user_version(connection: &Connection) -> rusqlite::Result<i32> {
    connection.pragma_query_value(None, "user_version", |row| row.get(0))
}

fn tables(connection: &Connection) -> rusqlite::Result<Vec<String>> {
    connection
        .prepare("SELECT name FROM sqlite_schema WHERE type = 'table' ORDER BY name")?
        .query_map([], |row| row.get(0))?
        .collect()
}

// @lat: [[world-sqlite#Rust crate#Schema]]
#[test]
fn migrates_a_new_database_to_the_current_schema() -> TestResult {
    let directory = tempfile::tempdir()?;
    world_at(directory.path())?.echo(b"")?;
    let connection = inspect(directory.path())?;
    assert_eq!(user_version(&connection)?, SCHEMA_VERSION);
    // The tables the TS local World's migrations create.
    assert_eq!(
        tables(&connection)?,
        [
            "events",
            "hook_disposals",
            "hook_resumes",
            "hook_tokens",
            "hooks",
            "rate_limits",
            "runs",
            "snapshots",
            "start_hook_rejections",
            "steps",
            "stream_chunks",
            "waits",
        ]
    );
    Ok(())
}

#[test]
fn runs_the_migrations_an_earlier_release_did_not() -> TestResult {
    let directory = tempfile::tempdir()?;
    let world = world_at(directory.path())?;
    world.echo(b"")?;
    // As a release that knew only the first migration left the file.
    inspect(directory.path())?.execute_batch("DROP TABLE rate_limits; PRAGMA user_version = 1")?;
    world.echo(b"")?;
    let connection = inspect(directory.path())?;
    assert_eq!(user_version(&connection)?, SCHEMA_VERSION);
    assert!(tables(&connection)?.contains(&"rate_limits".into()));
    Ok(())
}

// @lat: [[world-sqlite#Rust crate#Schema#Unknown schemas]]
#[test]
fn refuses_a_database_migrated_by_a_newer_release() -> TestResult {
    let directory = tempfile::tempdir()?;
    let newer = SCHEMA_VERSION + 1;
    inspect(directory.path())?.pragma_update(None, "user_version", newer)?;
    let error = world_at(directory.path())?.echo(b"").unwrap_err();
    // Names the file's version, as the TS local World's message does.
    assert!(error.to_string().contains(&format!("schema {newer}")));
    // Nothing was written.
    let connection = inspect(directory.path())?;
    assert_eq!(user_version(&connection)?, newer);
    assert!(tables(&connection)?.is_empty());
    Ok(())
}

#[test]
fn refuses_a_negative_schema_version() -> TestResult {
    let directory = tempfile::tempdir()?;
    inspect(directory.path())?.pragma_update(None, "user_version", -1)?;
    let error = world_at(directory.path())?.echo(b"").unwrap_err();
    assert!(error.to_string().contains("schema -1"));
    Ok(())
}

#[test]
fn opens_a_migrated_database_while_another_connection_writes() -> TestResult {
    let directory = tempfile::tempdir()?;
    let world = world_at(directory.path())?;
    world.echo(b"")?;
    let writer = inspect(directory.path())?;
    writer.execute_batch("BEGIN IMMEDIATE")?;
    // Needing the write lock would wait out the busy timeout and fail.
    world.echo(b"")?;
    writer.execute_batch("ROLLBACK")?;
    Ok(())
}

#[test]
fn rereads_the_schema_version_under_the_write_lock() -> TestResult {
    let directory = tempfile::tempdir()?;
    let world = world_at(directory.path())?;
    world.echo(b"")?;
    // Another process migrating: its tables exist, and it commits the version
    // only after this World has read the old one and waits for the lock.
    let other = inspect(directory.path())?;
    other.execute_batch(&format!(
        "PRAGMA user_version = 0; BEGIN IMMEDIATE; PRAGMA user_version = {SCHEMA_VERSION}"
    ))?;
    let commit = thread::spawn(move || {
        thread::sleep(Duration::from_millis(100));
        other.execute_batch("COMMIT")
    });
    // Running the first migration again would fail: its tables exist.
    world.echo(b"")?;
    commit.join().unwrap()?;
    Ok(())
}

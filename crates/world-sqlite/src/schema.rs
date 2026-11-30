//! The TS local World's schema, ported from `packages/world-local/src/db/schema.ts`.

use rusqlite::{Connection, TransactionBehavior};

use crate::{Error, Result};

/// The schema, as an ordered list of migrations copied from the TS local
/// World's `MIGRATIONS`, so both create the same tables and indexes. Migration
/// `migrations/N.sql` brings `PRAGMA user_version` to N. Append what TS
/// appends; never edit a shipped migration.
///
/// Each file keeps the TS statements and comments without the TS indentation.
/// SQLite stores every `CREATE` statement as written, so the stored text
/// differs from TS only in whitespace.
///
/// Conventions:
/// - Times are epoch milliseconds (INTEGER), except `rate_limits.tat_us`.
/// - `doc` columns hold the entity or event as written by the codec; the other
///   columns are what the rows are looked up and ordered by.
/// - `tag` is the World's `tag` option (test isolation), NULL when untagged.
///   Steps, waits and events belong to their run's tag.
// `run_usage_purged` is not here: TS creates it on first use, outside the
// migrations, so `user_version` does not change and an older TS local World
// still opens the database. A future migration must not create or drop it
// blindly.
const MIGRATIONS: &[&str] = &[
    include_str!("migrations/0001.sql"),
    include_str!("migrations/0002.sql"),
];

/// The schema version of a fully migrated database.
pub(crate) const SCHEMA_VERSION: usize = MIGRATIONS.len();

/// Brings the database to the current schema, as the TS local World does on
/// every connection it opens. A database already at the current schema needs
/// no write lock, so it opens while another process writes.
pub(crate) fn migrate(connection: &mut Connection) -> Result<()> {
    if applied(connection)? == SCHEMA_VERSION {
        return Ok(());
    }
    let transaction = connection.transaction_with_behavior(TransactionBehavior::Immediate)?;
    // Re-read under the write lock: another process may have migrated.
    for migration in &MIGRATIONS[applied(&transaction)?..] {
        transaction.execute_batch(migration)?;
    }
    transaction.pragma_update(None, "user_version", SCHEMA_VERSION as i64)?;
    Ok(transaction.commit()?)
}

/// How many migrations have run, refusing a schema this release does not know.
fn applied(connection: &Connection) -> Result<usize> {
    let version: i32 = connection.pragma_query_value(None, "user_version", |row| row.get(0))?;
    usize::try_from(version)
        .ok()
        .filter(|applied| *applied <= SCHEMA_VERSION)
        .ok_or_else(|| Error::unknown_schema(version))
}

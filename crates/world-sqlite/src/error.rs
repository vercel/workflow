use std::{error, fmt, io};

use rusqlite::ErrorCode;

use crate::schema::SCHEMA_VERSION;

pub type Result<T> = std::result::Result<T, Error>;

/// A failed World operation. It displays and chains to the underlying
/// filesystem or SQLite error, whose type remains an implementation detail, or
/// refuses a database whose schema this release does not know.
#[derive(Debug)]
pub struct Error(Kind);

#[derive(Debug)]
enum Kind {
    Io(io::Error),
    Sqlite(rusqlite::Error),
    UnknownSchema(i32),
}

impl Error {
    pub(crate) fn unknown_schema(version: i32) -> Self {
        Self(Kind::UnknownSchema(version))
    }

    /// Whether the database was busy: another connection held its lock
    /// (`SQLITE_BUSY`) or a table was locked (`SQLITE_LOCKED`), as the TS local
    /// World's `isBusyError` detects from the message.
    pub(crate) fn is_database_busy(&self) -> bool {
        match &self.0 {
            Kind::Sqlite(error) => matches!(
                error.sqlite_error_code(),
                Some(ErrorCode::DatabaseBusy | ErrorCode::DatabaseLocked)
            ),
            _ => false,
        }
    }
}

impl fmt::Display for Error {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match &self.0 {
            Kind::Io(error) => error.fmt(f),
            Kind::Sqlite(error) => error.fmt(f),
            Kind::UnknownSchema(version) => write!(
                f,
                "the workflow database has schema {version}, which this release does not know \
                 (it knows schema {SCHEMA_VERSION}); upgrade, or delete the data directory to \
                 start over"
            ),
        }
    }
}

impl error::Error for Error {
    fn source(&self) -> Option<&(dyn error::Error + 'static)> {
        match &self.0 {
            Kind::Io(error) => error.source(),
            Kind::Sqlite(error) => error.source(),
            Kind::UnknownSchema(_) => None,
        }
    }
}

impl From<io::Error> for Error {
    fn from(error: io::Error) -> Self {
        Self(Kind::Io(error))
    }
}

impl From<rusqlite::Error> for Error {
    fn from(error: rusqlite::Error) -> Self {
        Self(Kind::Sqlite(error))
    }
}

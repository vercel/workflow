//! Native Node binding for the SQLite World.
//!
//! Methods call the Rust World synchronously on the JS thread, as the TS local
//! World calls `node:sqlite`.

use napi::bindgen_prelude::{Buffer, JsError};
use napi_derive::napi;
use workflow_world_sqlite::{Config, World};

/// Lets binding functions return World failures with `?`. napi throws a
/// returned error through `JsError::from`.
type Result<T> = std::result::Result<T, WorldError>;

#[napi(object)]
pub struct WorldOptions {
    /// Defaults to `WORKFLOW_LOCAL_DATA_DIR`, then `.workflow-data`.
    pub data_dir: Option<String>,
}

#[napi(js_name = "createWorld")]
pub fn create_world(options: Option<WorldOptions>) -> Result<SqliteWorld> {
    // Read the environment even when overridden, as the TS local World merges
    // its options over its environment config.
    let mut config = Config::from_env();
    if let Some(data_dir) = options.and_then(|options| options.data_dir) {
        config.data_dir = data_dir.into();
    }
    let world = World::new(config)?;
    Ok(SqliteWorld { world })
}

#[napi]
pub struct SqliteWorld {
    world: World,
}

#[napi]
impl SqliteWorld {
    #[napi(getter)]
    pub fn spec_version(&self) -> u32 {
        self.world.spec_version()
    }

    /// Temporary host probe, not part of the World contract: returns a copy of
    /// `bytes` read back from SQLite.
    #[napi]
    pub fn echo(&self, bytes: Buffer) -> Result<Buffer> {
        Ok(self.world.echo(&bytes)?.into())
    }
}

/// A World failure, thrown as a JS error with its message. The message starts
/// with SQLite's own text, so message-based checks such as the TS local
/// World's busy detection still apply.
pub struct WorldError(workflow_world_sqlite::Error);

impl From<workflow_world_sqlite::Error> for WorldError {
    fn from(error: workflow_world_sqlite::Error) -> Self {
        Self(error)
    }
}

impl From<WorldError> for JsError {
    fn from(error: WorldError) -> Self {
        napi::Error::from_reason(error.0.to_string()).into()
    }
}

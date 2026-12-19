//! Shared production history and handoff contracts for native Worlds.
#[cfg(feature = "cbor")]
pub mod cbor;
pub mod handoff;
mod history;
mod resume;
mod timer;

pub use history::{Document, Run, SdkReplay, Snapshot, checked as portable_payload, payload_field};
pub use resume::{HookResume, HookTarget};
pub use timer::Continuation;
pub use workflow_sdk_core::spec9::dispatch::{retention_seconds, step_key, timers};

use anyhow::Result;
use workflow_sdk_payload::storage::SdkCodec;

/// A consistent physical prefix. The transaction ends before the caller
/// enters the language runtime. A reader need not implement writes.
pub trait Reader {
    fn snapshot(&mut self, id: &str, through: Option<u64>, codec: &SdkCodec) -> Result<Snapshot>;

    fn replay(
        &mut self,
        id: &str,
        through: Option<u64>,
        key: Option<&[u8; 32]>,
    ) -> Result<SdkReplay> {
        self.snapshot(id, through, &SdkCodec::new(key))?
            .into_replay()
    }
}

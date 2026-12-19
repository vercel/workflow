//! A sender needs only immutable routing metadata and the recipient's
//! public key. The exact stored bytes, not the logical value, are deduped.
use anyhow::{Context, Result, ensure};
use base64::{Engine, engine::general_purpose::STANDARD};
use serde_json::Value;
use sha2::{Digest, Sha256};
use workflow_sdk_payload::{Payload, storage::SdkCodec};

use crate::{handoff::compression, portable_payload};

pub struct HookTarget {
    pub run_id: String,
    pub hook_id: String,
    pub token: String,
    pub workflow: String,
    pub deployment: String,
    pub version: u32,
}

/// Immutable wire input to a World-specific hook submission. Deliberately
/// has no Debug or Serialize implementation: it holds the token and frame.
pub struct HookResume {
    target: HookTarget,
    frame: Vec<u8>,
    digest: String,
}

impl HookTarget {
    pub fn prepare(
        self,
        context: &Value,
        public_key: Option<&str>,
        namespace: Option<&str>,
        value: Payload,
    ) -> Result<HookResume> {
        ensure!(
            self.run_id
                .strip_prefix("wrun_")
                .is_some_and(|s| s.parse::<ulid::Ulid>().is_ok())
                && self
                    .hook_id
                    .strip_prefix("hook_")
                    .is_some_and(|s| s.parse::<ulid::Ulid>().is_ok())
                && !self.token.is_empty()
                && !self.workflow.is_empty()
                && !self.deployment.is_empty()
                && (9..=11).contains(&self.version),
            "invalid SDK hook target"
        );
        ensure!(
            context
                .get("queueNamespace")
                .map(|v| v.as_str().context("invalid queue namespace"))
                .transpose()?
                == namespace,
            "wrong hook queue namespace"
        );
        let value = portable_payload(value)?;
        let compression = compression(context);
        let frame = match (context["features"]["encryption"].as_bool(), public_key) {
            (Some(true), Some(encoded)) => {
                let key = STANDARD.decode(encoded).context("invalid hook recipient")?;
                let key = key
                    .try_into()
                    .ok()
                    .context("invalid hook recipient length")?;
                SdkCodec::seal_hook(&value, key, compression)?
            }
            (Some(false), None) => SdkCodec::new(None)
                .with_compression(compression)
                .encode(&value, false)?,
            _ => anyhow::bail!("missing or inconsistent hook encryption metadata"),
        };
        let digest = format!("{:x}", Sha256::digest(&frame));
        Ok(HookResume {
            target: self,
            frame,
            digest,
        })
    }
}

impl HookResume {
    pub fn target(&self) -> &HookTarget {
        &self.target
    }
    // A one-shot hook has one logical receipt. All native senders use the
    // same run-scoped ULID so competing submissions cannot both win.
    pub fn resume_id(&self) -> &str {
        &self.target.hook_id["hook_".len()..]
    }
    pub fn frame(&self) -> &[u8] {
        &self.frame
    }
    pub fn digest(&self) -> &str {
        &self.digest
    }
}

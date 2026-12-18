//! Host-side values for the experimental SDKs. An adapter can use the portable
//! tree codec or supply complete serialized frames that only it can interpret.
use std::sync::Arc;

use anyhow::{Result, bail, ensure};
use base64::{Engine, engine::general_purpose::STANDARD};
use chrono::{DateTime, SecondsFormat, Utc};
pub use node::{Node, Object};
use serde::{Deserialize, Deserializer, Serialize, Serializer};
use serde_json::{Value, json};

pub mod arena;
pub mod cbor;
pub mod devalue;
pub mod extension;
#[cfg(all(feature = "hybrid", not(target_arch = "wasm32")))]
pub mod hybrid;
mod node;
#[cfg(all(feature = "storage", not(target_arch = "wasm32")))]
pub mod storage;

pub const MAX_DEPTH: usize = 64;
const MAX_SAFE_INTEGER: i64 = (1 << 53) - 1;
pub const MAX_BYTES: usize = 16 * 1024 * 1024;

// Count expanded values as well as bytes. Use the same cost on wasm32 and
// native hosts, and reject oversized trees before they can become unreadable.
struct Budget(usize);

impl Budget {
    fn charge(&mut self, bytes: usize) -> Result<()> {
        self.0 = self
            .0
            .checked_sub(bytes)
            .ok_or_else(|| anyhow::anyhow!("expanded payload too large"))?;
        Ok(())
    }

    fn node(&mut self, depth: usize) -> Result<()> {
        ensure!(depth <= MAX_DEPTH, "payload is nested too deeply");
        self.charge(32)
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub enum Shape {
    Value,
    WorkflowInput,
    StepInput,
    // Control failures currently carry a string, independent of the guest codec.
    Failure,
}

/// The default is the existing TypeScript SDK wire format. The serialization
/// choice is independent of both the control protocol and the outer envelopes.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Format {
    #[default]
    Devl,
    Cbor,
}

impl Format {
    pub fn encode(self, value: &Payload, shape: Shape) -> Result<Vec<u8>> {
        match self {
            Self::Devl => devalue::encode(value, shape),
            Self::Cbor => cbor::encode(value, shape),
        }
    }

    pub fn decode(self, frame: &[u8], shape: Shape) -> Result<Payload> {
        match self {
            Self::Devl => devalue::decode(frame, shape),
            Self::Cbor => cbor::decode(frame, shape),
        }
    }
}

#[derive(Debug, PartialEq)]
enum Content {
    Portable(Node),
    Frame(Vec<u8>),
}

// All portable values are normalized before construction; NaN is rejected.
impl Eq for Content {}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Payload(Arc<Content>);

impl Default for Payload {
    fn default() -> Self {
        Self(Arc::new(Content::Portable(Node::Null)))
    }
}

impl Payload {
    pub fn new(value: Value) -> Result<Self> {
        Self::from_node(Node::deserialize(value)?)
    }

    /// Take ownership of a binding's tree, applying the same validation as
    /// deserialization. No guest references survive this call.
    pub fn from_node(mut value: Node) -> Result<Self> {
        value.normalize(0, &mut Budget(MAX_BYTES))?;
        Ok(Self(Arc::new(Content::Portable(value))))
    }

    pub fn frame(bytes: Vec<u8>) -> Result<Self> {
        ensure!(
            (4..=MAX_BYTES).contains(&bytes.len()),
            "invalid frame length"
        );
        Ok(Self(Arc::new(Content::Frame(bytes))))
    }

    /// Read-only access for native adapters. Opaque frames have no tree.
    pub fn node(&self) -> Result<&Node> {
        match self.0.as_ref() {
            Content::Portable(value) => Ok(value),
            Content::Frame(_) => bail!("opaque frame requires its owning codec"),
        }
    }

    /// Legacy JSON view, materialized only for consumers that request it.
    pub fn value(&self) -> Result<Value> {
        Ok(serde_json::to_value(self.node()?)?)
    }

    pub fn bytes(&self) -> Result<&[u8]> {
        match self.0.as_ref() {
            Content::Frame(bytes) => Ok(bytes),
            Content::Portable(_) => bail!("expected an adapter-encoded frame"),
        }
    }
}

impl From<i32> for Payload {
    fn from(value: i32) -> Self {
        Self(Arc::new(Content::Portable(Node::Int(value.into()))))
    }
}

struct FrameBytes<'a>(&'a [u8]);
impl Serialize for FrameBytes<'_> {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        if serializer.is_human_readable() {
            serializer.serialize_str(&STANDARD.encode(self.0))
        } else {
            serializer.serialize_bytes(self.0)
        }
    }
}

// `result: null` already means blocked and a timer has no resolution value.
// Escape only a top-level null payload so both remain distinguishable.
impl Serialize for Payload {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        match self.0.as_ref() {
            Content::Portable(Node::Null) => json!({"$workflow":"null"}).serialize(serializer),
            Content::Portable(value) => value.serialize(serializer),
            Content::Frame(bytes) => {
                use serde::ser::SerializeMap;
                let mut map = serializer.serialize_map(Some(2))?;
                map.serialize_entry("$workflow", "frame")?;
                map.serialize_entry("value", &FrameBytes(bytes))?;
                map.end()
            }
        }
    }
}

impl<'de> Deserialize<'de> for Payload {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        let mut value = Node::deserialize(deserializer)?;
        if let Node::Object(obj) = &mut value {
            if obj.len() == 1 && obj.get("$workflow").and_then(Node::text) == Some("null") {
                return Ok(Self::default());
            }
            if obj.len() == 2 && obj.get("$workflow").and_then(Node::text) == Some("frame") {
                let bytes = match obj.swap_remove("value") {
                    Some(Node::Bytes(bytes)) => bytes,
                    Some(Node::Text(data)) if data.len() <= MAX_BYTES.div_ceil(3) * 4 => {
                        STANDARD.decode(data).map_err(serde::de::Error::custom)?
                    }
                    _ => return Err(serde::de::Error::custom("invalid opaque frame")),
                };
                return Self::frame(bytes).map_err(serde::de::Error::custom);
            }
        }
        Self::from_node(value).map_err(serde::de::Error::custom)
    }
}

fn validate_scalar(kind: &str, data: &str) -> Result<()> {
    match kind {
        "date" => {
            let date = DateTime::parse_from_rfc3339(data)?.with_timezone(&Utc);
            ensure!(
                date.to_rfc3339_opts(SecondsFormat::Millis, true) == data,
                "expected a UTC date with millisecond precision"
            );
        }
        "bigint" => {
            let digits = data.strip_prefix('-').unwrap_or(data);
            ensure!(
                data == "0"
                    || (!digits.is_empty()
                        && !digits.starts_with('0')
                        && digits.bytes().all(|b| b.is_ascii_digit())),
                "invalid decimal bigint"
            );
        }
        _ => bail!("unknown portable payload tag"),
    }
    Ok(())
}

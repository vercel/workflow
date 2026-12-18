//! Extension identity is data, never a class to dynamically import. Hosts
//! revive only explicitly registered (type, version) pairs.
use anyhow::{Result, ensure};
use serde_json::{Value, json};

use crate::Payload;

pub(crate) fn validate(name: &str, version: Option<u32>) -> Result<()> {
    ensure!(
        (1..=255).contains(&name.len())
            && name
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'-' | b'_')),
        "invalid extension type"
    );
    ensure!(version.is_some(), "invalid extension version");
    Ok(())
}

pub(crate) fn tagged(name: &str, version: u32, data: Value) -> Value {
    let mut tag = json!({"$workflow":"extension", "type":name,"version":version});
    tag["data"] = data;
    tag
}

/// A native registration. Implementations supply only the class mapping;
/// the shared codec owns all wire tags and argument framing.
pub trait Extension: Sized {
    const TYPE: &'static str;
    const VERSION: u32;
    fn reduce(&self) -> Result<Value>;
    fn revive(data: &Value) -> Result<Self>;

    fn to_payload(&self) -> Result<Payload> {
        Payload::new(tagged(Self::TYPE, Self::VERSION, self.reduce()?))
    }

    fn from_payload(payload: &Payload) -> Result<Self> {
        let value = payload.value()?;
        ensure!(
            value["$workflow"] == "extension"
                && value["type"] == Self::TYPE
                && value["version"] == Self::VERSION,
            "unregistered extension"
        );
        Self::revive(&value["data"])
    }
}

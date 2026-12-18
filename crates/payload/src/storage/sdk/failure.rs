//! The error channel compares exception identity, message and explicit
//! cause. Host-specific stacks are diagnostic, never replay inputs.
use super::SdkCodec;
use crate::{Node, Object, Payload, devalue::descriptor};
use anyhow::{Context, Result, bail, ensure};

fn named(name: &str) -> bool {
    matches!(
        name,
        "FatalError"
            | "TypeError"
            | "RangeError"
            | "ReferenceError"
            | "SyntaxError"
            | "URIError"
            | "EvalError"
    )
}

fn fields(node: &Node) -> Result<&Object> {
    let Node::Object(map) = node else {
        bail!("expected SDK error object")
    };
    Ok(map)
}

fn text<'a>(data: &'a Object, key: &str) -> Result<&'a str> {
    data.get(key)
        .and_then(Node::text)
        .context("missing SDK error field")
}

fn to_sdk(node: &Node) -> Result<Node> {
    let map = fields(node)?;
    ensure!(
        map.keys()
            .all(|key| matches!(key.as_str(), "name" | "message" | "cause")),
        "invalid error fields"
    );
    let name = text(map, "name")?;
    ensure!(!name.is_empty(), "empty error name");
    let mut out = Object::new();
    let reducer = if named(name) {
        name
    } else {
        out.insert("name".into(), Node::Text(name.into()));
        "Error"
    };
    out.insert("message".into(), Node::Text(text(map, "message")?.into()));
    if let Some(cause) = map.get("cause") {
        out.insert("cause".into(), to_sdk(cause)?);
    }
    Ok(descriptor(reducer, Node::Object(out)))
}

fn from_sdk(node: &Node) -> Result<Node> {
    let map = fields(node)?;
    ensure!(
        text(map, "$workflow")? == "extension" && map.get("version") == Some(&Node::Int(1)),
        "expected SDK error descriptor"
    );
    let data = fields(map.get("data").context("missing SDK error data")?)?;
    let name = match text(map, "type")?.strip_prefix("js.") {
        Some("Error") => text(data, "name")?,
        Some(name) if named(name) => name,
        _ => bail!("unsupported SDK error reducer"),
    };
    ensure!(!name.is_empty(), "empty error name");
    let mut out = Object::new();
    out.insert("name".into(), Node::Text(name.into()));
    out.insert("message".into(), Node::Text(text(data, "message")?.into()));
    if let Some(cause) = data.get("cause") {
        out.insert("cause".into(), from_sdk(cause)?);
    }
    Ok(Node::Object(out))
}

impl SdkCodec {
    /// Encode `{name, message, cause?}` with the SDK's Error reducers.
    pub fn encode_failure(&self, error: &Payload) -> Result<Vec<u8>> {
        self.encode(&Payload::from_node(to_sdk(error.node()?)?)?, false)
    }

    pub fn decode_failure(&self, bytes: &[u8]) -> Result<Payload> {
        let value = self.decode(bytes, false)?;
        Payload::from_node(from_sdk(value.node()?)?)
    }
}

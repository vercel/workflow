//! Binding-neutral tree. Byte strings stay binary until a legacy JSON or
//! devalue writer explicitly requests the text representation.
use std::fmt;

use anyhow::{Context, Result, ensure};
use base64::{Engine, engine::general_purpose::STANDARD};
use indexmap::IndexMap;
use serde::{Deserialize, Deserializer, Serialize, Serializer, de, ser::SerializeMap};

use crate::{Budget, MAX_SAFE_INTEGER, extension};

/// JS enumeration and SDK output bytes observe insertion order. Preserve it
/// on binding round trips while comparing portable objects by key and value.
/// The durable CBOR codec independently sorts the keys for its wire profile.
pub type Object = IndexMap<String, Node>;

#[derive(Debug, PartialEq)]
pub enum Node {
    Null,
    Bool(bool),
    Int(i64),
    Float(f64),
    Text(String),
    Bytes(Vec<u8>),
    Array(Vec<Node>),
    Object(Object),
}

impl Node {
    pub fn text(&self) -> Option<&str> {
        match self {
            Self::Text(s) => Some(s),
            _ => None,
        }
    }

    pub fn version(&self) -> Option<u32> {
        match self {
            Self::Int(n) => u32::try_from(*n).ok().filter(|n| *n != 0),
            _ => None,
        }
    }

    pub fn tagged(kind: &str, fields: impl IntoIterator<Item = (&'static str, Self)>) -> Self {
        let mut obj = Object::from([("$workflow".into(), Self::Text(kind.into()))]);
        obj.extend(fields.into_iter().map(|(k, v)| (k.into(), v)));
        Self::Object(obj)
    }

    pub(crate) fn normalize(&mut self, depth: usize, budget: &mut Budget) -> Result<()> {
        budget.node(depth)?;
        self.normalize_contents(depth, budget)
    }

    pub(crate) fn normalize_contents(&mut self, depth: usize, budget: &mut Budget) -> Result<()> {
        match self {
            Self::Int(n) => ensure!(
                n.unsigned_abs() <= MAX_SAFE_INTEGER as u64,
                "unsafe integer; use a bigint tag"
            ),
            Self::Float(f) => {
                ensure!(f.is_finite(), "non-finite number");
                if f.fract() == 0.0 {
                    ensure!(
                        f.abs() <= MAX_SAFE_INTEGER as f64,
                        "unsafe integer; use a bigint tag"
                    );
                    *self = Self::Int(*f as i64);
                }
            }
            Self::Text(s) => budget.charge(s.len())?,
            Self::Bytes(bytes) => budget.charge(bytes.len())?,
            Self::Array(items) => {
                for v in items {
                    v.normalize(depth + 1, budget)?;
                }
            }
            Self::Object(obj) if obj.contains_key("$workflow") => {
                let kind = obj["$workflow"].text().context("invalid tagged value")?;
                if kind == "extension" {
                    let name = obj
                        .get("type")
                        .and_then(Self::text)
                        .context("missing extension type")?;
                    extension::validate(name, obj.get("version").and_then(Self::version))?;
                    ensure!(obj.len() == 4, "invalid extension fields");
                    budget.charge(name.len())?;
                    return obj
                        .get_mut("data")
                        .context("missing extension data")?
                        .normalize(depth + 1, budget);
                }
                ensure!(obj.len() == 2, "unexpected tagged value fields");
                let text = obj
                    .get("value")
                    .and_then(Self::text)
                    .context("invalid tagged value")?;
                if kind == "bytes" {
                    let bytes = STANDARD.decode(text)?;
                    budget.charge(bytes.len())?;
                    *self = Self::Bytes(bytes);
                } else {
                    budget.node(depth + 1)?;
                    budget.charge(text.len())?;
                    crate::validate_scalar(kind, text)?;
                }
            }
            Self::Object(obj) => {
                ensure!(!obj.contains_key("__proto__"), "unsupported object key");
                for (key, child) in obj {
                    budget.charge(key.len())?;
                    child.normalize(depth + 1, budget)?;
                }
            }
            Self::Bool(_) | Self::Null => {}
        }
        Ok(())
    }
}

impl Serialize for Node {
    fn serialize<S: Serializer>(&self, s: S) -> Result<S::Ok, S::Error> {
        match self {
            Self::Null => s.serialize_none(),
            Self::Bool(b) => s.serialize_bool(*b),
            Self::Int(n) => s.serialize_i64(*n),
            Self::Float(f) => s.serialize_f64(*f),
            Self::Text(text) => s.serialize_str(text),
            Self::Bytes(bytes) if s.is_human_readable() => {
                let mut tag = s.serialize_map(Some(2))?;
                tag.serialize_entry("$workflow", "bytes")?;
                tag.serialize_entry("value", &STANDARD.encode(bytes))?;
                tag.end()
            }
            Self::Bytes(bytes) => s.serialize_bytes(bytes),
            Self::Array(values) => values.serialize(s),
            Self::Object(entries) => entries.serialize(s),
        }
    }
}

struct Reader;

impl<'de> de::Visitor<'de> for Reader {
    type Value = Node;
    fn expecting(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("a workflow value")
    }
    fn visit_unit<E>(self) -> Result<Node, E> {
        Ok(Node::Null)
    }
    fn visit_none<E>(self) -> Result<Node, E> {
        Ok(Node::Null)
    }
    fn visit_bool<E>(self, v: bool) -> Result<Node, E> {
        Ok(Node::Bool(v))
    }
    fn visit_i64<E>(self, v: i64) -> Result<Node, E> {
        Ok(Node::Int(v))
    }
    fn visit_u64<E: de::Error>(self, v: u64) -> Result<Node, E> {
        Ok(Node::Int(v.try_into().map_err(E::custom)?))
    }
    fn visit_f64<E>(self, v: f64) -> Result<Node, E> {
        Ok(Node::Float(v))
    }
    fn visit_str<E>(self, v: &str) -> Result<Node, E> {
        Ok(Node::Text(v.into()))
    }
    fn visit_string<E>(self, v: String) -> Result<Node, E> {
        Ok(Node::Text(v))
    }
    fn visit_bytes<E>(self, v: &[u8]) -> Result<Node, E> {
        Ok(Node::Bytes(v.to_vec()))
    }
    fn visit_byte_buf<E>(self, v: Vec<u8>) -> Result<Node, E> {
        Ok(Node::Bytes(v))
    }
    fn visit_seq<A: de::SeqAccess<'de>>(self, mut seq: A) -> Result<Node, A::Error> {
        let mut values = Vec::with_capacity(seq.size_hint().unwrap_or(0).min(1024));
        while let Some(value) = seq.next_element()? {
            values.push(value);
        }
        Ok(Node::Array(values))
    }
    fn visit_map<A: de::MapAccess<'de>>(self, mut map: A) -> Result<Node, A::Error> {
        let mut entries = Object::new();
        while let Some((k, v)) = map.next_entry()? {
            if entries.insert(k, v).is_some() {
                return Err(de::Error::custom("duplicate payload key"));
            }
        }
        Ok(Node::Object(entries))
    }
}

impl<'de> Deserialize<'de> for Node {
    fn deserialize<D: Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
        d.deserialize_any(Reader)
    }
}

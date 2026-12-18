//! The SDK assigns indexes in preorder. Containers are distinct in a
//! portable tree, but each scalar (including reducer strings) is interned.
use std::{borrow::Cow, collections::HashMap, fmt::Write};

use anyhow::{Result, bail, ensure};
use base64::{Engine, engine::general_purpose::STANDARD};

use super::CLASS_PREFIX;
use crate::{MAX_BYTES, Node, Payload, Shape};

#[derive(PartialEq, Eq, Hash)]
enum Scalar<'a> {
    Null,
    Bool(bool),
    Int(i64),
    Float(u64),
    Text(Cow<'a, str>),
}

fn quote(text: &str) -> String {
    let json = serde_json::to_string(text).expect("string");
    if !text.contains(['<', '\u{2028}', '\u{2029}']) {
        return json;
    }
    json.replace('<', "\\u003C")
        .replace('\u{2028}', "\\u2028")
        .replace('\u{2029}', "\\u2029")
}

#[derive(Default)]
struct Flat<'a> {
    entries: Vec<String>,
    scalars: HashMap<Scalar<'a>, usize>,
    live: bool,
}

impl<'a> Flat<'a> {
    fn binary(&mut self, bytes: &[u8]) -> usize {
        // A reducer must return a truthy string, even for zero bytes.
        let text = if bytes.is_empty() {
            ".".into()
        } else {
            STANDARD.encode(bytes)
        };
        self.scalar(Scalar::Text(Cow::Owned(text)))
    }

    fn scalar(&mut self, key: Scalar<'a>) -> usize {
        let index = self.entries.len();
        *self.scalars.entry(key).or_insert_with_key(|key| {
            self.entries.push(match key {
                Scalar::Null => "null".into(),
                Scalar::Bool(b) => b.to_string(),
                Scalar::Int(n) => n.to_string(),
                Scalar::Float(bits) => ryu_js::Buffer::new()
                    .format_finite(f64::from_bits(*bits))
                    .to_owned(),
                Scalar::Text(s) => quote(s),
            });
            index
        })
    }

    fn reserve(&mut self) -> usize {
        let index = self.entries.len();
        self.entries.push(String::new());
        index
    }

    fn edge(&mut self, node: &'a Node) -> Result<i64> {
        if self.live && live_data(node, "js.Undefined") == Some(&Node::Null) {
            return Ok(-1);
        }
        Ok(self.visit(node)? as i64)
    }

    fn visit(&mut self, node: &'a Node) -> Result<usize> {
        let index = match node {
            Node::Null => self.scalar(Scalar::Null),
            Node::Bool(v) => self.scalar(Scalar::Bool(*v)),
            Node::Int(v) => self.scalar(Scalar::Int(*v)),
            Node::Float(v) => self.scalar(Scalar::Float(v.to_bits())),
            Node::Text(v) => self.scalar(Scalar::Text(Cow::Borrowed(v))),
            Node::Bytes(bytes) => {
                let index = self.reserve();
                let data = self.binary(bytes);
                self.entries[index] = format!(r#"["Uint8Array",{data}]"#);
                index
            }
            Node::Array(items) => {
                let index = self.reserve();
                let mut row = String::from("[");
                for (i, item) in items.iter().enumerate() {
                    if i != 0 {
                        row.push(',');
                    }
                    write!(row, "{}", self.edge(item)?)?;
                }
                row.push(']');
                self.entries[index] = row;
                index
            }
            Node::Object(obj) => {
                let index = self.reserve();
                let row = match obj.get("$workflow").and_then(Node::text) {
                    Some("extension") if self.live => {
                        let name = obj["type"].text().unwrap();
                        let ty = name
                            .strip_prefix("js.")
                            .filter(|ty| super::live_reducer(ty));
                        ensure!(
                            obj["version"] == Node::Int(1) && ty.is_some(),
                            "unsupported live descriptor"
                        );
                        let ty = ty.unwrap();
                        super::validate_reducer(ty, &obj["data"])?;
                        let data = match (ty, &obj["data"]) {
                            ("ArrayBuffer", Node::Bytes(bytes)) => self.binary(bytes),
                            (_, data) => self.visit(data)?,
                        };
                        format!(r#"["{ty}",{data}]"#)
                    }
                    Some("extension") => {
                        let entry = self.reserve();
                        let name = obj["type"].text().unwrap();
                        let version = obj["version"].version().unwrap();
                        let id = format!("{CLASS_PREFIX}{version}/{name}");
                        let class = self.scalar(Scalar::Text(Cow::Owned(id)));
                        let data = self.visit(&obj["data"])?;
                        self.entries[entry] = format!(r#"{{"classId":{class},"data":{data}}}"#);
                        format!(r#"["Instance",{entry}]"#)
                    }
                    Some(tag @ ("date" | "bigint")) => {
                        let ty = if tag == "date" { "Date" } else { "BigInt" };
                        format!(r#"["{ty}",{}]"#, self.visit(&obj["value"])?)
                    }
                    Some(_) => bail!("unsupported portable tag"),
                    None => {
                        let mut row = String::from("{");
                        for (i, (key, item)) in obj.iter().enumerate() {
                            if i != 0 {
                                row.push(',');
                            }
                            write!(row, "{}:{}", quote(key), self.edge(item)?)?;
                        }
                        row.push('}');
                        row
                    }
                };
                self.entries[index] = row;
                index
            }
        };
        Ok(index)
    }

    fn finish(self) -> Result<Vec<u8>> {
        let size = 5 + self.entries.iter().map(|s| s.len() + 1).sum::<usize>();
        ensure!(size <= MAX_BYTES, "payload too large");
        let mut out = Vec::with_capacity(size);
        out.extend(b"devl[");
        for (i, entry) in self.entries.into_iter().enumerate() {
            if i != 0 {
                out.push(b',');
            }
            out.extend(entry.as_bytes());
        }
        out.push(b']');
        Ok(out)
    }
}

fn live_data<'a>(node: &'a Node, name: &str) -> Option<&'a Node> {
    let Node::Object(fields) = node else {
        return None;
    };
    (fields.get("$workflow").and_then(Node::text) == Some("extension")
        && fields.get("type").and_then(Node::text) == Some(name)
        && fields.get("version") == Some(&Node::Int(1)))
    .then(|| &fields["data"])
}

pub fn encode_live(payload: &Payload) -> Result<Vec<u8>> {
    let node = payload.node()?;
    if let Node::Bytes(bytes) = node {
        return encode_bytes(bytes, false);
    }
    if live_data(node, "js.Undefined") == Some(&Node::Null) {
        return Ok(b"devl-1".to_vec());
    }
    let mut flat = Flat {
        live: true,
        ..Default::default()
    };
    flat.visit(node)?;
    flat.finish()
}

/// The portable SDK shapes wrap a single argument.
pub fn encode(payload: &Payload, shape: Shape) -> Result<Vec<u8>> {
    if let (Shape::Value, Node::Bytes(bytes)) = (shape, payload.node()?) {
        return encode_bytes(bytes, false);
    }
    let mut flat = Flat::default();
    match shape {
        Shape::Value | Shape::Failure => {}
        Shape::WorkflowInput => flat.entries.push("[1]".into()),
        Shape::StepInput => flat.entries.extend([r#"{"args":1}"#.into(), "[2]".into()]),
    }
    flat.visit(payload.node()?)?;
    flat.finish()
}

/// Unlike `Shape::StepInput`, this receives the whole argument vector of a
/// state-aware SDK invocation. The marker can reuse an earlier scalar 1.
pub fn encode_invocation(args: &Payload) -> Result<Vec<u8>> {
    if let Node::Array(items) = args.node()? {
        if let [Node::Bytes(bytes)] = items.as_slice() {
            return encode_bytes(bytes, true);
        }
    }
    let mut flat = Flat {
        live: true,
        ..Default::default()
    };
    flat.reserve();
    let (args, closure, receiver) = match live_data(args.node()?, "js.Method") {
        Some(Node::Object(fields)) => {
            let closure = fields.get("closureVars");
            let receiver = fields.get("thisVal");
            ensure!(
                fields.contains_key("args")
                    && (receiver.is_some() || closure.is_some())
                    && fields.len()
                        == 1 + usize::from(closure.is_some()) + usize::from(receiver.is_some())
                    && closure.is_none_or(super::is_environment),
                "invalid invocation environment"
            );
            (&fields["args"], closure, receiver)
        }
        _ => (args.node()?, None, None),
    };
    ensure!(matches!(args, Node::Array(_)), "expected step arguments");
    flat.visit(args)?;
    let closure_vars = closure.map(|v| flat.edge(v)).transpose()?.unwrap_or(-1);
    let this_val = receiver.map(|v| flat.edge(v)).transpose()?.unwrap_or(-1);
    let marker = flat.scalar(Scalar::Int(1));
    flat.entries[0] = format!(
        r#"{{"args":1,"closureVars":{closure_vars},"thisVal":{this_val},"stateRefs":{marker}}}"#
    );
    flat.finish()
}

/// A standalone byte string or the only argument of a marked invocation.
/// There is no other string to intern. Write base64 directly into the
/// frame, without allocating a temporary string or quoting it again.
pub fn encode_bytes(bytes: &[u8], invocation: bool) -> Result<Vec<u8>> {
    let (prefix, suffix): (&[u8], &[u8]) = if invocation {
        (br#"devl[{"args":1,"closureVars":-1,"thisVal":-1,"stateRefs":4},[2],["Uint8Array",3],""#, br#"",1]"#)
    } else {
        (br#"devl[["Uint8Array",1],""#, br#""]"#)
    };
    ensure!(bytes.len() <= MAX_BYTES, "payload too large");
    let length = (bytes.len().div_ceil(3) * 4).max(1);
    let size = prefix.len() + length + suffix.len();
    ensure!(size <= MAX_BYTES, "payload too large");
    let mut out = Vec::with_capacity(size);
    out.extend(prefix);
    if bytes.is_empty() {
        out.push(b'.');
    } else {
        out.resize(prefix.len() + length, 0);
        STANDARD.encode_slice(bytes, &mut out[prefix.len()..])?;
    }
    out.extend(suffix);
    Ok(out)
}

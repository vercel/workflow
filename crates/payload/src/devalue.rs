//! SDK `devl` frames: an ordered flat array of values with numeric edges.
//! References to application objects are only expanded by value for the
//! portable SDK. Live JS hydration must defer identity-bearing graphs.
use anyhow::{Context, Result, bail, ensure};
use base64::{Engine, engine::general_purpose::STANDARD};

use crate::{Budget, MAX_BYTES, Node, Object, Payload};

mod write;
pub use crate::Shape;
pub use write::{encode, encode_bytes, encode_invocation};

const CLASS_PREFIX: &str = "workflow/extension/v1/";

fn reference(value: &Node) -> Result<usize> {
    let Node::Int(index) = value else {
        bail!("expected a devalue reference")
    };
    Ok((*index).try_into()?)
}

fn parse(frame: &[u8]) -> Result<Vec<Node>> {
    ensure!(frame.len() <= MAX_BYTES, "payload too large");
    let raw = frame.strip_prefix(b"devl").context("expected devl frame")?;
    let flat: Vec<Node> = serde_json::from_slice(raw)?;
    ensure!(!flat.is_empty(), "empty devalue frame");
    Ok(flat)
}

pub fn decode(frame: &[u8], shape: Shape) -> Result<Payload> {
    let flat = parse(frame)?;
    let root = match shape {
        Shape::Value | Shape::Failure => 0,
        Shape::WorkflowInput | Shape::StepInput => {
            // The single-argument SDK does not interpret the other fields.
            let args = if shape == Shape::StepInput {
                let Node::Object(obj) = &flat[0] else {
                    bail!("expected step input")
                };
                let index = reference(obj.get("args").context("missing args")?)?;
                flat.get(index).context("missing step arguments")?
            } else {
                &flat[0]
            };
            let Node::Array(items) = args else {
                bail!("expected argument array")
            };
            ensure!(items.len() == 1, "expected exactly one argument");
            reference(&items[0])?
        }
    };
    expand(&flat, root, false)
}

/// Read a JS value, leaving class revival, state records, shared objects and
/// captured step environments to their owning runtime. A step invocation
/// must have the full marked envelope written by `encode_invocation`.
pub fn decode_live(frame: &[u8], invocation: bool) -> Result<Payload> {
    let flat = parse(frame)?;
    if !invocation {
        return expand(&flat, 0, true);
    }
    let Node::Object(fields) = &flat[0] else {
        bail!("expected step envelope")
    };
    ensure!(
        fields.len() == 4
            && fields.get("closureVars") == Some(&Node::Int(-1))
            && fields.get("thisVal") == Some(&Node::Int(-1)),
        "unsupported step environment"
    );
    let marker = reference(fields.get("stateRefs").context("missing state marker")?)?;
    ensure!(
        flat.get(marker) == Some(&Node::Int(1)),
        "invalid state marker"
    );
    let args = reference(fields.get("args").context("missing step args")?)?;
    let payload = expand(&flat, args, true)?;
    ensure!(
        matches!(payload.node()?, Node::Array(_)),
        "expected step arguments"
    );
    Ok(payload)
}

fn expand(flat: &[Node], index: usize, live: bool) -> Result<Payload> {
    let mut reader = Reader {
        flat,
        seen: vec![false; flat.len()],
        budget: Budget(MAX_BYTES),
        live,
    };
    Payload::from_node(reader.expand(index, 0)?)
}

struct Reader<'a> {
    flat: &'a [Node],
    seen: Vec<bool>,
    budget: Budget,
    live: bool,
}

impl Reader<'_> {
    fn expand(&mut self, index: usize, depth: usize) -> Result<Node> {
        self.budget.node(depth)?;
        let item = self.flat.get(index).context("invalid devalue reference")?;
        ensure!(!self.seen[index], "cyclic or shared payload");
        self.seen[index] = matches!(item, Node::Array(_) | Node::Object(_));
        // A tiny graph with repeated edges can expand to a huge tree.
        let value = match item {
            Node::Object(obj) => {
                ensure!(
                    !obj.contains_key("$workflow"),
                    "reserved portable payload key"
                );
                let mut out = Object::new();
                for (key, value) in obj {
                    self.budget.charge(key.len())?;
                    out.insert(key.clone(), self.expand(reference(value)?, depth + 1)?);
                }
                Node::Object(out)
            }
            Node::Array(items) => match items.as_slice() {
                [Node::Text(ty), value] if ty == "Instance" && !self.live => {
                    let Some(Node::Object(entry)) = self.flat.get(reference(value)?) else {
                        bail!("invalid instance")
                    };
                    ensure!(entry.len() == 2, "invalid instance fields");
                    let class = self
                        .flat
                        .get(reference(
                            entry.get("classId").context("missing class id")?,
                        )?)
                        .and_then(Node::text)
                        .and_then(|name| name.strip_prefix(CLASS_PREFIX))
                        .context("instance requires its owning codec")?;
                    let (version, name) = class.split_once('/').context("invalid class id")?;
                    ensure!(
                        !version.starts_with('0') && version.bytes().all(|b| b.is_ascii_digit()),
                        "invalid class version"
                    );
                    self.budget.charge(name.len())?;
                    let data = self.expand(
                        reference(entry.get("data").context("missing data")?)?,
                        depth + 1,
                    )?;
                    Node::tagged(
                        "extension",
                        [
                            ("type", Node::Text(name.to_owned())),
                            ("version", Node::Int(version.parse::<u32>()?.into())),
                            ("data", data),
                        ],
                    )
                }
                [Node::Text(ty), value] => {
                    let data = self
                        .flat
                        .get(reference(value)?)
                        .and_then(Node::text)
                        .context("expected reducer string")?;
                    self.budget.charge(data.len())?;
                    match ty.as_str() {
                        "Uint8Array" if data == "." => Node::Bytes(Vec::new()),
                        "Uint8Array" => Node::Bytes(STANDARD.decode(data)?),
                        "Date" if !self.live => {
                            Node::tagged("date", [("value", Node::Text(data.into()))])
                        }
                        "BigInt" if !self.live => {
                            Node::tagged("bigint", [("value", Node::Text(data.into()))])
                        }
                        _ => bail!("unsupported devalue type: {ty}"),
                    }
                }
                _ => {
                    let mut out = Vec::new();
                    for child in items {
                        out.push(self.expand(reference(child)?, depth + 1)?);
                    }
                    Node::Array(out)
                }
            },
            Node::Text(s) => {
                self.budget.charge(s.len())?;
                Node::Text(s.clone())
            }
            Node::Int(n) => Node::Int(*n),
            Node::Float(n) => Node::Float(*n),
            Node::Bool(b) => Node::Bool(*b),
            Node::Null => Node::Null,
            Node::Bytes(_) => bail!("unexpected JSON byte string"),
        };
        if !self.live {
            self.seen[index] = false;
        }
        Ok(value)
    }
}

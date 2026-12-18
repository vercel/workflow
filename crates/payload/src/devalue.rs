//! SDK `devl` frames: an ordered flat array of values with numeric edges.
//! References to application objects are only expanded by value for the
//! portable SDK. Live JS hydration must defer identity-bearing graphs.
use anyhow::{Context, Result, bail, ensure};
use base64::{Engine, engine::general_purpose::STANDARD};

use crate::{Budget, MAX_BYTES, Node, Object, Payload};

mod write;
pub use crate::Shape;
pub use write::{encode, encode_bytes, encode_invocation, encode_live};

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

// Live JS descriptors have a separate codec profile. Ordinary portable
// extension names, even identical ones, still use CLASS_PREFIX.
fn descriptor(name: &str, data: Node) -> Node {
    Node::tagged(
        "extension",
        [
            ("type", Node::Text(format!("js.{name}"))),
            ("version", Node::Int(1)),
            ("data", data),
        ],
    )
}

fn live_error(ty: &str) -> bool {
    matches!(
        ty,
        "Error"
            | "TypeError"
            | "EvalError"
            | "RangeError"
            | "ReferenceError"
            | "SyntaxError"
            | "URIError"
            | "AggregateError"
            | "FatalError"
            | "RetryableError"
    )
}

fn live_reducer(ty: &str) -> bool {
    live_error(ty)
        || matches!(
            ty,
            "Instance"
                | "Class"
                | "StepFunction"
                | "WorkflowFunction"
                | "AbortSignal"
                | "AbortController"
                | "DOMException"
        )
}

fn validate_reducer(ty: &str, data: &Node) -> Result<()> {
    let Node::Object(fields) = data else {
        bail!("invalid reducer fields")
    };
    let text = |key: &str| fields.get(key).and_then(Node::text);
    match ty {
        name if live_error(name) => ensure!(
            text("message").is_some()
                && (name != "Error" || text("name").is_some())
                && (name != "RetryableError"
                    || matches!(fields.get("retryAfter"), Some(Node::Int(_))))
                && (name != "AggregateError"
                    || matches!(fields.get("errors"), Some(Node::Array(_)))),
            "invalid error descriptor"
        ),
        "StepFunction" => {
            ensure!(
                text("stepId").is_some_and(|id| !id.is_empty())
                    && fields.keys().all(|field| matches!(
                        field.as_str(),
                        "stepId" | "closureVars" | "boundThis" | "boundArgs"
                    ))
                    && fields.get("closureVars").is_none_or(is_environment)
                    && fields
                        .get("boundArgs")
                        .is_none_or(|args| fields.contains_key("boundThis")
                            && matches!(args, Node::Array(_))),
                "invalid step function"
            );
        }
        "WorkflowFunction" => ensure!(
            fields.len() == 1 && text("workflowId").is_some(),
            "invalid workflow function"
        ),
        "AbortSignal" | "AbortController" => ensure!(
            text("streamName").is_some()
                && text("hookToken").is_some()
                && matches!(fields.get("aborted"), Some(Node::Bool(_))),
            "invalid abort descriptor"
        ),
        "DOMException" => ensure!(
            text("message").is_some() && text("name").is_some(),
            "invalid DOMException"
        ),
        _ => {
            let id = text("classId").context("missing class id")?;
            // Class identity is opaque here. The receiving runtime checks
            // its own registry; no storage operation invokes user code.
            ensure!(
                id.strip_prefix("class//")
                    .and_then(|s| s.rsplit_once("//"))
                    .is_some_and(|(module, name)| !module.is_empty() && !name.is_empty())
                    && fields.len() == if ty == "Class" { 1 } else { 2 }
                    && (ty == "Class" || fields.contains_key("data")),
                "unsupported live class"
            );
        }
    }
    Ok(())
}

fn is_environment(node: &Node) -> bool {
    matches!(node, Node::Object(fields) if !fields.contains_key("$workflow"))
}

/// Preserve SDK function and class descriptors for their owning runtime.
/// A step invocation must have the full marked envelope; its receiver is
/// part of replay equality, just like its arguments.
pub fn decode_live(frame: &[u8], invocation: bool) -> Result<Payload> {
    if !invocation && frame == b"devl-1" {
        return Payload::from_node(descriptor("Undefined", Node::Null));
    }
    let flat = parse(frame)?;
    if !invocation {
        return expand(&flat, 0, true);
    }
    let Node::Object(fields) = &flat[0] else {
        bail!("expected step envelope")
    };
    if fields.contains_key("__workflowUnserializableStepInput") {
        let placeholder = expand(&flat, 0, true)?;
        let Node::Object(input) = placeholder.node()? else {
            unreachable!()
        };
        ensure!(
            input.get("__workflowUnserializableStepInput") == Some(&Node::Bool(true))
                && matches!(input.get("args"), Some(Node::Array(args)) if matches!(args.as_slice(), [Node::Text(s)] if s == "[input unavailable: step argument serialization failed]"))
                && matches!(input.get("closureVars"), Some(Node::Array(c)) if c.is_empty())
                && input.get("thisVal") == Some(&descriptor("Undefined", Node::Null))
                && (input.len() == 4
                    || (input.len() == 5 && input.get("stateRefs") == Some(&Node::Int(1)))),
            "invalid step input placeholder"
        );
        return Payload::from_node(descriptor("UnserializableStepInput", Node::Null));
    }
    ensure!(fields.len() == 4, "unsupported step environment");
    let marker = reference(fields.get("stateRefs").context("missing state marker")?)?;
    ensure!(
        flat.get(marker) == Some(&Node::Int(1)),
        "invalid state marker"
    );
    let args = reference(fields.get("args").context("missing step args")?)?;
    let mut reader = Reader::new(&flat, true);
    let args = reader.expand(args, 0)?;
    ensure!(matches!(args, Node::Array(_)), "expected step arguments");
    let closure = fields.get("closureVars").context("missing closure")?;
    let receiver = fields.get("thisVal").context("missing receiver")?;
    if *receiver == Node::Int(-1) && *closure == Node::Int(-1) {
        return Payload::from_node(args);
    }
    // Use one reader across all three roots: sharing an object between
    // captures and arguments also requires the SDK's graph codec.
    let mut input = Object::from([("args".into(), args)]);
    if *closure != Node::Int(-1) {
        let captures = reader.expand(reference(closure)?, 0)?;
        ensure!(is_environment(&captures), "invalid step closure");
        input.insert("closureVars".into(), captures);
    }
    if *receiver != Node::Int(-1) {
        input.insert("thisVal".into(), reader.expand(reference(receiver)?, 0)?);
    }
    Payload::from_node(descriptor("Method", Node::Object(input)))
}

fn expand(flat: &[Node], index: usize, live: bool) -> Result<Payload> {
    Payload::from_node(Reader::new(flat, live).expand(index, 0)?)
}

struct Reader<'a> {
    flat: &'a [Node],
    seen: Vec<bool>,
    budget: Budget,
    live: bool,
}

impl<'a> Reader<'a> {
    fn new(flat: &'a [Node], live: bool) -> Self {
        Self {
            flat,
            seen: vec![false; flat.len()],
            budget: Budget(MAX_BYTES),
            live,
        }
    }

    fn edge(&mut self, node: &Node, depth: usize) -> Result<Node> {
        if self.live && *node == Node::Int(-1) {
            self.budget.node(depth)?;
            return Ok(descriptor("Undefined", Node::Null));
        }
        self.expand(reference(node)?, depth)
    }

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
                    out.insert(key.clone(), self.edge(value, depth + 1)?);
                }
                Node::Object(out)
            }
            Node::Array(items) => match items.as_slice() {
                [Node::Text(ty), value] if self.live && live_reducer(ty) => {
                    let data = self.expand(reference(value)?, depth + 1)?;
                    validate_reducer(ty, &data)?;
                    descriptor(ty, data)
                }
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
                        out.push(self.edge(child, depth + 1)?);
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

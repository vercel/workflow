//! Workflow CBOR v1: `cbor` followed by [version, shape, value]. This is
//! independent of the bridge's control messages. Definite lengths only.
use anyhow::{Context, Result, bail, ensure};
use minicbor::{
    Decoder, Encoder,
    data::{Tag, Type},
};
use num_bigint::{BigInt, Sign};

use crate::{Budget, MAX_BYTES, Node, Payload, Shape, extension};

// Private to this experimental profile, not an IANA allocation. One semantic
// tag for all applications, with the name and schema version inside it.
pub const EXTENSION_TAG: u64 = 60_000;
const VERSION: u8 = 1;
const MAX_MAGNITUDE: usize = 4096;

fn shape_id(shape: Shape) -> u8 {
    match shape {
        Shape::Value => 0,
        Shape::WorkflowInput => 1,
        Shape::StepInput => 2,
        Shape::Failure => 3,
    }
}

fn header(shape: Shape) -> Result<Encoder<Vec<u8>>> {
    let mut out = Encoder::new(b"cbor".to_vec());
    out.array(3)?.u8(VERSION)?.u8(shape_id(shape))?;
    Ok(out)
}

fn body(bytes: &[u8], shape: Shape) -> Result<Decoder<'_>> {
    ensure!(bytes.len() <= MAX_BYTES, "payload too large");
    let mut input = Decoder::new(bytes.strip_prefix(b"cbor").context("expected cbor frame")?);
    ensure!(
        input.array()? == Some(3) && input.u8()? == VERSION,
        "unsupported CBOR profile"
    );
    ensure!(input.u8()? == shape_id(shape), "wrong payload shape");
    Ok(input)
}

fn finish(out: Encoder<Vec<u8>>) -> Result<Vec<u8>> {
    let bytes = out.into_writer();
    ensure!(bytes.len() <= MAX_BYTES, "payload too large");
    Ok(bytes)
}

/// Direct binary path for bindings that already have a contiguous byte slice.
pub fn encode_bytes(bytes: &[u8], shape: Shape) -> Result<Vec<u8>> {
    ensure!(bytes.len() <= MAX_BYTES, "payload too large");
    let mut out = header(shape)?;
    out.bytes(bytes)?;
    finish(out)
}

pub fn decode_bytes(bytes: &[u8], shape: Shape) -> Result<&[u8]> {
    let mut input = body(bytes, shape)?;
    let value = input.bytes()?;
    ensure!(
        input.position() == input.input().len(),
        "trailing CBOR data"
    );
    Ok(value)
}

pub fn encode(value: &Payload, shape: Shape) -> Result<Vec<u8>> {
    let mut out = header(shape)?;
    write(&mut out, value.node()?)?;
    finish(out)
}

fn write(out: &mut Encoder<Vec<u8>>, value: &Node) -> Result<()> {
    match value {
        Node::Null => {
            out.null()?;
        }
        Node::Bool(b) => {
            out.bool(*b)?;
        }
        Node::Text(s) => {
            out.str(s)?;
        }
        Node::Int(i) => {
            out.i64(*i)?;
        }
        Node::Float(f) => {
            out.f64(*f)?;
        }
        Node::Bytes(bytes) => {
            out.bytes(bytes)?;
        }
        Node::Array(items) => {
            out.array(items.len() as u64)?;
            for v in items {
                write(out, v)?;
            }
        }
        Node::Object(obj) => match obj.get("$workflow").and_then(Node::text) {
            Some("date") => {
                out.tag(Tag::new(0))?.str(obj["value"].text().unwrap())?;
            }
            Some("bigint") => {
                let text = obj["value"].text().unwrap();
                ensure!(text.len() <= 9866, "CBOR bigint too large");
                let n = text.parse::<BigInt>()?;
                let negative = n.sign() == Sign::Minus;
                // RFC 8949: negative bignum N represents -1 - N.
                let (_, bytes) = if negative { !n } else { n }.to_bytes_be();
                ensure!(bytes.len() <= MAX_MAGNITUDE, "CBOR bigint too large");
                let bytes = bytes.strip_prefix(&[0]).unwrap_or(&bytes);
                out.tag(Tag::new(if negative { 3 } else { 2 }))?
                    .bytes(bytes)?;
            }
            Some("extension") => {
                out.tag(Tag::new(EXTENSION_TAG))?
                    .array(3)?
                    .str(obj["type"].text().unwrap())?
                    .u32(obj["version"].version().unwrap())?;
                write(out, &obj["data"])?;
            }
            Some(_) => bail!("unknown payload type"),
            None => {
                // The profile orders keys by encoded length, then bytes.
                let mut entries: Vec<_> = obj.iter().collect();
                entries.sort_unstable_by_key(|(key, _)| (key.len(), key.as_bytes()));
                out.map(entries.len() as u64)?;
                for (k, v) in entries {
                    out.str(k)?;
                    write(out, v)?;
                }
            }
        },
    }
    Ok(())
}

pub fn decode(frame: &[u8], shape: Shape) -> Result<Payload> {
    let value = parse(frame, shape, &mut Tree)?;
    Ok(Payload(std::sync::Arc::new(crate::Content::Portable(
        value,
    ))))
}

/// Translate a standalone frame directly into binding CBOR. The same parser
/// validates both destinations. The transport writer borrows text and binary
/// slices and never allocates an intermediate object tree.
pub fn decode_into(frame: &[u8], out: &mut Vec<u8>) -> Result<()> {
    let start = out.len();
    let result = parse(frame, Shape::Value, &mut Transfer(Encoder::new(&mut *out)));
    if result.is_err() {
        out.truncate(start);
    }
    result
}

fn parse<T: Target>(frame: &[u8], shape: Shape, target: &mut T) -> Result<T::Item> {
    let mut input = body(frame, shape)?;
    let value = read(&mut input, 0, &mut Budget(MAX_BYTES), target)?;
    ensure!(
        input.position() == input.input().len(),
        "trailing CBOR data"
    );
    Ok(value)
}

// The parser emits each container's header before its children. The tree
// builder collects the children; the transfer writer has already emitted them.
trait Target {
    type Item;
    fn scalar(&mut self, value: Node) -> Result<Self::Item>;
    fn text(&mut self, value: &str) -> Result<Self::Item>;
    fn bytes(&mut self, value: &[u8]) -> Result<Self::Item>;
    fn array(&mut self, len: u64) -> Result<Self::Item>;
    fn map(&mut self, len: u64) -> Result<Self::Item>;
    fn key(&mut self, key: &str) -> Result<()>;
    fn extension(&mut self, name: &str, version: u32) -> Result<Self::Item>;
    fn push(item: &mut Self::Item, key: Option<&str>, child: Self::Item);
}

struct Tree;

impl Target for Tree {
    type Item = Node;
    fn scalar(&mut self, value: Node) -> Result<Node> {
        Ok(value)
    }
    fn text(&mut self, s: &str) -> Result<Node> {
        Ok(Node::Text(s.into()))
    }
    fn bytes(&mut self, b: &[u8]) -> Result<Node> {
        Ok(Node::Bytes(b.into()))
    }
    fn array(&mut self, _: u64) -> Result<Node> {
        Ok(Node::Array(vec![]))
    }
    fn map(&mut self, _: u64) -> Result<Node> {
        Ok(Node::Object(Default::default()))
    }
    fn key(&mut self, _: &str) -> Result<()> {
        Ok(())
    }
    fn extension(&mut self, name: &str, version: u32) -> Result<Node> {
        Ok(Node::tagged(
            "extension",
            [
                ("type", Node::Text(name.into())),
                ("version", Node::Int(version.into())),
            ],
        ))
    }
    fn push(item: &mut Node, key: Option<&str>, child: Node) {
        match (item, key) {
            (Node::Array(items), None) => items.push(child),
            (Node::Object(map), Some(key)) => {
                map.insert(key.into(), child);
            }
            _ => unreachable!("parser always pairs keys with maps"),
        }
    }
}

struct Transfer<'a>(Encoder<&'a mut Vec<u8>>);

impl Target for Transfer<'_> {
    type Item = ();
    fn scalar(&mut self, value: Node) -> Result<()> {
        match value {
            Node::Null => {
                self.0.null()?;
            }
            Node::Bool(b) => {
                self.0.bool(b)?;
            }
            Node::Int(n) => {
                self.0.i64(n)?;
            }
            Node::Float(f) => {
                self.0.f64(f)?;
            }
            Node::Object(obj) => {
                self.0
                    .map(2)?
                    .str("$workflow")?
                    .str(obj["$workflow"].text().unwrap())?
                    .str("value")?
                    .str(obj["value"].text().unwrap())?;
            }
            _ => unreachable!("non-scalar node"),
        }
        Ok(())
    }
    fn text(&mut self, s: &str) -> Result<()> {
        self.0.str(s)?;
        Ok(())
    }
    fn bytes(&mut self, b: &[u8]) -> Result<()> {
        self.0.bytes(b)?;
        Ok(())
    }
    fn array(&mut self, len: u64) -> Result<()> {
        self.0.array(len)?;
        Ok(())
    }
    fn map(&mut self, len: u64) -> Result<()> {
        self.0.map(len)?;
        Ok(())
    }
    fn key(&mut self, key: &str) -> Result<()> {
        self.text(key)
    }
    fn extension(&mut self, name: &str, version: u32) -> Result<()> {
        self.0
            .map(4)?
            .str("$workflow")?
            .str("extension")?
            .str("type")?
            .str(name)?
            .str("version")?
            .u32(version)?
            .str("data")?;
        Ok(())
    }
    fn push(_: &mut (), _: Option<&str>, _: ()) {}
}

fn read<T: Target>(
    input: &mut Decoder<'_>,
    depth: usize,
    budget: &mut Budget,
    target: &mut T,
) -> Result<T::Item> {
    // Text, byte strings and containers are charged here. Primitive and
    // tagged scalars go through Node::normalize exactly once below.
    budget.node(depth)?;
    let mut scalar = match input.datatype()? {
        Type::Null => {
            input.null()?;
            Node::Null
        }
        Type::Bool => Node::Bool(input.bool()?),
        Type::U8
        | Type::U16
        | Type::U32
        | Type::U64
        | Type::I8
        | Type::I16
        | Type::I32
        | Type::I64 => Node::Int(input.i64()?),
        Type::F64 | Type::F32 => {
            let f = input.f64()?;
            ensure!(f.is_finite(), "non-finite number");
            Node::Float(f)
        }
        Type::String => {
            let s = input.str()?;
            budget.charge(s.len())?;
            return target.text(s);
        }
        Type::Bytes => {
            let bytes = input.bytes()?;
            budget.charge(bytes.len())?;
            return target.bytes(bytes);
        }
        Type::Array => {
            let len = input.array()?.context("indefinite array")?;
            let mut values = target.array(len)?;
            for _ in 0..len {
                T::push(&mut values, None, read(input, depth + 1, budget, target)?);
            }
            return Ok(values);
        }
        Type::Map => {
            let len = input.map()?.context("indefinite map")?;
            let mut obj = target.map(len)?;
            let mut keys = std::collections::BTreeSet::new();
            for _ in 0..len {
                let key = input.str()?;
                ensure!(
                    key != "$workflow" && key != "__proto__" && keys.insert(key),
                    "reserved or duplicate CBOR key"
                );
                budget.charge(key.len())?;
                target.key(key)?;
                T::push(&mut obj, Some(key), read(input, depth + 1, budget, target)?);
            }
            return Ok(obj);
        }
        Type::Tag => match input.tag()?.as_u64() {
            0 => Node::tagged("date", [("value", Node::Text(input.str()?.into()))]),
            tag @ (2 | 3) => {
                let bytes = input.bytes()?;
                ensure!(
                    bytes.len() <= MAX_MAGNITUDE && bytes.first() != Some(&0),
                    "invalid CBOR bigint"
                );
                let n = BigInt::from_bytes_be(Sign::Plus, bytes);
                let n = if tag == 3 { !n } else { n };
                Node::tagged("bigint", [("value", Node::Text(n.to_string()))])
            }
            EXTENSION_TAG => {
                ensure!(input.array()? == Some(3), "invalid extension shape");
                let name = input.str()?;
                budget.charge(name.len())?;
                let version = input.u32()?;
                extension::validate(name, Some(version).filter(|v| *v != 0))?;
                let mut obj = target.extension(name, version)?;
                T::push(
                    &mut obj,
                    Some("data"),
                    read(input, depth + 1, budget, target)?,
                );
                return Ok(obj);
            }
            _ => bail!("unsupported CBOR tag"),
        },
        _ => bail!("unsupported CBOR item"),
    };
    scalar.normalize_contents(depth, budget)?;
    target.scalar(scalar)
}

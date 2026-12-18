//! PostgreSQL bytea columns hold cbor-x envelopes. Keep SDK frames binary:
//! the tag is the storage type, not the workflow payload format.
use anyhow::{Context, Result, bail, ensure};
use minicbor::{
    Decoder, Encoder,
    data::{Tag, Type},
};
use serde_json::{Map, Value, json};
use workflow_sdk_payload::MAX_BYTES;
use workflow_sdk_world::{handoff::Write, payload_field};

const UINT8: Tag = Tag::new(64);

fn value(input: &mut Decoder<'_>, depth: u8) -> Result<Value> {
    ensure!(depth <= 32, "SDK metadata nested too deeply");
    Ok(match input.datatype()? {
        Type::Map => {
            let mut map = Map::new();
            for _ in 0..input.map()?.context("indefinite SDK map")? {
                let name = input.str()?;
                ensure!(!map.contains_key(name), "duplicate SDK field");
                if input.datatype()? == Type::Undefined {
                    input.undefined()?;
                } else {
                    map.insert(name.into(), value(input, depth + 1)?);
                }
            }
            Value::Object(map)
        }
        Type::Array => {
            let mut array = Vec::new();
            for _ in 0..input.array()?.context("indefinite SDK array")? {
                array.push(value(input, depth + 1)?);
            }
            Value::Array(array)
        }
        Type::String => input.str()?.into(),
        Type::Bool => input.bool()?.into(),
        Type::Null => {
            input.null()?;
            Value::Null
        }
        Type::U8
        | Type::U16
        | Type::U32
        | Type::U64
        | Type::I8
        | Type::I16
        | Type::I32
        | Type::I64 => input.i64()?.into(),
        Type::F32 | Type::F64 => {
            let n = input.f64()?;
            ensure!(n.is_finite(), "invalid SDK number");
            json!(n)
        }
        Type::Tag if input.tag()? == Tag::new(1) => {
            // cbor-x writes dates as integral or floating point epoch seconds.
            let seconds = match input.datatype()? {
                Type::F32 | Type::F64 => input.f64()?,
                _ => input.i64()? as f64,
            };
            ensure!((0.0..=8.64e12).contains(&seconds), "invalid SDK date");
            json!((seconds * 1000.0).round() as u64)
        }
        _ => bail!("unsupported SDK metadata"),
    })
}

pub fn context(bytes: &[u8]) -> Result<Value> {
    let mut input = Decoder::new(bytes);
    let result = value(&mut input, 0)?;
    ensure!(
        input.position() == bytes.len() && result.is_object(),
        "invalid SDK context"
    );
    Ok(result)
}

pub fn decode(kind: &str, bytes: &[u8]) -> Result<(Value, Option<Vec<u8>>)> {
    let mut input = Decoder::new(bytes);
    let mut data = Map::new();
    let mut frame = None;
    for _ in 0..input.map()?.context("indefinite SDK event")? {
        let name = input.str()?;
        if input.datatype()? == Type::Undefined {
            input.undefined()?;
        } else if Some(name) == payload_field(kind) {
            ensure!(frame.is_none(), "duplicate SDK payload");
            if input.datatype()? == Type::Tag {
                ensure!(input.tag()? == UINT8, "expected SDK Uint8Array");
            }
            let raw = input.bytes()?;
            ensure!(raw.len() <= MAX_BYTES + 64, "payload too large");
            frame = Some(raw.to_vec());
        } else if matches!(name, "error" | "metadata") {
            // Diagnostic bytes are not workflow inputs.
            input.skip()?;
        } else {
            ensure!(
                data.insert(name.into(), value(&mut input, 0)?).is_none(),
                "duplicate SDK field"
            );
        }
    }
    ensure!(input.position() == bytes.len(), "trailing SDK event bytes");
    Ok((Value::Object(data), frame))
}

pub fn frame(bytes: &[u8]) -> Result<Vec<u8>> {
    let mut out = Encoder::new(Vec::new());
    out.tag(UINT8)?.bytes(bytes)?;
    Ok(out.into_writer())
}

pub fn encode(workflow: &str, write: &Write<'_>, encoded: &[u8]) -> Result<Vec<u8>> {
    let fields = write.metadata(workflow);
    let fields = fields.as_object().context("invalid SDK metadata")?;
    let mut out = Encoder::new(Vec::new());
    out.map(fields.len() as u64 + 1)?;
    for (name, v) in fields {
        out.str(name)?;
        match v {
            Value::String(s) => out.str(s)?,
            Value::Bool(b) => out.bool(*b)?,
            Value::Number(n) => out.u64(n.as_u64().context("expected SDK integer")?)?,
            _ => bail!("unsupported event metadata"),
        };
    }
    out.str(payload_field(write.event_type()).context("missing SDK frame field")?)?;
    let mut buf = out.into_writer();
    buf.extend_from_slice(encoded);
    Ok(buf)
}

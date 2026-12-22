//! SDK metadata shared by native Worlds. Payload bytes never pass through
//! this JSON-shaped view. A cbor-x Date (tag 1) becomes epoch milliseconds.
use anyhow::{Context, Result, bail, ensure};
use minicbor::{
    Decoder, Encoder,
    data::{Tag, Type},
};
use serde_json::{Map, Value, json};

/// Write SDK metadata, reserving `extra` map entries for opaque payloads.
pub fn metadata(out: &mut Encoder<Vec<u8>>, fields: &Value, extra: u64) -> Result<()> {
    let fields = fields.as_object().context("invalid SDK metadata")?;
    out.map(fields.len() as u64 + extra)?;
    for (name, v) in fields {
        out.str(name)?;
        match v {
            Value::String(s) => out.str(s)?,
            Value::Bool(b) => out.bool(*b)?,
            // cbor-x revives a JS Date from tag 1 (epoch seconds).
            Value::Number(n)
                if matches!(name.as_str(), "resumeAt" | "retryAfter" | "occurredAt") =>
            {
                let ms = n.as_u64().context("invalid SDK date")?;
                out.tag(Tag::new(1))?.f64(ms as f64 / 1000.0)?
            }
            // cbor-x expands a 64-bit CBOR integer to BigInt. Queue timer
            // fields are JS numbers (not Dates), including after 2038.
            Value::Number(n) if matches!(name.as_str(), "resumeAtMs" | "hopAtMs") => {
                out.f64(n.as_u64().context("expected SDK milliseconds")? as f64)?
            }
            Value::Number(n)
                if matches!(
                    name.as_str(),
                    "ttfs" | "stso" | "rsfs" | "finalSchedulingReplay"
                ) =>
            {
                out.f64(n.as_f64().context("invalid step timing")?)?
            }
            Value::Array(items) if name == "optimizations" => {
                out.array(items.len() as u64)?;
                for item in items {
                    out.str(item.as_str().context("invalid optimization name")?)?;
                }
                continue;
            }
            Value::Number(n) => out.u64(n.as_u64().context("expected SDK integer")?)?,
            Value::Object(_) => {
                metadata(out, v, 0)?;
                continue;
            }
            _ => bail!("unsupported event metadata"),
        };
    }
    Ok(())
}

pub fn value(input: &mut Decoder<'_>, depth: u8) -> Result<Value> {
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

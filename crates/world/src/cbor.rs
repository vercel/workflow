//! SDK metadata shared by native Worlds. Payload bytes never pass through
//! this JSON-shaped view. A cbor-x Date (tag 1) becomes epoch milliseconds.
use anyhow::{Context, Result, bail, ensure};
use minicbor::{
    Decoder,
    data::{Tag, Type},
};
use serde_json::{Map, Value, json};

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

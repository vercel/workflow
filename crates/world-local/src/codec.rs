//! SQLite's tagged date and byte documents wrap the common SDK frames.
use anyhow::{Context, Result, ensure};
use base64::{Engine, engine::general_purpose::STANDARD};
use chrono::{DateTime, SecondsFormat, Utc};
use serde_json::{Value, json};
use workflow_sdk_payload::{MAX_BYTES, Payload, Shape, storage::Codec};

pub fn date(ms: u64) -> Result<Value> {
    let date =
        DateTime::<Utc>::from_timestamp_millis(ms.try_into()?).context("date out of range")?;
    Ok(json!({"__type": "Date", "value": date.to_rfc3339_opts(SecondsFormat::Millis, true)}))
}

pub fn millis(value: &Value) -> Result<u64> {
    ensure!(value["__type"] == "Date", "expected a Local World date");
    let parsed = DateTime::parse_from_rfc3339(text(&value["value"])?)?;
    Ok(parsed.timestamp_millis().try_into()?)
}

pub fn text(value: &Value) -> Result<&str> {
    value
        .as_str()
        .context("expected string in Local World document")
}

pub fn bytes(frame: &[u8]) -> Value {
    json!({"__type":"Uint8Array","data":STANDARD.encode(frame)})
}

pub fn payload(codec: &Codec, value: &Payload, shape: Shape) -> Result<Value> {
    Ok(bytes(&codec.encode(value, shape)?))
}

#[cfg(test)]
thread_local! {
    pub(crate) static DECODES: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
}

pub fn decode(codec: &Codec, value: &Value, shape: Shape) -> Result<Payload> {
    #[cfg(test)]
    DECODES.set(DECODES.get() + 1);
    codec.decode(&frame(value)?, shape)
}

pub fn frame(value: &Value) -> Result<Vec<u8>> {
    ensure!(
        value["__type"] == "Uint8Array",
        "missing Local World payload"
    );
    let encoded = text(&value["data"])?;
    ensure!(
        encoded.len() <= (MAX_BYTES + 64).div_ceil(3) * 4,
        "payload too large"
    );
    Ok(STANDARD.decode(encoded)?)
}

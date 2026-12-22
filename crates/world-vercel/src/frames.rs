//! Vercel v5 lists retain the v4 two-length frame format. The metadata is CBOR;
//! the body is the exact SDK frame, including any compression or encryption.
use std::io::Read;

use anyhow::{Context, Result, bail, ensure};
use chrono::DateTime;
use minicbor::Decoder;
use serde::Deserialize;
use serde_json::Value;
use ureq::{
    Body,
    http::{HeaderMap, Response},
};
use workflow_sdk_payload::MAX_BYTES;
use workflow_sdk_world::{Document, cbor, payload_field};

use super::http::content_type;

pub const MEDIA: &str = "application/vnd.workflow.v4-frames";
pub const MAX_METADATA: usize = 1024 * 1024;
pub const MAX_HISTORY: usize = 256 * 1024 * 1024;
pub const PAGE_SIZE: usize = 128;

#[derive(Clone, Copy, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Position {
    pub seq: u64,
    pub seq_in_band: u64,
}

pub struct Page {
    pub records: Vec<Document>,
    pub max_events: Option<u64>,
    pub position: Option<Position>,
    pub next: Option<String>,
    pub remaining: usize,
}

fn counter(headers: &HeaderMap, name: &str) -> Result<u64> {
    let raw = headers
        .get(name)
        .context("incomplete event snapshot headers")?
        .to_str()?;
    ensure!(
        raw.bytes().all(|c| c.is_ascii_digit()),
        "invalid event snapshot counter"
    );
    Ok(raw.parse()?)
}

fn position(headers: &HeaderMap, end: &mut Value) -> Result<Option<Position>> {
    let pos = if let Some(value) = end.get_mut("snapshot") {
        serde_json::from_value(value.take())
            .map_err(|_| anyhow::anyhow!("invalid event snapshot"))?
    } else if headers.contains_key("x-wf-snapshot-seq")
        || headers.contains_key("x-wf-snapshot-seq-in-band")
    {
        Position {
            seq: counter(headers, "x-wf-snapshot-seq")?,
            seq_in_band: counter(headers, "x-wf-snapshot-seq-in-band")?,
        }
    } else {
        return Ok(None);
    };
    ensure!(
        (1..=9_007_199_254_740_991).contains(&pos.seq) && pos.seq_in_band <= pos.seq,
        "invalid event snapshot counters"
    );
    Ok(Some(pos))
}

pub(super) fn normalize_date(value: &mut Value) -> Result<()> {
    if let Some(text) = value.as_str() {
        *value = DateTime::parse_from_rfc3339(text)
            .context("invalid SDK timestamp")?
            .timestamp_millis()
            .into();
    }
    ensure!(
        value.as_u64().is_some_and(|n| n <= 8_640_000_000_000_000),
        "invalid SDK date"
    );
    Ok(())
}

fn document(mut meta: Value, body: Vec<u8>) -> Result<Document> {
    normalize_date(&mut meta["createdAt"])?;
    let mut doc: Document = serde_json::from_value(meta)
        .map_err(|_| anyhow::anyhow!("invalid hosted event metadata"))?;
    let data = &mut doc.event_data;
    if let Some(mark) = data.get("consumedThrough") {
        let mark = mark.as_u64().context("invalid consumption mark")?;
        ensure!(
            doc.consumed_through.is_none_or(|n| n == mark),
            "conflicting consumption marks"
        );
        doc.consumed_through = Some(mark);
    }
    for field in ["resumeAt", "retryAfter", "tokenRetentionUntil"] {
        if let Some(v) = data.get_mut(field) {
            normalize_date(v)?;
        }
    }
    if !body.is_empty() {
        ensure!(data.is_object(), "missing hosted event data");
        match doc.event_type.as_str() {
            // These payloads are never guest inputs.
            "step_retrying" | "hook_created" | "run_started" => {}
            kind if payload_field(kind).is_some() => doc.frame = Some(body),
            _ => bail!("unexpected hosted event body"),
        }
    }
    Ok(doc)
}

fn read_part(
    input: &mut impl Read,
    limit: usize,
    budget: &mut usize,
    buf: &mut Vec<u8>,
) -> Result<()> {
    let mut raw = [0u8; 4];
    input.read_exact(&mut raw)?;
    let len = u32::from_be_bytes(raw) as usize;
    ensure!(len <= limit, "oversized hosted frame");
    *budget = budget
        .checked_sub(4 + len)
        .context("hosted history exceeds byte limit")?;
    buf.resize(len, 0);
    input.read_exact(buf)?;
    Ok(())
}

fn part(input: &mut impl Read, limit: usize, budget: &mut usize) -> Result<Vec<u8>> {
    let mut buf = Vec::new();
    read_part(input, limit, budget, &mut buf)?;
    Ok(buf)
}

fn parse(headers: &HeaderMap, mut input: impl Read, mut remaining: usize) -> Result<Page> {
    let mut records = Vec::new();
    // Metadata lives only through the current frame. Bodies are independently
    // owned so a large payload never pins an entire response buffer.
    let mut bytes = Vec::new();
    loop {
        read_part(&mut input, MAX_METADATA, &mut remaining, &mut bytes)?;
        let mut decoder = Decoder::new(&bytes);
        let mut meta = cbor::value(&mut decoder, 0)?;
        ensure!(
            decoder.position() == bytes.len() && meta.is_object(),
            "invalid hosted frame metadata"
        );
        if meta.get("_error").is_some() {
            if meta["code"] == "payload-missing" {
                bail!("hosted event payload is missing");
            }
            bail!("hosted event stream failed");
        }
        let fields = meta.as_object().context("expected hosted metadata map")?;
        ensure!(
            fields
                .keys()
                .all(|key| !key.starts_with('_') || key == "_end"),
            "unknown hosted control frame"
        );
        if meta.get("_end").is_some() {
            ensure!(
                meta["_end"] == 1 && meta.get("eventType").is_none(),
                "invalid hosted end frame"
            );
            part(&mut input, 0, &mut remaining)?;
            ensure!(input.read(&mut [0])? == 0, "trailing hosted event data");
            let has_more = meta["hasMore"]
                .as_bool()
                .context("invalid hosted pagination flag")?;
            let next = if has_more {
                Some(
                    meta["next"]
                        .as_str()
                        .filter(|s| !s.is_empty() && s.len() <= 4096)
                        .context("missing hosted page cursor")?
                        .to_owned(),
                )
            } else {
                None
            };
            return Ok(Page {
                records,
                max_events: headers
                    .get("x-wf-max-events")
                    .map(|_| counter(headers, "x-wf-max-events"))
                    .transpose()?,
                position: position(headers, &mut meta)?,
                next,
                remaining,
            });
        }
        ensure!(records.len() < PAGE_SIZE, "oversized hosted event page");
        let body = part(&mut input, MAX_BYTES + 64, &mut remaining)?;
        records.push(document(meta, body)?);
    }
}

pub fn page(response: &mut Response<Body>, remaining: usize) -> Result<Page> {
    ensure!(
        content_type(response)? == MEDIA,
        "expected a framed event stream"
    );
    let headers = response.headers().clone();
    parse(&headers, response.body_mut().as_reader(), remaining)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn consumption_marks_are_lifted_without_clobbering_a_top_level_mark() {
        let mut meta = json!({"eventId":"evnt_00000000000000000000000004","specVersion":9,
            "runId":"wrun_test","createdAt":"2026-01-01T00:00:00.123Z","eventType":"step_retrying",
            "eventData":{"consumedThrough":2,"retryAfter":"2026-01-01T00:00:01.456Z"}});
        let doc = document(meta.clone(), vec![]).unwrap();
        assert_eq!(doc.consumed_through, Some(2));
        assert_eq!(doc.event_data["retryAfter"], doc.created_at + 1333);
        meta["consumedThrough"] = 3.into();
        assert!(document(meta, vec![]).is_err());
    }

    #[test]
    fn reject_oversized_lengths_before_reading_or_allocating_a_body() {
        let mut budget = MAX_HISTORY;
        for length in [MAX_BYTES + 65, u32::MAX as usize] {
            let bytes = (length as u32).to_be_bytes();
            let err = part(&mut bytes.as_slice(), MAX_BYTES + 64, &mut budget).unwrap_err();
            assert!(err.to_string().contains("oversized"));
            assert_eq!(budget, MAX_HISTORY);
        }
        let mut tiny = 5;
        assert!(part(&mut [0, 0, 0, 2, 1, 2].as_slice(), MAX_METADATA, &mut tiny).is_err());
    }

    #[test]
    fn a_valid_sentinel_is_required_even_after_a_successful_http_status() {
        // {"_end":1,"hasMore":false}
        let mut end = vec![
            0, 0, 0, 16, 0xa2, 0x64, b'_', b'e', b'n', b'd', 1, 0x67, b'h', b'a', b's', b'M', b'o',
            b'r', b'e', 0xf4, 0, 0, 0, 0,
        ];
        let headers = HeaderMap::new();
        assert!(parse(&headers, end.as_slice(), MAX_HISTORY).is_ok());
        for cut in 0..end.len() {
            assert!(parse(&headers, &end[..cut], MAX_HISTORY).is_err());
        }
        end.push(1);
        assert!(parse(&headers, end.as_slice(), MAX_HISTORY).is_err());
    }
}

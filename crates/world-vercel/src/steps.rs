//! Storage boundary for hosts that already have a fenced step write plan.
//! No guest values cross this interface: each body is an opaque SDK frame.
use anyhow::{Result, ensure};
use minicbor::{Decoder, Encoder};
use serde_json::{Value, json};
use std::time::{Duration, Instant};
use workflow_sdk_payload::MAX_BYTES;
use workflow_sdk_world::{cbor, handoff::Cursor};

use crate::{
    VercelWorld, WriteError,
    frames::{MAX_METADATA, normalize_date},
    http::small_body,
    write::select,
};

/// Flat step fields, including `eventType`, `correlationId`, `occurredAt`
/// (epoch milliseconds) and any consumption mark. The World adds the fence.
pub struct StepFrame<'a> {
    pub metadata: Value,
    pub body: &'a [u8],
}

/// Identity and observed counters supplied by a host's in-band writer.
pub struct StepFence {
    pub run: String,
    pub name: String,
    pub deployment: String,
    pub version: u32,
    pub cursor: Cursor,
}

/// Monotonic, host-side observations of a successful write. Byte counts
/// exclude HTTP, WebSocket and TLS envelopes. Never used as workflow time.
#[derive(Debug, Default)]
pub struct StepWriteTimings {
    pub request_bytes: usize,
    pub response_bytes: usize,
    pub encode: Duration,
    pub transport: Duration,
    pub verify: Duration,
}

pub(super) fn batch_results(bytes: &[u8], count: usize) -> Result<Vec<Value>> {
    let mut input = Decoder::new(bytes);
    let mut reply = select(
        &mut input,
        &["results", "hasMore", "reportIncomplete", "allocated"],
    )?;
    ensure!(
        input.position() == bytes.len()
            && reply.get("allocated").is_none_or(|n| n == count as u64)
            && reply.get("hasMore").is_none_or(|v| v == false)
            && reply.get("reportIncomplete").is_none_or(|v| v == false),
        "incomplete run-ahead allocation"
    );
    let Value::Array(results) = reply["results"].take() else {
        anyhow::bail!("missing batch results")
    };
    ensure!(results.len() == count, "incomplete run-ahead batch");
    Ok(results)
}

impl VercelWorld {
    pub(super) fn post_steps(&self, id: &str, op: &str, data: &[u8]) -> Result<Vec<u8>> {
        let mut response = self
            .client
            .post_event(id, op, data)
            .map_err(|_| WriteError::new(id, op, "outcome-unknown", None))?;
        if !response.status().is_success() {
            return Err(WriteError::response(id, op, &mut response).into());
        }
        small_body(&mut response, 4 * 1024 * 1024)
    }

    /// Submit a projected, contiguous group of first-attempt inline starts
    /// and completions. A group may begin with the previous group's outcome.
    /// Only a full, adjacent receipt vector is returned. Reload on any error;
    /// never resend a possibly committed write or reuse its submitted bytes.
    pub fn append_inline_steps(
        &self,
        fence: &StepFence,
        frames: Vec<StepFrame<'_>>,
    ) -> Result<Vec<Value>> {
        self.append_steps(fence, frames, None)
    }

    /// Like `append_inline_steps`, with the client transport interval
    /// separated from request encoding and receipt validation.
    pub fn measure_inline_steps(
        &self,
        fence: &StepFence,
        frames: Vec<StepFrame<'_>>,
    ) -> Result<(Vec<Value>, StepWriteTimings)> {
        let mut timings = StepWriteTimings::default();
        let results = self.append_steps(fence, frames, Some(&mut timings))?;
        Ok((results, timings))
    }

    fn append_steps(
        &self,
        fence: &StepFence,
        mut frames: Vec<StepFrame<'_>>,
        timings: Option<&mut StepWriteTimings>,
    ) -> Result<Vec<Value>> {
        let begin = timings.as_ref().map(|_| Instant::now());
        Self::validate_id(&fence.run)?;
        ensure!(
            self.deployment()? == fence.deployment
                && (9..=11).contains(&fence.version)
                && !fence.name.is_empty()
                && fence.cursor.seq_in_band <= fence.cursor.seq
                && fence.cursor.seq <= 9_007_199_254_740_991 - 64
                && (1..=64).contains(&frames.len()),
            "invalid inline write scope"
        );
        let data = encode(fence, &mut frames, self.compact_step_receipts)?;
        let single = frames.len() == 1;
        let op = if !single {
            "batch"
        } else if frames[0].metadata["eventType"] == "step_started" {
            "step_started"
        } else {
            "step_completed"
        };
        let send = begin.map(|_| Instant::now());
        let bytes = self.post_steps(&fence.run, op, &data)?;
        let receive = begin.map(|_| Instant::now());
        let results = receipts(fence, &frames, &bytes)
            .map_err(|_| WriteError::new(&fence.run, op, "reload-required", None))?;
        if let (Some(timing), Some(begin), Some(send), Some(receive)) =
            (timings, begin, send, receive)
        {
            *timing = StepWriteTimings {
                request_bytes: data.len(),
                response_bytes: bytes.len(),
                encode: send - begin,
                transport: receive - send,
                verify: receive.elapsed(),
            };
        }
        Ok(results)
    }
}

fn encode(fence: &StepFence, frames: &mut [StepFrame<'_>], compact: bool) -> Result<Vec<u8>> {
    let omit_echo = compact && frames.len() > 1;
    let length = frames.iter().map(|f| f.body.len()).sum::<usize>();
    ensure!(length <= 4 * 1024 * 1024, "oversized inline step group");
    let mut data = Vec::with_capacity(length + frames.len() * 512);
    for frame in frames {
        let meta = &mut frame.metadata;
        let start = meta["eventType"] == "step_started";
        ensure!(
            (if start {
                meta["inline"] == true && meta["attempt"] == 1
            } else {
                meta["eventType"] == "step_completed"
            }) && meta.as_object().is_some_and(|m| m.keys().all(|k| matches!(
                k.as_str(),
                "eventType"
                    | "correlationId"
                    | "stepName"
                    | "workflowName"
                    | "specVersion"
                    | "ownerMessageId"
                    | "creatorMessageId"
                    | "computeInstanceId"
                    | "vercelId"
                    | "inline"
                    | "attempt"
                    | "occurredAt"
                    | "consumedThrough"
                    | "stepCreatedAt"
                    | "ttfs"
                    | "stso"
                    | "rsfs"
                    | "stepCount"
                    | "eventCount"
                    | "optimizations"
                    | "finalSchedulingReplay"
            ))) && meta["correlationId"]
                .as_str()
                .is_some_and(|id| id.starts_with("step_"))
                && meta["occurredAt"].is_u64()
                && meta.get("workflowName").is_none_or(|v| v == &fence.name)
                && meta.get("specVersion").is_none_or(|v| v == fence.version)
                && !frame.body.is_empty()
                && frame.body.len() <= MAX_BYTES + 64,
            "invalid inline step frame"
        );
        meta["specVersion"] = fence.version.into();
        meta["workflowName"] = fence.name.clone().into();
        meta["inBand"] = true.into();
        meta["expectedSeqInBand"] = fence.cursor.seq_in_band.into();
        meta["maxSlot"] = fence.cursor.seq.into();
        meta["remoteRefBehavior"] = "lazy".into();
        if omit_echo {
            meta["omitStepPayloadEcho"] = true.into();
        }
        // Reserve the two length fields and encode directly into the request.
        let start = data.len();
        data.extend_from_slice(&[0; 4]);
        let mut encoder = Encoder::new(data);
        cbor::metadata(&mut encoder, meta, 0)?;
        data = encoder.into_writer();
        let size = data.len() - start - 4;
        ensure!(
            size <= MAX_METADATA && data.len() + 4 + frame.body.len() <= 4 * 1024 * 1024,
            "oversized inline step group"
        );
        data[start..start + 4].copy_from_slice(&(size as u32).to_be_bytes());
        data.extend_from_slice(&(frame.body.len() as u32).to_be_bytes());
        data.extend_from_slice(frame.body);
    }
    Ok(data)
}

fn receipts(fence: &StepFence, frames: &[StepFrame<'_>], bytes: &[u8]) -> Result<Vec<Value>> {
    let mut results = if frames.len() == 1 {
        let mut decoder = Decoder::new(bytes);
        let single = select(
            &mut decoder,
            &["event", "allocated", "hasMore", "reportIncomplete"],
        )?;
        ensure!(
            decoder.position() == bytes.len()
                && single.get("allocated").is_none_or(|n| n == 1)
                && single.get("hasMore").is_none_or(|v| v == false)
                && single.get("reportIncomplete").is_none_or(|v| v == false),
            "incomplete step receipt"
        );
        vec![json!({"status":200,"event":single["event"]})]
    } else {
        batch_results(bytes, frames.len())?
    };
    for (i, (result, sent)) in results.iter_mut().zip(frames).enumerate() {
        ensure!(result["status"] == 200, "refused step");
        let event = &mut result["event"];
        ensure!(event.is_object(), "missing step receipt");
        normalize_date(&mut event["createdAt"])?;
        let slot = fence.cursor.seq + 1 + i as u64;
        let meta = &sent.metadata;
        if let Some(mark) = event["eventData"].get("consumedThrough") {
            ensure!(
                event.get("consumedThrough").is_none_or(|m| m == mark),
                "conflicting receipt marks"
            );
            event["consumedThrough"] = mark.clone();
        }
        ensure!(
            event["runId"] == fence.run
                && event["eventId"] == format!("evnt_{slot:026}")
                && event["eventType"] == meta["eventType"]
                && event["correlationId"] == meta["correlationId"]
                && event.get("specVersion").is_none_or(|v| v == fence.version)
                && event["createdAt"] == meta["occurredAt"]
                && event["consumedThrough"] == meta["consumedThrough"]
                && event["eventData"].as_object().is_none_or(|data| data
                    .iter()
                    .all(|(key, value)| meta.get(key).is_none_or(|expected| value == expected))),
            "displaced step receipt"
        );
    }
    Ok(results)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn fence() -> StepFence {
        StepFence {
            run: "wrun_test".into(),
            name: "timing".into(),
            deployment: "dpl_test".into(),
            version: 11,
            cursor: Cursor {
                seq: 5,
                seq_in_band: 4,
            },
        }
    }

    fn reply(value: &Value) -> Vec<u8> {
        let mut e = Encoder::new(Vec::new());
        e.map(2)
            .unwrap()
            .str("allocated")
            .unwrap()
            .u8(2)
            .unwrap()
            .str("results")
            .unwrap()
            .array(2)
            .unwrap();
        for item in value.as_array().unwrap() {
            cbor::metadata(&mut e, item, 0).unwrap();
        }
        e.into_writer()
    }

    #[test]
    fn grouped_writes_keep_positions_clocks_and_consumption_marks() {
        let mut frames = vec![
            StepFrame {
                metadata: json!({"eventType":"step_completed","correlationId":"step_a",
                "occurredAt":1734567890123u64,"stepName":"inc","consumedThrough":5,"stso":1.5,"optimizations":["inline"]}),
                body: b"result",
            },
            StepFrame {
                metadata: json!({"eventType":"step_started","correlationId":"step_b",
                "occurredAt":1734567890124u64,"stepName":"inc","attempt":1,"inline":true,"ownerMessageId":"msg_1"}),
                body: b"input",
            },
        ];
        let bytes = encode(&fence(), &mut frames, true).unwrap();
        let mut rest = bytes.as_slice();
        let mut results = vec![];
        for (i, frame) in frames.iter().enumerate() {
            let n = u32::from_be_bytes(rest[..4].try_into().unwrap()) as usize;
            let meta = cbor::value(&mut Decoder::new(&rest[4..4 + n]), 0).unwrap();
            assert_eq!(meta["expectedSeqInBand"], 4);
            assert_eq!(meta["maxSlot"], 5);
            assert_eq!(meta["occurredAt"], frame.metadata["occurredAt"]);
            assert_eq!(meta["remoteRefBehavior"], "lazy");
            assert_eq!(meta["omitStepPayloadEcho"], true);
            rest = &rest[4 + n..];
            let m = u32::from_be_bytes(rest[..4].try_into().unwrap()) as usize;
            assert_eq!(&rest[4..4 + m], frame.body);
            rest = &rest[4 + m..];
            let mut event = json!({"eventId": format!("evnt_{:026}",6+i),"runId":"wrun_test",
                "createdAt": meta["occurredAt"],"correlationId":meta["correlationId"],
                "eventType":meta["eventType"],"specVersion":11,"eventData":{"stepName":"inc"}});
            if i == 0 {
                event["eventData"]["consumedThrough"] = 5.into();
            }
            results.push(json!({"status":200,"event":event}));
        }
        assert!(rest.is_empty());
        let good = Value::Array(results);
        receipts(&fence(), &frames, &reply(&good)).unwrap();
        for (path, value) in [
            ("/0/event/eventData/consumedThrough", json!(4)),
            ("/1/event/specVersion", json!(9)),
            ("/1/event/eventId", json!("evnt_00000000000000000000000006")),
            ("/0/event/createdAt", json!(1)),
            ("/1/event/eventData/stepName", json!("other")),
            ("/0/status", json!(409)),
        ] {
            let mut bad = good.clone();
            *bad.pointer_mut(path).unwrap() = value;
            assert!(receipts(&fence(), &frames, &reply(&bad)).is_err(), "{path}");
        }
    }
}

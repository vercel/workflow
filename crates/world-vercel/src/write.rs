//! Single, non-speculative v5 mutations. Never infer a claim from HTTP
//! success alone: an idempotent echo or a skipped slot needs a fresh read.
use std::fmt;

use anyhow::{Context, Result, bail, ensure};
use minicbor::{Decoder, Encoder, data::Type};
use serde_json::{Value, json};
use ureq::{Body, http::Response};
use workflow_sdk_payload::{MAX_BYTES, storage::SdkCodec};
use workflow_sdk_world::{
    Snapshot, cbor,
    handoff::{Change, Fence, Receipts, World, Write},
};

use super::{
    VercelWorld,
    frames::{MAX_METADATA, normalize_date},
    http::{content_type, small_body},
};

#[derive(Debug)]
pub struct WriteError {
    pub run_id: String,
    pub operation: String,
    pub code: &'static str,
    pub status: Option<u16>,
    pub retry_after_seconds: Option<u32>,
}

impl fmt::Display for WriteError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(
            f,
            "Vercel {} for {}: {}",
            self.operation, self.run_id, self.code
        )?;
        if let Some(status) = self.status {
            write!(f, " (HTTP {status})")?;
        }
        Ok(())
    }
}
impl std::error::Error for WriteError {}

impl WriteError {
    pub(super) fn new(id: &str, op: &str, code: &'static str, status: Option<u16>) -> Self {
        Self {
            run_id: id.to_owned(),
            operation: op.to_owned(),
            code,
            status,
            retry_after_seconds: None,
        }
    }
    pub(super) fn response(id: &str, op: &str, res: &mut Response<Body>) -> Self {
        let status = res.status().as_u16();
        let code = match status {
            412 if superseded(res).unwrap_or(false) => "in-band-superseded",
            412 => "precondition-failed",
            409 => "conflict",
            410 => "run-expired",
            429 => "throttled",
            400..=499 if status != 408 => "rejected",
            _ => "outcome-unknown",
        };
        let mut error = Self::new(id, op, code, Some(status));
        error.retry_after_seconds = res
            .headers()
            .get("retry-after")
            .and_then(|value| value.to_str().ok()?.parse::<f64>().ok())
            .filter(|s| s.is_finite() && *s > 0.0)
            .map(|s| s.ceil() as u32);
        error
    }
}

fn superseded(res: &mut Response<Body>) -> Result<bool> {
    let raw = small_body(res, 64 * 1024)?;
    let value: Value = match content_type(res)? {
        "application/cbor" => select(&mut Decoder::new(&raw), &["error"])?,
        "application/json" => serde_json::from_slice(&raw)?,
        _ => return Ok(false),
    };
    Ok(value["error"] == "in-band-superseded")
}

// A materialized response can echo input, output and diagnostics. Inspect
// only its receipt and identity; never treat echoed bytes as guest inputs.
pub(super) fn select(input: &mut Decoder<'_>, keys: &[&str]) -> Result<Value> {
    let mut out = json!({});
    for _ in 0..input.map()?.context("invalid response map")? {
        let key = input.str()?;
        if !keys.contains(&key) || input.datatype()? == Type::Undefined {
            input.skip()?;
            continue;
        }
        ensure!(out.get(key).is_none(), "duplicate response field");
        out[key] = match key {
            "results" => {
                let n = input.array()?.context("expected result array")?;
                ensure!(n <= 64, "excess batch results");
                let mut results = Vec::with_capacity(n as usize);
                for _ in 0..n {
                    results.push(select(input, &["status", "event"])?);
                }
                Value::Array(results)
            }
            "event" => select(
                input,
                &[
                    "eventType",
                    "eventId",
                    "runId",
                    "correlationId",
                    "resumeId",
                    "resumePayloadDigest",
                    "specVersion",
                    "createdAt",
                    "consumedThrough",
                    "eventData",
                ],
            )?,
            "eventData" if input.datatype()? == Type::Map => select(
                input,
                &[
                    "stepName",
                    "attempt",
                    "ownerMessageId",
                    "creatorMessageId",
                    "inline",
                    "consumedThrough",
                    "token",
                    "workflowName",
                    "deploymentId",
                ],
            )?,
            "run" => select(
                input,
                &[
                    "runId",
                    "workflowName",
                    "deploymentId",
                    "specVersion",
                    "status",
                    "startedAt",
                ],
            )?,
            _ => cbor::value(input, 0)?,
        };
    }
    Ok(out)
}

#[derive(Clone, Copy)]
pub(super) enum Expect {
    New { slot: u64, max_gap: u64 },
    // Only /resolved attests that an echo is the same logical send.
    ResolvedHook,
}

fn confirmed(bytes: &[u8], id: &str, meta: &Value, expect: Expect) -> Result<Option<(u64, u64)>> {
    let mut input = Decoder::new(bytes);
    let mut reply = select(
        &mut input,
        &["event", "run", "allocated", "hasMore", "reportIncomplete"],
    )?;
    ensure!(reply["event"].is_object(), "missing write receipt");
    normalize_date(&mut reply["event"]["createdAt"])?;
    let event = &reply["event"];
    // Vercel can materialize a lifecycle event's implicit correlation as
    // the run ID. Step, wait and hook correlations must match exactly.
    let lifecycle = matches!(
        meta["eventType"].as_str(),
        Some("run_created" | "run_started" | "run_completed" | "run_failed")
    );
    let correlation_matches = event["correlationId"] == meta["correlationId"]
        || (lifecycle && meta["correlationId"].is_null() && event["correlationId"] == id);
    ensure!(
        input.position() == bytes.len()
            && event["runId"] == id
            && event["eventType"] == meta["eventType"]
            && correlation_matches
            && event["eventData"]
                .get("token")
                .is_none_or(|t| meta.get("hookToken").is_none_or(|expected| expected == t))
            && event
                .get("specVersion")
                .is_none_or(|v| v == &meta["specVersion"])
            && event["eventData"].as_object().is_none_or(|fields| fields
                .iter()
                .all(|(key, value)| meta.get(key).is_none_or(|expected| expected == value))),
        "invalid write receipt"
    );
    let position = event["eventId"]
        .as_str()
        .and_then(|s| s.strip_prefix("evnt_")?.parse::<u64>().ok())
        .context("invalid write slot")?;
    let matches = match expect {
        Expect::New { slot, max_gap } => {
            position >= slot
                && position - slot <= max_gap
                && reply.get("allocated").is_none_or(|v| v == 1)
        }
        Expect::ResolvedHook => {
            position > 0
                && reply.get("allocated").is_none_or(|v| v == 1 || v == 0)
                && event.get("resumeId").is_none_or(|v| *v == meta["resumeId"])
                && event
                    .get("resumePayloadDigest")
                    .is_none_or(|v| *v == meta["resumePayloadDigest"])
        }
    };
    let confirmed = matches
        && event["eventId"] == format!("evnt_{position:026}")
        && reply.get("reportIncomplete").is_none_or(|v| v == false)
        && reply.get("hasMore").is_none_or(|v| v == false);
    if matches!(
        meta["eventType"].as_str(),
        Some("run_created" | "run_started")
    ) {
        let run = &reply["run"];
        ensure!(
            run["runId"] == id
                && run["deploymentId"] == meta["deploymentId"]
                && run["workflowName"] == meta["workflowName"]
                && run["specVersion"] == meta["specVersion"],
            "wrong lifecycle response"
        );
        if meta["eventType"] == "run_started" {
            ensure!(run["status"] == "running", "missing run start");
            normalize_date(&mut reply["run"]["startedAt"])?;
        } else {
            ensure!(run["status"] == "pending", "unexpected admission status");
        }
    }
    Ok(reply["event"]["createdAt"]
        .as_u64()
        .filter(|_| confirmed)
        .map(|at| (position, at)))
}

impl VercelWorld {
    pub(super) fn create(
        &self,
        id: &str,
        meta: &Value,
        payload: &[u8],
        expect: Expect,
    ) -> Result<(u64, u64)> {
        let op = meta["eventType"].as_str().context("missing event type")?;
        let mut head = Encoder::new(Vec::new());
        cbor::metadata(&mut head, meta, 0)?;
        let head = head.into_writer();
        ensure!(
            head.len() <= MAX_METADATA && payload.len() <= MAX_BYTES + 64,
            "oversized Vercel event"
        );
        let mut frame = Vec::with_capacity(8 + head.len() + payload.len());
        frame.extend_from_slice(&(head.len() as u32).to_be_bytes());
        frame.extend_from_slice(&head);
        frame.extend_from_slice(&(payload.len() as u32).to_be_bytes());
        frame.extend_from_slice(payload);
        let mut url = self.client.endpoint(&["v5", "runs", id, "events", op]);
        if matches!(expect, Expect::ResolvedHook) {
            ensure!(op == "hook_received", "expected a hook receipt");
            url.path_segments_mut().expect("HTTP URL").push("resolved");
        }
        let unknown = || WriteError::new(id, op, "outcome-unknown", None);
        let mut res = self
            .client
            .post(&url, "application/octet-stream", &[], &frame)
            .map_err(|_| unknown())?;
        if !res.status().is_success() {
            return Err(WriteError::response(id, op, &mut res).into());
        }
        let raw =
            small_body(&mut res, (2 * MAX_BYTES + MAX_METADATA) as u64).map_err(|_| unknown())?;
        confirmed(&raw, id, meta, expect)
            .map_err(|_| unknown())?
            .ok_or_else(|| WriteError::new(id, op, "reload-required", None).into())
    }
}

impl World for VercelWorld {
    fn load_for_write(&mut self, id: &str, key: Option<&[u8; 32]>) -> Result<(Snapshot, SdkCodec)> {
        self.deployment()?;
        let codec = SdkCodec::new(key);
        let (snapshot, resolved) = self.load(id, None, &codec, true)?;
        Ok((snapshot, resolved.unwrap_or(codec)))
    }
    fn manual_begin(&self) -> bool {
        true
    }
    fn event_limit(&self, _: &Value) -> Option<u64> {
        self.event_limit
    }
    fn append(&mut self, fence: &Fence, write: &Write<'_>) -> Result<()> {
        self.write_event(fence, write, None, None).map(|_| ())
    }
}

impl VercelWorld {
    pub(super) fn event_meta(
        &self,
        fence: &Fence,
        write: &Write<'_>,
        owner: Option<&str>,
    ) -> Result<Value> {
        ensure!(
            self.deployment()? == fence.deployment,
            "wrong Vercel deployment"
        );
        let mut meta = write.metadata(&fence.name);
        match write.change {
            Change::Begin => {
                meta = json!({"skipPreload":true,"executorSpecVersion":fence.version,
                    "workflowName":fence.name,"deploymentId":fence.deployment});
            }
            Change::Start { .. }
            | Change::Finish { .. }
            | Change::Reject { .. }
            | Change::Complete
            | Change::Fail => {}
            Change::Restart { .. }
            | Change::BackgroundStart { .. }
            | Change::RetryStart { .. }
            | Change::Arm { .. }
            | Change::Elapsed { .. }
                if owner.is_some() => {}
            Change::Register { token, .. } if owner.is_some() => {
                meta = json!({"hookToken":token,"hookIsWebhook":false});
            }
            Change::Retry { .. } if owner.is_some() => {
                if write.in_band {
                    meta["creatorMessageId"] = json!(owner);
                }
            }
            Change::Receipt {
                token, resume_id, ..
            } => {
                meta = json!({"hookToken":token,"workflowName":fence.name,"resumeId":resume_id,
                    "resumePayloadDigest":write.digest()});
            }
            _ => bail!("unsupported Vercel handoff action"),
        }
        meta["eventType"] = write.event_type().into();
        meta["specVersion"] = write.version.into();
        meta["remoteRefBehavior"] = if matches!(write.change, Change::Begin) {
            "resolve"
        } else {
            "lazy"
        }
        .into();
        meta["occurredAt"] = write.at.into();
        meta["inBand"] = write.in_band.into();
        if write.in_band {
            meta["expectedSeqInBand"] = fence.cursor.seq_in_band.into();
            meta["maxSlot"] = fence.cursor.seq.into();
        }
        if let Some(id) = write.correlation() {
            meta["correlationId"] = id.into();
        }
        Ok(meta)
    }

    pub(super) fn write_event(
        &self,
        fence: &Fence,
        write: &Write<'_>,
        owner: Option<&str>,
        receipts: Option<&mut Receipts<'_>>,
    ) -> Result<u64> {
        let meta = self.event_meta(fence, write, owner)?;
        let (slot, at) = self.create(
            &fence.run,
            &meta,
            write.frame.as_deref().unwrap_or_default(),
            Expect::New {
                slot: write.next.seq,
                max_gap: receipts.as_ref().map_or(0, |r| r.capacity()),
            },
        )?;
        if slot != write.next.seq {
            // A lazy mutation reply can omit the intervening payloads.
            // Authenticate the resolved log before advancing the guest.
            let receipts = receipts.context("unexpected displaced write")?;
            let (mut records, position) =
                self.clone()
                    .read_range(&fence.run, fence.cursor.seq, Some(slot), true)?;
            ensure!(
                position.seq_in_band == write.next.seq_in_band,
                "stale SDK outcome snapshot"
            );
            let result = records.pop().context("missing committed outcome")?;
            for record in records {
                receipts.push(fence, record)?;
            }
            receipts.verify_result(fence, write, at, result)?;
        }
        Ok(at)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_lifecycle_receipts_can_supply_the_implicit_run_correlation() {
        let id = "wrun_1";
        let check = |kind: &str, correlation: &str| {
            let meta = json!({"eventType":kind,"specVersion":9});
            let mut out = Encoder::new(Vec::new());
            cbor::metadata(
                &mut out,
                &json!({"event":{
                    "runId":id,"eventId":"evnt_00000000000000000000000003",
                    "eventType":kind,"createdAt":"2026-12-18T00:00:00Z",
                    "correlationId":correlation
                }}),
                0,
            )
            .unwrap();
            confirmed(
                &out.into_writer(),
                id,
                &meta,
                Expect::New {
                    slot: 3,
                    max_gap: 0,
                },
            )
        };
        assert!(check("run_completed", id).unwrap().is_some());
        assert!(check("run_completed", "wrun_other").is_err());
        assert!(check("step_started", id).is_err());
    }

    #[test]
    fn confirm_only_the_new_slot_even_when_the_response_omits_allocated() {
        let meta = json!({"eventType":"step_started","correlationId":"step_1","specVersion":9,
            "ownerMessageId":"msg_1","stepName":"read","attempt":1});
        let event = json!({"runId":"wrun_1","eventId":"evnt_00000000000000000000000003",
            "createdAt":"2026-12-18T00:00:00Z","specVersion":9,"eventType":"step_started",
            "correlationId":"step_1","eventData":{"ownerMessageId":"msg_1","stepName":"read","attempt":1}});
        let check = |reply: Value, slot| {
            let mut out = Encoder::new(Vec::new());
            cbor::metadata(&mut out, &reply, 0).unwrap();
            confirmed(
                &out.into_writer(),
                "wrun_1",
                &meta,
                Expect::New { slot, max_gap: 0 },
            )
        };
        assert!(check(json!({"event":event}), 3).unwrap().is_some());
        assert!(check(json!({"event":event}), 4).unwrap().is_none());
        assert!(
            check(json!({"event":event,"hasMore":true}), 3)
                .unwrap()
                .is_none()
        );
        assert!(
            check(json!({"event":event,"allocated":2}), 3)
                .unwrap()
                .is_none()
        );
        let mut wrong = event;
        wrong["correlationId"] = "step_2".into();
        assert!(check(json!({"event":wrong}), 3).is_err());
    }
}

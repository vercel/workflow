//! A narrow first-delivery fast path for explicitly replay-safe serial
//! steps. Project only adjacent start/outcome pairs. An intervening writer,
//! changed clock or incomplete result invalidates the entire projection.
use crate::{VercelWorld, WriteError, frames::normalize_date, http::small_body, write::select};
use anyhow::{Context, Result, ensure};
use minicbor::{Decoder, Encoder};
use std::thread::{self, JoinHandle};
use workflow_sdk_core::spec9::{ahead::paired_slots, startup};
use workflow_sdk_world::{
    cbor,
    handoff::{Change, Cursor, Fence, Write},
};

#[derive(Default)]
pub(crate) struct Batch {
    plan: startup::Plan,
    step: String,
    depth: usize,
    run: String,
    base: Option<Cursor>,
    data: Vec<u8>,
    expected: Vec<Expected>,
    started: bool,
    pending: StartBarrier,
}

/// Own the start request until the first durable boundary. Never leave an
/// orphaned POST racing a retry, including during a guest unwind.
#[derive(Default)]
struct StartBarrier(Option<JoinHandle<Result<()>>>);

impl Drop for StartBarrier {
    fn drop(&mut self) {
        if let Some(worker) = self.0.take() {
            let _ = worker.join();
        }
    }
}

struct Expected {
    kind: &'static str,
    id: String,
    at: u64,
    slot: u64,
}

impl Batch {
    pub fn new(registration: Option<(String, usize)>, plan: startup::Plan) -> Self {
        let (step, depth) = registration.unwrap_or_default();
        Self {
            plan,
            step,
            depth,
            ..Self::default()
        }
    }

    pub fn active(&self) -> bool {
        self.pending.0.is_some() || (self.plan.first_prefix && self.depth > 0)
    }

    pub fn full(&self) -> bool {
        self.expected.len() >= paired_slots(self.depth)
    }

    pub fn stage(&mut self, fence: &Fence, write: &Write<'_>) -> Result<bool> {
        if self.pending.0.as_ref().is_some_and(JoinHandle::is_finished) {
            self.confirm_start()?;
        }
        if !self.started || !write.in_band || fence.cursor.seq != fence.cursor.seq_in_band {
            return Ok(false);
        }
        let id = match write.change {
            Change::Start { id, name, .. } => {
                let boundary = startup::inline(startup::Boundary {
                    optimistic: self.plan.optimistic,
                    optimistic_disabled: self.depth == 0,
                    exposed: false,
                    may_inline: true,
                    steps: 1,
                    inline: 1,
                    inline_replay_safe: self.depth > 0 && name == self.step,
                    failures: 0,
                    waits: 0,
                    batch_available: self.expected.len().is_multiple_of(2),
                });
                if boundary.creation != startup::Creation::Batch {
                    return Ok(false);
                }
                id
            }
            Change::Finish {
                id,
                name,
                attempt: 1,
            } if name == self.step
                && self
                    .expected
                    .last()
                    .is_some_and(|e| e.kind == "step_started" && e.id == id) =>
            {
                id
            }
            _ => return Ok(false),
        };
        let payload = write.frame.as_deref().context("missing step frame")?;
        if self.data.len() + payload.len() + 1024 > 512 * 1024 {
            return Ok(false);
        }
        let base = *self.base.get_or_insert(fence.cursor);
        if self.expected.is_empty() {
            self.run.clone_from(&fence.run);
        }
        ensure!(
            self.run == fence.run && write.next.seq == base.seq + self.expected.len() as u64 + 1,
            "non-contiguous speculative step"
        );
        let mut meta = write.metadata(&fence.name);
        meta["eventType"] = write.event_type().into();
        meta["specVersion"] = write.version.into();
        meta["remoteRefBehavior"] = "lazy".into();
        meta["occurredAt"] = write.at.into();
        meta["inBand"] = true.into();
        meta["expectedSeqInBand"] = base.seq_in_band.into();
        meta["maxSlot"] = base.seq.into();
        meta["correlationId"] = id.into();
        let mut encoder = Encoder::new(Vec::new());
        cbor::metadata(&mut encoder, &meta, 0)?;
        let header = encoder.into_writer();
        if header.len() > 1024 {
            return Ok(false);
        }
        self.data
            .extend_from_slice(&(header.len() as u32).to_be_bytes());
        self.data.extend_from_slice(&header);
        self.data
            .extend_from_slice(&(payload.len() as u32).to_be_bytes());
        self.data.extend_from_slice(payload);
        self.expected.push(Expected {
            kind: write.event_type(),
            id: id.into(),
            at: write.at,
            slot: write.next.seq,
        });
        Ok(true)
    }

    pub fn begin(&mut self) {
        self.started = true;
    }

    pub fn start_async(
        &mut self,
        world: &VercelWorld,
        fence: &Fence,
        write: &Write<'_>,
    ) -> Result<()> {
        let slot = self
            .plan
            .projected_start_slot
            .context("missing projected start slot")?;
        ensure!(
            self.plan.start == startup::Start::Overlap
                && !self.started
                && matches!(write.change, Change::Begin)
                && write.in_band
                && fence.cursor.seq == 1
                && fence.cursor.seq_in_band == 1
                && write.next.seq == slot
                && write.next.seq_in_band == slot,
            "expected a fresh projected start"
        );
        let meta = world.event_meta(fence, write, None)?;
        let world = world.clone();
        let run = fence.run.clone();
        let projected = write.at;
        self.pending.0 = Some(thread::Builder::new().spawn(move || {
            let (_, actual) = world.create(
                &run,
                &meta,
                &[],
                crate::write::Expect::New { slot, max_gap: 0 },
            )?;
            startup::confirm_clock(projected, actual)?;
            Ok(())
        })?);
        self.begin();
        Ok(())
    }

    pub fn confirm_start(&mut self) -> Result<()> {
        if let Some(worker) = self.pending.0.take() {
            worker
                .join()
                .map_err(|_| anyhow::anyhow!("run start worker panicked"))??;
        }
        Ok(())
    }

    pub fn flush(&mut self, world: &VercelWorld) -> Result<()> {
        ensure!(self.pending.0.is_none(), "unconfirmed run start");
        if self.expected.is_empty() {
            return Ok(());
        }
        let url = world
            .client
            .endpoint(&["v5", "runs", &self.run, "events", "batch"]);
        let mut response = world
            .client
            .post(&url, "application/octet-stream", &[], &self.data)?;
        if !response.status().is_success() {
            return Err(WriteError::response(&self.run, "batch", &mut response).into());
        }
        let bytes = small_body(&mut response, 4 * 1024 * 1024)?;
        self.verify(&bytes)?;
        self.data.clear();
        self.expected.clear();
        self.base = None;
        Ok(())
    }

    fn verify(&self, bytes: &[u8]) -> Result<()> {
        let mut input = Decoder::new(bytes);
        let mut reply = select(
            &mut input,
            &["results", "hasMore", "reportIncomplete", "allocated"],
        )?;
        ensure!(
            input.position() == bytes.len()
                && reply
                    .get("allocated")
                    .is_none_or(|n| n == self.expected.len() as u64)
                && reply.get("hasMore").is_none_or(|v| v == false)
                && reply.get("reportIncomplete").is_none_or(|v| v == false),
            "incomplete run-ahead allocation"
        );
        let results = reply["results"]
            .as_array_mut()
            .context("missing batch results")?;
        ensure!(
            results.len() == self.expected.len(),
            "incomplete run-ahead batch"
        );
        for (result, expected) in results.iter_mut().zip(&self.expected) {
            ensure!(result["status"] == 200, "refused run-ahead item");
            let event = &mut result["event"];
            ensure!(event.is_object(), "missing committed event");
            normalize_date(&mut event["createdAt"])?;
            ensure!(
                event["eventType"] == expected.kind
                    && event["correlationId"] == expected.id
                    && event["runId"] == self.run
                    && event["eventId"] == format!("evnt_{:026}", expected.slot)
                    && event["createdAt"] == expected.at
                    && event.get("specVersion").is_none_or(|v| v == 9)
                    && event["eventData"]
                        .get("stepName")
                        .is_none_or(|v| v == &self.step),
                "displaced run-ahead event"
            );
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::{Value, json};

    fn encoded(reply: &Value) -> Vec<u8> {
        let mut encoder = Encoder::new(Vec::new());
        let items = reply["results"].as_array().unwrap();
        encoder
            .map(2)
            .unwrap()
            .str("allocated")
            .unwrap()
            .u64(reply["allocated"].as_u64().unwrap())
            .unwrap()
            .str("results")
            .unwrap()
            .array(items.len() as u64)
            .unwrap();
        for item in items {
            cbor::metadata(&mut encoder, item, 0).unwrap();
        }
        encoder.into_writer()
    }

    #[test]
    fn a_partial_refused_displaced_or_reordered_batch_cannot_confirm_a_projection() {
        let mut batch = Batch::new(Some(("record".into(), 1)), startup::Plan::default());
        batch.run = "wrun_one".into();
        let mut results = Vec::new();
        for (kind, slot) in [("step_started", 3), ("step_completed", 4)] {
            batch.expected.push(Expected {
                kind,
                id: "step_one".into(),
                at: 1000,
                slot,
            });
            results.push(
                json!({"status":200,"event":{"eventType":kind,"eventId":format!("evnt_{slot:026}"),
                "createdAt":1000,"runId":"wrun_one","correlationId":"step_one","specVersion":9}}),
            );
        }
        let ok = json!({"results":results,"allocated":2});
        batch.verify(&encoded(&ok)).unwrap();
        for (pointer, value) in [
            ("/allocated", json!(1)),
            ("/results/1/status", json!(409)),
            ("/results/0/event/createdAt", json!(1001)),
            ("/results/0/event/runId", json!("wrun_other")),
            ("/results/1/event/eventId", json!(format!("evnt_{:026}", 5))),
            ("/results/0/event/correlationId", json!("step_other")),
        ] {
            let mut bad = ok.clone();
            *bad.pointer_mut(pointer).unwrap() = value;
            assert!(batch.verify(&encoded(&bad)).is_err(), "{pointer}");
        }
        let mut bad = ok;
        bad["results"].as_array_mut().unwrap().reverse();
        assert!(batch.verify(&encoded(&bad)).is_err());
        bad["results"].as_array_mut().unwrap().pop();
        assert!(batch.verify(&encoded(&bad)).is_err());
    }
}

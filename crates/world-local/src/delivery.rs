//! Cold and incremental deliveries. The read transaction ends before control reaches
//! the guest. The write transaction rechecks the full snapshot position.
use std::{
    collections::{BTreeMap, BTreeSet, btree_map::Entry},
    sync::Arc,
};

use anyhow::{Context, Result, bail, ensure};
use serde::{Deserialize, Serialize};
use workflow_sdk_core::{Effect, Input, Job, Record, Terminal, Turn};

use crate::{Cursor, LocalWorld, Payload, Run, codec, log, now};
use workflow_sdk_payload::Shape;

#[cfg(test)]
mod tests;

/// The host selects the order and grouping of the live turn. A hook value
/// must come from a durable receipt, never from a second copy in the request.
#[derive(Deserialize)]
#[serde(untagged, deny_unknown_fields)]
pub enum Dispatch {
    Receipt { receipt: u32 },
    Job(Job<Payload>),
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Delivery {
    pub run_id: String,
    pub workflow_name: String,
    pub expected_seq: Option<u64>,
    #[serde(default)]
    pub jobs: Vec<Dispatch>,
}

/// Neither the snapshot nor this continuation needs a wire representation.
pub struct Prepared {
    pub argument: Payload,
    pub message: Input<Payload>,
    pub fence: Fence,
}

/// This state belongs to one live engine/guest pair. It cannot be cloned or
/// deserialized, and contains neither replay history nor completed steps.
pub struct Retained {
    generation: Arc<()>,
    // The exact envelope authenticated at cold load. Compare it on the same
    // codec generation instead of repeatedly decrypting the workflow argument.
    envelope: serde_json::Value,
    run_id: String,
    workflow_name: String,
    cursor: Cursor,
    latest: u64,
    hooks: BTreeSet<u32>,
    receipts: BTreeMap<u32, Payload>,
}

pub struct Fence {
    state: Retained,
    turn: Turn<Payload>,
}

#[derive(Serialize)]
pub struct Committed {
    pub cursor: Cursor,
    pub effects: Vec<Effect<Payload>>,
    pub result: Option<Payload>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub terminal: Option<Terminal>,
}

impl LocalWorld {
    pub fn prepare(&mut self, delivery: Delivery) -> Result<Prepared> {
        let (state, envelope) = self.snapshot(&delivery.run_id)?;
        ensure!(
            state.workflow_name == delivery.workflow_name,
            "workflow name mismatch"
        );
        ensure!(
            matches!(state.status.as_str(), "pending" | "running"),
            "run already ended"
        );
        if let Some(expected) = delivery.expected_seq {
            ensure!(expected == state.seq, "stale log position; reload the run");
        }
        let mut receipts = BTreeMap::new();
        for job in state.receipts {
            let Job::Hook { id, value } = job else {
                bail!("invalid durable receipt")
            };
            ensure!(
                receipts.insert(id, value).is_none(),
                "duplicate durable receipt"
            );
        }
        let hooks = state
            .pending
            .into_iter()
            .filter_map(|effect| match effect {
                Effect::Listen { id, .. } => Some(id),
                _ => None,
            })
            .collect();
        let retained = Retained {
            generation: self.generation.clone(),
            envelope,
            run_id: state.run_id,
            workflow_name: state.workflow_name,
            cursor: Cursor {
                seq: state.seq,
                seq_in_band: state.seq_in_band,
            },
            latest: state.now_ms,
            hooks,
            receipts,
        };
        let (message, fence) =
            retained.turn(delivery.jobs, state.history, state.status == "pending")?;
        Ok(Prepared {
            argument: state.input,
            message,
            fence,
        })
    }
}

impl Retained {
    pub(super) fn check_run(&self, run: &Run) -> Result<()> {
        ensure!(
            run.name == self.workflow_name
                && run.doc["input"] == self.envelope
                && run.cursor.seq_in_band == self.cursor.seq_in_band
                && run.cursor.seq >= self.cursor.seq,
            "stale retained session; reload the run"
        );
        Ok(())
    }

    fn check_world(&self, world: &LocalWorld) -> Result<()> {
        ensure!(
            Arc::ptr_eq(&self.generation, &world.generation),
            "world or codec changed; reload the run"
        );
        Ok(())
    }

    /// Only out-of-band receipts may arrive between our own commits. A
    /// competing decision cannot be skipped or replayed on an advanced guest.
    pub fn prepare(
        mut self,
        world: &mut LocalWorld,
        delivery: Delivery,
    ) -> Result<(Input<Payload>, Fence)> {
        self.check_world(world)?;
        ensure!(
            delivery.run_id == self.run_id && delivery.workflow_name == self.workflow_name,
            "retained run mismatch"
        );
        let tx = world.db.transaction()?;
        let run = Run::get(&tx, &self.run_id, &world.codec)?;
        run.active()?;
        self.check_run(&run)?;
        if let Some(expected) = delivery.expected_seq {
            ensure!(
                expected == run.cursor.seq,
                "stale log position; reload the run"
            );
        }
        log::tail(&tx, &run, self.cursor.seq, |event| {
            ensure!(
                event["eventType"] == "hook_received" && event["coreTurn"] != true,
                "unexpected event on retained session; reload the run"
            );
            let id = log::operation(event)?;
            ensure!(self.hooks.contains(&id), "receipt for inactive hook");
            self.latest = self.latest.max(codec::millis(&event["createdAt"])?);
            if let Entry::Vacant(slot) = self.receipts.entry(id) {
                slot.insert(codec::decode(
                    &world.codec,
                    &event["eventData"]["payload"],
                    Shape::Value,
                )?);
            }
            Ok(())
        })?;
        tx.commit()?;
        self.cursor = run.cursor;
        self.latest = self.latest.max(now()?);
        self.turn(delivery.jobs, vec![], false)
    }

    fn turn(
        mut self,
        sources: Vec<Dispatch>,
        history: Vec<Record<Payload>>,
        pending: bool,
    ) -> Result<(Input<Payload>, Fence)> {
        let mut jobs = Vec::with_capacity(sources.len());
        for source in sources {
            jobs.push(match source {
                Dispatch::Receipt { receipt: id } => Job::Hook {
                    id,
                    value: self
                        .receipts
                        .remove(&id)
                        .context("missing or already selected hook receipt")?,
                },
                Dispatch::Job(Job::Hook { .. }) => bail!("select a durable hook receipt by ID"),
                Dispatch::Job(job) => job,
            });
        }
        if pending {
            ensure!(
                jobs.is_empty() || matches!(jobs.as_slice(), [Job::Cancel {}]),
                "unexpected first turn"
            );
        } else {
            ensure!(!jobs.is_empty(), "empty resume");
        }
        let turn = Turn {
            now_ms: self.latest,
            jobs,
        };
        Ok((
            Input::Deliver {
                history,
                turn: turn.clone(),
            },
            Fence { state: self, turn },
        ))
    }
}

impl Fence {
    /// Consume the fence once. Effects can be dispatched only after this
    /// returns successfully; a conflict requires a fresh guest and snapshot.
    pub fn commit(self, world: &mut LocalWorld, record: Record<Payload>) -> Result<Committed> {
        self.commit_retained(world, record)
            .map(|(outcome, _)| outcome)
    }

    /// Advance the resumable cursor only after the complete decision is durable.
    /// On conflict or terminal outcome no continuation is returned.
    pub fn commit_retained(
        self,
        world: &mut LocalWorld,
        record: Record<Payload>,
    ) -> Result<(Committed, Option<Retained>)> {
        let mut next = self.state;
        next.check_world(world)?;
        // The exact receipt values were verified by preparation. The full
        // sequence fence protects them until the write transaction commits.
        ensure!(
            self.turn == record.turn,
            "decision does not match prepared turn"
        );
        let (cursor, _) =
            world.commit_inner(&next.run_id, next.cursor.seq, &record, Some(&next), false)?;
        next.cursor = cursor;
        next.latest = record.turn.now_ms;
        for job in &record.turn.jobs {
            if let Job::Hook { id, .. } = job {
                next.hooks.remove(id);
            }
        }
        for effect in &record.effects {
            if let Effect::Listen { id, .. } = effect {
                next.hooks.insert(*id);
            }
        }
        let active = record.result.is_none() && record.terminal.is_none();
        Ok((
            Committed {
                cursor,
                effects: record.effects,
                result: record.result,
                terminal: record.terminal,
            },
            active.then_some(next),
        ))
    }
}

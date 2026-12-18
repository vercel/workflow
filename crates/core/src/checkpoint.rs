//! Optional scheduler half of a checkpoint. The host binds it to a guest
//! continuation, build and committed log position before making it reusable.
use super::{Engine, Error, Pending, Phase};

const VERSION: u8 = 1;

/// Opaque to guests. No VM pointers, transient reply handles or history.
/// Payloads must be owned values or references restored by the same adapter.
#[derive(Clone, Debug)]
#[cfg_attr(feature = "serde", derive(serde::Serialize, serde::Deserialize))]
pub struct Checkpoint<P> {
    version: u8,
    turns: usize,
    now_ms: u64,
    next_id: u32,
    pending: Vec<(u32, Pending<P>)>,
}

impl<P: Clone> Engine<P> {
    /// Capture only at a blocked decision boundary. The host must confirm
    /// persistence of that decision before publishing either half.
    pub fn checkpoint(&self) -> Option<Checkpoint<P>> {
        if !matches!(self.phase, Phase::Idle) || self.turn_index == 0 {
            return None;
        }
        let mut pending: Vec<_> = self
            .pending
            .iter()
            .map(|(&id, op)| (id, op.clone()))
            .collect();
        pending.sort_unstable_by_key(|(id, _)| *id);
        Some(Checkpoint {
            version: VERSION,
            turns: self.turn_index,
            now_ms: self.now_ms,
            next_id: self.next_id,
            pending,
        })
    }
}

impl<P> Checkpoint<P> {
    pub fn turns(&self) -> usize {
        self.turns
    }

    /// Only restore trusted, integrity-checked checkpoints. Structural checks
    /// here cannot verify that a guest frame or log prefix belongs to this run.
    pub fn restore(self) -> Result<Engine<P>, Error> {
        let invalid = Error {
            turn_index: self.turns,
            reason: "invalid scheduler checkpoint",
        };
        if self.version != VERSION
            || self.turns == 0
            || self.turns == usize::MAX
            || self.pending.is_empty()
        {
            return Err(invalid);
        }
        let mut previous = None;
        for (id, operation) in &self.pending {
            if *id >= self.next_id || previous.is_some_and(|prev| prev >= *id) {
                return Err(invalid);
            }
            previous = Some(*id);
            let valid = match operation {
                Pending::Attempt { step, attempt } => {
                    *attempt > 0 && *attempt - 1 <= step.max_retries
                }
                Pending::Backoff { step, attempt, .. } => {
                    *attempt > 1 && *attempt - 1 <= step.max_retries
                }
                _ => true,
            };
            if !valid {
                return Err(invalid);
            }
        }
        Ok(Engine {
            phase: Phase::Idle,
            turn_index: self.turns,
            now_ms: self.now_ms,
            next_id: self.next_id,
            pending: self.pending.into_iter().collect(),
            history: Default::default(),
            live: None,
        })
    }
}

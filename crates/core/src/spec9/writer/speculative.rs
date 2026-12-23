//! A run-ahead group can contain dependent decisions. A World's outcome
//! barrier is what makes it safe to put them behind an unconfirmed outcome.
use super::{Key, MAX_SLOT, batch};
use std::collections::HashSet;

const MAX_AHEAD: usize = 16;

#[derive(Debug)]
#[cfg_attr(
    feature = "serde",
    derive(serde::Deserialize),
    serde(rename_all = "camelCase")
)]
pub struct Stamp {
    pub occurred_at: u64,
    pub consumed_through: Option<u64>,
}
#[derive(Debug)]
#[cfg_attr(
    feature = "serde",
    derive(serde::Deserialize),
    serde(rename_all = "camelCase")
)]
pub struct Item {
    pub key: Key,
    pub payload_bytes: u64,
    pub stamp: Stamp,
}
#[derive(Debug)]
#[cfg_attr(feature = "serde", derive(serde::Deserialize))]
pub struct Receipt {
    pub key: Key,
    pub slot: u64,
    pub stamp: Stamp,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[cfg_attr(
    feature = "serde",
    derive(serde::Serialize),
    serde(rename_all = "camelCase")
)]
pub enum Stop {
    Refused,
    Duplicate,
    Time,
    Mark,
}

type Confirmation = (batch::Settlement, Option<(usize, Stop)>);

pub(super) struct Group {
    pub keys: Vec<Key>,
    stamps: Vec<Stamp>,
    bytes: u64,
    pub event_count: Option<u64>,
}

pub(super) fn outcome(key: &Key) -> bool {
    matches!(key.event_type.as_str(), "step_completed" | "step_failed")
}

impl Group {
    pub fn new(items: Vec<Item>, event_count: Option<u64>) -> Result<Self, &'static str> {
        if items.is_empty() || items.len() > MAX_AHEAD {
            return Err("invalid speculative group size");
        }
        let mut ids = HashSet::new();
        let mut bytes = 0u64;
        for item in &items {
            let id = item
                .key
                .correlation_id
                .as_deref()
                .ok_or("missing speculative id")?;
            if id.is_empty()
                || !ids.insert(id)
                || !(item.key.event_type == "step_started"
                    || (items.len() == 1 && outcome(&item.key)))
            {
                return Err("expected inline starts or a single outcome");
            }
            bytes = bytes
                .saturating_add(item.payload_bytes)
                .saturating_add(batch::METADATA_BYTES);
        }
        if items.len() > 1 && bytes > batch::MAX_BYTES {
            return Err("oversized speculative group");
        }
        let (keys, stamps) = items.into_iter().map(|item| (item.key, item.stamp)).unzip();
        Ok(Self {
            keys,
            stamps,
            bytes,
            event_count,
        })
    }

    // Seal at a completed step, never between a claim and its outcome
    // just to meet the target. The independent hard limits still apply.
    fn at_target(&self, target: u64) -> bool {
        target > 0
            && self
                .bytes
                .saturating_sub(self.keys.len() as u64 * batch::METADATA_BYTES)
                >= target
            && self
                .keys
                .last()
                .is_some_and(|key| key.event_type == "step_completed")
            && self
                .keys
                .windows(2)
                .all(|pair| sequential(&pair[0], &pair[1]))
    }

    pub fn can_collect(&self, depth: usize, target: u64) -> bool {
        self.keys.len() < super::super::ahead::paired_slots(depth)
            && self.bytes <= batch::MAX_BYTES - batch::METADATA_BYTES
            && !self.at_target(target)
            && self.keys.iter().all(|k| k.event_type != "step_failed")
            && self
                .keys
                .windows(2)
                .all(|pair| sequential(&pair[0], &pair[1]))
    }

    pub fn fits(&self, other: &Self, depth: usize, target: u64) -> bool {
        if self.bytes.saturating_add(other.bytes) > batch::MAX_BYTES {
            return false;
        }
        if other.keys.len() == 1
            && other.keys[0].event_type == "step_started"
            && self.at_target(target)
        {
            return false;
        }
        let count = self.keys.len() + other.keys.len();
        if count <= MAX_AHEAD {
            return true;
        }
        // The small fan-out cap gets independent branches to the queue
        // sooner. A serial chain has no such branches. Keep its bounded
        // pairs together, including the next claim allowed beside them.
        if count > super::super::ahead::paired_slots(depth) + 1 || other.keys.len() != 1 {
            return false;
        }
        self.keys
            .windows(2)
            .all(|pair| sequential(&pair[0], &pair[1]))
            && sequential(self.keys.last().unwrap(), &other.keys[0])
    }

    pub fn join(&mut self, other: Self) {
        self.keys.extend(other.keys);
        self.stamps.extend(other.stamps);
        self.bytes += other.bytes;
    }

    pub fn check_marks(&self, last: u64, highest: u64) -> Result<(), &'static str> {
        let mut previous = last;
        for stamp in &self.stamps {
            if stamp.consumed_through.is_some() != self.stamps[0].consumed_through.is_some() {
                return Err("mixed speculative ordering modes");
            }
            if let Some(mark) = stamp.consumed_through {
                if mark < previous || mark > highest || mark > MAX_SLOT {
                    return Err("invalid speculative mark");
                }
                previous = mark;
            }
        }
        Ok(())
    }

    pub fn mark(&self) -> Option<u64> {
        self.stamps.last()?.consumed_through
    }

    /// Once a hazard is seen, discard speculative decisions but still
    /// report the facts of bodies whose starts are known to have committed.
    pub fn restrict(&mut self, committed: &[bool]) -> Result<Vec<usize>, &'static str> {
        if committed.len() != self.keys.len() {
            return Err("incomplete start evidence");
        }
        let mut keep = Vec::new();
        let old = std::mem::take(&mut self.keys)
            .into_iter()
            .zip(std::mem::take(&mut self.stamps));
        (self.keys, self.stamps) = old
            .enumerate()
            .filter_map(|(i, pair)| {
                if committed[i] && outcome(&pair.0) {
                    keep.push(i);
                    Some(pair)
                } else {
                    None
                }
            })
            .unzip();
        Ok(keep)
    }

    pub fn settle(
        &self,
        results: Vec<Option<Receipt>>,
        allocated: Option<u64>,
        known: u64,
        omit_payload_echo: bool,
    ) -> Result<Confirmation, &'static str> {
        if results.len() != self.keys.len() {
            return Err("missing speculative result");
        }
        let mut failed_outcome = false;
        let mut refused = HashSet::new();
        let mut stop = None;
        for (i, item) in results.iter().enumerate() {
            let key = &self.keys[i];
            let Some(receipt) = item else {
                failed_outcome |= outcome(key);
                refused.insert(&key.correlation_id);
                stop.get_or_insert((i, Stop::Refused));
                continue;
            };
            if failed_outcome || refused.contains(&key.correlation_id) {
                return Err("commit behind a refused dependency");
            }
            // A duplicate might name bytes from an earlier delivery.
            // Its metadata is not proof of the payload this host sent.
            if omit_payload_echo && receipt.slot <= known {
                // Invalidate the entire response before any member can
                // publish a reconstructed event, even on a partial refusal.
                stop = Some((i, Stop::Duplicate));
            }
            let expected = &self.stamps[i];
            if expected.occurred_at != receipt.stamp.occurred_at {
                stop.get_or_insert((i, Stop::Time));
            }
            if expected.consumed_through != receipt.stamp.consumed_through {
                stop.get_or_insert((i, Stop::Mark));
            }
        }
        let items = results
            .into_iter()
            .map(|r| {
                r.map(|receipt| batch::Receipt {
                    key: receipt.key,
                    slot: receipt.slot,
                })
            })
            .collect();
        Ok((batch::settle(&self.keys, items, allocated, known)?, stop))
    }
}

fn sequential(previous: &Key, next: &Key) -> bool {
    outcome(previous) != outcome(next)
        && (outcome(previous) || previous.correlation_id == next.correlation_id)
}

//! Timer chains for spec 9–11. Ownership depends on queue messages and durable
//! completions, not on which guest happened to observe a creation.
use std::collections::{HashMap, HashSet};

#[derive(Debug)]
#[cfg_attr(
    feature = "serde",
    derive(serde::Deserialize),
    serde(rename_all = "camelCase")
)]
pub struct Wait {
    pub id: String,
    pub creator: Option<String>,
    pub due: u64,
}

impl Wait {
    fn independent(&self) -> bool {
        self.id.starts_with("lock_") || self.id.starts_with("rate_")
    }
}

/// Select eligible wait IDs once per scan. A timer delivered early owns its
/// wait, but only a redelivery inherits the rest of the timer's chain.
pub fn owned_waits(
    waits: &[Wait],
    message: &str,
    completed: &[String],
    timer_for: Option<&str>,
    redelivery: bool,
) -> Vec<usize> {
    let completed: HashSet<_> = completed.iter().collect();
    let mut owned = HashSet::from([message]);
    for w in waits {
        if completed.contains(&w.id) || (redelivery && Some(w.id.as_str()) == timer_for) {
            if let Some(owner) = w.creator.as_deref() {
                owned.insert(owner);
            }
        }
    }
    waits
        .iter()
        .enumerate()
        .filter_map(|(i, w)| {
            (w.independent()
                || Some(w.id.as_str()) == timer_for
                || w.creator
                    .as_deref()
                    .is_some_and(|owner| owned.contains(owner)))
            .then_some(i)
        })
        .collect()
}

/// Return indices so the host can keep its original wait records. The
/// earliest deadline wins, with ties resolved by creation order.
pub fn arm(waits: &[Wait], message: &str, timer_for: Option<&str>) -> Vec<usize> {
    let mut chains = HashMap::new();
    let mut earliest: Vec<usize> = Vec::new();
    let mut forced = None;
    for (i, w) in waits.iter().enumerate() {
        if Some(w.id.as_str()) == timer_for {
            forced = Some(i);
        }
        // The World decides the deadline after creation. Every delivery
        // can re-arm each reservation, even if the creator never returned.
        let owner = if w.independent() {
            (true, w.id.as_str())
        } else {
            (false, w.creator.as_deref().unwrap_or(message))
        };
        let index = chains.entry(owner).or_insert_with(|| {
            earliest.push(i);
            earliest.len() - 1
        });
        if w.due < waits[earliest[*index]].due {
            earliest[*index] = i;
        }
    }
    forced
        .into_iter()
        .chain(earliest.into_iter().filter(|i| Some(*i) != forced))
        .collect()
}

/// Arm successors before committing any of a group of completions. A crash
/// afterwards may coalesce the redelivery into an unrelated message.
pub fn before_completion(waits: &[Wait], completing: &[String]) -> Vec<usize> {
    let done: HashSet<_> = completing.iter().collect();
    let mut chains = HashMap::new();
    let mut next: HashMap<&String, usize> = HashMap::new();
    for (i, w) in waits.iter().enumerate() {
        let Some(creator) = &w.creator else { continue };
        if done.contains(&w.id) {
            chains.insert(&w.id, creator);
        } else {
            let first = next.entry(creator).or_insert(i);
            if w.due < waits[*first].due {
                *first = i;
            }
        }
    }
    completing
        .iter()
        .filter_map(|id| next.remove(chains.get(id)?))
        .collect()
}

/// Reserve the entire group before starting asynchronous sends. A failed
/// send releases only its own claim; successful siblings remain covered.
#[derive(Default)]
pub struct Claims(HashSet<String>);

impl Claims {
    pub fn reserve(&mut self, ids: Vec<String>) -> Vec<usize> {
        ids.into_iter()
            .enumerate()
            .filter_map(|(i, id)| self.0.insert(id).then_some(i))
            .collect()
    }

    pub fn release(&mut self, id: &str) -> bool {
        self.0.remove(id)
    }
}

#[derive(Debug)]
#[cfg_attr(
    feature = "serde",
    derive(serde::Deserialize),
    serde(rename_all = "camelCase")
)]
pub struct Timer {
    pub id: String,
    pub due: u64,
    pub now: u64,
    pub max_seconds: u32,
    /// An intermediate hop keeps its attempt; an early final hop spends it.
    pub after_hop: Option<u64>,
    pub attempt: u32,
    pub rearm: bool,
    pub near_due: bool,
    pub may_hold_coalesced: bool,
    #[cfg_attr(feature = "serde", serde(default))]
    pub rate_window_ms: u64,
}

#[derive(Debug, PartialEq, Eq)]
#[cfg_attr(
    feature = "serde",
    derive(serde::Serialize),
    serde(rename_all = "camelCase")
)]
pub struct Hop {
    pub delay_seconds: u64,
    pub hop_at_ms: u64,
    pub idempotency_key: String,
    pub attempt: u32,
    pub intermediate: bool,
    pub near_due: bool,
}

impl Timer {
    pub fn plan(&self) -> Result<Hop, &'static str> {
        let max = u64::from(self.max_seconds) * 1000;
        if max == 0 || self.id.is_empty() {
            return Err("invalid timer");
        }
        let lock = self.id.starts_with("lock_");
        let attempt = if lock {
            0
        } else {
            self.attempt
                .checked_add(u32::from(self.rearm))
                .ok_or("timer attempt overflow")?
        };
        // Anchor the grid on the deadline, so independent senders choose the
        // same key. An early intermediate hop must not re-issue its own key.
        let remaining = self.due.saturating_sub(self.now);
        let mut hop = self.due - remaining.saturating_sub(1) / max * max;
        if let Some(previous) = self.after_hop {
            hop = hop.max(previous.saturating_add(max).min(self.due));
        }
        let intermediate = hop < self.due;
        let near_due =
            !lock && (self.near_due || (self.may_hold_coalesced && !intermediate && attempt == 0));
        let delay_ms =
            if !intermediate && self.id.starts_with("rate_") && remaining > self.rate_window_ms {
                remaining - self.rate_window_ms
            } else {
                hop.saturating_sub(self.now)
            };
        let suffix = if near_due {
            format!("s{}", self.now / 1000)
        } else if attempt > 0 {
            format!("{hop}:a{attempt}")
        } else {
            hop.to_string()
        };
        Ok(Hop {
            delay_seconds: delay_ms.div_ceil(1000).min(self.max_seconds.into()),
            hop_at_ms: hop,
            attempt,
            intermediate,
            near_due,
            idempotency_key: format!("wait:{}:{}:{suffix}", self.id, self.due),
        })
    }
}

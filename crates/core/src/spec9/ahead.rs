//! Speculation is a delivery optimization. Its inputs are observations of
//! the host's in-flight work; none of them are guest-visible clock reads.
use super::writer::Key;
use std::collections::HashSet;

#[derive(Debug)]
#[cfg_attr(
    feature = "serde",
    derive(serde::Deserialize),
    serde(rename_all = "camelCase")
)]
pub struct Hook {
    pub id: String,
    pub system: bool,
    pub abort: bool,
    pub observed: Option<bool>,
    pub disposed: bool,
}

#[derive(Debug, Default)]
#[cfg_attr(
    feature = "serde",
    derive(serde::Serialize),
    serde(rename_all = "camelCase")
)]
pub struct Boundary {
    pub observed_hook_count: usize,
    pub unobserved_hook_count: usize,
    pub unknown_hook_count: usize,
    pub abort_signal_hook_count: usize,
    pub system_hook_count: usize,
    pub external_step_count: usize,
    pub wait_due: bool,
    pub speculative: bool,
    pub inert: bool,
    pub sensitive: Vec<String>,
}

/// A marked write is replayed at the boundary that consumed it. Without
/// that guarantee every potentially branch-changing writer must drain.
pub fn boundary(
    hooks: Vec<Hook>,
    external_step_count: usize,
    wait_due: bool,
    marked: bool,
) -> Boundary {
    let mut out = Boundary {
        wait_due,
        external_step_count,
        ..Boundary::default()
    };
    for hook in hooks {
        if hook.disposed {
            continue;
        }
        out.system_hook_count += usize::from(hook.system);
        if hook.abort {
            out.abort_signal_hook_count += 1;
        } else {
            match hook.observed {
                Some(true) => out.observed_hook_count += 1,
                None => out.unknown_hook_count += 1,
                Some(false) => {
                    out.unobserved_hook_count += 1;
                    continue;
                }
            }
        }
        if !marked {
            out.sensitive.push(hook.id);
        }
    }
    let quiet = external_step_count == 0
        && !wait_due
        && out.observed_hook_count + out.unknown_hook_count + out.abort_signal_hook_count == 0;
    out.inert = quiet || marked;
    out.speculative = marked && !quiet;
    out
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[cfg_attr(
    feature = "serde",
    derive(serde::Serialize),
    serde(rename_all = "camelCase")
)]
pub enum Hazard {
    Hook,
    Step,
    Wait,
}

pub fn hazard(key: &Key, own: bool, sensitive: bool, self_step: bool) -> Option<Hazard> {
    if own {
        return None;
    }
    match key.event_type.as_str() {
        "hook_received" | "hook_disposed" | "hook_conflict"
            if key.correlation_id.is_some() && sensitive =>
        {
            Some(Hazard::Hook)
        }
        "step_started" | "step_completed" | "step_failed" | "step_retrying"
            if key.correlation_id.is_none() || !self_step =>
        {
            Some(Hazard::Step)
        }
        "wait_completed" => Some(Hazard::Wait),
        _ => None,
    }
}

pub fn admits(key: &Key, sensitive: bool) -> bool {
    match key.event_type.as_str() {
        "hook_received" | "hook_disposed" | "hook_conflict" => {
            key.correlation_id.is_some() && !sensitive
        }
        "attr_set" | "noop" => true,
        _ => false,
    }
}

/// Maximum number of speculative inline outcomes. A sequential step can
/// occupy two physical slots (claim and outcome) but costs one depth slot.
pub const MAX_DEPTH: usize = 16;

pub fn paired_slots(depth: usize) -> usize {
    2 * depth.min(MAX_DEPTH)
}

/// Count each unconfirmed step once even when it occupies several slots.
pub fn within_depth<'a>(depth: usize, ids: impl Iterator<Item = &'a str>) -> bool {
    depth > 0 && ids.collect::<HashSet<_>>().len() <= depth
}

pub fn placement(predicted: u64, held: u64, unconfirmed: &[u64]) -> Result<u64, &'static str> {
    let floor = unconfirmed.iter().copied().fold(held, u64::max);
    let slot = predicted.max(floor.saturating_add(1));
    if slot >= (1 << 53) {
        return Err("speculative slot overflow");
    }
    Ok(slot)
}

#[derive(Debug)]
#[cfg_attr(feature = "serde", derive(serde::Serialize))]
pub struct Fold {
    pub fold: Vec<usize>,
    pub displaced: bool,
    pub complete: bool,
}

/// The host looks up the unconfirmed copy at each physical slot. Exclude
/// echoes until confirmed. Stop at the first collision and pin the cursor.
pub fn fold_read(events: &[(Key, Option<Key>)]) -> Fold {
    let mut fold = Vec::with_capacity(events.len());
    let mut displaced = false;
    for (i, (seen, pending)) in events.iter().enumerate() {
        match pending {
            Some(own) if own != seen => {
                displaced = true;
                break;
            }
            Some(_) => {}
            None => fold.push(i),
        }
    }
    Fold {
        complete: fold.len() == events.len(),
        fold,
        displaced,
    }
}

#[derive(Debug, PartialEq, Eq)]
#[cfg_attr(
    feature = "serde",
    derive(serde::Serialize),
    serde(rename_all = "lowercase")
)]
pub enum Outcome {
    Fold,
    Committed,
    Displaced,
}

pub fn outcome(written_ahead: bool, unconfirmed: bool, slot_held: bool) -> Outcome {
    match (written_ahead, unconfirmed, slot_held) {
        (true, false, _) => Outcome::Committed,
        (true, true, true) => Outcome::Displaced,
        _ => Outcome::Fold,
    }
}

pub fn moved_down(aliases: &[(u64, u64)]) -> bool {
    aliases.iter().any(|(before, after)| after < before)
}

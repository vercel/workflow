//! First-delivery policy. No language, queue, clock or I/O dependencies.
//! A background start is a required write: subsequent writes must wait for
//! its receipt, even when replay and replay-safe bodies may run immediately.

pub const MAX_AGE_MS: u64 = 15_000;

/// The required start committed, but a projection using its requested
/// timestamp must be discarded. This is not a refusal or an unknown write.
#[derive(Debug)]
pub struct ChangedClock(());

impl std::fmt::Display for ChangedClock {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("changed run start clock; reload required")
    }
}

impl std::error::Error for ChangedClock {}

pub fn confirm_clock(projected: u64, stored: u64) -> Result<(), ChangedClock> {
    if projected == stored {
        Ok(())
    } else {
        Err(ChangedClock(()))
    }
}

/// Facts observed at delivery entry. An omitted age or delivery count
/// represents a queue that does not report it, as in the SDK protocol.
#[derive(Clone, Copy, Debug, Default)]
#[cfg_attr(
    feature = "serde",
    derive(serde::Deserialize),
    serde(rename_all = "camelCase")
)]
pub struct Delivery {
    pub turbo: Option<bool>,
    pub can_project: bool,
    pub has_input: bool,
    pub start_hook: bool,
    pub prefetched: bool,
    pub attempt: u32,
    pub delivery_count: Option<u32>,
    pub age_ms: Option<u64>,
    pub recovering: bool,
    pub step: bool,
    pub hook: bool,
    pub timer: bool,
    pub optimistic_disabled: bool,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
#[cfg_attr(
    feature = "serde",
    derive(serde::Serialize),
    serde(rename_all = "camelCase")
)]
pub enum Start {
    #[default]
    Load,
    /// The candidate may lose admission. Wait before activating anything.
    AdmitHook,
    /// Project the initial log while the required run_started is in flight.
    Overlap,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
#[cfg_attr(
    feature = "serde",
    derive(serde::Serialize),
    serde(rename_all = "camelCase")
)]
pub struct Plan {
    pub start: Start,
    /// If this slot is missing while the start is pending, join the start
    /// receipt first. Recheck the log before draining speculative writes.
    pub projected_start_slot: Option<u64>,
    pub age_admitted: bool,
    pub optimistic: bool,
    /// Independent of turbo. A host can await run_started and still batch
    /// replay-safe steps from the verified first prefix.
    pub first_prefix: bool,
}

pub fn plan(d: Delivery) -> Plan {
    let age_admitted = d.age_ms.is_none_or(|age| age <= MAX_AGE_MS);
    let first = d.has_input
        && d.attempt == 1
        && d.delivery_count.unwrap_or(1) == 1
        && !d.recovering
        && age_admitted
        && !d.step
        && !d.hook
        && !d.timer;
    let start = if !first || !d.can_project || d.turbo == Some(false) {
        Start::Load
    } else if d.start_hook {
        if d.prefetched {
            Start::Load
        } else {
            Start::AdmitHook
        }
    } else {
        Start::Overlap
    };
    Plan {
        start,
        projected_start_slot: (start == Start::Overlap).then_some(2),
        age_admitted,
        optimistic: start == Start::Overlap && !d.optimistic_disabled,
        first_prefix: first && !d.start_hook,
    }
}

/// The host supplies counts and step registration facts, not policy.
/// `exposed` means the suspension has an operation other than a step or
/// an attribute write. Such a boundary permanently ends turbo optimism.
#[derive(Clone, Copy, Debug)]
#[cfg_attr(
    feature = "serde",
    derive(serde::Deserialize),
    serde(rename_all = "camelCase")
)]
pub struct Boundary {
    pub optimistic: bool,
    pub optimistic_disabled: bool,
    pub exposed: bool,
    pub may_inline: bool,
    pub steps: usize,
    pub inline: usize,
    pub inline_replay_safe: bool,
    pub failures: usize,
    pub waits: usize,
    /// A separate bounded run-ahead window may admit a whole inline
    /// batch even outside turbo. The transport reports available capacity.
    pub batch_available: bool,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[cfg_attr(
    feature = "serde",
    derive(serde::Serialize),
    serde(rename_all = "camelCase")
)]
pub enum Creation {
    Await,
    Batch,
    Optimistic,
    FanOut,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[cfg_attr(
    feature = "serde",
    derive(serde::Serialize),
    serde(rename_all = "camelCase")
)]
pub struct InlinePlan {
    pub optimistic: bool,
    pub creation: Creation,
}

pub fn inline(b: Boundary) -> InlinePlan {
    let optimistic = b.optimistic && !b.optimistic_disabled && !b.exposed;
    let creation = if b.optimistic_disabled
        || !b.may_inline
        || b.inline == 0
        || b.inline > b.steps
        || !b.inline_replay_safe
        || b.failures != 0
        || b.waits != 0
    {
        Creation::Await
    } else if b.inline == b.steps && b.batch_available {
        Creation::Batch
    } else if !optimistic {
        Creation::Await
    } else if b.inline == b.steps {
        Creation::Optimistic
    } else {
        Creation::FanOut
    };
    InlinePlan {
        optimistic,
        creation,
    }
}

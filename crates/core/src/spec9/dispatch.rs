//! Host-side queue decisions. These use the delivery clock supplied by the
//! caller, never the deterministic workflow clock or the contents of a payload.
use std::collections::{BTreeMap, HashMap};

pub mod timers;

/// One hour inside the shortest spec 9 step-key deduplication window.
pub const RESEND_MAX_AGE_MS: u64 = 23 * 60 * 60 * 1000;
pub const MAX_INPUT_BYTES: u64 = 128 * 1024;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[cfg_attr(
    feature = "serde",
    derive(serde::Deserialize),
    serde(rename_all = "lowercase")
)]
pub enum Call {
    Step,
    Wait,
    Recorded,
    Unserializable,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[cfg_attr(
    feature = "serde",
    derive(serde::Serialize),
    serde(rename_all = "snake_case")
)]
pub enum Creation {
    StepStarted,
    StepCreated,
    WaitCreated,
    StepFailed,
}

/// Index into the host's prepared calls. Starts carry their creation. Waits
/// follow all steps, even when the guest issued the calls in another order.
pub fn creations(calls: &[Call], mut inline_slots: usize) -> Vec<(usize, Creation)> {
    let mut entries = Vec::with_capacity(calls.len());
    for (i, call) in calls.iter().enumerate() {
        if *call == Call::Step {
            let kind = if inline_slots > 0 {
                inline_slots -= 1;
                Creation::StepStarted
            } else {
                Creation::StepCreated
            };
            entries.push((i, kind));
        }
    }
    entries.extend(
        calls
            .iter()
            .enumerate()
            .filter(|(_, c)| **c == Call::Wait)
            .map(|(i, _)| (i, Creation::WaitCreated)),
    );
    // Failed projections spend no inline capacity. The host commits the
    // creation placeholder and failure after ordinary steps and waits.
    entries.extend(
        calls
            .iter()
            .enumerate()
            .filter(|(_, c)| **c == Call::Unserializable)
            .map(|(i, _)| (i, Creation::StepFailed)),
    );
    entries
}

/// Project only ownership metadata, in log order. The input and other
/// immutable creation fields stay at the host and are referenced by index.
#[derive(Debug)]
#[cfg_attr(
    feature = "serde",
    derive(serde::Deserialize),
    serde(rename_all = "camelCase")
)]
pub struct Row {
    pub id: String,
    pub at: Option<u64>,
    pub event: Event,
}

#[derive(Clone, Copy, Debug)]
#[cfg_attr(
    feature = "serde",
    derive(serde::Deserialize),
    serde(rename_all = "camelCase", rename_all_fields = "camelCase")
)]
pub enum Event {
    Created {
        inline: bool,
    },
    Started {
        inline: bool,
    },
    Retrying {
        stamped: bool,
        retry_after: Option<u64>,
    },
    LockAcquired {
        expires_at: u64,
    },
    LockReleased,
    Terminal,
    RunTerminal,
}

#[derive(Debug, Default, PartialEq, Eq)]
#[cfg_attr(
    feature = "serde",
    derive(serde::Serialize),
    serde(rename_all = "camelCase")
)]
pub struct Step {
    pub creation: usize,
    pub inline: bool,
    pub starts: u32,
    pub first_started_at: Option<u64>,
    pub last_started_at: Option<u64>,
    pub terminal: bool,
    pub runnable_inline: bool,
    pub last_is_retrying: bool,
    #[cfg_attr(feature = "serde", serde(skip))]
    retry: Option<(bool, Option<u64>)>,
}

impl Step {
    fn creation(row: &Row, creation: usize) -> Option<Self> {
        let inline = match row.event {
            Event::Created { inline } => inline,
            Event::Started { inline: true } => true,
            _ => return None,
        };
        Some(Self {
            creation,
            inline,
            runnable_inline: inline,
            ..Self::default()
        })
    }

    fn apply(&mut self, row: &Row) {
        if self.terminal {
            return;
        }
        match row.event {
            Event::Started { .. } => {
                self.starts += 1;
                self.first_started_at = self.first_started_at.or(row.at);
                self.last_started_at = row.at;
                self.last_is_retrying = false;
            }
            Event::Retrying { stamped, .. } => {
                // A retry transfers ownership permanently. A later start by
                // the background handler must not reopen the inline path.
                self.runnable_inline = false;
                self.last_is_retrying = true;
                self.retry = Some((stamped, row.at));
            }
            Event::Terminal => {
                self.terminal = true;
                self.runnable_inline = false;
            }
            _ => {}
        }
    }
}

pub fn steps(rows: &[Row]) -> Vec<Step> {
    let mut ids = HashMap::new();
    let mut out: Vec<Step> = Vec::new();
    for (i, row) in rows.iter().enumerate() {
        let id = row.id.as_str();
        let index = match ids.get(id) {
            Some(&index) => index,
            None => {
                let Some(step) = Step::creation(row, i) else {
                    continue;
                };
                let index = out.len();
                ids.insert(id, index);
                out.push(step);
                index
            }
        };
        out[index].apply(row);
    }
    out
}

/// One physical log view per delivery. The cursor counts projected rows,
/// not World slots. The host verifies the prefix and resets on replacement.
#[derive(Default)]
pub struct StepIndex {
    cursor: usize,
    ids: HashMap<String, usize>,
    open: BTreeMap<usize, Step>,
}

impl StepIndex {
    /// `None` replaces the entire view, including completion tombstones.
    /// Replaying a duplicate start must never reopen a finished step.
    pub fn update(
        &mut self,
        after: Option<usize>,
        rows: Vec<Row>,
    ) -> Result<impl Iterator<Item = &Step>, &'static str> {
        match after {
            None => *self = Self::default(),
            Some(n) if n != self.cursor => return Err("step projection cursor mismatch"),
            _ => {}
        }
        for row in rows {
            let index = self.cursor;
            self.cursor += 1;
            let creation = match self.ids.get(&row.id) {
                Some(&i) => i,
                None => {
                    let Some(mut step) = Step::creation(&row, index) else {
                        continue;
                    };
                    step.apply(&row);
                    self.ids.insert(row.id, index);
                    self.open.insert(index, step);
                    continue;
                }
            };
            if let Some(step) = self.open.get_mut(&creation) {
                step.apply(&row);
                if step.terminal {
                    self.open.remove(&creation);
                }
            }
        }
        Ok(self.open.values())
    }
}

#[derive(Debug, Default, PartialEq, Eq)]
#[cfg_attr(
    feature = "serde",
    derive(serde::Serialize),
    serde(rename_all = "camelCase")
)]
pub struct Resends {
    pub resend: Vec<String>,
    pub too_old: Vec<String>,
}

pub fn passes_resend_gate(delivery_count: Option<u32>, recovery: bool) -> bool {
    recovery || delivery_count != Some(1)
}

/// A missing queue is different from a lost send acknowledgment. Only the
/// former also loses the dedupe state and ownership of running attempts.
pub fn resends(rows: &[Row], delivery_count: Option<u32>, recovery: bool, now: u64) -> Resends {
    let mut out = Resends::default();
    if !passes_resend_gate(delivery_count, recovery) {
        return out;
    }
    for step in steps(rows) {
        if step.terminal {
            continue;
        }
        let creation = &rows[step.creation];
        if recovery {
            if !step.inline || step.retry.is_some() {
                out.resend.push(creation.id.clone());
            }
            continue;
        }
        let sent = if !step.inline && step.starts == 0 {
            creation.at
        } else if step.inline && step.last_is_retrying {
            let Some((true, at)) = step.retry else {
                continue;
            };
            at
        } else {
            continue;
        };
        if sent.is_some_and(|t| now.saturating_sub(t) < RESEND_MAX_AGE_MS) {
            out.resend.push(creation.id.clone());
        } else {
            out.too_old.push(creation.id.clone());
        }
    }
    out
}

#[derive(Debug)]
#[cfg_attr(
    feature = "serde",
    derive(serde::Deserialize),
    serde(rename_all = "camelCase")
)]
pub struct Message {
    pub id: String,
    pub name: String,
    pub input_bytes: Option<u64>,
    pub created_at: Option<u64>,
    pub attempt: Option<u32>,
    pub resent: bool,
    pub max_retries: u32,
    pub delay_seconds: Option<u64>,
}

#[derive(Debug, PartialEq, Eq)]
#[cfg_attr(
    feature = "serde",
    derive(serde::Serialize),
    serde(rename_all = "camelCase")
)]
pub struct Dispatch {
    pub idempotency_key: String,
    pub retention_seconds: u32,
    pub carry_input: bool,
    pub step_attempt: Option<u32>,
    pub step_created_at: Option<u64>,
    pub step_resent: bool,
    pub delay_seconds: Option<u64>,
}

pub fn retention_seconds(max_retries: u32) -> u32 {
    if max_retries == 0 { 86_400 } else { 7 * 86_400 }
}

pub const RETRY_EXPIRY_SLACK_SECONDS: u32 = 30 * 60;

pub fn retry_outlives_message(created_at: Option<u64>, retention: u32, retry_at: u64) -> bool {
    created_at.is_some_and(|start| {
        retry_at
            > start.saturating_add(
                u64::from(retention.saturating_sub(RETRY_EXPIRY_SLACK_SECONDS)) * 1000,
            )
    })
}

pub fn step_key(id: &str, name: &str) -> String {
    // SDK identity uses FNV-1a over UTF-16 code units, not UTF-8 bytes.
    let hash = name.encode_utf16().fold(0x811c9dc5u32, |h, c| {
        (h ^ u32::from(c)).wrapping_mul(0x01000193)
    });
    format!("{id}:{hash:08x}")
}

pub fn dispatch(message: Message) -> Dispatch {
    let attempt = message.attempt.filter(|n| *n > 1);
    Dispatch {
        idempotency_key: step_key(&message.id, &message.name),
        retention_seconds: retention_seconds(message.max_retries),
        carry_input: message
            .input_bytes
            .is_some_and(|len| len <= MAX_INPUT_BYTES),
        step_attempt: attempt,
        step_created_at: if attempt.is_none() {
            message.created_at
        } else {
            None
        },
        step_resent: message.resent,
        delay_seconds: message.delay_seconds.filter(|n| *n > 0),
    }
}

#[derive(Debug, PartialEq, Eq)]
#[cfg_attr(
    feature = "serde",
    derive(serde::Serialize),
    serde(
        tag = "action",
        rename_all = "camelCase",
        rename_all_fields = "camelCase"
    )
)]
pub enum Decision {
    Read,
    Ack {
        reason: &'static str,
    },
    Redeliver {
        reason: &'static str,
        timeout_seconds: u64,
    },
    Fail {
        reason: &'static str,
        attempt: u32,
        last_started_at: Option<u64>,
        #[cfg_attr(feature = "serde", serde(skip_serializing_if = "Option::is_none"))]
        lost_lock: Option<usize>,
    },
    Run {
        attempt: u32,
        first_started_at: Option<u64>,
    },
}

pub fn initial(delivery_count: Option<u32>, attempt: Option<u32>, resent: bool) -> Decision {
    if delivery_count == Some(1) && attempt.unwrap_or(1) == 1 && !resent {
        Decision::Run {
            attempt: 1,
            first_started_at: None,
        }
    } else {
        Decision::Read
    }
}

/// Decide a delivery against a fresh log, not the attempt hint on a stale
/// message. A crash after the start is an attempt even without an outcome.
pub fn delivery(rows: &[Row], id: &str, max_retries: u32, now: u64) -> Decision {
    let mut starts = 0;
    let mut first = None;
    let mut last = None;
    let mut due = None;
    let mut creation = None;
    let mut expired = HashMap::new();
    for (index, row) in rows.iter().enumerate() {
        match row.event {
            Event::LockAcquired { expires_at } => {
                if expires_at <= now {
                    expired.insert(row.id.as_str(), index);
                }
            }
            Event::LockReleased => {
                expired.remove(row.id.as_str());
            }
            Event::RunTerminal => {
                return Decision::Ack {
                    reason: "run-terminal",
                };
            }
            _ if row.id != id => continue,
            Event::Terminal => {
                return Decision::Ack {
                    reason: "step-terminal",
                };
            }
            Event::Started { inline } => {
                if inline {
                    creation.get_or_insert(index);
                }
                starts += 1;
                first = first.or(row.at);
                last = row.at;
                due = None;
            }
            Event::Retrying { retry_after, .. } => due = retry_after,
            Event::Created { .. } => {
                creation.get_or_insert(index);
            }
        }
    }
    if let Some(at) = due.filter(|t| *t > now) {
        return Decision::Redeliver {
            reason: "retry-after",
            timeout_seconds: (at - now).div_ceil(1000),
        };
    }
    let attempt = starts + 1;
    // A first attempt was already protected at scheduling time. A retry
    // cannot run under a now-expired slot held continuously since creation.
    let lost_lock = creation.and_then(|at| {
        expired
            .into_values()
            .filter(|i| *i < at && starts > 0)
            .min()
    });
    if lost_lock.is_some() || starts > max_retries {
        Decision::Fail {
            reason: if lost_lock.is_some() {
                "lock-lost"
            } else {
                "max-retries"
            },
            attempt,
            last_started_at: last,
            lost_lock,
        }
    } else {
        Decision::Run {
            attempt,
            first_started_at: first,
        }
    }
}

pub fn stalled(rows: &[Row], id: &str, now: u64, window: u64) -> bool {
    let since = now.saturating_sub(window);
    !rows.iter().filter(|row| row.id == id).any(|row| {
        let at = match row.event {
            Event::Created { .. } | Event::Started { .. } => row.at,
            Event::Retrying { retry_after, .. } => row.at.max(retry_after),
            _ => None,
        };
        at.is_some_and(|t| t >= since)
    })
}

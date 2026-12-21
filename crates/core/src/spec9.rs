//! Replay of the common spec 9–11 log. The host owns payload
//! hydration and supplies the first deterministic ULID. Guest replies, not
//! physical batches, tell us which operations were issued together.
pub mod ahead;
pub mod dispatch;
mod hooks;
mod identity;
pub use identity::first_ulid;
pub mod live;
mod order;
mod resources;
pub mod startup;
pub use resources::{Resource, ResourceResult};
pub mod writer;
use hooks::Inbox;
pub use hooks::{HookEnd, HookInterest, HookOptions, HookOwner, StartHook};
pub use order::consumption_order;

use super::{Activation, Effect, Engine, Job, Pending, Reply, Resolution, Turn};
#[cfg(feature = "serde")]
use serde::{Deserialize, Serialize};
use std::{
    collections::{BTreeMap, HashMap},
    fmt,
};

#[derive(Debug)]
#[cfg_attr(
    feature = "serde",
    derive(Serialize, Deserialize),
    serde(rename_all = "camelCase")
)]
pub struct History<P> {
    pub run_id: String,
    pub start_hook: Option<StartHook>,
    pub workflow_name: String,
    pub deployment_id: String,
    pub spec_version: u32,
    pub epoch: u64,
    pub first_ulid: String,
    pub clock: Clock,
    pub seq: u64,
    pub events: Vec<Event<P>>,
}

#[derive(Clone, Copy, Debug)]
#[cfg_attr(
    feature = "serde",
    derive(Serialize, Deserialize),
    serde(rename_all = "lowercase")
)]
pub enum Clock {
    Delivery,
    Read,
}

#[derive(Clone, Debug)]
#[cfg_attr(
    feature = "serde",
    derive(Serialize, Deserialize),
    serde(rename_all = "camelCase")
)]
pub struct Event<P> {
    pub event_id: String,
    pub run_id: String,
    pub spec_version: u32,
    pub created_at: u64,
    pub consumed_through: Option<u64>,
    pub correlation_id: Option<String>,
    #[cfg_attr(feature = "serde", serde(flatten))]
    pub kind: Kind<P>,
}

/// Payload slots contain logical values, dates are epoch milliseconds.
/// Unsupported variants reject the entire projection.
#[derive(Clone, Debug, PartialEq, Eq)]
#[cfg_attr(
    feature = "serde",
    derive(Serialize, Deserialize),
    serde(
        tag = "eventType",
        content = "eventData",
        rename_all = "snake_case",
        rename_all_fields = "camelCase"
    )
)]
pub enum Kind<P> {
    RunCreated {
        workflow_name: String,
        deployment_id: String,
    },
    RunStarted,
    RunCompleted {
        output: P,
    },
    RunFailed {
        error: P,
    },
    RunCancelled,
    StepCreated {
        step_name: String,
        input: P,
        #[cfg_attr(feature = "serde", serde(default))]
        input_unavailable: bool,
    },
    StepStarted {
        step_name: Option<String>,
        inline: Option<bool>,
        input: Option<P>,
        attempt: u32,
    },
    StepRetrying {
        step_name: Option<String>,
        // Local World startup can release a dead inline owner without an
        // attempt field. Only the currently running attempt can be released.
        attempt: Option<u32>,
        retry_after: Option<u64>,
    },
    StepCompleted {
        step_name: Option<String>,
        result: P,
    },
    StepFailed {
        step_name: Option<String>,
        attempt: u32,
        error: P,
    },
    HookCreated {
        token: String,
        #[cfg_attr(feature = "serde", serde(default))]
        is_webhook: bool,
        token_retention_until: Option<u64>,
    },
    HookConflict {
        token: String,
        conflicting_run_id: Option<String>,
        force_refused_reason: Option<String>,
    },
    HookReceived {
        token: Option<String>,
        payload: P,
    },
    HookDisposed {
        force_claimed_by: Option<HookOwner>,
    },
    WaitCreated {
        resume_at: u64,
    },
    WaitCompleted {
        resume_at: Option<u64>,
    },
    RateCreated {
        key: Option<String>,
        acquire_at: u64,
    },
    RateAcquired {
        key: Option<String>,
    },
    RateFailed {
        key: Option<String>,
        acquire_at: Option<u64>,
    },
    LockCreated {
        key: Option<String>,
        retry_at: Option<u64>,
    },
    LockAcquired {
        key: Option<String>,
        fencing_token: u64,
        lease_expires_at: u64,
    },
    LockFailed {
        key: Option<String>,
        reason: String,
        max_concurrency: Option<u64>,
    },
    LockReleased {
        fencing_token: u64,
        released: Option<bool>,
        lease_expired: Option<bool>,
    },
    AttrSet {
        changes: P,
        writer: AttributeWriter,
        allow_reserved_attributes: Option<bool>,
    },
    Noop,
}

#[derive(Clone, Debug, PartialEq, Eq)]
#[cfg_attr(
    feature = "serde",
    derive(Serialize, Deserialize),
    serde(tag = "type", rename_all = "snake_case")
)]
pub enum AttributeWriter {
    Workflow,
    Step {
        #[cfg_attr(feature = "serde", serde(rename = "stepId"))]
        step_id: String,
        attempt: u32,
    },
}

#[derive(Debug)]
pub struct Error {
    pub slot: u64,
    pub reason: &'static str,
}

impl fmt::Display for Error {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "slot {}: {}", self.slot, self.reason)
    }
}
impl std::error::Error for Error {}

#[derive(Debug, Default, PartialEq, Eq)]
#[cfg_attr(feature = "serde", derive(Serialize), serde(rename_all = "snake_case"))]
pub enum Status {
    #[default]
    Pending,
    Running,
    Completed,
    Failed,
    Cancelled,
}

/// Only a workflow rejection belongs on the failure channel. Host,
/// transport and replay errors abort the delivery instead.
pub enum GuestReply<P> {
    Reply(Reply<P>),
    Failed(P),
}

#[derive(Debug)]
#[cfg_attr(feature = "serde", derive(Serialize), serde(rename_all = "camelCase"))]
pub struct Operation<P> {
    pub correlation_id: String,
    pub effect: Effect<P>,
    pub starts: u32,
    pub retry_after: Option<u64>,
}

/// A comparison result, never a dispatchable commit. `proposed` contains
/// only guest calls without a corresponding creation in this snapshot.
#[derive(Debug, Default)]
#[cfg_attr(feature = "serde", derive(Serialize))]
pub struct Report<P> {
    pub status: Status,
    pub result: Option<P>,
    #[cfg_attr(feature = "serde", serde(skip_serializing_if = "Option::is_none"))]
    pub error: Option<P>,
    pub proposed: Vec<Operation<P>>,
    pub pending: Vec<Operation<P>>,
    pub order: Vec<u64>,
    pub activations: Vec<u64>,
    pub starts: usize,
    pub retries: usize,
    pub inert: usize,
    /// Outstanding operations left behind when the workflow returned.
    /// An open reusable hook without an active waiter does not count.
    pub abandoned: usize,
}

impl<P> Report<P> {
    fn settled(&self) -> bool {
        self.result.is_some() || self.error.is_some()
    }
}

#[cfg_attr(feature = "serde", derive(Serialize))]
pub enum Progress<P, R = Report<P>> {
    /// Each production settlement wakes exactly one operation. A terminal
    /// step failure rejects that promise; the workflow can still recover.
    Activate {
        first_id: u32,
        /// A hook's original receipt, even if its payload was claimed
        /// later. Only delivered sources can back subsequent state changes.
        #[cfg_attr(feature = "serde", serde(skip_serializing_if = "Option::is_none"))]
        hook_slot: Option<u64>,
        turn: Activation<P>,
        rejected: bool,
        #[cfg_attr(feature = "serde", serde(skip_serializing_if = "Option::is_none"))]
        hook_end: Option<HookEnd>,
        #[cfg_attr(feature = "serde", serde(skip_serializing_if = "Option::is_none"))]
        resource: Option<ResourceResult>,
    },
    Verified(R),
}

struct Claim<P> {
    operation: Operation<P>,
    created: bool,
    inline: bool,
    retrying: bool,
    input_unavailable: bool,
    hook_options: HookOptions,
    token_retention_until: Option<u64>,
}

const ALPHABET: &[u8; 32] = b"0123456789ABCDEFGHJKMNPQRSTVWXYZ";

// Production uses a fixed timestamp and monotonic increments after the
// first draw. Gaps (e.g. IDs minted for streams) require another adapter.
fn increment(id: &mut [u8; 26]) -> Result<(), &'static str> {
    for byte in id[10..].iter_mut().rev() {
        let index = ALPHABET
            .iter()
            .position(|c| c == byte)
            .ok_or("invalid ULID")?;
        *byte = ALPHABET[(index + 1) % 32];
        if index != 31 {
            return Ok(());
        }
    }
    Err("ULID sequence exhausted")
}

pub struct Replay<P> {
    engine: Engine<P>,
    events: Vec<Option<Event<P>>>,
    position: usize,
    offset: u64,
    next: [u8; 26],
    // Keep a small tombstone for duplicate settlements. Enumerating a live
    // suspension should cost only the outstanding calls, not the whole run.
    issued: HashMap<String, u32>,
    claims: BTreeMap<u32, Claim<P>>,
    held: HashMap<u32, resources::Held>,
    version: u32,
    buffered: Inbox<P>,
    start_hook: Option<StartHook>,
    start_bound: bool,
    start_taken: bool,
    clock: Clock,
    // The Node host computes a new relative sleep against delivery time.
    // Deterministic shadow fixtures check exact deadlines by default.
    sleep_origin: Option<u64>,
    recorded_waits: bool,
    now: u64,
    slot: u64,
    closed: bool,
    report: Report<P>,
}

impl<P: Clone + Default + Eq> Replay<P> {
    pub fn new(history: History<P>) -> Result<Self, Error> {
        let invalid = |reason| Error { slot: 0, reason };
        if !(9..=11).contains(&history.spec_version)
            || history.run_id.is_empty()
            || history.events.is_empty()
            || history.seq != history.events.len() as u64
        {
            return Err(invalid("unsupported or incomplete run"));
        }
        if let Some(start) = &history.start_hook {
            if start.token.is_empty()
                || start.hook_id.strip_prefix("hook_") != history.run_id.strip_prefix("wrun_")
                || !start.hook_id.starts_with("hook_")
            {
                return Err(invalid("invalid start hook"));
            }
        }
        let next: [u8; 26] = history
            .first_ulid
            .as_bytes()
            .try_into()
            .map_err(|_| invalid("invalid first ULID"))?;
        if next[0] > b'7' || !next.iter().all(|c| ALPHABET.contains(c)) {
            return Err(invalid("invalid first ULID"));
        }
        let epoch = next[..10].iter().fold(0u64, |n, c| {
            n * 32 + ALPHABET.iter().position(|v| v == c).unwrap() as u64
        });
        if epoch != history.epoch {
            return Err(invalid("ULID epoch mismatch"));
        }
        let indices = consumption_order(&history.events, 0)?;
        for (index, event) in history.events.iter().enumerate() {
            let slot = index as u64 + 1;
            if event.run_id != history.run_id
                || !(9..=history.spec_version).contains(&event.spec_version)
            {
                return Err(Error {
                    slot,
                    reason: "wrong run or event version",
                });
            }
            if let Kind::RunCreated {
                workflow_name,
                deployment_id,
            } = &event.kind
            {
                if slot != 1
                    || *workflow_name != history.workflow_name
                    || *deployment_id != history.deployment_id
                {
                    return Err(Error {
                        slot,
                        reason: "wrong run creation",
                    });
                }
            }
        }
        if !matches!(
            history.events[0].kind,
            Kind::RunCreated { .. } | Kind::RunStarted
        ) {
            return Err(invalid("missing run creation"));
        }
        let order = indices.into_iter().map(|i| i as u64 + 1).collect();
        Ok(Self {
            engine: Engine::default(),
            // Keep the payloads in physical order and take each one once.
            events: history.events.into_iter().map(Some).collect(),
            position: 0,
            offset: 0,
            next,
            issued: HashMap::new(),
            claims: BTreeMap::new(),
            held: HashMap::new(),
            version: history.spec_version,
            buffered: Inbox::default(),
            start_hook: history.start_hook,
            start_bound: false,
            start_taken: false,
            clock: history.clock,
            sleep_origin: None,
            recorded_waits: false,
            now: history.epoch,
            slot: 0,
            closed: false,
            report: Report {
                order,
                ..Report::default()
            },
        })
    }

    /// The SDK schedules relative waits on the delivery host clock. Its
    /// recorded deadline is authoritative across process restarts. Keep
    /// strict deadline comparison for deterministic simulator histories.
    pub fn with_recorded_waits(mut self) -> Self {
        self.recorded_waits = true;
        self
    }

    fn issue(
        &mut self,
        effect: Effect<P>,
        hooks: Option<&HookInterest<P>>,
    ) -> Result<(), &'static str> {
        let (id, prefix) = match &effect {
            Effect::Step { id, .. } => (*id, "step"),
            Effect::Arm { id, .. } => (*id, "wait"),
            Effect::Listen { id, .. } => (*id, "hook"),
            Effect::SetAttributes { id, .. } => (*id, "attr"),
            Effect::Resource { call, .. } if self.version < call.minimum_spec() => {
                return Err("resource not supported by run spec");
            }
            Effect::Resource { id, call } => (
                *id,
                match call {
                    Resource::Rate { .. } => "rate",
                    Resource::Lock { .. } => "lock",
                    Resource::Release { .. } => "lock_release",
                },
            ),
            _ => return Err("retry policy belongs to the production step owner"),
        };
        let mut correlation_id = if let Effect::Resource {
            call: Resource::Release { acquisition },
            ..
        } = &effect
        {
            let held = self
                .held
                .get(acquisition)
                .ok_or("release without acquisition")?;
            if self.issued.get(&held.correlation_id) != Some(acquisition) {
                return Err("duplicate lock release");
            }
            held.correlation_id.clone()
        } else {
            let key = format!("{prefix}_{}", std::str::from_utf8(&self.next).unwrap());
            increment(&mut self.next)?;
            key
        };
        let mut created = false;
        let mut hook_options = HookOptions::default();
        let mut token_retention_until = None;
        if let Effect::Listen { token, .. } = &effect {
            if let Some((_, options)) = hooks.and_then(|h| h.options.iter().find(|(n, _)| *n == id))
            {
                hook_options = options.clone();
                if options.is_webhook
                    && (options.force || options.is_system || options.min_retention_ms.is_some())
                {
                    return Err("invalid webhook options");
                }
                if options.abort_signal {
                    // The controller's stream and token share the first
                    // draw. The system hook itself consumes the next one.
                    if !options.is_system
                        || token.strip_prefix("abrt_") != correlation_id.strip_prefix("hook_")
                    {
                        return Err("divergent abort identity");
                    }
                    correlation_id = format!("hook_{}", std::str::from_utf8(&self.next).unwrap());
                    increment(&mut self.next)?;
                }
                if let Some(ms) = options.min_retention_ms {
                    token_retention_until = Some(
                        self.sleep_origin
                            .unwrap_or(self.now)
                            .checked_add(ms)
                            .ok_or("hook retention overflow")?,
                    );
                }
            }
            if let Some(start) = &self.start_hook {
                // Opening consumes one draw even though admission supplied
                // the identity. Only the first matching call binds.
                if !hook_options.abort_signal && !self.start_bound && token == &start.token {
                    self.start_bound = true;
                    self.buffered.bind_start(id);
                    correlation_id.clone_from(&start.hook_id);
                    created = true;
                    token_retention_until = start.token_retention_until;
                    if self.start_taken {
                        self.issued.insert(correlation_id, id);
                        return Ok(());
                    }
                } else if correlation_id == start.hook_id {
                    correlation_id = format!("hook_{}", std::str::from_utf8(&self.next).unwrap());
                    increment(&mut self.next)?;
                }
            }
        }
        // Guests throw the catchable lease error before issuing protected
        // work. Reject a divergent guest rather than authorizing such work.
        // On release the correlation points to the release, not the holder.
        if !self.held.is_empty()
            && !hook_options.is_system
            && !matches!(
                effect,
                Effect::SetAttributes { .. }
                    | Effect::Resource {
                        call: Resource::Release { .. },
                        ..
                    }
            )
            && self.held.iter().any(|(id, slot)| {
                slot.lease_expires_at <= self.now
                    && self.issued.get(&slot.correlation_id) == Some(id)
            })
        {
            return Err("protected operation under expired lock");
        }
        let operation = Operation {
            correlation_id: correlation_id.clone(),
            effect,
            starts: 0,
            retry_after: None,
        };
        self.issued.insert(correlation_id, id);
        self.claims.insert(
            id,
            Claim {
                operation,
                created,
                inline: false,
                retrying: false,
                input_unavailable: false,
                hook_options,
                token_retention_until,
            },
        );
        Ok(())
    }

    /// Begin with `None`, then return one fully drained reply per activation.
    /// Drop the entire session on an error. No partial decision is exposed.
    pub fn advance(&mut self, reply: Option<Reply<P>>) -> Result<Progress<P>, Error> {
        self.advance_with_hooks(reply, None)
    }

    /// A guest with reusable hooks sends its current interest on each drain.
    /// A guest without this capability retains the one-shot contract.
    pub fn advance_with_hooks(
        &mut self,
        reply: Option<Reply<P>>,
        hooks: Option<HookInterest<P>>,
    ) -> Result<Progress<P>, Error> {
        self.advance_guest(reply.map(GuestReply::Reply), hooks)
    }

    pub fn advance_guest(
        &mut self,
        reply: Option<GuestReply<P>>,
        hooks: Option<HookInterest<P>>,
    ) -> Result<Progress<P>, Error> {
        if self.closed {
            return Err(Error {
                slot: self.slot,
                reason: "replay closed",
            });
        }
        let result = self.drive(reply, hooks.as_ref(), Self::finish);
        self.closed = !matches!(result, Ok(Progress::Activate { .. }));
        result.map_err(|reason| Error {
            slot: self.slot,
            reason,
        })
    }

    fn drive<R>(
        &mut self,
        reply: Option<GuestReply<P>>,
        hooks: Option<&HookInterest<P>>,
        finish: impl FnOnce(&mut Self) -> Result<R, &'static str>,
    ) -> Result<Progress<P, R>, &'static str> {
        if self.slot == 0 && reply.is_some() {
            return Err("reply before activation");
        }
        if let Some(GuestReply::Failed(error)) = reply {
            self.report.error = Some(error);
        } else if let Some(GuestReply::Reply(reply)) = reply {
            for effect in
                self.engine
                    .schedule(reply.calls, self.sleep_origin.unwrap_or(self.now), true)?
            {
                self.issue(effect, hooks)?
            }
            if reply.result.is_none() && self.engine.pending.is_empty() {
                return Err("guest blocked without a pending operation");
            }
            if reply.result.is_some() {
                // The production runtime accepts a completed Promise.race
                // even when its losing branch still has a pending operation.
                self.report.abandoned = self
                    .engine
                    .pending
                    .iter()
                    .filter(|&(id, pending)| {
                        !matches!(pending, Pending::Hook)
                            || hooks.is_none_or(|interest| {
                                interest.payloads.contains(id)
                                    || interest.registrations.contains(id)
                            })
                    })
                    .count();
            }
            self.report.result = reply.result;
        } else if self.slot != 0 {
            return Err("missing guest reply");
        }
        // Only a changed guest subscription or a new hook event can make
        // a buffered item ready. Step attempts and noops need no rescan.
        let mut check_inbox = true;
        loop {
            if check_inbox && !self.report.settled() && self.report.status == Status::Running {
                if let Some(delivery) = hooks.and_then(|interest| self.buffered.take(interest)) {
                    self.now = self.now.max(delivery.at);
                    if delivery.end.is_some()
                        || self
                            .claims
                            .get(&delivery.resolution.id)
                            .is_some_and(|claim| claim.hook_options.abort_signal)
                    {
                        self.engine.pending.remove(&delivery.resolution.id);
                        self.claims.remove(&delivery.resolution.id);
                        self.buffered.remove(delivery.resolution.id);
                    }
                    let hook_slot = delivery.resolution.value.is_some().then_some(delivery.slot);
                    return Ok(self.activate(
                        delivery.slot,
                        vec![delivery.resolution],
                        false,
                        delivery.end,
                        None,
                        hook_slot,
                    ));
                }
            }
            let Some(&slot) = self.report.order.get(self.position) else {
                break;
            };
            self.position += 1;
            // A repaired view keeps the full physical/consumption order
            // but takes only slots the retained guest has not consumed.
            let Some(event) = self.events[(slot - self.offset) as usize - 1].take() else {
                check_inbox = false;
                continue;
            };
            check_inbox = matches!(
                event.kind,
                Kind::HookCreated { .. }
                    | Kind::HookReceived { .. }
                    | Kind::HookConflict { .. }
                    | Kind::HookDisposed { .. }
            );
            self.slot = slot;
            if matches!(event.kind, Kind::Noop) {
                continue;
            }
            let at = event.created_at;
            if let Some(start) = &self.start_hook {
                if !self.start_bound && event.correlation_id.as_ref() == Some(&start.hook_id) {
                    if self.start_taken {
                        return Err("start hook already taken");
                    }
                    let (value, end, time) = match event.kind {
                        Kind::HookReceived { token, payload }
                            if token.as_ref().is_none_or(|t| t == &start.token) =>
                        {
                            (Some(payload), None, at)
                        }
                        Kind::HookDisposed {
                            force_claimed_by: Some(owner),
                        } => {
                            self.start_taken = true;
                            (None, Some(HookEnd::Taken(owner)), 0)
                        }
                        _ => return Err("unexpected unopened start hook event"),
                    };
                    self.buffered.push(
                        self.offset + self.position as u64,
                        slot,
                        time,
                        Resolution {
                            id: u32::MAX,
                            value,
                        },
                        end,
                    );
                    continue;
                }
            }
            let rejected = matches!(event.kind, Kind::StepFailed { .. });
            let job = match event.kind {
                kind @ (Kind::RateCreated { .. }
                | Kind::RateAcquired { .. }
                | Kind::RateFailed { .. }
                | Kind::LockCreated { .. }
                | Kind::LockAcquired { .. }
                | Kind::LockFailed { .. }
                | Kind::LockReleased { .. })
                    if self.report.status == Status::Running =>
                {
                    if matches!(self.clock, Clock::Read) {
                        self.now = self.now.max(at);
                    }
                    if let Some((job, outcome)) = self.resource(kind, event.correlation_id)? {
                        self.now = self.now.max(at);
                        if !self.report.settled() {
                            return Ok(self.activate(
                                slot,
                                vec![job],
                                false,
                                None,
                                Some(outcome),
                                None,
                            ));
                        }
                        self.report.inert += 1;
                    }
                    continue;
                }
                Kind::RunCreated { .. } if self.report.status == Status::Pending => continue,
                Kind::RunStarted if self.report.status == Status::Pending => {
                    self.report.status = Status::Running;
                    None
                }
                Kind::RunCancelled
                    if matches!(self.report.status, Status::Running | Status::Pending) =>
                {
                    self.report.status = Status::Cancelled;
                    continue;
                }
                Kind::RunCompleted { output } if self.report.status == Status::Running => {
                    if self.report.result.as_ref() != Some(&output) {
                        return Err("workflow result diverged");
                    }
                    self.report.status = Status::Completed;
                    continue;
                }
                Kind::RunFailed { error } if self.report.status == Status::Running => {
                    if self.report.error.as_ref() != Some(&error) {
                        return Err("workflow failure diverged");
                    }
                    self.report.status = Status::Failed;
                    continue;
                }
                kind if self.report.status == Status::Running => {
                    let Some(job) =
                        self.consume(kind, event.correlation_id, at, hooks.is_some())?
                    else {
                        continue;
                    };
                    Some(job)
                }
                Kind::StepCompleted { .. }
                | Kind::StepFailed { .. }
                | Kind::WaitCompleted { .. }
                    if matches!(
                        self.report.status,
                        Status::Completed | Status::Failed | Status::Cancelled
                    ) =>
                {
                    self.report.inert += 1;
                    continue;
                }
                _ => return Err("unexpected run lifecycle"),
            };
            let turn = Turn {
                now_ms: self.now,
                jobs: job.into_iter().collect(),
            };
            self.engine.now_ms = self.now;
            let activation = self.engine.resolve(&turn)?;
            if !self.report.settled() {
                return Ok(self.activate(slot, activation.jobs, rejected, None, None, None));
            }
            self.report.inert += 1;
        }
        finish(self).map(Progress::Verified)
    }

    fn consume(
        &mut self,
        kind: Kind<P>,
        key: Option<String>,
        at: u64,
        reusable: bool,
    ) -> Result<Option<Job<P>>, &'static str> {
        if matches!(self.clock, Clock::Read) {
            self.now = self.now.max(at);
        }
        if let Kind::AttrSet {
            writer: AttributeWriter::Step { step_id, attempt },
            ..
        } = kind
        {
            // An optimistic body can commit an out-of-band attribute
            // before its step_started lands. It needs an issued step,
            // but neither proves a start nor consumes a workflow call.
            let valid = self
                .issued
                .get(&step_id)
                .and_then(|id| self.claims.get(id))
                .is_some_and(|step| {
                    matches!(step.operation.effect, Effect::Step { .. })
                        && attempt > 0
                        && (attempt <= step.operation.starts
                            || ((step.operation.starts == 0 || step.retrying)
                                && step.operation.starts.checked_add(1) == Some(attempt)))
                });
            if key.is_some() || !valid {
                return Err("unexpected step attribute writer");
            }
            return Ok(None);
        }
        let key = key.ok_or("missing correlation ID")?;
        let id = *self.issued.get(&key).ok_or("event has no guest claim")?;
        let Some(claim) = self.claims.get_mut(&id) else {
            if !reusable && matches!(kind, Kind::HookReceived { .. }) {
                return Err("reusable hook requires stock replay");
            }
            self.report.inert += 1;
            return Ok(None);
        };
        if let Effect::Listen { id, ref token } = claim.operation.effect {
            if matches!(
                kind,
                Kind::HookDisposed {
                    force_claimed_by: None
                }
            ) && claim.created
            {
                self.engine.pending.remove(&id);
                self.buffered.remove(id);
                self.claims.remove(&id);
                return Ok(None);
            }
            if reusable {
                let mut end = None;
                let mut time = at;
                let value = match kind {
                    Kind::HookCreated {
                        token: t,
                        is_webhook,
                        token_retention_until,
                    } if !claim.created
                        && token == &t
                        && is_webhook == claim.hook_options.is_webhook =>
                    {
                        claim.created = true;
                        claim.token_retention_until = token_retention_until;
                        if claim.hook_options.abort_signal {
                            return Ok(None);
                        }
                        self.now = self.now.max(at);
                        None
                    }
                    Kind::HookConflict {
                        token: t,
                        conflicting_run_id,
                        force_refused_reason,
                    } if !claim.created && token == &t => {
                        end = Some(HookEnd::Conflict {
                            conflicting_run_id,
                            unsupported_force: claim.hook_options.force
                                && force_refused_reason.is_none(),
                        });
                        self.now = self.now.max(at);
                        None
                    }
                    Kind::HookDisposed {
                        force_claimed_by: Some(owner),
                    } => {
                        // The takeover may precede the creation journal.
                        // It settles registration but never advances Date.now().
                        if !claim.created {
                            self.buffered.push(
                                self.offset + self.position as u64,
                                self.slot,
                                0,
                                Resolution { id, value: None },
                                None,
                            );
                        }
                        time = 0;
                        end = Some(HookEnd::Taken(owner));
                        None
                    }
                    Kind::HookReceived { token: t, payload }
                        if claim.created && t.as_ref().is_none_or(|n| n == token) =>
                    {
                        Some(payload)
                    }
                    _ => return Err("unexpected hook lifecycle or token"),
                };
                if end.is_some() {
                    self.claims.remove(&id);
                }
                self.buffered.push(
                    self.offset + self.position as u64,
                    self.slot,
                    time,
                    Resolution { id, value },
                    end,
                );
                return Ok(None);
            }
        }
        if (self.recorded_waits || self.sleep_origin.is_some()) && !claim.created {
            // An earlier delivery may have already committed the wait.
            // Its deadline, not a fresh projection of the duration, binds
            // both the completion check and the scheduler's timer.
            if let (Effect::Arm { id, deadline_ms }, Kind::WaitCreated { resume_at }) =
                (&mut claim.operation.effect, &kind)
            {
                *deadline_ms = *resume_at;
                self.engine.pending.insert(*id, Pending::Timer(*resume_at));
            }
        }
        let Some(job) = claim.consume(kind, at, &mut self.report)? else {
            return Ok(None);
        };
        self.claims.remove(&id);
        if !matches!(job, Job::Attributes { .. }) {
            self.now = self.now.max(at)
        }
        Ok(Some(job))
    }

    fn finish(&mut self) -> Result<Report<P>, &'static str> {
        if matches!(self.report.status, Status::Running | Status::Completed)
            && self.report.error.is_none()
        {
            for claim in std::mem::take(&mut self.claims).into_values() {
                if !claim.created {
                    if self.report.status == Status::Completed {
                        return Err("unrecorded call at workflow completion");
                    }
                    self.report.proposed.push(claim.operation)
                } else if self.report.result.is_none() {
                    self.report.pending.push(claim.operation)
                }
            }
        }
        Ok(std::mem::take(&mut self.report))
    }

    fn activate<R>(
        &mut self,
        slot: u64,
        jobs: Vec<Resolution<P>>,
        rejected: bool,
        hook_end: Option<HookEnd>,
        resource: Option<ResourceResult>,
        hook_slot: Option<u64>,
    ) -> Progress<P, R> {
        self.slot = slot;
        self.engine.now_ms = self.now;
        self.report.activations.push(slot);
        Progress::Activate {
            first_id: self.engine.next_id,
            hook_slot,
            turn: Activation {
                now_ms: self.now,
                jobs,
            },
            rejected,
            hook_end,
            resource,
        }
    }
}

impl<P: Eq> Claim<P> {
    fn consume(
        &mut self,
        kind: Kind<P>,
        at: u64,
        report: &mut Report<P>,
    ) -> Result<Option<Job<P>>, &'static str> {
        let op = &mut self.operation;
        match (&op.effect, kind) {
            (
                Effect::SetAttributes {
                    id,
                    changes,
                    allow_reserved,
                },
                Kind::AttrSet {
                    writer: AttributeWriter::Workflow,
                    changes: stored,
                    allow_reserved_attributes,
                },
            ) if changes == &stored
                && *allow_reserved == allow_reserved_attributes.unwrap_or(false) =>
            {
                return Ok(Some(Job::Attributes { id: *id }));
            }
            (
                Effect::Step { name, input, .. },
                Kind::StepCreated {
                    step_name,
                    input: stored,
                    input_unavailable,
                },
            ) if !self.created => {
                if name != &step_name || input != &stored {
                    return Err("step creation diverged");
                }
                self.input_unavailable = input_unavailable;
                self.created = true;
            }
            (
                Effect::Step { name, input, .. },
                Kind::StepStarted {
                    step_name,
                    inline,
                    input: stored,
                    attempt,
                },
            ) => {
                if !self.created {
                    if inline != Some(true)
                        || step_name.as_ref() != Some(name)
                        || stored.as_ref() != Some(input)
                    {
                        return Err("inline step creation diverged");
                    }
                    self.inline = true;
                    self.created = true;
                } else if stored.is_some()
                    || inline == Some(true)
                    || step_name.as_ref().is_some_and(|n| n != name)
                {
                    return Err("unexpected step restart");
                }
                if Some(attempt) != op.starts.checked_add(1)
                    || op.retry_after.is_some_and(|due| at < due)
                {
                    return Err("stale or early attempt");
                }
                op.starts = attempt;
                op.retry_after = None;
                self.retrying = false;
                report.starts += 1;
            }
            (
                Effect::Step { name, .. },
                Kind::StepRetrying {
                    step_name,
                    attempt,
                    retry_after,
                },
            ) if !self.retrying && op.starts > 0 => {
                if attempt.is_some_and(|n| op.starts != n)
                    || step_name.as_ref().is_some_and(|n| n != name)
                {
                    return Err("retry diverged");
                }
                self.retrying = true;
                op.retry_after = retry_after;
                report.retries += 1;
            }
            (Effect::Step { id, name, .. }, Kind::StepCompleted { step_name, result })
                if op.starts > 0 && !self.retrying =>
            {
                if step_name.as_ref().is_some_and(|n| n != name) {
                    return Err("step name diverged");
                }
                return Ok(Some(Job::Step {
                    id: *id,
                    value: result,
                }));
            }
            (
                Effect::Step { id, name, .. },
                Kind::StepFailed {
                    step_name,
                    attempt,
                    error,
                },
            ) if (op.starts > 0 || self.input_unavailable) && !self.retrying => {
                // The SDK can refuse the next attempt before its start
                // when a prior attempt crashed at the retry limit. A
                // placeholder can fail only at attempt one.
                let refused = op.starts.checked_add(1) == Some(attempt);
                if (!refused && attempt != op.starts.max(1))
                    || step_name.as_ref().is_some_and(|n| n != name)
                {
                    return Err("failed step diverged");
                }
                // Resolve the scheduling slot just like a success. The
                // activation's rejection bit is separate from the payload.
                return Ok(Some(Job::Step {
                    id: *id,
                    value: error,
                }));
            }
            (Effect::Arm { deadline_ms, .. }, Kind::WaitCreated { resume_at })
                if !self.created && *deadline_ms == resume_at =>
            {
                self.created = true
            }
            (Effect::Arm { id, deadline_ms }, Kind::WaitCompleted { resume_at })
                if self.created && resume_at.is_none_or(|at| at == *deadline_ms) =>
            {
                return Ok(Some(Job::Timer { id: *id }));
            }
            (Effect::Listen { token, .. }, Kind::HookCreated { token: t, .. })
                if !self.created && token == &t =>
            {
                self.created = true
            }
            (Effect::Listen { id, token }, Kind::HookReceived { token: t, payload })
                if self.created && t.as_ref().is_none_or(|n| n == token) =>
            {
                return Ok(Some(Job::Hook {
                    id: *id,
                    value: payload,
                }));
            }
            _ => return Err("unexpected lifecycle or divergent guest call"),
        }
        Ok(None)
    }
}

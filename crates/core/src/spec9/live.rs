//! Experimental simulator boundary. A decision is a request to the delivery
//! host, not permission to execute a body or append an unfenced event.
use super::{
    Clock, Effect, Error, Event, GuestReply, History, HookInterest, Kind, Progress, Replay, Reply,
    Resource, Status, consumption_order,
};

#[derive(Debug)]
#[cfg_attr(feature = "serde", derive(serde::Serialize))]
pub enum Decision<P> {
    /// A replacement log cannot extend this guest's observed decisions.
    Replay,
    /// A capability refusal, not replay divergence. The delivery host
    /// reports the SDK's user-facing error before any reservation write.
    RequiresSpec(u32),
    Fail {
        error: P,
    },
    Suspend(Vec<Invocation<P>>),
    /// The host records fire-and-forget calls through its terminal drain.
    /// These are never dispatched as live steps.
    Complete {
        output: P,
        drain: Vec<Invocation<P>>,
    },
}

/// Retain existing calls alongside new ones. The host needs both to decide
/// ownership and which out-of-band writers can affect a suspension.
#[derive(Debug)]
#[cfg_attr(
    feature = "serde",
    derive(serde::Serialize),
    serde(
        tag = "type",
        rename_all = "camelCase",
        rename_all_fields = "camelCase"
    )
)]
pub enum Invocation<P> {
    Step {
        correlation_id: String,
        step_name: String,
        args: P,
        has_created_event: bool,
        /// The background step message owns retries, including while the
        /// orchestrator is running other siblings.
        #[cfg_attr(feature = "serde", serde(skip))]
        inline_retry: Option<(u32, u64)>,
    },
    Wait {
        correlation_id: String,
        resume_at: u64,
        has_created_event: bool,
    },
    Rate {
        correlation_id: String,
        has_created_event: bool,
        key: String,
        limit: u64,
        period_ms: u64,
        #[cfg_attr(feature = "serde", serde(skip_serializing_if = "Option::is_none"))]
        burst: Option<u64>,
        expires_at: u64,
        allow_reserved_key: bool,
    },
    Lock {
        correlation_id: String,
        has_created_event: bool,
        key: String,
        concurrency: u64,
        lease_ttl_ms: u64,
        allow_reserved_key: bool,
    },
    #[cfg_attr(feature = "serde", serde(rename = "lock_release"))]
    LockRelease {
        correlation_id: String,
        key: String,
        fencing_token: u64,
        acquired_slot: u64,
    },
    Hook {
        correlation_id: String,
        token: String,
        #[cfg_attr(feature = "serde", serde(skip_serializing_if = "Option::is_none"))]
        metadata: Option<P>,
        #[cfg_attr(feature = "serde", serde(skip_serializing_if = "Option::is_none"))]
        token_retention_until: Option<u64>,
        #[cfg_attr(feature = "serde", serde(skip_serializing_if = "Option::is_none"))]
        abort_reason: Option<P>,
        abort_requested: bool,
        force: bool,
        is_system: bool,
        is_webhook: bool,
        start_hook: bool,
        has_created_event: bool,
        has_conflict_awaiter: bool,
        observed: bool,
        disposed: bool,
    },
    Attribute {
        correlation_id: String,
        changes: P,
        allow_reserved_attributes: bool,
    },
}

#[derive(Debug)]
pub enum Input<P> {
    Start,
    Reply(Reply<P>, HookInterest<P>),
    Failed(P),
    Append { after: u64, events: Vec<Event<P>> },
    Repair(Repair<P>),
}

/// Only needed on displacement. The host supplies the immutable previous
/// snapshot it delivered and the corrected view, both in physical order.
/// Aliases are simultaneous, one-hop renames of predicted slots.
#[derive(Debug)]
#[cfg_attr(feature = "serde", derive(serde::Deserialize))]
pub struct Repair<P> {
    /// The unchanged prefix below both supplied suffixes. No consumption
    /// mark or alias in the repair may cross this verified position.
    pub after: u64,
    pub previous: Vec<Event<P>>,
    pub corrected: Vec<Event<P>>,
    pub aliases: Vec<(u64, u64)>,
    pub admitted: Vec<u64>,
}

#[derive(PartialEq)]
enum Phase {
    Fresh,
    Guest,
    Suspended,
    Closed,
}

pub struct Session<P> {
    replay: Replay<P>,
    run_id: String,
    version: u32,
    awaiting_start: bool,
    interest: HookInterest<P>,
    one_shot: bool,
    phase: Phase,
}

impl<P: Clone + Default + Eq> Session<P> {
    /// Only for an active run admitted by the host. The host must discard
    /// this session if the run-start barrier or an optimistic write fails.
    pub fn new(history: History<P>) -> Result<Self, Error> {
        if !matches!(history.clock, Clock::Delivery)
            || history.events.iter().any(|event| {
                matches!(
                    event.kind,
                    Kind::RunCompleted { .. } | Kind::RunFailed { .. } | Kind::RunCancelled
                )
            })
        {
            return Err(Error {
                slot: 0,
                reason: "live simulation requires an active delivery-clock run",
            });
        }
        let run_id = history.run_id.clone();
        let version = history.spec_version;
        Ok(Self {
            replay: Replay::new(history)?,
            run_id,
            version,
            awaiting_start: false,
            interest: HookInterest::default(),
            one_shot: false,
            phase: Phase::Fresh,
        })
    }

    /// A host with one future per hook consumes the first receipt and
    /// retires the operation. It cannot leave a losing branch behind.
    pub fn one_shot(history: History<P>) -> Result<Self, Error> {
        let mut session = Self::new(history)?;
        session.one_shot = true;
        Ok(session)
    }

    /// The Node delivery profile anchors new relative sleeps at the host
    /// time of this pass. This never changes the clock exposed to the guest.
    pub fn advance_at(
        &mut self,
        input: Input<P>,
        sleep_origin: u64,
    ) -> Result<Progress<P, Decision<P>>, Error> {
        self.replay.sleep_origin = Some(sleep_origin);
        self.advance(input)
    }

    pub fn advance(&mut self, input: Input<P>) -> Result<Progress<P, Decision<P>>, Error> {
        // Every failure, including an invalid tail, invalidates this pair.
        let phase = std::mem::replace(&mut self.phase, Phase::Closed);
        let reply = match (phase, input) {
            (Phase::Fresh, Input::Start) => {
                // Turbo admits run_created while run_started is in flight.
                // Activate once here; its later confirmation is structural.
                if self.replay.events.len() == 1
                    && self.replay.start_hook.is_none()
                    && matches!(
                        self.replay.events[0].as_ref().map(|e| &e.kind),
                        Some(Kind::RunCreated { .. })
                    )
                {
                    self.replay.events[0].take();
                    self.replay.position = 1;
                    self.replay.report.status = Status::Running;
                    self.awaiting_start = true;
                    self.phase = Phase::Guest;
                    return Ok(self.replay.activate(1, vec![], false, None, None, None));
                }
                None
            }
            (Phase::Guest, Input::Reply(reply, interest)) => {
                for call in &reply.calls {
                    if let crate::Call::Resource(resource) = call {
                        let required = resource.minimum_spec();
                        if self.version < required {
                            return Ok(Progress::Verified(Decision::RequiresSpec(required)));
                        }
                    }
                }
                self.interest = interest;
                Some(GuestReply::Reply(reply))
            }
            (Phase::Guest, Input::Failed(error)) => Some(GuestReply::Failed(error)),
            (Phase::Suspended, Input::Append { after, events }) => {
                self.append(after, events)?;
                None
            }
            (Phase::Suspended, Input::Repair(repair)) => {
                if !self.repair(repair)? {
                    return Ok(Progress::Verified(Decision::Replay));
                }
                None
            }
            _ => {
                return Err(Error {
                    slot: self.replay.slot,
                    reason: "unexpected simulator input or session closed",
                });
            }
        };
        let hooks = &self.interest;
        let one_shot = self.one_shot;
        let progress = self
            .replay
            .drive(reply, (!one_shot).then_some(hooks), |state| {
                // A caught join rejection can return before the rest of an
                // already committed batch is consumed. Check for unresolved
                // work at the end of the suffix, not at the guest's return.
                if one_shot && state.report.result.is_some() && !state.engine.pending.is_empty() {
                    return Err("one-shot guest abandoned an operation");
                }
                decide(state, hooks)
            })
            .map_err(|reason| Error {
                slot: self.replay.slot,
                reason,
            })?;
        self.phase = match &progress {
            Progress::Activate { .. } => Phase::Guest,
            Progress::Verified(Decision::Suspend(_)) => Phase::Suspended,
            Progress::Verified(
                Decision::Complete { .. }
                | Decision::Fail { .. }
                | Decision::Replay
                | Decision::RequiresSpec(_),
            ) => Phase::Closed,
        };
        Ok(progress)
    }

    fn repair(&mut self, repair: Repair<P>) -> Result<bool, Error> {
        let state = &mut self.replay;
        if self.awaiting_start
            || repair.after.checked_add(repair.previous.len() as u64)
                != Some(state.offset + state.events.len() as u64)
            || repair.corrected.len() <= repair.previous.len()
            || repair.corrected.iter().any(|e| {
                e.run_id != self.run_id
                    || !(9..=self.version).contains(&e.spec_version)
                    || matches!(
                        e.kind,
                        Kind::RunCompleted { .. } | Kind::RunFailed { .. } | Kind::RunCancelled
                    )
            })
        {
            return Ok(false);
        }
        let Some((order, seen)) = repair.match_prefix()? else {
            return Ok(false);
        };
        // Retain physical slots (including consumed holes) so buffered
        // receipts keep their rank relative to new events and future tails.
        state.buffered.reindex(repair.after, &order);
        state.report.order = order
            .into_iter()
            .map(|i| repair.after + i as u64 + 1)
            .collect();
        state.report.activations.clear();
        state.events = repair
            .corrected
            .into_iter()
            .zip(seen)
            .map(|(e, old)| (!old).then_some(e))
            .collect();
        state.offset = repair.after;
        state.position = 0;
        state.slot = 0;
        Ok(true)
    }

    fn append(&mut self, after: u64, events: Vec<Event<P>>) -> Result<(), Error> {
        let state = &mut self.replay;
        if events.is_empty() || after != state.offset + state.events.len() as u64 {
            return Err(Error {
                slot: after,
                reason: "expected a strict simulator log extension",
            });
        }
        let order = consumption_order(&events, after)?;
        for (i, event) in events.iter().enumerate() {
            if event.run_id != self.run_id
                || !(9..=self.version).contains(&event.spec_version)
                || matches!(
                    event.kind,
                    Kind::RunCreated { .. }
                        | Kind::RunCompleted { .. }
                        | Kind::RunFailed { .. }
                        | Kind::RunCancelled
                )
                || matches!(event.kind, Kind::RunStarted) != (self.awaiting_start && i == 0)
            {
                return Err(Error {
                    slot: after + i as u64 + 1,
                    reason: "invalid simulator extension",
                });
            }
        }
        if self.awaiting_start && order[0] != 0 {
            return Err(Error {
                slot: after + 1,
                reason: "event precedes simulator start",
            });
        }
        state.report.order = order.into_iter().map(|i| after + i as u64 + 1).collect();
        state.report.activations.clear();
        state.events = events.into_iter().map(Some).collect();
        state.position = usize::from(self.awaiting_start);
        self.awaiting_start = false;
        state.offset = after;
        state.slot = 0;
        Ok(())
    }
}

type MatchedPrefix = (Vec<usize>, Vec<bool>);
impl<P: Eq> Repair<P> {
    fn match_prefix(&self) -> Result<Option<MatchedPrefix>, Error> {
        use std::collections::{HashMap, HashSet};
        let previous = consumption_order(&self.previous, self.after)?;
        let order = consumption_order(&self.corrected, self.after)?;
        let mut aliases = HashMap::new();
        for &(from, to) in &self.aliases {
            if from <= self.after
                || to < from
                || to > self.after + self.corrected.len() as u64
                || aliases.insert(from, to).is_some()
            {
                return Ok(None);
            }
        }
        let mut seen = vec![false; order.len()];
        let mut expected = Vec::with_capacity(previous.len());
        for i in previous {
            let old = &self.previous[i];
            let destination = aliases
                .get(&(self.after + i as u64 + 1))
                .map_or(i, |&slot| (slot - self.after) as usize - 1);
            if destination != i
                && !matches!(
                    old.kind,
                    Kind::StepStarted {
                        inline: Some(true),
                        ..
                    } | Kind::StepCompleted { .. }
                        | Kind::StepFailed { .. }
                )
            {
                return Ok(None);
            }
            let next = &self.corrected[destination];
            if seen[destination]
                || next.run_id != old.run_id
                || next.spec_version != old.spec_version
                || next.correlation_id != old.correlation_id
                || next.created_at != old.created_at
                || next.consumed_through != old.consumed_through
                || next.kind != old.kind
            {
                return Ok(None);
            }
            expected.push(destination);
            seen[destination] = true;
        }
        let admitted: HashSet<_> = self.admitted.iter().copied().collect();
        let mut required = expected.into_iter().peekable();
        for &i in &order {
            if seen[i] {
                if required.next() != Some(i) {
                    return Ok(None);
                }
                continue;
            }
            let event = &self.corrected[i];
            if matches!(event.kind, Kind::RunCreated { .. } | Kind::RunStarted) {
                return Ok(None);
            }
            if required.peek().is_some()
                && !(admitted.contains(&(self.after + i as u64 + 1))
                    && matches!(
                        event.kind,
                        Kind::Noop | Kind::HookReceived { .. } | Kind::HookDisposed { .. }
                    ))
            {
                return Ok(None);
            }
        }
        Ok(Some((order, seen)))
    }
}

fn decide<P: Clone>(
    state: &mut Replay<P>,
    hooks: &HookInterest<P>,
) -> Result<Decision<P>, &'static str> {
    if state.report.status != Status::Running {
        return Err("simulator run not running");
    }
    if let Some(error) = state.report.error.take() {
        return Ok(Decision::Fail { error });
    }
    // A guest may report many pending hooks. Index by operation ID once,
    // since a token can be reused after disposal and wire order can vary.
    let mut metadata = std::collections::HashMap::with_capacity(hooks.metadata.len());
    for (id, value) in &hooks.metadata {
        if metadata.insert(*id, value).is_some() {
            return Err("duplicate hook metadata");
        }
    }
    let mut aborts = std::collections::HashMap::with_capacity(hooks.aborts.len());
    for (id, value) in &hooks.aborts {
        if aborts.insert(*id, value).is_some() {
            return Err("duplicate abort request");
        }
    }
    let mut items = Vec::with_capacity(state.claims.len());
    for (op, claim) in &state.claims {
        let correlation_id = claim.operation.correlation_id.clone();
        let has_created_event = claim.created;
        // The terminal write releases ordinary hooks. Disposed hooks may
        // need an earlier release (retention or a later same-token claim).
        let disposed = matches!(&claim.operation.effect, Effect::Listen { id, .. } if hooks.disposed.contains(id));
        let abort = aborts.remove(op);
        if abort.is_some() && !claim.hook_options.abort_signal {
            return Err("abort request without controller");
        }
        if has_created_event && state.report.result.is_some() && !disposed && abort.is_none() {
            continue;
        }
        let item = match &claim.operation.effect {
            Effect::Resource { .. } if state.report.result.is_some() => continue,
            Effect::Resource { call, .. } => match call {
                Resource::Rate {
                    key,
                    limit,
                    period_ms,
                    burst,
                    expires_at,
                    allow_reserved_key,
                } => Invocation::Rate {
                    correlation_id,
                    has_created_event,
                    key: key.clone(),
                    limit: *limit,
                    period_ms: *period_ms,
                    burst: *burst,
                    expires_at: *expires_at,
                    allow_reserved_key: *allow_reserved_key,
                },
                Resource::Lock {
                    key,
                    concurrency,
                    lease_ttl_ms,
                    allow_reserved_key,
                } => Invocation::Lock {
                    correlation_id,
                    has_created_event,
                    key: key.clone(),
                    concurrency: *concurrency,
                    lease_ttl_ms: *lease_ttl_ms,
                    allow_reserved_key: *allow_reserved_key,
                },
                Resource::Release { acquisition } => {
                    let held = state
                        .held
                        .get(acquisition)
                        .ok_or("missing lock acquisition")?;
                    Invocation::LockRelease {
                        correlation_id,
                        key: held.key.clone(),
                        fencing_token: held.fencing_token,
                        acquired_slot: held.acquired_slot,
                    }
                }
            },
            Effect::Step { name, input, .. } => Invocation::Step {
                correlation_id,
                has_created_event,
                inline_retry: claim
                    .operation
                    .retry_after
                    .filter(|_| claim.inline)
                    .map(|due| (claim.operation.starts, due)),
                step_name: name.clone(),
                args: input.clone(),
            },
            Effect::Arm { deadline_ms, .. } => Invocation::Wait {
                correlation_id,
                has_created_event,
                resume_at: *deadline_ms,
            },
            Effect::Listen { id, token } => Invocation::Hook {
                start_hook: state
                    .start_hook
                    .as_ref()
                    .is_some_and(|s| s.hook_id == correlation_id),
                correlation_id,
                has_created_event,
                token: token.clone(),
                token_retention_until: claim.token_retention_until,
                abort_reason: abort.cloned(),
                abort_requested: abort.is_some(),
                force: claim.hook_options.force,
                is_system: claim.hook_options.is_system,
                is_webhook: claim.hook_options.is_webhook,
                metadata: if has_created_event {
                    None
                } else {
                    metadata.remove(id).cloned()
                },
                has_conflict_awaiter: hooks.registrations.contains(id),
                observed: hooks.payloads.contains(id),
                disposed,
            },
            Effect::SetAttributes {
                changes,
                allow_reserved,
                ..
            } => Invocation::Attribute {
                correlation_id,
                changes: changes.clone(),
                allow_reserved_attributes: *allow_reserved,
            },
            _ => return Err("unsupported simulator invocation"),
        };
        items.push(item);
    }
    match state.report.result.take() {
        Some(output) => Ok(Decision::Complete {
            output,
            drain: items,
        }),
        None if items.is_empty() => Err("empty simulator suspension"),
        None => Ok(Decision::Suspend(items)),
    }
}

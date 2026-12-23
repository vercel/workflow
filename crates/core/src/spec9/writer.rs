//! Fenced spec 9 writer. One instance per orchestrator delivery,
//! independent of guest restarts. The host keeps the payloads and does I/O.
use super::Error;
use std::collections::VecDeque;
pub mod batch;
pub mod speculative;

const MAX_SLOT: u64 = (1 << 53) - 1;

#[derive(Debug, Clone, PartialEq, Eq)]
#[cfg_attr(
    feature = "serde",
    derive(serde::Deserialize),
    serde(rename_all = "camelCase")
)]
pub struct Key {
    pub event_type: String,
    pub correlation_id: Option<String>,
}

#[derive(Debug)]
#[cfg_attr(
    feature = "serde",
    derive(serde::Deserialize),
    serde(rename_all = "camelCase")
)]
pub struct Intent {
    pub key: Key,
    pub event_count: Option<u64>,
    pub consumed_through: Option<u64>,
    pub required: bool,
    pub ahead: bool,
}

/// Error classification belongs to the World adapter. An unanswered write
/// might already have committed. Resending it can itself lose the fence.
#[derive(Debug)]
#[cfg_attr(
    feature = "serde",
    derive(serde::Deserialize),
    serde(rename_all = "camelCase", rename_all_fields = "camelCase")
)]
pub enum Failure {
    Refused,
    Superseded,
    Unknown,
    Transient { now_ms: u64, retry_after_ms: u64 },
}

#[derive(Debug)]
#[cfg_attr(
    feature = "serde",
    derive(serde::Deserialize),
    serde(rename_all = "camelCase", rename_all_fields = "camelCase")
)]
pub enum Input {
    Load {
        seq: u64,
        seq_in_band: u64,
        keep_fence: bool,
    },
    Observe {
        slot: u64,
        key: Option<Key>,
    },
    Queue(Intent),
    QueueBatch {
        items: Vec<batch::Item>,
        event_count: Option<u64>,
    },
    QueueAhead {
        items: Vec<speculative::Item>,
        event_count: Option<u64>,
        join: Option<u64>,
    },
    /// Observed transport latency, never a workflow clock. Ask once when
    /// an unsent ticket reaches the head, after its predecessor settled.
    Collect {
        ticket: u64,
        previous_ms: u32,
    },
    AheadAccepted {
        ticket: u64,
        results: Vec<Option<speculative::Receipt>>,
        allocated: Option<u64>,
        has_more: bool,
    },
    Begin {
        ticket: u64,
        committed_start: bool,
    },
    Accepted {
        ticket: u64,
        slot: Option<u64>,
        key: Option<Key>,
        allocated: Option<u64>,
        has_more: bool,
    },
    BatchAccepted {
        ticket: u64,
        results: Vec<Option<batch::Receipt>>,
        allocated: Option<u64>,
        has_more: bool,
    },
    Failed {
        ticket: u64,
        failure: Failure,
    },
    Retry {
        ticket: u64,
        now_ms: u64,
    },
    Restrict,
    RetainOutcomes {
        ticket: u64,
        committed: Vec<bool>,
    },
    Halt,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[cfg_attr(
    feature = "serde",
    derive(serde::Serialize),
    serde(rename_all = "camelCase")
)]
pub struct Plan {
    pub ticket: u64,
    pub expected_seq_in_band: u64,
    pub event_count: u64,
    /// Reuse submitted bytes only after validating the whole batch.
    pub omit_payload_echo: bool,
    #[cfg_attr(feature = "serde", serde(skip_serializing_if = "Option::is_none"))]
    pub consumed_through: Option<u64>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
#[cfg_attr(
    feature = "serde",
    derive(serde::Serialize),
    serde(rename_all = "camelCase")
)]
pub enum Action {
    Ready,
    Queued(u64),
    #[cfg_attr(feature = "serde", serde(rename_all = "camelCase"))]
    Collect {
        idle_ms: u32,
        limit_ms: u32,
    },
    Write(Plan),
    Accepted {
        fresh: bool,
    },
    BatchAccepted {
        fresh: Vec<bool>,
    },
    AheadAccepted {
        fresh: Vec<bool>,
        stop: Option<(usize, speculative::Stop)>,
    },
    Refused,
    Discard,
    Retained(Vec<usize>),
    RetryAt(u64),
    Superseded,
    Redeliver,
    Halted,
}

#[derive(Debug)]
#[cfg_attr(
    feature = "serde",
    derive(serde::Serialize),
    serde(rename_all = "camelCase")
)]
pub struct View {
    pub action: Action,
    /// The queued ticket is still eligible for collection. False seals
    /// any open collection window, including when a fan-out joins.
    pub collect: bool,
    pub expected: Option<u64>,
    pub highest: u64,
    pub predicted: u64,
    pub awaited: usize,
}

#[derive(Default)]
#[cfg_attr(
    feature = "serde",
    derive(serde::Deserialize),
    serde(rename_all = "camelCase")
)]
pub struct Resend {
    pub window_ms: u64,
    pub deadline_ms: Option<u64>,
}

struct Flight {
    plan: Plan,
    known_at_send: u64,
    echoed: u64,
    until: Option<u64>,
    retry_at: Option<u64>,
    backoff: u64,
}

enum Request {
    Single(Intent),
    Ahead(speculative::Group),
    Creations {
        keys: Vec<Key>,
        event_count: Option<u64>,
    },
}

impl Request {
    fn keys(&self) -> &[Key] {
        match self {
            Self::Single(op) => std::slice::from_ref(&op.key),
            Self::Ahead(group) => &group.keys,
            Self::Creations { keys, .. } => keys,
        }
    }
    fn ahead(&self) -> bool {
        matches!(
            self,
            Self::Ahead(_) | Self::Single(Intent { ahead: true, .. })
        )
    }
    fn required(&self) -> bool {
        matches!(
            self,
            Self::Ahead(_) | Self::Single(Intent { required: true, .. })
        )
    }
    fn positions(&self) -> (Option<u64>, Option<u64>) {
        match self {
            Self::Single(op) => (op.event_count, op.consumed_through),
            Self::Ahead(group) => (group.event_count, None),
            Self::Creations { event_count, .. } => (*event_count, None),
        }
    }
}

#[derive(Default)]
pub struct Writer {
    outcome_barrier: bool,
    resolved_batch_reports: bool,
    serial_batch_target: u64,
    after_start: bool,
    depth: usize,
    resend: Resend,
    expected: Option<u64>,
    highest: u64,
    complete: u64,
    last_mark: u64,
    marked: Option<bool>,
    queue: VecDeque<(u64, Request)>,
    pending: usize,
    next_ticket: u64,
    awaited: usize,
    flight: Option<Flight>,
    restricted: bool,
    stopped: Option<Action>,
}

impl Writer {
    /// Optional World preference for pipelining large serial writes. This
    /// counts opaque payload bytes, not metadata or speculative depth.
    /// Zero preserves the usual depth- and size-bounded grouping.
    pub fn with_serial_batch_target(mut self, bytes: u64) -> Self {
        self.serial_batch_target = bytes;
        self
    }

    pub fn with_resolved_batch_reports(mut self, supported: bool) -> Self {
        self.resolved_batch_reports = supported;
        self
    }

    pub fn with_speculation(mut self, depth: usize, outcome_barrier: bool) -> Self {
        self.depth = depth;
        self.outcome_barrier = outcome_barrier;
        self
    }
    pub fn new(resend: Resend) -> Self {
        Self {
            resend,
            ..Self::default()
        }
    }

    /// The host must call this before every send and acknowledge the ticket
    /// before releasing its successor. Protocol errors poison the writer.
    pub fn advance(&mut self, input: Input) -> Result<View, Error> {
        let action = match &self.stopped {
            Some(action) => action.clone(),
            None => self.apply(input).map_err(|reason| {
                self.stop(Action::Halted);
                Error {
                    slot: self.highest,
                    reason,
                }
            })?,
        };
        let covered = self.flight.as_ref().map_or(0, |f| f.echoed.count_ones());
        let collect = self.outcome_barrier
            && !self.restricted
            && matches!(
                (&action, self.queue.back()),
                (Action::Queued(ticket), Some((tail, Request::Ahead(group))))
                    if ticket == tail && group.can_collect(self.depth, self.serial_batch_target)
            );
        Ok(View {
            action,
            collect,
            expected: self.expected,
            highest: self.highest,
            predicted: self.highest + self.pending as u64 + 1 - u64::from(covered),
            awaited: self.awaited,
        })
    }

    fn apply(&mut self, input: Input) -> Result<Action, &'static str> {
        match input {
            Input::Load {
                seq,
                seq_in_band,
                keep_fence,
            } => {
                self.after_start = false;
                // A resilient start can have no physical slots yet while
                // reserving the in-band position of run_created.
                if self.flight.is_some()
                    || seq > MAX_SLOT
                    || seq_in_band > seq.max(1)
                    || (keep_fence && self.expected.is_none())
                {
                    return Err("invalid or concurrent fence snapshot");
                }
                // A speculative decision cannot adopt a competing writer's
                // newer fence just because an exclusive read saw it.
                if !keep_fence && self.awaited == self.pending {
                    self.expected = Some(seq_in_band);
                }
                self.complete = seq;
                self.highest = self.highest.max(seq);
            }
            Input::Observe { slot, key } => {
                if slot > MAX_SLOT {
                    return Err("invalid observed slot");
                }
                if slot > self.highest {
                    self.highest = slot;
                    if let Some(flight) = self.flight.as_mut() {
                        if let Some(index) = self.queue[0]
                            .1
                            .keys()
                            .iter()
                            .position(|k| Some(k) == key.as_ref())
                        {
                            flight.echoed |= 1 << index;
                        }
                    }
                }
            }
            Input::Queue(intent) => {
                if intent.ahead && !intent.required {
                    return Err("speculative write must be required");
                }
                return self.enqueue(Request::Single(intent));
            }
            Input::QueueBatch { items, event_count } => {
                return self.enqueue(Request::Creations {
                    keys: batch::validate(items)?,
                    event_count,
                });
            }
            Input::QueueAhead {
                items,
                event_count,
                join,
            } => {
                let group = speculative::Group::new(items, event_count)?;
                let outcome = speculative::outcome(&group.keys[0]);
                if outcome && group.mark().is_some() && self.awaited > 0 {
                    return Err("marked outcome behind an unanswered awaited write");
                }
                // A sequential start can ride with its preceding outcome.
                // Additional fan-out starts each consume one depth slot.
                let ids = self
                    .queue
                    .iter()
                    .filter(|(_, r)| r.ahead())
                    .flat_map(|(_, r)| r.keys())
                    .filter(|k| speculative::outcome(k))
                    .chain(group.keys.iter().skip(usize::from(!outcome)))
                    .filter_map(|k| k.correlation_id.as_deref());
                if !super::ahead::within_depth(self.depth, ids) {
                    return Err("run-ahead depth exceeded");
                }
                if self.outcome_barrier {
                    if let Some((ticket, Request::Ahead(open))) = self.queue.back_mut() {
                        if Some(*ticket) == join
                            && self
                                .flight
                                .as_ref()
                                .is_none_or(|f| f.plan.ticket != *ticket)
                            && open.fits(&group, self.depth, self.serial_batch_target)
                        {
                            self.pending += group.keys.len();
                            open.join(group);
                            return Ok(Action::Queued(*ticket));
                        }
                    }
                }
                return self.enqueue(Request::Ahead(group));
            }
            Input::Collect {
                ticket,
                previous_ms,
            } => {
                let Some((head, Request::Ahead(group))) = self.queue.front() else {
                    return Err("expected a speculative ticket");
                };
                if ticket != *head || self.flight.is_some() {
                    return Err("collection out of order");
                }
                if self.restricted
                    || !self.outcome_barrier
                    || self.queue.len() != 1
                    || !group.can_collect(self.depth, self.serial_batch_target)
                {
                    return Ok(Action::Ready);
                }
                // Only the initial start receipt unblocks a short chain
                // with no earlier batch to overlap. In steady state send
                // queued work promptly: refilling the window at every
                // depth boundary serializes execution with persistence.
                if !self.after_start && group.keys.len() > 1 {
                    return Ok(Action::Ready);
                }
                if !self.after_start || previous_ms < 24 {
                    return Ok(Action::Collect {
                        idle_ms: 0,
                        limit_ms: 0,
                    });
                }
                return Ok(Action::Collect {
                    idle_ms: (previous_ms / 4).min(10),
                    limit_ms: previous_ms.min(48),
                });
            }
            Input::Begin {
                ticket,
                committed_start,
            } => {
                let (front, intent) = self.queue.front().ok_or("no queued write")?;
                if self.flight.is_some() || ticket != *front {
                    return Err("write out of order");
                }
                if self.restricted
                    && !(committed_start
                        && intent.keys().iter().all(|key| {
                            matches!(
                                key.event_type.as_str(),
                                "step_completed" | "step_failed" | "step_retrying"
                            )
                        }))
                {
                    self.release();
                    return Ok(Action::Discard);
                }
                let (event_count, consumed_through) = intent.positions();
                if let Request::Ahead(group) = intent {
                    group.check_marks(self.last_mark, self.highest)?;
                    let marked = group.mark().is_some();
                    if self.marked.replace(marked).is_some_and(|m| m != marked) {
                        return Err("speculative ordering mode changed");
                    }
                }
                let plan = Plan {
                    ticket,
                    expected_seq_in_band: self.expected.ok_or("missing fence snapshot")?,
                    event_count: event_count.unwrap_or_default().max(self.complete),
                    omit_payload_echo: self.resolved_batch_reports
                        && self.outcome_barrier
                        && matches!(intent, Request::Ahead(group) if group.keys.len() > 1),
                    consumed_through,
                };
                // The read cursor can cover writes not yet consumed by the
                // guest. Never raise a consumption mark to match that cursor.
                if plan.event_count > self.highest
                    || plan
                        .consumed_through
                        .is_some_and(|n| n > self.highest || n < self.last_mark)
                {
                    return Err("invalid write position");
                }
                self.flight = Some(Flight {
                    plan,
                    known_at_send: self.highest,
                    echoed: 0,
                    until: None,
                    retry_at: None,
                    backoff: 250,
                });
                return Ok(Action::Write(plan));
            }
            Input::Accepted {
                ticket,
                slot,
                key,
                allocated,
                has_more,
            } => {
                let flight = self.sent(ticket)?;
                let Request::Single(intent) = &self.queue[0].1 else {
                    return Err("expected batch receipt");
                };
                if key.is_some() != slot.is_some()
                    || key.as_ref().is_some_and(|k| {
                        // The World may decide a call on creation or move a
                        // late reservation. Only its own correlation can reply.
                        k != &intent.key
                            && !(k.correlation_id.is_some()
                                && k.correlation_id == intent.key.correlation_id
                                && matches!(
                                    (intent.key.event_type.as_str(), k.event_type.as_str()),
                                    ("hook_created", "hook_conflict")
                                        | ("rate_created", "rate_acquired" | "rate_failed")
                                        | ("rate_acquired", "rate_created" | "rate_failed")
                                        | ("lock_created", "lock_acquired" | "lock_failed")
                                        | ("lock_acquired", "lock_failed")
                                ))
                    })
                    || slot.is_some_and(|n| !(1..=MAX_SLOT).contains(&n))
                {
                    return Err("invalid write receipt");
                }
                // A feed echo after send does not turn a fresh append into
                // a duplicate. Only the pre-send slot bound can do that.
                let count = allocated
                    .unwrap_or_else(|| u64::from(slot.is_none_or(|s| s > flight.known_at_send)));
                if count > 1 || flight.plan.expected_seq_in_band + count > MAX_SLOT {
                    return Err("invalid single-write allocation");
                }
                self.expected = Some(flight.plan.expected_seq_in_band + count);
                if count == 1 {
                    if let Some(mark) = intent.consumed_through {
                        self.last_mark = mark;
                    }
                }
                if let Some(slot) = slot {
                    self.highest = self.highest.max(slot);
                    if !has_more {
                        self.complete = self.complete.max(slot);
                    }
                }
                let fresh_start = count == 1
                    && !has_more
                    && intent.required
                    && intent.key.event_type == "run_started"
                    && slot.is_some();
                self.release();
                self.after_start = fresh_start;
                return Ok(Action::Accepted { fresh: count == 1 });
            }
            Input::AheadAccepted {
                ticket,
                results,
                allocated,
                has_more,
            } => {
                let flight = self.sent(ticket)?;
                let Request::Ahead(group) = &self.queue[0].1 else {
                    return Err("expected speculative ticket");
                };
                let (answer, stop) = group.settle(
                    results,
                    allocated,
                    flight.known_at_send,
                    flight.plan.omit_payload_echo,
                )?;
                let mark = group.mark();
                self.finish_batch(&answer, has_more)?;
                if stop.is_some() {
                    self.stop(Action::Halted);
                } else if let Some(mark) = mark {
                    self.last_mark = mark;
                }
                return Ok(Action::AheadAccepted {
                    fresh: answer.fresh,
                    stop,
                });
            }
            Input::BatchAccepted {
                ticket,
                results,
                allocated,
                has_more,
            } => {
                let flight = self.sent(ticket)?;
                let Request::Creations { keys, .. } = &self.queue[0].1 else {
                    return Err("expected single receipt");
                };
                let answer = batch::settle(keys, results, allocated, flight.known_at_send)?;
                self.finish_batch(&answer, has_more)?;
                return Ok(Action::BatchAccepted {
                    fresh: answer.fresh,
                });
            }
            Input::Failed { ticket, failure } => {
                self.sent(ticket)?;
                return Ok(match failure {
                    Failure::Superseded => self.stop(Action::Superseded),
                    Failure::Refused
                        if !self.queue[0].1.required()
                            && self.flight.as_ref().unwrap().until.is_none() =>
                    {
                        self.release();
                        Action::Refused
                    }
                    Failure::Refused => self.stop(Action::Halted),
                    Failure::Unknown => self.stop(Action::Redeliver),
                    Failure::Transient {
                        now_ms,
                        retry_after_ms,
                    } => {
                        let flight = self.flight.as_mut().unwrap();
                        let until = *flight
                            .until
                            .get_or_insert_with(|| now_ms.saturating_add(self.resend.window_ms));
                        let at = now_ms.saturating_add(flight.backoff.max(retry_after_ms));
                        if at > until
                            || self
                                .resend
                                .deadline_ms
                                .is_some_and(|deadline| at >= deadline)
                        {
                            self.stop(Action::Redeliver)
                        } else {
                            flight.backoff = (flight.backoff * 2).min(4000);
                            flight.retry_at = Some(at);
                            Action::RetryAt(at)
                        }
                    }
                });
            }
            Input::Retry { ticket, now_ms } => {
                let flight = self.flight.as_mut().ok_or("missing retry")?;
                if ticket != flight.plan.ticket
                    || flight.retry_at.take().is_none_or(|at| at > now_ms)
                {
                    return Err("invalid or early retry");
                }
                if now_ms > flight.until.unwrap()
                    || self
                        .resend
                        .deadline_ms
                        .is_some_and(|deadline| now_ms >= deadline)
                {
                    return Ok(self.stop(Action::Redeliver));
                }
                return Ok(Action::Write(flight.plan));
            }
            Input::Restrict => self.restricted = true,
            Input::RetainOutcomes { ticket, committed } => {
                let Some((front, Request::Ahead(group))) = self.queue.front_mut() else {
                    return Err("expected pending speculative group");
                };
                if !self.restricted || self.flight.is_some() || *front != ticket {
                    return Err("cannot restrict this group");
                }
                let kept = group.restrict(&committed)?;
                self.pending -= committed.len() - kept.len();
                if kept.is_empty() {
                    self.release();
                }
                return Ok(Action::Retained(kept));
            }
            Input::Halt => return Ok(self.stop(Action::Halted)),
        }
        Ok(Action::Ready)
    }

    fn finish_batch(
        &mut self,
        answer: &batch::Settlement,
        has_more: bool,
    ) -> Result<(), &'static str> {
        let expected = self.flight.as_ref().unwrap().plan.expected_seq_in_band + answer.allocated;
        if expected > MAX_SLOT {
            return Err("batch fence overflow");
        }
        self.expected = Some(expected);
        self.highest = self.highest.max(answer.highest);
        if !has_more {
            self.complete = self.complete.max(answer.highest);
        }
        self.release();
        Ok(())
    }

    fn sent(&self, ticket: u64) -> Result<&Flight, &'static str> {
        self.flight
            .as_ref()
            .filter(|f| f.plan.ticket == ticket && f.retry_at.is_none())
            .ok_or("unexpected write reply")
    }
    fn enqueue(&mut self, request: Request) -> Result<Action, &'static str> {
        self.next_ticket = self
            .next_ticket
            .checked_add(1)
            .ok_or("writer ticket overflow")?;
        self.pending += request.keys().len();
        if !request.ahead() {
            self.awaited += request.keys().len();
        }
        self.queue.push_back((self.next_ticket, request));
        Ok(Action::Queued(self.next_ticket))
    }
    fn release(&mut self) {
        self.after_start = false;
        let (_, intent) = self.queue.pop_front().unwrap();
        self.pending -= intent.keys().len();
        if !intent.ahead() {
            self.awaited -= intent.keys().len();
        }
        self.flight = None;
    }
    fn stop(&mut self, action: Action) -> Action {
        self.flight = None;
        self.queue.clear();
        self.pending = 0;
        self.awaited = 0;
        self.stopped = Some(action.clone());
        action
    }
}

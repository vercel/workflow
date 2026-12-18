//! Experimental, synchronous, per-run decision engine. No clocks, I/O or guest code.
//! This turn log is a prototype format, independent of the production event log.

mod checkpoint;
pub mod policy;
pub mod spec9;
pub use checkpoint::Checkpoint;

#[cfg(feature = "serde")]
use serde::{Deserialize, Serialize};
use std::{collections::HashMap, fmt, mem, vec};

/// One logical batch of resolutions, applied before the guest runs again.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
#[cfg_attr(feature = "serde", derive(Serialize, Deserialize))]
pub struct Turn<P = i32> {
    pub now_ms: u64,
    pub jobs: Vec<Job<P>>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
#[cfg_attr(feature = "serde", derive(Serialize, Deserialize))]
pub enum Job<P = i32> {
    Step {
        id: u32,
        value: P,
    },
    Timer {
        id: u32,
    },
    Attributes {
        id: u32,
    },
    Hook {
        id: u32,
        value: P,
    },
    AttemptSucceeded {
        id: u32,
        attempt: u32,
        value: P,
    },
    // Control inputs occupy their own durable turn. They never poll the guest.
    AttemptFailed {
        id: u32,
        attempt: u32,
        retryable: bool,
        reason: String,
    },
    RetryDue {
        id: u32,
        attempt: u32,
    },
    Cancel {},
}

#[derive(Clone, Debug, PartialEq, Eq)]
#[cfg_attr(feature = "serde", derive(Serialize, Deserialize))]
pub struct RetryingStep<P = i32> {
    pub name: String,
    pub input: P,
    /// Additional attempts after the first.
    pub max_retries: u32,
    pub delay_ms: u64,
}

#[derive(Debug)]
#[cfg_attr(feature = "serde", derive(Serialize, Deserialize))]
pub enum Call<P = i32> {
    Step { name: String, input: P },
    Sleep { delay_ms: u64 },
    Hook { token: String },
    SetAttributes { changes: P, allow_reserved: bool },
    Resource(spec9::Resource),
    RetryingStep(RetryingStep<P>),
}

/// Calls are in guest issue order. `None` means the guest is blocked.
#[derive(Debug, Default)]
#[cfg_attr(feature = "serde", derive(Serialize, Deserialize))]
pub struct Reply<P = i32> {
    pub calls: Vec<Call<P>>,
    pub result: Option<P>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
#[cfg_attr(feature = "serde", derive(Serialize, Deserialize))]
pub enum Effect<P = i32> {
    Resource {
        id: u32,
        call: spec9::Resource,
    },
    Step {
        id: u32,
        name: String,
        input: P,
    },
    Arm {
        id: u32,
        deadline_ms: u64,
    },
    Listen {
        id: u32,
        token: String,
    },
    SetAttributes {
        id: u32,
        changes: P,
        allow_reserved: bool,
    },
    Attempt {
        id: u32,
        attempt: u32,
        step: RetryingStep<P>,
    },
    RetryAt {
        id: u32,
        attempt: u32,
        deadline_ms: u64,
    },
}

/// Run-level outcomes which do not return a guest value. On commit, the host
/// releases open hooks and outstanding timers and stops dispatching work.
#[derive(Clone, Debug, PartialEq, Eq)]
#[cfg_attr(feature = "serde", derive(Serialize, Deserialize))]
pub enum Terminal {
    Cancelled,
    Failed {
        id: u32,
        attempt: u32,
        reason: String,
    },
}

/// Persist the entire turn, even when it issued no new effects.
#[derive(Clone, Debug, PartialEq, Eq)]
#[cfg_attr(feature = "serde", derive(Serialize, Deserialize))]
pub struct Record<P = i32> {
    pub turn: Turn<P>,
    pub effects: Vec<Effect<P>>,
    pub result: Option<P>,
    #[cfg_attr(
        feature = "serde",
        serde(default, skip_serializing_if = "Option::is_none")
    )]
    pub terminal: Option<Terminal>,
}

#[derive(Debug)]
#[cfg_attr(feature = "serde", derive(Serialize, Deserialize))]
pub enum Input<P = i32> {
    /// Supply history only on a fresh engine, oldest first, followed by one live turn.
    Deliver {
        history: Vec<Record<P>>,
        turn: Turn<P>,
    },
    /// Replay a verified suffix starting at the restored engine's turn count.
    /// `after` counts complete decisions, not events or guest activations.
    Resume {
        after: usize,
        history: Vec<Record<P>>,
        turn: Turn<P>,
    },
    Reply(Reply<P>),
}

/// Guest-visible work. The adapter resolves futures by ID; it does not need
/// to distinguish an initial step, a successful retry or a hook receipt.
#[derive(Debug)]
#[cfg_attr(feature = "serde", derive(Serialize, Deserialize))]
pub struct Activation<P = i32> {
    pub now_ms: u64,
    pub jobs: Vec<Resolution<P>>,
}

#[derive(Debug, PartialEq, Eq)]
#[cfg_attr(feature = "serde", derive(Serialize, Deserialize))]
pub struct Resolution<P = i32> {
    pub id: u32,
    /// Timers resolve without a value.
    pub value: Option<P>,
}

#[derive(Debug)]
#[cfg_attr(feature = "serde", derive(Serialize, Deserialize))]
pub enum Action<P = i32> {
    /// The guest can correlate its nth new call with `first_id + n` within this turn.
    Activate { first_id: u32, turn: Activation<P> },
    /// The host must persist this before dispatching effects or delivering again.
    Commit(Record<P>),
}

#[derive(Debug)]
#[cfg_attr(feature = "serde", derive(Serialize))]
pub struct Error {
    pub turn_index: usize,
    pub reason: &'static str,
}

impl fmt::Display for Error {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "turn {}: {}", self.turn_index, self.reason)
    }
}

impl std::error::Error for Error {}

#[derive(Clone, Debug)]
#[cfg_attr(feature = "serde", derive(Serialize, Deserialize))]
enum Pending<P> {
    Resource,
    Step,
    Attributes,
    Timer(u64),
    Hook,
    Attempt {
        step: RetryingStep<P>,
        attempt: u32,
    },
    Backoff {
        step: RetryingStep<P>,
        attempt: u32,
        deadline_ms: u64,
    },
}

type Control<P> = (Vec<Effect<P>>, Option<Terminal>);

#[derive(Default)]
enum Phase<P> {
    #[default]
    Idle,
    Replay(Vec<Effect<P>>),
    Live(Turn<P>),
    Closed,
}

#[derive(Default)]
pub struct Engine<P = i32> {
    phase: Phase<P>,
    turn_index: usize,
    now_ms: u64,
    next_id: u32,
    pending: HashMap<u32, Pending<P>>,
    history: vec::IntoIter<Record<P>>,
    live: Option<Turn<P>>,
}

// Payloads are opaque to scheduling. Replay compares logical values, never
// storage frames (which can differ on every encryption of the same input).
impl<P: Clone + Eq> Engine<P> {
    /// After a commit, only pending retries can re-emit an earlier input.
    /// Hosts using payload handles may release everything else at that point.
    pub fn retained_inputs(&self) -> impl Iterator<Item = &P> {
        self.pending.values().filter_map(|pending| match pending {
            Pending::Attempt { step, .. } | Pending::Backoff { step, .. } => Some(&step.input),
            _ => None,
        })
    }

    /// Advance one side of the guest handshake. Errors close the session: discard
    /// it and restore from committed history, never reuse partially applied jobs.
    pub fn advance(&mut self, input: Input<P>) -> Result<Action<P>, Error> {
        self.transition(input).map_err(|reason| {
            self.phase = Phase::Closed;
            Error {
                turn_index: self.turn_index,
                reason,
            }
        })
    }

    fn transition(&mut self, input: Input<P>) -> Result<Action<P>, &'static str> {
        match (mem::replace(&mut self.phase, Phase::Closed), input) {
            (Phase::Idle, input) => {
                let (history, turn) = match input {
                    Input::Deliver { history, turn } => {
                        if self.turn_index != 0 && !history.is_empty() {
                            return Err("history on a retained session");
                        }
                        (history, turn)
                    }
                    Input::Resume {
                        after,
                        history,
                        turn,
                    } => {
                        if after == 0 || after != self.turn_index {
                            return Err("checkpoint position mismatch");
                        }
                        (history, turn)
                    }
                    Input::Reply(_) => return Err("unexpected guest or host input"),
                };
                if history.len() >= usize::MAX - self.turn_index {
                    return Err("turn index overflow");
                }
                self.history = history.into_iter();
                self.live = Some(turn);
                self.activate()
            }
            (Phase::Replay(expected), Input::Reply(reply)) => {
                if reply.result.is_some() || self.decide(false, reply.calls)? != expected {
                    return Err("replay diverged");
                }
                self.turn_index += 1;
                self.activate()
            }
            (Phase::Live(turn), Input::Reply(reply)) => {
                let effects = self.decide(reply.result.is_some(), reply.calls)?;
                Ok(self.commit(Record {
                    turn,
                    effects,
                    result: reply.result,
                    terminal: None,
                }))
            }
            (Phase::Closed, _) => Err("session closed"),
            _ => Err("unexpected guest or host input"),
        }
    }

    fn commit(&mut self, record: Record<P>) -> Action<P> {
        self.turn_index += 1;
        self.phase = if record.result.is_some() || record.terminal.is_some() {
            self.pending.clear();
            Phase::Closed
        } else {
            Phase::Idle
        };
        Action::Commit(record)
    }

    fn activate(&mut self) -> Result<Action<P>, &'static str> {
        // A long run of failed attempts and timer wakes can be replayed without
        // crossing the guest boundary or recursing once per recorded decision.
        loop {
            let (turn, expected) = match self.history.next() {
                Some(record) => {
                    if record.result.is_some() || record.terminal.is_some() {
                        return Err("history already completed");
                    }
                    (record.turn, Some(record.effects))
                }
                None => {
                    // A suspended session can outlive its cold replay by hours.
                    // Release the exhausted prefix's backing allocation now.
                    self.history = Default::default();
                    (self.live.take().expect("one live turn per delivery"), None)
                }
            };
            if turn.now_ms < self.now_ms {
                return Err("clock moved backwards");
            }
            if self.turn_index != 0 && turn.jobs.is_empty() {
                return Err("empty resume");
            }
            self.now_ms = turn.now_ms;
            if let Some((effects, terminal)) = self.control(&turn.jobs)? {
                if let Some(expected) = expected {
                    if terminal.is_some() || effects != expected {
                        return Err("replay diverged");
                    }
                    self.turn_index += 1;
                    continue;
                }
                return Ok(self.commit(Record {
                    turn,
                    effects,
                    result: None,
                    terminal,
                }));
            }
            let activation = self.resolve(&turn)?;
            self.phase = match expected {
                Some(effects) => Phase::Replay(effects),
                None => Phase::Live(turn),
            };
            return Ok(Action::Activate {
                first_id: self.next_id,
                turn: activation,
            });
        }
    }

    fn resolve(&mut self, turn: &Turn<P>) -> Result<Activation<P>, &'static str> {
        let mut jobs = Vec::with_capacity(turn.jobs.len());
        for job in &turn.jobs {
            let (id, value) = match *job {
                Job::Step { id, ref value } => match self.pending.remove(&id) {
                    Some(Pending::Step) => (id, Some(value.clone())),
                    _ => return Err("unexpected step resolution"),
                },
                Job::Timer { id } => match self.pending.remove(&id) {
                    Some(Pending::Timer(at)) if at <= self.now_ms => (id, None),
                    Some(Pending::Timer(_)) => return Err("timer fired early"),
                    _ => return Err("unexpected timer resolution"),
                },
                Job::Attributes { id } => match self.pending.remove(&id) {
                    Some(Pending::Attributes) => (id, None),
                    _ => return Err("unexpected attribute acknowledgment"),
                },
                Job::Hook { id, ref value } => {
                    if !matches!(self.pending.remove(&id), Some(Pending::Hook)) {
                        return Err("unexpected hook resolution");
                    }
                    (id, Some(value.clone()))
                }
                Job::AttemptSucceeded {
                    id,
                    attempt,
                    ref value,
                } => {
                    self.running(id, attempt)?;
                    (id, Some(value.clone()))
                }
                _ => return Err("control input must occupy a separate turn"),
            };
            jobs.push(Resolution { id, value });
        }
        Ok(Activation {
            now_ms: turn.now_ms,
            jobs,
        })
    }

    fn running(&mut self, id: u32, attempt: u32) -> Result<RetryingStep<P>, &'static str> {
        match self.pending.remove(&id) {
            Some(Pending::Attempt {
                step,
                attempt: current,
            }) if current == attempt => Ok(step),
            _ => Err("unexpected step attempt"),
        }
    }

    fn dispatch(&mut self, id: u32, attempt: u32, step: RetryingStep<P>) -> Effect<P> {
        self.pending.insert(
            id,
            Pending::Attempt {
                step: step.clone(),
                attempt,
            },
        );
        Effect::Attempt { id, attempt, step }
    }

    fn control(&mut self, jobs: &[Job<P>]) -> Result<Option<Control<P>>, &'static str> {
        let [job] = jobs else { return Ok(None) };
        let effect = match *job {
            Job::Cancel {} => return Ok(Some((vec![], Some(Terminal::Cancelled)))),
            Job::AttemptFailed {
                id,
                attempt,
                retryable,
                ref reason,
            } => {
                let step = match self.pending.get(&id) {
                    Some(Pending::Step) if attempt == 1 => None,
                    _ => Some(self.running(id, attempt)?),
                };
                let Some(step) = step.filter(|s| retryable && attempt <= s.max_retries) else {
                    let failed = Terminal::Failed {
                        id,
                        attempt,
                        reason: reason.clone(),
                    };
                    return Ok(Some((vec![], Some(failed))));
                };
                let attempt = attempt.checked_add(1).ok_or("attempt overflow")?;
                let deadline_ms = self
                    .now_ms
                    .checked_add(step.delay_ms)
                    .ok_or("timer overflow")?;
                self.pending.insert(
                    id,
                    Pending::Backoff {
                        step,
                        attempt,
                        deadline_ms,
                    },
                );
                Effect::RetryAt {
                    id,
                    attempt,
                    deadline_ms,
                }
            }
            Job::RetryDue { id, attempt } => match self.pending.remove(&id) {
                Some(Pending::Backoff {
                    step,
                    attempt: next,
                    deadline_ms,
                }) if next == attempt => {
                    if self.now_ms < deadline_ms {
                        return Err("retry fired early");
                    }
                    self.dispatch(id, attempt, step)
                }
                _ => return Err("unexpected retry wake"),
            },
            _ => return Ok(None),
        };
        Ok(Some((vec![effect], None)))
    }

    fn decide(
        &mut self,
        completed: bool,
        calls: Vec<Call<P>>,
    ) -> Result<Vec<Effect<P>>, &'static str> {
        let effects = self.schedule(calls, self.now_ms, false)?;
        if completed != self.pending.is_empty() {
            return Err("guest completed with pending calls or blocked without one");
        }
        Ok(effects)
    }

    // Production replay shares ID allocation, deadline calculation and
    // request validation, but a completed race can leave other calls open.
    fn schedule(
        &mut self,
        calls: Vec<Call<P>>,
        sleep_origin: u64,
        production: bool,
    ) -> Result<Vec<Effect<P>>, &'static str> {
        let mut effects = Vec::with_capacity(calls.len());
        for call in calls {
            let id = self.next_id;
            self.next_id = id.checked_add(1).ok_or("operation id overflow")?;
            effects.push(match call {
                Call::Resource(call) => {
                    if !production {
                        return Err("resource calls require production history");
                    }
                    self.pending.insert(id, Pending::Resource);
                    Effect::Resource { id, call }
                }
                Call::Step { name, input } => {
                    self.pending.insert(id, Pending::Step);
                    Effect::Step { id, name, input }
                }
                Call::Sleep { delay_ms } => {
                    let deadline_ms = sleep_origin.checked_add(delay_ms).ok_or("timer overflow")?;
                    self.pending.insert(id, Pending::Timer(deadline_ms));
                    Effect::Arm { id, deadline_ms }
                }
                Call::Hook { token } => {
                    if token.is_empty() {
                        return Err("empty hook token");
                    }
                    self.pending.insert(id, Pending::Hook);
                    Effect::Listen { id, token }
                }
                Call::SetAttributes {
                    changes,
                    allow_reserved,
                } => {
                    self.pending.insert(id, Pending::Attributes);
                    Effect::SetAttributes {
                        id,
                        changes,
                        allow_reserved,
                    }
                }
                Call::RetryingStep(step) => self.dispatch(id, 1, step),
            });
        }
        Ok(effects)
    }
}

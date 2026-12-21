//! Non-speculative handoff and queue delivery. Each live decision is single-use. An
//! unknown write outcome, including a lost commit response, requires reload.
use std::{
    env,
    time::{SystemTime, UNIX_EPOCH},
};

use anyhow::{Result, bail, ensure};
use semver::{Version, VersionReq};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use workflow_sdk_core::{
    Activation,
    spec9::{
        Event, GuestReply, HookInterest, Kind, Progress, Status,
        live::{Decision, Input, Invocation, Session},
    },
};
use workflow_sdk_payload::{
    Payload,
    storage::{Compression, SdkCodec},
};

use crate::{Reader, history::checked, timers};

mod hooks;
mod retry;
mod steps;
mod waits;
pub use hooks::Receipts;
pub use retry::{Background, PendingStep, RetryExpiry, RetryMessage, RetryPolicy, StepMessage};
pub use steps::ConcurrentSteps;
pub use workflow_sdk_core::spec9::startup;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Receipt {
    pub token: String,
    pub resume_id: String,
    pub value: Payload,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Request {
    pub run_id: String,
    pub expected_seq: u64,
    pub receipt: Option<Receipt>,
}

/// Bodies run only after the World has committed their claims. A host
/// without a thread-safe executor still supports joins, one body at a time.
pub trait Host {
    /// Diagnostics only. A guest does not choose when a delivery starts.
    fn observe_start(&mut self, _plan: startup::Plan) {}

    fn initialize(&mut self, name: &str, arguments: &Payload) -> Result<()>;
    fn activate(
        &mut self,
        first_id: u32,
        turn: &Activation<Payload>,
        rejected: bool,
    ) -> Result<GuestReply<Payload>>;
    fn execute(
        &mut self,
        name: &str,
        correlation_id: &str,
        attempt: u32,
        args: &Payload,
    ) -> Result<StepOutcome>;
    fn retry_policy(&self, _name: &str) -> Option<RetryPolicy> {
        None
    }
    fn concurrent_steps(&self) -> Option<&dyn ConcurrentSteps> {
        None
    }
}

/// `Err` from a callback aborts the delivery. Only an explicit failure
/// outcome is durable and rejects the corresponding guest awaitable.
pub enum StepOutcome {
    Completed(Payload),
    Failed(Payload),
    Retry(Payload),
}

#[derive(Clone, Copy, Debug, Serialize)]
pub struct Cursor {
    pub seq: u64,
    pub seq_in_band: u64,
}

/// One settled delivery. Terminal duplicates and intermediate timer hops
/// can be handled without running a guest.
pub struct JobResult {
    pub run_id: String,
    pub outcome: Option<Outcome>,
    pub forwarded_until: Option<u64>,
}

#[derive(Serialize)]
pub struct Outcome {
    pub cursor: Cursor,
    pub action: Action,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub step_ids: Vec<String>,
    /// Queue obligations are independent of the action reported to the
    /// binding. A yielded group can already own timers.
    #[serde(skip)]
    pub waits: Vec<timers::Wait>,
    /// Unresolved ordinary hooks in workflow issue order at this cursor.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub pending_hooks: Vec<String>,
}

#[derive(Serialize)]
pub enum Action {
    Started,
    Received,
    Waiting(String),
    Sleeping {
        correlation_id: String,
        wake_at_ms: u64,
        #[serde(skip)]
        created: bool,
        #[serde(skip)]
        pending: Vec<PendingStep>,
    },
    Step(String),
    Dispatched {
        #[serde(skip)]
        pending: Vec<PendingStep>,
    },
    Retrying {
        wake_at_ms: u64,
        #[serde(skip)]
        pending: Vec<PendingStep>,
    },
    Ignored,
    Yielded,
    Completed(Payload),
    Failed(Payload),
}

#[non_exhaustive]
pub struct Fence {
    pub run: String,
    pub name: String,
    pub deployment: String,
    pub version: u32,
    pub context: Value,
    pub cursor: Cursor,
}

#[derive(Clone, Copy)]
pub enum Change<'a> {
    Begin,
    Arm {
        id: &'a str,
        resume_at: u64,
        creator: &'a str,
    },
    Elapsed {
        id: &'a str,
        resume_at: u64,
        /// Cover the next timer of this chain before publishing completion.
        successor: Option<&'a timers::Wait>,
    },
    Register {
        id: &'a str,
        token: &'a str,
    },
    Receipt {
        id: &'a str,
        token: &'a str,
        resume_id: &'a str,
    },
    Start {
        id: &'a str,
        name: &'a str,
        owner: &'a str,
    },
    Restart {
        id: &'a str,
        name: &'a str,
        owner: &'a str,
        attempt: u32,
    },
    BackgroundStart {
        id: &'a str,
        name: &'a str,
    },
    RetryStart {
        id: &'a str,
        name: &'a str,
        attempt: u32,
        retry_after: Option<u64>,
    },
    Retry {
        id: &'a str,
        name: &'a str,
        attempt: u32,
        retry_after: u64,
    },
    Finish {
        id: &'a str,
        name: &'a str,
        attempt: u32,
    },
    Reject {
        id: &'a str,
        name: &'a str,
        /// Event attempt. A refusal before start names the next attempt.
        attempt: u32,
        /// The materialized step stays on its last committed start.
        started: u32,
    },
    Complete,
    Fail,
}

/// One atomic event and entity transition. Adapters wrap the same encoded
/// frame in the event and its materialized entity, including under encryption.
#[non_exhaustive]
pub struct Write<'a> {
    pub change: Change<'a>,
    pub in_band: bool,
    pub frame: Option<Vec<u8>>,
    pub at: u64,
    pub version: u32,
    pub next: Cursor,
}

impl Write<'_> {
    pub fn event_type(&self) -> &'static str {
        match self.change {
            Change::Begin => "run_started",
            Change::Arm { .. } => "wait_created",
            Change::Elapsed { .. } => "wait_completed",
            Change::Register { .. } => "hook_created",
            Change::Receipt { .. } => "hook_received",
            Change::Start { .. }
            | Change::Restart { .. }
            | Change::BackgroundStart { .. }
            | Change::RetryStart { .. } => "step_started",
            Change::Retry { .. } => "step_retrying",
            Change::Finish { .. } => "step_completed",
            Change::Reject { .. } => "step_failed",
            Change::Complete => "run_completed",
            Change::Fail => "run_failed",
        }
    }

    pub fn correlation(&self) -> Option<&str> {
        match self.change {
            Change::Receipt { id, .. }
            | Change::Arm { id, .. }
            | Change::Elapsed { id, .. }
            | Change::Register { id, .. }
            | Change::Start { id, .. }
            | Change::Restart { id, .. }
            | Change::BackgroundStart { id, .. }
            | Change::RetryStart { id, .. }
            | Change::Retry { id, .. }
            | Change::Finish { id, .. }
            | Change::Reject { id, .. } => Some(id),
            Change::Begin | Change::Complete | Change::Fail => None,
        }
    }

    pub fn digest(&self) -> Option<String> {
        self.frame
            .as_ref()
            .map(|frame| format!("{:x}", Sha256::digest(frame)))
    }

    pub fn metadata(&self, workflow: &str) -> Value {
        match self.change {
            Change::Begin => Value::Null,
            Change::Arm {
                resume_at, creator, ..
            } => json!({
                "resumeAt": resume_at, "creatorMessageId": creator
            }),
            Change::Elapsed { resume_at, .. } => json!({"resumeAt": resume_at}),
            Change::Register { token, .. } => json!({"token":token,"isWebhook":false}),
            Change::Receipt { token, .. } => json!({"token":token,"workflowName":workflow}),
            Change::Start { name, owner, .. } => json!({
                "workflowName":workflow,"stepName":name,"attempt":1,"inline":true,"ownerMessageId":owner
            }),
            Change::Restart {
                name,
                owner,
                attempt,
                ..
            } => json!({"stepName":name,"attempt":attempt,"ownerMessageId":owner}),
            Change::BackgroundStart { name, .. } => json!({"stepName":name,"attempt":1}),
            Change::RetryStart { name, attempt, .. } => json!({"stepName":name,"attempt":attempt}),
            Change::Retry {
                name,
                attempt,
                retry_after,
                ..
            } => json!({"stepName":name,"attempt":attempt,"retryAfter":retry_after}),
            Change::Finish { name, .. } => json!({"workflowName":workflow,"stepName":name}),
            Change::Reject { name, attempt, .. } => {
                json!({"workflowName":workflow,"stepName":name,"attempt":attempt})
            }
            Change::Complete => json!({}),
            Change::Fail => json!({"errorCode":"USER_ERROR"}),
        }
    }
}

/// A World must reject stale decisions. A leased step outcome may cover
/// authenticated hook receipts in the gap. No transaction spans a callback.
pub trait World: Reader {
    /// Delivery metadata and capabilities, without language-specific policy.
    /// A store without speculative I/O uses the conservative default.
    fn start_facts(&self) -> Result<startup::Delivery> {
        Ok(startup::Delivery::default())
    }
    /// Execute Core's start plan. A projecting transport must join the
    /// required write before any dependent mutation or lease settlement.
    fn append_start(
        &mut self,
        fence: &Fence,
        write: &Write<'_>,
        plan: startup::Plan,
    ) -> Result<u64> {
        ensure!(
            plan.start != startup::Start::Overlap,
            "missing projecting start transport"
        );
        self.append_at(fence, write)
    }
    /// Join the required start even on an activation failure. A failed
    /// confirmation must discard all projections before releasing the lease.
    fn confirm_start(&mut self) -> Result<()> {
        Ok(())
    }
    /// Keep writes on the same key used to authenticate the snapshot.
    /// A remote World can resolve the key from verified run metadata.
    fn load_for_write(
        &mut self,
        id: &str,
        key: Option<&[u8; 32]>,
    ) -> Result<(crate::Snapshot, SdkCodec)> {
        let codec = SdkCodec::new(key);
        Ok((self.snapshot(id, None, &codec)?, codec))
    }
    /// Whether a manual host can start an already admitted, paused run.
    fn manual_begin(&self) -> bool {
        false
    }
    fn append(&mut self, fence: &Fence, write: &Write<'_>) -> Result<()>;
    /// A remote store may assign a different time. Retained activations
    /// must use the same timestamp as a cold read of the committed log.
    fn append_at(&mut self, fence: &Fence, write: &Write<'_>) -> Result<u64> {
        self.append(fence, write)?;
        Ok(write.at)
    }
    /// Only called for the outcome of a claimed inline body with open
    /// sibling hooks. The default still requires a contiguous receipt.
    fn append_result(
        &mut self,
        fence: &Fence,
        write: &Write<'_>,
        _receipts: &mut Receipts<'_>,
    ) -> Result<u64> {
        self.append_at(fence, write)
    }
    fn event_limit(&self, _context: &Value) -> Option<u64> {
        None
    }
    /// Local durable queues have no expiry. A remote queue can bound
    /// retries by the lifetime of a new or already leased step message.
    fn retry_expiry(&self) -> Option<RetryExpiry> {
        None
    }
}

/// Only a World holding a fenced queue delivery can retry an open step.
pub trait Delivery: World {
    fn run_id(&self) -> &str;
    fn message_id(&self) -> &str;
    fn step_message(&self) -> Option<StepMessage> {
        self.retry_message().cloned().map(Into::into)
    }
    /// Compatibility for hosts that only deliver promoted inline retries.
    fn retry_message(&self) -> Option<&RetryMessage> {
        None
    }
}

fn now() -> Result<u64> {
    Ok(SystemTime::now()
        .duration_since(UNIX_EPOCH)?
        .as_millis()
        .try_into()?)
}

// Match the target deployment's format support in core/capabilities.ts.
pub(crate) fn compression(context: &Value) -> Compression {
    let version = |field: &str| Version::parse(context[field].as_str()?).ok();
    if env::var("WORKFLOW_DISABLE_COMPRESSION").as_deref() == Ok("1")
        || version("workflowCoreVersion")
            .is_none_or(|v| v < Version::parse("5.0.0-beta.18").unwrap())
    {
        return Compression::None;
    }
    if env::var("WORKFLOW_COMPRESSION_CODEC").as_deref() != Ok("gzip")
        && version("nodeVersion").is_some_and(|v| {
            VersionReq::parse("^22.15.0").unwrap().matches(&v)
                || VersionReq::parse(">=23.8.0").unwrap().matches(&v)
        })
    {
        Compression::Zstd
    } else {
        Compression::Gzip
    }
}

/// Reload and drive one action. A claim and its outcome are separate
/// transactions, each authorizing only the next part of the delivery.
pub fn deliver(
    world: &mut impl World,
    request: Request,
    key: Option<&[u8; 32]>,
    host: &mut impl Host,
) -> Result<Outcome> {
    drive(
        world,
        &request.run_id,
        Source::Manual {
            expected: request.expected_seq,
            receipt: request.receipt,
        },
        key,
        host,
    )
}

/// Drain a claimed queue message with one guest and one engine. After the
/// initial snapshot only committed event suffixes or bounded, replay-safe
/// projections authorized by the start plan are fed back to replay.
pub fn deliver_job(
    world: &mut impl Delivery,
    key: Option<&[u8; 32]>,
    host: &mut impl Host,
    max_steps: usize,
) -> Result<Outcome> {
    ensure!(max_steps > 0, "expected a positive step limit");
    let run_id = world.run_id().to_owned();
    let owner = world.message_id().to_owned();
    let step = world.step_message();
    let outcome = drive(
        world,
        &run_id,
        Source::Queue {
            owner,
            max_steps,
            step,
        },
        key,
        host,
    );
    // The start's error takes precedence over any speculative user error.
    match world.confirm_start().and(outcome) {
        Err(error) if error.is::<startup::ChangedClock>() => {
            // The verified pending prefix contained only the creation. A
            // changed run_started owns slot two, not the speculative suffix.
            Ok(reload_started(Cursor {
                seq: 2,
                seq_in_band: 2,
            }))
        }
        other => other,
    }
}

fn reload_started(cursor: Cursor) -> Outcome {
    Outcome {
        cursor,
        action: Action::Started,
        step_ids: vec![],
        waits: vec![],
        pending_hooks: vec![],
    }
}

enum Source {
    Manual {
        expected: u64,
        receipt: Option<Receipt>,
    },
    Queue {
        owner: String,
        max_steps: usize,
        step: Option<StepMessage>,
    },
}

struct Writer<'a, W> {
    startup: startup::Plan,
    world: &'a mut W,
    fence: Fence,
    latest: u64,
    remaining: u64,
    background: bool,
}

impl<W: World> Writer<'_, W> {
    fn append(&mut self, change: Change<'_>, frame: Option<Vec<u8>>) -> Result<u64> {
        self.commit(change, frame, None)
    }

    fn commit(
        &mut self,
        change: Change<'_>,
        frame: Option<Vec<u8>>,
        receipts: Option<&mut Receipts<'_>>,
    ) -> Result<u64> {
        ensure!(self.remaining > 0, "SDK event limit reached");
        let cursor = self.fence.cursor;
        let in_band = !self.background && !matches!(change, Change::Receipt { .. });
        let next = Cursor {
            seq: cursor.seq + 1,
            seq_in_band: cursor.seq_in_band + u64::from(in_band),
        };
        // The start timestamp was already projected into the initial history.
        let at = if matches!(change, Change::Begin) {
            self.latest
        } else {
            now()?.max(self.latest)
        };
        let version = match change {
            Change::Begin | Change::Receipt { .. } => self.fence.version,
            _ => 9,
        };
        let write = Write {
            change,
            in_band,
            frame,
            next,
            at,
            version,
        };
        let mut committed = next;
        let committed_at = if matches!(change, Change::Begin) {
            self.world.append_start(&self.fence, &write, self.startup)?
        } else if let Some(receipts) = receipts.filter(|r| r.capacity() > 0) {
            let time = self.world.append_result(&self.fence, &write, receipts)?;
            // These positions belong to out-of-band writers. They advance
            // the physical cursor only, ahead of our single in-band result.
            for event in &receipts.events {
                committed.seq += 1;
                self.latest = self.latest.max(event.created_at);
                self.remaining -= 1;
            }
            time
        } else {
            self.world.append_at(&self.fence, &write)?
        };
        self.fence.cursor = committed;
        self.latest = self.latest.max(committed_at);
        self.remaining -= 1;
        Ok(committed_at)
    }

    fn event(&self, id: &str, created_at: u64, kind: Kind<Payload>) -> Event<Payload> {
        Event {
            event_id: format!("evnt_{:026}", self.fence.cursor.seq),
            run_id: self.fence.run.clone(),
            spec_version: 9,
            created_at,
            correlation_id: Some(id.into()),
            consumed_through: None,
            kind,
        }
    }
}

fn drive(
    world: &mut impl World,
    run_id: &str,
    source: Source,
    key: Option<&[u8; 32]>,
    host: &mut impl Host,
) -> Result<Outcome> {
    let (loaded, codec) = world.load_for_write(run_id, key)?;
    let codec = codec.with_compression(compression(&loaded.context));
    let mut history = loaded.history;
    let (job, receipt, step) = match source {
        Source::Manual { expected, receipt } => {
            ensure!(history.seq == expected, "stale SDK handoff; reload the run");
            (None, receipt, None)
        }
        Source::Queue {
            owner,
            max_steps,
            step,
        } => (Some((owner, max_steps)), None, step),
    };
    let begin =
        (job.is_some() || world.manual_begin()) && loaded.expected_status == Some(Status::Pending);
    ensure!(
        (begin || loaded.expected_status == Some(Status::Running)) && history.run_id == run_id,
        "stale SDK handoff; reload the run"
    );
    ensure!(
        loaded.context.get("completionParentRunId").is_none()
            && loaded.context.get("dynamicWorkflow").is_none(),
        "unsupported child or dynamic run"
    );
    let started = (2..=history.seq).contains(&loaded.seq_in_band)
        && history
            .events
            .iter()
            .any(|e| matches!(e.kind, Kind::RunStarted));
    ensure!(
        (if begin {
            history.seq == 1 && loaded.seq_in_band == 1
        } else {
            started
        }) && !history.events.iter().any(|e| matches!(
            e.kind,
            Kind::HookCreated {
                token_retention_until: Some(_),
                ..
            }
        )),
        "expected a started run with ordinary hooks"
    );
    let count = history
        .events
        .iter()
        .filter(|e| !matches!(e.kind, Kind::Noop))
        .count() as u64;
    let limit = world.event_limit(&loaded.context).unwrap_or(u64::MAX);
    let limit = env::var("WORKFLOW_MAX_EVENTS_OVERRIDE")
        .ok()
        .and_then(|v| v.trim().parse::<u64>().ok())
        .filter(|v| *v > 0)
        .map_or(limit, |v| limit.min(v));
    let remaining = limit.saturating_sub(count);
    ensure!(remaining > 0, "SDK event limit reached");
    let latest = history
        .events
        .iter()
        .map(|e| e.created_at)
        .max()
        .unwrap_or(history.epoch);
    let fence = Fence {
        run: history.run_id.clone(),
        name: history.workflow_name.clone(),
        deployment: history.deployment_id.clone(),
        version: history.spec_version,
        context: loaded.context,
        cursor: Cursor {
            seq: history.seq,
            seq_in_band: loaded.seq_in_band,
        },
    };
    let startup = if begin && job.is_some() {
        startup::plan(world.start_facts()?)
    } else {
        startup::Plan::default()
    };
    let mut writer = Writer {
        startup,
        world,
        fence,
        latest,
        remaining,
        background: step.is_some(),
    };
    if let Some(target) = step {
        ensure!(!begin, "step before run start");
        let queued = loaded.background.contains_key(&target.id);
        return writer.step_job(&codec, host, target, &history.events, queued);
    }
    if begin {
        // Validate the prospective history before writing anything, and
        // use Core's start plan for the required write.
        ensure!(remaining > 1, "SDK event limit reached");
        writer.latest = now()?.max(latest);
        history.seq = 2;
        history.events.push(Event {
            event_id: format!("evnt_{:026}", 2),
            run_id: history.run_id.clone(),
            spec_version: history.spec_version,
            created_at: writer.latest,
            correlation_id: None,
            consumed_through: None,
            kind: Kind::RunStarted,
        });
    }
    let mut session = Session::one_shot(history)?;
    if begin && job.is_none() {
        ensure!(receipt.is_none(), "a pending run has no waiting hook");
        // Check registration before the write. Reload the server's actual
        // start time before the first activation, never a projected clock.
        host.initialize(&writer.fence.name, &loaded.arguments)?;
        writer.append(Change::Begin, None)?;
        return Ok(reload_started(writer.fence.cursor));
    }
    if begin {
        host.observe_start(startup);
        let projected = writer.latest;
        startup::confirm_clock(projected, writer.append(Change::Begin, None)?)?;
    }
    host.initialize(&writer.fence.name, &loaded.arguments)?;
    let mut step_ids = Vec::new();
    let mut open_waits = Vec::new();
    let mut pending_hooks = Vec::new();
    let mut input = Input::Start;
    let action = loop {
        let decision = match session.advance_at(input, now()?.max(writer.latest))? {
            Progress::Activate {
                first_id,
                turn,
                rejected,
                hook_end: None,
                resource: None,
                ..
            } => {
                input = match host.activate(first_id, &turn, rejected)? {
                    GuestReply::Reply(reply) => Input::Reply(reply, HookInterest::default()),
                    GuestReply::Failed(error) => Input::Failed(error),
                };
                continue;
            }
            Progress::Activate { .. } => bail!("unsupported SDK activation"),
            Progress::Verified(decision) => decision,
        };
        let invocation = match decision {
            Decision::Suspend(items)
                if !items.is_empty()
                    && (job.is_some() || items.len() == 1)
                    && receipt.is_none()
                    && items.iter().all(|i| {
                        matches!(i, Invocation::Step { .. } | Invocation::Wait { .. })
                            || (job.is_some() && matches!(i, Invocation::Hook { .. }))
                    }) =>
            {
                let message = job.as_ref().map(|(id, _)| id.as_str());
                let budget = job.as_ref().map_or(1, |(_, limit)| limit - step_ids.len());
                let (items, mut waits) =
                    waits::Group::prepare(items, &loaded.wait_creators, message)?;
                let step_count = items.len();
                let (mut batch, pending) = steps::prepare(
                    items,
                    &loaded.open_steps,
                    &loaded.background,
                    message,
                    budget,
                    host,
                    &codec,
                )?;
                // Even a narrow worker must reserve room for the known
                // siblings, not just its first batch of body starts.
                waits.check_budget(writer.remaining, step_count - pending.len())?;
                if let Some(elapsed) = waits.complete_due(&mut writer)? {
                    input = elapsed;
                    continue;
                }
                if batch.is_empty() {
                    waits.register(&mut writer, None)?;
                    waits.create(&mut writer, None)?;
                    let action = waits.park(pending, &loaded.wait_creators);
                    open_waits = waits.open;
                    pending_hooks = waits.hooks.into_iter().map(|h| h.token).collect();
                    break action;
                }
                input = writer.steps(&codec, host, message, &mut batch, &mut waits)?;
                if let Some((_, limit)) = &job {
                    step_ids.extend(batch.into_iter().map(|s| s.id));
                    if step_ids.len() == *limit {
                        open_waits = waits.open;
                        pending_hooks = waits.hooks.into_iter().map(|h| h.token).collect();
                        break Action::Yielded;
                    }
                    continue;
                }
                break Action::Step(batch.into_iter().next().unwrap().id);
            }
            Decision::Suspend(mut items) if items.len() == 1 => items.pop().unwrap(),
            Decision::Complete { output, drain } if drain.is_empty() && receipt.is_none() => {
                let output = checked(output)?;
                writer.append(Change::Complete, Some(codec.encode(&output, false)?))?;
                break Action::Completed(output);
            }
            Decision::Fail { error } if receipt.is_none() => {
                writer.append(Change::Fail, Some(codec.encode_failure(&error)?))?;
                break Action::Failed(error);
            }
            _ => bail!("unsupported SDK handoff decision"),
        };
        match invocation {
            Invocation::Hook {
                correlation_id,
                token,
                has_created_event: true,
                ..
            } => {
                if let Some(receipt) = receipt {
                    ensure!(writer.remaining > 1, "SDK event limit reached");
                    ensure!(
                        receipt.token == token && !receipt.resume_id.is_empty(),
                        "invalid hook receipt"
                    );
                    writer.append(
                        Change::Receipt {
                            id: &correlation_id,
                            token: &token,
                            resume_id: &receipt.resume_id,
                        },
                        Some(codec.encode(&checked(receipt.value)?, false)?),
                    )?;
                    break Action::Received;
                }
                break Action::Waiting(token);
            }
            _ => bail!("expected a new serial step or a waiting hook"),
        }
    };
    Ok(Outcome {
        cursor: writer.fence.cursor,
        action,
        step_ids,
        waits: open_waits,
        pending_hooks,
    })
}

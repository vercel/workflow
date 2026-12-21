//! Pull one message from the same pinned topic as the deployed SDK.
//! The queue lease controls delivery; the World's in-band counter fences
//! writes. No successful acknowledgement precedes a required send.
mod lease;
mod message;
mod send;
#[cfg(test)]
mod turbo_tests;

use crate::{
    VercelWorld, WriteError, now,
    start::{REGIONS, queue_name},
};
use anyhow::{Context, Result, ensure};
use lease::{Ack, Lease};
use message::{Enqueued, Envelope, Message};
use serde_json::Value;
use std::{collections::HashSet, sync::atomic::Ordering};
use workflow_sdk_core::spec9::startup;
use workflow_sdk_payload::storage::SdkCodec;
use workflow_sdk_world::{
    Reader, Snapshot,
    handoff::{
        self, Action, Change, Delivery, Fence, Host, PendingStep, RetryExpiry, StepMessage, World,
        Write,
    },
    timers,
};

const MAX_RERUNS: u64 = 32;

/// Scope of a single polling pass. All registered workflows must belong
/// to this deployment, region and namespace.
pub struct WorkerOptions<'a> {
    pub region: &'a str,
    pub namespace: Option<&'a str>,
    pub consumer_group: &'a str,
    pub visibility_timeout_seconds: u32,
    pub max_steps: usize,
}

impl Default for WorkerOptions<'_> {
    fn default() -> Self {
        Self {
            region: "iad1",
            namespace: None,
            consumer_group: "default",
            visibility_timeout_seconds: 300,
            max_steps: 32,
        }
    }
}

pub use handoff::JobResult;

/// A single-use queue receipt and the confirmed creation snapshot.
/// Dropping it leaves the message to VQS redelivery.
pub struct HeldStart {
    world: VercelWorld,
    group: String,
    message: Message,
    envelope: Envelope,
    initial: (Snapshot, SdkCodec),
    timings: crate::AdmissionTimings,
    deadline: std::time::Instant,
}

impl HeldStart {
    pub fn admission_timings(&self) -> crate::AdmissionTimings {
        self.timings
    }

    /// Per-receipt override of the same preference as `VercelWorld::with_turbo`.
    pub fn with_turbo(mut self, enabled: bool) -> Self {
        self.world = self.world.with_turbo(enabled);
        self
    }

    pub(super) fn new(
        world: VercelWorld,
        group: &str,
        ack: &Value,
        creation: workflow_sdk_world::Document,
        codec: SdkCodec,
        timings: crate::AdmissionTimings,
    ) -> Result<Self> {
        let hold = &ack["hold"];
        ensure!(
            hold["consumerGroup"] == group && hold["deliveryCount"] == 1,
            "wrong held consumer"
        );
        let time = |field: &str| -> Result<u64> {
            Ok(chrono::DateTime::parse_from_rfc3339(
                hold[field].as_str().context("missing hold timestamp")?,
            )?
            .timestamp_millis()
            .try_into()?)
        };
        let ms = time("leaseExpiresAt")?.saturating_sub(now()?).min(60_000);
        ensure!(ms > 0, "expired hold");
        let deadline = std::time::Instant::now() + std::time::Duration::from_millis(ms);
        let receipt = hold["receiptHandle"]
            .as_str()
            .context("missing held receipt")?;
        ensure!(
            !receipt.is_empty()
                && !matches!(receipt, "." | "..")
                && receipt.bytes().all(|b| b.is_ascii_graphic()),
            "invalid held receipt"
        );
        let id = &creation.run_id;
        let name = creation.event_data["workflowName"]
            .as_str()
            .context("missing workflow")?;
        let ns = creation.event_data["executionContext"]["queueNamespace"].as_str();
        let message = Message {
            run: id.clone(),
            queue: queue_name(name, ns)?,
            workflow: name.into(),
            version: creation.spec_version,
            step: None,
            timer: None,
        };
        let envelope = Envelope {
            enqueued: Enqueued::Local(timings.sent),
            message_id: ack["messageId"]
                .as_str()
                .context("missing held message")?
                .into(),
            receipt: receipt.into(),
            delivery_count: 1,
            handoffs: 0,
            expires_at: if hold["expiresAt"].is_string() {
                time("expiresAt")?
            } else {
                creation.created_at + 86_400_000
            },
            body: serde_json::json!({"payload":{"runInput":creation.event_data}}),
        };
        let run = workflow_sdk_world::Run {
            run_id: id.clone(),
            workflow_name: name.into(),
            deployment_id: world.deployment()?.into(),
            status: "pending".into(),
            spec_version: creation.spec_version,
            seq: 1,
            seq_in_band: 1,
        };
        let initial = (Snapshot::project(run, None, &codec, [Ok(creation)])?, codec);
        Ok(Self {
            world,
            group: group.into(),
            message,
            envelope,
            initial,
            timings,
            deadline,
        })
    }

    /// Drive under the send receipt. No second receive, start or history
    /// read is necessary. Coalescence and redelivery always reload.
    pub fn deliver(self, host: &mut impl Host, max_steps: usize) -> Result<JobResult> {
        ensure!(max_steps > 0, "invalid step budget");
        let region = crate::start::region(&self.message.run)?;
        let lease = Lease::held(
            &self.world,
            &topic(&self.message.queue),
            &self.group,
            region,
            &self.envelope,
            self.deadline,
        )?;
        let options = WorkerOptions {
            region,
            consumer_group: &self.group,
            max_steps,
            namespace:
                self.envelope.body["payload"]["runInput"]["executionContext"]["queueNamespace"]
                    .as_str(),
            visibility_timeout_seconds: 60,
        };
        self.world.consume(
            &self.message,
            &self.envelope,
            &lease,
            &options,
            host,
            Some(self.initial),
        )
    }
}

pub(super) enum Route<'a> {
    Flow,
    Intermediate,
    Step(&'a str),
}

pub(super) fn topic(queue: &str) -> String {
    queue.replace(
        |c: char| !c.is_ascii_alphanumeric() && c != '-' && c != '_',
        "-",
    )
}

struct Leased<'a> {
    world: VercelWorld,
    lease: &'a Lease<'a>,
    message: &'a Message,
    envelope: &'a Envelope,
    loaded: Option<(Snapshot, SdkCodec)>,
    unfinished: HashSet<String>,
    armed: HashSet<String>,
    coalesced: bool,
    attempt: u32,
    ahead: crate::ahead::Batch,
}

impl Reader for Leased<'_> {
    fn snapshot(&mut self, id: &str, through: Option<u64>, codec: &SdkCodec) -> Result<Snapshot> {
        self.lease.check()?;
        self.world.snapshot(id, through, codec)
    }
}

impl Delivery for Leased<'_> {
    fn run_id(&self) -> &str {
        &self.message.run
    }
    fn message_id(&self) -> &str {
        &self.envelope.message_id
    }
    fn step_message(&self) -> Option<StepMessage> {
        self.message.step.clone()
    }
}

impl World for Leased<'_> {
    fn start_facts(&self) -> Result<startup::Delivery> {
        let payload = &self.envelope.body["payload"];
        let input = &payload["runInput"];
        Ok(startup::Delivery {
            turbo: self.world.turbo,
            // This worker has a verified pending snapshot, a live lease
            // and an ordered writer. Early *bodies* require a separate opt-in.
            can_project: true,
            has_input: input.is_object(),
            start_hook: input.get("startHook").is_some(),
            prefetched: true,
            attempt: self.attempt,
            delivery_count: Some(self.envelope.delivery_count),
            age_ms: Some(self.envelope.enqueued.age_ms()?),
            recovering: self.coalesced || self.envelope.handoffs > 0,
            step: self.message.step.is_some(),
            hook: payload.get("hookInput").is_some(),
            timer: self.message.timer.is_some(),
            optimistic_disabled: self.world.run_ahead.is_none(),
        })
    }

    fn append_start(
        &mut self,
        fence: &Fence,
        write: &Write<'_>,
        plan: startup::Plan,
    ) -> Result<u64> {
        self.lease.check()?;
        self.ahead = crate::ahead::Batch::new(self.world.run_ahead.clone(), plan);
        if plan.start == startup::Start::Overlap {
            self.ahead.start_async(&self.world, fence, write)?;
            return Ok(write.at);
        }
        let at = self
            .world
            .write_event(fence, write, Some(self.message_id()), None)?;
        self.lease.check()?;
        if at == write.at {
            self.ahead.begin();
        }
        Ok(at)
    }

    fn confirm_start(&mut self) -> Result<()> {
        self.ahead.confirm_start()
    }

    fn load_for_write(&mut self, id: &str, _: Option<&[u8; 32]>) -> Result<(Snapshot, SdkCodec)> {
        self.lease.check()?;
        ensure!(id == self.message.run, "wrong leased run");
        self.loaded
            .take()
            .context("already consumed queue snapshot")
    }
    fn event_limit(&self, _: &Value) -> Option<u64> {
        self.world.event_limit
    }
    fn retry_expiry(&self) -> Option<RetryExpiry> {
        Some(if self.message.step.is_some() {
            RetryExpiry::AtMillis(self.envelope.expires_at)
        } else {
            RetryExpiry::RetentionSeconds(workflow_sdk_world::retention_seconds(1))
        })
    }
    fn append(&mut self, fence: &Fence, write: &Write<'_>) -> Result<()> {
        self.append_at(fence, write).map(|_| ())
    }
    fn append_at(&mut self, fence: &Fence, write: &Write<'_>) -> Result<u64> {
        self.apply(fence, write, None)
    }
    fn append_result(
        &mut self,
        fence: &Fence,
        write: &Write<'_>,
        receipts: &mut handoff::Receipts<'_>,
    ) -> Result<u64> {
        self.apply(fence, write, Some(receipts))
    }
}

impl Leased<'_> {
    fn flush_ahead(&mut self) -> Result<()> {
        self.ahead.confirm_start()?;
        self.lease.check()?;
        self.ahead.flush(&self.world)?;
        self.lease.check()
    }

    fn apply(
        &mut self,
        fence: &Fence,
        write: &Write<'_>,
        receipts: Option<&mut handoff::Receipts<'_>>,
    ) -> Result<u64> {
        self.lease.check()?;
        if self.ahead.active() {
            if receipts.is_none() && self.ahead.stage(fence, write)? {
                if self.ahead.full() {
                    self.flush_ahead()?;
                }
                return Ok(write.at);
            }
            // Once a boundary needs an authoritative read or side effect,
            // the rest of the delivery uses the ordinary awaited writer.
            self.flush_ahead()?;
            self.ahead = Default::default();
        }
        if let Change::Elapsed {
            successor: Some(wait),
            ..
        } = write.change
        {
            // A lost response after wait_completed must not strand its
            // successor, even if this wake is coalesced on redelivery.
            self.arm(wait)?;
        }
        self.lease.check()?;
        let at = self
            .world
            .write_event(fence, write, Some(self.message_id()), receipts)?;
        self.lease.check()?;
        if let Change::Finish { id, .. } | Change::Reject { id, .. } | Change::Retry { id, .. } =
            write.change
        {
            self.unfinished.remove(id);
        }
        if let Change::Retry {
            id,
            name,
            attempt,
            retry_after,
        } = write.change
        {
            if write.in_band {
                self.message.send_step(
                    &self.world,
                    &PendingStep::retry(id, name, attempt, retry_after),
                    false,
                    1,
                )?;
            }
        }
        Ok(at)
    }
}

impl VercelWorld {
    /// Accept a binary queue/v2beta CloudEvent. The trigger supplies its
    /// consumer group. The application supplies the registered workflow
    /// name, namespace and region, never a URL from the callback.
    pub fn handle_queue(
        &self,
        workflow: &str,
        options: WorkerOptions<'_>,
        headers: &ureq::http::HeaderMap,
        body: &[u8],
        host: &mut impl Host,
    ) -> Result<JobResult> {
        ensure!(
            (30..=3600).contains(&options.visibility_timeout_seconds) && options.max_steps > 0,
            "invalid queue delivery limits"
        );
        let field = |key: &str| -> Result<&str> {
            let mut all = headers.get_all(key).iter();
            let value = all
                .next()
                .context("missing queue routing header")?
                .to_str()?;
            ensure!(all.next().is_none(), "duplicate queue routing header");
            Ok(value)
        };
        let group = field("ce-vqsconsumergroup")?;
        ensure!(
            !group.is_empty()
                && group.len() <= 512
                && group
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_')),
            "invalid queue consumer group"
        );
        let queue = topic(&queue_name(workflow, options.namespace)?);
        ensure!(
            field("ce-type")? == "com.vercel.queue.v2beta"
                && field("ce-vqsregion")? == options.region
                && field("ce-vqsqueuename")? == queue,
            "wrong queue callback route"
        );
        let env = Envelope::push(headers, body)?;
        let message = env.message(
            workflow,
            &options,
            self.deployment()?,
            self.client.environment()?,
        )?;
        let lease = Lease::pushed(self, &queue, group, &options, &env, &message.run)?;
        self.consume(&message, &env, &lease, &options, host, None)
    }

    /// Visit registered topics round-robin until one returns a lease.
    /// A coalesced wake reinitializes the guest from a new snapshot.
    pub fn work_once(
        &self,
        names: &[String],
        options: WorkerOptions<'_>,
        host: &mut impl Host,
    ) -> Result<Option<JobResult>> {
        let deployment = self.deployment()?;
        ensure!(
            !options.region.is_empty() && REGIONS.contains(&options.region),
            "unknown Vercel region"
        );
        ensure!(
            !options.consumer_group.is_empty()
                && options
                    .consumer_group
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_')),
            "invalid Vercel consumer group"
        );
        ensure!(
            (30..=3600).contains(&options.visibility_timeout_seconds) && options.max_steps > 0,
            "invalid queue delivery limits"
        );
        if names.is_empty() {
            return Ok(None);
        }
        let first = self.next_topic.fetch_add(1, Ordering::Relaxed) % names.len();
        let mut topics = HashSet::new();
        for name in names[first..].iter().chain(&names[..first]) {
            let queue = queue_name(name, options.namespace)?;
            if !topics.insert(topic(&queue)) {
                continue;
            }
            let Some((lease, env)) = Lease::receive(self, &queue, &options)? else {
                continue;
            };
            // Distinct logical names can collapse to the same physical topic.
            let selected = if env.body["queueName"] == queue {
                Some(name)
            } else {
                names.iter().find(|candidate| {
                    queue_name(candidate, options.namespace)
                        .is_ok_and(|q| env.body["queueName"] == q && topic(&q) == topic(&queue))
                })
            };
            let message = selected
                .context("unregistered Vercel queue name")
                .and_then(|name| {
                    env.message(name, &options, deployment, self.client.environment()?)
                });
            let message = match message {
                Ok(message) => message,
                Err(e) => {
                    lease.release("unverified", 5)?;
                    return Err(e);
                }
            };
            return self
                .consume(&message, &env, &lease, &options, host, None)
                .map(Some);
        }
        Ok(None)
    }

    fn consume(
        &self,
        msg: &Message,
        env: &Envelope,
        lease: &Lease<'_>,
        opts: &WorkerOptions<'_>,
        host: &mut impl Host,
        mut initial: Option<(Snapshot, SdkCodec)>,
    ) -> Result<JobResult> {
        let mut result = JobResult {
            run_id: msg.run.clone(),
            outcome: None,
            forwarded_until: None,
        };
        let mut covered = 0;
        let mut steps = Vec::new();
        for rerun in 0..=MAX_RERUNS {
            let remaining = opts.max_steps - steps.len();
            let rotation =
                env.handoffs >= 9900 || now()?.saturating_add(4 * 3_600_000) >= env.expires_at;
            let pass = lease.protect(&msg.run, rerun > 0, || {
                let mut delivery = Leased {
                    world: self.clone(),
                    lease,
                    message: msg,
                    envelope: env,
                    loaded: initial.take(),
                    unfinished: HashSet::new(),
                    armed: HashSet::new(),
                    coalesced: env.delivery_count > 1 || rerun > 0,
                    attempt: 1,
                    ahead: Default::default(),
                };
                let next = delivery.drive(opts, remaining, host)?;
                if let Some(mut outcome) = next.outcome {
                    steps.append(&mut outcome.step_ids);
                    result.outcome = Some(outcome);
                } else if !matches!(
                    result.outcome.as_ref().map(|o| &o.action),
                    Some(Action::Completed(_) | Action::Failed(_))
                ) {
                    // A different delivery can have finished the run while
                    // the acknowledgment was in flight.
                    result.outcome = None;
                }
                result.forwarded_until = next.forwarded_until;
                if let Some(outcome) = &result.outcome {
                    if msg.step.is_some() {
                        if let Action::Retrying { wake_at_ms, .. } = outcome.action {
                            let delay = wake_at_ms
                                .saturating_sub(now()?)
                                .div_ceil(1000)
                                .clamp(1, 900);
                            return Ok(Some(delay as u32));
                        }
                    } else if matches!(outcome.action, Action::Yielded) {
                        // A smaller replacement worker may still owe
                        // attempts stamped with the current message ID.
                        if !rotation || !delivery.unfinished.is_empty() {
                            return Ok(Some(0));
                        }
                        msg.wake(self, true)?;
                    } else if rerun == MAX_RERUNS && rotation {
                        msg.wake(self, true)?;
                    }
                }
                Ok(None)
            });
            match pass {
                Err(error) => {
                    // Do not change visibility after a failed renewal. The
                    // next holder owns that receipt's replacement.
                    if lease.check().is_ok() {
                        let backoff = (1u32 << (env.delivery_count - 1).min(10)).min(900);
                        let jitter = ulid::Ulid::new().0 as u32 % (backoff.div_ceil(4) + 1);
                        let retry_after = error
                            .downcast_ref::<WriteError>()
                            .and_then(|e| e.retry_after_seconds)
                            .unwrap_or(1);
                        lease.release(&msg.run, (backoff - jitter).max(retry_after))?;
                    }
                    return Err(error);
                }
                Ok(Some(delay)) => {
                    lease.release(&msg.run, delay)?;
                    break;
                }
                Ok(None) => {}
            }
            match lease.ack(&msg.run, covered)? {
                Ack::Done => break,
                Ack::Coalesced(n) if rerun < MAX_RERUNS && steps.len() < opts.max_steps => {
                    covered = n
                }
                Ack::Coalesced(_) => {
                    lease.release(&msg.run, 0)?;
                    break;
                }
            }
        }
        if let Some(outcome) = &mut result.outcome {
            outcome.step_ids = steps;
        }
        Ok(result)
    }
}

impl Leased<'_> {
    fn arm(&mut self, wait: &timers::Wait) -> Result<()> {
        if self.armed.insert(wait.id.clone()) {
            self.lease.check()?;
            self.message
                .timer(&self.world, &wait.id, wait.due, self.coalesced)?;
        }
        Ok(())
    }

    fn drive(
        &mut self,
        opts: &WorkerOptions<'_>,
        budget: usize,
        host: &mut impl Host,
    ) -> Result<JobResult> {
        let msg = self.message;
        let mut job = JobResult {
            run_id: msg.run.clone(),
            outcome: None,
            forwarded_until: None,
        };
        for pass in 0..2 {
            if self.loaded.is_none() {
                let (run, context) = self.world.metadata(&msg.run, true)?;
                ensure!(
                    run.workflow_name == msg.workflow
                        && run.spec_version == msg.version
                        && context.is_object()
                        && context.get("queueNamespace").map(|v| v.as_str())
                            == opts.namespace.map(Some),
                    "Vercel queue message does not match run"
                );
                if matches!(run.status.as_str(), "completed" | "failed" | "cancelled") {
                    return Ok(job);
                }
                if let Some((id, due)) = msg
                    .timer
                    .as_ref()
                    .and_then(|t| t.deadline().map(|due| (&t.id, due)))
                {
                    self.lease.check()?;
                    msg.timer(&self.world, id, due, false)?;
                    job.forwarded_until = Some(due);
                    return Ok(job);
                }
                let supplied = SdkCodec::new(None);
                let (snapshot, codec) = self
                    .world
                    .load_events(run, context, None, &supplied, true)?;
                self.unfinished
                    .extend(snapshot.open_step_ids().map(str::to_owned));
                self.loaded = Some((snapshot, codec.unwrap_or(supplied)));
            }
            self.attempt = pass + 1;
            let outcome = handoff::deliver_job(self, None, host, budget)?;
            self.lease.check()?;
            if !matches!(outcome.action, Action::Started) {
                self.flush_ahead()?;
            }
            self.ahead = Default::default();
            if !outcome.waits.is_empty() {
                let incoming = msg.timer.as_ref().map(|t| t.id.as_str());
                for index in timers::arm(&outcome.waits, self.message_id(), incoming) {
                    self.arm(&outcome.waits[index])?;
                }
            }
            match &outcome.action {
                Action::Started if pass == 0 => continue,
                Action::Started => anyhow::bail!("Vercel start did not advance"),
                Action::Step(_) | Action::Ignored if msg.step.is_some() => {
                    msg.wake(&self.world, false)?
                }
                Action::Sleeping { pending, .. }
                | Action::Retrying { pending, .. }
                | Action::Dispatched { pending }
                    if self.coalesced && msg.step.is_none() =>
                {
                    for step in pending {
                        if !step.can_resend(now()?) {
                            continue;
                        }
                        self.lease.check()?;
                        let policy = host
                            .retry_policy(&step.name)
                            .context("unregistered background step")?;
                        msg.send_step(&self.world, step, true, policy.retries)?;
                    }
                }
                _ => {}
            }
            job.outcome = Some(outcome);
            return Ok(job);
        }
        unreachable!()
    }
}

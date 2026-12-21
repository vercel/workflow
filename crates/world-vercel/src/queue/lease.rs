//! Visibility belongs to a receipt, not the stable message ID. A renewal
//! must finish before a handoff, retry delay or acknowledgement can start.
use anyhow::{Context, Result, bail, ensure};
use serde_json::Value;
use std::{
    sync::{Mutex, mpsc},
    thread,
    time::{Duration, Instant},
};
use ureq::{Body, http::Response};
use url::Url;

use super::{WorkerOptions, message::Envelope, topic};
use crate::{VercelWorld, WriteError, http::small_body};

pub(super) struct Lease<'a> {
    world: &'a VercelWorld,
    endpoint: Url,
    region: &'a str,
    visibility: u32,
    deadline: Mutex<Option<Instant>>,
}

pub(super) enum Ack {
    Done,
    Coalesced(u64),
}

fn success(response: &mut Response<Body>, id: &str, op: &str) -> Result<()> {
    if response.status().is_success() {
        small_body(response, 64 * 1024)
            .map_err(|_| WriteError::new(id, op, "outcome-unknown", None))?;
        return Ok(());
    }
    if matches!(response.status().as_u16(), 404 | 409) {
        return Err(WriteError::new(id, op, "lease-lost", Some(response.status().as_u16())).into());
    }
    Err(WriteError::response(id, op, response).into())
}

impl<'a> Lease<'a> {
    pub fn held(
        world: &'a VercelWorld,
        topic: &str,
        group: &str,
        region: &'a str,
        envelope: &Envelope,
        deadline: Instant,
    ) -> Result<Self> {
        let endpoint = world.client.queue_endpoint(
            region,
            &[
                "api",
                "v3",
                "topic",
                topic,
                "consumer",
                group,
                "lease",
                &envelope.receipt,
            ],
        )?;
        Ok(Self {
            world,
            endpoint,
            region,
            visibility: 60,
            deadline: Mutex::new(Some(deadline)),
        })
    }

    pub fn pushed(
        world: &'a VercelWorld,
        topic: &str,
        group: &str,
        options: &WorkerOptions<'a>,
        envelope: &Envelope,
        id: &str,
    ) -> Result<Self> {
        let endpoint = world.client.queue_endpoint(
            options.region,
            &[
                "api",
                "v3",
                "topic",
                topic,
                "consumer",
                group,
                "lease",
                &envelope.receipt,
            ],
        )?;
        let lease = Self {
            world,
            endpoint,
            region: options.region,
            visibility: options.visibility_timeout_seconds,
            deadline: Mutex::new(Some(Instant::now() + Duration::from_secs(30))),
        };
        // A public HTTP request is not proof of ownership. Only an accepted
        // renewal on this deployment's actual VQS lease permits a write.
        lease.renew(id)?;
        Ok(lease)
    }

    pub fn receive(
        world: &'a VercelWorld,
        queue: &str,
        options: &WorkerOptions<'a>,
    ) -> Result<Option<(Self, Envelope)>> {
        let visibility = options.visibility_timeout_seconds;
        let mut endpoint = world.client.queue_endpoint(
            options.region,
            &[
                "api",
                "v3",
                "topic",
                &topic(queue),
                "consumer",
                options.consumer_group,
            ],
        )?;
        let headers = [
            ("vqs-deployment-id", world.deployment()?),
            ("x-vercel-queue-region", options.region),
            ("vqs-visibility-timeout-seconds", &visibility.to_string()),
            ("vqs-max-messages", "1"),
        ];
        let until = Instant::now() + Duration::from_secs(visibility.into());
        let mut response = world.client.receive(&endpoint, &headers)?;
        if response.status() == 204 {
            return Ok(None);
        }
        ensure!(
            response.status() == 200,
            "Vercel queue receive HTTP {}",
            response.status().as_u16()
        );
        let bytes = small_body(
            &mut response,
            (workflow_sdk_payload::MAX_BYTES + 1024 * 1024) as u64,
        )
        .map_err(|_| anyhow::anyhow!("invalid Vercel queue response"))?;
        let content = response
            .headers()
            .get("content-type")
            .context("missing queue media type")?
            .to_str()?;
        let env = Envelope::parse(content, &bytes)?;
        endpoint
            .path_segments_mut()
            .expect("HTTP URL")
            .extend(["lease", &env.receipt]);
        Ok(Some((
            Self {
                world,
                endpoint,
                region: options.region,
                visibility,
                deadline: Mutex::new(Some(until)),
            },
            env,
        )))
    }

    pub fn check(&self) -> Result<()> {
        ensure!(
            self.deadline
                .lock()
                .unwrap()
                .is_some_and(|d| Instant::now() < d),
            "Vercel delivery lease lost or expired"
        );
        Ok(())
    }

    fn headers(&self) -> Result<Vec<(&str, &str)>> {
        Ok(vec![
            ("vqs-deployment-id", self.world.deployment()?),
            ("x-vercel-queue-region", self.region),
        ])
    }

    fn change(&self, id: &str, seconds: u32, op: &str, handoff: bool) -> Result<()> {
        let mut headers = self.headers()?;
        if handoff {
            headers.push(("vqs-experimental-handoff", "1"));
        }
        let mut res = self
            .world
            .client
            .change_visibility(&self.endpoint, &headers, seconds)
            .map_err(|_| WriteError::new(id, op, "outcome-unknown", None))?;
        success(&mut res, id, op)
    }

    fn renew(&self, id: &str) -> Result<()> {
        // A callback can finish as VQS refuses a renewal. Block new
        // writes until the response has either extended or lost the lease.
        let mut deadline = self.deadline.lock().unwrap();
        let start = Instant::now();
        ensure!(
            deadline.is_some_and(|d| start < d),
            "Vercel delivery lease expired"
        );
        let result = self.change(id, self.visibility, "renew", false);
        *deadline = result
            .is_ok()
            .then_some(start + Duration::from_secs(self.visibility.into()));
        drop(deadline);
        result?;
        self.check()
    }

    pub fn protect<T>(
        &self,
        id: &str,
        rerun: bool,
        drive: impl FnOnce() -> Result<T>,
    ) -> Result<T> {
        let interval = Duration::from_secs((self.visibility / 5).clamp(10, 60).into());
        if rerun
            || self
                .deadline
                .lock()
                .unwrap()
                .is_some_and(|d| d <= Instant::now() + interval)
        {
            self.renew(id)?;
        }
        self.check()?;
        thread::scope(|scope| {
            let (stop, stopped) = mpsc::channel::<()>();
            let heartbeat = scope.spawn(move || -> Result<()> {
                while let Err(mpsc::RecvTimeoutError::Timeout) = stopped.recv_timeout(interval) {
                    self.renew(id)?;
                }
                Ok(())
            });
            let result = drive();
            drop(stop);
            heartbeat.join().expect("queue renewal thread panicked")?;
            self.check()?;
            result
        })
    }

    pub fn release(&self, id: &str, delay: u32) -> Result<()> {
        self.check()?;
        self.change(
            id,
            delay.min(900),
            if delay == 0 { "handoff" } else { "retry" },
            delay == 0,
        )
    }

    pub fn ack(&self, id: &str, covered: u64) -> Result<Ack> {
        self.check()?;
        let count = covered.to_string();
        let mut headers = self.headers()?;
        if covered > 0 {
            headers.push(("vqs-experimental-if-coalesced", &count));
        }
        let mut res = self
            .world
            .client
            .acknowledge(&self.endpoint, &headers)
            .map_err(|_| WriteError::new(id, "acknowledge", "outcome-unknown", None))?;
        if res.status() == 409
            && res
                .headers()
                .get("vqs-error-code")
                .is_some_and(|v| v == "concurrency_coalesced_pending")
        {
            let header = res
                .headers()
                .get("vqs-experimental-coalesced")
                .and_then(|v| v.to_str().ok()?.parse::<u64>().ok())
                .filter(|n| *n > 0);
            let bytes = small_body(&mut res, 64 * 1024).context("invalid coalesced response")?;
            let next = header.or_else(|| {
                serde_json::from_slice::<Value>(&bytes).ok()?["coalescedCount"].as_u64()
            });
            if let Some(n) = next.filter(|&n| n > covered) {
                return Ok(Ack::Coalesced(n));
            }
            bail!("invalid Vercel coalesced count");
        }
        success(&mut res, id, "acknowledge")?;
        Ok(Ack::Done)
    }
}

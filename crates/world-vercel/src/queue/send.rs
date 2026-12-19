//! Publish work owed by a committed event before settling its owner.
use anyhow::Result;
use minicbor::Encoder;
use serde_json::{Value, json};
use workflow_sdk_world::handoff::{Background, PendingStep};
use workflow_sdk_world::{Continuation, cbor, retention_seconds, step_key};

use super::{Route, message::Message, now};
use crate::VercelWorld;

impl Message {
    fn send(
        &self,
        world: &VercelWorld,
        mut payload: Value,
        route: Route<'_>,
        headers: &[(&str, &str)],
    ) -> Result<()> {
        payload["runId"] = self.run.as_str().into();
        payload["runSpecVersion"] = self.version.into();
        payload["traceCarrier"] = world.client.trace_carrier()?;
        let mut body = Encoder::new(Vec::new());
        cbor::metadata(
            &mut body,
            &json!({
                "queueName":self.queue,"deploymentId":world.deployment()?,"payload":payload,
            }),
            0,
        )?;
        world.publish(&self.run, &self.queue, &body.into_writer(), route, headers)
    }

    pub fn wake(&self, world: &VercelWorld, rotate: bool) -> Result<()> {
        let mut payload = json!({});
        if rotate {
            if let Some(timer) = &self.timer {
                payload["waitContinuation"] =
                    json!({"correlationId":timer.id,"attempt":timer.attempt});
            }
        }
        let delay = [("vqs-delay-seconds", "1")];
        self.send(
            world,
            payload,
            Route::Flow,
            if rotate { &delay } else { &[] },
        )
    }

    pub fn send_step(
        &self,
        world: &VercelWorld,
        step: &PendingStep,
        resend: bool,
        retries: u32,
    ) -> Result<()> {
        let key = step_key(&step.id, &step.name);
        let retention = retention_seconds(retries);
        let retention_header = retention.to_string();
        let mut headers = vec![
            ("vqs-idempotency-key", key.as_str()),
            ("vqs-retention-seconds", retention_header.as_str()),
        ];
        let delay;
        if let Background::Retrying { due, .. } = step.state {
            delay = due
                .saturating_sub(now()?)
                .div_ceil(1000)
                .clamp(1, u64::from(retention - 3600))
                .to_string();
            headers.push(("vqs-delay-seconds", &delay));
        }
        self.send(
            world,
            step.message(resend)?,
            Route::Step(&step.id),
            &headers,
        )
    }

    pub fn timer(&self, world: &VercelWorld, id: &str, due: u64, coalesced: bool) -> Result<()> {
        // Leave an hour between queue delivery and the default 24h expiry.
        let (hop, continuation) =
            Continuation::next(self.timer.as_ref(), id, due, now()?, coalesced, 82_800)?;
        let route = if hop.intermediate {
            Route::Intermediate
        } else {
            Route::Flow
        };
        let delay = hop.delay_seconds.to_string();
        let mut headers = vec![("vqs-idempotency-key", hop.idempotency_key.as_str())];
        if hop.delay_seconds > 0 {
            headers.push(("vqs-delay-seconds", &delay));
        }
        self.send(
            world,
            json!({"waitContinuation":continuation}),
            route,
            &headers,
        )
    }
}

//! A Vercel start has two independent acknowledgements. Confirm creation
//! before publishing; a lost acknowledgement never mints a replacement ID.
use std::{
    sync::Mutex,
    time::{Duration, Instant},
};

use anyhow::{Context, Result, ensure};
use base64::{Engine, engine::general_purpose::STANDARD};
use minicbor::{Encoder, data::Tag};
use serde_json::{Value, json};
use ulid::Ulid;
use workflow_sdk_payload::{Node, Payload, storage::SdkCodec};
use workflow_sdk_world::{cbor, portable_payload};

use super::{VercelWorld, WriteError, http::small_body};

// Wire IDs are permanent. Zero is reserved for an unknown region.
pub(super) const REGIONS: [&str; 24] = [
    "", "iad1", "sfo1", "pdx1", "cle1", "yul1", "gru1", "dub1", "lhr1", "cdg1", "fra1", "bru1",
    "arn1", "hel1", "zrh1", "cpt1", "dxb1", "bom1", "sin1", "hkg1", "hnd1", "icn1", "kix1", "syd1",
];
const TAG: u128 = 1 << 127;
const RANDOM: u128 = (1 << 69) - 1;
const TIME: u128 = u128::MAX << 80;

fn mint(region: &str) -> Result<String> {
    static LAST: Mutex<u128> = Mutex::new(0);
    let code = REGIONS
        .iter()
        .position(|&r| r == region && !r.is_empty())
        .context("unknown Vercel region")? as u128;
    let mut last = LAST.lock().unwrap();
    let raw = Ulid::new().0;
    let stamp = TAG | (code << 74) | (1 << 69);
    let mut next = (raw & (TIME | RANDOM)) | stamp;
    if next <= *last {
        if next & !RANDOM == *last & !RANDOM && *last & RANDOM != RANDOM {
            next = *last + 1;
        } else {
            next = (*last & TIME)
                .checked_add(1 << 80)
                .context("run ID overflow")?
                | stamp
                | (raw & RANDOM);
        }
    }
    *last = next;
    Ok(format!("wrun_{}", Ulid(next)))
}

pub(super) fn region(id: &str) -> Result<&'static str> {
    let ulid = id
        .strip_prefix("wrun_")
        .context("invalid run ID")?
        .parse::<Ulid>()?
        .0;
    if ulid & TAG == 0 {
        return Ok("iad1");
    }
    let code = ((ulid >> 74) & 63) as usize;
    REGIONS
        .get(code)
        .copied()
        .filter(|s| !s.is_empty())
        .context("unknown run region")
}

pub struct Start<'a> {
    pub workflow: &'a str,
    pub arguments: Payload,
    pub spec_version: u32,
    pub runtime: &'a str,
    pub region: &'a str,
    pub namespace: Option<&'a str>,
}

/// Wall times for a send-and-hold. Creation and enqueue overlap; their
/// durations must not be summed to estimate admission latency.
#[derive(Clone, Copy, Debug)]
pub struct AdmissionTimings {
    pub preparation: Duration,
    pub creation: Duration,
    pub enqueue: Duration,
    pub(crate) sent: Instant,
}

pub(super) fn queue_name(workflow: &str, namespace: Option<&str>) -> Result<String> {
    ensure!(
        !workflow.is_empty()
            && workflow
                .bytes()
                .all(|c| c.is_ascii_alphanumeric() || b"_-./@()[]".contains(&c)),
        "invalid workflow name"
    );
    if let Some(ns) = namespace {
        ensure!(
            ns.starts_with(|c: char| c.is_ascii_lowercase())
                && ns
                    .bytes()
                    .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit()),
            "invalid queue namespace"
        );
        Ok(format!("__{ns}_wkf_workflow_{workflow}"))
    } else {
        Ok(format!("__wkf_workflow_{workflow}"))
    }
}

impl VercelWorld {
    /// Admit a static run and send its first message to the bound deployment.
    pub fn start(&self, start: Start<'_>) -> Result<String> {
        self.admit(start, None).map(|(id, _)| id)
    }

    /// Ask VQS to lease the first delivery to this invocation. A declined
    /// hold leaves the ordinary push trigger responsible for dispatch.
    pub fn start_held(
        &self,
        start: Start<'_>,
        group: &str,
    ) -> Result<(String, Option<super::HeldStart>)> {
        ensure!(
            !group.is_empty()
                && group.len() <= 512
                && group
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_')),
            "invalid queue consumer group"
        );
        self.admit(start, Some(group))
    }

    fn admit(
        &self,
        start: Start<'_>,
        hold: Option<&str>,
    ) -> Result<(String, Option<super::HeldStart>)> {
        let started = Instant::now();
        let deployment = self.deployment()?;
        let Start {
            workflow,
            arguments,
            spec_version,
            runtime,
            region,
            namespace,
        } = start;
        ensure!((9..=11).contains(&spec_version), "unsupported Vercel spec");
        ensure!(
            matches!(runtime, "node" | "quickjs" | "rust" | "go" | "python"),
            "unsupported workflow VM"
        );
        let queue = queue_name(workflow, namespace)?;
        let args = portable_payload(arguments)?;
        ensure!(
            matches!(args.node()?, Node::Array(_)),
            "expected positional arguments"
        );
        let id = mint(region)?;
        let codec = self
            .run_codec(deployment, &id)?
            .unwrap_or_else(|| SdkCodec::new(None));
        let input = codec.encode(&args, false)?;
        let mut context = json!({"workflowVm":runtime,"traceCarrier":self.client.trace_carrier()?,
            "features":{"encryption":codec.encrypted()},"hookResumeInputVersion":1});
        if runtime == "quickjs" {
            context["quickjsClock"] = "delivery".into();
        }
        if let Some(ns) = namespace {
            context["queueNamespace"] = ns.into();
        }
        let mut seed = json!({"workflowName":workflow,"deploymentId":deployment,"specVersion":spec_version,"executionContext":context});
        if let Some(key) = codec.hook_public_key() {
            seed["encryptionPublicKey"] = STANDARD.encode(key).into();
        }
        let mut meta = seed.clone();
        meta["eventType"] = "run_created".into();
        meta["occurredAt"] = super::now()?.into();
        meta["inBand"] = false.into();
        meta["remoteRefBehavior"] = "resolve".into();
        // The queue's resilient start copy is bound to the creator's
        // environment and contains the exact same (possibly sealed) input.
        seed["environment"] = self.client.environment()?.into();
        let body = self.message(&id, &queue, spec_version, Some((&seed, &input)))?;
        let admit = || {
            self.create(
                &id,
                &meta,
                &input,
                super::write::Expect::New {
                    slot: 1,
                    max_gap: 0,
                },
            )
        };
        let Some(group) = hold else {
            admit()?;
            self.publish(&id, &queue, &body, super::queue::Route::Flow, &[])?;
            return Ok((id, None));
        };
        // The queue and creation carry the same minted ID and sealed frame.
        // As in the SDK, overlap the two network trips. Never authorize a
        // held delivery until *both* have been confirmed. Neither is retried.
        let sent = Instant::now();
        let (admitted, queued, timings) = std::thread::scope(|scope| {
            let creation = scope.spawn(|| (admit(), sent.elapsed()));
            let queued = self.publish_ack(
                &id,
                &queue,
                &body,
                super::queue::Route::Flow,
                &[
                    ("vqs-hold-consumer-group", group),
                    ("vqs-hold-visibility-timeout-seconds", "60"),
                ],
            );
            let enqueue = sent.elapsed();
            let (admitted, creation) = creation.join().expect("admission thread panicked");
            (
                admitted,
                queued,
                AdmissionTimings {
                    preparation: sent.duration_since(started),
                    creation,
                    enqueue,
                    sent,
                },
            )
        });
        let (_, created_at) = admitted?;
        let ack = queued?;
        if ack["hold"]["status"] != "held" {
            return Ok((id, None));
        }
        let creation = workflow_sdk_world::Document {
            event_type: "run_created".into(),
            run_id: id.clone(),
            event_id: format!("evnt_{:026}", 1),
            spec_version,
            created_at,
            consumed_through: None,
            correlation_id: None,
            frame: Some(input),
            event_data: seed,
        };
        Ok((
            id,
            Some(super::HeldStart::new(
                self.clone(),
                group,
                &ack,
                creation,
                codec,
                timings,
            )?),
        ))
    }

    /// Recover an admitted run after a lost start response. A plain wake
    /// can only resume an existing record, never recreate a missing one.
    pub fn wake_pending(&self, id: &str) -> Result<()> {
        self.deployment()?;
        let (run, context) = self.metadata(id, true)?;
        ensure!(
            run.status == "pending" && context.is_object(),
            "expected a pending Vercel run"
        );
        let namespace = context
            .get("queueNamespace")
            .map(|s| s.as_str().context("invalid queue namespace"))
            .transpose()?;
        let queue = queue_name(&run.workflow_name, namespace)?;
        let body = self.message(id, &queue, run.spec_version, None)?;
        self.publish(id, &queue, &body, super::queue::Route::Flow, &[])
    }

    fn message(
        &self,
        id: &str,
        queue: &str,
        version: u32,
        seed: Option<(&Value, &[u8])>,
    ) -> Result<Vec<u8>> {
        let mut out = Encoder::new(Vec::new());
        out.map(3)?
            .str("queueName")?
            .str(queue)?
            .str("deploymentId")?
            .str(self.deployment()?)?
            .str("payload")?;
        out.map(3)?.str("runId")?.str(id)?.str("traceCarrier")?;
        cbor::metadata(&mut out, &self.client.trace_carrier()?, 0)?;
        if let Some((fields, input)) = seed {
            out.str("runInput")?;
            cbor::metadata(&mut out, fields, 1)?;
            out.str("input")?.tag(Tag::new(64))?.bytes(input)?;
        } else {
            out.str("runSpecVersion")?.u32(version)?;
        }
        Ok(out.into_writer())
    }

    pub(super) fn publish(
        &self,
        id: &str,
        queue: &str,
        body: &[u8],
        route: super::queue::Route<'_>,
        extra: &[(&str, &str)],
    ) -> Result<()> {
        self.publish_ack(id, queue, body, route, extra).map(drop)
    }

    fn publish_ack(
        &self,
        id: &str,
        queue: &str,
        body: &[u8],
        route: super::queue::Route<'_>,
        extra: &[(&str, &str)],
    ) -> Result<Value> {
        use super::queue::Route;
        let topic = super::queue::topic(queue);
        let url = self
            .client
            .queue_endpoint(region(id)?, &["api", "v3", "topic", &topic])?;
        let mut headers = vec![
            ("vqs-deployment-id", self.deployment()?),
            ("x-vercel-queue-region", region(id)?),
            ("x-vercel-workflow-run-id", id),
        ];
        match route {
            Route::Step(step) => headers.push(("x-vercel-workflow-step-id", step)),
            Route::Flow => headers.push(("vqs-experimental-concurrency-key", id)),
            Route::Intermediate => {}
        }
        headers.extend_from_slice(extra);
        let unknown = || WriteError::new(id, "queue", "outcome-unknown", None);
        let mut response = self
            .client
            .post(&url, "application/cbor", &headers, body)
            .map_err(|_| unknown())?;
        if !response.status().is_success() {
            return Err(WriteError::response(id, "queue", &mut response).into());
        }
        if response.status() != 202 {
            let bytes = small_body(&mut response, 64 * 1024).map_err(|_| unknown())?;
            let ack: Value = serde_json::from_slice(&bytes).map_err(|_| unknown())?;
            if ack["messageId"].as_str().is_none_or(str::is_empty) {
                return Err(unknown().into());
            }
            return Ok(ack);
        }
        small_body(&mut response, 64 * 1024).map_err(|_| unknown())?;
        Ok(Value::Null)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn region_changes_preserve_wire_order_and_routing() {
        let mut last = String::new();
        for code in REGIONS[1..].iter().rev().cycle().take(96) {
            let id = mint(code).unwrap();
            assert!(id > last);
            assert_eq!(region(&id).unwrap(), *code);
            last = id;
        }
        assert!(mint("unknown").is_err());
        assert_eq!(region(&format!("wrun_{}", Ulid::new())).unwrap(), "iad1");
    }
}

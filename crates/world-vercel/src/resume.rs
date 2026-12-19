//! A resolved hook write and the wake have independent acknowledgements.
//! Always pin the endpoint, owner and sealed frame across explicit retries.
use anyhow::{Context, Result, bail, ensure};
use minicbor::{Decoder, Encoder};
use serde_json::{Value, json};
use workflow_sdk_payload::Payload;
use workflow_sdk_world::{HookResume, HookTarget, cbor};

use super::{
    VercelWorld,
    frames::MAX_METADATA,
    http,
    queue::Route,
    start::{queue_name, region},
    write::{Expect, select},
};

pub struct PreparedResume {
    world: VercelWorld,
    resume: HookResume,
    queue: String,
    at: u64,
    event: Option<String>,
    published: bool,
}

impl VercelWorld {
    pub fn prepare_resume(
        &self,
        token: &str,
        value: Payload,
        namespace: Option<&str>,
    ) -> Result<PreparedResume> {
        self.deployment()?;
        ensure!(!token.is_empty(), "missing hook token");
        let mut url = self.client.endpoint(&["v2", "hooks", "by-token"]);
        url.query_pairs_mut().append_pair("token", token);
        let hook: Value = self.client.get(&url, "application/cbor", true, |res| {
            let raw = http::small_body(res, MAX_METADATA as u64)?;
            match http::content_type(res)? {
                "application/cbor" => {
                    let mut input = Decoder::new(&raw);
                    let hook = select(
                        &mut input,
                        &[
                            "runId",
                            "hookId",
                            "token",
                            "projectId",
                            "environment",
                            "isWebhook",
                            "isSystem",
                            "claimedFrom",
                            "tokenRetentionUntil",
                            "resumeContext",
                            "resumeCapabilities",
                        ],
                    )?;
                    ensure!(input.position() == raw.len(), "trailing hosted hook data");
                    Ok(hook)
                }
                "application/json" => {
                    Ok(serde_json::from_slice(&raw).context("invalid hosted hook JSON")?)
                }
                _ => bail!("unexpected hosted hook content type"),
            }
        })?;
        ensure!(
            hook["token"] == token
                && hook["projectId"] == self.client.project_id()?
                && hook["environment"] == self.client.environment()?
                && hook["isWebhook"] == false
                && hook.get("isSystem").is_none_or(|v| v == false)
                && hook["claimedFrom"].is_null()
                && hook["tokenRetentionUntil"].is_null(),
            "expected an ordinary hook in this project and environment"
        );
        ensure!(
            hook["resumeCapabilities"]["hookResumeDedupVersion"]
                .as_u64()
                .is_some_and(|v| v >= 1),
            "Vercel hook resume deduplication unavailable"
        );
        let id = hook["runId"].as_str().context("missing hook run ID")?;
        region(id)?;
        // The lookup slice omits the queue namespace, run status and
        // encryption feature flag. Never infer plaintext from a missing key.
        let (run, context, recipient) = self.metadata_with_key(id, true)?;
        ensure!(run.status == "running", "hook run is no longer running");
        let hint = &hook["resumeContext"];
        if !hint.is_null() {
            ensure!(
                hint["deploymentId"] == run.deployment_id
                    && hint["workflowName"] == run.workflow_name
                    && hint
                        .get("runSpecVersion")
                        .is_none_or(|v| *v == run.spec_version)
                    && hint
                        .get("encryptionPublicKey")
                        .is_none_or(|k| k.as_str() == recipient.as_deref()),
                "inconsistent hosted hook target"
            );
        }
        let queue = queue_name(&run.workflow_name, namespace)?;
        let target = HookTarget {
            run_id: run.run_id,
            workflow: run.workflow_name,
            deployment: run.deployment_id,
            version: run.spec_version,
            token: token.into(),
            hook_id: hook["hookId"]
                .as_str()
                .context("missing hosted hook ID")?
                .into(),
        };
        Ok(PreparedResume {
            world: self.clone(),
            resume: target.prepare(&context, recipient.as_deref(), namespace, value)?,
            queue,
            at: super::now()?,
            event: None,
            published: false,
        })
    }
}

impl PreparedResume {
    pub fn run_id(&self) -> &str {
        &self.resume.target().run_id
    }
    pub fn resume_id(&self) -> &str {
        self.resume.resume_id()
    }

    /// One attempt per call. After a confirmed receipt only queue
    /// publication can be retried. A completed send is a local no-op.
    pub fn send(&mut self) -> Result<String> {
        let target = self.resume.target();
        let id = &target.run_id;
        if self.event.is_none() {
            let meta = json!({"eventType":"hook_received","specVersion":target.version,
                "correlationId":target.hook_id,"occurredAt":self.at,"inBand":false,
                "remoteRefBehavior":"lazy","hookToken":target.token,"workflowName":target.workflow,
                "resumeId":self.resume_id(),"resumePayloadDigest":self.resume.digest()});
            let (slot, _) =
                self.world
                    .create(id, &meta, self.resume.frame(), Expect::ResolvedHook)?;
            self.event = Some(format!("evnt_{slot:026}"));
        }
        let event = self.event.as_ref().expect("confirmed hook event");
        if !self.published {
            let mut body = Encoder::new(Vec::new());
            cbor::metadata(
                &mut body,
                &json!({"queueName":self.queue,"deploymentId":target.deployment,
                "payload":{"runId":id,"runSpecVersion":target.version,"wakeEventId":event,
                "traceCarrier":self.world.client.trace_carrier()?}}),
                0,
            )?;
            self.world
                .publish(id, &self.queue, &body.into_writer(), Route::Flow, &[])?;
            self.published = true;
        }
        Ok(event.clone())
    }
}

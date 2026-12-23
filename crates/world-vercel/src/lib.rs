//! Project-scoped Vercel World for static SDK runs.
mod ahead;
mod frames;
mod http;
mod queue;
mod resume;
mod start;
mod steps;
#[cfg(feature = "websocket")]
mod websocket;
mod write;

use anyhow::{Context, Result, bail, ensure};
use base64::{Engine, engine::general_purpose::STANDARD};
use minicbor::{Decoder, data::Type};
use serde::Deserialize;
use serde_json::{Map, Value};
use std::collections::HashSet;
use std::sync::{Arc, atomic::AtomicUsize};
use std::time::{SystemTime, UNIX_EPOCH};
use workflow_sdk_payload::storage::SdkCodec;
use workflow_sdk_world::{Document, Run, Snapshot, cbor};
use zeroize::Zeroizing;

pub use http::Config;
pub use queue::{HeldStart, JobResult, WorkerOptions};
pub use resume::PreparedResume;
pub use start::{AdmissionTimings, Start};
pub use steps::{StepFence, StepFrame, StepWriteTimings};
pub use workflow_sdk_world::{Reader, handoff};
pub use write::WriteError;

fn now() -> Result<u64> {
    Ok(SystemTime::now()
        .duration_since(UNIX_EPOCH)?
        .as_millis()
        .try_into()?)
}

/// Metadata only. User input and terminal payloads are read through events.
#[derive(Debug, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct RunInfo {
    pub run_id: String,
    pub workflow_name: String,
    pub deployment_id: String,
    pub spec_version: u32,
    pub status: String,
}

#[derive(Clone)]
pub struct VercelWorld {
    client: http::Client,
    local_key: Option<(String, Arc<Zeroizing<[u8; 32]>>)>,
    deployment: Option<String>,
    event_limit: Option<u64>,
    compact_step_receipts: bool,
    next_topic: Arc<AtomicUsize>,
    run_ahead: Option<(String, usize)>,
    turbo: Option<bool>,
}

// A lazy read can still contain inline bytes. Skip them at the CBOR
// boundary instead of copying, decoding or exposing them to the caller.
fn run_metadata(bytes: &[u8]) -> Result<Value> {
    let mut input = Decoder::new(bytes);
    let mut data = Map::new();
    for _ in 0..input.map()?.context("expected hosted run map")? {
        let field = input.str()?;
        if matches!(
            field,
            "runId"
                | "workflowName"
                | "deploymentId"
                | "specVersion"
                | "status"
                | "expiredAt"
                | "startHook"
                | "dynamicWorkflowCodeRef"
                | "attributes"
                | "executionContext"
                | "encryptionPublicKey"
        ) && input.datatype()? != Type::Undefined
        {
            ensure!(
                data.insert(field.into(), cbor::value(&mut input, 0)?)
                    .is_none(),
                "duplicate hosted run field"
            );
        } else {
            input.skip()?;
        }
    }
    ensure!(input.position() == bytes.len(), "trailing hosted run data");
    Ok(Value::Object(data))
}

impl VercelWorld {
    /// Create a project-scoped client with its own HTTP connection pool.
    pub fn new(config: Config) -> Result<Self> {
        Ok(Self::from_client(http::Client::new(config)?))
    }

    fn from_client(client: http::Client) -> Self {
        Self {
            client,
            local_key: None,
            deployment: None,
            event_limit: None,
            compact_step_receipts: false,
            next_topic: Arc::new(AtomicUsize::new(0)),
            run_ahead: None,
            turbo: None,
        }
    }

    /// Opt a replay-safe inline step into bounded speculative execution on
    /// first delivery. Its body may run again, or run without being recorded,
    /// if the owner loses the fence. Never opt in an irreversible effect.
    pub fn with_run_ahead(mut self, step: &str, depth: usize) -> Result<Self> {
        ensure!(
            !step.is_empty() && depth <= workflow_sdk_core::spec9::ahead::MAX_DEPTH,
            "invalid run-ahead limit"
        );
        self.run_ahead = (depth > 0).then(|| (step.to_owned(), depth));
        Ok(self)
    }

    /// Override Core's first-delivery preference for this worker. Disabling
    /// overlap leaves post-confirmation batching available. Enabling it does
    /// not by itself authorize a speculative step.
    pub fn with_turbo(mut self, enabled: bool) -> Self {
        self.turbo = Some(enabled);
        self
    }

    /// A Function supplies its request OIDC token and its own deployment key.
    /// Direct requests never pass through a user-configured API proxy.
    pub fn for_function(
        project: &str,
        environment: &str,
        deployment: &str,
        oidc: &str,
        deployment_key: Option<&str>,
    ) -> Result<Self> {
        let mut world = Self::from_client(http::Client::for_function(
            Config {
                project_id: project.into(),
                team_id: "oidc".into(),
                environment: environment.into(),
                token: Some(oidc.into()),
                api_url: None,
                trace_context: Default::default(),
            },
            oidc,
        )?)
        .with_deployment(deployment.into())?;
        if let Some(encoded) = deployment_key {
            let mut key = Zeroizing::new([0u8; 32]);
            ensure!(
                STANDARD.decode_slice(encoded, key.as_mut()).ok() == Some(32),
                "invalid deployment key"
            );
            world.local_key = Some((deployment.to_owned(), Arc::new(key)));
        }
        Ok(world)
    }

    /// Pin the event service to a trusted immutable Workflow Server preview.
    /// Pass the nine-character deployment suffix from host configuration,
    /// never from a guest or an incoming queue message.
    pub fn with_server_preview(mut self, suffix: &str) -> Result<Self> {
        self.client.preview(suffix)?;
        Ok(self)
    }

    /// Request metadata-only replies for fresh, fenced inline step batches.
    /// Servers may ignore this preference. Receipt checks are identical.
    pub fn with_compact_step_receipts(mut self, enabled: bool) -> Self {
        self.compact_step_receipts = enabled;
        self
    }

    /// Use one authenticated WebSocket for this run's event writes. Scope
    /// the client to one delivery and choose the preview before binding.
    #[cfg(feature = "websocket")]
    pub fn with_websocket(mut self, run: &str) -> Result<Self> {
        Self::validate_id(run)?;
        self.deployment()?;
        self.client.bind_socket(run)?;
        Ok(self)
    }

    /// Optionally run this on a worker during setup. A first `run_started`
    /// that finds the upgrade pending uses HTTP. Later writes share the
    /// single upgrade and never retry a socket write over HTTP.
    #[cfg(feature = "websocket")]
    pub fn open_websocket(&self) -> Result<()> {
        self.client.open_socket()
    }

    /// Release the run channel, including all clones held by workers.
    #[cfg(feature = "websocket")]
    pub fn close_websocket(&self) {
        self.client.close_socket();
    }

    /// Bind writes to one explicit deployment. Project-only clients are read-only.
    pub fn with_deployment(mut self, id: String) -> Result<Self> {
        ensure!(
            id.strip_prefix("dpl_").is_some_and(|s| !s.is_empty()
                && s.len() <= 128
                && s.bytes()
                    .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'-' | b'_'))),
            "invalid Vercel deployment ID"
        );
        self.deployment = Some(id);
        Ok(self)
    }

    fn deployment(&self) -> Result<&str> {
        self.deployment
            .as_deref()
            .context("VercelWorld is read-only without a deployment ID")
    }

    /// Read identity and status without resolving a run key or fetching events.
    pub fn get_run(&self, id: &str) -> Result<RunInfo> {
        self.metadata(id, false).map(|(run, _)| run)
    }

    fn metadata(&self, id: &str, writing: bool) -> Result<(RunInfo, Value)> {
        self.metadata_with_key(id, writing)
            .map(|(run, context, _)| (run, context))
    }

    fn validate_id(id: &str) -> Result<()> {
        ensure!(
            id.strip_prefix("wrun_").is_some_and(|s| !s.is_empty()
                && s.len() <= 128
                && s.bytes()
                    .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'_' | b'-'))),
            "invalid Vercel run ID"
        );
        Ok(())
    }

    /// Read the v5 log through the first page's snapshot. The host receives
    /// SDK frames, still encrypted, for its own replay and divergence checks.
    pub fn event_log(&mut self, id: &str) -> Result<(Vec<Document>, handoff::Cursor)> {
        Self::validate_id(id)?;
        let (events, pos) = self.read_range(id, 0, None, false)?;
        Ok((
            events,
            handoff::Cursor {
                seq: pos.seq,
                seq_in_band: pos.seq_in_band,
            },
        ))
    }

    fn metadata_with_key(
        &self,
        id: &str,
        writing: bool,
    ) -> Result<(RunInfo, Value, Option<String>)> {
        Self::validate_id(id)?;
        let mut url = self.client.endpoint(&["v2", "runs", id]);
        url.query_pairs_mut()
            .append_pair("remoteRefBehavior", "lazy");
        let mut value: Value = self.client.get(&url, "application/cbor", true, |res| {
            let raw = http::small_body(res, frames::MAX_METADATA as u64)?;
            match http::content_type(res)? {
                "application/cbor" => run_metadata(&raw),
                "application/json" => {
                    Ok(serde_json::from_slice(&raw).context("invalid hosted run JSON")?)
                }
                _ => bail!("unexpected hosted run content type"),
            }
        })?;
        // A completed run can carry its future retention deadline. It
        // remains readable, including for duplicate queue deliveries.
        if let Some(expiry) = value.get_mut("expiredAt").filter(|v| !v.is_null()) {
            frames::normalize_date(expiry)?;
            ensure!(
                expiry.as_u64().context("invalid Vercel expiry")? > now()?,
                "hosted run has expired"
            );
        }
        ensure!(
            value["startHook"].is_null() && value["dynamicWorkflowCodeRef"].is_null(),
            "unsupported start hook or dynamic run"
        );
        let context = value
            .get_mut("executionContext")
            .map(Value::take)
            .unwrap_or_default();
        if writing {
            ensure!(
                value["deploymentId"] == self.deployment()?,
                "wrong Vercel deployment"
            );
            ensure!(
                value["attributes"].get("$retention").is_none()
                    && value["attributes"].get("$parentRunId").is_none()
                    && context.get("completionParentRunId").is_none()
                    && context.get("dynamicWorkflow").is_none(),
                "unsupported Vercel run resources"
            );
        }
        let public_key = value
            .get("encryptionPublicKey")
            .filter(|v| !v.is_null())
            .map(|v| {
                v.as_str()
                    .map(str::to_owned)
                    .context("invalid run public key")
            })
            .transpose()?;
        let run: RunInfo = serde_json::from_value(value)
            .map_err(|_| anyhow::anyhow!("invalid hosted run metadata"))?;
        ensure!(
            run.run_id == id
                && !run.workflow_name.is_empty()
                && !run.deployment_id.is_empty()
                && !matches!(run.deployment_id.as_str(), "." | ".."),
            "wrong hosted run identity"
        );
        ensure!(
            (9..=11).contains(&run.spec_version),
            "unsupported hosted spec version"
        );
        ensure!(
            matches!(
                run.status.as_str(),
                "pending" | "running" | "completed" | "cancelled" | "failed"
            ),
            "unsupported hosted run status"
        );
        Ok((run, context, public_key))
    }

    fn run_codec(&self, deployment: &str, id: &str) -> Result<Option<SdkCodec>> {
        if let Some((bound, secret)) = &self.local_key {
            if bound == deployment {
                let mut key = Zeroizing::new([0u8; 32]);
                hkdf::Hkdf::<sha2::Sha256>::new(None, secret.as_slice())
                    .expand(
                        format!("{}|{id}", self.client.project_id()?).as_bytes(),
                        key.as_mut(),
                    )
                    .map_err(|_| anyhow::anyhow!("invalid run key length"))?;
                return Ok(Some(SdkCodec::new(Some(&key))));
            }
        }
        let url = self.client.key_url(deployment, id)?;
        self.client.get(&url, "application/json", false, |res| {
            ensure!(
                http::content_type(res)? == "application/json",
                "unexpected run-key content type"
            );
            let raw = Zeroizing::new(http::small_body(res, 4096)?);
            // Only an explicit JSON null permits plaintext admission. A
            // missing, repeated or malformed key is a failed lookup.
            #[derive(Deserialize)]
            struct Key<'a> {
                #[serde(borrow, deserialize_with = "Deserialize::deserialize")]
                key: Option<&'a str>,
            }
            let reply: Key = serde_json::from_slice(&raw)
                .map_err(|_| anyhow::anyhow!("invalid run-key response"))?;
            let Some(encoded) = reply.key else {
                return Ok(None);
            };
            let mut key = Zeroizing::new([0u8; 32]);
            ensure!(
                STANDARD.decode_slice(encoded, key.as_mut()).ok() == Some(32),
                "invalid hosted run key"
            );
            Ok(Some(SdkCodec::new(Some(&key))))
        })
    }
}

impl VercelWorld {
    /// Resolve a completed deployment-bound run's durable output, even after
    /// the Function which executed it has gone away.
    pub fn completed_output(
        &mut self,
        id: &str,
        workflow: &str,
    ) -> Result<Option<(u64, workflow_sdk_payload::Payload)>> {
        let (run, context) = self.metadata(id, true)?;
        ensure!(run.workflow_name == workflow, "wrong workflow");
        match run.status.as_str() {
            "pending" | "running" => return Ok(None),
            "completed" => (),
            _ => bail!("workflow {}", run.status),
        }
        let (records, _) = self.read_range(id, 0, None, false)?;
        let completion = records
            .iter()
            .find(|d| d.event_type == "run_completed")
            .context("missing completion")?;
        let bytes = completion.frame.as_deref().context("missing output")?;
        let codec = if context["features"]["encryption"] == true || bytes.starts_with(b"encr") {
            self.run_codec(&run.deployment_id, id)?
                .context("missing deployment key")?
        } else {
            SdkCodec::new(None)
        };
        Ok(Some((completion.created_at, codec.decode(bytes, false)?)))
    }

    fn load(
        &mut self,
        id: &str,
        through: Option<u64>,
        supplied: &SdkCodec,
        writing: bool,
    ) -> Result<(Snapshot, Option<SdkCodec>)> {
        ensure!(through != Some(0), "invalid SDK history prefix");
        let (run, context) = self.metadata(id, writing)?;
        self.load_events(run, context, through, supplied, writing)
    }

    // Read a dense physical interval, excluding `after`. For a displaced
    // result, begin at the cursor already consumed by the retained guest.
    fn read_range(
        &mut self,
        id: &str,
        after: u64,
        through: Option<u64>,
        writing: bool,
    ) -> Result<(Vec<Document>, frames::Position)> {
        ensure!(
            through.is_none_or(|end| end > after),
            "empty hosted event range"
        );
        self.event_limit = None;
        let mut records = Vec::new();
        let mut cursors = HashSet::new();
        let mut cursor = (after > 0).then(|| format!("eid:evnt_{after:026}"));
        let mut first = None::<frames::Position>;
        let mut latest = None::<frames::Position>;
        let mut remaining = frames::MAX_HISTORY;
        loop {
            let mut url = self.client.endpoint(&["v5", "runs", id, "events"]);
            let limit = through
                .or(first.map(|p| p.seq))
                .map_or(frames::PAGE_SIZE as u64, |end| {
                    (end - after - records.len() as u64).min(frames::PAGE_SIZE as u64)
                });
            if let Some(value) = &cursor {
                url.query_pairs_mut().append_pair("cursor", value);
            }
            url.query_pairs_mut()
                .append_pair("limit", &limit.to_string())
                .append_pair("sortOrder", "asc")
                .append_pair("remoteRefBehavior", "resolve");
            let page = self.client.get(&url, frames::MEDIA, true, |res| {
                frames::page(res, remaining)
            })?;
            remaining = page.remaining;
            if let Some(limit) = page.max_events {
                self.event_limit = Some(self.event_limit.map_or(limit, |prev| prev.min(limit)));
            }
            if let Some(position) = page.position {
                if let Some(previous) = latest {
                    ensure!(
                        position.seq >= previous.seq
                            && position.seq_in_band >= previous.seq_in_band
                            && position.seq_in_band - previous.seq_in_band
                                <= position.seq - previous.seq,
                        "hosted snapshot regressed"
                    );
                }
                latest = Some(position);
                first.get_or_insert(position);
            }
            let pinned = first.context("missing hosted event snapshot")?;
            if writing {
                ensure!(
                    page.position == Some(pinned)
                        && after + records.len() as u64 + page.records.len() as u64 <= pinned.seq,
                    "changed Vercel write snapshot; reload the run"
                );
            }
            let end = through.unwrap_or(pinned.seq);
            ensure!(
                end <= pinned.seq && end <= 100_000,
                "invalid or oversized SDK history prefix"
            );
            ensure!(!page.records.is_empty(), "empty hosted event page");
            // Pagination may observe later appends. Never move the verified
            // boundary beyond the first response's physical snapshot.
            for record in page.records {
                let slot = after + records.len() as u64 + 1;
                if slot > end {
                    break;
                }
                ensure!(
                    record.run_id == id && record.event_id == format!("evnt_{slot:026}"),
                    "gap or wrong run in hosted history"
                );
                records.push(record);
            }
            if after + records.len() as u64 == end {
                ensure!(
                    !writing || end < pinned.seq || page.next.is_none(),
                    "changed Vercel write snapshot; reload the run"
                );
                break;
            }
            let next = page.next.context("incomplete hosted event snapshot")?;
            ensure!(cursors.insert(next.clone()), "repeated hosted page cursor");
            cursor = Some(next);
        }
        let position = first.context("missing hosted snapshot")?;
        Ok((records, position))
    }

    fn load_events(
        &mut self,
        run: RunInfo,
        context: Value,
        through: Option<u64>,
        supplied: &SdkCodec,
        writing: bool,
    ) -> Result<(Snapshot, Option<SdkCodec>)> {
        let id = run.run_id.as_str();
        let (records, position) = self.read_range(id, 0, through, writing)?;
        let creation = &records[0];
        let data = &creation.event_data;
        ensure!(
            creation.event_type == "run_created"
                && data["deploymentId"] == run.deployment_id
                && data["workflowName"] == run.workflow_name
                && creation.spec_version == run.spec_version,
            "wrong hosted run creation"
        );
        ensure!(
            data["dynamicWorkflowCode"].is_null()
                && data["dynamicWorkflowCodeRef"].is_null()
                && data["executionContext"]["dynamicWorkflow"].is_null(),
            "unsupported dynamic run"
        );
        let encrypted = data["executionContext"]["features"]["encryption"] == true
            || creation
                .frame
                .as_ref()
                .is_some_and(|bytes| bytes.starts_with(b"encr"));
        if writing {
            ensure!(
                position.seq_in_band >= 1
                    && (context.is_null() || context == data["executionContext"])
                    && data["attributes"].get("$retention").is_none()
                    && data["attributes"].get("$parentRunId").is_none(),
                "invalid Vercel write snapshot"
            );
        }
        let resolved = if encrypted && !supplied.encrypted() {
            Some(
                self.run_codec(&run.deployment_id, id)?
                    .context("no key for encrypted run")?,
            )
        } else {
            None
        };
        let codec = resolved.as_ref().unwrap_or(supplied);
        let run = Run {
            run_id: run.run_id,
            workflow_name: run.workflow_name,
            deployment_id: run.deployment_id,
            spec_version: run.spec_version,
            status: run.status,
            seq: position.seq,
            seq_in_band: position.seq_in_band,
        };
        Ok((
            Snapshot::project(run, through, codec, records.into_iter().map(Ok))?,
            resolved,
        ))
    }
}

impl Reader for VercelWorld {
    fn snapshot(&mut self, id: &str, through: Option<u64>, codec: &SdkCodec) -> Result<Snapshot> {
        self.load(id, through, codec, false)
            .map(|(snapshot, _)| snapshot)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn function_uses_the_sdk_run_key_and_direct_regional_routes() -> Result<()> {
        let world = VercelWorld::for_function(
            "prj_test",
            "preview",
            "dpl_test",
            "test-token",
            Some(&STANDARD.encode([7; 32])),
        )?;
        assert_eq!(
            world.client.endpoint(&["v5"]).as_str(),
            "https://vercel-workflow.com/api/v5"
        );
        let preview = world.clone().with_server_preview("abcdef123")?;
        assert_eq!(
            preview.client.endpoint(&["v5"]).as_str(),
            "https://workflow-server-abcdef123.vercel.sh/api/v5"
        );
        assert_eq!(
            preview.client.key_url("dpl_test", "wrun_test")?,
            world.client.key_url("dpl_test", "wrun_test")?
        );
        for invalid in [
            "",
            "abc/ef123",
            "abc.ef123",
            "abcdef123.example.com",
            "branch-latest",
        ] {
            assert!(world.clone().with_server_preview(invalid).is_err());
        }
        assert_eq!(
            world
                .client
                .queue_endpoint("fra1", &["api", "v3"])?
                .as_str(),
            "https://fra1.vercel-queue.com/api/v3"
        );
        assert!(world.client.queue_endpoint("example.org", &[]).is_err());
        // Node hkdfSync('sha256', Buffer.alloc(32,7), Buffer.alloc(32),
        // 'prj_test|wrun_sample', 32), matching the shipping SDK.
        let key: [u8; 32] = STANDARD
            .decode("vvBg5yDxSI3V6VzQ/NFPtG/u5UAeQ0k1/x5UwZPnAaI=")?
            .try_into()
            .unwrap();
        let payload = workflow_sdk_payload::Payload::from(42);
        let frame = SdkCodec::new(Some(&key)).encode(&payload, false)?;
        assert_eq!(
            world
                .run_codec("dpl_test", "wrun_sample")?
                .unwrap()
                .decode(&frame, false)?,
            payload
        );
        assert!(
            world
                .run_codec("dpl_test", "wrun_other")?
                .unwrap()
                .decode(&frame, false)
                .is_err()
        );
        Ok(())
    }
}

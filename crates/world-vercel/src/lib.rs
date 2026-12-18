//! Read-only adapter for project-scoped hosted Workflow API calls.
mod frames;
mod http;

use anyhow::{Context, Result, bail, ensure};
use base64::{Engine, engine::general_purpose::STANDARD};
use minicbor::{Decoder, data::Type};
use serde::Deserialize;
use serde_json::{Map, Value};
use std::collections::HashSet;
use workflow_sdk_payload::storage::SdkCodec;
use workflow_sdk_world::{Run, Snapshot, cbor};
use zeroize::Zeroizing;

pub use http::Config;
pub use workflow_sdk_world::Reader;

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
        Ok(Self {
            client: http::Client::new(config)?,
        })
    }

    /// Read identity and status without resolving a run key or fetching events.
    pub fn get_run(&self, id: &str) -> Result<RunInfo> {
        ensure!(
            id.strip_prefix("wrun_").is_some_and(|s| !s.is_empty()
                && s.len() <= 128
                && s.bytes()
                    .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'_' | b'-'))),
            "invalid Vercel run ID"
        );
        let mut url = self.client.endpoint(&["v2", "runs", id]);
        url.query_pairs_mut()
            .append_pair("remoteRefBehavior", "lazy");
        let value: Value = self.client.get(&url, "application/cbor", true, |res| {
            let raw = http::small_body(res, frames::MAX_METADATA as u64)?;
            match http::content_type(res)? {
                "application/cbor" => run_metadata(&raw),
                "application/json" => {
                    Ok(serde_json::from_slice(&raw).context("invalid hosted run JSON")?)
                }
                _ => bail!("unexpected hosted run content type"),
            }
        })?;
        ensure!(value["expiredAt"].is_null(), "hosted run has expired");
        ensure!(
            value["startHook"].is_null() && value["dynamicWorkflowCodeRef"].is_null(),
            "unsupported start hook or dynamic run"
        );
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
        Ok(run)
    }

    fn run_codec(&self, run: &RunInfo) -> Result<SdkCodec> {
        let url = self.client.key_url(&run.deployment_id, &run.run_id)?;
        self.client.get(&url, "application/json", false, |res| {
            ensure!(
                http::content_type(res)? == "application/json",
                "unexpected run-key content type"
            );
            let raw = Zeroizing::new(http::small_body(res, 4096)?);
            #[derive(Deserialize)]
            struct Key<'a> {
                key: Option<&'a str>,
            }
            let reply: Key = serde_json::from_slice(&raw)
                .map_err(|_| anyhow::anyhow!("invalid run-key response"))?;
            let mut key = Zeroizing::new([0u8; 32]);
            ensure!(
                STANDARD
                    .decode_slice(reply.key.context("no key for encrypted run")?, key.as_mut())
                    .ok()
                    == Some(32),
                "invalid hosted run key"
            );
            Ok(SdkCodec::new(Some(&key)))
        })
    }
}

impl Reader for VercelWorld {
    fn snapshot(&mut self, id: &str, through: Option<u64>, codec: &SdkCodec) -> Result<Snapshot> {
        ensure!(through != Some(0), "invalid SDK history prefix");
        let run = self.get_run(id)?;
        let mut records = Vec::new();
        let mut cursors = HashSet::new();
        let mut cursor = None::<String>;
        let mut first = None::<frames::Position>;
        let mut latest = None::<frames::Position>;
        let mut remaining = frames::MAX_HISTORY;
        loop {
            let mut url = self.client.endpoint(&["v5", "runs", id, "events"]);
            let limit = through
                .or(first.map(|p| p.seq))
                .map_or(frames::PAGE_SIZE as u64, |end| {
                    (end - records.len() as u64).min(frames::PAGE_SIZE as u64)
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
            let end = through.unwrap_or(pinned.seq);
            ensure!(
                end <= pinned.seq && end <= 100_000,
                "invalid or oversized SDK history prefix"
            );
            ensure!(!page.records.is_empty(), "empty hosted event page");
            // Pagination may observe later appends. Never move the verified
            // boundary beyond the first response's physical snapshot.
            for record in page.records {
                let slot = records.len() as u64 + 1;
                if slot > end {
                    break;
                }
                ensure!(
                    record.run_id == id && record.event_id == format!("evnt_{slot:026}"),
                    "gap or wrong run in hosted history"
                );
                records.push(record);
            }
            if records.len() as u64 == end {
                break;
            }
            let next = page.next.context("incomplete hosted event snapshot")?;
            ensure!(cursors.insert(next.clone()), "repeated hosted page cursor");
            cursor = Some(next);
        }
        let position = first.context("missing hosted snapshot")?;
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
        let resolved;
        let codec = if encrypted && !codec.encrypted() {
            resolved = self.run_codec(&run)?;
            &resolved
        } else {
            codec
        };
        let run = Run {
            run_id: run.run_id,
            workflow_name: run.workflow_name,
            deployment_id: run.deployment_id,
            spec_version: run.spec_version,
            status: run.status,
            seq: position.seq,
            seq_in_band: position.seq_in_band,
        };
        Snapshot::project(run, through, codec, records.into_iter().map(Ok))
    }
}

//! Admission and first Graphile wake commit together. A worker can always
//! load slot one, so the queue does not need a second copy of the input.
use std::time::{Duration, UNIX_EPOCH};

use anyhow::{Result, ensure};
use base64::{Engine, engine::general_purpose::STANDARD};
use serde_json::json;
use workflow_sdk_payload::{Node, Payload, storage::SdkCodec};
use workflow_sdk_world::portable_payload;
use zeroize::Zeroizing;

use super::{PostgresWorld, cbor, queue};

pub struct Start<'a> {
    pub workflow: &'a str,
    pub arguments: Payload,
    pub runtime: &'a str,
    pub spec_version: u32,
    pub namespace: Option<&'a str>,
}

impl PostgresWorld {
    /// Start a static SDK workflow. Resolve the run key only after the ID
    /// exists and before opening a transaction. Return only committed IDs.
    pub fn start(
        &mut self,
        start: Start<'_>,
        resolve: impl FnOnce(&str) -> Result<Option<[u8; 32]>>,
    ) -> Result<String> {
        let Start {
            workflow,
            arguments,
            runtime,
            spec_version,
            namespace,
        } = start;
        ensure!(
            !workflow.is_empty()
                && workflow
                    .bytes()
                    .all(|c| c.is_ascii_alphanumeric() || b"_-./@()[]".contains(&c)),
            "invalid workflow name"
        );
        ensure!((9..=11).contains(&spec_version), "unsupported run spec");
        ensure!(
            matches!(runtime, "node" | "quickjs"),
            "unsupported workflow VM"
        );
        let arguments = portable_payload(arguments)?;
        ensure!(
            matches!(arguments.node()?, Node::Array(_)),
            "expected positional arguments"
        );
        let ulid = ulid::Ulid::new();
        let id = format!("wrun_{ulid}");
        let at = UNIX_EPOCH + Duration::from_millis(ulid.timestamp_ms());
        let key = resolve(&id)?.map(Zeroizing::new);
        let codec = SdkCodec::new(key.as_deref());
        let input = cbor::frame(&codec.encode(&arguments, false)?)?;
        let public_key = codec.hook_public_key().map(|bytes| STANDARD.encode(bytes));
        let mut context = json!({
            "workflowVm":runtime,"traceCarrier":{},"features":{"encryption":codec.encrypted()},
            "hookResumeInputVersion":1,
        });
        if runtime == "quickjs" {
            context["quickjsClock"] = json!("delivery");
        }
        if let Some(ns) = namespace {
            context["queueNamespace"] = json!(ns);
        }
        let topic = queue::topic(&context)?;
        let encoded_context = cbor::encode(&context, None)?;
        let mut data = json!({"workflowName":workflow,"deploymentId":self.deployment,"executionContext":context});
        if let Some(public) = &public_key {
            data["encryptionPublicKey"] = json!(public);
        }
        let event = cbor::encode(&data, Some(("input", &input)))?;
        let version = i32::try_from(spec_version)?;
        let mut tx = self.db.transaction()?;
        tx.execute(
            "INSERT INTO workflow.workflow_runs (id,name,deployment_id,status,spec_version,
             job_prefix,app_prefix,execution_context_cbor,input_cbor,encryption_public_key,created_at,updated_at)
             VALUES ($1,$2,$3,'pending',$4::integer,$5,$6,$7,$8,$9,$10,$10)",
            &[&id,&workflow,&self.deployment,&version,&self.prefix,&self.app,&encoded_context,&input,&public_key,&at],
        )?;
        tx.execute(
            "INSERT INTO workflow.workflow_event_slots (run_id,seq_in_band) VALUES ($1,1)",
            &[&id],
        )?;
        tx.execute(
            "INSERT INTO workflow.workflow_events (run_id,id,type,spec_version,created_at,payload_cbor)
             VALUES ($1,$2,'run_created',$3,$4,$5)",
            &[&id,&format!("evnt_{:026}",1),&version,&at,&event],
        )?;
        let message = format!("msg_{}", ulid::Ulid::new());
        let body = json!({"runId":id,"runSpecVersion":spec_version,"traceCarrier":{}});
        queue::enqueue(
            &mut tx,
            &self.prefix,
            &topic,
            workflow,
            &body,
            &message,
            &message,
        )?;
        tx.commit()?;
        let _ = self
            .db
            .query_one("SELECT pg_notify('workflow_run_events',$1)", &[&id]);
        Ok(id)
    }
}

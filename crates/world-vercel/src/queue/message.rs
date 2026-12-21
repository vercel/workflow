//! One pinned VQS message. The queue supplies routing and lease metadata;
//! the SDK log supplies arguments, correlations and attempt numbers.
use anyhow::{Context, Result, bail, ensure};
use chrono::DateTime;
use minicbor::{Decoder, data::Type};
use serde_json::{Value, json};
use workflow_sdk_world::{Continuation, cbor, handoff::StepMessage};

use super::super::start::{queue_name, region};

pub(super) enum Enqueued {
    Local(std::time::Instant),
    Remote(u64),
}

impl Enqueued {
    pub fn age_ms(&self) -> Result<u64> {
        Ok(match self {
            Self::Local(sent) => sent.elapsed().as_millis().try_into()?,
            Self::Remote(created) => crate::now()?.saturating_sub(*created),
        })
    }
}

pub(super) struct Envelope {
    pub enqueued: Enqueued,
    pub message_id: String,
    pub receipt: String,
    pub delivery_count: u32,
    pub handoffs: u32,
    pub expires_at: u64,
    pub body: Value,
}

pub(super) struct Message {
    pub run: String,
    pub queue: String,
    pub workflow: String,
    pub version: u32,
    pub step: Option<StepMessage>,
    pub timer: Option<Continuation>,
}

fn timestamp(s: &str) -> Result<u64> {
    Ok(DateTime::parse_from_rfc3339(s)
        .context("invalid queue timestamp")?
        .timestamp_millis()
        .try_into()?)
}

// Do not decode a second copy of workflow input, step input, or run
// context. Skip the payload bytes even when the sender included them.
fn fields(input: &mut Decoder<'_>, depth: u8) -> Result<Value> {
    ensure!(depth <= 2, "nested Vercel queue envelope");
    let mut result = json!({});
    for _ in 0..input.map()?.context("expected Vercel queue map")? {
        let name = input.str()?;
        if input.datatype()? == Type::Undefined {
            input.undefined()?;
            continue;
        }
        ensure!(result.get(name).is_none(), "duplicate Vercel queue field");
        let value = match name {
            "payload" | "runInput" | "runContext" => fields(input, depth + 1)?,
            "runId" | "deploymentId" | "queueName" | "workflowName" | "environment"
            | "runSpecVersion" | "specVersion" | "stepId" | "stepName" | "stepAttempt"
            | "stepCreatedEventId" | "waitContinuation" => cbor::value(input, 0)?,
            "stepInput" => {
                input.skip()?;
                Value::Bool(true)
            }
            "invoke"
            | "hookInput"
            | "completeWaits"
            | "lockTick"
            | "__healthCheck"
            | "startHook"
            | "dynamicWorkflowCode"
            | "dynamicWorkflowCodeRef" => bail!("unsupported Vercel queue operation"),
            _ => {
                input.skip()?;
                continue;
            }
        };
        result[name] = value;
    }
    Ok(result)
}

fn boundary(content_type: &str) -> Result<&str> {
    let mut parts = content_type.split(';');
    ensure!(
        parts
            .next()
            .is_some_and(|s| s.trim().eq_ignore_ascii_case("multipart/mixed")),
        "expected multipart Vercel queue response"
    );
    let value = parts
        .filter_map(|s| s.trim().split_once('='))
        .find(|(k, _)| k.eq_ignore_ascii_case("boundary"))
        .map(|(_, v)| v.trim())
        .context("missing queue boundary")?;
    let value = value
        .strip_prefix('"')
        .and_then(|v| v.strip_suffix('"'))
        .unwrap_or(value);
    ensure!(
        !value.is_empty()
            && value.len() <= 70
            && value.bytes().all(|b| b.is_ascii_graphic() && b != b'"'),
        "invalid queue boundary"
    );
    Ok(value)
}

impl Envelope {
    pub fn parse(content_type: &str, bytes: &[u8]) -> Result<Self> {
        let boundary = boundary(content_type)?;
        let bytes = bytes
            .strip_prefix(format!("--{boundary}\r\n").as_bytes())
            .context("missing queue part")?;
        let bytes = bytes
            .strip_suffix(b"\r\n")
            .unwrap_or(bytes)
            .strip_suffix(format!("\r\n--{boundary}--").as_bytes())
            .context("incomplete queue part")?;
        let mut headers = [httparse::EMPTY_HEADER; 48];
        let httparse::Status::Complete((offset, headers)) =
            httparse::parse_headers(bytes, &mut headers)?
        else {
            bail!("truncated queue headers")
        };
        ensure!(offset <= 16 * 1024, "oversized queue headers");
        Self::decode(&bytes[offset..], |key| {
            let mut values = headers.iter().filter(|h| h.name.eq_ignore_ascii_case(key));
            let first = values.next();
            ensure!(values.next().is_none(), "duplicate queue header");
            Ok(first.map(|h| std::str::from_utf8(h.value)).transpose()?)
        })
    }

    pub fn push(headers: &ureq::http::HeaderMap, payload: &[u8]) -> Result<Self> {
        ensure!(
            payload.len() <= workflow_sdk_payload::MAX_BYTES + 1024 * 1024,
            "oversized Vercel queue message"
        );
        Self::decode(payload, |key| {
            let name = match key {
                "vqs-message-id" => "ce-vqsmessageid",
                "vqs-receipt-handle" => "ce-vqsreceipthandle",
                "vqs-delivery-count" => "ce-vqsdeliverycount",
                "vqs-experimental-handoff-count" => "ce-vqsexperimentalhandoffcount",
                "vqs-timestamp" => "ce-vqscreatedat",
                "vqs-expires-at" => "ce-vqsexpiresat",
                _ => key,
            };
            let mut values = headers.get_all(name).iter();
            let first = values.next();
            ensure!(values.next().is_none(), "duplicate queue header");
            Ok(first.map(|v| v.to_str()).transpose()?)
        })
    }

    fn decode<'a>(payload: &[u8], get: impl Fn(&str) -> Result<Option<&'a str>>) -> Result<Self> {
        let need = |key: &str| {
            get(key)?
                .filter(|v| !v.is_empty())
                .context("missing queue header")
        };
        let message_id = need("vqs-message-id")?;
        let receipt = need("vqs-receipt-handle")?;
        // The queue owns the format. Preserve the opaque ID across
        // deliveries; only the receipt is a URL segment.
        ensure!(
            message_id.bytes().all(|c| c.is_ascii_graphic())
                && receipt.bytes().all(|c| c.is_ascii_graphic())
                && !matches!(receipt, "." | ".."),
            "invalid queue identity"
        );
        let delivery_count = need("vqs-delivery-count")?.parse()?;
        let handoffs = get("vqs-experimental-handoff-count")?
            .unwrap_or("0")
            .parse()?;
        ensure!(
            delivery_count >= 1 && handoffs <= delivery_count,
            "invalid delivery count"
        );
        let created = timestamp(need("vqs-timestamp")?)?;
        let expires_at = get("vqs-expires-at")?
            .map(timestamp)
            .transpose()?
            .unwrap_or(created + 86_400_000);
        ensure!(expires_at > created, "invalid queue expiry");
        ensure!(
            need("content-type")?
                .split(';')
                .next()
                .is_some_and(|t| t.trim().eq_ignore_ascii_case("application/cbor")),
            "expected CBOR queue body"
        );
        if let Some(len) = get("content-length")? {
            ensure!(
                len.parse::<usize>()? == payload.len(),
                "incorrect queue body length"
            );
        }
        let mut input = Decoder::new(payload);
        let body = fields(&mut input, 0)?;
        ensure!(
            input.position() == payload.len(),
            "unexpected additional queue data"
        );
        Ok(Self {
            enqueued: Enqueued::Remote(created),
            message_id: message_id.into(),
            receipt: receipt.into(),
            delivery_count,
            handoffs,
            expires_at,
            body,
        })
    }

    pub fn message(
        &self,
        workflow: &str,
        options: &super::WorkerOptions<'_>,
        deployment: &str,
        environment: &str,
    ) -> Result<Message> {
        let queue = queue_name(workflow, options.namespace)?;
        ensure!(self.body["queueName"] == queue, "wrong workflow queue");
        let payload = &self.body["payload"];
        let run = payload["runId"].as_str().context("missing queue run ID")?;
        ensure!(region(run)? == options.region, "wrong queue region");
        let seed = &payload["runInput"];
        let context = &payload["runContext"];
        for source in [&self.body, payload, seed, context] {
            ensure!(
                source.get("deploymentId").is_none_or(|v| v == deployment),
                "wrong queue deployment"
            );
            ensure!(
                source.get("workflowName").is_none_or(|v| v == workflow),
                "wrong queue workflow"
            );
            ensure!(
                source.get("environment").is_none_or(|v| v == environment),
                "wrong queue environment"
            );
        }
        let mut version = None;
        for v in [
            seed.get("specVersion"),
            context.get("specVersion"),
            payload.get("runSpecVersion"),
        ]
        .into_iter()
        .flatten()
        {
            let n = v.as_u64().context("invalid queue spec")?;
            ensure!(
                (9..=11).contains(&n) && version.is_none_or(|prev| prev == n),
                "inconsistent queue spec"
            );
            version = Some(n);
        }
        let version = version.context("unstamped workflow message")? as u32;
        let step = StepMessage::parse(payload)?;
        let timer = if let Some(t) = payload.get("waitContinuation") {
            ensure!(seed.is_null(), "unexpected queue timer");
            Some(Continuation::parse(t).context("unsupported queue timer")?)
        } else {
            None
        };
        Ok(Message {
            run: run.into(),
            queue,
            workflow: workflow.into(),
            version,
            step,
            timer,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const TYPE: &str = "multipart/mixed; boundary=part";

    fn wire(extra: &str, body: &[u8]) -> Vec<u8> {
        let mut bytes = format!(
            "--part\r\nContent-Type: application/cbor\r\nVqs-Message-Id: msg_one\r\n\
             Vqs-Receipt-Handle: private/one+=\r\nVqs-Timestamp: 2026-12-18T00:00:00Z\r\n\
             Vqs-Delivery-Count: 1\r\n{extra}\r\n"
        )
        .into_bytes();
        bytes.extend_from_slice(body);
        bytes.extend_from_slice(b"\r\n--part--\r\n");
        bytes
    }

    #[test]
    fn binary_callback_requires_one_unambiguous_receipt_and_envelope() {
        let mut headers = ureq::http::HeaderMap::new();
        for (key, value) in [
            ("content-type", "application/cbor"),
            ("ce-vqsmessageid", "msg_one"),
            ("ce-vqsreceipthandle", "opaque/lease"),
            ("ce-vqscreatedat", "2026-12-18T00:00:00Z"),
            ("ce-vqsdeliverycount", "1"),
        ] {
            headers.insert(key, value.parse().unwrap());
        }
        assert_eq!(
            Envelope::push(&headers, &[0xa0]).unwrap().receipt,
            "opaque/lease"
        );
        assert!(Envelope::push(&headers, &[0xa0, 0xa0]).is_err());
        headers.append("ce-vqsreceipthandle", "another".parse().unwrap());
        assert!(Envelope::push(&headers, &[0xa0]).is_err());
        headers.remove("ce-vqsreceipthandle");
        assert!(Envelope::push(&headers, &[0xa0]).is_err());
    }

    #[test]
    fn one_binary_part_must_identify_exactly_one_lease() {
        let valid = wire("", &[0xa0]);
        assert_eq!(
            Envelope::parse(TYPE, &valid).unwrap().receipt,
            "private/one+="
        );
        for invalid in [
            wire("vqs-receipt-handle: private/two\r\n", &[0xa0]),
            wire("Content-Length: 2\r\n", &[0xa0]),
            wire("Vqs-Experimental-Handoff-Count: 2\r\n", &[0xa0]),
            wire("", &[0xa0, 0xa0]),
            valid[..valid.len() - 4].to_vec(),
            [valid.as_slice(), valid.as_slice()].concat(),
        ] {
            assert!(Envelope::parse(TYPE, &invalid).is_err());
        }
    }

    #[test]
    fn reject_conflicting_stamps_and_unsupported_operations_before_dispatch() {
        let options = super::super::WorkerOptions::default();
        let mut payload = json!({"runId":format!("wrun_{}",ulid::Ulid::new()),"runSpecVersion":9});
        let decode = |value: &Value| {
            let mut bytes = minicbor::Encoder::new(Vec::new());
            cbor::metadata(
                &mut bytes,
                &json!({"queueName":"__wkf_workflow_example","payload":value}),
                0,
            )?;
            Envelope::parse(TYPE, &wire("", &bytes.into_writer()))?
                .message("example", &options, "dpl_one", "preview")
        };
        assert!(decode(&payload).is_ok());
        payload["runContext"] = json!({"specVersion":10});
        assert!(decode(&payload).is_err());
        payload["runContext"] = json!({"specVersion":9});
        payload["invoke"] = true.into();
        assert!(decode(&payload).is_err());
    }
}

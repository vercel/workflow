//! SDK timer envelopes on Graphile. Only the event log can authorize
//! completing a wait. A queue message can only request another delivery.
use std::{
    env,
    time::{Duration, SystemTime, UNIX_EPOCH},
};

use anyhow::Result;
use base64::{Engine, engine::general_purpose::STANDARD};
use postgres::Transaction;
use serde_json::{Value, json};
use workflow_sdk_world::timers::Timer;

pub(super) struct Continuation {
    pub id: String,
    attempt: u32,
    intermediate: Option<(u64, u64)>,
}

impl Continuation {
    pub fn parse(value: &Value) -> Option<Self> {
        let id = value["correlationId"].as_str()?;
        // Rate and lock backstops use the same envelope but require other
        // World operations. Leave them for a worker that supports them.
        id.strip_prefix("wait_")?.parse::<ulid::Ulid>().ok()?;
        let attempt = match value.get("attempt") {
            Some(attempt) => u32::try_from(attempt.as_u64()?).ok()?,
            None => 0,
        };
        let intermediate = match (value.get("resumeAtMs"), value.get("hopAtMs")) {
            (None, None) => None,
            (Some(deadline), Some(hop)) => {
                let (due, at) = (deadline.as_u64()?, hop.as_u64()?);
                if at >= due || due > 8_640_000_000_000_000 {
                    return None;
                }
                Some((due, at))
            }
            _ => return None,
        };
        Some(Self {
            id: id.into(),
            attempt,
            intermediate,
        })
    }

    pub fn deadline(&self) -> Option<u64> {
        self.intermediate.map(|(due, _)| due)
    }
}

pub(super) struct Target<'a> {
    pub prefix: &'a str,
    pub topic: &'a str,
    pub run: &'a str,
    pub name: &'a str,
    pub version: u32,
}

impl Target<'_> {
    pub fn schedule(
        &self,
        tx: &mut Transaction<'_>,
        id: &str,
        due: u64,
        incoming: Option<&Continuation>,
    ) -> Result<()> {
        let previous = incoming.filter(|t| t.id == id);
        let after_hop = previous.and_then(|t| t.intermediate.map(|(_, at)| at));
        let max_seconds = env::var("WORKFLOW_WAIT_CONTINUATION_MAX_DELAY_SECONDS")
            .ok()
            .and_then(|v| v.trim().parse().ok())
            .filter(|v| *v > 0)
            .unwrap_or(82_800);
        let hop = Timer {
            id: id.into(),
            due,
            now: SystemTime::now()
                .duration_since(UNIX_EPOCH)?
                .as_millis()
                .try_into()?,
            max_seconds,
            after_hop,
            attempt: previous.map_or(0, |t| t.attempt),
            rearm: previous.is_some() && after_hop.is_none(),
            near_due: false,
            may_hold_coalesced: false,
            rate_window_ms: 0,
        }
        .plan()
        .map_err(anyhow::Error::msg)?;
        let mut continuation = json!({"correlationId":id,"attempt":hop.attempt});
        if hop.intermediate {
            continuation["resumeAtMs"] = due.into();
            continuation["hopAtMs"] = hop.hop_at_ms.into();
        }
        let body =
            json!({"runId":self.run,"runSpecVersion":self.version,"waitContinuation":continuation});
        let payload = json!({
            "id":self.name,"prefix":self.topic,"attempt":1,
            "messageId":format!("msg_{}",ulid::Ulid::new()),
            "idempotencyKey":hop.idempotency_key,
            "data":STANDARD.encode(serde_json::to_vec(&body)?),
        });
        // Graphile accepts absolute instants. Preserve millisecond deadlines
        // rather than rounding each hop to a relative number of seconds.
        let at = UNIX_EPOCH + Duration::from_millis(hop.hop_at_ms);
        super::add_job(tx, self.prefix, &payload, &hop.idempotency_key, Some(at))
    }
}

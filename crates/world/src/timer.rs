//! Serial SDK sleeps use the same continuation in a JSON or CBOR queue.
use anyhow::Result;
use serde_json::{Value, json};
use workflow_sdk_core::spec9::dispatch::timers::{Hop, Timer};

pub struct Continuation {
    pub id: String,
    pub attempt: u32,
    intermediate: Option<(u64, u64)>,
}

fn millis(value: &Value) -> Option<u64> {
    // cbor-x encodes JS timestamps as doubles. JSON queues use integers.
    let n = value.as_f64()?;
    (n.fract() == 0.0 && (0.0..=8_640_000_000_000_000.0).contains(&n)).then_some(n as u64)
}

impl Continuation {
    pub fn parse(value: &Value) -> Option<Self> {
        let id = value["correlationId"].as_str()?;
        // Rate and lock backstops need separate World operations.
        id.strip_prefix("wait_")?.parse::<ulid::Ulid>().ok()?;
        let attempt = match value.get("attempt") {
            Some(attempt) => u32::try_from(attempt.as_u64()?).ok()?,
            None => 0,
        };
        let intermediate = match (value.get("resumeAtMs"), value.get("hopAtMs")) {
            (None, None) => None,
            (Some(deadline), Some(hop)) => {
                let (due, at) = (millis(deadline)?, millis(hop)?);
                if at >= due {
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

    /// An early final delivery needs a new key; an intermediate delivery
    /// must advance the deadline grid even when the local clock is behind.
    pub fn next(
        incoming: Option<&Self>,
        id: &str,
        due: u64,
        now: u64,
        may_hold_coalesced: bool,
        max_delay: u32,
    ) -> Result<(Hop, Value)> {
        let previous = incoming.filter(|t| t.id == id);
        let after_hop = previous.and_then(|t| t.intermediate.map(|(_, at)| at));
        let max_seconds = std::env::var("WORKFLOW_WAIT_CONTINUATION_MAX_DELAY_SECONDS")
            .ok()
            .and_then(|v| v.trim().parse().ok())
            .filter(|v| *v > 0)
            .unwrap_or(82_800)
            .min(max_delay);
        let hop = Timer {
            id: id.into(),
            due,
            now,
            max_seconds,
            after_hop,
            attempt: previous.map_or(0, |t| t.attempt),
            rearm: previous.is_some() && after_hop.is_none(),
            near_due: false,
            may_hold_coalesced,
            rate_window_ms: 0,
        }
        .plan()
        .map_err(anyhow::Error::msg)?;
        let mut continuation = json!({"correlationId":id,"attempt":hop.attempt});
        if hop.intermediate {
            continuation["resumeAtMs"] = due.into();
            continuation["hopAtMs"] = hop.hop_at_ms.into();
        }
        Ok((hop, continuation))
    }
}

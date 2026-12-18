//! SDK timer envelopes on Graphile. Only the event log can authorize
//! completing a wait. A queue message can only request another delivery.
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use anyhow::Result;
use base64::{Engine, engine::general_purpose::STANDARD};
use postgres::Transaction;
use serde_json::json;
pub(super) use workflow_sdk_world::Continuation;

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
        let now = SystemTime::now()
            .duration_since(UNIX_EPOCH)?
            .as_millis()
            .try_into()?;
        let (hop, continuation) = Continuation::next(incoming, id, due, now, false, u32::MAX)?;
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

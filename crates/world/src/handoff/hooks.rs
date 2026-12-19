//! One-shot registrations must be visible before sibling bodies run.
//! A resume can then occupy a physical slot just before a step result.
use anyhow::{Context, Result, ensure};
use workflow_sdk_core::spec9::{Event, Kind};
use workflow_sdk_payload::{Payload, storage::SdkCodec};

use super::{Change, Fence, World, Write, Writer, waits::Group};
use crate::Document;

pub(super) struct Hook {
    pub id: String,
    pub token: String,
    pub created: bool,
}

impl Group {
    pub fn register(
        &self,
        writer: &mut Writer<'_, impl World>,
        mut events: Option<&mut Vec<Event<Payload>>>,
    ) -> Result<()> {
        for hook in self.hooks.iter().filter(|h| !h.created) {
            let at = writer.append(
                Change::Register {
                    id: &hook.id,
                    token: &hook.token,
                },
                None,
            )?;
            if let Some(events) = &mut events {
                events.push(writer.event(
                    &hook.id,
                    at,
                    Kind::HookCreated {
                        token: hook.token.clone(),
                        is_webhook: false,
                        token_retention_until: None,
                    },
                ));
            }
        }
        Ok(())
    }
}

/// A bounded gap in front of a leased, in-band step outcome. Only
/// authenticated receipts for distinct, still-open siblings can fill it.
pub struct Receipts<'a> {
    codec: &'a SdkCodec,
    hooks: &'a mut Vec<Hook>,
    pub(super) events: Vec<Event<Payload>>,
}

impl<'a> Receipts<'a> {
    pub(super) fn new(codec: &'a SdkCodec, hooks: &'a mut Vec<Hook>) -> Self {
        Self {
            codec,
            hooks,
            events: vec![],
        }
    }

    pub fn capacity(&self) -> u64 {
        self.hooks.len() as u64
    }

    /// Supply every record between the prior cursor and our result.
    pub fn push(&mut self, fence: &Fence, doc: Document) -> Result<()> {
        self.accept(
            fence,
            doc.project(self.codec, &fence.name, &fence.deployment)?,
        )
    }

    fn accept(&mut self, fence: &Fence, event: Event<Payload>) -> Result<()> {
        let slot = fence.cursor.seq + self.events.len() as u64 + 1;
        ensure!(
            event.run_id == fence.run
                && event.event_id == format!("evnt_{slot:026}")
                && (9..=fence.version).contains(&event.spec_version)
                && event.consumed_through.is_none(),
            "unexpected SDK receipt position"
        );
        let Kind::HookReceived { token, .. } = &event.kind else {
            anyhow::bail!("unexpected event before step outcome");
        };
        let index = self
            .hooks
            .iter()
            .position(|h| {
                event.correlation_id.as_ref() == Some(&h.id)
                    && token.as_ref().is_none_or(|t| t == &h.token)
            })
            .context("unexpected or duplicate hook receipt")?;
        self.hooks.remove(index);
        self.events.push(event);
        Ok(())
    }

    /// A remote event write has already committed. Verify its materialized
    /// identity and logical result against a fresh authenticated read. Do
    /// not repeat the POST, advance the in-band fence twice or take later
    /// events from this snapshot into the current activation.
    pub fn verify_result(
        &self,
        fence: &Fence,
        write: &Write<'_>,
        at: u64,
        doc: Document,
    ) -> Result<()> {
        let slot = write.next.seq + self.events.len() as u64;
        let event = doc.project(self.codec, &fence.name, &fence.deployment)?;
        ensure!(
            event.run_id == fence.run
                && event.event_id == format!("evnt_{slot:026}")
                && event.created_at == at
                && event.correlation_id.as_deref() == write.correlation()
                && event.consumed_through.is_none()
                && event.spec_version == write.version,
            "displaced outcome identity mismatch"
        );
        let frame = write.frame.as_deref().context("missing step outcome")?;
        let matches = match (write.change, event.kind) {
            (Change::Finish { name, .. }, Kind::StepCompleted { step_name, result }) => {
                step_name.as_deref() == Some(name) && result == self.codec.decode(frame, false)?
            }
            (
                Change::Reject { name, attempt, .. },
                Kind::StepFailed {
                    step_name,
                    attempt: n,
                    error,
                },
            ) => {
                step_name.as_deref() == Some(name)
                    && n == attempt
                    && error == self.codec.decode_failure(frame)?
            }
            (
                Change::Retry {
                    name,
                    attempt,
                    retry_after,
                    ..
                },
                Kind::StepRetrying {
                    step_name,
                    attempt: n,
                    retry_after: due,
                },
            ) => {
                step_name.as_deref() == Some(name) && n == Some(attempt) && due == Some(retry_after)
            }
            _ => false,
        };
        ensure!(matches, "displaced outcome payload mismatch");
        Ok(())
    }
}

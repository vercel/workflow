//! Positional CBOR for the frequent writer operations. Only the bridge
//! knows this layout; both encodings drive the same fenced writer.
use super::{decode, encode};
use anyhow::{Result, ensure};
use workflow_sdk_core::spec9::writer::{Input, Intent, Key, Writer, speculative};

#[derive(serde::Deserialize)]
struct EventKey(String, Option<String>);

impl From<EventKey> for Key {
    fn from(EventKey(event_type, correlation_id): EventKey) -> Self {
        Self {
            event_type,
            correlation_id,
        }
    }
}

#[derive(serde::Deserialize)]
struct Stamp(u64, Option<u64>);

impl From<Stamp> for speculative::Stamp {
    fn from(Stamp(occurred_at, consumed_through): Stamp) -> Self {
        Self {
            occurred_at,
            consumed_through,
        }
    }
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
enum Command {
    Queue(EventKey, Option<u64>, Option<u64>, bool, bool),
    QueueAhead(Vec<(EventKey, u64, Stamp)>, Option<u64>, Option<u64>),
    Begin(u64, bool),
    Accepted(u64, Option<u64>, Option<EventKey>, Option<u64>, bool),
    AheadAccepted(u64, Vec<Option<(EventKey, u64, Stamp)>>, Option<u64>, bool),
}

impl From<Command> for Input {
    fn from(command: Command) -> Input {
        match command {
            Command::Queue(key, event_count, consumed_through, required, ahead) => {
                Input::Queue(Intent {
                    key: key.into(),
                    event_count,
                    consumed_through,
                    required,
                    ahead,
                })
            }
            Command::QueueAhead(items, event_count, join) => Input::QueueAhead {
                items: items
                    .into_iter()
                    .map(|(key, payload_bytes, stamp)| speculative::Item {
                        key: key.into(),
                        payload_bytes,
                        stamp: stamp.into(),
                    })
                    .collect(),
                event_count,
                join,
            },
            Command::Begin(ticket, committed_start) => Input::Begin {
                ticket,
                committed_start,
            },
            Command::Accepted(ticket, slot, key, allocated, has_more) => Input::Accepted {
                ticket,
                slot,
                key: key.map(Into::into),
                allocated,
                has_more,
            },
            Command::AheadAccepted(ticket, results, allocated, has_more) => Input::AheadAccepted {
                ticket,
                results: results
                    .into_iter()
                    .map(|item| {
                        item.map(|(key, slot, stamp)| speculative::Receipt {
                            key: key.into(),
                            slot,
                            stamp: stamp.into(),
                        })
                    })
                    .collect(),
                allocated,
                has_more,
            },
        }
    }
}

pub(super) fn exchange(writer: &mut Writer, data: &[u8]) -> Result<Vec<u8>> {
    let (version, command): (u8, Command) = decode(data)?;
    ensure!(version == 1, "invalid compact writer version");
    let view = writer.advance(command.into())?;
    let mut frame = Vec::with_capacity(64);
    frame.push(b'T');
    encode(
        &mut frame,
        &(
            view.action,
            view.expected,
            view.highest,
            view.predicted,
            view.awaited,
            view.collect,
        ),
    )?;
    Ok(frame)
}

//! Bulk data operations travel outside the control messages. Return a single
//! owned byte buffer through the same ABI on native and WASM.
use anyhow::{Context, Result, bail, ensure};
use workflow_sdk_core::{Call, Effect, Input, Job, Turn};
use workflow_sdk_payload::{Format, Payload, Shape, arena::Arena, cbor};

use super::{Engine, Frames};

pub fn exchange(engine: &mut Engine, message: &[u8]) -> Result<Vec<u8>> {
    let (&op, bytes) = message.split_first().context("missing payload operation")?;
    let mut out = vec![b'V'];
    match op {
        // Stateless: the delivery can use its existing queue-planner lease.
        // Return U only when the SDK needs to handle this representation.
        #[cfg(feature = "simulator")]
        b'E' => {
            let (version, invocation, value): (u8, bool, Payload) = match super::decode(bytes) {
                Ok(message) => message,
                Err(_) => return Ok(vec![b'U']),
            };
            ensure!(version == 1, "unsupported live codec version");
            let frame = if invocation {
                workflow_sdk_payload::devalue::encode_invocation(&value)
            } else {
                workflow_sdk_payload::devalue::encode_live(&value)
            };
            let Ok(frame) = frame else {
                return Ok(vec![b'U']);
            };
            out.extend(frame);
        }
        #[cfg(feature = "simulator")]
        b'H' => {
            let [1, kind @ 0..=1, frame @ ..] = bytes else {
                bail!("invalid live hydration header")
            };
            let invocation = *kind == 1;
            let Ok(value) = workflow_sdk_payload::devalue::decode_live(frame, invocation) else {
                return Ok(vec![b'U']);
            };
            super::encode(&mut out, &(1u8, invocation, value.node()?))?;
        }
        b'C' | b'L' | b'c' | b'l' => {
            let value: Payload = if op.is_ascii_lowercase() {
                super::decode(bytes)?
            } else {
                serde_json::from_slice(bytes)?
            };
            let format = if op.eq_ignore_ascii_case(&b'C') {
                Format::Cbor
            } else {
                Format::Devl
            };
            out.extend(format.encode(&value, Shape::Value)?);
        }
        b'd' if bytes.starts_with(b"cbor") => cbor::decode_into(bytes, &mut out)?,
        b'D' | b'd' => {
            let format = if bytes.starts_with(b"cbor") {
                Format::Cbor
            } else {
                Format::Devl
            };
            let value = format.decode(bytes, Shape::Value)?;
            if op == b'd' {
                super::encode(&mut out, &value)?;
            } else {
                serde_json::to_writer(&mut out, &value)?;
            }
        }
        b'B' => out.extend(cbor::encode_bytes(bytes, Shape::Value)?),
        b'Y' => out.extend_from_slice(cbor::decode_bytes(bytes, Shape::Value)?),
        b'+' | b'?' | b'-' => {
            let Frames {
                run,
                arena,
                committed,
            } = engine.frames()?;
            match op {
                b'+' => {
                    ensure!(!*committed, "release the previous commit first");
                    out.extend(arena.insert(bytes)?.to_be_bytes());
                }
                b'?' => out.extend_from_slice(arena.get(u32::from_be_bytes(bytes.try_into()?))?),
                _ => {
                    ensure!(bytes.is_empty() && *committed, "no commit to release");
                    arena.retain(run.retained_inputs());
                    *committed = false;
                }
            }
        }
        _ => bail!("unknown payload operation"),
    }
    Ok(out)
}

// Validate every external ID before mutating the engine, including history
// which replay may consume without sending a resolution back to the guest.
pub fn validate(arena: &Arena, input: &Input<u32>) -> Result<()> {
    let check = |id: &u32| arena.get(*id).map(|_| ());
    let jobs = |turn: &Turn<u32>| -> Result<()> {
        for job in &turn.jobs {
            match job {
                Job::Step { value, .. }
                | Job::Hook { value, .. }
                | Job::AttemptSucceeded { value, .. } => check(value)?,
                Job::Timer { .. }
                | Job::Attributes { .. }
                | Job::AttemptFailed { .. }
                | Job::RetryDue { .. }
                | Job::Cancel {} => {}
            }
        }
        Ok(())
    };
    match input {
        Input::Deliver { history, turn } | Input::Resume { history, turn, .. } => {
            for record in history {
                jobs(&record.turn)?;
                if let Some(id) = &record.result {
                    check(id)?;
                }
                for effect in &record.effects {
                    match effect {
                        Effect::Step { input, .. } => check(input)?,
                        Effect::SetAttributes { changes, .. } => check(changes)?,
                        Effect::Attempt { step, .. } => check(&step.input)?,
                        Effect::Arm { .. }
                        | Effect::Listen { .. }
                        | Effect::RetryAt { .. }
                        | Effect::Resource { .. } => {}
                    }
                }
            }
            jobs(turn)?;
        }
        Input::Reply(reply) => {
            if let Some(id) = &reply.result {
                check(id)?;
            }
            for call in &reply.calls {
                match call {
                    Call::Step { input, .. } => check(input)?,
                    Call::SetAttributes { changes, .. } => check(changes)?,
                    Call::RetryingStep(step) => check(&step.input)?,
                    Call::Hook { .. } | Call::Sleep { .. } | Call::Resource(_) => {}
                }
            }
        }
    }
    Ok(())
}

//! Shared synchronous driver for native bindings and Wasm side modules.
//! The host sends a single delivery; the guest owns one scheduler drain per
//! activation. No intermediate control frames cross the callback boundary.
use anyhow::{Result, bail, ensure};
use workflow_sdk_core::{Action, Activation, Engine as Decisions, Input, Record, Reply};
use workflow_sdk_payload::Payload;

use crate::{Engine, input, output};

#[cfg(any(target_arch = "wasm32", feature = "ffi"))]
pub(crate) mod handles;
#[cfg(any(target_arch = "wasm32", feature = "ffi"))]
pub(crate) mod words;

pub(crate) fn deliver(
    session: &mut Engine,
    bytes: &[u8],
    activate: impl FnMut(u32, &Activation<Payload>) -> Result<Option<Reply<Payload>>>,
) -> Result<Option<Vec<u8>>> {
    let message = input(bytes, false)?;
    if matches!(session, Engine::New) {
        *session = Engine::Values(Default::default());
    }
    let Engine::Values(engine) = session else {
        bail!("cannot mix payload modes")
    };
    run(engine, message, activate)
}

pub(crate) fn run<P: Clone + Eq + serde::Serialize>(
    engine: &mut Decisions<P>,
    message: Input<P>,
    activate: impl FnMut(u32, &Activation<P>) -> Result<Option<Reply<P>>>,
) -> Result<Option<Vec<u8>>> {
    replay(engine, message, activate)?
        .map(|record| output(Action::Commit(record), false))
        .transpose()
}

/// Native Worlds can hand the record straight to storage instead of encoding
/// a commit for the host to send back to the same Rust library.
pub(crate) fn replay<P: Clone + Eq>(
    engine: &mut Decisions<P>,
    mut message: Input<P>,
    mut activate: impl FnMut(u32, &Activation<P>) -> Result<Option<Reply<P>>>,
) -> Result<Option<Record<P>>> {
    ensure!(
        matches!(message, Input::Deliver { .. } | Input::Resume { .. }),
        "expected delivery"
    );
    loop {
        match engine.advance(message)? {
            Action::Commit(record) => return Ok(Some(record)),
            Action::Activate { first_id, turn } => {
                ensure!(
                    turn.now_ms <= 9_007_199_254_740_991,
                    "clock outside exact number range"
                );
                let Some(reply) = activate(first_id, &turn)? else {
                    return Ok(None);
                };
                message = Input::Reply(reply);
            }
        }
    }
}

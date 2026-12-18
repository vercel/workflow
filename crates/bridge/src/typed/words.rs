//! Typed controls for the signed-word workload. Only the outer delivery
//! and commit use CBOR. The guest owns its scheduler and fills one reply
//! synchronously per activation; the engine owns all replay decisions.
use std::{slice, str};
use workflow_sdk_core::{Call, Reply, RetryingStep};
#[cfg(target_arch = "wasm32")]
use {
    crate::{Engine, dylink::transfer, input},
    anyhow::{Result, bail},
    std::{ffi::c_void, ptr},
};

#[repr(C)]
pub(crate) struct Resolution {
    pub id: u32,
    pub value: i32,
    pub present: u32,
}

#[cfg(target_arch = "wasm32")]
type Activate =
    unsafe extern "C" fn(*mut c_void, u32, f64, *const Resolution, usize, *mut Reply) -> i32;
#[cfg(target_arch = "wasm32")]
pub(crate) type Drive = unsafe extern "C" fn(
    *mut Engine,
    *const u8,
    usize,
    *mut usize,
    *mut c_void,
    Activate,
) -> *mut u8;
#[cfg(target_arch = "wasm32")]
pub(crate) type Emit =
    unsafe extern "C" fn(*mut Reply, u32, *const u8, usize, i32, u32, f64) -> i32;

// The sink is valid only for the current activate callback. Text is borrowed
// only for this emit call, never through an engine transition.
#[cfg_attr(not(target_arch = "wasm32"), unsafe(export_name = "workflow_emit"))]
pub(crate) unsafe extern "C" fn emit(
    sink: *mut Reply,
    kind: u32,
    text: *const u8,
    len: usize,
    value: i32,
    retries: u32,
    delay: f64,
) -> i32 {
    let reply = unsafe { &mut *sink };
    if reply.result.is_some()
        || !delay.is_finite()
        || delay.fract() != 0.0
        || !(0.0..=9_007_199_254_740_991.0).contains(&delay)
    {
        return -1;
    }
    let text = if len == 0 {
        &[][..]
    } else {
        unsafe { slice::from_raw_parts(text, len) }
    };
    let Ok(name) = str::from_utf8(text) else {
        return -1;
    };
    let delay_ms = delay as u64;
    match kind {
        0 => reply.result = Some(value),
        1 => reply.calls.push(Call::Step {
            name: name.into(),
            input: value,
        }),
        2 => reply.calls.push(Call::Sleep { delay_ms }),
        3 => reply.calls.push(Call::Hook { token: name.into() }),
        4 => reply.calls.push(Call::RetryingStep(RetryingStep {
            name: name.into(),
            input: value,
            max_retries: retries,
            delay_ms,
        })),
        _ => return -1,
    }
    0
}

#[cfg(target_arch = "wasm32")]
pub(crate) unsafe extern "C" fn drive(
    session: *mut Engine,
    data: *const u8,
    len: usize,
    out_len: *mut usize,
    user: *mut c_void,
    activate: Activate,
) -> *mut u8 {
    // Finish reading the input before making *any* call into the guest.
    let message = input(unsafe { slice::from_raw_parts(data, len) }, false);
    let result = message.and_then(|message| {
        let session = unsafe { &mut *session };
        if matches!(session, Engine::New) {
            *session = Engine::Words(Default::default());
        }
        let Engine::Words(engine) = session else {
            bail!("cannot mix payload modes")
        };
        let mut jobs = Vec::new();
        super::run(engine, message, |first_id, turn| {
            jobs.clear();
            jobs.extend(turn.jobs.iter().map(|job| Resolution {
                id: job.id,
                value: job.value.unwrap_or_default(),
                present: u32::from(job.value.is_some()),
            }));
            let mut reply = Reply::default();
            let status = unsafe {
                activate(
                    user,
                    first_id,
                    turn.now_ms as f64,
                    jobs.as_ptr(),
                    jobs.len(),
                    &mut reply,
                )
            };
            Ok((status == 0).then_some(reply))
        })
    });
    unsafe { finish(result, out_len) }
}

#[cfg(target_arch = "wasm32")]
pub(super) unsafe fn finish(result: Result<Option<Vec<u8>>>, out_len: *mut usize) -> *mut u8 {
    let bytes = match result {
        Ok(Some(bytes)) => bytes,
        Ok(None) => return ptr::null_mut(), // guest exception is pending
        Err(err) => format!("E{err:#}").into_bytes(),
    };
    unsafe { transfer(bytes, out_len) }
}

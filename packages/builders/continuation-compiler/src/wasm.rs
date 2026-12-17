//! WebAssembly entry point, so builds can run the compiler without a Rust
//! toolchain. Built for `wasm32-wasip1` as a reactor; it imports only a few
//! WASI functions (random, clock, environment, `fd_write` for panic messages,
//! `proc_exit`), which the host can provide itself.
//!
//! The host writes a JSON request into memory from `continuation_alloc` and
//! calls `continuation_compile` with its address and length:
//!
//! ```json
//! { "source": "...", "filename": "workflows/a.ts", "workflow": "name",
//!   "stepIds": { "step": "step//./workflows/a//step" } }
//! ```
//!
//! The result is UTF-8 at `continuation_result_ptr()`, `continuation_result_len()`
//! bytes long: the compiled module when `continuation_compile` returns 0, or
//! the reason the workflow is not supported when it returns 1. A malformed
//! request traps.
use std::cell::RefCell;
use std::collections::BTreeMap;
use std::path::Path;

use crate::{Output, compile, compile_module_detailed};

thread_local! {
    static RESULT: RefCell<Vec<u8>> = const { RefCell::new(Vec::new()) };
}

#[unsafe(no_mangle)]
pub extern "C" fn continuation_alloc(len: usize) -> *mut u8 {
    let mut buffer = Vec::<u8>::with_capacity(len);
    let ptr = buffer.as_mut_ptr();
    std::mem::forget(buffer);
    ptr
}

/// # Safety
/// `ptr` and `len` must come from one `continuation_alloc` call.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn continuation_free(ptr: *mut u8, len: usize) {
    drop(unsafe { Vec::from_raw_parts(ptr, 0, len) });
}

/// # Safety
/// `ptr` and `len` must describe `len` initialized bytes from
/// `continuation_alloc`. They are freed.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn continuation_compile(ptr: *mut u8, len: usize) -> u32 {
    let request = unsafe { Vec::from_raw_parts(ptr, len, len) };
    let request: serde_json::Value =
        serde_json::from_slice(&request).expect("request is not JSON");
    let field = |name: &str| {
        request[name]
            .as_str()
            .unwrap_or_else(|| panic!("request.{name} is not a string"))
    };
    let step_ids: BTreeMap<String, String> =
        serde_json::from_value(request["stepIds"].clone()).expect("request.stepIds is not a string map");
    let (status, result) = match compile(
        field("source"),
        Path::new(field("filename")),
        field("workflow"),
        Output::Vercel(&step_ids),
    ) {
        Ok(code) => (0, code),
        Err(error) => (1, error.to_string()),
    };
    RESULT.with(|slot| *slot.borrow_mut() = result.into_bytes());
    status
}

/// # Safety
/// `ptr` and `len` must describe `len` initialized bytes from
/// `continuation_alloc`. They are freed.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn continuation_compile_module(ptr: *mut u8, len: usize) -> u32 {
    let request = unsafe { Vec::from_raw_parts(ptr, len, len) };
    let request: serde_json::Value =
        serde_json::from_slice(&request).expect("request is not JSON");
    let field = |name: &str| {
        request[name]
            .as_str()
            .unwrap_or_else(|| panic!("request.{name} is not a string"))
    };
    let step_ids: BTreeMap<String, String> =
        serde_json::from_value(request["stepIds"].clone())
            .expect("request.stepIds is not a string map");
    let (status, result) = match compile_module_detailed(
        field("source"),
        Path::new(field("filename")),
        &step_ids,
    ) {
        Ok(out) => (
            0,
            serde_json::json!({
                "code": out.code,
                "compiled": out.compiled,
                "skipped": out.skipped
                    .into_iter()
                    .map(|(name, reason)| serde_json::json!({ "name": name, "reason": reason }))
                    .collect::<Vec<_>>(),
            })
            .to_string(),
        ),
        Err(error) => (1, error.to_string()),
    };
    RESULT.with(|slot| *slot.borrow_mut() = result.into_bytes());
    status
}

#[unsafe(no_mangle)]
pub extern "C" fn continuation_result_ptr() -> *const u8 {
    RESULT.with(|slot| slot.borrow().as_ptr())
}

#[unsafe(no_mangle)]
pub extern "C" fn continuation_result_len() -> usize {
    RESULT.with(|slot| slot.borrow().len())
}

//! Experimental wasm32 shared-library ABI. The main module owns memory,
//! the stack and the heap. No VM type, guest runtime or host callback here.
use std::{
    alloc::{GlobalAlloc, Layout},
    mem::{ManuallyDrop, size_of},
    ptr, slice,
};
use workflow_sdk_payload::{Shape, cbor};

use super::{
    Engine, exchange,
    typed::{handles, words},
};

unsafe extern "C" {
    fn malloc(size: usize) -> *mut u8;
    fn realloc(ptr: *mut u8, size: usize) -> *mut u8;
    fn free(ptr: *mut u8);
}

struct SharedHeap;

// SAFETY: the provider is linked against a wasm32 C main module whose malloc
// guarantees at least 8-byte alignment. Never start a second memory.grow heap.
unsafe impl GlobalAlloc for SharedHeap {
    unsafe fn alloc(&self, layout: Layout) -> *mut u8 {
        if layout.align() > 8 {
            return ptr::null_mut();
        }
        unsafe { malloc(layout.size()) }
    }
    unsafe fn dealloc(&self, data: *mut u8, _: Layout) {
        unsafe { free(data) }
    }
    unsafe fn realloc(&self, data: *mut u8, _: Layout, new_size: usize) -> *mut u8 {
        unsafe { realloc(data, new_size) }
    }
}

#[global_allocator]
static ALLOCATOR: SharedHeap = SharedHeap;

/// Layout shared with crates/dylink/api.h. Function pointers are indices in
/// the common WebAssembly.Table. A table belongs to exactly one run's memory.
#[repr(C)]
struct Api {
    version: u32,
    size: usize,
    open: extern "C" fn() -> *mut Engine,
    advance: unsafe extern "C" fn(*mut Engine, *const u8, usize, *mut usize) -> *mut u8,
    close: unsafe extern "C" fn(*mut Engine),
    bytes_view: unsafe extern "C" fn(*const u8, usize, *mut usize) -> *const u8,
    drive_words: words::Drive,
    emit: words::Emit,
    drive_handles: handles::Drive,
    inspect: handles::Inspect,
    push: handles::Push,
    seal: handles::Seal,
    import: handles::Import,
}

extern "C" fn open() -> *mut Engine {
    Box::into_raw(Box::default())
}

// The caller exclusively owns the session and lends the input for this call.
// The nonempty output transfers to the caller, which must use the main heap's
// free/realloc. No borrowed reference into guest memory survives the call.
unsafe extern "C" fn advance(
    session: *mut Engine,
    input: *const u8,
    len: usize,
    output_len: *mut usize,
) -> *mut u8 {
    let result = unsafe { exchange(&mut *session, slice::from_raw_parts(input, len)) };
    unsafe { transfer(result, output_len) }
}

pub(crate) unsafe fn transfer(result: Vec<u8>, output_len: *mut usize) -> *mut u8 {
    debug_assert!(!result.is_empty());
    let mut result = ManuallyDrop::new(result);
    unsafe { output_len.write(result.len()) };
    result.as_mut_ptr()
}

unsafe extern "C" fn close(session: *mut Engine) {
    unsafe { drop(Box::from_raw(session)) };
}

// A borrow, not an allocation. The caller keeps the input alive and must
// not mutate it until this function returns.
unsafe extern "C" fn bytes_view(input: *const u8, len: usize, output_len: *mut usize) -> *const u8 {
    let frame = unsafe { slice::from_raw_parts(input, len) };
    match cbor::decode_bytes(frame, Shape::Value) {
        Ok(bytes) => {
            unsafe { output_len.write(bytes.len()) };
            bytes.as_ptr()
        }
        Err(_) => ptr::null(),
    }
}

static API: Api = Api {
    version: 1,
    size: size_of::<Api>(),
    open,
    advance,
    close,
    bytes_view,
    drive_words: words::drive,
    emit: words::emit,
    drive_handles: handles::drive,
    inspect: handles::inspect,
    push: handles::push,
    seal: handles::seal,
    import: handles::import,
};

#[unsafe(no_mangle)]
extern "C" fn workflow_api_v1() -> *const Api {
    &API
}

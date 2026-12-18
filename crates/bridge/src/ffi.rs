//! C ABI for the native Go benchmark. A session owns the output buffer, so
//! neither allocator ever has to release memory owned by the other runtime.
use super::typed::handles;
use super::{Engine, exchange};
use std::ffi::c_void;

#[derive(Default)]
pub struct Session {
    engine: Engine,
    output: Vec<u8>,
    pull: Option<Box<handles::pull::Pull>>,
}

#[repr(C)]
pub struct Frame {
    data: *const u8,
    len: usize,
}

impl Frame {
    pub(crate) fn borrowed(data: &[u8]) -> Self {
        Self {
            data: data.as_ptr(),
            len: data.len(),
        }
    }
    pub(crate) fn empty() -> Self {
        Self {
            data: std::ptr::null(),
            len: 0,
        }
    }
}

impl Session {
    fn response(&mut self, bytes: Vec<u8>) -> Frame {
        self.output = bytes;
        Frame::borrowed(&self.output)
    }
}

#[unsafe(no_mangle)]
pub extern "C" fn workflow_new() -> *mut Session {
    Box::into_raw(Box::default())
}

/// # Safety
/// `session` is a live, exclusively held handle from `workflow_new`. `data`
/// points to `len` readable bytes until return. The result is borrowed only
/// until the next call on this session, including `workflow_free`.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn workflow_advance(
    session: &mut Session,
    data: *const u8,
    len: usize,
) -> Frame {
    let input = unsafe { std::slice::from_raw_parts(data, len) };
    let bytes = exchange(&mut session.engine, input);
    session.response(bytes)
}

/// # Safety
/// As for workflow_advance. The synchronous callback may inspect and emit
/// via the supplied scope only during this call. Never re-enter the session.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn workflow_drive(
    session: &mut Session,
    data: *const u8,
    len: usize,
    user: *mut c_void,
    activate: handles::Activate,
) -> Frame {
    let result = unsafe {
        handles::deliver(
            &mut session.engine,
            std::slice::from_raw_parts(data, len),
            user,
            activate,
        )
    };
    let bytes = match result {
        Ok(Some(bytes)) => bytes,
        Ok(None) => b"Eguest callback failed".to_vec(),
        Err(e) => format!("E{e:#}").into_bytes(),
    };
    session.response(bytes)
}

/// # Safety
/// Pass a live exclusive session and writable batch. Non-null data begins a
/// delivery. Null resumes with the previous batch's reply. All pointers in
/// the returned batch expire before the next call on this session.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn workflow_pull(
    session: &mut Session,
    data: *const u8,
    len: usize,
    opaque: bool,
    batch: &mut handles::pull::Batch,
) -> Frame {
    let bytes = if data.is_null() {
        None
    } else {
        Some(unsafe { std::slice::from_raw_parts(data, len) })
    };
    let pull = session.pull.get_or_insert_with(Box::default);
    match pull.advance(&mut session.engine, bytes, opaque, batch) {
        Ok(None) => Frame::empty(),
        Ok(Some(result)) => session.response(result),
        Err(err) => session.response(format!("E{err:#}").into_bytes()),
    }
}

/// # Safety
/// Pass the handle returned by `workflow_new` exactly once, with no live borrows.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn workflow_free(session: *mut Session) {
    drop(unsafe { Box::from_raw(session) });
}

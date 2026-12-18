//! A Local World outlives individual guest sessions. Calls on a handle are
//! serialized, and the database is never locked while the guest executes.
use std::sync::Mutex;
#[cfg(any(feature = "python", feature = "ffi"))]
use workflow_sdk_world_local::{Fence, Payload, Retained};
use workflow_sdk_world_local::{LocalWorld, Request};

struct Handle(Mutex<Option<LocalWorld>>);

impl Handle {
    fn open(dir: &str) -> Result<Self, String> {
        let world = LocalWorld::open(dir).map_err(|e| format!("{e:#}"))?;
        Ok(Self(Mutex::new(Some(world))))
    }

    fn access<T>(
        &self,
        op: impl FnOnce(&mut LocalWorld) -> anyhow::Result<T>,
    ) -> anyhow::Result<T> {
        let mut guard = self
            .0
            .lock()
            .map_err(|_| anyhow::anyhow!("local world unavailable"))?;
        op(guard
            .as_mut()
            .ok_or_else(|| anyhow::anyhow!("local world closed"))?)
    }

    fn request(&self, bytes: &[u8]) -> Result<Vec<u8>, String> {
        let binary = bytes.strip_prefix(b"W\x01");
        let request: Request = match binary {
            Some(data) => super::decode(data).map_err(|e| e.to_string())?,
            None => serde_json::from_slice(bytes).map_err(|e| e.to_string())?,
        };
        let response = self
            .access(|world| request.execute(world))
            .map_err(|e| format!("{e:#}"))?;
        if binary.is_some() {
            let mut bytes = Vec::new();
            super::encode(&mut bytes, &response).map_err(|e| e.to_string())?;
            Ok(bytes)
        } else {
            serde_json::to_vec(&response).map_err(|e| e.to_string())
        }
    }

    #[cfg(any(feature = "python", feature = "ffi"))]
    fn prepare(&self, request: &[u8]) -> anyhow::Result<workflow_sdk_world_local::Prepared> {
        let delivery = crate::decode(request)?;
        self.access(|world| world.prepare(delivery))
    }

    #[cfg(any(feature = "python", feature = "ffi"))]
    fn resume(
        &self,
        state: Retained,
        request: &[u8],
    ) -> anyhow::Result<(workflow_sdk_core::Input<Payload>, Fence)> {
        let delivery = crate::decode(request)?;
        self.access(|world| state.prepare(world, delivery))
    }

    #[cfg(any(feature = "python", feature = "ffi"))]
    fn commit(
        &self,
        fence: Fence,
        record: workflow_sdk_core::Record<Payload>,
    ) -> anyhow::Result<(Vec<u8>, Option<Retained>)> {
        let (outcome, next) = self.access(|world| fence.commit_retained(world, record))?;
        let mut bytes = vec![b'H'];
        crate::encode(&mut bytes, &outcome)?;
        Ok((bytes, next))
    }

    #[cfg(any(feature = "python", feature = "ffi"))]
    fn close(&self) {
        self.0.lock().unwrap_or_else(|e| e.into_inner()).take();
    }
}

#[cfg(feature = "node")]
pub mod node {
    use super::Handle;
    use napi::{
        Env, Task,
        bindgen_prelude::{AsyncTask, Buffer, Uint8ArraySlice},
    };
    use napi_derive::napi;
    use std::sync::Arc;

    // Opening a database, waiting on BEGIN IMMEDIATE and reading a long log
    // can all block. Run the complete operation on a libuv worker.
    pub struct Open(String);

    impl Task for Open {
        type Output = LocalWorld;
        type JsValue = LocalWorld;

        fn compute(&mut self) -> napi::Result<LocalWorld> {
            let handle = Handle::open(&self.0).map_err(napi::Error::from_reason)?;
            Ok(LocalWorld(Some(Arc::new(handle))))
        }

        fn resolve(&mut self, _: Env, world: LocalWorld) -> napi::Result<LocalWorld> {
            Ok(world)
        }
    }

    pub struct Request {
        world: Arc<Handle>,
        input: Vec<u8>,
    }

    impl Task for Request {
        type Output = Vec<u8>;
        type JsValue = Buffer;

        fn compute(&mut self) -> napi::Result<Vec<u8>> {
            self.world
                .request(&self.input)
                .map_err(napi::Error::from_reason)
        }

        fn resolve(&mut self, _: Env, output: Vec<u8>) -> napi::Result<Buffer> {
            Ok(output.into())
        }
    }

    #[napi]
    pub fn open_local_world(dir: String) -> AsyncTask<Open> {
        AsyncTask::new(Open(dir))
    }

    #[napi]
    pub struct LocalWorld(Option<Arc<Handle>>);

    #[napi]
    impl LocalWorld {
        #[napi]
        pub fn request(&self, bytes: Uint8ArraySlice<'_>) -> napi::Result<AsyncTask<Request>> {
            let world = self
                .0
                .clone()
                .ok_or_else(|| napi::Error::from_reason("local world closed"))?;
            Ok(AsyncTask::new(Request {
                world,
                input: bytes.to_vec(),
            }))
        }

        #[napi]
        pub fn close(&mut self) {
            // In-flight tasks hold a reference until they finish.
            self.0.take();
        }
    }
}

#[cfg(feature = "python")]
pub(crate) mod python {
    use super::{Handle, Payload, Retained};
    use crate::python::callbacks::{activate, guest_error, project};
    use pyo3::{exceptions::PyRuntimeError, prelude::*, types::PyBytes};
    use std::sync::Arc;
    use workflow_sdk_core::Engine;

    #[pyclass]
    pub struct LocalWorld(Arc<Handle>);

    #[pymethods]
    impl LocalWorld {
        #[new]
        fn new(py: Python<'_>, dir: String) -> PyResult<Self> {
            py.detach(|| Handle::open(&dir))
                .map(Arc::new)
                .map(Self)
                .map_err(PyRuntimeError::new_err)
        }

        fn request<'py>(&self, py: Python<'py>, bytes: &[u8]) -> PyResult<Bound<'py, PyBytes>> {
            // Do not hold the GIL while SQLite waits for a writer.
            let out = py
                .detach(|| self.0.request(bytes))
                .map_err(PyRuntimeError::new_err)?;
            Ok(PyBytes::new(py, &out))
        }

        fn session(&self, opaque: bool) -> LocalSession {
            LocalSession {
                handle: self.0.clone(),
                opaque,
                state: Some((Engine::default(), None)),
            }
        }

        fn deliver<'py>(
            &self,
            py: Python<'py>,
            request: &[u8],
            initialize: &Bound<'py, PyAny>,
            callback: &Bound<'py, PyAny>,
            opaque: bool,
        ) -> PyResult<Bound<'py, PyBytes>> {
            self.session(opaque)
                .deliver(py, request, initialize, callback)
        }

        fn close(&self, py: Python<'_>) {
            py.detach(|| self.0.close());
        }
    }

    #[pyclass]
    struct LocalSession {
        handle: Arc<Handle>,
        opaque: bool,
        state: Option<(Engine<Payload>, Option<Retained>)>,
    }

    #[pymethods]
    impl LocalSession {
        fn deliver<'py>(
            &mut self,
            py: Python<'py>,
            request: &[u8],
            initialize: &Bound<'py, PyAny>,
            callback: &Bound<'py, PyAny>,
        ) -> PyResult<Bound<'py, PyBytes>> {
            // Taking the pair makes every error fatal for this guest, including
            // a Python exception after some futures have already resumed.
            let (mut engine, state) = self
                .state
                .take()
                .ok_or_else(|| PyRuntimeError::new_err("local session closed"))?;
            let handle = &self.handle;
            let (message, fence) = match state {
                None => {
                    let prepared = py.detach(|| handle.prepare(request)).map_err(guest_error)?;
                    let argument = project(py, prepared.argument.node().map_err(guest_error)?)?;
                    initialize.call1((argument,))?;
                    (prepared.message, prepared.fence)
                }
                Some(state) => py
                    .detach(|| handle.resume(state, request))
                    .map_err(guest_error)?,
            };
            let record = crate::typed::replay(&mut engine, message, |first, turn| {
                Ok(Some(activate(py, callback, self.opaque, first, turn)?))
            })
            .map_err(guest_error)?
            .ok_or_else(|| PyRuntimeError::new_err("missing commit"))?;
            let (frame, next) = py
                .detach(|| handle.commit(fence, record))
                .map_err(guest_error)?;
            self.state = next.map(|state| (engine, Some(state)));
            Ok(PyBytes::new(py, &frame[1..]))
        }
    }
}

#[cfg(feature = "ffi")]
mod ffi {
    use super::{Fence, Handle, Payload, Retained};
    use crate::{
        Engine,
        ffi::Frame,
        typed::handles::pull::{Batch, Pull},
    };
    use std::sync::Arc;
    use workflow_sdk_core::Input;

    #[derive(Default)]
    pub struct World {
        handle: Option<Arc<Handle>>,
        output: Vec<u8>,
    }

    #[repr(C)]
    pub struct Response {
        data: *const u8,
        len: usize,
        failed: bool,
    }

    impl World {
        fn respond(&mut self, result: Result<Vec<u8>, String>) -> Response {
            let failed = result.is_err();
            self.output = result.unwrap_or_else(String::into_bytes);
            Response {
                data: self.output.as_ptr(),
                len: self.output.len(),
                failed,
            }
        }
    }

    #[unsafe(no_mangle)]
    pub extern "C" fn workflow_local_new() -> *mut World {
        Box::into_raw(Box::default())
    }

    /// # Safety
    /// Pass a live, exclusive world handle and a valid UTF-8 path buffer for the
    /// duration of this call. The response is borrowed until the next call.
    #[unsafe(no_mangle)]
    pub unsafe extern "C" fn workflow_local_open(
        world: &mut World,
        path: *const u8,
        len: usize,
    ) -> Response {
        let path = unsafe { std::slice::from_raw_parts(path, len) };
        let result = std::str::from_utf8(path)
            .map_err(|e| e.to_string())
            .and_then(Handle::open)
            .map(|handle| {
                world.handle = Some(Arc::new(handle));
                Vec::new()
            });
        world.respond(result)
    }

    /// # Safety
    /// `world` is a live, exclusive handle. `data` points to `len` readable
    /// bytes until return. Copy the response before reusing or freeing `world`.
    #[unsafe(no_mangle)]
    pub unsafe extern "C" fn workflow_local_request(
        world: &mut World,
        data: *const u8,
        len: usize,
    ) -> Response {
        let data = unsafe { std::slice::from_raw_parts(data, len) };
        let result = world
            .handle
            .as_ref()
            .ok_or_else(|| "local world not open".to_string())
            .and_then(|handle| handle.request(data));
        world.respond(result)
    }

    /// One engine per session and fence per turn. No SQLite guard, transaction,
    /// guest pointer or World output buffer is borrowed between pulls.
    pub struct Delivery {
        handle: Arc<Handle>,
        message: Option<Input<Payload>>,
        fence: Option<Fence>,
        retained: Option<Retained>,
        engine: Engine,
        pull: Pull,
        opaque: bool,
        output: Vec<u8>,
    }

    impl Delivery {
        fn advance(&mut self, batch: &mut Batch) -> anyhow::Result<Option<Vec<u8>>> {
            anyhow::ensure!(self.fence.is_some(), "delivery already finished");
            let record = self.pull.advance_record(
                &mut self.engine,
                self.message.take(),
                self.opaque,
                batch,
            )?;
            match record {
                None => Ok(None),
                Some(record) => {
                    let (frame, next) = self.handle.commit(self.fence.take().unwrap(), record)?;
                    self.retained = next;
                    Ok(Some(frame))
                }
            }
        }
    }

    /// # Safety
    /// As for workflow_local_request. `out` must be writable. On success free
    /// its handle exactly once and copy the argument before reusing the World.
    #[unsafe(no_mangle)]
    pub unsafe extern "C" fn workflow_local_prepare(
        world: &mut World,
        data: *const u8,
        len: usize,
        opaque: bool,
        out: &mut *mut Delivery,
    ) -> Response {
        *out = std::ptr::null_mut();
        let request = unsafe { std::slice::from_raw_parts(data, len) };
        let result = (|| -> anyhow::Result<Vec<u8>> {
            let handle = world
                .handle
                .as_ref()
                .ok_or_else(|| anyhow::anyhow!("local world not open"))?;
            let prepared = handle.prepare(request)?;
            let mut bytes = Vec::new();
            crate::encode(&mut bytes, &prepared.argument)?;
            *out = Box::into_raw(Box::new(Delivery {
                handle: handle.clone(),
                message: Some(prepared.message),
                fence: Some(prepared.fence),
                retained: None,
                engine: Engine::default(),
                pull: Pull::default(),
                opaque,
                output: Vec::new(),
            }));
            Ok(bytes)
        })();
        world.respond(result.map_err(|e| format!("{e:#}")))
    }

    /// # Safety
    /// Pass an exclusive delivery after a successful nonterminal commit and
    /// `len` readable request bytes. Release the delivery on any error.
    #[unsafe(no_mangle)]
    pub unsafe extern "C" fn workflow_local_continue(
        delivery: &mut Delivery,
        data: *const u8,
        len: usize,
    ) -> Frame {
        let request = unsafe { std::slice::from_raw_parts(data, len) };
        let prepared = delivery
            .retained
            .take()
            .ok_or_else(|| anyhow::anyhow!("local session not resumable"))
            .and_then(|state| delivery.handle.resume(state, request));
        match prepared {
            Ok((message, fence)) => {
                delivery.output = Vec::new();
                delivery.message = Some(message);
                delivery.fence = Some(fence);
                Frame::empty()
            }
            Err(err) => {
                delivery.fence = None;
                delivery.output = format!("E{err:#}").into_bytes();
                Frame::borrowed(&delivery.output)
            }
        }
    }

    /// # Safety
    /// Pass a live exclusive delivery and writable batch. Borrowed views and
    /// the response expire on the next pull or release of this delivery.
    #[unsafe(no_mangle)]
    pub unsafe extern "C" fn workflow_local_pull(
        delivery: &mut Delivery,
        batch: &mut Batch,
    ) -> Frame {
        delivery.output = match delivery.advance(batch) {
            Ok(None) => return Frame::empty(),
            Ok(Some(out)) => out,
            Err(err) => {
                delivery.fence = None;
                delivery.retained = None;
                format!("E{err:#}").into_bytes()
            }
        };
        Frame::borrowed(&delivery.output)
    }

    /// # Safety
    /// Pass an exclusive delivery between turns after copying the result.
    /// No outstanding batch or output views may survive this call.
    #[unsafe(no_mangle)]
    pub unsafe extern "C" fn workflow_local_park(delivery: &mut Delivery) {
        // Large serialized effects and view arrays are per-turn scratch space.
        // An idle session only needs the decision engine and retained cursor.
        if delivery.retained.is_some() {
            delivery.output = Vec::new();
            delivery.pull = Pull::default();
        }
    }

    /// # Safety
    /// Release one prepared delivery exactly once with no outstanding views.
    #[unsafe(no_mangle)]
    pub unsafe extern "C" fn workflow_local_delivery_free(delivery: *mut Delivery) {
        drop(unsafe { Box::from_raw(delivery) });
    }

    /// # Safety
    /// Release each `workflow_local_new` handle exactly once with no live borrows.
    #[unsafe(no_mangle)]
    pub unsafe extern "C" fn workflow_local_free(world: *mut World) {
        let world = unsafe { Box::from_raw(world) };
        if let Some(handle) = &world.handle {
            handle.close();
        }
    }
}

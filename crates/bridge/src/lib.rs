//! Per-run Rust bridge. The decision engine sees immutable Rust handles.
//! Materialized values use reference counting; large opaque frames can be
//! registered separately and referenced by number across the ABI.
use anyhow::{Result, bail, ensure};
use cbor4ii::{
    core::{dec::Read, utils::SliceReader},
    serde::{Deserializer, to_writer},
};
use serde::{Serialize, de::DeserializeOwned};
#[cfg(feature = "simulator")]
use workflow_sdk_core::spec9::writer;
#[cfg(feature = "shadow")]
use workflow_sdk_core::spec9::{History, HookInterest, Progress, Replay};
use workflow_sdk_core::{Action, Checkpoint, Engine as Decisions, Input};
use workflow_sdk_payload::{Payload, arena::Arena};

#[cfg(feature = "simulator")]
mod compact;
#[cfg(feature = "simulator")]
mod dispatch;
#[cfg(feature = "simulator")]
mod live_payload;
mod payload;

#[cfg(any(
    all(target_arch = "wasm32", feature = "dylink"),
    all(not(target_arch = "wasm32"), any(feature = "ffi", feature = "python"))
))]
mod typed;

#[cfg(all(feature = "ffi", not(target_arch = "wasm32")))]
mod ffi;

#[cfg(all(feature = "local", not(target_arch = "wasm32")))]
pub mod local;

#[derive(Default)]
enum Engine {
    #[default]
    New,
    Values(Decisions<Payload>),
    Frames(Frames),
    #[cfg(feature = "shadow")]
    Shadow(Box<Replay<Payload>>),
    #[cfg(feature = "simulator")]
    Simulation(Box<live_payload::Session>),
    #[cfg(feature = "simulator")]
    Writer(Box<writer::Writer>),
    #[cfg(feature = "simulator")]
    Dispatch(Box<dispatch::Session>),
    #[cfg(all(feature = "simulator", feature = "node", not(target_arch = "wasm32")))]
    Closed,
    #[cfg(all(target_arch = "wasm32", feature = "dylink"))]
    Words(Decisions<i32>),
}

#[derive(Default)]
struct Frames {
    run: Decisions<u32>,
    arena: Arena,
    committed: bool,
}

fn decode<T: DeserializeOwned>(bytes: &[u8]) -> Result<T> {
    // The binding already supplies one contiguous frame. Decode directly
    // from that slice, retaining the exact-frame check that from_slice omits.
    let mut de = Deserializer::new(SliceReader::new(bytes));
    let value =
        T::deserialize(&mut de).map_err(|e| anyhow::anyhow!("invalid CBOR transfer: {e}"))?;
    ensure!(
        matches!(de.into_inner().fill(1), Ok(rest) if rest.as_ref().is_empty()),
        "trailing CBOR transfer data"
    );
    Ok(value)
}

fn encode(bytes: &mut Vec<u8>, value: &impl Serialize) -> Result<()> {
    to_writer(bytes, value).map_err(|e| anyhow::anyhow!("cannot write CBOR transfer: {e}"))
}

fn input<P: DeserializeOwned>(bytes: &[u8], json: bool) -> Result<Input<P>> {
    let (version, input): (u8, Input<P>) = if json {
        serde_json::from_slice(bytes)?
    } else {
        decode(bytes)?
    };
    ensure!(version == 2, "unsupported control version");
    Ok(input)
}

// A host can share a profile across sessions, but the deterministic engine
// and its checkpoint never contain timings or capture advice.
fn policy(data: &[u8]) -> Result<Vec<u8>> {
    use workflow_sdk_core::policy::{Forecast, Profile, Sample};

    let (version, profile, samples, forecast): (
        u8,
        Option<Profile>,
        Vec<Sample>,
        Option<Forecast>,
    ) = decode(data)?;
    ensure!(version == 1, "unsupported checkpoint policy version");
    let mut profile = profile.unwrap_or_default();
    for sample in samples {
        profile.observe(sample);
    }
    let mut out = vec![b'K'];
    encode(
        &mut out,
        &(profile, forecast.map(|request| profile.advise(request))),
    )?;
    Ok(out)
}

fn output<P: Serialize>(action: Action<P>, json: bool) -> Result<Vec<u8>> {
    fn write(route: u8, value: &impl Serialize, json: bool) -> Result<Vec<u8>> {
        let mut bytes = Vec::with_capacity(128);
        bytes.push(route);
        if json {
            serde_json::to_writer(&mut bytes, value)?;
        } else {
            encode(&mut bytes, value)?;
        }
        Ok(bytes)
    }
    match action {
        Action::Activate { .. } => write(b'G', &action, json),
        Action::Commit(record) => write(b'H', &record, json),
    }
}

#[cfg(feature = "shadow")]
#[derive(serde::Deserialize)]
#[serde(rename_all = "PascalCase")]
struct GuestResponse<P> {
    reply: workflow_sdk_core::Reply<P>,
    hooks: Option<HookInterest<P>>,
}

#[cfg(feature = "shadow")]
fn guest_response<P: DeserializeOwned>(data: &[u8]) -> Result<GuestResponse<P>> {
    let (version, response): (u8, GuestResponse<P>) = decode(data)?;
    ensure!(version == 2, "unsupported guest reply version");
    Ok(response)
}

#[cfg(feature = "shadow")]
fn progress<P: Serialize, R: Serialize>(step: Progress<P, R>, route: u8) -> Result<Vec<u8>> {
    let mut frame = Vec::new();
    match step {
        activation @ Progress::Activate { .. } => {
            frame.push(b'G');
            encode(&mut frame, &activation)?;
        }
        Progress::Verified(value) => {
            frame.push(route);
            encode(&mut frame, &value)?;
        }
    }
    Ok(frame)
}

impl Engine {
    // Read-only production-log audit. The guest uses the ordinary activation
    // protocol, but the host can only receive a verification report, never H.
    #[cfg(feature = "shadow")]
    fn shadow(&mut self, data: &[u8]) -> Result<Vec<u8>> {
        let (reply, hooks) = if matches!(self, Self::New) {
            let (version, history): (u8, History<Payload>) = decode(data)?;
            ensure!(version == 1, "unsupported history adapter version");
            *self = Self::Shadow(Box::new(Replay::new(history)?));
            (None, None)
        } else {
            let response = guest_response(data)?;
            (Some(response.reply), response.hooks)
        };
        let Self::Shadow(audit) = self else {
            bail!("cannot mix session modes")
        };
        progress(audit.advance_with_hooks(reply, hooks)?, b'V')
    }

    #[cfg(feature = "simulator")]
    fn write_plan(&mut self, data: &[u8]) -> Result<Vec<u8>> {
        let mut frame = vec![b'W'];
        if matches!(self, Self::New) {
            #[derive(serde::Deserialize)]
            struct Policy {
                #[serde(flatten)]
                resend: writer::Resend,
                #[serde(default, rename = "batchOutcomeBarrier")]
                barrier: bool,
                #[serde(default, rename = "resolvedBatchReports")]
                resolved_reports: bool,
                #[serde(default, rename = "serialBatchTargetBytes")]
                serial_batch_target_bytes: u64,
                #[serde(default)]
                depth: usize,
            }
            let (version, policy): (u8, Policy) = decode(data)?;
            ensure!(version == 1, "invalid writer version");
            *self = Self::Writer(Box::new(
                writer::Writer::new(policy.resend)
                    .with_speculation(policy.depth, policy.barrier)
                    .with_serial_batch_target(policy.serial_batch_target_bytes)
                    .with_resolved_batch_reports(policy.resolved_reports),
            ));
            return Ok(frame);
        }
        let Self::Writer(writer) = self else {
            bail!("expected simulator writer")
        };
        let (version, input): (u8, writer::Input) = decode(data)?;
        ensure!(version == 2, "expected writer input");
        encode(&mut frame, &writer.advance(input)?)?;
        Ok(frame)
    }

    fn advance(&mut self, bytes: &[u8]) -> Result<Vec<u8>> {
        #[cfg(all(feature = "simulator", feature = "node", not(target_arch = "wasm32")))]
        ensure!(!matches!(self, Self::Closed), "closed simulator session");
        // Size-matched transport control for the live benchmark. Exercise
        // the same binding and output allocation without decoding a command.
        #[cfg(feature = "simulator")]
        if let Some([a, b, c, d, ..]) = bytes.strip_prefix(b"LC") {
            ensure!(
                matches!(self, Self::New),
                "expected unused calibration session"
            );
            let size = u32::from_be_bytes([*a, *b, *c, *d]) as usize;
            ensure!(
                size <= workflow_sdk_payload::MAX_BYTES,
                "oversized calibration response"
            );
            return Ok(vec![0; size]);
        }
        #[cfg(feature = "simulator")]
        if let Some(data) = bytes.strip_prefix(b"LQ") {
            if matches!(self, Self::New) {
                *self = Self::Dispatch(Default::default());
            }
            let Self::Dispatch(session) = self else {
                bail!("expected dispatch session")
            };
            return dispatch::exchange(session, data);
        }
        #[cfg(feature = "simulator")]
        if let Some(data) = bytes.strip_prefix(b"LW") {
            return self.write_plan(data);
        }
        #[cfg(feature = "simulator")]
        if let Some(data) = bytes.strip_prefix(b"LT") {
            let Self::Writer(writer) = self else {
                bail!("expected simulator writer")
            };
            return compact::exchange(writer, data);
        }
        #[cfg(feature = "simulator")]
        if let Some(data) = bytes.strip_prefix(b"L") {
            if matches!(self, Self::New) && matches!(data.first(), Some(b'S' | b'B' | b'I')) {
                *self = Self::Simulation(Default::default());
            }
            let Self::Simulation(session) = self else {
                bail!("expected simulator session")
            };
            return session.advance(data);
        }
        #[cfg(feature = "shadow")]
        if let Some(data) = bytes.strip_prefix(b"S") {
            return self.shadow(data);
        }
        if let Some(data) = bytes.strip_prefix(b"KP") {
            return policy(data);
        }
        // Optional host-only transfer for split runtimes. A linked VM image
        // already contains its engine and needs neither operation.
        if bytes == b"KS" {
            let Self::Values(run) = self else {
                bail!("no materialized scheduler")
            };
            let state = run
                .checkpoint()
                .ok_or_else(|| anyhow::anyhow!("not at a checkpoint boundary"))?;
            let mut out = vec![b'K'];
            encode(&mut out, &state)?;
            return Ok(out);
        }
        if let Some(data) = bytes.strip_prefix(b"KR") {
            ensure!(matches!(self, Self::New), "restore requires a fresh engine");
            *self = Self::Values(decode::<Checkpoint<Payload>>(data)?.restore()?);
            return Ok(vec![b'K']);
        }
        if let Some(message) = bytes.strip_prefix(b"P") {
            return payload::exchange(self, message);
        }
        if let Some(bytes) = bytes.strip_prefix(b"F") {
            let input = input(bytes, false)?;
            let Frames {
                run,
                arena,
                committed,
            } = self.frames()?;
            ensure!(!*committed, "release the previous commit first");
            payload::validate(arena, &input)?;
            let action = run.advance(input)?;
            *committed = matches!(action, Action::Commit(_));
            return output(action, false);
        }
        // Forward the JS VM's existing JSON directly, avoiding conversion to
        // CBOR and back for every microtask drain. Both transports share P.
        let json = bytes.strip_prefix(b"J");
        let input = input(json.unwrap_or(bytes), json.is_some())?;
        if matches!(self, Self::New) {
            *self = Self::Values(Decisions::default());
        }
        let Self::Values(run) = self else {
            bail!("cannot mix payload modes")
        };
        output(run.advance(input)?, json.is_some())
    }

    fn frames(&mut self) -> Result<&mut Frames> {
        if matches!(self, Self::New) {
            *self = Self::Frames(Frames::default());
        }
        let Self::Frames(frames) = self else {
            bail!("cannot mix payload modes")
        };
        Ok(frames)
    }
}

fn exchange(engine: &mut Engine, bytes: &[u8]) -> Vec<u8> {
    engine
        .advance(bytes)
        .unwrap_or_else(|err| format!("E{err:#}").into_bytes())
}

#[cfg(all(feature = "node-vercel", not(target_arch = "wasm32")))]
mod node_vercel;

#[cfg(all(feature = "node", not(target_arch = "wasm32")))]
mod node {
    use super::*;
    use napi::bindgen_prelude::{Buffer, Uint8ArraySlice};
    use napi_derive::napi;

    #[napi]
    #[derive(Default)]
    pub struct Session(Engine);

    #[napi]
    impl Session {
        #[napi(constructor)]
        pub fn new() -> Self {
            Self::default()
        }

        #[napi]
        pub fn advance(&mut self, bytes: Uint8ArraySlice<'_>) -> Buffer {
            exchange(&mut self.0, &bytes).into()
        }
    }

    #[cfg(feature = "simulator")]
    #[napi]
    impl Session {
        // Drop retained history when delivery ends, independently of V8 GC.
        #[napi]
        pub fn close(&mut self) {
            self.0 = Engine::Closed;
        }
    }
}

#[cfg(all(feature = "python", not(target_arch = "wasm32")))]
mod python {
    use super::*;
    use pyo3::{prelude::*, types::PyBytes};
    pub(crate) mod callbacks;
    #[cfg(feature = "handoff")]
    mod handoff;
    #[cfg(feature = "postgres")]
    mod postgres;
    #[cfg(all(feature = "local", feature = "shadow"))]
    mod replay;
    #[cfg(feature = "vercel")]
    mod vercel;
    #[cfg(any(feature = "vercel", feature = "postgres"))]
    mod worker;
    #[cfg(any(feature = "handoff", all(feature = "local", feature = "shadow")))]
    #[derive(FromPyObject)]
    enum Target {
        Local(String),
        #[cfg(feature = "vercel")]
        Vercel(Py<vercel::VercelConnection>),
        #[cfg(feature = "postgres")]
        Postgres(Py<postgres::PostgresConnection>),
    }

    #[pyclass]
    struct Session(Engine);

    #[pymethods]
    impl Session {
        #[new]
        fn new() -> Self {
            Self(Engine::default())
        }

        fn advance<'py>(&mut self, py: Python<'py>, bytes: &[u8]) -> Bound<'py, PyBytes> {
            PyBytes::new(py, &exchange(&mut self.0, bytes))
        }

        fn drive<'py>(
            &mut self,
            py: Python<'py>,
            bytes: &[u8],
            activate: &Bound<'py, PyAny>,
            opaque: bool,
        ) -> PyResult<Bound<'py, PyBytes>> {
            callbacks::drive(&mut self.0, py, bytes, activate, opaque)
        }
    }

    #[pymodule]
    fn workflow_core_bridge(module: &Bound<'_, PyModule>) -> PyResult<()> {
        module.add_class::<Session>()?;
        module.add_class::<callbacks::Opaque>()?;
        #[cfg(feature = "vercel")]
        module.add_class::<vercel::VercelConnection>()?;
        #[cfg(feature = "postgres")]
        module.add_class::<postgres::PostgresConnection>()?;
        #[cfg(feature = "local")]
        module.add_class::<local::python::LocalWorld>()?;
        #[cfg(all(feature = "local", feature = "shadow"))]
        module.add_function(wrap_pyfunction!(replay::replay_local, module)?)?;
        #[cfg(feature = "handoff")]
        module.add_function(wrap_pyfunction!(handoff::continue_local, module)?)?;
        Ok(())
    }
}

#[cfg(all(target_arch = "wasm32", feature = "dylink"))]
mod dylink;

#[cfg(all(target_arch = "wasm32", not(feature = "dylink")))]
mod wasm {
    use super::*;
    use std::cell::RefCell;

    // One session per WebAssembly.Instance. The host never owns a Rust
    // allocation or passes a pointer back into Rust.
    thread_local! {
        static ENGINE: RefCell<Engine> = RefCell::default();
        static INPUT: RefCell<Vec<u8>> = const { RefCell::new(Vec::new()) };
        static OUTPUT: RefCell<Vec<u8>> = const { RefCell::new(Vec::new()) };
    }

    #[unsafe(no_mangle)]
    pub extern "C" fn reserve(len: usize) -> *mut u8 {
        // The last reply is borrowed until reserve. Keep the input buffer
        // across calls instead of reallocating it from each tiny reply.
        OUTPUT.with(|output| output.take());
        INPUT.with_borrow_mut(|frame| {
            frame.resize(len, 0);
            frame.as_mut_ptr()
        })
    }

    #[unsafe(no_mangle)]
    pub extern "C" fn advance() -> usize {
        INPUT.with_borrow(|frame| {
            let reply = ENGINE.with_borrow_mut(|engine| exchange(engine, frame));
            let len = reply.len();
            OUTPUT.with(|output| output.replace(reply));
            len
        })
    }

    #[unsafe(no_mangle)]
    pub extern "C" fn output() -> *const u8 {
        OUTPUT.with_borrow(|frame| frame.as_ptr())
    }

    // Only the simulator pool reuses instances. Drop the entire state, even
    // for a stopped writer, a parked guest or a partially consumed history.
    #[cfg(feature = "simulator")]
    #[unsafe(no_mangle)]
    pub extern "C" fn reset() {
        ENGINE.with(|engine| engine.take());
        INPUT.with(|frame| frame.take());
        OUTPUT.with(|frame| frame.take());
    }
}

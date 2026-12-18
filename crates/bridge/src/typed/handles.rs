//! Typed controls with activation-local payload capabilities. The outer
//! delivery and commit contain ordinary values, never handles or pointers.
use std::{ffi::c_void, slice, str};

use anyhow::{Context, Result, bail, ensure};
use workflow_sdk_core::{Call, Reply, Resolution, RetryingStep};
use workflow_sdk_payload::{MAX_BYTES, MAX_DEPTH, Node, Object, Payload};

use super::{Engine, words};
#[cfg(not(target_arch = "wasm32"))]
pub(crate) mod pull;

pub(crate) type Activate = unsafe extern "C" fn(
    *mut c_void,
    u32,
    f64,
    *const words::Resolution,
    usize,
    *mut Reply,
    *mut Scope<'_>,
) -> i32;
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
pub(crate) type Inspect = unsafe extern "C" fn(*mut Scope<'_>, i32, *mut View) -> i32;
#[cfg(target_arch = "wasm32")]
pub(crate) type Push = unsafe extern "C" fn(*mut Scope<'_>, *const View) -> i32;
#[cfg(target_arch = "wasm32")]
pub(crate) type Seal = unsafe extern "C" fn(*mut Scope<'_>) -> i32;
#[cfg(target_arch = "wasm32")]
type Project = unsafe extern "C" fn(*mut c_void, *mut Scope<'_>, i32);
#[cfg(target_arch = "wasm32")]
pub(crate) type Import = unsafe extern "C" fn(*const u8, usize, *mut c_void, Project) -> i32;

const NULL: u32 = 0;
const BOOL: u32 = 1;
const NUMBER: u32 = 2;
const TEXT: u32 = 3;
const BYTES: u32 = 4;
const ARRAY: u32 = 5;
const OBJECT: u32 = 6;

#[derive(Default)]
#[repr(C)]
pub(crate) struct View {
    kind: u32,
    len: usize,
    data: *const u8,
    first: i32,
    number: f64,
}

#[derive(Clone, Copy)]
enum Part<'a> {
    Key(&'a String),
    Child(&'a Node),
}

// Positive IDs name input roots, followed by read-only descendants. Negative
// IDs name sealed reply roots. Zero represents no value (e.g. a timer).
pub(crate) struct Scope<'a> {
    jobs: &'a [Resolution<Payload>],
    parts: Vec<Part<'a>>,
    sealed: Vec<Payload>,
    stack: Vec<(Node, usize)>,
    remaining: usize,
}

impl<'a> Scope<'a> {
    fn new(jobs: &'a [Resolution<Payload>]) -> Self {
        Self {
            jobs,
            parts: vec![],
            sealed: vec![],
            stack: vec![],
            remaining: MAX_BYTES,
        }
    }

    fn root(&self, jobs: &[Resolution<Payload>], id: i32) -> Result<Payload> {
        ensure!(id != 0, "missing payload root");
        let value = if id < 0 {
            self.sealed.get(id.unsigned_abs() as usize - 1)
        } else {
            jobs.get(id as usize - 1).and_then(|job| job.value.as_ref())
        };
        value.cloned().context("invalid payload root")
    }

    fn inspect(&mut self, id: i32) -> Result<View> {
        ensure!(id > 0, "expected an input handle");
        let index = id as usize - 1;
        let part = if index < self.jobs.len() {
            let value = self.jobs[index].value.as_ref().context("missing input")?;
            Part::Child(value.node()?)
        } else {
            *self
                .parts
                .get(index - self.jobs.len())
                .context("unknown child")?
        };
        let mut view = View::default();
        match part {
            Part::Key(text) | Part::Child(Node::Text(text)) => {
                view.kind = TEXT;
                view.data = text.as_ptr();
                view.len = text.len();
            }
            Part::Child(node) => match node {
                Node::Null => view.kind = NULL,
                Node::Bool(v) => {
                    view.kind = BOOL;
                    view.number = u8::from(*v).into();
                }
                Node::Int(v) => {
                    view.kind = NUMBER;
                    view.number = *v as f64;
                }
                Node::Float(v) => {
                    view.kind = NUMBER;
                    view.number = *v;
                }
                Node::Bytes(data) => {
                    view.kind = BYTES;
                    view.data = data.as_ptr();
                    view.len = data.len();
                }
                Node::Array(items) => {
                    view.kind = ARRAY;
                    view.first = (self.jobs.len() + self.parts.len() + 1).try_into()?;
                    view.len = items.len();
                    self.parts.extend(items.iter().map(Part::Child));
                }
                Node::Object(obj) => {
                    view.kind = OBJECT;
                    view.first = (self.jobs.len() + self.parts.len() + 1).try_into()?;
                    view.len = obj.len();
                    for (key, child) in obj {
                        self.parts.extend([Part::Key(key), Part::Child(child)]);
                    }
                }
                Node::Text(_) => unreachable!(),
            },
        }
        Ok(view)
    }

    // Adapters push children before their parent. Copy each borrowed span
    // before returning: the next guest operation can detach or mutate it.
    unsafe fn push(&mut self, view: &View) -> Result<()> {
        // Bound construction even when many tiny containers are collapsed
        // into one stack entry. The final logical budget is checked at seal.
        self.remaining = self.remaining.checked_sub(4).context("too many nodes")?;
        let mut depth = 0;
        let node = match view.kind {
            NULL => Node::Null,
            BOOL => Node::Bool(view.number != 0.0),
            // Descriptor versions are inspected before their siblings are
            // normalized, so preserve integral JS numbers on entry.
            NUMBER
                if view.number.fract() == 0.0 && view.number.abs() <= 9_007_199_254_740_991.0 =>
            {
                Node::Int(view.number as i64)
            }
            NUMBER => Node::Float(view.number),
            TEXT | BYTES => {
                self.remaining = self
                    .remaining
                    .checked_sub(view.len)
                    .context("payload too large")?;
                let span = if view.len == 0 {
                    &[][..]
                } else {
                    ensure!(!view.data.is_null(), "missing span");
                    unsafe { slice::from_raw_parts(view.data, view.len) }
                };
                if view.kind == TEXT {
                    Node::Text(str::from_utf8(span)?.into())
                } else {
                    Node::Bytes(span.to_vec())
                }
            }
            ARRAY | OBJECT => {
                let count = if view.kind == OBJECT {
                    view.len.checked_mul(2).context("overflow")?
                } else {
                    view.len
                };
                let start = self
                    .stack
                    .len()
                    .checked_sub(count)
                    .context("missing children")?;
                let mut children = self.stack.drain(start..);
                if view.kind == ARRAY {
                    let mut items = Vec::with_capacity(count);
                    for (child, d) in children {
                        depth = depth.max(d + 1);
                        items.push(child);
                    }
                    Node::Array(items)
                } else {
                    let mut obj = Object::with_capacity(count / 2);
                    while let Some((key, _)) = children.next() {
                        let Node::Text(key) = key else {
                            bail!("non-string key")
                        };
                        let (child, d) = children.next().context("missing field")?;
                        depth = depth.max(d + 1);
                        ensure!(obj.insert(key, child).is_none(), "duplicate field");
                    }
                    Node::Object(obj)
                }
            }
            _ => bail!("unknown value kind"),
        };
        // An extension's descriptor adds a level to the logical data tree.
        ensure!(depth <= 2 * MAX_DEPTH + 1, "oversized value");
        self.stack.push((node, depth));
        Ok(())
    }

    fn seal(&mut self) -> Result<i32> {
        ensure!(self.stack.len() == 1, "incomplete payload");
        let (node, _) = self.stack.pop().unwrap();
        self.sealed.push(Payload::from_node(node)?);
        self.remaining = MAX_BYTES;
        Ok(-i32::try_from(self.sealed.len())?)
    }

    fn resolve(&self, reply: Reply, jobs: &[Resolution<Payload>]) -> Result<Reply<Payload>> {
        ensure!(self.stack.is_empty(), "incomplete payload");
        let calls = reply
            .calls
            .into_iter()
            .map(|call| {
                Ok(match call {
                    Call::Step { name, input } => Call::Step {
                        name,
                        input: self.root(jobs, input)?,
                    },
                    Call::RetryingStep(step) => Call::RetryingStep(RetryingStep {
                        name: step.name,
                        input: self.root(jobs, step.input)?,
                        max_retries: step.max_retries,
                        delay_ms: step.delay_ms,
                    }),
                    Call::Hook { token } => Call::Hook { token },
                    Call::SetAttributes {
                        changes,
                        allow_reserved,
                    } => Call::SetAttributes {
                        changes: self.root(jobs, changes)?,
                        allow_reserved,
                    },
                    Call::Sleep { delay_ms } => Call::Sleep { delay_ms },
                    Call::Resource(call) => Call::Resource(call),
                })
            })
            .collect::<Result<_>>()?;
        Ok(Reply {
            calls,
            result: reply.result.map(|id| self.root(jobs, id)).transpose()?,
        })
    }
}

#[cfg_attr(not(target_arch = "wasm32"), unsafe(export_name = "workflow_inspect"))]
pub(crate) unsafe extern "C" fn inspect(scope: *mut Scope<'_>, id: i32, out: *mut View) -> i32 {
    let Ok(view) = unsafe { &mut *scope }.inspect(id) else {
        return -1;
    };
    unsafe { out.write(view) };
    0
}

#[cfg_attr(not(target_arch = "wasm32"), unsafe(export_name = "workflow_push"))]
pub(crate) unsafe extern "C" fn push(scope: *mut Scope<'_>, view: *const View) -> i32 {
    if unsafe { (&mut *scope).push(&*view) }.is_ok() {
        0
    } else {
        -1
    }
}

#[cfg_attr(not(target_arch = "wasm32"), unsafe(export_name = "workflow_seal"))]
pub(crate) unsafe extern "C" fn seal(scope: *mut Scope<'_>) -> i32 {
    unsafe { &mut *scope }.seal().unwrap_or(0)
}

// Initial workflow input is a single outer binding value. Project it in one
// trip rather than calling into the VM once per field from the host.
#[cfg(target_arch = "wasm32")]
pub(crate) unsafe extern "C" fn import(
    data: *const u8,
    len: usize,
    user: *mut c_void,
    project: Project,
) -> i32 {
    let Ok(value) = crate::decode(unsafe { slice::from_raw_parts(data, len) }) else {
        return -1;
    };
    let jobs = [Resolution {
        id: 0,
        value: Some(value),
    }];
    let mut scope = Scope::new(&jobs);
    unsafe { project(user, &mut scope, 1) };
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
    let result = unsafe {
        deliver(
            &mut *session,
            slice::from_raw_parts(data, len),
            user,
            activate,
        )
    };
    unsafe { words::finish(result, out_len) }
}

// No adapter may hold a scope, reply sink, or borrowed span after it returns.
pub(crate) unsafe fn deliver(
    session: &mut Engine,
    bytes: &[u8],
    user: *mut c_void,
    activate: Activate,
) -> Result<Option<Vec<u8>>> {
    let mut jobs = Vec::new();
    super::deliver(session, bytes, |first, turn| {
        let mut scope = Scope::new(&turn.jobs);
        resolutions(&turn.jobs, &mut jobs)?;
        let mut reply = Reply::default();
        let status = unsafe {
            activate(
                user,
                first,
                turn.now_ms as f64,
                jobs.as_ptr(),
                jobs.len(),
                &mut reply,
                &mut scope,
            )
        };
        if status != 0 {
            return Ok(None);
        }
        Ok(Some(scope.resolve(reply, &turn.jobs)?))
    })
}

fn resolutions(input: &[Resolution<Payload>], out: &mut Vec<words::Resolution>) -> Result<()> {
    out.clear();
    for (index, job) in input.iter().enumerate() {
        let present = job.value.is_some();
        out.push(words::Resolution {
            id: job.id,
            value: if present { (index + 1).try_into()? } else { 0 },
            present: u32::from(present),
        });
    }
    Ok(())
}

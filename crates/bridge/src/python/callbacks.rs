//! PyO3 can borrow the activation directly. Keep Python references inside the
//! callback and only return validated Rust values.
use std::sync::Arc;

use pyo3::{
    IntoPyObjectExt,
    exceptions::{PyRuntimeError, PyValueError},
    prelude::*,
    types::{PyBool, PyBytes, PyDict, PyFloat, PyInt, PyList, PyString, PyTuple},
};
use workflow_sdk_core::{Activation, Call, Reply, RetryingStep};
use workflow_sdk_payload::{MAX_DEPTH, Node, Object, Payload};

use crate::{Engine, typed};

// A retained Python token cannot keep a Rust payload alive or resolve to
// a different activation's job, even if the job index is reused.
#[pyclass(frozen)]
pub(super) struct Opaque {
    scope: Arc<()>,
    index: usize,
}

pub(crate) fn project<'py>(py: Python<'py>, node: &Node) -> PyResult<Bound<'py, PyAny>> {
    match node {
        Node::Null => Ok(py.None().into_bound(py)),
        Node::Bool(v) => v.into_bound_py_any(py),
        Node::Int(v) => v.into_bound_py_any(py),
        Node::Float(v) => v.into_bound_py_any(py),
        Node::Text(v) => v.into_bound_py_any(py),
        Node::Bytes(v) => Ok(PyBytes::new(py, v).into_any()),
        Node::Array(items) => {
            let list = PyList::empty(py);
            for item in items {
                list.append(project(py, item)?)?;
            }
            Ok(list.into_any())
        }
        Node::Object(items) => {
            let dict = PyDict::new(py);
            for (key, item) in items {
                dict.set_item(key, project(py, item)?)?;
            }
            Ok(dict.into_any())
        }
    }
}

pub(super) fn node(value: &Bound<'_, PyAny>, depth: usize) -> PyResult<Node> {
    if depth > MAX_DEPTH * 2 + 1 {
        return Err(PyValueError::new_err("payload nested too deeply"));
    }
    if value.is_none() {
        return Ok(Node::Null);
    }
    if value.is_exact_instance_of::<PyBool>() {
        return Ok(Node::Bool(value.extract()?));
    }
    if value.is_exact_instance_of::<PyInt>() {
        return Ok(Node::Int(value.extract()?));
    }
    if value.is_exact_instance_of::<PyFloat>() {
        return Ok(Node::Float(value.extract()?));
    }
    if value.is_exact_instance_of::<PyString>() {
        return Ok(Node::Text(value.extract()?));
    }
    if let Ok(bytes) = value.cast::<PyBytes>() {
        return Ok(Node::Bytes(bytes.as_bytes().into()));
    }
    if let Ok(items) = value.cast::<PyList>() {
        return items
            .iter()
            .map(|v| node(&v, depth + 1))
            .collect::<PyResult<_>>()
            .map(Node::Array);
    }
    if let Ok(items) = value.cast::<PyDict>() {
        let mut entries = Object::with_capacity(items.len());
        for (key, v) in items.iter() {
            entries.insert(key.extract()?, node(&v, depth + 1)?);
        }
        return Ok(Node::Object(entries));
    }
    Err(PyValueError::new_err("expected a reduced portable value"))
}

pub(crate) fn activate(
    py: Python<'_>,
    callback: &Bound<'_, PyAny>,
    opaque: bool,
    first_id: u32,
    turn: &Activation<Payload>,
) -> PyResult<Reply<Payload>> {
    let scope = opaque.then(|| Arc::new(()));
    let jobs = project_jobs(py, turn, &scope)?;
    let returned = callback.call1((first_id, turn.now_ms, jobs))?;
    reply(returned.cast::<PyTuple>()?, turn, scope)
}

/// SDK activations carry a rejection bit independent of the payload.
/// A failed Python callback remains an error unless the guest expressly
/// returns a workflow failure in its fourth field.
#[cfg(any(feature = "handoff", all(feature = "local", feature = "shadow")))]
pub(super) fn activate_sdk(
    py: Python<'_>,
    callback: &Bound<'_, PyAny>,
    first_id: u32,
    turn: &Activation<Payload>,
    rejected: bool,
) -> PyResult<workflow_sdk_core::spec9::GuestReply<Payload>> {
    use workflow_sdk_core::spec9::GuestReply;
    let jobs = project_jobs(py, turn, &None)?;
    let returned = callback.call1((first_id, turn.now_ms, jobs, rejected))?;
    let returned = returned.cast::<PyTuple>()?;
    let error = returned.get_item(3)?;
    if !error.is_none() {
        return Ok(GuestReply::Failed(
            Payload::from_node(node(&error, 0)?).map_err(guest_error)?,
        ));
    }
    Ok(GuestReply::Reply(reply(returned, turn, None)?))
}

fn project_jobs<'py>(
    py: Python<'py>,
    turn: &Activation<Payload>,
    scope: &Option<Arc<()>>,
) -> PyResult<Bound<'py, PyList>> {
    let jobs = PyList::empty(py);
    for (index, job) in turn.jobs.iter().enumerate() {
        let value = match (&job.value, scope) {
            (None, _) => py.None().into_bound(py),
            (Some(_), Some(marker)) => Bound::new(
                py,
                Opaque {
                    index,
                    scope: marker.clone(),
                },
            )?
            .into_any(),
            (Some(value), None) => project(
                py,
                value
                    .node()
                    .map_err(|e| PyValueError::new_err(e.to_string()))?,
            )?,
        };
        jobs.append((job.id, value))?;
    }
    Ok(jobs)
}

fn reply(
    returned: &Bound<'_, PyTuple>,
    turn: &Activation<Payload>,
    scope: Option<Arc<()>>,
) -> PyResult<Reply<Payload>> {
    let payload = |value: Bound<'_, PyAny>| -> PyResult<Payload> {
        if let Ok(handle) = value.cast::<Opaque>() {
            let token = handle.get();
            if scope.as_ref().is_some_and(|s| Arc::ptr_eq(s, &token.scope)) {
                return Ok(turn.jobs[token.index].value.as_ref().unwrap().clone());
            }
            return Err(PyValueError::new_err("expired payload handle"));
        }
        Payload::from_node(node(&value, 0)?).map_err(|e| PyValueError::new_err(e.to_string()))
    };
    let mut reply = Reply::default();
    for call in returned.get_item(0)?.cast::<PyList>()?.iter() {
        let call = call.cast::<PyDict>()?;
        if call.len() != 1 {
            return Err(PyValueError::new_err("expected one workflow call"));
        }
        let (kind, fields) = call.iter().next().unwrap();
        reply.calls.push(match kind.extract::<String>()?.as_str() {
            "Step" => Call::Step {
                name: fields.get_item("name")?.extract()?,
                input: payload(fields.get_item("input")?)?,
            },
            "Sleep" => Call::Sleep {
                delay_ms: fields.get_item("delay_ms")?.extract()?,
            },
            "Hook" => Call::Hook {
                token: fields.get_item("token")?.extract()?,
            },
            "RetryingStep" => Call::RetryingStep(RetryingStep {
                name: fields.get_item("name")?.extract()?,
                input: payload(fields.get_item("input")?)?,
                max_retries: fields.get_item("max_retries")?.extract()?,
                delay_ms: fields.get_item("delay_ms")?.extract()?,
            }),
            _ => return Err(PyValueError::new_err("unknown workflow call")),
        });
    }
    if returned.get_item(1)?.extract::<bool>()? {
        reply.result = Some(payload(returned.get_item(2)?)?);
    }
    Ok(reply)
}

pub(super) fn drive<'py>(
    session: &mut Engine,
    py: Python<'py>,
    bytes: &[u8],
    callback: &Bound<'py, PyAny>,
    opaque: bool,
) -> PyResult<Bound<'py, PyBytes>> {
    let result = typed::deliver(session, bytes, |first, turn| {
        Ok(Some(activate(py, callback, opaque, first, turn)?))
    })
    .map_err(guest_error)?;
    let frame = result.ok_or_else(|| PyRuntimeError::new_err("missing commit"))?;
    Ok(PyBytes::new(py, &frame))
}

pub(crate) fn guest_error(err: anyhow::Error) -> PyErr {
    #[cfg(feature = "vercel")]
    if let Some(write) = err.downcast_ref::<workflow_sdk_world_vercel::WriteError>() {
        return super::vercel::write_error(write);
    }
    err.downcast::<PyErr>()
        .unwrap_or_else(|err| PyRuntimeError::new_err(format!("{err:#}")))
}

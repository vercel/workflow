//! The two native queue clients use the same guest, step executor and
//! result protocol. Only the delivery and lease machinery differs.
use anyhow::Result;
use pyo3::{exceptions::PyValueError, prelude::*, types::PyBytes};
use std::collections::HashMap;
use workflow_sdk_world_local::sdk::handoff::JobResult;

use super::{callbacks::guest_error, handoff::Host};

pub(super) type Registry = (Vec<String>, HashMap<String, (u32, u64)>);
pub(super) type Callbacks = (Py<PyAny>, Py<PyAny>, Py<PyAny>);

pub(super) fn work_once<'py>(
    py: Python<'py>,
    registry: Registry,
    limits: (usize, usize),
    callbacks: Callbacks,
    drive: impl FnOnce(&[String], usize, &mut Host) -> Result<Option<JobResult>> + Send,
) -> PyResult<Option<Bound<'py, PyBytes>>> {
    let (names, policies) = registry;
    let (initialize, callback, execute) = callbacks;
    let (max_steps, max_concurrency) = limits;
    if !(1..=64).contains(&max_concurrency) {
        return Err(PyValueError::new_err(
            "max_concurrency must be between 1 and 64",
        ));
    }
    let mut host = Host {
        initialize,
        callback,
        execute,
        max_concurrency,
        policies,
    };
    let Some(result) = py
        .detach(|| drive(&names, max_steps, &mut host))
        .map_err(guest_error)?
    else {
        return Ok(None);
    };
    let mut bytes = Vec::new();
    crate::encode(
        &mut bytes,
        &(result.run_id, result.outcome, result.forwarded_until),
    )
    .map_err(guest_error)?;
    Ok(Some(PyBytes::new(py, &bytes)))
}

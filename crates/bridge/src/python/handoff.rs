//! The World owns both fences and the committed step claim.
//! Reattach Python only for a guest activation or a claimed step body.
use anyhow::Result;
use pyo3::{
    exceptions::PyValueError,
    prelude::*,
    types::{PyBytes, PyTuple},
};
use std::collections::HashMap;
use workflow_sdk_core::{Activation, spec9::GuestReply};
use workflow_sdk_payload::Payload;
use workflow_sdk_world_local::sdk::handoff;
#[cfg(feature = "postgres")]
use workflow_sdk_world_postgres::handoff as sdk;

use super::Target;
use super::callbacks::{activate_sdk, guest_error, node, project};

pub(super) struct Host {
    pub(super) initialize: Py<PyAny>,
    pub(super) callback: Py<PyAny>,
    pub(super) execute: Py<PyAny>,
    pub(super) max_concurrency: usize,
    pub(super) policies: HashMap<String, (u32, u64)>,
}

impl handoff::Host for Host {
    fn initialize(&mut self, name: &str, arguments: &Payload) -> Result<()> {
        Python::attach(|py| {
            self.initialize
                .call1(py, (name, project(py, arguments.node()?)?))?;
            Ok(())
        })
    }

    fn activate(
        &mut self,
        first_id: u32,
        turn: &Activation<Payload>,
        rejected: bool,
    ) -> Result<GuestReply<Payload>> {
        Python::attach(|py| {
            Ok(activate_sdk(
                py,
                self.callback.bind(py),
                first_id,
                turn,
                rejected,
            )?)
        })
    }

    fn execute(
        &mut self,
        name: &str,
        correlation_id: &str,
        attempt: u32,
        args: &Payload,
    ) -> Result<handoff::StepOutcome> {
        handoff::ConcurrentSteps::execute_step(self, name, correlation_id, attempt, args)
    }

    fn retry_policy(&self, name: &str) -> Option<handoff::RetryPolicy> {
        self.policies
            .get(name)
            .map(|&(retries, delay_ms)| handoff::RetryPolicy { retries, delay_ms })
    }

    fn concurrent_steps(&self) -> Option<&dyn handoff::ConcurrentSteps> {
        (self.max_concurrency > 1).then_some(self)
    }
}

impl handoff::ConcurrentSteps for Host {
    fn max_concurrency(&self) -> usize {
        self.max_concurrency
    }

    fn execute_step(
        &self,
        name: &str,
        correlation_id: &str,
        attempt: u32,
        args: &Payload,
    ) -> Result<handoff::StepOutcome> {
        Python::attach(|py| {
            let args = project(py, args.node()?)?;
            let output = self
                .execute
                .call1(py, (name, correlation_id, attempt, args))?;
            let output = output.bind(py).cast::<PyTuple>().map_err(PyErr::from)?;
            let kind = output.get_item(0)?.extract::<String>()?;
            let payload = Payload::from_node(node(&output.get_item(1)?, 0)?)?;
            Ok(match kind.as_str() {
                "failed" => handoff::StepOutcome::Failed(payload),
                "retry" => handoff::StepOutcome::Retry(payload),
                "completed" => handoff::StepOutcome::Completed(payload),
                _ => anyhow::bail!("invalid SDK step outcome"),
            })
        })
    }
}

#[pyfunction]
#[pyo3(signature = (directory, request, initialize, callback, execute, key=None))]
pub(super) fn continue_local<'py>(
    py: Python<'py>,
    directory: Target,
    request: &[u8],
    initialize: Py<PyAny>,
    callback: Py<PyAny>,
    execute: Py<PyAny>,
    key: Option<&[u8]>,
) -> PyResult<Bound<'py, PyBytes>> {
    let key = key
        .map(<&[u8; 32]>::try_from)
        .transpose()
        .map_err(|_| PyValueError::new_err("expected a 32-byte run key"))?;
    let mut host = Host {
        initialize,
        callback,
        execute,
        max_concurrency: 1,
        policies: HashMap::new(),
    };
    let outcome = py
        .detach(|| {
            let request = crate::decode(request)?;
            match directory {
                Target::Local(path) => handoff::deliver(path, request, key, &mut host),
                #[cfg(feature = "vercel")]
                Target::Vercel(client) => workflow_sdk_world_vercel::handoff::deliver(
                    &mut client.get().0.clone(),
                    request,
                    key,
                    &mut host,
                ),
                #[cfg(feature = "postgres")]
                Target::Postgres(db) => db
                    .get()
                    .with_world(|world| sdk::deliver(world, request, key, &mut host)),
            }
        })
        .map_err(guest_error)?;
    let mut bytes = Vec::new();
    crate::encode(&mut bytes, &outcome).map_err(guest_error)?;
    Ok(PyBytes::new(py, &bytes))
}

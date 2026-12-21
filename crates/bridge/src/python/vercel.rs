//! Keep the connection pool with the host. Network operations release the GIL.
use std::collections::HashMap;

use pyo3::{prelude::*, types::PyBytes};
use workflow_sdk_payload::Payload;
use workflow_sdk_world_vercel::{
    Config, PreparedResume, Start, VercelWorld, WorkerOptions, WriteError,
};

use super::callbacks::{guest_error, node};
use super::worker::{self, Callbacks, Registry};

pub(super) fn write_error(error: &WriteError) -> PyErr {
    Python::attach(|py| {
        py.import("workflow_sdk")
            .and_then(|module| module.getattr("VercelWriteError"))
            .and_then(|class| {
                class.call1((&error.run_id, &error.operation, error.code, error.status))
            })
            .map(PyErr::from_value)
            .unwrap_or_else(|e| e)
    })
}

#[pyclass(frozen)]
pub(super) struct VercelConnection(pub(super) VercelWorld);

#[pyclass]
struct VercelResume(PreparedResume);

#[pymethods]
impl VercelResume {
    fn send(&mut self, py: Python<'_>) -> PyResult<String> {
        py.detach(|| self.0.send()).map_err(guest_error)
    }
}

#[pymethods]
impl VercelConnection {
    #[new]
    #[pyo3(signature = (project_id,team_id,environment,token,api_url,trace_context,deployment_id=None))]
    fn new(
        project_id: String,
        team_id: String,
        environment: String,
        token: Option<String>,
        api_url: Option<String>,
        trace_context: HashMap<String, String>,
        deployment_id: Option<String>,
    ) -> PyResult<Self> {
        VercelWorld::new(Config {
            project_id,
            team_id,
            environment,
            token,
            api_url,
            trace_context,
        })
        .and_then(|world| match deployment_id {
            Some(id) => world.with_deployment(id),
            None => Ok(world),
        })
        .map(Self)
        .map_err(guest_error)
    }

    fn with_run_ahead(&self, step: &str, depth: usize) -> PyResult<Self> {
        self.0
            .clone()
            .with_run_ahead(step, depth)
            .map(Self)
            .map_err(guest_error)
    }

    fn with_turbo(&self, enabled: bool) -> Self {
        Self(self.0.clone().with_turbo(enabled))
    }

    fn start(
        &self,
        py: Python<'_>,
        workflow: &str,
        arguments: &Bound<'_, PyAny>,
        options: (&str, u32, &str, Option<&str>),
    ) -> PyResult<String> {
        let arguments = Payload::from_node(node(arguments, 0)?).map_err(guest_error)?;
        let (runtime, spec_version, region, namespace) = options;
        py.detach(|| {
            self.0.start(Start {
                workflow,
                arguments,
                runtime,
                spec_version,
                region,
                namespace,
            })
        })
        .map_err(guest_error)
    }

    fn wake_pending(&self, py: Python<'_>, id: &str) -> PyResult<()> {
        py.detach(|| self.0.wake_pending(id)).map_err(guest_error)
    }

    fn prepare_resume(
        &self,
        py: Python<'_>,
        token: &str,
        value: &Bound<'_, PyAny>,
        namespace: Option<&str>,
    ) -> PyResult<(String, String, VercelResume)> {
        let value = Payload::from_node(node(value, 0)?).map_err(guest_error)?;
        let resume = py
            .detach(|| self.0.prepare_resume(token, value, namespace))
            .map_err(guest_error)?;
        Ok((
            resume.run_id().into(),
            resume.resume_id().into(),
            VercelResume(resume),
        ))
    }

    fn work_once<'py>(
        &self,
        py: Python<'py>,
        registry: Registry,
        routing: (&str, Option<&str>, &str, u32),
        limits: (usize, usize),
        callbacks: Callbacks,
    ) -> PyResult<Option<Bound<'py, PyBytes>>> {
        let (region, namespace, consumer_group, visibility_timeout_seconds) = routing;
        worker::work_once(py, registry, limits, callbacks, |names, max_steps, host| {
            self.0.work_once(
                names,
                WorkerOptions {
                    region,
                    namespace,
                    consumer_group,
                    visibility_timeout_seconds,
                    max_steps,
                },
                host,
            )
        })
    }

    fn get_run(&self, py: Python<'_>, id: &str) -> PyResult<(String, String, String, u32, String)> {
        let run = py.detach(|| self.0.get_run(id)).map_err(guest_error)?;
        Ok((
            run.run_id,
            run.workflow_name,
            run.deployment_id,
            run.spec_version,
            run.status,
        ))
    }
}

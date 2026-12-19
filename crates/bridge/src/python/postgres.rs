//! A connection belongs to one Python call, not a global worker. Lend it
//! to each cold delivery without holding a mutex during guest callbacks.
use std::sync::Mutex;

use anyhow::{Context, Result};
use pyo3::{exceptions::PyValueError, prelude::*, types::PyBytes};
use workflow_sdk_payload::Payload;
use workflow_sdk_world_postgres::{PostgresWorld, PreparedResume, Start};

use super::{
    callbacks::{guest_error, node},
    worker::{self, Callbacks, Registry},
};

fn resolve(resolver: Option<Py<PyAny>>, id: &str) -> Result<Option<[u8; 32]>> {
    let Some(resolver) = resolver else {
        return Ok(None);
    };
    Python::attach(|py| {
        let key = resolver.call1(py, (id,))?;
        if key.is_none(py) {
            return Ok(None);
        }
        let raw = key
            .bind(py)
            .cast::<PyBytes>()
            .map_err(|_| PyValueError::new_err("expected bytes from key resolver"))?;
        Ok(Some(raw.as_bytes().try_into().map_err(|_| {
            PyValueError::new_err("expected a 32-byte run key")
        })?))
    })
}

#[pyclass(frozen)]
pub(super) struct PostgresConnection(Mutex<Option<PostgresWorld>>);

#[pyclass(frozen)]
struct PostgresResume(PreparedResume);

#[pymethods]
impl PostgresConnection {
    #[new]
    fn new(py: Python<'_>, url: &str, app: &str, deployment: Option<&str>) -> PyResult<Self> {
        let world = py
            .detach(|| PostgresWorld::connect(url, app, deployment))
            .map_err(guest_error)?;
        Ok(Self(Mutex::new(Some(world))))
    }

    fn close(&self, py: Python<'_>) {
        let world = self.0.lock().unwrap().take();
        py.detach(|| drop(world));
    }

    fn prepare_resume(
        &self,
        py: Python<'_>,
        token: &str,
        value: &Bound<'_, PyAny>,
        namespace: Option<&str>,
    ) -> PyResult<(String, String, PostgresResume)> {
        let value = Payload::from_node(node(value, 0)?).map_err(guest_error)?;
        let resume = py
            .detach(|| self.with_world(|world| world.prepare_resume(token, value, namespace)))
            .map_err(guest_error)?;
        Ok((
            resume.run_id().into(),
            resume.resume_id().into(),
            PostgresResume(resume),
        ))
    }

    fn send_resume(&self, py: Python<'_>, resume: &PostgresResume) -> PyResult<String> {
        py.detach(|| self.with_world(|world| world.send_resume(&resume.0)))
            .map_err(guest_error)
    }

    fn start(
        &self,
        py: Python<'_>,
        workflow: &str,
        arguments: &Bound<'_, PyAny>,
        options: (&str, u32, Option<&str>),
        resolver: Option<Py<PyAny>>,
    ) -> PyResult<String> {
        let arguments = Payload::from_node(node(arguments, 0)?).map_err(guest_error)?;
        let (runtime, spec_version, namespace) = options;
        py.detach(|| {
            self.with_world(|world| {
                world.start(
                    Start {
                        workflow,
                        arguments,
                        runtime,
                        spec_version,
                        namespace,
                    },
                    |id| resolve(resolver, id),
                )
            })
        })
        .map_err(guest_error)
    }

    fn work_once<'py>(
        &self,
        py: Python<'py>,
        registry: Registry,
        namespace: Option<&str>,
        limits: (usize, usize),
        callbacks: Callbacks,
        resolver: Option<Py<PyAny>>,
    ) -> PyResult<Option<Bound<'py, PyBytes>>> {
        worker::work_once(py, registry, limits, callbacks, |names, max_steps, host| {
            self.with_world(|world| {
                world.work_once(
                    names,
                    namespace,
                    max_steps,
                    |id| resolve(resolver, id),
                    host,
                )
            })
        })
    }
}

impl PostgresConnection {
    pub(super) fn with_world<T>(
        &self,
        run: impl FnOnce(&mut PostgresWorld) -> Result<T>,
    ) -> Result<T> {
        let mut world = self
            .0
            .lock()
            .unwrap()
            .take()
            .context("Postgres connection busy or closed")?;
        let result = run(&mut world)?;
        self.0.lock().unwrap().replace(world);
        Ok(result)
    }
}

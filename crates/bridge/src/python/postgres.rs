//! A connection belongs to one Python call, not a global worker. Lend it
//! to each cold delivery without holding a mutex during guest callbacks.
use std::sync::Mutex;

use anyhow::{Context, Result};
use pyo3::prelude::*;
use workflow_sdk_world_postgres::PostgresWorld;

use super::callbacks::guest_error;

#[pyclass(frozen)]
pub(super) struct PostgresConnection(Mutex<Option<PostgresWorld>>);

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

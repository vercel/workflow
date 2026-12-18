//! Keep the connection pool with the host. Network reads release the GIL.
use std::collections::HashMap;

use pyo3::prelude::*;
use workflow_sdk_world_vercel::{Config, VercelWorld};

use super::callbacks::guest_error;

#[pyclass(frozen)]
pub(super) struct VercelConnection(pub(super) VercelWorld);

#[pymethods]
impl VercelConnection {
    #[new]
    #[pyo3(signature = (project_id,team_id,environment,token,api_url,trace_context))]
    fn new(
        project_id: String,
        team_id: String,
        environment: String,
        token: Option<String>,
        api_url: Option<String>,
        trace_context: HashMap<String, String>,
    ) -> PyResult<Self> {
        VercelWorld::new(Config {
            project_id,
            team_id,
            environment,
            token,
            api_url,
            trace_context,
        })
        .map(Self)
        .map_err(guest_error)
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

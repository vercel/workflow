//! Read-only production replay. No World handle or commit route reaches
//! the guest, and the read transaction ends before Python starts running.
use pyo3::{exceptions::PyValueError, prelude::*, types::PyBytes};
use workflow_sdk_core::spec9::Progress;
use workflow_sdk_world_local::sdk;
#[cfg(all(feature = "postgres", not(feature = "vercel")))]
use workflow_sdk_world_postgres::Reader;
#[cfg(feature = "vercel")]
use workflow_sdk_world_vercel::Reader;

use super::Target;
use super::callbacks::{activate_sdk, guest_error, project};

#[pyfunction]
#[pyo3(signature = (directory, run_id, initialize, callback, through=None, key=None))]
pub(super) fn replay_local<'py>(
    py: Python<'py>,
    directory: Target,
    run_id: &str,
    initialize: &Bound<'py, PyAny>,
    callback: &Bound<'py, PyAny>,
    through: Option<u64>,
    key: Option<&[u8]>,
) -> PyResult<Bound<'py, PyBytes>> {
    let key = key
        .map(<&[u8; 32]>::try_from)
        .transpose()
        .map_err(|_| PyValueError::new_err("expected a 32-byte run key"))?;
    let mut replay = py
        .detach(|| match directory {
            Target::Local(path) => sdk::open(path, run_id, through, key),
            #[cfg(feature = "vercel")]
            Target::Vercel(client) => client.get().0.clone().replay(run_id, through, key),
            #[cfg(feature = "postgres")]
            Target::Postgres(db) => db
                .get()
                .with_world(|world| world.replay(run_id, through, key)),
        })
        .map_err(guest_error)?;
    let args = project(py, replay.arguments.node().map_err(guest_error)?)?;
    initialize.call1((&replay.workflow_name, args))?;
    let mut reply = None;
    loop {
        match replay
            .engine
            .advance_guest(reply, None)
            .map_err(|e| guest_error(e.into()))?
        {
            Progress::Activate {
                first_id,
                turn,
                rejected,
                hook_end: None,
                resource: None,
                ..
            } => {
                reply = Some(activate_sdk(py, callback, first_id, &turn, rejected)?);
            }
            Progress::Activate { .. } => {
                return Err(PyValueError::new_err("unsupported SDK activation"));
            }
            Progress::Verified(report) => {
                if replay
                    .expected_status
                    .is_some_and(|expected| expected != report.status)
                {
                    return Err(PyValueError::new_err(
                        "SDK run status disagrees with history",
                    ));
                }
                let mut bytes = Vec::new();
                crate::encode(
                    &mut bytes,
                    &(
                        replay.workflow_name,
                        replay.spec_version,
                        replay.seq,
                        report,
                    ),
                )
                .map_err(guest_error)?;
                return Ok(PyBytes::new(py, &bytes));
            }
        }
    }
}

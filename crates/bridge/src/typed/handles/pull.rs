//! Native pull transport. The guest stays on its calling thread and sees one
//! read-only batch of the same ValueViews used by the callback transport.
use anyhow::{Result, bail, ensure};
use workflow_sdk_core::{Action, Input, Record, Reply, Resolution};
use workflow_sdk_payload::Payload;

use super::{Engine, Scope, View, resolutions, words};
use crate::{input, output};

#[repr(C)]
pub(crate) struct Batch {
    first: u32,
    now: u64,
    count: usize,
    jobs: *const words::Resolution,
    view_count: usize,
    views: *const View,
    sink: *mut Reply,
    builder: *mut Scope<'static>,
}

pub(crate) struct Pull {
    // The immutable Arc-backed roots own all spans pointed at by views.
    // No pointers into the foreign caller's memory are retained.
    roots: Option<Vec<Resolution<Payload>>>,
    jobs: Vec<words::Resolution>,
    views: Vec<View>,
    reply: Reply,
    // Only used to build outgoing values. The borrowed reader used to
    // prepare the batch is dropped before returning to the caller.
    builder: Scope<'static>,
}

impl Default for Pull {
    fn default() -> Self {
        Self {
            roots: None,
            jobs: vec![],
            views: vec![],
            reply: Reply::default(),
            builder: Scope::new(&[]),
        }
    }
}

impl Pull {
    pub(crate) fn advance(
        &mut self,
        session: &mut Engine,
        bytes: Option<&[u8]>,
        opaque: bool,
        batch: &mut Batch,
    ) -> Result<Option<Vec<u8>>> {
        let message = bytes.map(|data| input(data, false)).transpose()?;
        self.advance_record(session, message, opaque, batch)?
            .map(|record| output(Action::Commit(record), false))
            .transpose()
    }

    pub(crate) fn advance_record(
        &mut self,
        session: &mut Engine,
        message: Option<Input<Payload>>,
        opaque: bool,
        batch: &mut Batch,
    ) -> Result<Option<Record<Payload>>> {
        let message = match message {
            Some(message) => {
                ensure!(self.roots.is_none(), "missing reply");
                ensure!(
                    matches!(message, Input::Deliver { .. } | Input::Resume { .. }),
                    "expected delivery"
                );
                message
            }
            None => {
                let roots = self
                    .roots
                    .take()
                    .ok_or_else(|| anyhow::anyhow!("missing activation"))?;
                self.views.clear();
                let reply = self
                    .builder
                    .resolve(std::mem::take(&mut self.reply), &roots)?;
                self.builder.sealed.clear();
                Input::Reply(reply)
            }
        };
        if matches!(session, Engine::New) {
            *session = Engine::Values(Default::default());
        }
        let Engine::Values(run) = session else {
            bail!("cannot mix payload modes")
        };
        match run.advance(message)? {
            Action::Commit(record) => Ok(Some(record)),
            Action::Activate { first_id, turn } => {
                ensure!(
                    turn.now_ms <= 9_007_199_254_740_991,
                    "clock outside exact number range"
                );
                resolutions(&turn.jobs, &mut self.jobs)?;
                if !opaque {
                    let mut reader = Scope::new(&turn.jobs);
                    // inspect appends children in breadth-first order. A job
                    // with no payload still occupies its positional root slot.
                    while self.views.len() < turn.jobs.len() + reader.parts.len() {
                        let index = self.views.len();
                        let view = if turn.jobs.get(index).is_some_and(|job| job.value.is_none()) {
                            View::default()
                        } else {
                            reader.inspect((index + 1).try_into()?)?
                        };
                        self.views.push(view);
                    }
                }
                self.roots = Some(turn.jobs);
                *batch = Batch {
                    first: first_id,
                    now: turn.now_ms,
                    count: self.jobs.len(),
                    jobs: if self.jobs.is_empty() {
                        std::ptr::null()
                    } else {
                        self.jobs.as_ptr()
                    },
                    view_count: self.views.len(),
                    views: if self.views.is_empty() {
                        std::ptr::null()
                    } else {
                        self.views.as_ptr()
                    },
                    sink: &mut self.reply,
                    builder: &mut self.builder,
                };
                Ok(None)
            }
        }
    }
}

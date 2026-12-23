//! The blocking native World runs on N-API workers. The calling thread
//! copies JS-owned bodies before scheduling I/O; no V8 handles cross into
//! a worker and no identity is shared between deliveries.
use napi::{
    Env, Error, Result, Task,
    bindgen_prelude::{AsyncTask, Buffer},
};
use napi_derive::napi;
use serde::Deserialize;
use serde_json::{Value, json};
use workflow_sdk_world_vercel::{StepFence, StepFrame, VercelWorld, handoff::Cursor};

#[napi]
pub struct VercelEvents {
    world: VercelWorld,
    deployment: String,
}

#[napi]
impl VercelEvents {
    #[napi(constructor)]
    pub fn new(
        project: String,
        environment: String,
        deployment: String,
        oidc: String,
        preview: Option<String>,
        socket_run: Option<String>,
    ) -> Result<Self> {
        let mut world = VercelWorld::for_function(&project, &environment, &deployment, &oidc, None)
            .map_err(|_| Error::from_reason("invalid Vercel Function identity"))?;
        if let Some(suffix) = preview {
            world = world
                .with_server_preview(&suffix)
                .map_err(|_| Error::from_reason("invalid server preview"))?;
        }
        if let Some(run) = socket_run {
            world = world
                .with_websocket(&run)
                .map_err(|_| Error::from_reason("invalid event socket scope"))?;
        }
        Ok(Self { world, deployment })
    }

    #[napi]
    pub fn lifecycle(
        &self,
        run: String,
        metadata: String,
        body: Buffer,
    ) -> Result<AsyncTask<Lifecycle>> {
        let metadata = serde_json::from_str(&metadata)
            .map_err(|_| Error::from_reason("invalid lifecycle metadata"))?;
        Ok(AsyncTask::new(Lifecycle {
            world: self.world.clone(),
            run,
            metadata,
            body: body.to_vec(),
        }))
    }

    #[napi]
    pub fn close(&self) -> AsyncTask<Close> {
        AsyncTask::new(Close(self.world.clone()))
    }

    #[napi]
    pub fn history(&self, run: String) -> AsyncTask<History> {
        AsyncTask::new(History(self.world.clone(), run))
    }

    #[napi]
    pub fn append(&self, request: String, bodies: Vec<Buffer>) -> Result<AsyncTask<Append>> {
        let input: Request =
            serde_json::from_str(&request).map_err(|_| Error::from_reason("invalid step group"))?;
        if input.items.len() != bodies.len()
            || bodies.is_empty()
            || bodies.len() > 64
            || bodies.iter().map(|b| b.len()).sum::<usize>() > 4 * 1024 * 1024
        {
            return Err(Error::from_reason("invalid step bodies"));
        }
        let fence = StepFence {
            run: input.run_id,
            name: input.workflow_name,
            version: input.spec_version,
            deployment: self.deployment.clone(),
            cursor: Cursor {
                seq: input.max_slot,
                seq_in_band: input.expected_seq_in_band,
            },
        };
        Ok(AsyncTask::new(Append {
            world: self.world.clone(),
            fence,
            items: input.items,
            bodies: bodies.iter().map(|b| b.to_vec()).collect(),
        }))
    }
}

pub struct Lifecycle {
    world: VercelWorld,
    run: String,
    metadata: Value,
    body: Vec<u8>,
}

impl Task for Lifecycle {
    type Output = String;
    type JsValue = String;

    fn compute(&mut self) -> Result<String> {
        let reply = self
            .world
            .append_lifecycle(&self.run, self.metadata.take(), &self.body)
            .map_err(|e| Error::from_reason(e.to_string()))?;
        Ok(reply.to_string())
    }

    fn resolve(&mut self, _: Env, output: String) -> Result<String> {
        Ok(output)
    }
}

pub struct Close(VercelWorld);

impl Task for Close {
    type Output = ();
    type JsValue = ();

    fn compute(&mut self) -> Result<()> {
        self.0.close_websocket();
        Ok(())
    }

    fn resolve(&mut self, _: Env, _: ()) -> Result<()> {
        Ok(())
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Request {
    run_id: String,
    workflow_name: String,
    spec_version: u32,
    max_slot: u64,
    expected_seq_in_band: u64,
    items: Vec<Value>,
}

pub struct Append {
    world: VercelWorld,
    fence: StepFence,
    items: Vec<Value>,
    bodies: Vec<Vec<u8>>,
}

impl Task for Append {
    type Output = String;
    type JsValue = String;

    fn compute(&mut self) -> Result<String> {
        let frames = self
            .items
            .drain(..)
            .zip(&self.bodies)
            .map(|(metadata, body)| StepFrame { metadata, body })
            .collect();
        let results = self
            .world
            .append_inline_steps(&self.fence, frames)
            .map_err(|e| Error::from_reason(e.to_string()))?;
        Ok(Value::Array(results).to_string())
    }

    fn resolve(&mut self, _: Env, output: String) -> Result<String> {
        Ok(output)
    }
}

pub struct History(VercelWorld, String);

#[napi(object)]
pub struct EventLog {
    pub metadata: String,
    pub bodies: Vec<Buffer>,
}

impl Task for History {
    type Output = (String, Vec<Vec<u8>>);
    type JsValue = EventLog;

    fn compute(&mut self) -> Result<Self::Output> {
        let (events, cursor) = self
            .0
            .event_log(&self.1)
            .map_err(|e| Error::from_reason(e.to_string()))?;
        let mut bodies = Vec::with_capacity(events.len());
        let events: Vec<_> = events.into_iter().map(|e| {
            bodies.push(e.frame.unwrap_or_default());
            json!({"runId": e.run_id, "eventId": e.event_id, "createdAt": e.created_at,
                "eventType": e.event_type, "correlationId": e.correlation_id, "specVersion": e.spec_version,
                "consumedThrough": e.consumed_through, "eventData": e.event_data})
        }).collect();
        Ok((
            json!({"events":events, "seq":cursor.seq, "seqInBand":cursor.seq_in_band}).to_string(),
            bodies,
        ))
    }

    fn resolve(&mut self, _: Env, (metadata, frames): Self::Output) -> Result<EventLog> {
        Ok(EventLog {
            metadata,
            bodies: frames.into_iter().map(Buffer::from).collect(),
        })
    }
}

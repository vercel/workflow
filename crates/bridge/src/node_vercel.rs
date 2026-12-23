//! The blocking native World runs on N-API workers. The calling thread
//! copies JS-owned bodies before scheduling I/O; no V8 handles cross into
//! a worker and no identity is shared between deliveries.
use napi::{
    Env, Error, JsValue, Result, Task,
    bindgen_prelude::{AsyncTask, Buffer, JsObjectValue},
};
use napi_derive::napi;
use serde::Deserialize;
use serde_json::{Value, json};
use workflow_sdk_world_vercel::{StepFence, StepFrame, VercelWorld, WriteError, handoff::Cursor};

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
    pub fn open(&self) -> AsyncTask<Open> {
        AsyncTask::new(Open(self.world.clone()))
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
    pub fn append(
        &self,
        request: String,
        bodies: Vec<Buffer>,
        measure: Option<bool>,
    ) -> Result<AsyncTask<Append>> {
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
            world: self
                .world
                .clone()
                .with_compact_step_receipts(input.omit_step_payload_echo),
            fence,
            items: input.items,
            bodies: bodies.iter().map(|b| b.to_vec()).collect(),
            measure: measure.unwrap_or(false),
        }))
    }
}

pub struct Lifecycle {
    world: VercelWorld,
    run: String,
    metadata: Value,
    body: Vec<u8>,
}

// Construct the JS error only on the calling thread. In particular, the
// SDK must distinguish a concurrent queue admission (409) from a failed
// start without parsing a message or replaying an ambiguous mutation.
fn resolve_write(env: Env, output: anyhow::Result<String>) -> Result<String> {
    let error = match output {
        Ok(value) => return Ok(value),
        Err(error) => error,
    };
    let Some(write) = error.downcast_ref::<WriteError>() else {
        return Err(Error::from_reason(error.to_string()));
    };
    let mut js = env.create_error(Error::from_reason(write.to_string()))?;
    js.set_named_property("name", "VercelWriteError")?;
    js.set_named_property("code", write.code)?;
    js.set_named_property("operation", write.operation.as_str())?;
    js.set_named_property("runId", write.run_id.as_str())?;
    if let Some(status) = write.status {
        js.set_named_property("status", u32::from(status))?;
    }
    if let Some(seconds) = write.retry_after_seconds {
        js.set_named_property("retryAfter", seconds)?;
    }
    Err(Error::from(js.to_unknown()))
}

impl Task for Lifecycle {
    type Output = anyhow::Result<String>;
    type JsValue = String;

    fn compute(&mut self) -> Result<Self::Output> {
        Ok(self
            .world
            .append_lifecycle(&self.run, self.metadata.take(), &self.body)
            .map(|reply| reply.to_string()))
    }

    fn resolve(&mut self, env: Env, output: Self::Output) -> Result<String> {
        resolve_write(env, output)
    }
}

pub struct Open(VercelWorld);

impl Task for Open {
    type Output = ();
    type JsValue = ();

    fn compute(&mut self) -> Result<()> {
        self.0
            .open_websocket()
            .map_err(|e| Error::from_reason(e.to_string()))
    }

    fn resolve(&mut self, _: Env, _: ()) -> Result<()> {
        Ok(())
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
    #[serde(default)]
    omit_step_payload_echo: bool,
    items: Vec<Value>,
}

pub struct Append {
    world: VercelWorld,
    fence: StepFence,
    items: Vec<Value>,
    bodies: Vec<Vec<u8>>,
    measure: bool,
}

impl Task for Append {
    type Output = anyhow::Result<String>;
    type JsValue = String;

    fn compute(&mut self) -> Result<Self::Output> {
        let frames = self
            .items
            .drain(..)
            .zip(&self.bodies)
            .map(|(metadata, body)| StepFrame { metadata, body })
            .collect();
        if self.measure {
            return Ok(self.world.measure_inline_steps(&self.fence, frames).map(|(results, t)| {
                json!({
                    "results":results, "requestBytes":t.request_bytes, "responseBytes":t.response_bytes,
                    "encodeUs":t.encode.as_micros(), "transportUs":t.transport.as_micros(),
                    "verifyUs":t.verify.as_micros(),
                }).to_string()
            }));
        }
        Ok(self
            .world
            .append_inline_steps(&self.fence, frames)
            .map(|results| Value::Array(results).to_string()))
    }

    fn resolve(&mut self, env: Env, output: Self::Output) -> Result<String> {
        resolve_write(env, output)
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

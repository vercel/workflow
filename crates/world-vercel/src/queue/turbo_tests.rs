//! A real held delivery against a server which refuses run_started. Only
//! the explicitly replay-safe body can overlap that request. No projection
//! may escape into storage, even if the workflow already returned.
use super::*;
use crate::{AdmissionTimings, Config};
use serde_json::json;
use std::{
    io::{BufRead, BufReader, Read, Write as _},
    net::TcpListener,
    sync::mpsc,
    time::{Duration, Instant},
};
use workflow_sdk_core::{Activation, Call, Reply, spec9::GuestReply};
use workflow_sdk_payload::Payload;
use workflow_sdk_world::{Document, handoff::StepOutcome};

struct Probe {
    step: &'static str,
    entered: mpsc::Sender<()>,
    bodies: u32,
    plan: Option<startup::Plan>,
}

impl Host for Probe {
    fn observe_start(&mut self, plan: startup::Plan) {
        assert!(self.plan.replace(plan).is_none());
    }

    fn initialize(&mut self, _: &str, _: &Payload) -> Result<()> {
        Ok(())
    }

    fn activate(
        &mut self,
        _: u32,
        turn: &Activation<Payload>,
        _: bool,
    ) -> Result<GuestReply<Payload>> {
        let mut reply = Reply::default();
        if turn.jobs.is_empty() {
            reply.calls.push(Call::Step {
                name: self.step.into(),
                input: Payload::new(json!([]))?,
            });
        } else {
            reply.result = Some(Payload::from(42));
        }
        Ok(GuestReply::Reply(reply))
    }

    fn execute(&mut self, _: &str, _: &str, _: u32, _: &Payload) -> Result<StepOutcome> {
        self.bodies += 1;
        self.entered.send(())?;
        Ok(StepOutcome::Completed(Payload::from(42)))
    }
}

fn refused(
    runtime: &str,
    turbo: Option<bool>,
    age: u64,
    step: &'static str,
    overlap: bool,
) -> Result<()> {
    let server = TcpListener::bind("127.0.0.1:0")?;
    let addr = server.local_addr()?;
    let world = VercelWorld::new(Config {
        api_url: Some(format!("http://{addr}")),
        project_id: "prj_test".into(),
        team_id: "team_test".into(),
        environment: "preview".into(),
        token: None,
        trace_context: Default::default(),
    })?
    .with_deployment("dpl_test".into())?;
    let world = if step == "unregistered" {
        world
    } else {
        world.with_run_ahead("safe", 10)?
    };
    let codec = SdkCodec::new(None);
    let future = chrono::DateTime::from_timestamp_millis(now()? as i64 + 60_000).unwrap();
    let ack = json!({"messageId":"message","hold":{"consumerGroup":"default","deliveryCount":1,
        "receiptHandle":"receipt","leaseExpiresAt":future.to_rfc3339()}});
    let creation = Document {
        event_type: "run_created".into(),
        run_id: format!("wrun_{}", ulid::Ulid::new()),
        event_id: format!("evnt_{:026}", 1),
        spec_version: 11,
        created_at: now()?,
        event_data: json!({"deploymentId":"dpl_test","workflowName":"example","executionContext":{"workflowVm":runtime,"quickjsClock":"delivery"}}),
        frame: Some(codec.encode(&Payload::new(json!([]))?, false)?),
        consumed_through: None,
        correlation_id: None,
    };
    let timings = AdmissionTimings {
        preparation: Duration::ZERO,
        creation: Duration::ZERO,
        enqueue: Duration::ZERO,
        sent: Instant::now() - Duration::from_secs(age),
    };
    let mut held = HeldStart::new(world, "default", &ack, creation, codec, timings)?;
    if let Some(enabled) = turbo {
        held = held.with_turbo(enabled);
    }
    let (entered, rx) = mpsc::channel();
    let mut host = Probe {
        step,
        entered,
        bodies: 0,
        plan: None,
    };
    std::thread::scope(|scope| -> Result<()> {
        let responder = scope.spawn(move || -> Result<()> {
            for index in 0..2 {
                let (mut stream, _) = server.accept()?;
                stream.set_read_timeout(Some(Duration::from_secs(5)))?;
                let mut reader = BufReader::new(&mut stream);
                let mut request = String::new();
                reader.read_line(&mut request)?;
                let mut length = 0;
                loop {
                    let mut line = String::new();
                    ensure!(reader.read_line(&mut line)? > 0, "truncated request");
                    if line == "\r\n" {
                        break;
                    }
                    if let Some(n) = line.to_lowercase().strip_prefix("content-length:") {
                        length = n.trim().parse()?;
                    }
                }
                reader.read_exact(&mut vec![0; length])?;
                let status = if index == 0 {
                    assert!(
                        request.starts_with("POST ") && request.contains("/events/run_started ")
                    );
                    if overlap {
                        rx.recv_timeout(Duration::from_secs(3))?;
                    }
                    "409 Conflict"
                } else {
                    assert!(request.starts_with("PATCH ") && request.contains("/lease/receipt "));
                    "200 OK"
                };
                write!(
                    stream,
                    "HTTP/1.1 {status}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
                )?;
            }
            Ok(())
        });
        let outcome = held.deliver(&mut host, 10);
        // Wake accept() if a regression returned before sending both
        // requests. The responder sees EOF and reports a missing request.
        drop(std::net::TcpStream::connect(addr));
        responder.join().unwrap()?;
        let error = outcome.err().context("unexpected success")?;
        assert_eq!(error.downcast_ref::<WriteError>().unwrap().code, "conflict");
        assert_eq!(host.bodies, u32::from(overlap));
        let plan = host.plan.unwrap();
        assert_eq!(
            plan.start == startup::Start::Overlap,
            age == 0 && turbo != Some(false)
        );
        if step == "unregistered" {
            assert!(!plan.optimistic);
        }
        Ok(())
    })
}

#[test]
fn refused_held_start_never_commits_a_projected_result() -> Result<()> {
    for runtime in ["rust", "go", "python", "node", "quickjs"] {
        refused(runtime, None, 0, "safe", true)?;
    }
    refused("rust", Some(true), 0, "safe", true)?;
    refused("rust", Some(false), 0, "safe", false)?;
    refused("rust", None, 16, "safe", false)?;
    refused("rust", None, 0, "other", false)?;
    refused("python", None, 0, "unregistered", false)
}

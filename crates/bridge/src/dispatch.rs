//! The portable queue planner receives metadata only. Serialized arguments,
//! queue handles and callback lifetimes belong to the host.
use super::{decode, encode};
use anyhow::{Result, ensure};
use workflow_sdk_core::spec9::dispatch::{self as d, timers as t};
use workflow_sdk_core::spec9::{ahead as a, startup, writer::Key};

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase", rename_all_fields = "camelCase")]
enum Input {
    Startup(startup::Delivery),
    Inline(startup::Boundary),
    Boundary {
        hooks: Vec<a::Hook>,
        external: usize,
        wait_due: bool,
        marked: bool,
    },
    Hazard {
        key: Key,
        own: bool,
        sensitive: bool,
        self_step: bool,
    },
    Admit {
        key: Key,
        sensitive: bool,
    },
    Placement {
        predicted: u64,
        held: u64,
        unconfirmed: Vec<u64>,
    },
    Fold(Vec<(Key, Option<Key>)>),
    Outcome {
        written_ahead: bool,
        unconfirmed: bool,
        slot_held: bool,
    },
    MovedDown(Vec<(u64, u64)>),
    Chunks(Vec<u64>),
    Create {
        calls: Vec<d::Call>,
        inline_slots: usize,
    },
    Steps(Vec<d::Row>),
    OpenSteps {
        after: Option<usize>,
        rows: Vec<d::Row>,
    },
    Gate {
        delivery_count: Option<u32>,
        recovery: bool,
    },
    Resend {
        rows: Vec<d::Row>,
        delivery_count: Option<u32>,
        recovery: bool,
        now: u64,
    },
    Dispatch(d::Message),
    Initial {
        delivery_count: Option<u32>,
        step_attempt: Option<u32>,
        step_resent: bool,
    },
    Delivery {
        rows: Vec<d::Row>,
        id: String,
        max_retries: u32,
        now: u64,
    },
    Stalled {
        rows: Vec<d::Row>,
        id: String,
        window: u64,
        now: u64,
    },
    Retention(u32),
    Expired {
        created_at: Option<u64>,
        retention: u32,
        retry_at: u64,
    },
    Owners {
        waits: Vec<t::Wait>,
        message: String,
        completed: Vec<String>,
        timer_for: Option<String>,
        redelivery: bool,
    },
    Arm {
        waits: Vec<t::Wait>,
        message: String,
        timer_for: Option<String>,
    },
    Before {
        waits: Vec<t::Wait>,
        completing: Vec<String>,
    },
    Reserve(Vec<String>),
    Release(String),
    Timer(t::Timer),
}

#[derive(Default)]
pub(super) struct Session {
    claims: t::Claims,
    steps: d::StepIndex,
}

pub(super) fn exchange(session: &mut Session, bytes: &[u8]) -> Result<Vec<u8>> {
    let (version, input): (u8, Input) = decode(bytes)?;
    ensure!(version == 1, "invalid dispatch version");
    let mut frame = Vec::with_capacity(64);
    frame.push(b'Q');
    match input {
        Input::Startup(delivery) => encode(&mut frame, &startup::plan(delivery)),
        Input::Inline(boundary) => encode(&mut frame, &startup::inline(boundary)),
        Input::Boundary {
            hooks,
            external,
            wait_due,
            marked,
        } => encode(&mut frame, &a::boundary(hooks, external, wait_due, marked)),
        Input::Hazard {
            key,
            own,
            sensitive,
            self_step,
        } => encode(&mut frame, &a::hazard(&key, own, sensitive, self_step)),
        Input::Admit { key, sensitive } => encode(&mut frame, &a::admits(&key, sensitive)),
        Input::Placement {
            predicted,
            held,
            unconfirmed,
        } => encode(
            &mut frame,
            &a::placement(predicted, held, &unconfirmed).map_err(anyhow::Error::msg)?,
        ),
        Input::Fold(events) => encode(&mut frame, &a::fold_read(&events)),
        Input::Outcome {
            written_ahead,
            unconfirmed,
            slot_held,
        } => encode(
            &mut frame,
            &a::outcome(written_ahead, unconfirmed, slot_held),
        ),
        Input::MovedDown(aliases) => encode(&mut frame, &a::moved_down(&aliases)),
        Input::Chunks(bytes) => encode(
            &mut frame,
            &workflow_sdk_core::spec9::writer::batch::chunks(bytes),
        ),
        Input::Create {
            calls,
            inline_slots,
        } => encode(&mut frame, &d::creations(&calls, inline_slots)),
        Input::Steps(rows) => encode(&mut frame, &d::steps(&rows)),
        Input::OpenSteps { after, rows } => {
            let open = session
                .steps
                .update(after, rows)
                .map_err(anyhow::Error::msg)?;
            encode(&mut frame, &open.collect::<Vec<_>>())
        }
        Input::Gate {
            delivery_count,
            recovery,
        } => encode(&mut frame, &d::passes_resend_gate(delivery_count, recovery)),
        Input::Resend {
            rows,
            delivery_count,
            recovery,
            now,
        } => encode(
            &mut frame,
            &d::resends(&rows, delivery_count, recovery, now),
        ),
        Input::Dispatch(message) => encode(&mut frame, &d::dispatch(message)),
        Input::Initial {
            delivery_count,
            step_attempt,
            step_resent,
        } => encode(
            &mut frame,
            &d::initial(delivery_count, step_attempt, step_resent),
        ),
        Input::Delivery {
            rows,
            id,
            max_retries,
            now,
        } => encode(&mut frame, &d::delivery(&rows, &id, max_retries, now)),
        Input::Stalled {
            rows,
            id,
            window,
            now,
        } => encode(&mut frame, &d::stalled(&rows, &id, now, window)),
        Input::Retention(max) => encode(&mut frame, &d::retention_seconds(max)),
        Input::Expired {
            created_at,
            retention,
            retry_at,
        } => encode(
            &mut frame,
            &d::retry_outlives_message(created_at, retention, retry_at),
        ),
        Input::Owners {
            waits,
            message,
            completed,
            timer_for,
            redelivery,
        } => encode(
            &mut frame,
            &t::owned_waits(
                &waits,
                &message,
                &completed,
                timer_for.as_deref(),
                redelivery,
            ),
        ),
        Input::Arm {
            waits,
            message,
            timer_for,
        } => encode(&mut frame, &t::arm(&waits, &message, timer_for.as_deref())),
        Input::Before { waits, completing } => {
            encode(&mut frame, &t::before_completion(&waits, &completing))
        }
        Input::Reserve(ids) => encode(&mut frame, &session.claims.reserve(ids)),
        Input::Release(id) => encode(&mut frame, &session.claims.release(&id)),
        Input::Timer(timer) => encode(&mut frame, &timer.plan().map_err(anyhow::Error::msg)?),
    }?;
    Ok(frame)
}

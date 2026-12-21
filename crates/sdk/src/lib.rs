//! Native Rust adapter. The host owns the log and step bodies; the guest runs a
//! single root future composed of SDK operations and deterministic combinators.

use futures_channel::oneshot;
use std::{
    cell::RefCell,
    collections::HashMap,
    pin::Pin,
    rc::Rc,
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
    },
    task::{Context, Poll, Wake, Waker},
};
use workflow_sdk_core::{Action, Activation, Call, Engine, Input, Reply, RetryingStep};
pub use workflow_sdk_core::{Effect, Error, Job, Record, Terminal, Turn};
pub use workflow_sdk_payload::Payload;

#[derive(Default)]
struct State<P> {
    now_ms: u64,
    first_id: u32,
    calls: Vec<Call<P>>,
    waiting: HashMap<u32, oneshot::Sender<P>>,
}

pub struct Workflow<P = i32>(Rc<RefCell<State<P>>>);

impl<P> Workflow<P> {
    pub fn now_ms(&self) -> u64 {
        self.0.borrow().now_ms
    }

    pub async fn step(&self, name: &str, input: P) -> P {
        self.call(Call::Step {
            name: name.into(),
            input,
        })
        .await
    }

    pub async fn sleep(&self, delay_ms: u64) {
        self.call(Call::Sleep { delay_ms }).await;
    }

    pub async fn hook(&self, token: &str) -> P {
        self.call(Call::Hook {
            token: token.into(),
        })
        .await
    }

    pub async fn retrying_step(&self, name: &str, input: P, max_retries: u32, delay_ms: u64) -> P {
        self.call(Call::RetryingStep(RetryingStep {
            name: name.into(),
            input,
            max_retries,
            delay_ms,
        }))
        .await
    }

    async fn call(&self, call: Call<P>) -> P {
        let (send, receive) = oneshot::channel();
        {
            let mut guest = self.0.borrow_mut();
            let id = guest.first_id + guest.calls.len() as u32;
            guest.waiting.insert(id, send);
            guest.calls.push(call);
        }
        receive
            .await
            .expect("session owns the sender until resolution")
    }
}

struct Ready(AtomicBool);

impl Wake for Ready {
    fn wake(self: Arc<Self>) {
        self.wake_by_ref();
    }

    fn wake_by_ref(self: &Arc<Self>) {
        self.0.store(true, Ordering::Relaxed);
    }
}

pub struct Session<F, P = i32> {
    engine: Engine<P>,
    guest: Guest<F, P>,
}

/// A workflow future and its waiters when the caller owns the engine.
/// Deliver only validated activations from the same run, in order.
pub struct Guest<F, P = i32> {
    state: Rc<RefCell<State<P>>>,
    root: Pin<Box<F>>,
    ready: Arc<Ready>,
}

impl<P: Clone + Default + Eq, F: Future<Output = P>> Session<F, P> {
    pub fn new(workflow: impl FnOnce(Workflow<P>) -> F) -> Self {
        Self {
            engine: Engine::default(),
            guest: Guest::new(workflow),
        }
    }

    /// Pass history on a cold session only. The host must persist the returned
    /// record before acting on its effects; discard the session on commit failure.
    pub fn deliver(&mut self, history: Vec<Record<P>>, turn: Turn<P>) -> Result<Record<P>, Error> {
        let mut input = Input::Deliver { history, turn };
        loop {
            match self.engine.advance(input)? {
                Action::Commit(record) => return Ok(record),
                Action::Activate { first_id, turn } => {
                    input = Input::Reply(self.guest.activate(first_id, turn));
                }
            }
        }
    }
}

impl<P: Default, F: Future<Output = P>> Guest<F, P> {
    pub fn new(workflow: impl FnOnce(Workflow<P>) -> F) -> Self {
        let state = Rc::new(RefCell::new(State::default()));
        Self {
            root: Box::pin(workflow(Workflow(state.clone()))),
            state,
            ready: Arc::new(Ready(AtomicBool::new(false))),
        }
    }

    pub fn activate(&mut self, first_id: u32, turn: Activation<P>) -> Reply<P> {
        {
            let mut guest = self.state.borrow_mut();
            guest.first_id = first_id;
            guest.now_ms = turn.now_ms;
            for job in turn.jobs {
                // A dropped receiver no longer observes its result.
                let _ = guest
                    .waiting
                    .remove(&job.id)
                    .expect("validated operation")
                    .send(job.value.unwrap_or_default());
            }
        }
        // Apply the whole turn before polling, including synchronous self-wakes.
        let waker = Waker::from(self.ready.clone());
        let mut cx = Context::from_waker(&waker);
        let result = loop {
            self.ready.0.store(false, Ordering::Relaxed);
            match self.root.as_mut().poll(&mut cx) {
                Poll::Ready(value) => break Some(value),
                Poll::Pending if self.ready.0.load(Ordering::Relaxed) => continue,
                Poll::Pending => break None,
            }
        };
        Reply {
            calls: std::mem::take(&mut self.state.borrow_mut().calls),
            result,
        }
    }
}

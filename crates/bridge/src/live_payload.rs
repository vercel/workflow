//! Live binding only. The host keeps an encoded snapshot to materialize
//! returned references. Replay always compares validated Rust payloads.
use super::{decode, encode, guest_response, progress};
use anyhow::{Context, Result, bail, ensure};
use std::sync::Arc;
use workflow_sdk_core::{
    Call, Reply,
    spec9::{Event, History, Kind, Progress, live},
};
use workflow_sdk_payload::{MAX_DEPTH, Node, Payload, devalue};

// Bound both the number of retained roots and their binding wire bytes.
// Larger values still use the ordinary inline protocol.
const MAX_ROOTS: usize = 32;
const MAX_WIRE: usize = 4 * 1024 * 1024;

#[derive(Clone, Default, serde::Deserialize, serde::Serialize)]
#[serde(transparent)]
struct Value {
    wire: Payload,
    #[serde(skip)]
    resident: Option<Arc<Payload>>,
}

impl Value {
    // A token can select a binary leaf in a previously registered tree.
    // Positions count array elements or map values in binding insertion
    // order. The path is checked on import, before replay sees this value.
    fn logical(&self) -> Result<&Node> {
        let Some(root) = &self.resident else {
            return self.wire.node();
        };
        let path = &self.wire.bytes()?[12..];
        let mut node = root.node()?;
        for index in path.chunks_exact(4) {
            let i = u32::from_be_bytes(index.try_into()?) as usize;
            node = match node {
                Node::Array(values) => values.get(i),
                Node::Object(values) => values.get_index(i).map(|(_, value)| value),
                _ => None,
            }
            .context("invalid live payload path")?;
        }
        ensure!(
            path.is_empty() || matches!(node, Node::Bytes(_)),
            "expected live binary leaf"
        );
        Ok(node)
    }
}

impl PartialEq for Value {
    fn eq(&self, other: &Self) -> bool {
        if self.resident.is_none() && other.resident.is_none() {
            return self.wire == other.wire;
        }
        // Both the root and its selector are immutable after binding.
        self.logical().expect("validated live value")
            == other.logical().expect("validated live value")
    }
}
impl Eq for Value {}

#[derive(Default)]
struct Roots {
    namespace: Option<[u8; 4]>,
    values: Vec<Arc<Payload>>,
    bytes: usize,
}

impl Roots {
    // LB v1 registers one binding snapshot. LB v2 additionally returns
    // its durable encoding, so a new result crosses into Rust only once.
    // Publish the slot only after encoding succeeds.
    fn register(&mut self, data: &[u8]) -> Result<Vec<u8>> {
        let [version @ (1 | 2), rest @ ..] = data else {
            bail!("unsupported live payload version")
        };
        let (namespace, body) = rest.split_first_chunk::<4>().context("missing namespace")?;
        let (role, encoded) = match (version, body) {
            (1, bytes) => (None, bytes),
            (2, [role @ 0..=1, bytes @ ..]) => (Some(*role), bytes),
            _ => bail!("invalid live registration header"),
        };
        ensure!(
            encoded.len() <= MAX_WIRE - self.bytes,
            "live payload table full"
        );
        let value: Payload = match decode(encoded) {
            Ok(value) => value,
            Err(_) if role.is_some() => return Ok(vec![b'U']),
            Err(error) => return Err(error),
        };
        let Some(role) = role else {
            return self.insert(namespace, encoded.len(), value);
        };
        let frame = if role == 1 {
            devalue::encode_invocation(&value)
        } else {
            devalue::encode_live(&value)
        };
        let Ok(frame) = frame else {
            return Ok(vec![b'U']);
        };
        let mut out = self.insert(namespace, encoded.len(), value)?;
        out.extend(frame);
        Ok(out)
    }

    fn insert(&mut self, namespace: &[u8; 4], length: usize, value: Payload) -> Result<Vec<u8>> {
        ensure!(
            self.namespace.is_none_or(|n| n == *namespace),
            "wrong live payload namespace"
        );
        ensure!(
            self.values.len() < MAX_ROOTS && length <= MAX_WIRE - self.bytes,
            "live payload table full"
        );
        value.node()?; // Never register another reference, or any opaque frame.
        self.namespace = Some(*namespace);
        self.bytes += length;
        self.values.push(Arc::new(value));
        let mut out = b"Bref1".to_vec();
        out.extend(namespace);
        out.extend((self.values.len() as u32).to_be_bytes());
        Ok(out)
    }

    // LU is requested only between materializing an activation and
    // importing the next guest reply. A buffered event, pending operation
    // or hook can still need an old token. The session exclusively owns
    // these Arcs, so checking for outstanding Values needs no guest census.
    fn rotate(&mut self, data: &[u8]) -> Result<Vec<u8>> {
        let [1, rest @ ..] = data else {
            bail!("invalid live rotation version")
        };
        let (current, next) = rest.split_first_chunk::<4>().context("missing namespace")?;
        let next: [u8; 4] = next.try_into()?;
        ensure!(
            self.namespace == Some(*current) && next > *current,
            "invalid live namespace rotation"
        );
        if self
            .values
            .iter()
            .any(|value| Arc::strong_count(value) != 1)
        {
            return Ok(vec![b'U']);
        }
        self.values.clear();
        self.bytes = 0;
        self.namespace = Some(next);
        Ok(vec![b'B'])
    }

    // Before LS the decoded workflow argument list can also be the first
    // registered root. The host needs its binding snapshot for the guest.
    fn initial(&mut self, data: &[u8]) -> Result<Vec<u8>> {
        let [1, rest @ ..] = data else {
            bail!("unsupported live input version")
        };
        let (namespace, frame) = rest.split_first_chunk::<4>().context("missing namespace")?;
        let Ok(value) = devalue::decode_live(frame, false) else {
            return Ok(vec![b'U']);
        };
        let mut snapshot = Vec::new();
        encode(&mut snapshot, value.node()?)?;
        let mut response = if snapshot.len() <= MAX_WIRE && has_binary(value.node()?) {
            self.insert(namespace, snapshot.len(), value)?
        } else {
            vec![b'V']
        };
        response.extend(snapshot);
        Ok(response)
    }

    fn serialize(&self, data: &[u8]) -> Result<Vec<u8>> {
        let [1, role @ 0..=1, token @ ..] = data else {
            bail!("invalid live serialization header")
        };
        let mut value = Value {
            wire: Payload::frame(token.to_vec())?,
            resident: None,
        };
        self.bind(&mut value)?;
        let root = value.resident.as_ref().context("missing live payload")?;
        let frame = match (*role, value.logical()?) {
            (0, Node::Bytes(bytes)) => devalue::encode_bytes(bytes, false)?,
            (0, _) => devalue::encode_live(root)?,
            (1, Node::Array(_)) => devalue::encode_invocation(root)?,
            _ => bail!("expected argument list"),
        };
        let mut out = Vec::with_capacity(frame.len() + 1);
        out.push(b'V');
        out.extend(frame);
        Ok(out)
    }

    fn bind(&self, value: &mut Value) -> Result<()> {
        if value.wire.node().is_ok() {
            return Ok(());
        }
        let bytes = value.wire.bytes()?;
        ensure!(
            (12..=12 + MAX_DEPTH * 4).contains(&bytes.len())
                && bytes.len() % 4 == 0
                && bytes.starts_with(b"ref1"),
            "invalid live payload reference"
        );
        ensure!(
            Some(&bytes[4..8]) == self.namespace.as_ref().map(|n| n.as_slice()),
            "unknown live payload namespace"
        );
        let id = u32::from_be_bytes(bytes[8..12].try_into()?);
        let index = id.checked_sub(1).context("invalid live payload slot")?;
        value.resident = Some(
            self.values
                .get(index as usize)
                .context("unknown live payload slot")?
                .clone(),
        );
        value.logical()?;
        Ok(())
    }

    // Bind every payload slot before the engine can consume or buffer it,
    // including ignored race losers and both sides of speculative repairs.
    fn events(&self, events: &mut [Event<Value>]) -> Result<()> {
        for event in events {
            let slot = match &mut event.kind {
                Kind::RunCompleted { output } => output,
                Kind::StepCreated { input, .. }
                | Kind::StepStarted {
                    input: Some(input), ..
                } => input,
                Kind::StepCompleted { result, .. } => result,
                Kind::StepFailed { error, .. } | Kind::RunFailed { error } => error,
                Kind::HookReceived { payload, .. } => payload,
                Kind::AttrSet { changes, .. } => changes,
                Kind::RunCreated { .. }
                | Kind::RunStarted
                | Kind::RunCancelled
                | Kind::StepStarted { input: None, .. }
                | Kind::StepRetrying { .. }
                | Kind::HookCreated { .. }
                | Kind::HookConflict { .. }
                | Kind::HookDisposed { .. }
                | Kind::WaitCreated { .. }
                | Kind::WaitCompleted { .. }
                | Kind::RateCreated { .. }
                | Kind::RateAcquired { .. }
                | Kind::RateFailed { .. }
                | Kind::LockCreated { .. }
                | Kind::LockAcquired { .. }
                | Kind::LockFailed { .. }
                | Kind::LockReleased { .. }
                | Kind::Noop => continue,
            };
            self.bind(slot)?;
        }
        Ok(())
    }

    fn reply(&self, reply: &mut Reply<Value>) -> Result<()> {
        for call in &mut reply.calls {
            match call {
                Call::Step { input, .. } => self.bind(input)?,
                Call::RetryingStep(step) => self.bind(&mut step.input)?,
                Call::SetAttributes { changes, .. } => self.bind(changes)?,
                Call::Sleep { .. } | Call::Hook { .. } | Call::Resource(_) => {}
            }
        }
        if let Some(result) = &mut reply.result {
            self.bind(result)?;
        }
        Ok(())
    }
}

fn has_binary(node: &Node) -> bool {
    match node {
        Node::Bytes(bytes) => bytes.len() >= 4096,
        Node::Array(items) => items.iter().any(has_binary),
        Node::Object(fields) => fields.values().any(has_binary),
        _ => false,
    }
}

#[derive(Default)]
pub(super) struct Session {
    roots: Roots,
    run: Option<live::Session<Value>>,
    closed: bool,
}

impl Session {
    pub(super) fn advance(&mut self, data: &[u8]) -> Result<Vec<u8>> {
        ensure!(!self.closed, "closed simulator session");
        let result = self.apply(data);
        if self.closed || result.is_err() {
            self.closed = true;
            self.run = None;
            self.roots = Roots::default();
        }
        result
    }

    fn apply(&mut self, data: &[u8]) -> Result<Vec<u8>> {
        let (message, origin) = match data {
            [b'B', data @ ..] => return self.roots.register(data),
            [b'U', data @ ..] if self.run.is_some() => return self.roots.rotate(data),
            [b'I', data @ ..] if self.run.is_none() && self.roots.values.is_empty() => {
                return self.roots.initial(data);
            }
            [b'X', data @ ..] => return self.roots.serialize(data),
            [b'S', data @ ..] if self.run.is_none() => {
                let (version, now, mut history): (u8, u64, History<Value>) = decode(data)?;
                ensure!(version == 2, "unsupported simulator version");
                self.roots.events(&mut history.events)?;
                self.run = Some(live::Session::new(history)?);
                (live::Input::Start, Some(now))
            }
            [b'G', data @ ..] => {
                let mut response = guest_response(data)?;
                self.roots.reply(&mut response.reply)?;
                let mut hooks = response.hooks.context("missing hook subscriptions")?;
                for (_, value) in hooks.metadata.iter_mut().chain(&mut hooks.aborts) {
                    self.roots.bind(value)?;
                }
                (live::Input::Reply(response.reply, hooks), None)
            }
            [b'A', data @ ..] => {
                let (version, now, after, mut events): (u8, u64, u64, Vec<Event<Value>>) =
                    decode(data)?;
                ensure!(version == 2, "unsupported simulator version");
                self.roots.events(&mut events)?;
                (live::Input::Append { after, events }, Some(now))
            }
            [b'R', data @ ..] => {
                let (version, now, mut repair): (u8, u64, live::Repair<Value>) = decode(data)?;
                ensure!(version == 2, "unsupported repair version");
                self.roots.events(&mut repair.previous)?;
                self.roots.events(&mut repair.corrected)?;
                (live::Input::Repair(repair), Some(now))
            }
            _ => bail!("invalid simulator frame"),
        };
        let session = self.run.as_mut().context("expected simulator start")?;
        let step = match origin {
            Some(now) => session.advance_at(message, now)?,
            None => session.advance(message)?,
        };
        self.closed = matches!(
            step,
            Progress::Verified(
                live::Decision::Complete { .. }
                    | live::Decision::Fail { .. }
                    | live::Decision::Replay
                    | live::Decision::RequiresSpec(_)
            )
        );
        progress(step, b'D')
    }
}

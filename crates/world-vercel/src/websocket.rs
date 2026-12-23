//! Direct Vercel v1 event channel. Only the in-band writer orders decisions.
//! There is one outstanding frame per socket and never a replay on failure.
use std::{
    io::{self, Read, Write},
    net::{TcpStream, ToSocketAddrs},
    sync::{
        Arc, Mutex, OnceLock,
        mpsc::{self, Receiver, TryRecvError},
    },
    time::{Duration, Instant},
};

use anyhow::{Context, Result, bail, ensure};
use minicbor::{Decoder, Encoder};
use rustls::{ClientConfig, ClientConnection, RootCertStore, StreamOwned};
use tungstenite::{
    Message, WebSocket,
    client::{IntoClientRequest, client_with_config},
    protocol::{CloseFrame, WebSocketConfig, frame::coding::CloseCode},
};
use ureq::{
    Body,
    http::{HeaderMap, Response},
};
use url::Url;
use workflow_sdk_world::cbor;

use crate::frames::MAX_METADATA;

const MAX_MESSAGE: usize = 12 * 1024 * 1024;
const TIMEOUT: Duration = Duration::from_secs(60);
type Socket = WebSocket<StreamOwned<ClientConnection, TimedStream>>;

// A trickle of partial frames must not extend the deadline. Reset it once
// per request and bound each underlying blocking TLS read/write by it.
struct TimedStream {
    tcp: TcpStream,
    deadline: Instant,
}

impl TimedStream {
    fn timeout(&self) -> io::Result<Duration> {
        self.deadline
            .checked_duration_since(Instant::now())
            .filter(|d| !d.is_zero())
            .ok_or(io::ErrorKind::TimedOut.into())
    }
}

impl Read for TimedStream {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        self.tcp.set_read_timeout(Some(self.timeout()?))?;
        self.tcp.read(buf)
    }
}

impl Write for TimedStream {
    fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
        self.tcp.set_write_timeout(Some(self.timeout()?))?;
        self.tcp.write(buf)
    }
    fn flush(&mut self) -> io::Result<()> {
        self.tcp.flush()
    }
}

fn close(mut socket: Socket) {
    socket.get_mut().sock.deadline = Instant::now() + Duration::from_secs(1);
    let _ = socket.close(Some(CloseFrame {
        code: CloseCode::Normal,
        reason: "delivery ended".into(),
    }));
}

pub(super) struct Channel {
    run: String,
    state: Mutex<State>,
}

#[derive(Default)]
struct State {
    socket: Option<Socket>,
    opening: Option<Receiver<Socket>>,
    started_over_http: bool,
    last_id: u32,
    closed: bool,
}

impl Channel {
    pub fn new(run: &str) -> Self {
        Self {
            run: run.into(),
            state: Mutex::default(),
        }
    }

    pub fn run(&self) -> &str {
        &self.run
    }

    pub fn open(&self, url: &Url, headers: HeaderMap) -> Result<()> {
        self.open_with(|| connect(url, headers, Instant::now() + TIMEOUT))
    }

    // The caller supplies the worker. Publish the pending upgrade before
    // doing I/O, then hand off the socket without needing the writer lock.
    // Dropping the sender on failure retires the attempt for every clone.
    fn open_with(&self, upgrade: impl FnOnce() -> Result<Socket>) -> Result<()> {
        let (send, receive) = mpsc::sync_channel(1);
        {
            let mut state = self
                .state
                .lock()
                .map_err(|_| anyhow::anyhow!("channel failed"))?;
            ensure!(!state.closed, "event channel closed");
            if state.socket.is_some() {
                return Ok(());
            }
            ensure!(state.opening.is_none(), "event upgrade already requested");
            state.opening = Some(receive);
        }
        if let Err(err) = send.send(upgrade()?) {
            close(err.0);
            bail!("delivery ended during upgrade");
        }
        Ok(())
    }

    pub fn send(
        &self,
        run: &str,
        url: &Url,
        headers: impl FnOnce() -> Result<HeaderMap>,
        op: &str,
        frame: &[u8],
        http_start: impl FnOnce() -> Result<Response<Body>>,
    ) -> Result<Response<Body>> {
        ensure!(run == self.run, "wrong WebSocket run");
        let mut state = self
            .state
            .lock()
            .map_err(|_| anyhow::anyhow!("channel failed"))?;
        ensure!(!state.closed, "event channel closed");
        let deadline = Instant::now() + TIMEOUT;
        if let Some(opening) = state.opening.take() {
            state.closed = true;
            // Only the first start can bypass an unfinished handshake.
            // Once either transport is selected, a failure is final.
            let socket = match opening.try_recv() {
                Ok(socket) => socket,
                Err(TryRecvError::Empty)
                    if op == "run_started" && !state.started_over_http && state.last_id == 0 =>
                {
                    state.started_over_http = true;
                    state.opening = Some(opening);
                    let reply = http_start()?;
                    state.closed = false;
                    return Ok(reply);
                }
                Err(TryRecvError::Empty) => opening
                    .recv_timeout(remaining(deadline)?)
                    .context("event upgrade unavailable")?,
                Err(TryRecvError::Disconnected) => bail!("event upgrade failed"),
            };
            state.socket = Some(socket);
            state.closed = false;
        }
        let id = state
            .last_id
            .checked_add(1)
            .context("exhausted request ids")?;
        let message = request(id, op == "batch", frame)?;
        state.last_id = id;
        // Take the connection out until a matching answer arrives. Even a
        // partial send or a malformed reply retires it, including for clones.
        state.closed = true;
        let mut socket = match state.socket.take() {
            Some(socket) => socket,
            None => connect(url, headers()?, deadline)?,
        };
        socket.get_mut().sock.deadline = deadline;
        let (reply, drain) = exchange(&mut socket, id, message, deadline)?;
        if drain {
            close(socket);
        } else {
            state.socket = Some(socket);
            state.closed = false;
        }
        Ok(reply)
    }

    pub fn close(&self) {
        if let Ok(mut state) = self.state.lock() {
            state.closed = true;
            if let Some(opening) = state.opening.take()
                && let Ok(socket) = opening.try_recv()
            {
                close(socket);
            }
            if let Some(socket) = state.socket.take() {
                close(socket);
            }
        }
    }
}

fn remaining(deadline: Instant) -> Result<Duration> {
    deadline
        .checked_duration_since(Instant::now())
        .filter(|d| !d.is_zero())
        .context("event channel timed out")
}

fn connect(url: &Url, headers: HeaderMap, deadline: Instant) -> Result<Socket> {
    ensure!(url.scheme() == "https", "expected a secure event service");
    let host = url.host_str().context("missing event service")?;
    let port = url.port_or_known_default().context("missing port")?;
    let mut tcp = None;
    for address in (host, port).to_socket_addrs()? {
        if let Ok(stream) =
            TcpStream::connect_timeout(&address, remaining(deadline)?.min(Duration::from_secs(5)))
        {
            tcp = Some(stream);
            break;
        }
    }
    let tcp = tcp.context("event connection failed")?;
    tcp.set_nodelay(true)?;
    // Session resumption is shared. The authenticated WebSocket is not.
    static TLS: OnceLock<Arc<ClientConfig>> = OnceLock::new();
    let config = TLS.get_or_init(|| {
        Arc::new(
            ClientConfig::builder_with_provider(Arc::new(
                rustls::crypto::aws_lc_rs::default_provider(),
            ))
            .with_safe_default_protocol_versions()
            .expect("default TLS protocol versions")
            .with_root_certificates(RootCertStore::from_iter(
                webpki_roots::TLS_SERVER_ROOTS.iter().cloned(),
            ))
            .with_no_client_auth(),
        )
    });
    let tls = ClientConnection::new(config.clone(), host.to_owned().try_into()?)?;
    let mut request = url
        .as_str()
        .replacen("https:", "wss:", 1)
        .into_client_request()?;
    request.headers_mut().extend(headers);
    request.headers_mut().insert(
        "user-agent",
        concat!("workflow-sdk-world-vercel/", env!("CARGO_PKG_VERSION")).parse()?,
    );
    request
        .headers_mut()
        .insert("accept", "application/cbor".parse()?);
    // One upgrade only: never follow redirects with the bearer token.
    let config = WebSocketConfig::default()
        .max_message_size(Some(MAX_MESSAGE))
        .max_frame_size(Some(MAX_MESSAGE))
        .read_buffer_size(16 * 1024);
    client_with_config(
        request,
        StreamOwned::new(tls, TimedStream { tcp, deadline }),
        Some(config),
    )
    .map(|(socket, _)| socket)
    .map_err(|_| anyhow::anyhow!("event upgrade failed"))
}

fn split(frame: &[u8]) -> Result<(&[u8], &[u8])> {
    ensure!(
        frame.len() >= 8 && frame.len() <= MAX_MESSAGE,
        "bad event frame size"
    );
    let n = u32::from_be_bytes(frame[..4].try_into()?) as usize;
    ensure!(
        n <= MAX_METADATA && n <= frame.len() - 8,
        "invalid event metadata size"
    );
    let size = u32::from_be_bytes(frame[n + 4..n + 8].try_into()?) as usize;
    ensure!(frame.len() - n - 8 == size, "invalid event body size");
    Ok((&frame[4..n + 4], &frame[n + 8..]))
}

fn request(id: u32, batch: bool, frame: &[u8]) -> Result<Vec<u8>> {
    ensure!(frame.len() <= MAX_MESSAGE, "oversized event message");
    let mut out = Vec::with_capacity(frame.len() + 64);
    out.extend_from_slice(&[0; 4]);
    let mut enc = Encoder::new(out);
    enc.map(if batch { 2 } else { 3 })?
        .str("reqId")?
        .u32(id)?
        .str("type")?;
    let mut out = if batch {
        enc.str("event_batch")?;
        enc.into_writer()
    } else {
        enc.str("event")?.str("event")?;
        enc.into_writer()
    };
    let body = if batch {
        frame
    } else {
        let (meta, body) = split(frame)?;
        // Nest the existing CBOR map verbatim. No Date or byte conversions.
        out.extend_from_slice(meta);
        body
    };
    let n = out.len() - 4;
    ensure!(
        n <= MAX_METADATA && n + 8 + body.len() <= MAX_MESSAGE,
        "oversized event message"
    );
    out[..4].copy_from_slice(&(n as u32).to_be_bytes());
    out.extend_from_slice(&(body.len() as u32).to_be_bytes());
    out.extend_from_slice(body);
    Ok(out)
}

fn answer(id: u32, frame: &[u8]) -> Result<Option<Response<Body>>> {
    let (head, body) = split(frame)?;
    let mut decoder = Decoder::new(head);
    let meta = cbor::value(&mut decoder, 0)?;
    ensure!(
        decoder.position() == head.len()
            && meta.get("partIndex").is_none()
            && meta.get("partCount").is_none(),
        "invalid or split reply"
    );
    if meta["type"] == "drain" {
        ensure!(
            meta.get("reqId").is_none() && body.is_empty(),
            "invalid drain"
        );
        return Ok(None);
    }
    ensure!(meta["reqId"] == id, "mismatched event reply");
    let status = u16::try_from(meta["status"].as_u64().context("missing status")?)?;
    let error = meta["type"] == "error";
    ensure!(
        (meta["type"] == "event_ack" && status == 200)
            || ((meta["type"] == "event_ack" || error) && (400..=599).contains(&status)),
        "invalid event reply"
    );
    let mut response = Response::builder().status(status).header(
        "content-type",
        if error {
            "application/json"
        } else {
            "application/cbor"
        },
    );
    if let Some(retry) = meta["retryAfter"].as_str() {
        response = response.header("retry-after", retry);
    }
    Ok(Some(response.body(Body::builder().data(body.to_vec()))?))
}

fn exchange<S: Read + Write>(
    socket: &mut WebSocket<S>,
    id: u32,
    frame: Vec<u8>,
    deadline: Instant,
) -> Result<(Response<Body>, bool)> {
    socket
        .send(Message::Binary(frame.into()))
        .map_err(|_| anyhow::anyhow!("event send failed"))?;
    let mut draining = false;
    loop {
        remaining(deadline)?;
        match socket
            .read()
            .map_err(|_| anyhow::anyhow!("event response lost"))?
        {
            Message::Binary(bytes) => match answer(id, &bytes)? {
                Some(response) => return Ok((response, draining)),
                None => draining = true,
            },
            Message::Ping(_) => socket.flush()?,
            Message::Pong(_) => (),
            _ => bail!("unexpected event channel message"),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::http::small_body;
    use serde_json::{Value, json};
    use std::{net::TcpListener, thread};

    fn frame(value: Value, body: &[u8]) -> Vec<u8> {
        let mut encoder = Encoder::new(Vec::new());
        cbor::metadata(&mut encoder, &value, 0).unwrap();
        let meta = encoder.into_writer();
        let mut bytes = Vec::new();
        bytes.extend_from_slice(&(meta.len() as u32).to_be_bytes());
        bytes.extend_from_slice(&meta);
        bytes.extend_from_slice(&(body.len() as u32).to_be_bytes());
        bytes.extend_from_slice(body);
        bytes
    }

    #[test]
    fn one_upgrade_carries_single_and_batch_then_drains_pending_reply() -> Result<()> {
        let listener = TcpListener::bind("127.0.0.1:0")?;
        let addr = listener.local_addr()?;
        let meta = json!({"eventType":"step_completed", "occurredAt":1734567890123u64});
        let single = frame(meta.clone(), b"encr\0payload");
        let batch = [single.as_slice(), single.as_slice()].concat();
        let expected = batch.clone();
        let server = thread::spawn(move || {
            let (tcp, _) = listener.accept().unwrap();
            tcp.set_read_timeout(Some(Duration::from_secs(3))).unwrap();
            let mut peer = tungstenite::accept(tcp).unwrap();
            for id in 1..=2 {
                let msg = peer.read().unwrap().into_data();
                let (h, b) = split(&msg).unwrap();
                let parsed = cbor::value(&mut Decoder::new(h), 0).unwrap();
                assert_eq!(parsed["reqId"], id);
                if id == 1 {
                    assert_eq!(parsed["type"], "event");
                    assert_eq!(parsed["event"], meta);
                    assert_eq!(b, b"encr\0payload");
                } else {
                    assert_eq!(parsed["type"], "event_batch");
                    assert_eq!(b, expected);
                    peer.send(Message::Ping(vec![7].into())).unwrap();
                    peer.send(Message::Binary(frame(json!({"type":"drain"}), &[]).into()))
                        .unwrap();
                    assert_eq!(peer.read().unwrap(), Message::Pong(vec![7].into()));
                }
                peer.send(Message::Binary(
                    frame(
                        json!({"reqId":id,"type":"event_ack","status":200}),
                        b"receipt",
                    )
                    .into(),
                ))
                .unwrap();
            }
        });
        let tcp = TcpStream::connect(addr)?;
        tcp.set_read_timeout(Some(Duration::from_secs(3)))?;
        let (mut socket, _) = tungstenite::client(format!("ws://{addr}/run"), tcp)?;
        for (id, data) in [(1, &single), (2, &batch)] {
            let (mut response, drain) = exchange(
                &mut socket,
                id,
                request(id, id == 2, data)?,
                Instant::now() + TIMEOUT,
            )?;
            assert_eq!(drain, id == 2);
            assert_eq!(small_body(&mut response, 100)?, b"receipt");
        }
        server.join().unwrap();
        Ok(())
    }

    #[test]
    fn reject_wrong_or_partial_replies_and_preserve_failed_ack_status() -> Result<()> {
        for meta in [
            json!({"type":"event_ack","reqId":2,"status":200}),
            json!({"type":"event_ack","reqId":1,"status":200,"partIndex":0,"partCount":2}),
            json!({"type":"error","reqId":1,"status":200}),
            json!({"type":"run_event","reqId":1,"status":200}),
        ] {
            assert!(answer(1, &frame(meta, b"payload")).is_err());
        }
        let mut bytes = frame(
            json!({"type":"event_ack","reqId":1,"status":429,"retryAfter":"3"}),
            b"busy",
        );
        let res = answer(1, &bytes)?.unwrap();
        assert_eq!(res.status(), 429);
        assert_eq!(res.headers()["retry-after"], "3");
        for i in 0..bytes.len() {
            assert!(answer(1, &bytes[..i]).is_err());
        }
        bytes.push(0);
        assert!(answer(1, &bytes).is_err());
        Ok(())
    }

    #[test]
    fn disconnect_after_send_never_resends_the_event() -> Result<()> {
        let listener = TcpListener::bind("127.0.0.1:0")?;
        let addr = listener.local_addr()?;
        let server = thread::spawn(move || {
            let (tcp, _) = listener.accept().unwrap();
            let mut peer = tungstenite::accept(tcp).unwrap();
            assert!(peer.read().unwrap().is_binary());
            peer.close(None).unwrap();
        });
        let tcp = TcpStream::connect(addr)?;
        tcp.set_read_timeout(Some(Duration::from_secs(3)))?;
        let (mut socket, _) = tungstenite::client(format!("ws://{addr}/run"), tcp)?;
        let data = frame(json!({"eventType":"run_completed"}), b"opaque");
        assert!(
            exchange(
                &mut socket,
                1,
                request(1, false, &data)?,
                Instant::now() + TIMEOUT
            )
            .is_err()
        );
        server.join().unwrap();
        Ok(())
    }

    #[test]
    fn pending_upgrade_allows_only_the_scoped_start_to_use_http() -> Result<()> {
        let channel = Arc::new(Channel::new("wrun_one"));
        let url = Url::parse("https://example.invalid/api")?;
        let data = frame(json!({"eventType":"run_started"}), b"sealed");
        let (ready, pending) = mpsc::channel();
        let (finish, resume) = mpsc::channel();
        let opener = channel.clone();
        let worker = thread::spawn(move || {
            opener.open_with(|| {
                ready.send(())?;
                resume.recv_timeout(Duration::from_secs(3))?;
                bail!("upgrade refused")
            })
        });
        pending.recv_timeout(Duration::from_secs(3))?;
        assert!(channel.open_with(|| unreachable!()).is_err());
        assert!(
            channel
                .send(
                    "wrun_other",
                    &url,
                    || unreachable!(),
                    "run_started",
                    &data,
                    || unreachable!()
                )
                .is_err()
        );
        let mut response = channel.send(
            "wrun_one",
            &url,
            || unreachable!(),
            "run_started",
            &data,
            || {
                Ok(Response::builder()
                    .status(200)
                    .body(Body::builder().data(b"receipt".to_vec()))?)
            },
        )?;
        assert_eq!(small_body(&mut response, 100)?, b"receipt");
        finish.send(())?;
        assert!(worker.join().unwrap().is_err());
        for op in ["batch", "run_started"] {
            assert!(
                channel
                    .send(
                        "wrun_one",
                        &url,
                        || unreachable!(),
                        op,
                        &data,
                        || unreachable!()
                    )
                    .is_err()
            );
        }
        Ok(())
    }

    #[test]
    fn ambiguous_http_start_retires_the_pending_channel() -> Result<()> {
        let channel = Channel::new("wrun_one");
        let url = Url::parse("https://example.invalid/api")?;
        let data = frame(json!({"eventType":"run_started"}), b"sealed");
        let (sender, receiver) = mpsc::channel();
        channel.state.lock().unwrap().opening = Some(receiver);
        let error = channel
            .send(
                "wrun_one",
                &url,
                || unreachable!(),
                "run_started",
                &data,
                || bail!("lost start response"),
            )
            .unwrap_err();
        assert_eq!(error.to_string(), "lost start response");
        assert!(
            channel
                .send(
                    "wrun_one",
                    &url,
                    || unreachable!(),
                    "run_started",
                    &data,
                    || unreachable!()
                )
                .is_err()
        );
        assert!(channel.open_with(|| unreachable!()).is_err());
        channel.close();
        drop(sender);
        Ok(())
    }

    #[test]
    fn a_failed_open_retires_the_channel_for_all_clones() -> Result<()> {
        let channel = Arc::new(Channel::new("wrun_one"));
        let url = Url::parse("https://example.invalid/api")?;
        let data = frame(json!({"eventType":"run_started"}), &[]);
        assert!(
            channel
                .send(
                    "wrun_other",
                    &url,
                    || unreachable!(),
                    "run_started",
                    &data,
                    || unreachable!()
                )
                .is_err()
        );
        let other = channel.clone();
        assert!(
            channel
                .send(
                    "wrun_one",
                    &url,
                    || bail!("no credentials"),
                    "run_started",
                    &data,
                    || unreachable!()
                )
                .is_err()
        );
        assert!(
            other
                .send(
                    "wrun_one",
                    &url,
                    || unreachable!(),
                    "run_started",
                    &data,
                    || unreachable!()
                )
                .is_err()
        );
        Ok(())
    }
}

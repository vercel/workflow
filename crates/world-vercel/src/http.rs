//! Only reads retry. A POST may already have committed when a response
//! fails, so its caller must reconcile against the run's actual history.
use std::{
    collections::HashMap,
    io::{self, Read},
    thread,
    time::{Duration, SystemTime, UNIX_EPOCH},
};

use anyhow::{Context, Result, bail, ensure};
use ureq::{
    Agent, Body,
    http::{HeaderMap, HeaderValue, Response},
    tls::{RootCerts, TlsConfig, TlsProvider},
};
use url::{Host, Url};

const API: &str = "https://api.vercel.com";

pub struct Config {
    pub project_id: String,
    pub team_id: String,
    pub environment: String,
    pub token: Option<String>,
    /// An explicit REST API proxy can supply its own authentication.
    pub api_url: Option<String>,
    /// Host-injected W3C propagation fields. Never read ambient credentials.
    pub trace_context: HashMap<String, String>,
}

#[derive(Clone)]
pub(super) struct Client {
    agent: Agent,
    direct: bool,
    base: Url,
    scope: HeaderMap,
    headers: HeaderMap,
    #[cfg(feature = "websocket")]
    socket: Option<std::sync::Arc<super::websocket::Channel>>,
}

fn header(value: &str) -> Result<HeaderValue> {
    ensure!(
        !value.is_empty() && value.trim() == value,
        "invalid Vercel API header"
    );
    HeaderValue::from_str(value).context("invalid Vercel API header")
}

impl Client {
    pub fn new(config: Config) -> Result<Self> {
        Self::build(config, false)
    }

    fn build(config: Config, direct: bool) -> Result<Self> {
        let mut base = Url::parse(config.api_url.as_deref().unwrap_or(API))
            .context("invalid Workflow API URL")?;
        let local = match base.host() {
            Some(Host::Ipv4(ip)) => ip.is_loopback(),
            Some(Host::Ipv6(ip)) => ip.is_loopback(),
            Some(Host::Domain("localhost")) => true,
            _ => false,
        };
        ensure!(
            (base.scheme() == "https" || (base.scheme() == "http" && local))
                && base.username().is_empty()
                && base.password().is_none()
                && base.fragment().is_none()
                && base.query().is_none(),
            "expected an HTTPS API URL or loopback HTTP proxy"
        );
        base.path_segments_mut()
            .expect("HTTP URL")
            .pop_if_empty()
            .extend(["v1", "workflow"]);
        let mut scope = HeaderMap::new();
        scope.insert("x-vercel-project-id", header(&config.project_id)?);
        scope.insert("x-vercel-team-id", header(&config.team_id)?);
        scope.insert("x-vercel-environment", header(&config.environment)?);
        let mut headers = HeaderMap::new();
        if let Some(token) = config.token {
            ensure!(
                !token.is_empty() && !token.contains(char::is_whitespace),
                "invalid Vercel API token"
            );
            let mut auth = header(&format!("Bearer {token}"))?;
            auth.set_sensitive(true);
            headers.insert("authorization", auth);
        } else {
            ensure!(
                config.api_url.is_some() && base.host_str() != Some("api.vercel.com"),
                "a Vercel API token is required without an authenticating proxy"
            );
        }
        for (key, value) in config.trace_context {
            let key = match key.as_str() {
                "traceparent" => "traceparent",
                "tracestate" => "tracestate",
                "baggage" => "baggage",
                _ => bail!("unsupported trace header"),
            };
            headers.insert(key, header(&value)?);
        }
        // Reuse the transport without constructing and discarding an Agent
        // for every Function request. Never share headers or identity.
        static POOL: std::sync::OnceLock<Agent> = std::sync::OnceLock::new();
        let agent = if direct {
            POOL.get_or_init(Self::agent).clone()
        } else {
            Self::agent()
        };
        Ok(Self {
            agent,
            direct,
            base,
            scope,
            headers,
            #[cfg(feature = "websocket")]
            socket: None,
        })
    }

    fn agent() -> Agent {
        #[cfg(feature = "rustls")]
        let tls = TlsConfig::builder()
            .provider(TlsProvider::Rustls)
            .root_certs(RootCerts::WebPki)
            .build();
        #[cfg(not(feature = "rustls"))]
        let tls = TlsConfig::builder()
            .provider(TlsProvider::NativeTls)
            .root_certs(RootCerts::PlatformVerifier)
            .build();
        Agent::config_builder()
            .tls_config(tls)
            .proxy(None)
            .user_agent(concat!(
                "workflow-sdk-world-vercel/",
                env!("CARGO_PKG_VERSION")
            ))
            .max_redirects(0)
            .http_status_as_error(false)
            .timeout_global(Some(Duration::from_secs(60)))
            .build()
            .new_agent()
    }

    pub fn for_function(config: Config, token: &str) -> Result<Self> {
        let mut client = Self::build(config, true)?;
        client.base = Url::parse("https://vercel-workflow.com/api")?;
        let mut identity = header(token)?;
        identity.set_sensitive(true);
        client
            .headers
            .insert("x-vercel-trusted-oidc-idp-token", identity);
        Ok(client)
    }

    pub fn preview(&mut self, suffix: &str) -> Result<()> {
        #[cfg(feature = "websocket")]
        ensure!(self.socket.is_none(), "already bound to a run socket");
        ensure!(
            self.direct
                && suffix.len() == 9
                && suffix
                    .bytes()
                    .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit()),
            "expected an immutable Workflow Server preview in a Function"
        );
        self.base = Url::parse(&format!("https://workflow-server-{suffix}.vercel.sh/api"))?;
        Ok(())
    }

    pub fn queue_endpoint(&self, region: &str, segments: &[&str]) -> Result<Url> {
        ensure!(
            super::start::REGIONS.contains(&region) && !region.is_empty(),
            "unknown queue region"
        );
        let mut url = if self.direct {
            Url::parse(&format!("https://{region}.vercel-queue.com"))?
        } else {
            self.endpoint(&["queues-proxy"])
        };
        url.path_segments_mut().expect("queue URL").extend(segments);
        Ok(url)
    }

    pub fn endpoint(&self, segments: &[&str]) -> Url {
        let mut url = self.base.clone();
        url.path_segments_mut().expect("HTTP URL").extend(segments);
        url
    }

    pub fn key_url(&self, deployment: &str, id: &str) -> Result<Url> {
        let mut url = if self.direct {
            let mut url = Url::parse(API)?;
            url.path_segments_mut()
                .expect("API URL")
                .extend(["v1", "workflow", "run-key", deployment]);
            url
        } else {
            self.endpoint(&["run-key", deployment])
        };
        url.query_pairs_mut()
            .append_pair("projectId", self.scope["x-vercel-project-id"].to_str()?)
            .append_pair("runId", id);
        if !self.direct {
            url.query_pairs_mut()
                .append_pair("teamId", self.scope["x-vercel-team-id"].to_str()?);
        }
        Ok(url)
    }

    pub fn environment(&self) -> Result<&str> {
        Ok(self.scope["x-vercel-environment"].to_str()?)
    }

    pub fn project_id(&self) -> Result<&str> {
        Ok(self.scope["x-vercel-project-id"].to_str()?)
    }

    pub fn trace_carrier(&self) -> Result<serde_json::Value> {
        let mut carrier = serde_json::json!({});
        for name in ["traceparent", "tracestate", "baggage"] {
            if let Some(value) = self.headers.get(name) {
                carrier[name] = value.to_str()?.into();
            }
        }
        Ok(carrier)
    }

    fn request_headers(&self, scoped: bool) -> Result<HeaderMap> {
        let mut headers = self.headers.clone();
        if scoped && !self.direct {
            headers.extend(self.scope.clone());
        }
        headers.insert(
            "x-request-time",
            header(
                &SystemTime::now()
                    .duration_since(UNIX_EPOCH)?
                    .as_millis()
                    .to_string(),
            )?,
        );
        Ok(headers)
    }

    #[cfg(feature = "websocket")]
    pub fn bind_socket(&mut self, run: &str) -> Result<()> {
        ensure!(
            self.direct && self.socket.is_none(),
            "a fresh Function client is required"
        );
        self.socket = Some(std::sync::Arc::new(super::websocket::Channel::new(run)));
        Ok(())
    }

    #[cfg(feature = "websocket")]
    pub fn open_socket(&self) -> Result<()> {
        let socket = self.socket.as_ref().context("missing event channel")?;
        let url = self.endpoint(&["websockets", "v1", "runs", socket.run()]);
        socket.open(&url, self.request_headers(true)?)
    }

    #[cfg(feature = "websocket")]
    pub fn close_socket(&self) {
        if let Some(socket) = &self.socket {
            socket.close();
        }
    }

    pub fn post_event(&self, id: &str, op: &str, frame: &[u8]) -> Result<Response<Body>> {
        let http = || {
            let url = self.endpoint(&["v5", "runs", id, "events", op]);
            self.post(&url, "application/octet-stream", &[], frame)
        };
        #[cfg(feature = "websocket")]
        if let Some(socket) = &self.socket {
            let url = self.endpoint(&["websockets", "v1", "runs", id]);
            return socket.send(id, &url, || self.request_headers(true), op, frame, http);
        }
        http()
    }

    pub fn post(
        &self,
        url: &Url,
        content_type: &str,
        extra: &[(&str, &str)],
        body: &[u8],
    ) -> Result<Response<Body>> {
        let mut req = self
            .agent
            .post(url.as_str())
            .header("content-type", content_type);
        for (k, v) in &self.request_headers(true)? {
            req = req.header(k, v);
        }
        for &(k, v) in extra {
            req = req.header(k, v);
        }
        req.send(body)
            .map_err(|_| anyhow::anyhow!("Vercel POST outcome unknown"))
    }

    /// A receive takes a lease. Never replay it or a settlement as a GET,
    /// and never include the receipt-bearing URL in a transport error.
    pub fn receive(&self, url: &Url, extra: &[(&str, &str)]) -> Result<Response<Body>> {
        let mut req = self
            .agent
            .post(url.as_str())
            .header("accept", "multipart/mixed");
        for (k, v) in &self.request_headers(true)? {
            req = req.header(k, v);
        }
        for &(k, v) in extra {
            req = req.header(k, v);
        }
        req.send_empty()
            .map_err(|_| anyhow::anyhow!("Vercel queue receive failed"))
    }

    pub fn change_visibility(
        &self,
        url: &Url,
        extra: &[(&str, &str)],
        seconds: u32,
    ) -> Result<Response<Body>> {
        let mut req = self
            .agent
            .patch(url.as_str())
            .header("content-type", "application/json");
        for (k, v) in &self.request_headers(true)? {
            req = req.header(k, v);
        }
        for &(k, v) in extra {
            req = req.header(k, v);
        }
        req.send(format!("{{\"visibilityTimeoutSeconds\":{seconds}}}").as_bytes())
            .map_err(|_| anyhow::anyhow!("Vercel queue visibility outcome unknown"))
    }

    pub fn acknowledge(&self, url: &Url, extra: &[(&str, &str)]) -> Result<Response<Body>> {
        let mut req = self.agent.delete(url.as_str());
        for (k, v) in &self.request_headers(true)? {
            req = req.header(k, v);
        }
        for &(k, v) in extra {
            req = req.header(k, v);
        }
        req.call()
            .map_err(|_| anyhow::anyhow!("Vercel queue acknowledgement outcome unknown"))
    }

    pub fn get<T>(
        &self,
        url: &Url,
        accept: &str,
        scoped: bool,
        parse: impl Fn(&mut Response<Body>) -> Result<T>,
    ) -> Result<T> {
        for attempt in 0..=2 {
            let mut req = self.agent.get(url.as_str()).header("accept", accept);
            for (k, v) in &self.request_headers(scoped)? {
                req = req.header(k, v);
            }
            let mut delay = Duration::from_millis(100 << attempt);
            match req.call() {
                Ok(mut response) if response.status() == 200 => match parse(&mut response) {
                    Err(e) if e.is::<io::Error>() && attempt < 2 => {}
                    Err(e) if e.is::<io::Error>() => bail!("incomplete Vercel API response"),
                    result => return result,
                },
                Ok(response) => {
                    let status = response.status().as_u16();
                    if attempt == 2
                        || response.headers().contains_key("x-vercel-mitigated")
                        || !matches!(status, 408 | 429 | 500 | 502 | 503 | 504)
                    {
                        bail!("Workflow API HTTP {status}");
                    }
                    if let Some(value) = response.headers().get("retry-after") {
                        let seconds = value
                            .to_str()
                            .ok()
                            .and_then(|s| s.parse::<u64>().ok())
                            .filter(|&s| s <= 5)
                            .with_context(|| {
                                format!("Workflow API HTTP {status}: retry deferred")
                            })?;
                        delay = Duration::from_secs(seconds);
                    }
                }
                Err(
                    ureq::Error::Io(_) | ureq::Error::Timeout(_) | ureq::Error::ConnectionFailed,
                ) if attempt < 2 => {}
                // Neither a request URL, raw headers nor an error body should
                // surface in a binding exception.
                Err(_) => bail!("Workflow API transport failed"),
            }
            thread::sleep(delay);
        }
        unreachable!()
    }
}

pub(super) fn content_type(response: &Response<Body>) -> Result<&str> {
    response
        .headers()
        .get("content-type")
        .and_then(|h| h.to_str().ok())
        .and_then(|v| v.split(';').next())
        .map(str::trim)
        .context("missing Workflow API content type")
}

pub(super) fn small_body(response: &mut Response<Body>, limit: u64) -> Result<Vec<u8>> {
    let mut bytes = Vec::new();
    response
        .body_mut()
        .as_reader()
        .take(limit + 1)
        .read_to_end(&mut bytes)?;
    ensure!(
        bytes.len() as u64 <= limit,
        "oversized Workflow API response"
    );
    Ok(bytes)
}

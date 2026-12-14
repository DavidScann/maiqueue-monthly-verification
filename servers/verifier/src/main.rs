mod admission;
mod browser;
mod challenge;
mod compute;
mod proxy;
mod verifier;
mod ws;

#[cfg(test)]
mod tests;

use async_tungstenite::tungstenite::Message;
use axum::{
    extract::{Query, State},
    http::StatusCode,
    response::IntoResponse,
    routing::{get, post},
    serve::ListenerExt,
    Router,
};
use bytes::BytesMut;
use futures_util::SinkExt;
use rangeset::prelude::RangeSet;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::net::SocketAddr;
use std::path::Path;
use std::sync::Arc;
use std::time::Duration;
use tlsn::transcript::PartialTranscript;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::sync::{oneshot, Mutex};
use tokio::time::timeout;
use tokio_util::compat::FuturesAsyncReadCompatExt;
use tracing::{debug, error, info, warn};
use uuid::Uuid;
use verifier::verifier;
use ws::{TungsteniteStream, WsUpgrade};
use ws_stream_tungstenite::WsStream;

#[tokio::main]
async fn main() {
    let compute = compute::Compute::from_env().expect("Invalid compute configuration");
    let managed = compute.is_some();
    // Avoid verbose third-party protocol diagnostics on the managed host.
    tracing_subscriber::fmt()
        .with_target(true)
        .with_max_level(if managed { tracing::Level::WARN } else { tracing::Level::INFO })
        .with_thread_ids(true)
        .with_line_number(true)
        .init();

    if !managed {
        challenge::validate_configuration().expect("Invalid challenge verifier configuration");
    }
    info!("Proof capacity: {}", admission::capacity().available_permits());

    // Load configuration from YAML file
    let config = if managed {
        Config::default()
    } else {
        Config::load(Path::new("config.yaml"))
    };
    if std::env::var("TLSN_SHARED_SECRET").is_ok() {
        tokio::spawn(async {
            let mut last_cleanup = std::time::Instant::now() - Duration::from_secs(3600);
            loop {
                if let Ok(directory) = std::env::var("TLSN_CHALLENGE_DIR") {
                    if last_cleanup.elapsed() >= Duration::from_secs(3600) {
                        if let Err(error) = challenge::cleanup_state(Path::new(&directory), std::time::SystemTime::now()).await {
                            warn!("challenge state cleanup pending: {error}");
                        }
                        last_cleanup = std::time::Instant::now();
                    }
                    if let Ok(mut entries) = tokio::fs::read_dir(&directory).await {
                        while let Ok(Some(entry)) = entries.next_entry().await {
                            if entry
                                .file_name()
                                .to_string_lossy()
                                .ends_with("-callback.json")
                            {
                                if let Err(error) = challenge::deliver(&entry.path()).await {
                                    warn!("challenge callback retry pending: {error}");
                                }
                            }
                        }
                    }
                }
                tokio::time::sleep(Duration::from_secs(10)).await;
            }
        });
    }
    info!(
        "Webhook configurations loaded: {} endpoints",
        config.webhooks.len()
    );
    for (server_name, webhook) in &config.webhooks {
        info!("  {} -> {}", server_name, webhook.url);
    }

    // Create application state with session storage and config
    let app_state = Arc::new(AppState {
        sessions: Arc::new(Mutex::new(HashMap::new())),
        config: Arc::new(config),
        compute: compute.map(Arc::new),
    });

    // Build router with routes
    let core = Router::new()
        .route("/session", get(session_ws_handler))
        .route("/verifier", get(verifier_ws_handler));
    let mut app = if managed {
        core.route("/health", get(|| async {
            axum::Json(serde_json::json!({"mode":"managed-compute", "ok":true}))
        }))
    } else {
        core.route("/browser-relay", get(browser::relay))
            .route("/challenge", get(challenge::landing_handler))
            .route("/companion", get(challenge::companion_handler))
            .route("/challenge/style.css", get(|| async { ([("Content-Type", "text/css; charset=utf-8")], include_str!("../../../packages/browser/src/style.css")) }))
            .route("/challenge/launcher.js", get(|| async { ([("Content-Type", "text/javascript; charset=utf-8")], include_str!("launcher.js")) }))
            .route("/challenge/companion.js", get(|| async { ([("Content-Type", "text/javascript; charset=utf-8")], include_str!("companion.js")) }))
            .route("/challenge/ticket", post(challenge::ticket_handler))
            .route("/challenge/status", post(challenge::status_handler))
            .route("/challenge/qr", post(challenge::qr_handler))
            .route("/health", get(health_handler))
            .route("/info", get(info_handler))
            .route("/proxy", get(proxy_ws_handler))
    }
    .with_state(app_state);

    if !managed && std::env::var("TLSN_BROWSER_ENABLED").as_deref() == Ok("true") {
        let directory = std::env::var("TLSN_BROWSER_DIR")
            .expect("TLSN_BROWSER_DIR required when browser mode is enabled");
        assert!(
            Path::new(&directory).join("index.html").is_file(),
            "Build the browser bundle before enabling it"
        );
        app = app.nest_service(
            "/browser",
            tower_http::services::ServeDir::new(directory)
                .append_index_html_on_directories(true)
                .precompressed_br()
                .precompressed_gzip(),
        );
    }
    // Security headers apply even when browser serving is disabled.
    {
        // Shared WASM memory requires isolation on the document and its workers.
        let socket_origin = std::env::var("TLSN_PUBLIC_URL")
            .unwrap_or_default()
            .replacen("https://", "wss://", 1)
            .replacen("http://", "ws://", 1);
        let policy = format!("default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; worker-src 'self'; connect-src 'self' {socket_origin}; img-src 'self' blob: data:; style-src 'self' 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'");
        app = app.layer(axum::middleware::from_fn(
            move |request: axum::extract::Request, next: axum::middleware::Next| {
                let policy = policy.clone();
                let request_path = request.uri().path().to_owned();
                async move {
                    let mut response = next.run(request).await;
                    let response_is_success = response.status().is_success();
                    let headers = response.headers_mut();
                    headers.insert("Cross-Origin-Opener-Policy", "same-origin".parse().unwrap());
                    headers.insert(
                        "Cross-Origin-Embedder-Policy",
                        "require-corp".parse().unwrap(),
                    );
                    let immutable_browser_asset = response_is_success
                        && (request_path.starts_with("/browser/assets/")
                            || request_path
                                .strip_prefix("/browser/tlsn-wasm/")
                                .and_then(|rest| rest.split_once('/'))
                                .is_some_and(|(version, asset)| {
                                    version.len() == 16
                                        && version.bytes().all(|byte| byte.is_ascii_hexdigit())
                                        && !asset.is_empty()
                                }));
                    let cache_control = if immutable_browser_asset {
                        headers.append("Vary", "Accept-Encoding".parse().unwrap());
                        "public, max-age=31536000, immutable"
                    } else {
                        "no-store"
                    };
                    headers.insert("Cache-Control", cache_control.parse().unwrap());
                    headers.insert("Referrer-Policy", "no-referrer".parse().unwrap());
                    headers.insert("X-Content-Type-Options", "nosniff".parse().unwrap());
                    headers.insert("Content-Security-Policy", policy.parse().unwrap());
                    response
                }
            },
        ));
    }

    // Start server
    let port: u16 = std::env::var("PORT")
        .ok()
        .and_then(|p| p.parse().ok())
        .unwrap_or(7047);
    let addr = SocketAddr::from(([0, 0, 0, 0], port));
    info!("TLSNotary Verifier Server starting on {}", addr);

    let listener = tokio::net::TcpListener::bind(addr)
        .await
        .expect("Failed to bind to address");
    let listener = listener.tap_io(|tcp_stream| {
        if let Err(err) = tcp_stream.set_nodelay(true) {
            warn!("failed to set TCP_NODELAY on incoming connection: {err}");
        }
    });

    info!("Server listening on http://{}", addr);
    info!("Health endpoint: http://{}/health", addr);
    if !managed { info!("Info endpoint: http://{}/info", addr); }
    info!("Session WebSocket endpoint: ws://{}/session", addr);
    info!(
        "Verifier WebSocket endpoint: ws://{}/verifier?sessionId=<id>",
        addr
    );
    if !managed { info!("Proxy WebSocket endpoint: ws://{}/proxy?token=<host>", addr); }

    axum::serve(listener, app).await.expect("Server error");
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "UPPERCASE")]
pub(crate) enum HandlerType {
    Sent,
    Recv,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub(crate) enum HandlerPart {
    StartLine,
    Protocol,
    Method,
    RequestTarget,
    StatusCode,
    Headers,
    Body,
    All,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize)]
#[serde(rename_all = "UPPERCASE")]
pub(crate) enum HashAlgorithm {
    Blake3,
    Sha256,
    Keccak256,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "UPPERCASE")]
pub(crate) enum HandlerAction {
    Reveal,
    Hash { algorithm: HashAlgorithm },
}

impl Default for HandlerAction {
    fn default() -> Self {
        Self::Reveal
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub(crate) struct Handler {
    #[serde(rename = "type")]
    pub(crate) handler_type: HandlerType,
    pub(crate) part: HandlerPart,
    #[serde(default)]
    pub(crate) action: HandlerAction,
}

// Session data structure (without handlers - they come later with ranges)
struct SessionConfig {
    deadline: tokio::time::Instant,
    max_recv_data: usize,
    max_sent_data: usize,
    // Never deserialized from the client. Only Edge can supply this ticket.
    admission: Option<challenge::Ticket>,
    proxy: Option<proxy::Target>,
}

// Range with handler metadata
#[derive(Debug, Clone, Serialize, Deserialize)]
pub(crate) struct RangeWithHandler {
    pub(crate) start: usize,
    pub(crate) end: usize,
    pub(crate) handler: Handler,
}

// Reveal configuration sent before prover.reveal()
#[derive(Debug, Clone, Serialize, Deserialize)]
struct RevealConfig {
    sent: Vec<RangeWithHandler>,
    recv: Vec<RangeWithHandler>,
}

// Handler result with revealed value
#[derive(Debug, Clone, Serialize)]
struct HandlerResult {
    #[serde(flatten)]
    handler: Handler,
    value: String,
}

// Verification result containing handler results or an error
#[derive(Debug, Clone, Serialize)]
struct VerificationResult {
    results: Vec<HandlerResult>,
    #[serde(skip_serializing_if = "Option::is_none")]
    error: Option<String>,
}

// Type aliases for WebSocket senders
type ProverSocketSender = oneshot::Sender<TungsteniteStream>;
type ProxySocketSender = oneshot::Sender<TungsteniteStream>;

// Session data stored in AppState
pub(crate) struct SessionData {
    pub(crate) prover_socket_tx: Option<ProverSocketSender>,
    /// In proxy mode, the verifier task stores a sender here so the /proxy
    /// endpoint can route the prover's proxy WebSocket to it.
    pub(crate) proxy_socket_tx: Option<ProxySocketSender>,
}

// Application state for sharing data between handlers
#[derive(Clone)]
pub(crate) struct AppState {
    pub(crate) sessions: Arc<Mutex<HashMap<String, SessionData>>>,
    pub(crate) config: Arc<Config>,
    compute: Option<Arc<compute::Compute>>,
}

// Query parameters for verifier WebSocket connection
#[derive(Debug, Deserialize)]
struct VerifierQuery {
    #[serde(rename = "sessionId")]
    session_id: String,
}

// Query parameters for proxy WebSocket connection
// Supports both `token` (notary.pse.dev compatible) and `host` (legacy)
// In proxy mode, `session_id` routes the WS to the verifier task.
#[derive(Debug, Deserialize)]
struct ProxyQuery {
    #[serde(alias = "host")]
    token: String,
    #[serde(rename = "sessionId")]
    session_id: Option<String>,
}

// ============================================================================
// WebSocket Message Protocol (Typed Messages)
// ============================================================================

/// Incoming messages from client (extension)
#[derive(Debug, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
enum ClientMessage {
    /// Registration message - sent first to establish session
    Register {
        #[serde(rename = "maxRecvData")]
        max_recv_data: usize,
        #[serde(rename = "maxSentData")]
        max_sent_data: usize,
        #[serde(rename = "sessionData", default)]
        session_data: HashMap<String, String>,
    },
    /// Reveal configuration - sent with ranges and handlers
    RevealConfig {
        sent: Vec<RangeWithHandler>,
        recv: Vec<RangeWithHandler>,
    },
}

/// Outgoing messages to client (extension)
#[derive(Debug, Serialize)]
#[serde(tag = "type", rename_all = "snake_case")]
enum ServerMessage {
    /// Session registered successfully
    SessionRegistered {
        #[serde(rename = "sessionId")]
        session_id: String,
        #[serde(rename = "compactMpcV1", skip_serializing_if = "Option::is_none")]
        compact_mpc_v1: Option<bool>,
        #[serde(rename = "compactMpcV2", skip_serializing_if = "Option::is_none")]
        compact_mpc_v2: Option<bool>,
        #[serde(rename = "proxyTlsV1", skip_serializing_if = "Option::is_none")]
        proxy_tls_v1: Option<bool>,
        #[serde(rename = "statusAckV1", skip_serializing_if = "Option::is_none")]
        status_ack_v1: Option<bool>,
    },
    /// Session completed with results
    SessionCompleted { results: Vec<HandlerResult> },
    /// Error occurred
    Error { message: String },
}

// ============================================================================
// Webhook Types
// ============================================================================

/// Webhook configuration for a specific server
#[derive(Debug, Clone, Deserialize)]
pub(crate) struct WebhookConfig {
    pub(crate) url: String,
    #[serde(default)]
    pub(crate) headers: HashMap<String, String>,
}

/// Application configuration loaded from YAML
#[derive(Debug, Clone, Deserialize, Default)]
pub(crate) struct Config {
    #[serde(default)]
    pub(crate) webhooks: HashMap<String, WebhookConfig>,
}

impl Config {
    /// Load configuration from YAML file, returns default if file doesn't exist
    fn load(path: &Path) -> Self {
        match std::fs::read_to_string(path) {
            Ok(contents) => match serde_yaml_ng::from_str(&contents) {
                Ok(config) => {
                    info!("Loaded config from {:?}", path);
                    config
                }
                Err(e) => {
                    warn!("Failed to parse config file {:?}: {}", path, e);
                    Self::default()
                }
            },
            Err(_) => {
                info!("No config file found at {:?}, using defaults", path);
                Self::default()
            }
        }
    }

    /// Get webhook configuration for a server name (with wildcard fallback)
    fn get_webhook(&self, server_name: &str) -> Option<&WebhookConfig> {
        self.webhooks
            .get(server_name)
            .or_else(|| self.webhooks.get("*"))
    }
}

/// Webhook payload sent to configured endpoints
#[derive(Debug, Serialize)]
struct WebhookPayload {
    /// The server name (hostname) from the TLS connection
    server_name: String,
    /// Handler results with revealed values
    results: Vec<HandlerResult>,
    /// The reveal configuration (ranges + handlers)
    config: RevealConfigForWebhook,
    /// Session metadata
    session: SessionInfo,
    /// Redacted transcripts (bytes outside revealed ranges replaced with 0x00)
    transcript: RedactedTranscript,
}

/// Reveal config for webhook (same structure, different purpose)
#[derive(Debug, Serialize)]
struct RevealConfigForWebhook {
    sent: Vec<RangeWithHandler>,
    recv: Vec<RangeWithHandler>,
}

/// Session information for webhook
#[derive(Debug, Serialize)]
struct SessionInfo {
    id: String,
    #[serde(flatten)]
    data: HashMap<String, String>,
}

/// Redacted transcript data - bytes outside revealed ranges are zeroed out
#[derive(Debug, Serialize)]
struct RedactedTranscript {
    /// Redacted sent data (request) - unrevealed bytes replaced with 0x00
    sent: String,
    /// Redacted received data (response) - unrevealed bytes replaced with 0x00
    recv: String,
    /// Original sent length before redaction
    sent_length: usize,
    /// Original recv length before redaction
    recv_length: usize,
}

impl RedactedTranscript {
    /// Create redacted transcript from raw bytes and reveal config
    fn from_transcript(sent_bytes: &[u8], recv_bytes: &[u8], reveal_config: &RevealConfig) -> Self {
        Self {
            sent: Self::redact_bytes(sent_bytes, &reveal_config.sent),
            recv: Self::redact_bytes(recv_bytes, &reveal_config.recv),
            sent_length: sent_bytes.len(),
            recv_length: recv_bytes.len(),
        }
    }

    /// Redact bytes by zeroing out bytes outside the revealed ranges
    fn redact_bytes(bytes: &[u8], ranges: &[RangeWithHandler]) -> String {
        let mut redacted = vec![0u8; bytes.len()];

        for range in ranges {
            if range.start < bytes.len() && range.end <= bytes.len() {
                redacted[range.start..range.end].copy_from_slice(&bytes[range.start..range.end]);
            }
        }

        // Convert to string - using lossy conversion for non-UTF8 bytes
        String::from_utf8_lossy(&redacted).to_string()
    }
}

// Health check endpoint handler
async fn health_handler() -> impl IntoResponse {
    "ok"
}

/// Info response structure
#[derive(Debug, Serialize)]
struct InfoResponse {
    /// Package version from Cargo.toml
    version: &'static str,
    /// Git commit hash (from GIT_HASH env var, set by CI)
    git_hash: String,
    /// TLSNotary library version
    tlsn_version: &'static str,
}

/// Info endpoint handler - returns server information as JSON
pub(crate) async fn info_handler() -> impl IntoResponse {
    let git_hash = std::env::var("GIT_HASH").unwrap_or_else(|_| "dev".to_string());

    axum::Json(InfoResponse {
        version: env!("CARGO_PKG_VERSION"),
        git_hash,
        tlsn_version: "0.1.0-alpha.15",
    })
}

// WebSocket session handler for extension
pub(crate) async fn session_ws_handler(
    ws: WsUpgrade,
    State(state): State<Arc<AppState>>,
) -> impl IntoResponse {
    // Limit idle registrations independently from the active proof slot.
    static REGISTRATION: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(8);
    if state.compute.is_some() {
        let Ok(permit) = REGISTRATION.try_acquire() else {
            return StatusCode::TOO_MANY_REQUESTS.into_response();
        };
        return ws.on_upgrade_limited(128 * 1024, move |socket| async move {
            let _permit = permit;
            handle_session_websocket(socket, state).await;
        });
    }
    ws.on_upgrade(move |socket| handle_session_websocket(socket, state))
}

/// Helper to send typed server messages
async fn send_server_message(socket: &mut TungsteniteStream, message: &ServerMessage) -> bool {
    match socket
        .send(Message::Text(
            serde_json::to_string(message).unwrap().into(),
        ))
        .await
    {
        Ok(_) => true,
        Err(e) => {
            error!("Failed to send message: {}", e);
            false
        }
    }
}

/// Helper to send error message
async fn send_error(socket: &mut TungsteniteStream, message: &str) {
    let _ = send_server_message(
        socket,
        &ServerMessage::Error {
            message: message.to_string(),
        },
    )
    .await;
}

// Proof bytes travel on /verifier. Keep the separate /session connection
// alive during setup without treating control frames as proof activity.
async fn next_reveal_message<S>(
    socket: &mut async_tungstenite::WebSocketStream<S>,
    authenticated: bool,
) -> Option<async_tungstenite::tungstenite::Result<Message>>
where
    S: futures_util::io::AsyncRead + futures_util::io::AsyncWrite + Unpin,
{
    use futures_util::StreamExt;
    use tokio::time::{interval_at, Instant, MissedTickBehavior};

    if !authenticated {
        return socket.next().await;
    }
    let period = Duration::from_secs(20);
    let mut heartbeat = interval_at(Instant::now() + period, period);
    heartbeat.set_missed_tick_behavior(MissedTickBehavior::Delay);
    loop {
        tokio::select! {
            _ = heartbeat.tick() => {
                if let Err(error) = socket.send(Message::Ping(Default::default())).await {
                    return Some(Err(error));
                }
            }
            message = socket.next() => match message {
                // Tungstenite replies to incoming pings on its next poll.
                // Yield so even a stream of pongs cannot starve the outer select.
                Some(Ok(Message::Ping(_) | Message::Pong(_))) => tokio::task::yield_now().await,
                other => return other,
            },
        }
    }
}

#[cfg(test)]
mod heartbeat_tests {
    use super::*;
    use async_tungstenite::{tokio::TokioAdapter, tungstenite::protocol::Role, WebSocketStream};
    use futures_util::StreamExt;

    #[tokio::test(start_paused = true)]
    async fn authenticated_control_heartbeats_preserve_the_next_message() {
        let (a, b) = tokio::io::duplex(1024);
        let mut server =
            WebSocketStream::from_raw_socket(TokioAdapter::new(a), Role::Server, None).await;
        let mut client =
            WebSocketStream::from_raw_socket(TokioAdapter::new(b), Role::Client, None).await;
        let start = tokio::time::Instant::now();
        let peer = async {
            for seconds in [20, 40] {
                let message = client.next().await.unwrap().unwrap();
                assert_eq!(message, Message::Ping(Default::default()));
                assert_eq!(start.elapsed(), Duration::from_secs(seconds));
                client.flush().await.unwrap(); // Automatically queued pong.
            }
            client
                .send(Message::Text("reveal_config".into()))
                .await
                .unwrap();
        };
        let (message, ()) = timeout(Duration::from_secs(45), async {
            tokio::join!(next_reveal_message(&mut server, true), peer)
        })
        .await
        .unwrap();
        assert_eq!(
            message.unwrap().unwrap(),
            Message::Text("reveal_config".into())
        );
    }

    #[tokio::test(start_paused = true)]
    async fn blocked_ping_cannot_extend_the_proof_deadline() {
        // One byte of space cannot hold a complete ping. Keep the peer idle.
        let (a, mut peer) = tokio::io::duplex(1);
        let mut server =
            WebSocketStream::from_raw_socket(TokioAdapter::new(a), Role::Server, None).await;
        let start = tokio::time::Instant::now();
        let limit = Duration::from_secs(23);
        assert!(timeout(limit, next_reveal_message(&mut server, true))
            .await
            .is_err());
        assert_eq!(start.elapsed(), limit);
        drop(server);
        assert_eq!(peer.read_u8().await.unwrap(), 0x89); // FIN + Ping
    }
}

// Handle the session WebSocket connection with typed message protocol
async fn handle_session_websocket(mut socket: TungsteniteStream, state: Arc<AppState>) {
    use futures_util::StreamExt;

    // Generate session ID upfront (but don't send yet - wait for register)
    let session_id = Uuid::new_v4().to_string();
    info!("[{}] New session WebSocket connected", session_id);

    // Wait for "register" message first
    let register_msg = match timeout(Duration::from_secs(15), socket.next())
        .await
        .unwrap_or(None)
    {
        Some(Ok(Message::Text(text))) => text,
        Some(Ok(_)) => {
            error!("[{}] Expected text message", session_id);
            send_error(&mut socket, "Expected text message").await;
            return;
        }
        Some(Err(_)) => {
            error!("[{}] Error receiving registration", session_id);
            return;
        }
        None => {
            error!("[{}] Connection closed before registration", session_id);
            return;
        }
    };

    // Parse as ClientMessage
    let client_msg: ClientMessage = match serde_json::from_str(&register_msg) {
        Ok(msg) => msg,
        Err(_) => {
            error!("[{}] Failed to parse message", session_id);
            send_error(&mut socket, "Invalid message format").await;
            return;
        }
    };

    // Expect "register" message type
    let (max_recv_data, max_sent_data, session_data) = match client_msg {
        ClientMessage::Register {
            max_recv_data,
            max_sent_data,
            session_data,
        } => (max_recv_data, max_sent_data, session_data),
        _ => {
            error!("[{}] Expected 'register' message type", session_id);
            send_error(&mut socket, "Expected 'register' message type").await;
            return;
        }
    };

    let local_ticket = if std::env::var("TLSN_SHARED_SECRET").is_ok() {
        let token = session_data.get("challengeTicket").map(String::as_str).unwrap_or_default();
        match challenge::configured_ticket(token) {
            Ok(ticket) if matches!(session_data.get("role").map(String::as_str),
                Some("account" | "rating" | "record"))
                && max_sent_data <= 16384 && max_recv_data <= 65536 => Some(ticket),
            _ => {
                send_error(&mut socket, "Challenge ticket rejected").await;
                return;
            }
        }
    } else { None };

    // Serialize calls that consume a durable attempt. Only an approved
    // registration can take the active MPC slot, even after control disconnect.
    static ADMIT: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(1);
    let mut admitting = None;
    let mut proxy = None;
    let requested_proxy = match session_data.get("protocol").map(String::as_str) {
        None => false,
        Some("proxy-tls-v1") => true,
        _ => {
            send_error(&mut socket, "Unsupported proof protocol").await;
            return;
        }
    };
    if requested_proxy && (state.compute.is_none() || std::env::var("TLSN_PROXY_TLS").as_deref() != Ok("true")) {
        send_error(&mut socket, "Proxy verification unavailable").await;
        return;
    }
    let admission = if let Some(edge) = &state.compute {
        let token = session_data.get("challengeTicket").map(String::as_str).unwrap_or_default();
        let role = session_data.get("role").map(String::as_str).unwrap_or_default();
        if token.is_empty() || token.len() > 8192 || !matches!(role, "account" | "rating" | "record")
            || !(1..=8192).contains(&max_sent_data) || !(32..=65536).contains(&max_recv_data) {
            send_error(&mut socket, "Challenge ticket rejected").await;
            return;
        }
        admitting = ADMIT.try_acquire().ok();
        if admitting.is_none() || admission::capacity().available_permits() == 0 {
            send_error(&mut socket, "Verifier busy; retry shortly").await;
            return;
        }
        match edge.admit(token, role, &session_id, requested_proxy).await {
            Ok(ticket) => {
                if requested_proxy {
                    let Ok(target) = proxy::Target::configured(&ticket.challenge.game) else {
                        send_error(&mut socket, "Proxy verification unavailable").await;
                        return;
                    };
                    proxy = Some(target);
                }
                Some(ticket)
            },
            Err(_) => {
                send_error(&mut socket, "Challenge ticket rejected").await;
                return;
            }
        }
    } else { None };
    let capacity_permit = match admission::capacity().try_acquire() {
        Ok(permit) => permit,
        Err(_) => {
            send_error(&mut socket, "Verifier busy; retry shortly").await;
            return;
        }
    };
    drop(admitting);
    if let Some(ticket) = &local_ticket {
        let attempt = async {
            let directory = std::env::var("TLSN_CHALLENGE_DIR")?;
            challenge::reserve_attempt(
                ticket,
                session_data.get("role").unwrap(),
                Path::new(&directory),
            )
            .await
        }
        .await;
        if let Err(error) = attempt {
            send_error(&mut socket, &error.to_string()).await;
            return;
        }
    }
    info!(
        "[{}] Received registration: maxRecvData={}, maxSentData={}",
        session_id, max_recv_data, max_sent_data
    );

    // Create channels for prover socket, reveal config, and results
    let (prover_socket_tx, prover_socket_rx) = oneshot::channel::<TungsteniteStream>();
    let (reveal_config_tx, reveal_config_rx) = oneshot::channel::<RevealConfig>();
    let (result_tx, mut result_rx) = oneshot::channel::<VerificationResult>();

    // Only authenticated challenges get the longer window. Never accept a
    // client-selected timeout or extend the signed ticket's absolute expiry.
    let expires = admission.as_ref().or(local_ticket.as_ref()).map(|t| t.expires_at);
    let deadline = tokio::time::Instant::now() + admission::proof_budget(expires, challenge::now_ms());
    let session_config = SessionConfig {
        deadline,
        max_recv_data,
        max_sent_data,
        admission,
        proxy,
    };

    // Store session data (so prover can connect)
    {
        let mut sessions = state.sessions.lock().await;
        sessions.insert(
            session_id.clone(),
            SessionData {
                prover_socket_tx: Some(prover_socket_tx),
                proxy_socket_tx: None,
            },
        );
    }

    info!(
        "[{}] Session stored, prover can now connect to /verifier",
        session_id
    );

    // Publish the session only after the data socket can attach.
    // The upper bound includes legacy request headers. The negotiated GET
    // still has to fit 384 or 512 bytes for compact preprocessing.
    let status_ack = state.compute.is_some()
        && session_data.get("statusAckV1").map(String::as_str) == Some("true");
    let compact = (proxy.is_none() && expires.is_some() && matches!(max_sent_data, 512 | 768)).then_some(true);
    if !send_server_message(
        &mut socket,
        &ServerMessage::SessionRegistered {
            session_id: session_id.clone(),
            // A registration can consume an attempt. Negotiate on this same
            // connection so a browser never has to probe by failing a proof.
            compact_mpc_v1: compact,
            compact_mpc_v2: compact,
            proxy_tls_v1: proxy.map(|_| true),
            status_ack_v1: status_ack.then_some(true),
        },
    )
    .await
    {
        cleanup_session(&state, &session_id).await;
        return;
    }

    // Spawn the verifier task with the result sender
    let session_id_clone = session_id.clone();
    let state_clone = state.clone();
    tokio::spawn(async move {
        // Keep capacity reserved even if the control socket disconnects.
        let _capacity_permit = capacity_permit;
        run_verifier_task(
            session_id_clone,
            session_config,
            session_data,
            reveal_config_rx,
            prover_socket_rx,
            result_tx,
            state_clone,
        )
        .await;
    });

    info!(
        "[{}] Verifier task spawned, waiting for prover connection and reveal config",
        session_id
    );

    if status_ack {
        // Managed mode has no caller-selected handlers, receipts or webhook.
        // The TLSN stream authenticates all actual disclosures and commitments.
        // Empty handler metadata grants no authority to the client. Keep all
        // request, binding, game and field checks in run_verifier_task.
        let _ = reveal_config_tx.send(RevealConfig { sent: vec![], recv: vec![] });
        let _ = timeout(Duration::from_secs(2), socket.close(None)).await;
        return;
    }

    // The proof can fail before reveal_config. Report that failure immediately
    // instead of leaving the phone waiting on the otherwise idle control socket.
    // The same deadline and early failure also bound blocked heartbeat writes.
    let message = tokio::select! {
        biased;
        _ = tokio::time::sleep_until(deadline) => {
            let _ = timeout(Duration::from_secs(5), send_error(&mut socket, "Verification timed out")).await;
            return;
        }
        result = &mut result_rx => {
            let error = result.ok().and_then(|r| r.error);
            let message = error.as_deref().unwrap_or("Verification failed");
            let _ = timeout(Duration::from_secs(5), send_error(&mut socket, message)).await;
            return;
        }
        message = next_reveal_message(&mut socket, expires.is_some()) => message,
    };
    let reveal_msg = match message {
        Some(Ok(Message::Text(text))) => text,
        Some(Ok(_)) => {
            error!("[{}] Expected text message for reveal_config", session_id);
            send_error(&mut socket, "Expected text message").await;
            return;
        }
        Some(Err(_)) => {
            error!("[{}] Error receiving reveal_config", session_id);
            return;
        }
        None => {
            error!(
                "[{}] Connection closed before receiving reveal_config",
                session_id
            );
            return;
        }
    };

    // Parse as ClientMessage
    let client_msg: ClientMessage = match serde_json::from_str(&reveal_msg) {
        Ok(msg) => msg,
        Err(_) => {
            error!("[{}] Failed to parse reveal_config", session_id);
            send_error(&mut socket, "Invalid message format").await;
            return;
        }
    };

    // Expect "reveal_config" message type
    let reveal_config = match client_msg {
        ClientMessage::RevealConfig { sent, recv } => RevealConfig { sent, recv },
        _ => {
            error!("[{}] Expected 'reveal_config' message type", session_id);
            send_error(&mut socket, "Expected 'reveal_config' message type").await;
            return;
        }
    };

    info!(
        "[{}] Received reveal_config: {} sent ranges, {} recv ranges",
        session_id,
        reveal_config.sent.len(),
        reveal_config.recv.len()
    );

    // Forward reveal config to verifier task
    if reveal_config_tx.send(reveal_config).is_err() {
        error!(
            "[{}] ❌ Verifier task dropped reveal config receiver",
            session_id
        );
        return;
    }

    info!(
        "[{}] ✅ Reveal config sent, verifier task can now proceed",
        session_id
    );

    // Wait for verification result
    match result_rx.await {
        Ok(result) if result.error.is_some() => {
            let err_msg = result.error.as_deref().unwrap_or("Unknown error");
            error!("[{}] ❌ {}", session_id, err_msg);
            send_error(&mut socket, err_msg).await;
        }
        Ok(result) => {
            info!(
                "[{}] Received verification result, sending to extension",
                session_id
            );

            // Send session_completed to extension
            if send_server_message(
                &mut socket,
                &ServerMessage::SessionCompleted {
                    results: result.results,
                },
            )
            .await
            {
                info!("[{}] ✅ Sent session_completed to extension", session_id);
            } else {
                error!("[{}] Failed to send session_completed", session_id);
            }
        }
        Err(_) => {
            error!(
                "[{}] ❌ Verifier task closed without sending result",
                session_id
            );
            send_error(&mut socket, "Verification failed").await;
        }
    }

    // Close the WebSocket
    let _ = socket.close(None).await;
    info!("[{}] Session WebSocket closed", session_id);
}

// WebSocket handler for verifier (prover connection)
pub(crate) async fn verifier_ws_handler(
    ws: WsUpgrade,
    State(state): State<Arc<AppState>>,
    Query(query): Query<VerifierQuery>,
) -> Result<impl IntoResponse, (StatusCode, String)> {
    let session_id = query.session_id;

    // Look up the session and extract the prover socket sender.
    // Don't remove the session — proxy mode needs it for the proxy WS routing.
    let prover_socket_tx = {
        let mut sessions = state.sessions.lock().await;
        sessions
            .get_mut(&session_id)
            .and_then(|s| s.prover_socket_tx.take())
    };

    match prover_socket_tx {
        Some(sender) => {
            info!(
                "[{}] Prover WebSocket connection established, passing to verifier",
                session_id
            );
            Ok(ws.on_upgrade(move |socket| async move {
                // Send the WebSocket to the waiting verifier
                if sender.send(socket).is_err() {
                    error!(
                        "[{}] Failed to send socket to verifier - channel closed",
                        session_id
                    );
                } else {
                    info!(
                        "[{}] Prover socket passed to verifier successfully",
                        session_id
                    );
                }
            }))
        }
        None => {
            Err((StatusCode::NOT_FOUND, "Session not found or already connected".into()))
        }
    }
}

// WebSocket proxy handler - bridges WebSocket to TCP
// Compatible with notary.pse.dev: /proxy?token=<host> or legacy /proxy?host=<host>
// In proxy mode: /proxy?token=<host>&sessionId=<id> routes to verifier task
pub(crate) async fn proxy_ws_handler(
    ws: WsUpgrade,
    Query(query): Query<ProxyQuery>,
    State(state): State<Arc<AppState>>,
) -> Result<impl IntoResponse, (StatusCode, String)> {
    if state.compute.is_some() || std::env::var("TLSN_SHARED_SECRET").is_ok() {
        return Err((StatusCode::NOT_FOUND, "Not found".into()));
    }
    let host = query.token;
    let session_id = query.session_id;

    info!(
        "[Proxy] New proxy request for host: {}, sessionId: {:?}",
        host, session_id
    );

    if let Some(sid) = session_id {
        // Proxy mode: route this WebSocket to the verifier task
        Ok(ws.on_upgrade(move |socket| async move {
            let proxy_tx = {
                let mut sessions = state.sessions.lock().await;
                sessions
                    .get_mut(&sid)
                    .and_then(|s| s.proxy_socket_tx.take())
            };
            match proxy_tx {
                Some(tx) => {
                    info!("[Proxy] Routing proxy WS to verifier task for session {}", sid);
                    if tx.send(socket).is_err() {
                        error!("[Proxy] Verifier task dropped proxy channel for session {}", sid);
                    }
                }
                None => {
                    error!(
                        "[Proxy] No proxy socket channel for session {} (not proxy mode or already connected)",
                        sid
                    );
                }
            }
        }))
    } else {
        // MPC mode: standard TCP bridge
        Ok(ws.on_upgrade(move |socket| handle_proxy_connection(socket, host)))
    }
}

// Handle the proxy WebSocket connection by bridging to TCP
async fn handle_proxy_connection(ws: TungsteniteStream, host: String) {
    use futures_util::StreamExt;

    let proxy_id = Uuid::new_v4().to_string();
    info!(
        "[{}] Proxy WebSocket connected for host: {}",
        proxy_id, host
    );

    // Parse host and port (default to 443 for HTTPS)
    let (hostname, port) = if host.contains(':') {
        let parts: Vec<&str> = host.split(':').collect();
        (
            parts[0].to_string(),
            parts.get(1).and_then(|p| p.parse().ok()).unwrap_or(443),
        )
    } else {
        (host.clone(), 443)
    };

    info!("[{}] Connecting to {}:{}", proxy_id, hostname, port);

    // Connect to the remote TCP host
    let tcp_stream = match tokio::net::TcpStream::connect((hostname.as_str(), port)).await {
        Ok(stream) => {
            info!(
                "[{}] TCP connection established to {}:{}",
                proxy_id, hostname, port
            );
            stream
        }
        Err(e) => {
            error!(
                "[{}] Failed to connect to {}:{} - {}",
                proxy_id, hostname, port, e
            );
            return;
        }
    };
    if let Err(err) = tcp_stream.set_nodelay(true) {
        warn!(
            "[{}] failed to set TCP_NODELAY on outbound proxy connection: {}",
            proxy_id, err
        );
    }

    // Split WebSocket into sink and stream
    let (mut ws_sink, mut ws_stream) = ws.split();

    // Split the TCP stream into read and write halves
    let (mut tcp_read, mut tcp_write) = tokio::io::split(tcp_stream);

    // Spawn task to forward WebSocket -> TCP
    // Read WebSocket Binary messages and write payload to TCP
    let proxy_id_clone = proxy_id.clone();
    let ws_to_tcp = async move {
        let mut total_bytes = 0u64;

        loop {
            match ws_stream.next().await {
                Some(Ok(msg)) => {
                    match msg {
                        Message::Binary(data) => {
                            let len = data.len();
                            total_bytes += len as u64;
                            if total_bytes > 4 * 1024 * 1024 {
                                break;
                            }

                            if let Err(e) = tcp_write.write_all(&data).await {
                                error!("[{}] Failed to write to TCP: {}", proxy_id_clone, e);
                                break;
                            }
                        }
                        Message::Close(_) => {
                            info!(
                                "[{}] WebSocket close frame received, forwarded {} bytes total",
                                proxy_id_clone, total_bytes
                            );
                            break;
                        }
                        _ => {
                            // Ignore Text, Ping, Pong messages for now
                        }
                    }
                }
                Some(Err(e)) => {
                    error!("[{}] WebSocket read error: {}", proxy_id_clone, e);
                    break;
                }
                None => {
                    info!(
                        "[{}] WebSocket stream ended, forwarded {} bytes total",
                        proxy_id_clone, total_bytes
                    );
                    break;
                }
            }
        }

        total_bytes
    };

    // Spawn task to forward TCP -> WebSocket
    // Read from TCP and wrap in WebSocket Binary messages
    let proxy_id_clone = proxy_id.clone();
    let tcp_to_ws = async move {
        const CHUNK: usize = 8192;
        let mut buf = BytesMut::with_capacity(CHUNK);
        let mut total_bytes = 0u64;

        loop {
            buf.reserve(CHUNK);
            match tcp_read.read_buf(&mut buf).await {
                Ok(0) => {
                    info!(
                        "[{}] TCP read EOF (server closed), forwarded {} bytes to WebSocket",
                        proxy_id_clone, total_bytes
                    );
                    // Send WebSocket close frame to signal EOF to client
                    if let Err(e) = ws_sink.send(Message::Close(None)).await {
                        error!(
                            "[{}] Failed to send WebSocket close frame: {}",
                            proxy_id_clone, e
                        );
                    }
                    break;
                }
                Ok(n) => {
                    total_bytes += n as u64;
                    if total_bytes > 4 * 1024 * 1024 {
                        break;
                    }
                    let chunk = buf.split().freeze();

                    if let Err(e) = ws_sink.send(Message::Binary(chunk)).await {
                        error!("[{}] Failed to send to WebSocket: {}", proxy_id_clone, e);
                        break;
                    }
                }
                Err(e) => {
                    error!("[{}] TCP read error: {}", proxy_id_clone, e);
                    // Send close frame on error too
                    let _ = ws_sink.send(Message::Close(None)).await;
                    break;
                }
            }
        }

        total_bytes
    };

    // Closing either direction cancels the other; no task survives a timeout.
    tokio::select! { _ = ws_to_tcp => {}, _ = tcp_to_ws => {} }
}

// Verifier task that waits for WebSocket and runs verification
async fn run_verifier_task(
    session_id: String,
    config: SessionConfig,
    session_data: HashMap<String, String>,
    reveal_config_rx: oneshot::Receiver<RevealConfig>,
    socket_rx: oneshot::Receiver<TungsteniteStream>,
    result_tx: oneshot::Sender<VerificationResult>,
    state: Arc<AppState>,
) {
    info!(
        "[{}] Verifier task started, waiting for WebSocket connection...",
        session_id
    );
    info!(
        "[{}] Configuration: maxRecvData={}, maxSentData={}",
        session_id, config.max_recv_data, config.max_sent_data
    );

    // Wait for WebSocket connection with timeout
    let connection_timeout = Duration::from_secs(30).min(config.deadline.saturating_duration_since(tokio::time::Instant::now()));
    let socket_result = timeout(connection_timeout, socket_rx).await;

    let socket = match socket_result {
        Ok(Ok(socket)) => {
            info!(
                "[{}] ✅ WebSocket received, starting verification",
                session_id
            );
            socket
        }
        Ok(Err(_)) => {
            error!(
                "[{}] ❌ Socket channel closed before connection",
                session_id
            );
            cleanup_session(&state, &session_id).await;
            return;
        }
        Err(_) => {
            error!(
                "[{}] ⏱️  Timed out waiting for WebSocket connection after {:?}",
                session_id, connection_timeout
            );
            cleanup_session(&state, &session_id).await;
            return;
        }
    };

    // Set up a channel to receive the prover's proxy WebSocket.
    // In universal mode the verifier accepts both MPC and Proxy — the prover decides.
    // If the prover chooses proxy, it connects to /proxy?sessionId=... which routes here.
    let (proxy_tx, proxy_rx) = oneshot::channel::<TungsteniteStream>();
    {
        let mut sessions = state.sessions.lock().await;
        if let Some(session_data) = sessions.get_mut(&session_id) {
            session_data.proxy_socket_tx = Some(proxy_tx);
        }
    }
    let proxy_socket_rx = Some(proxy_rx);

    // Wrap the WebSocket stream in WsStream for AsyncRead/AsyncWrite compatibility
    let stream = WsStream::new(socket);
    info!("[{}] WebSocket converted to stream", session_id);

    // Convert from futures AsyncRead/AsyncWrite to tokio AsyncRead/AsyncWrite
    let stream = stream.compat();

    let activity = Arc::new(tokio::sync::Notify::new());
    let reader = activity.clone();
    let stream = tokio_util::io::InspectReader::new(stream, move |data| {
        if !data.is_empty() { reader.notify_one(); }
    });
    let verification_result = admission::run_until_deadline(
        config.deadline, activity,
        verifier(
            stream,
            config.max_sent_data,
            config.max_recv_data,
            proxy_socket_rx,
            state.compute.is_some(),
            config.proxy,
        ),
    ).await;

    // Handle the verification result
    match verification_result {
        Ok(Ok((server_name, transcript, transcript_commitments))) => {
            info!("[{}] ✅ Verification completed successfully!", session_id);

            // Extract sent and received data
            let sent_bytes = transcript.sent_unsafe().to_vec();
            let recv_bytes = transcript.received_unsafe().to_vec();

            info!(
                "[{}] Sent data length: {} bytes (authed: {} bytes)",
                session_id,
                sent_bytes.len(),
                transcript.sent_authed().len(),
            );
            info!(
                "[{}] Received data length: {} bytes (authed: {} bytes)",
                session_id,
                recv_bytes.len(),
                transcript.received_authed().len()
            );

            // Wait for RevealConfig from the session handler (with timeout)
            let reveal_config_wait_timeout = Duration::from_secs(30);
            let reveal_config = match timeout(reveal_config_wait_timeout, reveal_config_rx).await {
                Ok(Ok(config)) => {
                    info!("[{}] ✅ RevealConfig received, mapping results", session_id);
                    config
                }
                Ok(Err(_)) => {
                    error!(
                        "[{}] ❌ RevealConfig channel closed before delivery",
                        session_id
                    );
                    cleanup_session(&state, &session_id).await;
                    return;
                }
                Err(_) => {
                    error!(
                        "[{}] ❌ Timed out waiting for RevealConfig after verification",
                        session_id
                    );
                    cleanup_session(&state, &session_id).await;
                    return;
                }
            };

            // Validate that reveal_config ranges match authenticated transcript
            // ranges. Hash-committed ranges aren't in `sent_authed`/`received_authed`
            // (those hold revealed plaintext), so we union the commitment ranges in.
            if let Err((direction, start, end)) =
                verify_reveal_config(&reveal_config, &transcript, &transcript_commitments)
            {
                error!(
                    "[{}] ❌ Invalid {} range [{}, {}) - not fully within authenticated ranges",
                    session_id, direction, start, end
                );
                cleanup_session(&state, &session_id).await;
                return;
            }

            info!(
                "[{}] ✅ All reveal_config ranges validated against authenticated transcript",
                session_id
            );

            // Compute mode only forwards policy-checked proof parts to Edge.
            let server_name_str = server_name.as_ref();
            if let Some(token) = session_data.get("challengeTicket") {
                let policy = async {
                    let ticket = match (&state.compute, config.admission) {
                        (Some(_), Some(ticket)) => {
                            compute::check_ticket(&ticket)?;
                            ticket
                        }
                        (None, None) => challenge::configured_ticket(token)?,
                        _ => return Err(eyre::eyre!("missing Edge admission")),
                    };
                    if server_name_str != challenge::host(&ticket.challenge.game)? {
                        return Err(eyre::eyre!("wrong TLS server"));
                    }
                    let role = session_data
                        .get("role")
                        .ok_or_else(|| eyre::eyre!("proof role required"))?;
                    let (binding, _) = challenge::request_binding(
                        &transcript,
                        &transcript_commitments,
                        &ticket,
                        role,
                    )?;
                    let (account_id, rating, play) = if role == "account" {
                        (
                            Some(challenge::account_id(&transcript, &ticket.challenge.game)?),
                            None, None,
                        )
                    } else if role == "rating" {
                        (None, Some(challenge::player_rating(&transcript, &ticket)?), None)
                    } else {
                        let (rating, play) = challenge::record_fields(&transcript, &ticket)?;
                        (None, rating, Some(play))
                    };
                    let part = challenge::VerifiedPart {
                        ticket: token.clone(),
                        role: role.clone(),
                        proof_id: session_id.clone(),
                        binding,
                        account_id,
                        rating,
                        play,
                    };
                    if let Some(edge) = &state.compute {
                        edge.submit(&part).await
                    } else {
                        let secret = std::env::var("TLSN_SHARED_SECRET")?;
                        let directory = std::env::var("TLSN_CHALLENGE_DIR")?;
                        challenge::record_part(&ticket, part, &secret, Path::new(&directory)).await
                    }
                }
                .await;
                if let Err(error) = policy {
                    if let (Some(edge), Some(record_error)) = (
                        &state.compute,
                        error.downcast_ref::<challenge::RecordError>(),
                    ) {
                        edge.report_record_error(token, &session_id, record_error);
                    }
                    warn!("challenge policy rejected authenticated proof");
                    let _ = result_tx.send(VerificationResult {
                        results: vec![],
                        error: Some("Challenge proof rejected".into()),
                    });
                    cleanup_session(&state, &session_id).await;
                    return;
                }
            }
            if state.compute.is_some() {
                // Browser only needs completion. Skip optional receipts, webhooks
                // and echoing disclosed account and score data to the control socket.
                if session_data.contains_key("challengeTicket") {
                    let _ = result_tx.send(VerificationResult { results: vec![], error: None });
                }
                cleanup_session(&state, &session_id).await;
                return;
            }
            // Map revealed ranges to handler results using raw transcript bytes.
            // For HASH handlers, substitute the hex-encoded hash digest (the
            // plaintext was never revealed, so `bytes[..]` is zeroed).

            let mut handler_results = Vec::new();

            handler_results.extend(process_ranges(
                &reveal_config.sent,
                &sent_bytes,
                tlsn::transcript::Direction::Sent,
                &transcript_commitments,
                "SENT",
                &session_id,
            ));
            handler_results.extend(process_ranges(
                &reveal_config.recv,
                &recv_bytes,
                tlsn::transcript::Direction::Received,
                &transcript_commitments,
                "RECV",
                &session_id,
            ));

            // Optional local evidence, written only after cryptographic verification
            // and range authentication. Private request headers are never included.
            if let Ok(directory) = std::env::var("TLSN_RECEIPT_DIR") {
                let receipt = serde_json::json!({
                    "sessionId": session_id,
                    "serverName": server_name_str,
                    "verifiedAt": std::time::SystemTime::now()
                        .duration_since(std::time::UNIX_EPOCH).unwrap_or_default().as_secs(),
                    "results": &handler_results,
                    "authenticatedSentBytes": transcript.sent_authed().len(),
                    "authenticatedReceivedBytes": transcript.received_authed().len(),
                });
                let write_result = std::fs::create_dir_all(&directory).and_then(|_| {
                    std::fs::write(
                        Path::new(&directory).join(format!("{session_id}.json")),
                        serde_json::to_vec_pretty(&receipt).unwrap(),
                    )
                });
                if let Err(error) = write_result {
                    error!("Could not save verified receipt: {error}");
                }
            }
            if let Some(webhook_config) = state.config.get_webhook(server_name_str) {
                info!(
                    "[{}] Webhook configured for {}, sending POST to {}",
                    session_id, server_name_str, webhook_config.url
                );

                // Create redacted transcript - only revealed ranges are visible
                let redacted_transcript =
                    RedactedTranscript::from_transcript(&sent_bytes, &recv_bytes, &reveal_config);

                let payload = WebhookPayload {
                    server_name: server_name_str.to_string(),
                    results: handler_results.clone(),
                    config: RevealConfigForWebhook {
                        sent: reveal_config.sent.clone(),
                        recv: reveal_config.recv.clone(),
                    },
                    session: SessionInfo {
                        id: session_id.clone(),
                        data: session_data.clone(),
                    },
                    transcript: redacted_transcript,
                };

                // Fire and forget - don't block on webhook
                let webhook_config = webhook_config.clone();
                let session_id_for_webhook = session_id.clone();
                tokio::spawn(async move {
                    send_webhook(&webhook_config, &payload, &session_id_for_webhook).await;
                });
            }

            // Send result to extension via the result channel
            let result = VerificationResult {
                results: handler_results,
                error: None,
            };

            if result_tx.send(result).is_err() {
                error!(
                    "[{}] ❌ Failed to send result to extension - channel closed",
                    session_id
                );
            } else {
                info!("[{}] ✅ Result sent to extension successfully", session_id);
            }
        }
        Ok(Err(e)) => {
            let msg = if state.compute.is_some() { "Verification failed".to_owned() } else { format!("Verification failed: {}", e) };
            error!("[{}] ❌ {}", session_id, msg);
            let _ = result_tx.send(VerificationResult {
                results: vec![],
                error: Some(msg),
            });
        }
        Err(_) => {
            let msg = "Verification timed out".to_owned();
            error!("[{}] ⏱️  {}", session_id, msg);
            let _ = result_tx.send(VerificationResult {
                results: vec![],
                error: Some(msg),
            });
        }
    }

    // Clean up session (if it still exists in the map)
    cleanup_session(&state, &session_id).await;

    info!("[{}] Verifier task completed and cleaned up", session_id);
}

/// Validates that all ranges in reveal config are fully within authenticated transcript ranges.
///
/// "Authenticated" means either:
/// - Revealed as plaintext (in `transcript.sent_authed()` / `received_authed()`), or
/// - Hash-committed via `TranscriptCommitment::Hash` (the prover proved knowledge of
///   plaintext whose hash matches the commitment; the range itself is bound).
///
/// Returns error with (direction, start, end) if any range contains unauthenticated data.
fn verify_reveal_config(
    reveal_config: &RevealConfig,
    transcript: &PartialTranscript,
    transcript_commitments: &[tlsn::transcript::TranscriptCommitment],
) -> Result<(), (String, usize, usize)> {
    use tlsn::transcript::{Direction, TranscriptCommitment};

    // Union of revealed + hash-committed ranges, per direction.
    let mut sent_auth = transcript.sent_authed().clone();
    let mut recv_auth = transcript.received_authed().clone();
    for commitment in transcript_commitments {
        if let TranscriptCommitment::Hash(hash) = commitment {
            match hash.direction {
                Direction::Sent => sent_auth.union_mut(&hash.idx),
                Direction::Received => recv_auth.union_mut(&hash.idx),
            }
        }
    }

    fn validate_ranges_against_auth_set(
        ranges: &[RangeWithHandler],
        auth_set: &RangeSet<usize>,
        direction: &str,
    ) -> Result<(), (String, usize, usize)> {
        for range in ranges {
            if !(range.start..range.end).all(|i| auth_set.contains(&i)) {
                return Err((direction.to_string(), range.start, range.end));
            }

            debug!(
                "✅ {} range [{}, {}) validated - fully within authenticated ranges",
                direction, range.start, range.end
            );
        }
        Ok(())
    }

    validate_ranges_against_auth_set(&reveal_config.sent, &sent_auth, "sent")?;
    validate_ranges_against_auth_set(&reveal_config.recv, &recv_auth, "recv")?;

    Ok(())
}

// Helper function to clean up session from state
async fn cleanup_session(state: &Arc<AppState>, session_id: &str) {
    let mut sessions = state.sessions.lock().await;
    if sessions.remove(session_id).is_some() {
        info!("[{}] Session removed from state", session_id);
    }
}

/// Processes ranges and extracts values from the transcript.
///
/// - For REVEAL handlers, returns the revealed plaintext bytes as UTF-8.
/// - For HASH handlers, returns the hex-encoded hash digest from the matching
///   `TranscriptCommitment::Hash` (plaintext was never revealed).
fn process_ranges(
    ranges: &[RangeWithHandler],
    bytes: &[u8],
    direction: tlsn::transcript::Direction,
    transcript_commitments: &[tlsn::transcript::TranscriptCommitment],
    direction_label: &str,
    session_id: &str,
) -> Vec<HandlerResult> {
    ranges
        .iter()
        .map(|range_with_handler| {
            let value = match range_with_handler.handler.action {
                HandlerAction::Hash { .. } => find_hash_digest(
                    transcript_commitments,
                    direction,
                    range_with_handler.start,
                    range_with_handler.end,
                )
                .unwrap_or_else(|| {
                    format!(
                        "ERROR: No hash commitment for [{}, {})",
                        range_with_handler.start, range_with_handler.end
                    )
                }),
                HandlerAction::Reveal => {
                    if range_with_handler.start < bytes.len()
                        && range_with_handler.end <= bytes.len()
                        && range_with_handler.start < range_with_handler.end
                    {
                        let extracted_bytes =
                            &bytes[range_with_handler.start..range_with_handler.end];
                        String::from_utf8_lossy(extracted_bytes).to_string()
                    } else {
                        format!(
                            "ERROR: Invalid range [{}, {})",
                            range_with_handler.start, range_with_handler.end
                        )
                    }
                }
            };

            debug!(
                "[{}] Mapped {} range [{}, {}) to handler {:?}: {} bytes",
                session_id,
                direction_label,
                range_with_handler.start,
                range_with_handler.end,
                range_with_handler.handler.part,
                value.len()
            );

            HandlerResult {
                handler: range_with_handler.handler.clone(),
                value,
            }
        })
        .collect()
}

/// Finds the hash digest (hex) for a given range+direction from the list of
/// transcript commitments. Returns `None` if no `Hash` commitment covers the
/// exact range for the requested direction.
fn find_hash_digest(
    commitments: &[tlsn::transcript::TranscriptCommitment],
    direction: tlsn::transcript::Direction,
    start: usize,
    end: usize,
) -> Option<String> {
    use tlsn::transcript::TranscriptCommitment;

    for commitment in commitments {
        if let TranscriptCommitment::Hash(hash) = commitment {
            if hash.direction == direction && (start..end).all(|i| hash.idx.contains(&i)) {
                let bytes = hash.hash.value.as_bytes();
                let mut hex_str = String::with_capacity(bytes.len() * 2);
                for b in bytes {
                    use std::fmt::Write;
                    let _ = write!(hex_str, "{:02x}", b);
                }
                return Some(hex_str);
            }
        }
    }
    None
}

/// Send webhook POST request to configured endpoint
async fn send_webhook(config: &WebhookConfig, payload: &WebhookPayload, session_id: &str) {
    let client = reqwest::Client::new();

    let mut request = client.post(&config.url).json(payload);

    // Add custom headers from config
    for (key, value) in &config.headers {
        request = request.header(key, value);
    }

    match request.send().await {
        Ok(response) => {
            if response.status().is_success() {
                info!(
                    "[{}] ✅ Webhook POST successful: {}",
                    session_id, config.url
                );
            } else {
                error!(
                    "[{}] ❌ Webhook POST failed with status {}: {}",
                    session_id,
                    response.status(),
                    config.url
                );
            }
        }
        Err(e) => {
            // Log error but don't fail the verification
            error!(
                "[{}] ❌ Webhook POST error: {} - {}",
                session_id, config.url, e
            );
        }
    }
}

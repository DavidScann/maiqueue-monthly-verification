//! Server-owned challenge policy, evaluated only on authenticated TLS transcripts.
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use eyre::{eyre, Result};
use hmac::{Hmac, Mac};
use serde::{Deserialize, Serialize};
use sha2::Sha256;
use tlsn::transcript::{Direction, PartialTranscript, TranscriptCommitment};

pub const VERSION: &str = "1.1.0";
pub fn now_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}
pub fn configured_ticket(token: &str) -> Result<Ticket> {
    verify_ticket(
        token,
        &std::env::var("TLSN_SHARED_SECRET")?,
        &std::env::var("SALTQUEUE_ORIGIN")?,
        now_ms(),
    )
}
pub fn validate_configuration() -> Result<()> {
    let required = std::env::var("TLSN_REQUIRE_CHALLENGE").as_deref() == Ok("true");
    if !required && std::env::var("TLSN_SHARED_SECRET").is_err() {
        return Ok(());
    }
    if std::env::var("TLSN_SHARED_SECRET")?.len() < 32 {
        return Err(eyre!("TLSN_SHARED_SECRET must contain at least 32 bytes"));
    }
    for name in ["SALTQUEUE_ORIGIN", "TLSN_PUBLIC_URL"] {
        let value = std::env::var(name)?;
        let url = url::Url::parse(&value)?;
        let local = url.host_str() == Some("127.0.0.1") || url.host_str() == Some("localhost");
        if value != url.origin().ascii_serialization()
            || (url.scheme() != "https" && !(local && url.scheme() == "http"))
        {
            return Err(eyre!(
                "{name} must be an HTTPS origin (loopback HTTP is allowed locally)"
            ));
        }
    }
    let directory = std::env::var("TLSN_CHALLENGE_DIR")?;
    if !std::path::Path::new(&directory).is_absolute() {
        return Err(eyre!("TLSN_CHALLENGE_DIR must be absolute"));
    }
    std::fs::create_dir_all(&directory)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(directory, std::fs::Permissions::from_mode(0o700))?;
    }
    Ok(())
}
/// Only configured release destinations are shown; no ticket is added to downloads.
fn companion_distribution() -> serde_json::Value {
    let android = std::env::var("TLSN_ANDROID_DOWNLOAD_URL").ok().zip(std::env::var("TLSN_ANDROID_SHA256").ok()).filter(|(value, digest)| {
        url::Url::parse(value).is_ok_and(|url| url.scheme() == "https" && url.username().is_empty() && url.password().is_none() && url.fragment().is_none() && url.query().is_none())
            && digest.len() == 64 && digest.bytes().all(|b| b.is_ascii_hexdigit())
    }).map(|(url, sha256)| serde_json::json!({"url":url,"sha256":sha256.to_ascii_lowercase()}));
    let ios = std::env::var("TLSN_IOS_INSTALL_URL").ok().filter(|value| {
        url::Url::parse(value).is_ok_and(|url| url.scheme() == "https" && matches!(url.host_str(), Some("apps.apple.com" | "testflight.apple.com")) && url.username().is_empty() && url.password().is_none() && url.fragment().is_none())
    }).map(|url| serde_json::json!({"url":url}));
    serde_json::json!({"android":android,"ios":ios})
}
pub async fn companion_handler() -> axum::response::Html<&'static str> {
    axum::response::Html(include_str!("companion.html"))
}
pub async fn reserve_attempt(
    ticket: &Ticket,
    role: &str,
    directory: &std::path::Path,
) -> Result<()> {
    static ATTEMPTS: std::sync::OnceLock<tokio::sync::Mutex<()>> = std::sync::OnceLock::new();
    let _guard = ATTEMPTS
        .get_or_init(|| tokio::sync::Mutex::new(()))
        .lock()
        .await;
    let path = directory.join(format!("{}-{}-attempts.json", ticket.session_id, role));
    let count = match tokio::fs::read(&path).await {
        Ok(bytes) => serde_json::from_slice::<u32>(&bytes)?,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => 0,
        Err(e) => return Err(e.into()),
    };
    if count >= 5 {
        return Err(eyre!(
            "Proof attempts exhausted; start a new Saltqueue session"
        ));
    }
    atomic_write(&path, &serde_json::to_vec(&(count + 1))?).await
}
#[derive(Deserialize)]
pub struct TicketRequest {
    pub ticket: String,
}
pub async fn ticket_handler(
    axum::Json(body): axum::Json<TicketRequest>,
) -> axum::response::Response {
    use axum::response::IntoResponse;
    match configured_ticket(&body.ticket) {
        Ok(ticket) => (
            [("Cache-Control", "no-store")],
            axum::Json(
                serde_json::json!({"challenge":ticket.challenge,"expiresAt":ticket.expires_at,"expertContinuation":ticket.expert_continuation,"browserAvailable":std::env::var("TLSN_BROWSER_ENABLED").as_deref()==Ok("true"),"companion":companion_distribution(),"returnUrl":format!("{}?challenge=return",url::Url::parse(&ticket.callback_url).unwrap().origin().ascii_serialization())}),
            ),
        )
            .into_response(),
        Err(_) => (axum::http::StatusCode::FORBIDDEN, "Challenge link rejected").into_response(),
    }
}
pub async fn status_handler(
    axum::Json(body): axum::Json<TicketRequest>,
) -> axum::response::Response {
    use axum::response::IntoResponse;
    match configured_ticket(&body.ticket) {
        Ok(ticket) => {
            let directory = std::env::var("TLSN_CHALLENGE_DIR").unwrap_or_default();
            let rejected = tokio::fs::try_exists(
                std::path::Path::new(&directory)
                    .join(format!("{}-callback.rejected", ticket.session_id)),
            )
            .await
            .unwrap_or(false);
            let submitted = tokio::fs::try_exists(
                std::path::Path::new(&directory)
                    .join(format!("{}-callback.delivered", ticket.session_id)),
            )
            .await
            .unwrap_or(false);
            let rejection_reason = if rejected {
                let path = std::path::Path::new(&directory).join(format!("{}-callback.rejected", ticket.session_id));
                let data: serde_json::Value = serde_json::from_slice(&tokio::fs::read(path).await.unwrap_or_default()).unwrap_or_default();
                if data["rejectionReason"] == "score_not_improved" { Some("score_not_improved") } else { None }
            } else { None };
            let play = if submitted {
                let path = std::path::Path::new(&directory)
                    .join(format!("{}-callback.delivered", ticket.session_id));
                let data: serde_json::Value =
                    serde_json::from_slice(&tokio::fs::read(path).await.unwrap_or_default())
                        .unwrap_or_default();
                let payload: serde_json::Value =
                    serde_json::from_str(data["body"]["payload"].as_str().unwrap_or_default())
                        .unwrap_or_default();
                let mut play = payload["play"].clone();
                if let Some(fields) = play.as_object_mut() {
                    fields.remove("accountId");
                }
                play
            } else {
                serde_json::Value::Null
            };
            let return_url = format!(
                "{}?challenge=return",
                url::Url::parse(&ticket.callback_url)
                    .unwrap()
                    .origin()
                    .ascii_serialization()
            );
            ([("Cache-Control","no-store")],axum::Json(serde_json::json!({"play":play,"returnUrl":return_url,"error":rejection_reason,"state":if submitted{"submitted"}else if rejected{"rejected"}else{"pending"}}))).into_response()
        }
        Err(_) => (axum::http::StatusCode::FORBIDDEN, "Challenge link rejected").into_response(),
    }
}
pub async fn landing_handler() -> axum::response::Html<&'static str> {
    axum::response::Html(include_str!("challenge.html"))
}
#[derive(Deserialize)]
pub struct QrRequest {
    pub ticket: String,
    pub verifier: String,
}
pub async fn qr_handler(axum::Json(body): axum::Json<QrRequest>) -> axum::response::Response {
    use axum::response::IntoResponse;
    let result = (|| -> Result<String> {
        configured_ticket(&body.ticket)?;
        let verifier = std::env::var("TLSN_PUBLIC_URL")?;
        if body.verifier != verifier {
            return Err(eyre!("wrong verifier"));
        }
        let mut link = url::Url::parse("tlsn-mobile://challenge")?;
        link.query_pairs_mut()
            .append_pair("ticket", &body.ticket)
            .append_pair("verifier", &verifier);
        Ok(qrcode::QrCode::new(link.as_str())?
            .render::<qrcode::render::svg::Color>()
            .min_dimensions(280, 280)
            .build())
    })();
    match result {
        Ok(svg) => (
            [
                ("Content-Type", "image/svg+xml"),
                ("Cache-Control", "no-store"),
            ],
            svg,
        )
            .into_response(),
        Err(_) => (axum::http::StatusCode::FORBIDDEN, "Challenge link rejected").into_response(),
    }
}
#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Chart {
    pub id: String,
    pub game: String,
    pub tier: String,
    pub song: String,
    pub chart_type: String,
    pub difficulty: String,
    pub starts_at: String,
    pub ends_at: String,
}
#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Ticket {
    pub version: String,
    #[serde(default)]
    pub expert_continuation: bool,
    #[serde(default)]
    pub record_rating_v1: bool,
    pub session_id: String,
    pub context: String,
    pub issued_at: u64,
    pub expires_at: u64,
    pub challenge: Chart,
    pub callback_url: String,
}
pub fn signature(secret: &str, purpose: &str, payload: &str) -> String {
    let mut mac = Hmac::<Sha256>::new_from_slice(secret.as_bytes())
        .expect("HMAC accepts arbitrary key lengths");
    mac.update(format!("saltqueue:tlsn:{purpose}:v1\n{payload}").as_bytes());
    hex::encode(mac.finalize().into_bytes())
}
pub fn verify_ticket(token: &str, secret: &str, origin: &str, now: u64) -> Result<Ticket> {
    if secret.len() < 32 || token.len() > 8192 {
        return Err(eyre!("invalid ticket"));
    }
    let (encoded, sig) = token
        .split_once('.')
        .ok_or_else(|| eyre!("invalid ticket"))?;
    let bytes = URL_SAFE_NO_PAD.decode(encoded)?;
    let payload = std::str::from_utf8(&bytes)?;
    let mut mac = Hmac::<Sha256>::new_from_slice(secret.as_bytes())?;
    mac.update(format!("saltqueue:tlsn:ticket:v1\n{payload}").as_bytes());
    mac.verify_slice(&hex::decode(sig)?)
        .map_err(|_| eyre!("invalid ticket signature"))?;
    let ticket: Ticket = serde_json::from_str(payload)?;
    uuid::Uuid::parse_str(&ticket.session_id)?;
    let callback = format!("{origin}/api/challenge/tlsn/callback/{}", ticket.session_id);
    if ticket.record_rating_v1 // Standalone callbacks require three proofs.
        || ticket.version != VERSION
        || ticket.context.len() > 2048
        || ticket.context.is_empty()
        || ticket.callback_url != callback
        || ticket.issued_at > now + 60000
        || ticket.expires_at <= now
        || !matches!(ticket.expires_at.checked_sub(ticket.issued_at), Some(1_800_000 | 3_600_000))
        || !["maimai", "chunithm"].contains(&ticket.challenge.game.as_str())
        || !["MASTER", "EXPERT"].contains(&ticket.challenge.tier.as_str())
    {
        return Err(eyre!("expired or mismatched ticket"));
    }
    Ok(ticket)
}
pub fn host(game: &str) -> Result<&'static str> {
    match game {
        "maimai" => Ok("maimaidx-eng.com"),
        "chunithm" => Ok("chunithm-net-eng.com"),
        _ => Err(eyre!("unknown game")),
    }
}

/// Authenticate the entire HTTP request except one exactly located session value.
/// Hash equality is insufficient if hidden duplicate headers can override the cookie.
pub fn request_binding(
    transcript: &PartialTranscript,
    commitments: &[TranscriptCommitment],
    ticket: &Ticket,
    role: &str,
) -> Result<(String, String)> {
    let hashes: Vec<_> = commitments
        .iter()
        .filter_map(|c| match c {
            TranscriptCommitment::Hash(hash) if hash.direction == Direction::Sent => Some(hash),
            _ => None,
        })
        .collect();
    if hashes.len() != 1 {
        return Err(eyre!("one session commitment required"));
    }
    let hash = hashes[0];
    if hash.hash.alg != tlsn::hash::HashAlgId::SHA256 {
        return Err(eyre!("invalid binding hash algorithm"));
    }
    let start = hash
        .idx
        .iter()
        .next()
        .ok_or_else(|| eyre!("empty commitment"))?
        .start;
    let end = hash.idx.end().ok_or_else(|| eyre!("empty commitment"))?;
    if end - start != hash.idx.len() || !(16..=4096).contains(&(end - start)) {
        return Err(eyre!("invalid session range"));
    }
    let sent = transcript.sent_unsafe();
    if end > sent.len()
        || !(0..start)
            .chain(end..sent.len())
            .all(|i| transcript.sent_authed().contains(&i))
        || (start..end).any(|i| transcript.sent_authed().contains(&i))
    {
        return Err(eyre!("unbound hidden request bytes"));
    }
    let before = std::str::from_utf8(&sent[..start])?;
    if !before.to_ascii_lowercase().ends_with("\r\ncookie: ") {
        return Err(eyre!("commitment is not the game session cookie"));
    }
    let after = std::str::from_utf8(&sent[end..])?;
    if !after.starts_with("\r\n") {
        return Err(eyre!("ambiguous cookie suffix"));
    }
    let request = format!("{before}PRIVATE_SESSION{after}");
    validate_request(&request, ticket, role)?;
    Ok((
        hex::encode(hash.hash.value.as_bytes()),
        request.lines().next().unwrap().into(),
    ))
}
fn validate_request(request: &str, ticket: &Ticket, role: &str) -> Result<()> {
    let mut lines = request.split("\r\n");
    let line = lines.next().ok_or_else(|| eyre!("missing request line"))?;
    let target = line
        .strip_prefix("GET ")
        .and_then(|s| s.strip_suffix(" HTTP/1.1"))
        .ok_or_else(|| eyre!("invalid request method"))?;
    let hostname = host(&ticket.challenge.game)?;
    let url = url::Url::parse(target)?;
    if url.scheme() != "https"
        || url.host_str() != Some(hostname)
        || url.port().is_some()
        || !url.username().is_empty()
        || url.password().is_some()
        || url.fragment().is_some()
    {
        return Err(eyre!("wrong game origin"));
    }
    let account = if ticket.challenge.game == "maimai" {
        "/maimai-mobile/friend/userFriendCode/"
    } else {
        "/mobile/index.php/friend/search/"
    };
    let record = if ticket.challenge.game == "maimai" {
        "/maimai-mobile/record/playlogDetail/"
    } else {
        "/mobile/record/playlogDetail/"
    };
    let rating = if ticket.challenge.game == "maimai" { "/maimai-mobile/home/" } else { "/mobile/home/" };
    if (role == "account"
        && (url.path().trim_end_matches('/') != account.trim_end_matches('/')
            || url.query().is_some()))
        || (role == "record" && url.path() != record)
        || (role == "rating" && (url.path() != rating || url.query().is_some()))
        || !["account", "rating", "record"].contains(&role)
    {
        return Err(eyre!("wrong proof endpoint"));
    }
    if role == "record" {
        let pairs: Vec<_> = url.query_pairs().collect();
        if ticket.challenge.game == "maimai"
            && (pairs.len() != 1 || pairs[0].0 != "idx" || pairs[0].1.is_empty())
            || ticket.challenge.game == "chunithm" && !pairs.is_empty()
        {
            return Err(eyre!("invalid record selection"));
        }
    }
    let mut headers = std::collections::HashMap::new();
    for line in &mut lines {
        if line.is_empty() {
            break;
        }
        let (name, value) = line
            .split_once(": ")
            .ok_or_else(|| eyre!("invalid header"))?;
        let name = name.to_ascii_lowercase();
        if ![
            "host",
            "cookie",
            "user-agent",
            "accept",
            "accept-encoding",
            "connection",
            "x-saltqueue-session",
        ]
        .contains(&name.as_str())
            || headers.insert(name, value).is_some()
        {
            return Err(eyre!("duplicate or unexpected header"));
        }
    }
    if lines.any(|s| !s.is_empty())
        || headers.get("host") != Some(&hostname)
        || headers.get("cookie") != Some(&"PRIVATE_SESSION")
        || headers.get("connection") != Some(&"close")
        || headers.get("accept-encoding") != Some(&"identity")
        || headers.get("x-saltqueue-session") != Some(&ticket.session_id.as_str())
    {
        return Err(eyre!("request does not bind the current challenge session"));
    }
    Ok(())
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Play {
    pub account_id: String,
    pub game: String,
    pub song: String,
    pub chart_type: String,
    pub difficulty: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub achievement: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub score: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub dx_score: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub rating: Option<String>,
    pub played_at: String,
}

#[derive(Clone, Copy, Debug, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum RecordField {
    Record,
    SongTitle,
    Difficulty,
    ChartType,
    PlayTime,
    Achievement,
    Score,
    DxScore,
}

#[derive(Clone, Copy, Debug, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum FieldIssue {
    Missing,
    Multiple,
    Invalid,
}

// Only record extraction creates this error. Keep all source values and raw
// parser errors out of it, including when a numeric conversion fails.
#[derive(Debug)]
pub struct RecordError {
    pub field: RecordField,
    pub issue: FieldIssue,
}

impl std::fmt::Display for RecordError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("could not parse game record")
    }
}
impl std::error::Error for RecordError {}

impl RecordField {
    fn extract(self, pattern: &str, text: &str) -> Result<String> {
        let re = regex::Regex::new(pattern)?;
        unique_capture(&re, text).map_err(|issue| {
            // A disclosed field with an unrecognized format is distinct from
            // an absent field. Hints affect diagnostics only, never acceptance.
            let malformed = match self {
                Self::PlayTime => {
                    text.contains(r#"class="v_b""#) || text.contains(r#"class="box01 w420""#)
                }
                Self::Achievement => text.contains(r#"class="playlog_achievement_txt"#),
                Self::Score => text.contains(r#"class="play_musicdata_score_text""#),
                Self::DxScore => text.contains("/playlog/deluxscore.png"),
                _ => false,
            };
            if matches!(issue, FieldIssue::Missing) && malformed {
                self.invalid().into()
            } else {
                RecordError { field: self, issue }.into()
            }
        })
    }

    fn invalid(self) -> RecordError {
        RecordError {
            field: self,
            issue: FieldIssue::Invalid,
        }
    }

    fn number(self, value: &str) -> Result<u32, RecordError> {
        value.parse().map_err(|_| self.invalid())
    }
}

fn single(pattern: &str, text: &str) -> Result<String> {
    let re = regex::Regex::new(pattern)?;
    unique_capture(&re, text).map_err(|issue| match issue {
        FieldIssue::Multiple => eyre!("ambiguous game field"),
        _ => eyre!("required game field missing"),
    })
}

fn unique_capture(re: &regex::Regex, text: &str) -> Result<String, FieldIssue> {
    // A wildcard such as [^>]* must never match across a disclosure gap.
    let mut values = text.split('\0').flat_map(|run| re.captures_iter(run));
    let value = values
        .next()
        .and_then(|v| v.get(1))
        .ok_or(FieldIssue::Missing)?
        .as_str()
        .to_owned();
    if values.next().is_some() {
        return Err(FieldIssue::Multiple);
    }
    Ok(value)
}
/// Only contiguous authenticated source bytes participate in field extraction.
fn authenticated_text(transcript: &PartialTranscript) -> Result<String> {
    let bytes = transcript.received_unsafe();
    let status = b"HTTP/1.1 200 OK\r\n";
    if !bytes.starts_with(status)
        || !(0..status.len()).all(|i| transcript.received_authed().contains(&i))
    {
        return Err(eyre!("game did not return HTTP 200"));
    }
    let public = |range: std::ops::Range<usize>| {
        range
            .clone()
            .all(|i| transcript.received_authed().contains(&i))
    };
    let header_end = bytes
        .windows(4)
        .position(|w| w == b"\r\n\r\n")
        .ok_or_else(|| eyre!("HTTP header boundary missing"))?
        + 4;
    let mut offset = status.len();
    let mut length = None;
    let mut chunked = false;
    for line in bytes[offset..header_end].split_inclusive(|b| *b == b'\n') {
        let end = offset + line.len();
        let header = line
            .strip_suffix(b"\r\n")
            .ok_or_else(|| eyre!("invalid response header"))?;
        if !public(end - 2..end) {
            return Err(eyre!("hidden response framing"));
        }
        if header.is_empty() {
            break;
        }
        let colon = header
            .iter()
            .position(|&b| b == b':')
            .ok_or_else(|| eyre!("invalid response header"))?;
        if !public(offset..offset + colon + 1) {
            return Err(eyre!("unbound response header"));
        }
        let name = http::HeaderName::from_bytes(&header[..colon])?;
        let value = &header[colon + 1..];
        for (i, &byte) in value.iter().enumerate() {
            if !transcript.received_authed().contains(&(offset + colon + 1 + i)) {
                if name != http::header::SET_COOKIE {
                    return Err(eyre!("hidden response framing"));
                }
            } else if (byte < 0x20 && byte != b'\t') || byte == 0x7f {
                return Err(eyre!("invalid response header value"));
            }
        }
        if name == http::header::CONTENT_LENGTH {
            let value = std::str::from_utf8(value)?.trim_matches([' ', '\t']);
            if length.is_some() || value.is_empty() || !value.bytes().all(|b| b.is_ascii_digit()) {
                return Err(eyre!("invalid or duplicate response length"));
            }
            length = Some(value.parse::<usize>()?);
        }
        if name == http::header::TRANSFER_ENCODING {
            let value = std::str::from_utf8(value)?.trim_matches([' ', '\t']);
            if chunked || !value.eq_ignore_ascii_case("chunked") {
                return Err(eyre!("unsupported response transfer encoding"));
            }
            chunked = true;
        }
        offset = end;
    }
    let mut bodies = Vec::new();
    if chunked {
        if length.is_some() {
            return Err(eyre!("ambiguous response framing"));
        }
        let mut at = header_end;
        loop {
            let end = bytes
                .get(at..)
                .ok_or_else(|| eyre!("incomplete chunk"))?
                .windows(2)
                .position(|w| w == b"\r\n")
                .ok_or_else(|| eyre!("hidden chunk size"))?
                + at;
            if !public(at..end + 2) {
                return Err(eyre!("hidden chunk size"));
            }
            if at == end || !bytes[at..end].iter().all(u8::is_ascii_hexdigit) {
                return Err(eyre!("invalid chunk size"));
            }
            let size = usize::from_str_radix(std::str::from_utf8(&bytes[at..end])?, 16)?;
            at = end + 2;
            let end = at
                .checked_add(size)
                .filter(|&end| end <= bytes.len() - 2)
                .ok_or_else(|| eyre!("invalid chunk size"))?;
            if bytes.get(end..end + 2) != Some(b"\r\n") || !public(end..end + 2) {
                return Err(eyre!("hidden chunk boundary"));
            }
            bodies.push(at..end);
            at = end + 2;
            if size == 0 {
                if at != bytes.len() {
                    return Err(eyre!("multiple HTTP responses"));
                }
                break;
            }
        }
    } else {
        let length = length.ok_or_else(|| eyre!("response length required"))?;
        if header_end.checked_add(length) != Some(bytes.len()) {
            return Err(eyre!("multiple or incomplete HTTP responses"));
        }
        bodies.push(header_end..bytes.len());
    }
    // The chunk framing above is authenticated. Only missing payload bytes
    // separate runs. A UTF-8 code point can itself straddle a chunk boundary.
    let mut text = Vec::new();
    for at in bodies.into_iter().flatten() {
        if transcript.received_authed().contains(&at) {
            text.push(bytes[at]);
        } else if text.last() != Some(&0) {
            text.push(0);
        }
    }
    Ok(String::from_utf8(text)?)
}
pub fn account_id(transcript: &PartialTranscript, game: &str) -> Result<String> {
    let text = authenticated_text(transcript)?;
    if game == "maimai" {
        single(
            r#"<div\s+class="see_through_block m_t_5 m_b_5 p_5 t_c f_15">\s*(\d{8,20})\s*</div>"#,
            &text,
        )
    } else {
        single(r#"Your Friend Code[^0-9\x00]{0,200}(\d{13})"#, &text)
    }
}
/// Parse only the authenticated current-player rating block. Hidden bytes, duplicate
/// blocks, malformed digits and peak/friend ratings cannot supply eligibility.
pub fn player_rating(transcript: &PartialTranscript, ticket: &Ticket) -> Result<String> {
    let text = authenticated_text(transcript)?;
    let chart = &ticket.challenge;
    let name = if chart.game == "maimai" { "rating_block" } else { "player_rating_num_block" };
    let start_re = regex::Regex::new(&format!(r#"<div\s+class="{name}">"#))?;
    let starts: Vec<_> = start_re.find_iter(&text).collect();
    if starts.len() != 1 { return Err(eyre!("current rating missing or ambiguous")); }
    let start = starts[0].start();
    let tail = &text[start..];
    let tags = regex::Regex::new(r"</?div\b[^>]*>")?;
    let mut depth = 0_i32;
    let mut block = None;
    for tag in tags.find_iter(tail) {
        if tag.end() > 4096 { return Err(eyre!("current rating block is too large")); }
        depth += if tag.as_str().starts_with("</") { -1 } else { 1 };
        if depth == 0 { block = Some(&tail[..tag.end()]); break; }
    }
    let block = block.ok_or_else(|| eyre!("incomplete current rating"))?;
    if block.contains('\0') { return Err(eyre!("rating must be fully authenticated")); }
    let rating = if chart.game == "maimai" {
        single(r#"^<div\s+class="rating_block">\s*(\d{1,5})\s*</div>$"#, block)?
    } else {
        let images = regex::Regex::new(r"<img\b[^>]*>")?;
        let source = r#"\bsrc="https://chunithm-net-eng\.com/mobile/images/rating/rating_[a-z]+_(0[0-9]|comma)\.png""#;
        let mut value = String::new();
        for image in images.find_iter(block) {
            let digit = single(source, image.as_str())?;
            if digit == "comma" { value.push('.'); }
            else { value.push(char::from(b'0' + digit.parse::<u8>()?)); }
        }
        let markup = regex::Regex::new(r"</?div\b[^>]*>|<img\b[^>]*>|\s+")?;
        if !markup.replace_all(block, "").is_empty() { return Err(eyre!("unexpected rating content")); }
        value
    };
    validate_rating(&rating, chart, ticket.expert_continuation)?;
    Ok(rating)
}
fn validate_rating(rating: &str, chart: &Chart, expert_continuation: bool) -> Result<()> {
    let mai = chart.game == "maimai";
    let pattern = if mai { r"^\d{1,5}$" } else { r"^\d{1,2}\.\d{2}$" };
    if !regex::Regex::new(pattern)?.is_match(rating) { return Err(eyre!("invalid current rating")); }
    let value: u32 = rating.replace('.', "").parse()?;
    // MASTER is open entry; current rating is still authenticated for both tiers.
    let below_expert_ceiling = value < if mai { 15200 } else { 1600 };
    if chart.tier != "MASTER" && !(chart.tier == "EXPERT" && (below_expert_ceiling || expert_continuation)) { return Err(eyre!("rating does not qualify for EXPERT; MASTER is open to everyone")); }
    Ok(())
}
/// A signed managed maimai ticket can authorize two proof IDs. Both fields
/// must come from the same authenticated play-detail response.
pub fn record_fields(transcript: &PartialTranscript, ticket: &Ticket) -> Result<(Option<String>, Play)> {
    let play = parse_play(transcript, ticket)?;
    let rating = if ticket.record_rating_v1 {
        if ticket.challenge.game != "maimai" { return Err(eyre!("unsupported combined record")); }
        Some(player_rating(transcript, ticket)?)
    } else { None };
    Ok((rating, play))
}

pub fn parse_play(transcript: &PartialTranscript, ticket: &Ticket) -> Result<Play> {
    use RecordField::*;
    let text = authenticated_text(transcript).map_err(|error| {
        if error.is::<std::string::FromUtf8Error>() {
            Record.invalid().into()
        } else {
            error
        }
    })?;
    let mai = ticket.challenge.game == "maimai";
    let song = if mai {
        SongTitle.extract(
            r#"<div\s+class="basic_block m_5 m_t_17 m_r_60 p_5 p_l_10 f_13 break">(?:[^\x00]{0,500}?</div>\s*</div>)?\s*([^<>\x00]+)</div>"#,
            &text,
        )?
    } else {
        SongTitle.extract(
            r#"<div\s+class="play_musicdata_title">([^<>\x00]+)</div>"#,
            &text,
        )?
    };
    let song = html_escape::decode_html_entities(song.trim()).into_owned();
    let difficulty = if mai {
        Difficulty.extract(
            r#"src="https://maimaidx-eng\.com/maimai-mobile/img/diff_(basic|advanced|expert|master|remaster)\.png"#,
            &text,
        )?
    } else {
        Difficulty.extract(
            r#"src="https://chunithm-net-eng\.com/mobile/images/musiclevel_(basic|advanced|expert|master|ultima)\.png"#,
            &text,
        )?
    };
    let difficulty = if difficulty == "remaster" {
        "Re:MASTER".into()
    } else {
        difficulty.to_uppercase()
    };
    let chart_type = if mai {
        if ChartType.extract(
            r#"src="https://maimaidx-eng\.com/maimai-mobile/img/music_(dx|standard)\.png"#,
            &text,
        )? == "dx"
        {
            "DX"
        } else {
            "STD"
        }
    } else {
        "STD"
    };
    let date = if mai {
        PlayTime.extract(
            r#"<span\s+class="v_b">\s*(\d{4}/\d{2}/\d{2} \d{2}:\d{2})\s*</span>"#,
            &text,
        )?
    } else {
        PlayTime.extract(r#"<div\s+class="box01 w420">\s*<div\s+class="box_inner01">\s*(\d{4}/\d{2}/\d{2} \d{2}:\d{2})\s*</div>"#, &text)?
    };
    // International portals render Japan time. Cross-check live dates against
    // maimai's epoch record id in device validation before rollout.
    let local = chrono::NaiveDateTime::parse_from_str(&date, "%Y/%m/%d %H:%M")
        .map_err(|_| PlayTime.invalid())?;
    use chrono::TimeZone;
    let stamp = chrono::FixedOffset::east_opt(9 * 3600)
        .unwrap()
        .from_local_datetime(&local)
        .single()
        .ok_or_else(|| PlayTime.invalid())?;
    let starts = chrono::DateTime::parse_from_rfc3339(&ticket.challenge.starts_at)?;
    let ends = chrono::DateTime::parse_from_rfc3339(&ticket.challenge.ends_at)?;
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)?
        .as_millis() as i64;
    if song != ticket.challenge.song
        || difficulty != ticket.challenge.difficulty
        || chart_type != ticket.challenge.chart_type
        || stamp < starts
        || stamp >= ends
        || stamp.timestamp_millis() > now
    {
        return Err(eyre!("play does not match challenge"));
    }
    let (achievement, score) = if mai {
        // The page can render a plain percentage or style the fraction separately.
        // Match one whole element before extracting its two numeric components.
        let achievement = Achievement.extract(
            r#"(<div\s+class="playlog_achievement_txt t_r">\s*\d{1,3}\s*<span\s+class="f_20">\s*\.\d{4}%\s*</span>\s*</div>|<div\s+class="playlog_achievement_txt(?: t_r)?">\s*\d{1,3}\.\d{4}%\s*</div>)"#,
            &text,
        )?;
        let raw = Achievement.extract(r#">\s*(\d{1,3})\s*[<.]"#, &achievement)?;
        let fraction = Achievement.extract(r"\.(\d{4})%", &achievement)?;
        let value = format!("{raw}.{fraction}");
        if Achievement.number(&raw)? * 10000 + Achievement.number(&fraction)? > 1010000 {
            return Err(Achievement.invalid().into());
        }
        (Some(value), None)
    } else {
        let raw = Score.extract(
            r#"<div\s+class="play_musicdata_score_text">([0-9,]+)</div>"#,
            &text,
        )?
        .replace(',', "");
        if Score.number(&raw)? > 1010000 {
            return Err(Score.invalid().into());
        }
        (None, Some(raw))
    };
    let dx_score = if mai {
        // New personal bests have one optional SEGA badge between the label and score.
        // Match the pair together so the numerator and limit come from the same field.
        let pair = DxScore.extract(concat!(
            r#"<img\s+(?:class="[\w -]+"\s+)?src="https://maimaidx-eng\.com/maimai-mobile/img/playlog/deluxscore\.png"[^<>]*>\s*"#,
            r#"(?:<img\s+src="https://maimaidx-eng\.com/maimai-mobile/img/playlog/newrecord\.png"(?:\s+class="[a-zA-Z0-9_ -]+")?\s*/?>\s*)?"#,
            r#"<div\s+class="white p_r_5 f_15 f_r">\s*([0-9,]+\s*/\s*[0-9,]+)\s*</div>"#,
        ), &text)?;
        let (raw, maximum) = pair.split_once('/').ok_or_else(|| DxScore.invalid())?;
        let raw = raw.trim().replace(',', "");
        let maximum = maximum.trim().replace(',', "");
        let value = DxScore.number(&raw)?;
        let maximum = DxScore.number(&maximum)?;
        if maximum == 0 || maximum > 9_999_999 || value > maximum {
            return Err(DxScore.invalid().into());
        }
        Some(raw)
    } else { None };
    Ok(Play {
        account_id: String::new(),
        game: ticket.challenge.game.clone(),
        song,
        chart_type: chart_type.into(),
        difficulty,
        achievement,
        score,
        dx_score,
        rating: None,
        played_at: stamp.to_rfc3339(),
    })
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VerifiedPart {
    pub ticket: String,
    pub role: String,
    pub proof_id: String,
    pub binding: String,
    pub account_id: Option<String>,
    #[serde(default)]
    pub rating: Option<String>,
    pub play: Option<Play>,
}
/// Files are written only after cryptographic acceptance; clients cannot upload parts.
pub async fn record_part(
    ticket: &Ticket,
    part: VerifiedPart,
    secret: &str,
    directory: &std::path::Path,
) -> Result<()> {
    static WRITES: std::sync::OnceLock<tokio::sync::Mutex<()>> = std::sync::OnceLock::new();
    let _guard = WRITES
        .get_or_init(|| tokio::sync::Mutex::new(()))
        .lock()
        .await;
    tokio::fs::create_dir_all(directory).await?;
    if !["account", "rating", "record"].contains(&part.role.as_str()) {
        return Err(eyre!("invalid proof role"));
    }
    let outbox = directory.join(format!("{}-callback.json", ticket.session_id));
    if tokio::fs::try_exists(&outbox).await?
        || tokio::fs::try_exists(outbox.with_extension("delivered")).await?
    {
        return Ok(());
    }
    if tokio::fs::try_exists(outbox.with_extension("rejected")).await?
        || tokio::fs::try_exists(outbox.with_extension("expired")).await?
    {
        return Err(eyre!(
            "Challenge submission is closed; start a new Saltqueue session"
        ));
    }
    let destination = directory.join(format!("{}-{}.json", ticket.session_id, part.role));
    let mut parts = vec![part.clone()];
    for role in ["account", "rating", "record"] {
        if role == part.role { continue; }
        let path = directory.join(format!("{}-{role}.json", ticket.session_id));
        let other = match tokio::fs::read(path).await {
            Ok(bytes) => serde_json::from_slice::<VerifiedPart>(&bytes)?,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => continue,
            Err(e) => return Err(e.into()),
        };
        if other.ticket != part.ticket || other.binding != part.binding || other.role != role
            || other.proof_id == part.proof_id || parts.iter().any(|p| p.proof_id == other.proof_id) {
            return Err(eyre!("account, rating and play session bindings differ"));
        }
        parts.push(other);
    }
    atomic_write(&destination, &serde_json::to_vec(&part)?).await?;
    if parts.len() != 3 { return Ok(()); }
    let account = parts.iter().find(|p| p.role == "account").ok_or_else(|| eyre!("missing identity proof"))?;
    let record = parts.iter().find(|p| p.role == "record").ok_or_else(|| eyre!("missing score proof"))?;
    let rating = parts.iter().find(|p| p.role == "rating").and_then(|p| p.rating.as_deref()).ok_or_else(|| eyre!("missing rating proof"))?;
    validate_rating(rating, &ticket.challenge, ticket.expert_continuation)?;
    let mut play = record.play.clone().ok_or_else(|| eyre!("missing play"))?;
    play.account_id = account.account_id.clone().ok_or_else(|| eyre!("missing stable identity"))?;
    play.rating = Some(rating.to_owned());
    let verified_at = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)?
        .as_millis() as u64;
    let payload=serde_json::json!({"version":VERSION,"sessionId":ticket.session_id,"context":ticket.context,
        "challengeId":ticket.challenge.id,"verifiedAt":verified_at,"binding":part.binding,
        "proofIds":parts.iter().map(|p| &p.proof_id).collect::<Vec<_>>(),"play":play}).to_string();
    let envelope =
        serde_json::json!({"payload":payload,"signature":signature(secret,"result",&payload)});
    let pending = serde_json::json!({"url":ticket.callback_url,"body":envelope,"expiresAt":ticket.expires_at});
    atomic_write(&outbox, &serde_json::to_vec(&pending)?).await?;
    drop(_guard);
    if let Err(error) = deliver(&outbox).await {
        tracing::warn!("challenge callback queued for retry: {error}");
    }
    Ok(())
}
pub(crate) async fn atomic_write(path: &std::path::Path, bytes: &[u8]) -> Result<()> {
    use tokio::io::AsyncWriteExt;
    let temporary = path.with_extension(format!("{}.tmp", uuid::Uuid::new_v4()));
    let mut options = tokio::fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    options.mode(0o600);
    let mut file = options.open(&temporary).await?;
    file.write_all(bytes).await?;
    file.sync_all().await?;
    tokio::fs::rename(&temporary, path).await?;
    let parent = path
        .parent()
        .ok_or_else(|| eyre!("missing state directory"))?
        .to_owned();
    tokio::task::spawn_blocking(move || std::fs::File::open(parent)?.sync_all()).await??;
    Ok(())
}
/// Delete only this service's UUID-named state files after 72 hours. This is
/// longer than any ticket lifetime, including pending delivery retries. Unknown
/// files and symlinks are never followed or removed.
pub async fn cleanup_state(directory: &std::path::Path, now: std::time::SystemTime) -> Result<usize> {
    let known = regex::Regex::new(r"^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}-(?:(?:account|rating|record)(?:-attempts)?|browser-count|callback)(?:\.(?:json|delivered|rejected|expired)|\.[0-9a-f-]{36}\.tmp)$")?;
    let mut entries = tokio::fs::read_dir(directory).await?;
    let mut removed = 0;
    while let Some(entry) = entries.next_entry().await? {
        if !known.is_match(&entry.file_name().to_string_lossy()) || !entry.file_type().await?.is_file() { continue; }
        let modified = entry.metadata().await?.modified()?;
        if now.duration_since(modified).unwrap_or_default() < std::time::Duration::from_secs(72 * 3600) { continue; }
        match tokio::fs::remove_file(entry.path()).await {
            Ok(()) => removed += 1,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {},
            Err(error) => return Err(error.into()),
        }
    }
    Ok(removed)
}
pub async fn deliver(path: &std::path::Path) -> Result<()> {
    static DELIVERY: std::sync::OnceLock<tokio::sync::Mutex<()>> = std::sync::OnceLock::new();
    let _guard = DELIVERY
        .get_or_init(|| tokio::sync::Mutex::new(()))
        .lock()
        .await;
    if !tokio::fs::try_exists(path).await? {
        return Ok(());
    }

    let mut data: serde_json::Value = serde_json::from_slice(&tokio::fs::read(path).await?)?;
    if data["expiresAt"].as_u64().unwrap_or_default() <= now_ms() {
        tokio::fs::rename(path, path.with_extension("expired")).await?;
        return Ok(());
    }
    let response = reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(std::time::Duration::from_secs(15))
        .build()?
        .post(
            data["url"]
                .as_str()
                .ok_or_else(|| eyre!("missing callback URL"))?,
        )
        .json(&data["body"])
        .send()
        .await?;
    if response.status().is_client_error()
        && response.status() != reqwest::StatusCode::TOO_MANY_REQUESTS
        && response.status() != reqwest::StatusCode::REQUEST_TIMEOUT
    {
        // Persist only an allowlisted business outcome; never store arbitrary callback bodies.
        let mut response = response;
        let mut bytes = Vec::new();
        while let Some(chunk) = response.chunk().await? {
            if bytes.len() + chunk.len() > 2048 { bytes.clear(); break; }
            bytes.extend_from_slice(&chunk);
        }
        if serde_json::from_slice::<serde_json::Value>(&bytes).ok().is_some_and(|v| v["error"] == "score_not_improved") {
            data["rejectionReason"] = serde_json::json!("score_not_improved");
            atomic_write(path, &serde_json::to_vec(&data)?).await?;
        }
        tokio::fs::rename(path, path.with_extension("rejected")).await?;
        return Ok(());
    }
    if !response.status().is_success() {
        return Err(eyre!("callback delivery rejected ({})", response.status()));
    }
    tokio::fs::rename(path, path.with_extension("delivered")).await?;
    Ok(())
}

#[cfg(test)]
mod policy_tests {
    use super::*;
    use tlsn::{
        hash::{Blinder, HashAlgId, HashProvider},
        transcript::{
            hash::{hash_plaintext, PlaintextHash},
            Subsequence,
        },
    };
    const SECRET: &str = "local-test-key-with-at-least-32-bytes";
    fn rating_response(body: &str) -> PartialTranscript {
        source(&format!("HTTP/1.1 200 OK\r\n\r\n{body}"))
    }
    fn chuni_rating(whole: &str, fraction: &str) -> String {
        let images = |digits: &str| digits.chars().map(|d| format!(r#"<img src="https://chunithm-net-eng.com/mobile/images/rating/rating_silver_0{d}.png">"#)).collect::<String>();
        format!(r#"<div class="player_rating_num_block">{}<div class="player_rating_comma"><img src="https://chunithm-net-eng.com/mobile/images/rating/rating_silver_comma.png"></div>{}</div>"#, images(whole), images(fraction))
    }
    #[test]
    fn rating_is_authenticated_master_is_open_and_expert_ceiling_is_enforced() {
        let mut t = ticket();
        for (game, low, high) in [("maimai", "15199", "15200"), ("chunithm", "15.99", "16.00")] {
            t.challenge.game = game.into();
            let markup = |rating: &str| if game == "maimai" { format!(r#"<div class="rating_block">{rating}</div>"#) } else { let (whole, fraction) = rating.split_once('.').unwrap(); chuni_rating(whole, fraction) };
            t.challenge.tier = "EXPERT".into(); t.expert_continuation = false;
            assert_eq!(player_rating(&rating_response(&markup(low)), &t).unwrap(), low);
            assert!(player_rating(&rating_response(&markup(high)), &t).is_err());
            t.expert_continuation = true;
            assert_eq!(player_rating(&rating_response(&markup(high)), &t).unwrap(), high);
            t.challenge.tier = "MASTER".into();
            t.expert_continuation = false;
            assert_eq!(player_rating(&rating_response(&markup(low)), &t).unwrap(), low);
            assert_eq!(player_rating(&rating_response(&markup(high)), &t).unwrap(), high);
            let reset = if game == "maimai" { "0" } else { "0.00" };
            assert_eq!(player_rating(&rating_response(&markup(reset)), &t).unwrap(), reset);
            assert!(player_rating(&rating_response(&markup(if game == "maimai" { "NaN" } else { "Na.N" })), &t).is_err());
            assert!(player_rating(&rating_response(&(markup(high) + &markup(high))), &t).is_err());
            assert!(player_rating(&PartialTranscript::new(0, 300), &t).is_err());
        }
        let mut chuni = chuni_rating("16", "00");
        chuni = chuni.replace("rating_silver_01", "rating_silver_11");
        assert!(player_rating(&rating_response(&chuni), &t).is_err());
        assert!(player_rating(&rating_response(&chuni_rating("16", "00").replace("chunithm-net-eng.com", "evil.test")), &t).is_err());
        for invalid in ["", "-1", "16", "16.000", "NaN"] { assert!(validate_rating(invalid, &t.challenge, true).is_err()); }
    }
    #[test]
    fn rating_endpoint_and_cookie_binding_cannot_be_substituted() {
        let t = ticket();
        let (account, hashes) = bound(&request(&t));
        assert!(request_binding(&account, &hashes, &t, "rating").is_err());
        let home = request(&t).replace("/maimai-mobile/friend/userFriendCode/", "/maimai-mobile/home/");
        let (rating, hashes) = bound(&home);
        assert!(request_binding(&rating, &hashes, &t, "rating").is_ok());
        assert!(request_binding(&rating, &hashes, &t, "account").is_err());
    }
    #[tokio::test]
    async fn preserves_non_improvement_as_a_terminal_delivery_outcome() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            let (mut socket, _) = listener.accept().await.unwrap();
            let mut request = [0u8; 4096];
            socket.read(&mut request).await.unwrap();
            let body = r#"{"error":"score_not_improved"}"#;
            socket.write_all(format!("HTTP/1.1 409 Conflict\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}", body.len(), body).as_bytes()).await.unwrap();
            socket.shutdown().await.unwrap();
        });
        let dir = std::env::temp_dir().join(format!("tlsn-outcome-{}", uuid::Uuid::new_v4()));
        tokio::fs::create_dir_all(&dir).await.unwrap();
        let path = dir.join("test-callback.json");
        atomic_write(&path, &serde_json::to_vec(&serde_json::json!({"url":format!("http://{address}/callback"),"body":{},"expiresAt":now_ms()+60000})).unwrap()).await.unwrap();
        deliver(&path).await.unwrap();
        server.await.unwrap();
        assert!(!path.exists());
        let rejected: serde_json::Value = serde_json::from_slice(&tokio::fs::read(path.with_extension("rejected")).await.unwrap()).unwrap();
        assert_eq!(rejected["rejectionReason"], "score_not_improved");
        deliver(&path).await.unwrap(); // A rejected callback is never retried.
        tokio::fs::remove_dir_all(dir).await.unwrap();
    }

    #[tokio::test]
    async fn private_state_retention_is_bounded_and_does_not_delete_unknown_files() {
        let dir = std::env::temp_dir().join(format!("challenge-retention-{}", uuid::Uuid::new_v4()));
        tokio::fs::create_dir_all(&dir).await.unwrap();
        let id = uuid::Uuid::new_v4();
        let names = ["account.json", "rating.json", "record.json", "browser-count.json", "account-attempts.json", "callback.json", "callback.delivered", "callback.rejected", "callback.expired"];
        let old = std::time::SystemTime::now() - std::time::Duration::from_secs(73 * 3600);
        for name in names {
            let path = dir.join(format!("{id}-{name}"));
            std::fs::File::create(path).unwrap().set_modified(old).unwrap();
        }
        let fresh = dir.join(format!("{}-account.json", uuid::Uuid::new_v4()));
        tokio::fs::write(&fresh, b"fresh").await.unwrap();
        let unknown = dir.join("operator-backup.json");
        std::fs::File::create(&unknown).unwrap().set_modified(old).unwrap();
        assert_eq!(cleanup_state(&dir, std::time::SystemTime::now()).await.unwrap(), 9);
        assert!(fresh.exists() && unknown.exists());
        assert_eq!(cleanup_state(&dir, std::time::SystemTime::now()).await.unwrap(), 0);
        tokio::fs::remove_dir_all(dir).await.unwrap();
    }
    #[test]
    fn chunithm_date_must_be_the_authenticated_play_date_element() {
        let mut t = ticket(); t.challenge.game = "chunithm".into(); t.challenge.chart_type = "STD".into();
        let body = r#"<div class="play_musicdata_title">Test &amp; Song</div><img src="https://chunithm-net-eng.com/mobile/images/musiclevel_master.png"><div class="play_musicdata_score_text">1,007,235</div>"#;
        let date = r#"<div class="box01 w420"><div class="box_inner01">2026/12/08 23:34</div></div>"#;
        let response = |tail: &str| source(&format!("HTTP/1.1 200 OK\r\n\r\n{body}{tail}"));
        assert_eq!(parse_play(&response(&format!("{date}<aside>2026/11/01 12:34</aside><div class=\"box_inner01\">2026/11/02 12:34</div>")), &t).unwrap().played_at, "2026-12-08T23:34:00+09:00");
        for tail in ["<aside>2026/12/08 23:34</aside>".into(), format!("{date}{date}"), format!("{}<aside>2026/12/08 23:34</aside>", date.replace("2026/12/08", "2026/11/01")), r#"<div class="play_datalist_date">2026/12/08 23:34</div>"#.into(), r#"<div class="box_inner01">2026/12/08 23:34</div>"#.into(), date.replace("2026/12/08", "2026/12/32")] { assert!(parse_play(&response(&tail), &t).is_err()); }
    }
    fn ticket() -> Ticket {
        Ticket {
            version: VERSION.into(),
            expert_continuation: false,
            record_rating_v1: false,
            session_id: uuid::Uuid::new_v4().to_string(),
            context: "server-issued-context".into(),
            issued_at: now_ms() - 1000,
            expires_at: now_ms() - 1000 + 1800000,
            challenge: Chart {
                id: "2026-12-maimai-MASTER".into(),
                game: "maimai".into(),
                tier: "MASTER".into(),
                song: "Test & Song".into(),
                chart_type: "DX".into(),
                difficulty: "MASTER".into(),
                starts_at: "2026-12-01T00:00:00+07:00".into(),
                ends_at: "2027-01-01T00:00:00+07:00".into(),
            },
            callback_url: String::new(),
        }
    }
    fn token(t: &Ticket) -> String {
        let p = serde_json::to_string(t).unwrap();
        format!(
            "{}.{}",
            URL_SAFE_NO_PAD.encode(p.as_bytes()),
            signature(SECRET, "ticket", &p)
        )
    }
    fn source(text: &str) -> PartialTranscript {
        let (headers, body) = text.split_once("\r\n\r\n").unwrap();
        let text = format!("{headers}\r\nContent-Length: {}\r\n\r\n{body}", body.len());
        let mut t = PartialTranscript::new(0, text.len());
        t.union_subsequence(
            Direction::Received,
            &Subsequence::new((0..text.len()).into(), text.as_bytes().to_vec()).unwrap(),
        );
        t
    }
    fn request(t: &Ticket) -> String {
        format!("GET https://maimaidx-eng.com/maimai-mobile/friend/userFriendCode/ HTTP/1.1\r\nHost: maimaidx-eng.com\r\nCookie: userId=abcdefghijklmnop12345678\r\nAccept-Encoding: identity\r\nConnection: close\r\nX-Saltqueue-Session: {}\r\n\r\n",t.session_id)
    }
    fn bound(req: &str) -> (PartialTranscript, Vec<TranscriptCommitment>) {
        let start = req.find("Cookie: ").unwrap() + 8;
        let end = req[start..].find("\r\n").unwrap() + start;
        let mut t = PartialTranscript::new(req.len(), 0);
        for r in [0..start, end..req.len()] {
            t.union_subsequence(
                Direction::Sent,
                &Subsequence::new(r.clone().into(), req.as_bytes()[r].to_vec()).unwrap(),
            );
        }
        let provider = HashProvider::default();
        let blinder = Blinder::from_bytes([7; 16]);
        let hash = hash_plaintext(
            provider.get(&HashAlgId::SHA256).unwrap(),
            &req.as_bytes()[start..end],
            &blinder,
        );
        (
            t,
            vec![TranscriptCommitment::Hash(PlaintextHash {
                direction: Direction::Sent,
                idx: (start..end).into(),
                hash,
            })],
        )
    }
    #[test]
    fn ticket_signature_context_lifetime_and_callback_are_enforced() {
        let mut t = ticket();
        t.callback_url = format!(
            "https://queue.test/api/challenge/tlsn/callback/{}",
            t.session_id
        );
        assert!(verify_ticket(&token(&t), SECRET, "https://queue.test", now_ms()).is_ok());
        assert!(verify_ticket(&token(&t), SECRET, "https://other.test", now_ms()).is_err());
        assert!(verify_ticket(&token(&t), SECRET, "https://queue.test", t.expires_at).is_err());
        let p = serde_json::to_string(&t).unwrap();
        let wrong = format!(
            "{}.{}",
            URL_SAFE_NO_PAD.encode(p.as_bytes()),
            signature(SECRET, "result", &p)
        );
        assert!(verify_ticket(&wrong, SECRET, "https://queue.test", now_ms()).is_err());
    }
    #[test]
    fn binding_is_exactly_the_hidden_authenticated_cookie() {
        let t = ticket();
        let req = request(&t);
        let (transcript, hashes) = bound(&req);
        assert!(request_binding(&transcript, &hashes, &t, "account").is_ok());
        assert!(request_binding(&transcript, &hashes, &t, "record").is_err());
        assert!(request_binding(&transcript, &[], &t, "account").is_err());
        let mut other = t.clone();
        other.session_id = uuid::Uuid::new_v4().to_string();
        assert!(request_binding(&transcript, &hashes, &other, "account").is_err());
        for changed in [
            req.replace(
                "Connection: close",
                "Cookie: userId=override\r\nConnection: close",
            ),
            req.replace(
                "Connection: close",
                "X-Injected: value\r\nConnection: close",
            ),
            req.replace(
                "GET https://maimaidx-eng.com/",
                "GET https://attacker.test/",
            ),
        ] {
            let (partial, hashes) = bound(&changed);
            assert!(request_binding(&partial, &hashes, &t, "account").is_err());
        }
    }
    #[test]
    fn source_identity_requires_authenticated_bytes_and_success_status() {
        let html="HTTP/1.1 200 OK\r\n\r\n<div class=\"see_through_block m_t_5 m_b_5 p_5 t_c f_15\">1234567890123</div>";
        assert_eq!(
            account_id(&source(html), "maimai").unwrap(),
            "1234567890123"
        );
        assert!(account_id(&PartialTranscript::new(0, html.len()), "maimai").is_err());
        assert!(account_id(&source(&html.replace("200 OK", "302 Found")), "maimai").is_err());
        assert!(account_id(&source(&format!("{html}{html}")), "maimai").is_err());
        assert_eq!(
            account_id(
                &source("HTTP/1.1 200 OK\r\n\r\nYour Friend Code： <span>8075509420941</span>"),
                "chunithm"
            )
            .unwrap(),
            "8075509420941"
        );
    }
    #[test]
    fn exact_chart_score_and_month_are_checked_on_source_bytes() {
        let t = ticket();
        let html="HTTP/1.1 200 OK\r\n\r\n<div class=\"basic_block m_5 m_t_17 m_r_60 p_5 p_l_10 f_13 break\">TRACK 1</div></div>Test &amp; Song</div><img src=\"https://maimaidx-eng.com/maimai-mobile/img/diff_master.png\"><img src=\"https://maimaidx-eng.com/maimai-mobile/img/music_dx.png\"><span class=\"v_b\">2026/12/08 23:34</span><div class=\"playlog_achievement_txt t_r\">99<span class=\"f_20\">.7376%</span></div><img src=\"https://maimaidx-eng.com/maimai-mobile/img/playlog/deluxscore.png\"><div class=\"white p_r_5 f_15 f_r\">2,458 / 2,781</div>";
        let play = parse_play(&source(html), &t).unwrap();
        assert_eq!(play.achievement.as_deref(), Some("99.7376"));
        assert_eq!(play.dx_score.as_deref(), Some("2458"));
        assert_eq!(play.played_at, "2026-12-08T23:34:00+09:00");
        for changed in [
            html.replace("Test &amp; Song", "Other"),
            html.replace("diff_master", "diff_expert"),
            html.replace("music_dx", "music_standard"),
            html.replace("2026/12/08", "2026/11/08"),
            html.replace(">99<span", ">102<span"),
            html.replace("2,458", "2,999"),
            html.replace("deluxscore.png", "other.png"),
        ] {
            assert!(parse_play(&source(&changed), &t).is_err());
        }
    }
    #[test]
    fn refuses_pipelined_responses_and_unauthenticated_framing() {
        let body = "Your Friend Code： 8075509420941";
        let first = format!(
            "HTTP/1.1 200 OK\r\nContent-Length: {}\r\n\r\n{body}",
            body.len()
        );
        let joined = format!("{first}{first}");
        let mut t = PartialTranscript::new(0, joined.len());
        t.union_subsequence(
            Direction::Received,
            &Subsequence::new((0..joined.len()).into(), joined.as_bytes().to_vec()).unwrap(),
        );
        assert!(account_id(&t, "chunithm").is_err());
        let response=format!("HTTP/1.1 200 OK\r\nContent-Length: {}\r\nSet-Cookie: private-auth-secret\r\n\r\n{body}",body.len());
        let start = response.find("private-auth-secret").unwrap();
        let end = start + "private-auth-secret".len();
        let mut t = PartialTranscript::new(0, response.len());
        for r in [0..start, end..response.len()] {
            t.union_subsequence(
                Direction::Received,
                &Subsequence::new(r.clone().into(), response.as_bytes()[r].to_vec()).unwrap(),
            );
        }
        assert_eq!(account_id(&t, "chunithm").unwrap(), "8075509420941");
        let chunked = format!(
            "HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n{:x}\r\n{body}\r\n0\r\n\r\n",
            body.len()
        );
        let mut t = PartialTranscript::new(0, chunked.len());
        t.union_subsequence(
            Direction::Received,
            &Subsequence::new((0..chunked.len()).into(), chunked.as_bytes().to_vec()).unwrap(),
        );
        assert_eq!(account_id(&t, "chunithm").unwrap(), "8075509420941");
    }
    #[test]
    fn standard_master_accepts_formatted_fields_across_chunks() {
        let mut t = ticket();
        t.challenge.song = "Calamity Fortune".into();
        t.challenge.chart_type = "STD".into();
        let body = concat!(
            r#"<div class="basic_block m_5 m_t_17 m_r_60 p_5 p_l_10 f_13 break">Calamity Fortune</div>"#,
            r#"<img src="https://maimaidx-eng.com/maimai-mobile/img/diff_master.png">"#,
            r#"<img src="https://maimaidx-eng.com/maimai-mobile/img/music_standard.png">"#,
            r#"<span class="v_b"> 2026/12/08 23:34 </span>"#,
            r#"<div class="playlog_achievement_txt t_r"> 99 <span class="f_20">.7376%</span> </div>"#,
            r#"<img class="score_icon" src="https://maimaidx-eng.com/maimai-mobile/img/playlog/deluxscore.png" alt="DX">"#,
            r#"<div class="white p_r_5 f_15 f_r"> 2,458 / 2,781 </div>"#,
        );
        let parse = |html: &str| {
            let wire = chunked_wire(&html.as_bytes().chunks(7).collect::<Vec<_>>());
            parse_play(&received(&wire, None), &t)
        };
        let play = parse(body).unwrap();
        assert_eq!(play.song, t.challenge.song);
        assert_eq!(play.achievement.as_deref(), Some("99.7376"));
        assert_eq!(play.dx_score.as_deref(), Some("2458"));
        let badge = r#"<img src="https://maimaidx-eng.com/maimai-mobile/img/playlog/newrecord.png" class="f_r p_r_5">"#;
        let score = r#"<div class="white p_r_5 f_15 f_r">"#;
        let marked = body.replace(score, &format!("{badge}\n{score}"));
        assert_eq!(parse(&marked).unwrap().dx_score, play.dx_score);
        assert!(parse(&marked.replace("newrecord.png", "unrelated.png")).is_err());
        assert!(parse(&marked.replace(badge, &badge.repeat(2))).is_err());
        assert!(parse(&marked.replace("2,458", "2,999")).is_err());
        let badge_offset = marked.find("newrecord.png").unwrap();
        let wire = chunked_wire(&[marked.as_bytes()]);
        let start = wire.windows(marked.len()).position(|w| w == marked.as_bytes()).unwrap();
        assert!(parse_play(&received(&wire, Some(start + badge_offset)), &t).is_err());
        let plain = r#"<div class="playlog_achievement_txt">99.7376%</div>"#;
        let styled = r#"<div class="playlog_achievement_txt t_r"> 99 <span class="f_20">.7376%</span> </div>"#;
        let flat = parse(&body.replace(styled, plain)).unwrap();
        assert_eq!(flat.achievement, play.achievement);
        assert!(parse(&format!("{body}{plain}")).is_err());
        assert!(parse(&body.replace("music_standard", "music_dx")).is_err());
        assert!(parse(&body.replace("2,458", "2,999")).is_err());
        assert!(parse(&body.replace(" 99 ", " 102 ")).is_err());
        assert!(parse(&format!("{body}{body}")).is_err());
    }
    fn received(wire: &[u8], hidden: Option<usize>) -> PartialTranscript {
        let mut t = PartialTranscript::new(0, wire.len());
        let gap = hidden.map_or(wire.len()..wire.len(), |i| i..i + 1);
        for r in [0..gap.start, gap.end..wire.len()] {
            if !r.is_empty() {
                t.union_subsequence(
                    Direction::Received,
                    &Subsequence::new(r.clone().into(), wire[r].to_vec()).unwrap(),
                );
            }
        }
        t
    }
    fn chunked_wire(chunks: &[&[u8]]) -> Vec<u8> {
        let mut wire = b"HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n".to_vec();
        for chunk in chunks {
            wire.extend_from_slice(format!("{:x}\r\n", chunk.len()).as_bytes());
            wire.extend_from_slice(chunk);
            wire.extend_from_slice(b"\r\n");
        }
        wire.extend_from_slice(b"0\r\n\r\n");
        wire
    }
    #[test]
    fn joins_authenticated_chunks_before_decoding_and_matching() {
        let mut t = ticket();
        t.challenge.song = "音楽".into();
        let body = concat!(
            r#"<div class="basic_block m_5 m_t_17 m_r_60 p_5 p_l_10 f_13 break"><div><div>14</div></div>音楽</div>"#,
            r#"<img src="https://maimaidx-eng.com/maimai-mobile/img/diff_master.png">"#,
            r#"<img src="https://maimaidx-eng.com/maimai-mobile/img/music_dx.png">"#,
            r#"<span class="v_b">2026/12/08 23:34</span>"#,
            r#"<div class="playlog_achievement_txt t_r">99<span class="f_20">.7376%</span></div>"#,
            r#"<img src="https://maimaidx-eng.com/maimai-mobile/img/playlog/deluxscore.png" alt="DX">"#,
            r#"<div class="white p_r_5 f_15 f_r">2,458 / 2,781</div>"#,
        );
        // Split inside a UTF-8 character, achievement and DX score.
        let song = body.find('音').unwrap() + 1;
        let achievement = body.find("7376").unwrap() + 2;
        let dx = body.find("2,458").unwrap() + 3;
        let b = body.as_bytes();
        let wire = chunked_wire(&[
            &b[..song],
            &b[song..achievement],
            &b[achievement..dx],
            &b[dx..],
        ]);
        let play = parse_play(&received(&wire, None), &t).unwrap();
        assert_eq!(play.song, "音楽");
        assert_eq!(play.achievement.as_deref(), Some("99.7376"));
        assert_eq!(play.dx_score.as_deref(), Some("2458"));
        let attr = wire.windows(2).position(|w| w == b"DX").unwrap();
        assert!(parse_play(&received(&wire, Some(attr)), &t).is_err());
    }
    #[test]
    fn partial_chunked_chunithm_fields_and_rating_keep_private_gaps() {
        let mut t = ticket();
        t.challenge.game = "chunithm".into();
        t.challenge.chart_type = "STD".into();
        let sparse = |fields: &[&str]| {
            let html = format!("~{}~", fields.join("~"));
            let wire = chunked_wire(&html.as_bytes().chunks(5).collect::<Vec<_>>());
            let mut result = PartialTranscript::new(0, wire.len());
            let mut start = 0;
            for i in (0..wire.len()).filter(|&i| wire[i] == b'~').chain(std::iter::once(wire.len())) {
                if start < i {
                    let seq = Subsequence::new((start..i).into(), wire[start..i].to_vec()).unwrap();
                    result.union_subsequence(Direction::Received, &seq);
                }
                start = i + 1;
            }
            result
        };
        let rating = chuni_rating("15", "80");
        assert_eq!(player_rating(&sparse(&[&rating]), &t).unwrap(), "15.80");
        let record = sparse(&[
            r#"<div class="play_musicdata_title">Test &amp; Song</div>"#,
            r#"src="https://chunithm-net-eng.com/mobile/images/musiclevel_master.png""#,
            r#"<div class="play_musicdata_score_text">1,007,235</div>"#,
            r#"<div class="box01 w420"><div class="box_inner01">2026/12/08 23:34</div>"#,
        ]);
        assert_eq!(parse_play(&record, &t).unwrap().score.as_deref(), Some("1007235"));
    }
    #[test]
    fn preserves_hidden_payload_gaps_and_rejects_duplicate_fields() {
        let wire = chunked_wire(&[b"Your Friend Code: 123456", b"x", b"7890123"]);
        let gap = wire.iter().position(|&b| b == b'x').unwrap();
        let t = received(&wire, Some(gap));
        assert!(account_id(&t, "chunithm").is_err());
        let wire = chunked_wire(&[
            b"Your Friend Code: 1234567890123",
            b"x",
            b"Your Friend Code: 1234",
            b"567890123",
        ]);
        let gap = wire.iter().position(|&b| b == b'x').unwrap();
        let error = account_id(&received(&wire, Some(gap)), "chunithm").unwrap_err();
        assert_eq!(error.to_string(), "ambiguous game field");
    }
    #[test]
    fn rejects_hidden_or_invalid_chunk_framing() {
        let wire = chunked_wire(&[b"a", b"b"]);
        let header_end = wire.windows(4).position(|w| w == b"\r\n\r\n").unwrap() + 4;
        for (i, b) in wire.iter().enumerate() {
            if i < header_end || !matches!(b, b'a' | b'b') {
                assert!(authenticated_text(&received(&wire, Some(i))).is_err());
            }
        }
        let text = String::from_utf8(wire).unwrap();
        for invalid in [
            text.replace("chunked", "chunked\r\nContent-Length:2"),
            text.replace("chunked", "chunked\r\nTransfer-Encoding:\tchunked"),
            text.replace("chunked", "chunked\r\nContent-Length : 2"),
            text.replace("1\r\n", "+1\r\n"),
            text.replace("1\r\n", "1;foo\r\n"),
            text.replace("1\r\n", "ffffffffffffffff\r\n"),
            text.replace("b\r\n", "b\n"),
            text.replace("0\r\n\r\n", "0\r\nTrailer: data\r\n\r\n"),
            format!("{text}{text}"),
        ] {
            assert!(authenticated_text(&received(invalid.as_bytes(), None)).is_err());
        }
    }
    #[test]
    fn equality_hash_reuses_blinder_without_revealing_it() {
        let h = HashProvider::default();
        let h = h.get(&HashAlgId::SHA256).unwrap();
        let a = Blinder::from_bytes([1; 16]);
        let b = Blinder::from_bytes([2; 16]);
        assert_eq!(
            hash_plaintext(h, b"same-session-cookie", &a),
            hash_plaintext(h, b"same-session-cookie", &a)
        );
        assert_ne!(
            hash_plaintext(h, b"same-session-cookie", &a),
            hash_plaintext(h, b"other-session-cookie", &a)
        );
        assert_ne!(
            hash_plaintext(h, b"same-session-cookie", &a),
            hash_plaintext(h, b"same-session-cookie", &b)
        );
    }
    #[tokio::test]
    async fn mismatched_accounts_never_create_a_callback_and_delivery_survives_retry() {
        let mut t = ticket();
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        t.callback_url = format!("http://{}/callback", listener.local_addr().unwrap());
        let directory = std::env::temp_dir().join(format!("challenge-test-{}", t.session_id));
        let account = VerifiedPart {
            ticket: token(&t),
            role: "account".into(),
            proof_id: uuid::Uuid::new_v4().to_string(),
            binding: "a".repeat(64),
            account_id: Some("1234567890123".into()),
            rating: None,
            play: None,
        };
        let mut record = VerifiedPart {
            ticket: account.ticket.clone(),
            role: "record".into(),
            proof_id: uuid::Uuid::new_v4().to_string(),
            binding: "b".repeat(64),
            account_id: None,
            rating: None,
            play: Some(Play {
                account_id: String::new(),
                game: "maimai".into(),
                song: t.challenge.song.clone(),
                chart_type: "DX".into(),
                difficulty: "MASTER".into(),
                achievement: Some("99.7376".into()),
                score: None,
                dx_score: Some("2458".into()),
                rating: None,
                played_at: "2026-12-08T23:34:00+09:00".into(),
            }),
        };
        let rating = VerifiedPart { role: "rating".into(), proof_id: uuid::Uuid::new_v4().to_string(), account_id: None, rating: Some("16086".into()), ..account.clone() };
        record_part(&t, account, SECRET, &directory).await.unwrap();
        record_part(&t, rating, SECRET, &directory).await.unwrap();
        assert!(record_part(&t, record.clone(), SECRET, &directory)
            .await
            .is_err());
        let pending = directory.join(format!("{}-callback.json", t.session_id));
        assert!(!pending.exists());
        // First delivery fails transiently; the identical signed envelope is retried.
        let ready = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
        let route_ready = ready.clone();
        let server = tokio::spawn(async move {
            axum::serve(
                listener,
                axum::Router::new().route(
                    "/callback",
                    axum::routing::post(move || {
                        let ready = route_ready.clone();
                        async move {
                            if ready.load(std::sync::atomic::Ordering::SeqCst) {
                                axum::http::StatusCode::OK
                            } else {
                                axum::http::StatusCode::SERVICE_UNAVAILABLE
                            }
                        }
                    }),
                ),
            )
            .await
            .unwrap()
        });
        record.binding = "a".repeat(64);
        record_part(&t, record, SECRET, &directory).await.unwrap();
        assert!(pending.exists());
        let envelope: serde_json::Value =
            serde_json::from_slice(&tokio::fs::read(&pending).await.unwrap()).unwrap();
        assert_eq!(
            envelope["body"]["signature"],
            signature(
                SECRET,
                "result",
                envelope["body"]["payload"].as_str().unwrap()
            )
        );
        assert!(!envelope.to_string().contains("abcdefghijklmnop"));
        ready.store(true, std::sync::atomic::Ordering::SeqCst);
        let (one, two) = tokio::join!(deliver(&pending), deliver(&pending));
        one.unwrap();
        two.unwrap();
        assert!(!pending.exists());
        assert!(pending.with_extension("delivered").exists());
        server.abort();
        tokio::fs::remove_dir_all(directory).await.unwrap();
    }
}

//! Server-owned challenge policy, evaluated only on authenticated TLS transcripts.
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use eyre::{eyre, Result};
use hmac::{Hmac, Mac};
use serde::{Deserialize, Serialize};
use sha2::Sha256;
use tlsn::transcript::{Direction, PartialTranscript, TranscriptCommitment};

pub const VERSION: &str = "1.0.0";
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
                serde_json::json!({"challenge":ticket.challenge,"expiresAt":ticket.expires_at,"browserAvailable":std::env::var("TLSN_BROWSER_ENABLED").as_deref()==Ok("true"),"companion":companion_distribution(),"returnUrl":format!("{}?challenge=return",url::Url::parse(&ticket.callback_url).unwrap().origin().ascii_serialization())}),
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
    if ticket.version != VERSION
        || ticket.context.len() > 2048
        || ticket.context.is_empty()
        || ticket.callback_url != callback
        || ticket.issued_at > now + 60000
        || ticket.expires_at <= now
        || ticket.expires_at.checked_sub(ticket.issued_at) != Some(1800000)
        || !["maimai", "chunithm"].contains(&ticket.challenge.game.as_str())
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
    if (role == "account"
        && (url.path().trim_end_matches('/') != account.trim_end_matches('/')
            || url.query().is_some()))
        || (role == "record" && url.path() != record)
        || !["account", "record"].contains(&role)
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
    pub played_at: String,
}
fn single(pattern: &str, text: &str) -> Result<String> {
    let re = regex::Regex::new(pattern)?;
    let mut values = re.captures_iter(text);
    let value = values
        .next()
        .and_then(|v| v.get(1))
        .ok_or_else(|| eyre!("required game field missing"))?
        .as_str()
        .to_owned();
    if values.next().is_some() {
        return Err(eyre!("ambiguous game field"));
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
    let mut offset = 0;
    let mut length = None;
    let mut chunked = false;
    for line in bytes[..header_end].split_inclusive(|b| *b == b'\n') {
        let end = offset + line.len();
        if line.starts_with(b"Set-Cookie: ") || line.starts_with(b"set-cookie: ") {
            if !public(offset..offset + 12) || !public(end - 2..end) {
                return Err(eyre!("unbound response header"));
            }
        } else if !public(offset..end) {
            return Err(eyre!("hidden response framing"));
        }
        let line = String::from_utf8_lossy(line).to_ascii_lowercase();
        if let Some(value) = line.strip_prefix("content-length: ") {
            if length.is_some() {
                return Err(eyre!("duplicate response length"));
            }
            length = Some(value.trim().parse::<usize>()?);
        }
        if let Some(value) = line.strip_prefix("transfer-encoding: ") {
            if chunked || value.trim() != "chunked" {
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
            let size = usize::from_str_radix(std::str::from_utf8(&bytes[at..end])?, 16)?;
            at = end + 2;
            let end = at
                .checked_add(size)
                .filter(|end| end + 2 <= bytes.len())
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
    let mut text = String::new();
    for body in bodies {
        for range in transcript.received_authed().iter() {
            let start = range.start.max(body.start);
            let end = range.end.min(body.end);
            if start < end {
                text.push_str(std::str::from_utf8(&bytes[start..end])?);
                text.push('\0');
            }
        }
    }
    Ok(text)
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
pub fn parse_play(transcript: &PartialTranscript, ticket: &Ticket) -> Result<Play> {
    let text = authenticated_text(transcript)?;
    let mai = ticket.challenge.game == "maimai";
    let song = if mai {
        single(
            r#"<div\s+class="basic_block m_5 m_t_17 m_r_60 p_5 p_l_10 f_13 break">[^\x00]{0,500}?</div>\s*</div>\s*([^<>\x00]+)</div>"#,
            &text,
        )?
    } else {
        single(
            r#"<div\s+class="play_musicdata_title">([^<>\x00]+)</div>"#,
            &text,
        )?
    };
    let song = html_escape::decode_html_entities(song.trim()).into_owned();
    let difficulty = if mai {
        single(
            r#"src="https://maimaidx-eng\.com/maimai-mobile/img/diff_(basic|advanced|expert|master|remaster)\.png"#,
            &text,
        )?
    } else {
        single(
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
        if single(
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
        single(
            r#"<span\s+class="v_b">(\d{4}/\d{2}/\d{2} \d{2}:\d{2})</span>"#,
            &text,
        )?
    } else {
        single(r#"(\d{4}/\d{2}/\d{2} \d{2}:\d{2})"#, &text)?
    };
    // International portals render Japan time. Cross-check live dates against
    // maimai's epoch record id in device validation before rollout.
    let local = chrono::NaiveDateTime::parse_from_str(&date, "%Y/%m/%d %H:%M")?;
    use chrono::TimeZone;
    let stamp = chrono::FixedOffset::east_opt(9 * 3600)
        .unwrap()
        .from_local_datetime(&local)
        .single()
        .ok_or_else(|| eyre!("invalid play date"))?;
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
        let raw = single(
            r#"<div\s+class="playlog_achievement_txt t_r">(\d{1,3})<span\s+class="f_20">\.\d{4}%</span></div>"#,
            &text,
        )?;
        let fraction = single(
            r#"<div\s+class="playlog_achievement_txt t_r">\d{1,3}<span\s+class="f_20">\.(\d{4})%</span></div>"#,
            &text,
        )?;
        let value = format!("{raw}.{fraction}");
        if raw.parse::<u32>()? * 10000 + fraction.parse::<u32>()? > 1010000 {
            return Err(eyre!("score out of bounds"));
        }
        (Some(value), None)
    } else {
        let raw = single(
            r#"<div\s+class="play_musicdata_score_text">([0-9,]+)</div>"#,
            &text,
        )?
        .replace(',', "");
        if raw.parse::<u32>()? > 1010000 {
            return Err(eyre!("score out of bounds"));
        }
        (None, Some(raw))
    };
    Ok(Play {
        account_id: String::new(),
        game: ticket.challenge.game.clone(),
        song,
        chart_type: chart_type.into(),
        difficulty,
        achievement,
        score,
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
    if !["account", "record"].contains(&part.role.as_str()) {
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
    let other = directory.join(format!(
        "{}-{}.json",
        ticket.session_id,
        if part.role == "account" {
            "record"
        } else {
            "account"
        }
    ));
    let other = match tokio::fs::read(other).await {
        Ok(bytes) => Some(serde_json::from_slice::<VerifiedPart>(&bytes)?),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => None,
        Err(e) => return Err(e.into()),
    };
    if let Some(other) = &other {
        if other.ticket != part.ticket
            || other.binding != part.binding
            || other.role == part.role
            || other.proof_id == part.proof_id
        {
            return Err(eyre!("account and play session bindings differ"));
        }
    }
    atomic_write(&destination, &serde_json::to_vec(&part)?).await?;
    let Some(other) = other else { return Ok(()) };
    let (account, record) = if part.role == "account" {
        (&part, &other)
    } else {
        (&other, &part)
    };
    let mut play = record.play.clone().ok_or_else(|| eyre!("missing play"))?;
    play.account_id = account
        .account_id
        .clone()
        .ok_or_else(|| eyre!("missing stable identity"))?;
    let verified_at = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)?
        .as_millis() as u64;
    let payload=serde_json::json!({"version":VERSION,"sessionId":ticket.session_id,"context":ticket.context,
        "challengeId":ticket.challenge.id,"verifiedAt":verified_at,"binding":part.binding,
        "proofIds":[account.proof_id,record.proof_id],"play":play}).to_string();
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

    fn ticket() -> Ticket {
        Ticket {
            version: VERSION.into(),
            session_id: uuid::Uuid::new_v4().to_string(),
            context: "server-issued-context".into(),
            issued_at: now_ms() - 1000,
            expires_at: now_ms() - 1000 + 1800000,
            challenge: Chart {
                id: "2026-12-maimai-MASTER".into(),
                game: "maimai".into(),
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
        let html="HTTP/1.1 200 OK\r\n\r\n<div class=\"basic_block m_5 m_t_17 m_r_60 p_5 p_l_10 f_13 break\">TRACK 1</div></div>Test &amp; Song</div><img src=\"https://maimaidx-eng.com/maimai-mobile/img/diff_master.png\"><img src=\"https://maimaidx-eng.com/maimai-mobile/img/music_dx.png\"><span class=\"v_b\">2026/12/08 23:34</span><div class=\"playlog_achievement_txt t_r\">99<span class=\"f_20\">.7376%</span></div>";
        let play = parse_play(&source(html), &t).unwrap();
        assert_eq!(play.achievement.as_deref(), Some("99.7376"));
        assert_eq!(play.played_at, "2026-12-08T23:34:00+09:00");
        for changed in [
            html.replace("Test &amp; Song", "Other"),
            html.replace("diff_master", "diff_expert"),
            html.replace("music_dx", "music_standard"),
            html.replace("2026/12/08", "2026/11/08"),
            html.replace(">99<span", ">102<span"),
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
            play: None,
        };
        let mut record = VerifiedPart {
            ticket: account.ticket.clone(),
            role: "record".into(),
            proof_id: uuid::Uuid::new_v4().to_string(),
            binding: "b".repeat(64),
            account_id: None,
            play: Some(Play {
                account_id: String::new(),
                game: "maimai".into(),
                song: t.challenge.song.clone(),
                chart_type: "DX".into(),
                difficulty: "MASTER".into(),
                achievement: Some("99.7376".into()),
                score: None,
                played_at: "2026-12-08T23:34:00+09:00".into(),
            }),
        };
        record_part(&t, account, SECRET, &directory).await.unwrap();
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

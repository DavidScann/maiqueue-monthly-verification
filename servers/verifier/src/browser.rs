//! Optional browser transport. Only TLS ciphertext crosses this bounded relay.
use crate::{challenge, handle_proxy_connection, ws::WsUpgrade};
use axum::{
    http::StatusCode,
    response::{IntoResponse, Response},
};
use futures_util::StreamExt;
use serde::Deserialize;
use std::{path::Path, sync::OnceLock, time::Duration};
use tokio::sync::{Mutex, Semaphore};
#[derive(Deserialize)]
struct Connect {
    ticket: String,
    host: String,
}
fn allowed_host(ticket: &challenge::Ticket, host: &str) -> bool {
    challenge::host(&ticket.challenge.game).is_ok_and(|game| game == host)
        || host == "lng-tgk-aime-gw.am-all.net"
}
pub async fn relay(ws: WsUpgrade) -> Response {
    if std::env::var("TLSN_BROWSER_ENABLED").as_deref() != Ok("true") {
        return StatusCode::NOT_FOUND.into_response();
    }
    ws.on_upgrade(|mut socket| async move {
        static CAPACITY: Semaphore = Semaphore::const_new(8);
        let Ok(_permit) = CAPACITY.try_acquire() else {
            return;
        };
        let result = async {
            let Some(Ok(async_tungstenite::tungstenite::Message::Text(text))) =
                tokio::time::timeout(Duration::from_secs(10), socket.next()).await?
            else {
                return Err(eyre::eyre!("registration required"));
            };
            if text.len() > 10000 {
                return Err(eyre::eyre!("registration too large"));
            }
            let request: Connect = serde_json::from_str(&text)?;
            let ticket = challenge::configured_ticket(&request.ticket)?;
            if !allowed_host(&ticket, &request.host) {
                return Err(eyre::eyre!("host denied"));
            }
            reserve_connection(&ticket).await?;
            socket
                .send(async_tungstenite::tungstenite::Message::Text(
                    "{\"ready\":true}".into(),
                ))
                .await?;
            Ok::<_, eyre::Report>(request.host)
        }
        .await;
        match result {
            Ok(host) => {
                let _ = tokio::time::timeout(
                    Duration::from_secs(120),
                    handle_proxy_connection(socket, host),
                )
                .await;
            }
            Err(_) => {
                let _ = socket
                    .send(async_tungstenite::tungstenite::Message::Text(
                        "{\"error\":\"Browser connection rejected\"}".into(),
                    ))
                    .await;
            }
        }
    })
}
async fn reserve_connection(ticket: &challenge::Ticket) -> eyre::Result<()> {
    static LOCK: OnceLock<Mutex<()>> = OnceLock::new();
    let _guard = LOCK.get_or_init(|| Mutex::new(())).lock().await;
    let dir = std::env::var("TLSN_CHALLENGE_DIR")?;
    let path = Path::new(&dir).join(format!("{}-browser-count.json", ticket.session_id));
    let n = match tokio::fs::read(&path).await {
        Ok(b) => serde_json::from_slice::<u32>(&b)?,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => 0,
        Err(e) => return Err(e.into()),
    };
    // Up to 50 candidate details, including POST redirects, plus login and two proofs.
    if n >= 192 {
        return Err(eyre::eyre!("browser connection budget exceeded"));
    }
    challenge::atomic_write(&path, &serde_json::to_vec(&(n + 1))?).await
}
#[cfg(test)]
mod tests {
    #[test]
    fn relay_is_restricted_to_the_ticket_game_and_its_login_host() {
        let now = super::challenge::now_ms();
        let ticket:super::challenge::Ticket=serde_json::from_value(serde_json::json!({"version":"1.0.0","sessionId":"00000000-0000-4000-8000-000000000001","context":"test","issuedAt":now,"expiresAt":now+1800000,"callbackUrl":"https://queue.test","challenge":{"id":"test","game":"maimai","song":"x","chartType":"DX","difficulty":"MASTER","startsAt":"2026-12-01T00:00:00Z","endsAt":"2027-01-01T00:00:00Z"}})).unwrap();
        for host in ["maimaidx-eng.com", "lng-tgk-aime-gw.am-all.net"] {
            assert!(super::allowed_host(&ticket, host));
        }
        for host in [
            "localhost",
            "127.0.0.1",
            "maimaidx-eng.com:443",
            "chunithm-net-eng.com",
            "evil.test",
        ] {
            assert!(!super::allowed_host(&ticket, host));
        }
    }
}

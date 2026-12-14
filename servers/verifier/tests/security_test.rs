//! Isolated runtime tests for public admission and security headers.
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use futures_util::{SinkExt, StreamExt};
use hmac::{Hmac, Mac};
use sha2::Sha256;
use std::{process::{Child, Command, Stdio}, time::{Duration, SystemTime, UNIX_EPOCH}};
use tokio_tungstenite::{connect_async, tungstenite::Message};

struct Server { child: Child, directory: std::path::PathBuf, origin: String }
impl Drop for Server {
    fn drop(&mut self) {
        let _ = self.child.kill(); let _ = self.child.wait();
        let _ = std::fs::remove_dir_all(&self.directory);
    }
}
async fn server(browser: bool) -> Server {
    server_with_limit(browser, None).await
}
async fn server_with_limit(browser: bool, limit: Option<&str>) -> Server {
    let port = std::net::TcpListener::bind("127.0.0.1:0").unwrap().local_addr().unwrap().port();
    let directory = std::env::temp_dir().join(format!("verifier-security-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(&directory).unwrap();
    let assets = directory.join("browser"); std::fs::create_dir_all(&assets).unwrap();
    std::fs::write(assets.join("index.html"), "<!doctype html><title>synthetic browser</title>").unwrap();
    let origin = format!("http://127.0.0.1:{port}");
    let mut command = Command::new(env!("CARGO_BIN_EXE_tlsn-verifier-server"));
    command.current_dir(&directory)
        .env("PORT", port.to_string()).env("TLSN_REQUIRE_CHALLENGE", "true")
        .env("TLSN_SHARED_SECRET", "synthetic-runtime-test-secret-at-least-32")
        .env("SALTQUEUE_ORIGIN", &origin).env("TLSN_PUBLIC_URL", &origin)
        .env("TLSN_CHALLENGE_DIR", directory.join("state"))
        .env("TLSN_BROWSER_ENABLED", if browser { "true" } else { "false" })
        .env("TLSN_BROWSER_DIR", assets).env_remove("TLSN_MAX_CONCURRENT_PROOFS")
        .stdout(Stdio::null()).stderr(Stdio::null());
    if let Some(limit) = limit { command.env("TLSN_MAX_CONCURRENT_PROOFS", limit); }
    let child = command.spawn().unwrap();
    let mut server = Server { child, directory, origin };
    for _ in 0..100 {
        if reqwest::get(format!("{}/health", server.origin)).await.is_ok() { return server; }
        assert!(server.child.try_wait().unwrap().is_none(), "server exited before ready");
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    panic!("server readiness timed out");
}
async fn registration(origin: &str, token: &str) -> serde_json::Value {
    let (mut socket, _) = connect_async(origin.replace("http:", "ws:") + "/session").await.unwrap();
    socket.send(Message::Text(serde_json::json!({
        "type":"register", "maxRecvData":65536, "maxSentData":8192,
        "sessionData":{"challengeTicket":token,"role":"account"}
    }).to_string().into())).await.unwrap();
    let response = tokio::time::timeout(Duration::from_secs(2), socket.next()).await.unwrap().unwrap().unwrap();
    // Drop the control connection: the spawned proof must keep its permit.
    socket.close(None).await.unwrap();
    serde_json::from_str(response.to_text().unwrap()).unwrap()
}
#[tokio::test]
async fn proof_limit_survives_control_disconnect_and_auth_precedes_capacity() {
    for (configured, limit) in [(None, 2), (Some("1"), 1), (Some("4"), 4)] {
        let server = server_with_limit(false, configured).await;
        for _ in 0..limit {
            let reply = registration(&server.origin, &ticket(&server.origin)).await;
            assert_eq!(reply["type"], "session_registered");
        }
        let reply = registration(&server.origin, &ticket(&server.origin)).await;
        assert_eq!(reply["message"], "Verifier busy; retry shortly");
        let reply = registration(&server.origin, "invalid").await;
        assert_eq!(reply["message"], "Challenge ticket rejected");
    }
}
#[tokio::test]
async fn invalid_proof_limits_fail_startup() {
    for invalid in ["0", "5", "unlimited", ""] {
        let mut child = Command::new(env!("CARGO_BIN_EXE_tlsn-verifier-server"))
            .env_remove("TLSN_SHARED_SECRET").env("TLSN_REQUIRE_CHALLENGE", "false")
            .env("TLSN_MAX_CONCURRENT_PROOFS", invalid)
            .stdout(Stdio::null()).stderr(Stdio::piped()).spawn().unwrap();
        let status = tokio::time::timeout(Duration::from_secs(3), async {
            loop {
                if let Some(status) = child.try_wait().unwrap() { return status; }
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
        }).await;
        if status.is_err() { let _ = child.kill(); let _ = child.wait(); }
        assert!(!status.expect("invalid limit did not stop startup").success());
        let output = child.wait_with_output().unwrap();
        assert!(String::from_utf8_lossy(&output.stderr).contains("TLSN_MAX_CONCURRENT_PROOFS must be an integer from 1 to 4"));
    }
}
fn ticket(origin: &str) -> String {
    let now = SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_millis() as u64;
    let id = uuid::Uuid::new_v4();
    let payload = serde_json::json!({"version":"1.1.0","sessionId":id,"context":"synthetic-runtime-test","issuedAt":now,"expiresAt":now+1800000,"challenge":{"id":"synthetic","game":"maimai","tier":"MASTER","song":"Test","chartType":"DX","difficulty":"MASTER","startsAt":"2026-12-01T00:00:00+07:00","endsAt":"2027-01-01T00:00:00+07:00"},"callbackUrl":format!("{origin}/api/challenge/tlsn/callback/{id}")}).to_string();
    let mut mac = Hmac::<Sha256>::new_from_slice(b"synthetic-runtime-test-secret-at-least-32").unwrap();
    mac.update(format!("saltqueue:tlsn:ticket:v1\n{payload}").as_bytes());
    format!("{}.{}", URL_SAFE_NO_PAD.encode(payload.as_bytes()), hex::encode(mac.finalize().into_bytes()))
}
#[tokio::test]
async fn idle_unauthenticated_sockets_cannot_occupy_authenticated_relay_slots() {
    let server = server(true).await;
    let url = server.origin.replace("http:", "ws:") + "/browser-relay";
    let mut idle = Vec::new();
    for _ in 0..8 { idle.push(connect_async(&url).await.unwrap().0); }
    let (mut authenticated, _) = connect_async(&url).await.unwrap();
    authenticated.send(Message::Text(serde_json::json!({"ticket":ticket(&server.origin),"host":"maimaidx-eng.com"}).to_string().into())).await.unwrap();
    let reply = tokio::time::timeout(Duration::from_secs(2), authenticated.next()).await.unwrap().unwrap().unwrap();
    assert_eq!(reply.to_text().unwrap(), "{\"ready\":true}");
    authenticated.close(None).await.unwrap();
    // Three-second registration deadline also closes idle sockets.
    assert!(tokio::time::timeout(Duration::from_secs(4), idle[0].next()).await.is_ok());
}
#[tokio::test]
async fn only_versioned_assets_are_reused_and_compression_is_negotiated() {
    let server = server(true).await;
    let client = reqwest::Client::new();
    for path in ["assets/prover.worker-Abcd1234.js", "tlsn-wasm/0123456789abcdef/0.wasm"] {
        let file = server.directory.join("browser").join(path);
        std::fs::create_dir_all(file.parent().unwrap()).unwrap();
        for (suffix, data) in [("", "raw"), (".gz", "gzip"), (".br", "br")] {
            std::fs::write(file.with_file_name(format!("{}{suffix}", file.file_name().unwrap().to_str().unwrap())), data).unwrap();
        }
        for (accept, encoding) in [("gzip, br", "br"), ("gzip", "gzip"), ("identity", "raw")] {
            let response = client.get(format!("{}/browser/{path}", server.origin))
                .header("Accept-Encoding", accept).send().await.unwrap();
            assert_eq!(response.status(), 200);
            let headers = response.headers();
            assert_eq!(headers["cache-control"], "public, max-age=31536000, immutable");
            assert_eq!(headers["vary"], "Accept-Encoding");
            assert_eq!(headers["cross-origin-embedder-policy"], "require-corp");
            assert_eq!(headers.get("content-encoding").map(|v| v.to_str().unwrap()).unwrap_or("raw"), encoding);
            assert!(headers["content-type"].to_str().unwrap().contains(if path.ends_with(".wasm") { "application/wasm" } else { "javascript" }));
            assert_eq!(response.bytes().await.unwrap(), encoding.as_bytes());
        }
    }
    let response = client.get(format!("{}/browser/tlsn-wasm/0123456789abcdef/missing.wasm", server.origin)).send().await.unwrap();
    assert_eq!(response.status(), 404);
    assert_eq!(response.headers()["cache-control"], "no-store");
}
#[tokio::test]
async fn csp_and_no_cors_headers_apply_with_browser_enabled_or_disabled() {
    for enabled in [true, false] {
        let server = server(enabled).await;
        let client = reqwest::Client::new();
        for path in ["/challenge", "/challenge/launcher.js", "/challenge/ticket", "/browser/"] {
            let response = if path.ends_with("ticket") {
                client.post(format!("{}{path}", server.origin)).header("Origin", "https://untrusted.test").json(&serde_json::json!({"ticket":"invalid"})).send().await.unwrap()
            } else { client.get(format!("{}{path}", server.origin)).send().await.unwrap() };
            let headers = response.headers();
            assert_eq!(headers["cross-origin-opener-policy"], "same-origin");
            assert_eq!(headers["cross-origin-embedder-policy"], "require-corp");
            assert_eq!(headers["cache-control"], "no-store");
            assert_eq!(headers["referrer-policy"], "no-referrer");
            assert_eq!(headers["x-content-type-options"], "nosniff");
            let policy = headers["content-security-policy"].to_str().unwrap();
            let scripts = policy.split(';').find(|s| s.contains("script-src")).unwrap();
            assert!(!scripts.contains("unsafe-inline"));
            assert!(headers.get("access-control-allow-origin").is_none());
            if path == "/challenge" {
                let html = response.text().await.unwrap();
                assert!(html.contains("src=\"/challenge/launcher.js\""));
                assert!(!html.contains("<script>"));
            }
        }
    }
}

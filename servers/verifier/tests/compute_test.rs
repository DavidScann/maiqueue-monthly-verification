//! Managed mode contract checks with a local mock of the Edge application.
use axum::{
    body::Bytes,
    http::{HeaderMap, StatusCode},
    response::IntoResponse,
    routing::post,
    Router,
};
use futures_util::{SinkExt, StreamExt};
use hmac::{Hmac, Mac};
use serde_json::{json, Value};
use sha2::Sha256;
use std::{
    process::{Child, Command, Stdio},
    time::{Duration, SystemTime, UNIX_EPOCH},
};
use tokio::time::{sleep, timeout};
use tokio_tungstenite::{connect_async, tungstenite::Message};

struct Server(Child);
impl Drop for Server {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}
fn process(port: u16, edge: &str) -> Command {
    let mut command = Command::new(env!("CARGO_BIN_EXE_tlsn-verifier-server"));
    command
        .env_clear()
        .env("PORT", port.to_string())
        .env("TLSN_EDGE_URL", edge)
        .env("TLSN_COMPUTE_KEY", "a".repeat(64))
        .env("TLSN_COMPUTE_ONLY", "true")
        .env("TLSN_REQUIRE_CHALLENGE", "true")
        .env("TLSN_MAX_CONCURRENT_PROOFS", "1")
        .env("TOKIO_WORKER_THREADS", "2")
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    command
}
#[tokio::test]
async fn incomplete_or_mixed_compute_configuration_fails_startup() {
    for (k, v) in [
        ("TLSN_COMPUTE_KEY", None),
        ("TLSN_EDGE_URL", None),
        ("TLSN_REQUIRE_CHALLENGE", Some("false")),
        ("TLSN_MAX_CONCURRENT_PROOFS", Some("2")),
        ("TLSN_SHARED_SECRET", Some("must-not-exist")),
        ("TLSN_RECEIPT_DIR", Some(".")),
        ("TLSN_BROWSER_ENABLED", Some("true")),
    ] {
        let mut command = process(0, "https://edge.test/edge");
        match v {
            Some(v) => command.env(k, v),
            None => command.env_remove(k),
        };
        let mut child = Server(command.spawn().unwrap());
        let status = timeout(Duration::from_secs(4), async {
            loop {
                if let Some(status) = child.0.try_wait().unwrap() {
                    return status;
                }
                sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .expect("incomplete configuration should stop startup");
        assert!(!status.success(), "accepted invalid {k}");
    }
}
async fn register(base: &str, token: &str, role: &str, sent: usize, recv: usize) -> Value {
    let (mut ws, _) = connect_async(format!("{base}/session")).await.unwrap();
    ws.send(Message::Text(json!({"type":"register", "maxSentData":sent, "maxRecvData":recv,"sessionData":{"challengeTicket":token,"role":role}}).to_string().into())).await.unwrap();
    let reply = timeout(Duration::from_secs(3), ws.next())
        .await
        .unwrap()
        .unwrap()
        .unwrap();
    let _ = ws.close(None).await;
    serde_json::from_str(reply.to_text().unwrap()).unwrap()
}
#[tokio::test]
async fn compute_registers_only_through_edge_and_keeps_its_single_slot() {
    let (tx, mut rx) = tokio::sync::mpsc::channel::<Value>(8);
    let edge = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base = format!("http://{}/edge", edge.local_addr().unwrap());
    let service=Router::new().route("/edge/admit",post(move|headers:HeaderMap,body:Bytes|{
        let tx=tx.clone();
        async move {
            let mut mac=Hmac::<Sha256>::new_from_slice(&[b'a';64]).unwrap();
            mac.update(b"maiqueue:compute:v1\n/admit\n");mac.update(&body);
            assert_eq!(headers["x-compute-signature"],hex::encode(mac.finalize().into_bytes()));
            let data:Value=serde_json::from_slice(&body).unwrap();
            tx.send(data.clone()).await.unwrap();
            if data["ticket"]!="synthetic-sensitive-ticket" {return StatusCode::FORBIDDEN.into_response()}
            let now=SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_millis() as u64;
            let id=uuid::Uuid::new_v4();
            sleep(Duration::from_millis(60)).await;
            axum::Json(json!({"ticket":{"version":"1.1.0","sessionId":id,"issuedAt":now,"expiresAt":now+1800000,"context":"fixture","challenge":{"id":"mock","game":"chunithm","tier":"MASTER","song":"Example","chartType":"STD","difficulty":"MASTER","startsAt":"2026-12-01T00:00:00+07:00","endsAt":"2027-01-01T00:00:00+07:00"},"callbackUrl":format!("https://queue.test/api/challenge/tlsn/callback/{id}")}})).into_response()
        }
    }));
    let service = service.route("/edge/relay", post(|axum::Json(data): axum::Json<Value>| async move {
        assert_eq!(data["host"], "chunithm-net-eng.com");
        match data["ticket"].as_str() {
            Some("exhausted") => StatusCode::TOO_MANY_REQUESTS,
            Some("finished") => StatusCode::CONFLICT,
            _ => StatusCode::FORBIDDEN,
        }
    }));
    let task = tokio::spawn(async move { axum::serve(edge, service).await.unwrap() });
    let port = std::net::TcpListener::bind("127.0.0.1:0")
        .unwrap()
        .local_addr()
        .unwrap()
        .port();
    let mut server = Server(process(port, &base).spawn().unwrap());
    let origin = format!("http://127.0.0.1:{port}");
    let socket = format!("ws://127.0.0.1:{port}");
    let client = reqwest::Client::new();
    let health = timeout(Duration::from_secs(5), async {
        loop {
            if let Ok(response) = client.get(format!("{origin}/health")).send().await {
                return response;
            }
            assert!(server.0.try_wait().unwrap().is_none());
            sleep(Duration::from_millis(20)).await;
        }
    })
    .await
    .unwrap();
    assert_eq!(health.status(), StatusCode::OK);
    assert_eq!(
        health.json::<Value>().await.unwrap(),
        json!({"ok":true,"mode":"managed-compute"})
    );
    for path in [
        "/info",
        "/challenge",
        "/browser/",
        "/proxy",
        "/companion",
        "/challenge/ticket",
        "/challenge/status",
        "/part",
        "/admit",
    ] {
        let response = client.get(format!("{origin}{path}")).send().await.unwrap();
        assert_eq!(response.status(), StatusCode::NOT_FOUND, "exposed {path}");
    }
    // The only new endpoint is a WebSocket. A denied registration must never
    // dial the game or use a proof slot. The mock Edge always denies requests.
    assert!(!client.get(format!("{origin}/browser-relay")).send().await.unwrap().status().is_success());
    for (ticket, host, code) in [
        ("expired", "chunithm-net-eng.com", "expired"),
        ("finished", "chunithm-net-eng.com", "done"),
        ("exhausted", "chunithm-net-eng.com", "limit"),
        ("unused", "fixture.invalid", "invalid"),
    ] {
        let (mut ws, _) = connect_async(format!("{socket}/browser-relay")).await.unwrap();
        let message = json!({"ticket": ticket, "host": host}).to_string();
        ws.send(Message::Text(message.into())).await.unwrap();
        let reply = timeout(Duration::from_secs(3), ws.next()).await.unwrap().unwrap().unwrap();
        let data: Value = serde_json::from_str(reply.to_text().unwrap()).unwrap();
        assert_eq!(data, json!({"error":"Browser connection rejected", "code":code}));
    }
    let token = "synthetic-sensitive-ticket";
    for (role, sent, recv) in [
        ("account", 8193, 65536),
        ("record", 8192, 65537),
        ("invalid", 8192, 65536),
    ] {
        assert_eq!(
            register(&socket, token, role, sent, recv).await["type"],
            "error"
        );
    }
    assert!(rx.try_recv().is_err());
    assert_eq!(
        register(&socket, "invalid", "account", 8192, 65536).await["type"],
        "error"
    );
    assert_eq!(rx.try_recv().unwrap()["ticket"], "invalid");
    let (a, b) = tokio::join!(
        register(&socket, token, "rating", 8192, 65536),
        register(&socket, token, "rating", 8192, 65536)
    );
    let (ok, busy) = if a["type"] == "session_registered" {
        (a, b)
    } else {
        (b, a)
    };
    assert_eq!(busy["message"], "Verifier busy; retry shortly");
    assert_eq!(ok["type"], "session_registered");
    assert!(ok.get("compactMpcV1").is_none());
    assert!(ok.get("compactMpcV2").is_none());
    let proof_id = ok["sessionId"].as_str().unwrap();
    uuid::Uuid::parse_str(proof_id).unwrap();
    assert_eq!(
        rx.try_recv().unwrap(),
        json!({"role":"rating","proofId":proof_id,"ticket":token})
    );
    assert_eq!(
        register(&socket, token, "record", 8192, 65536).await["message"],
        "Verifier busy; retry shortly"
    );
    assert!(rx.try_recv().is_err());
    let (data, _) = connect_async(format!("{socket}/verifier?sessionId={proof_id}"))
        .await
        .unwrap();
    // The control socket alone must not free the slot. Once the data socket
    // fails, however, the next player should not wait for the idle deadline.
    drop(data);
    for limit in [512, 768] {
        let next = timeout(Duration::from_secs(4), async {
            loop {
                let next = register(&socket, token, "record", limit, 65536).await;
                if next["type"] == "session_registered" {
                    break next;
                }
                assert_eq!(next["message"], "Verifier busy; retry shortly");
                sleep(Duration::from_millis(40)).await;
            }
        })
        .await
        .expect("broken proof socket kept the compute slot");
        assert_ne!(next["sessionId"], proof_id);
        assert_eq!(next["compactMpcV1"], true);
        assert_eq!(next["compactMpcV2"], true);
        assert_eq!(rx.try_recv().unwrap()["role"], "record");
        let id = next["sessionId"].as_str().unwrap();
        let (data, _) = connect_async(format!("{socket}/verifier?sessionId={id}"))
            .await
            .unwrap();
        drop(data);
    }
    let _ = server.0.kill();
    let _ = server.0.wait();
    let mut logs = String::new();
    use std::io::Read;
    server
        .0
        .stdout
        .take()
        .unwrap()
        .read_to_string(&mut logs)
        .unwrap();
    server
        .0
        .stderr
        .take()
        .unwrap()
        .read_to_string(&mut logs)
        .unwrap();
    assert!(!logs.contains(token) && !logs.contains(&"a".repeat(64)));
    task.abort();
}

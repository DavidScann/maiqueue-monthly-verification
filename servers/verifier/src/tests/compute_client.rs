//! Tests the native client's contract independently of live Supabase or SEGA.
use super::*;
use axum::{body::Bytes, http::HeaderMap, routing::post, Router};
use serde_json::json;

#[test]
fn requires_a_canonical_https_endpoint_and_lowercase_hex_key() {
    let key = "1f".repeat(32);
    for url in [
        "http://edge.test/f",
        "https://edge.test/f/",
        "https://user@edge.test/f",
        "https://edge.test/f?a",
        "https://edge.test/f#x",
        "https://edge.test/foo/../f",
    ] {
        assert!(Compute::new(url.into(), key.clone()).is_err());
    }
    for malformed in [key.to_uppercase(), "0".repeat(63), "x".repeat(64)] {
        assert!(Compute::new("https://edge.test/f".into(), malformed).is_err());
    }
    assert!(Compute::new("https://edge.test/functions/v1/challenge".into(), key).is_ok());
}

#[test]
fn checks_ticket_at_proof_time_for_both_games() {
    let now = challenge::now_ms();
    for game in ["maimai", "chunithm"] {
        let mut t: Ticket = serde_json::from_value(json!({
            "version":"1.1.0","sessionId":uuid::Uuid::new_v4(),"context":"fixture","issuedAt":now,"expiresAt":now+1800000,
            "challenge":{"id":"example", "game":game,"tier":"MASTER","song":"Song","difficulty":"MASTER","chartType":"STD","startsAt":"2026-12-01T00:00:00+07:00","endsAt":"2027-01-01T00:00:00+07:00"},
            "callbackUrl":"https://queue.test/callback"
        })).unwrap();
        assert!(check_ticket(&t).is_ok());
        t.expires_at = now - 1;
        t.issued_at = t.expires_at - 1800000;
        assert!(check_ticket(&t).is_err());
    }
}

#[tokio::test]
async fn signs_verified_parts_and_rejects_redirects_or_non_200_status() {
    let part = VerifiedPart {
        ticket: "synthetic-ticket".into(),
        proof_id: uuid::Uuid::new_v4().to_string(),
        role: "account".into(),
        account_id: Some("1234567890123".into()),
        binding: "b".repeat(64),
        rating: None,
        play: None,
    };
    let endpoint = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let root = format!("http://{}", endpoint.local_addr().unwrap());
    let app = Router::new()
        .route(
            "/edge/part",
            post(|headers: HeaderMap, body: Bytes| async move {
                let parsed: serde_json::Value = serde_json::from_slice(&body).unwrap();
                assert_eq!(parsed["ticket"], "synthetic-ticket");
                assert_eq!(parsed["accountId"], "1234567890123");
                assert_eq!(parsed["role"], "account");
                assert!(parsed["proofId"].is_string());
                assert!(parsed["play"].is_null());
                assert!(parsed["rating"].is_null());
                assert_eq!(headers["content-type"], "application/json");
                let mut mac = Hmac::<Sha256>::new_from_slice(&[b'a'; 64]).unwrap();
                mac.update(b"maiqueue:compute:v1\n/part\n");
                mac.update(&body);
                assert_eq!(
                    headers["x-compute-signature"],
                    hex::encode(mac.finalize().into_bytes())
                );
                StatusCode::OK
            }),
        )
        .route(
            "/redirect/part",
            post(|| async { axum::response::Redirect::temporary("/edge/part") }),
        )
        .route("/unaccepted/part", post(|| async { StatusCode::ACCEPTED }));
    let server = tokio::spawn(async move { axum::serve(endpoint, app).await.unwrap() });
    for (path, accepted) in [
        ("edge", true),
        ("redirect", false),
        ("unaccepted", false),
        ("absent", false),
    ] {
        let client = Compute::new(format!("{root}/{path}"), "a".repeat(64)).unwrap();
        assert_eq!(client.submit(&part).await.is_ok(), accepted);
    }
    server.abort();
}

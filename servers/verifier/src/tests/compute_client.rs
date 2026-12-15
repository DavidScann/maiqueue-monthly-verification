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

#[test]
fn managed_mpc_allows_defaults_and_only_the_supported_record_pair() {
    use crate::verifier::supported_managed_mpc;
    use tlsn::config::tls_commit::mpc::{MpcTlsConfig, NetworkSetting};

    let base = || {
        MpcTlsConfig::builder()
            .max_sent_data(512)
            .max_recv_data(65536)
    };
    let compact = || {
        base()
            .max_sent_records(4)
            .max_recv_records_online(3)
            .max_recv_data_online(0)
    };
    for allowed in [
        base(),
        base().max_recv_data_online(0),
        compact(),
        compact().max_sent_data(384),
        compact().network(NetworkSetting::CompactV2),
        compact()
            .max_sent_data(384)
            .network(NetworkSetting::CompactV2),
    ] {
        assert!(supported_managed_mpc(&allowed.build().unwrap()));
    }
    for invalid in [
        compact().network(NetworkSetting::CompactV3),
        compact().network(NetworkSetting::BoundedGhash),
        base().network(NetworkSetting::CompactV2),
        compact()
            .max_sent_data(768)
            .network(NetworkSetting::CompactV2),
        compact()
            .max_recv_data_online(1)
            .network(NetworkSetting::CompactV2),
        compact()
            .defer_decryption_from_start(false)
            .network(NetworkSetting::CompactV2),
        base().max_sent_records(4).max_recv_data_online(0),
        base().max_recv_records_online(3).max_recv_data_online(0),
        compact().max_sent_records(3),
        compact().max_sent_records(5),
        compact().max_recv_records_online(2),
        compact().max_recv_records_online(4),
        compact().max_recv_data_online(1),
        compact().max_sent_data(511),
        compact().max_sent_data(513),
        compact().max_sent_data(383),
        compact().max_sent_data(385),
        compact().defer_decryption_from_start(false),
        compact().network(NetworkSetting::Bandwidth),
        base().max_recv_data_online(33),
        base().defer_decryption_from_start(false),
        base().network(NetworkSetting::Bandwidth),
    ] {
        let cfg = invalid.build().unwrap();
        assert!(
            !supported_managed_mpc(&cfg),
            "unexpectedly accepted {cfg:?}"
        );
    }
}

#[tokio::test]
async fn managed_verifier_refuses_proxy_and_oversized_commitments_before_setup() {
    use tlsn::{
        config::{
            prover::ProverConfig,
            tls_commit::{mpc::MpcTlsConfig, proxy::ProxyTlsConfig, TlsCommitConfig},
        },
        Session,
    };
    use tokio_util::compat::TokioAsyncReadCompatExt;
    let mpc = || {
        MpcTlsConfig::builder()
            .max_sent_data(8192)
            .max_recv_data(65536)
    };
    let compact = || {
        mpc()
            .max_sent_data(512)
            .max_sent_records(4)
            .max_recv_records_online(3)
            .max_recv_data_online(0)
    };
    let attempts: [(TlsCommitConfig, usize, &str); 9] = [
        (
            compact()
                .network(tlsn::config::tls_commit::mpc::NetworkSetting::CompactV3)
                .build()
                .unwrap()
                .into(),
            512,
            "Unsupported challenge MPC parameters",
        ),
        (
            ProxyTlsConfig::builder()
                .server_name("localhost".try_into().unwrap())
                .build()
                .unwrap()
                .into(),
            8192,
            "Challenge sessions require MPC-TLS",
        ),
        (
            mpc().max_sent_data(8193).build().unwrap().into(),
            8192,
            "max_sent_data",
        ),
        (
            mpc().max_recv_data(65537).build().unwrap().into(),
            8192,
            "max_recv_data",
        ),
        (
            mpc().max_recv_data_online(65536).build().unwrap().into(),
            8192,
            "Unsupported challenge MPC parameters",
        ),
        (
            compact().max_sent_records(3).build().unwrap().into(),
            8192,
            "Unsupported challenge MPC parameters",
        ),
        (
            compact().max_sent_data(768).build().unwrap().into(),
            8192,
            "Unsupported challenge MPC parameters",
        ),
        (compact().build().unwrap().into(), 511, "max_sent_data"),
        (
            compact().max_recv_data(65537).build().unwrap().into(),
            8192,
            "max_recv_data",
        ),
    ];
    for (config, limit, expected) in attempts {
        let (client, server) = tokio::io::duplex(64 * 1024);
        let (driver, mut handle) = Session::new(client.compat()).split();
        let driver_task = tokio::spawn(driver);
        let prover = tokio::spawn(async move {
            let prover = handle
                .new_prover(ProverConfig::builder().build().unwrap())
                .unwrap();
            match config {
                TlsCommitConfig::Mpc(cfg) => {
                    let _ = prover.commit(cfg).await;
                }
                TlsCommitConfig::Proxy(cfg) => {
                    let _ = prover.commit(cfg).await;
                }
                _ => unreachable!(),
            }
            handle.close();
        });
        let result = tokio::time::timeout(
            Duration::from_secs(3),
            crate::verifier::verifier(server, limit, 65536, None, true),
        )
        .await
        .unwrap();
        assert!(result.err().unwrap().to_string().contains(expected));
        prover.abort();
        driver_task.abort();
    }
}

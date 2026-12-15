//! Loopback peer for scripts/test-prepared-proof.mjs. Synthetic data only.
use super::*;
use serde_json::json;
use tokio::net::TcpListener;

fn check_request(
    bytes: &[u8],
    path: &str,
    expected_cookie: &str,
    redacted: bool,
    omit_agent: bool,
) -> (Range<usize>, String) {
    let original = std::str::from_utf8(bytes).unwrap();
    let mut lines = original.strip_suffix("\r\n\r\n").unwrap().split("\r\n");
    let first = format!("GET https://{DOMAIN}{path} HTTP/1.1");
    assert_eq!(lines.next(), Some(first.as_str()));
    let mut headers: Vec<_> = lines
        .map(|line| {
            let (name, value) = line.split_once(": ").unwrap();
            format!("{}: {value}", name.to_ascii_lowercase())
        })
        .collect();
    assert_eq!(headers.len(), if omit_agent { 5 } else { 6 });
    headers.sort_unstable();
    let session = headers
        .last()
        .unwrap()
        .strip_prefix("x-saltqueue-session: ")
        .unwrap();
    assert_eq!(uuid::Uuid::parse_str(session).unwrap().to_string(), session);
    let cookie = if redacted {
        "\0".repeat(expected_cookie.len())
    } else {
        expected_cookie.to_string()
    };
    let mut expected = vec![
        "accept-encoding: identity".to_owned(),
        "connection: close".to_owned(),
        format!("cookie: {cookie}"),
        format!("host: {DOMAIN}"),
    ];
    if !omit_agent {
        expected.push("user-agent: Mozilla/5.0 (Android; Mobile)".to_owned());
    }
    expected.push(format!("x-saltqueue-session: {session}"));
    assert_eq!(headers, expected);
    let at = original.to_ascii_lowercase().find("\r\ncookie: ").unwrap() + 10;
    (at..at + expected_cookie.len(), session.to_owned())
}

#[tokio::test]
#[ignore = "called by the local browser benchmark"]
async fn browser_peer() {
    let Ok(index) = std::env::var("TLSN_FIXTURE_ROLE") else {
        return;
    };
    let i: usize = index.parse().unwrap();
    let game = std::env::var("TLSN_FIXTURE_GAME").unwrap_or_else(|_| "maimai".to_owned());
    let profile = std::env::var("TLSN_FIXTURE_PROFILE").unwrap_or_else(|_| "CompactV2".to_owned());
    let tight = std::env::var("TLSN_FIXTURE_TIGHT").as_deref() == Ok("1");
    if tight {
        assert_eq!(profile, "CompactV3", "tight limits require CompactV3");
    }
    let (path, cookie, compact_budget, f) = match game.as_str() {
        "maimai" => (
            PATHS[i],
            COOKIE.to_owned(),
            384,
            Fixture::new(i..i + 1, RequestShape::Mobile),
        ),
        "chunithm" => {
            let (f, cookie) = Fixture::chunithm(i..i + 1, RequestShape::Mobile);
            // The longest GET on this fixture host leaves 32 bytes of headroom.
            assert_eq!(f.sent.len(), [480, 461, 477][i]);
            (CHUNI_PATHS[i], cookie, 512, f)
        }
        _ => panic!("unknown fixture game"),
    };
    let omit_agent = std::env::var("TLSN_FIXTURE_OMIT_AGENT").as_deref() == Ok("1");
    let request_len = if omit_agent {
        assert!(tight);
        let (head, end) = f
            .sent
            .split_once("\r\nUser-Agent: Mozilla/5.0 (Android; Mobile)")
            .unwrap();
        assert_eq!(end, "\r\n\r\n");
        head.len() + end.len()
    } else {
        f.sent.len()
    };
    let peer = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let origin = TcpListener::bind("127.0.0.1:0").await.unwrap();
    println!(
        "\n{}",
        json!({"peer":peer.local_addr().unwrap().port(), "origin":origin.local_addr().unwrap().port(), "path":path, "cookie":cookie})
    );
    let (socket, _) = peer.accept().await.unwrap();
    socket.set_nodelay(true).unwrap();
    let (driver, mut handle) = Session::new(socket.compat()).split();
    let task = tokio::spawn(driver);
    let verifier = handle
        .new_verifier(
            VerifierConfig::builder()
                .root_store(roots())
                .build()
                .unwrap(),
        )
        .unwrap();
    let VerifierCommitStart::Mpc(v) = verifier.commit().await.unwrap() else {
        panic!("MPC required")
    };
    let config = v.config();
    let (budget, sent_records, recv_records, online) = match profile.as_str() {
        "Latency" => {
            assert!(matches!(config.network(), NetworkSetting::Latency));
            assert!(supported_managed_mpc(config));
            (512, None, None, 32)
        }
        "CompactV2" => {
            assert!(matches!(config.network(), NetworkSetting::CompactV2));
            assert!(supported_managed_mpc(config));
            (compact_budget, Some(4), Some(3), 0)
        }
        "CompactV3" => {
            assert!(matches!(config.network(), NetworkSetting::CompactV3));
            assert!(!supported_managed_mpc(config));
            if tight {
                let budget = (request_len + 32).next_multiple_of(16);
                (budget, Some(3), Some(1), 0)
            } else {
                (compact_budget, Some(4), Some(3), 0)
            }
        }
        _ => panic!("unknown fixture profile"),
    };
    assert_eq!(config.max_sent_data(), budget);
    assert_eq!(config.max_recv_data(), LIMIT);
    assert_eq!(config.max_sent_records(), sent_records);
    assert_eq!(config.max_recv_records_online(), recv_records);
    assert_eq!(config.max_recv_data_online(), online);
    assert!(config.defer_decryption_from_start());
    let verify = async {
        let v = v.accept().await.unwrap().run().await.unwrap();
        let (out, v) = v.verify().await.unwrap().accept().await.unwrap();
        v.close().await.unwrap();
        handle.close();
        task.await.unwrap().unwrap();
        out
    };
    let serve = async {
        let (socket, _) = origin.accept().await.unwrap();
        socket.set_nodelay(true).unwrap();
        let mut stream = acceptor().accept(socket).await.unwrap();
        let mut request = vec![0; request_len];
        stream.read_exact(&mut request).await.unwrap();
        let (gap, id) = check_request(&request, path, &cookie, false, omit_agent);
        assert_eq!(&request[gap], cookie.as_bytes());
        for part in f.received.as_bytes().chunks(1000) {
            stream.write_all(part).await.unwrap();
        }
        stream.shutdown().await.unwrap();
        id
    };
    let (out, id) = tokio::join!(verify, serve);
    let ServerName::Dns(name) = out.server_name.unwrap();
    assert_eq!(name.as_str(), DOMAIN);
    let tx = out.transcript.unwrap();
    let (gap, session) = check_request(tx.sent_unsafe(), path, &cookie, true, omit_agent);
    assert_eq!(session, id);
    assert!(tx.sent_unauthed().iter().eq(std::iter::once(gap.clone())));
    let [TranscriptCommitment::Hash(h)] = out.transcript_commitments.as_slice() else {
        panic!("one commitment required")
    };
    // The browser independently hashes the fixture cookie with its fresh
    // blinder. The driver checks all three returned digests against that value.
    assert_eq!(h.direction, Direction::Sent);
    assert_eq!(h.hash.alg, HashAlgId::SHA256);
    assert!(h.idx.iter().eq(std::iter::once(gap)));
    assert_eq!(tx.len_received(), f.received.len());
    for r in tx.received_authed().iter() {
        assert_eq!(
            &tx.received_unsafe()[r.clone()],
            &f.received.as_bytes()[r.clone()]
        );
        assert!(f
            .hidden
            .iter()
            .all(|g| r.end <= g.start || r.start >= g.end));
    }
    check_fields(&f, &tx, i..i + 1, &game);
    println!(
        "\n{}",
        json!({"verified":true,"session":session,"binding":hex::encode(h.hash.value.as_bytes())})
    );
}

//! Loopback peer for scripts/test-prepared-proof.mjs. Synthetic data only.
use super::*;
use serde_json::json;
use tokio::net::TcpListener;

const CHUNI_PATHS: [&str; 3] = [
    "/mobile/index.php/friend/search/",
    "/mobile/home/",
    "/mobile/record/playlogDetail/",
];
const CHUNI_FIELDS: [&str; 3] = [
    "Your Friend Code： 1234567890123",
    concat!(
        r#"<div class="player_rating_num_block">"#,
        r#"<img src="https://chunithm-net-eng.com/mobile/images/rating/rating_silver_01.png">"#,
        r#"<img src="https://chunithm-net-eng.com/mobile/images/rating/rating_silver_05.png">"#,
        r#"<div class="player_rating_comma"><img src="https://chunithm-net-eng.com/mobile/images/rating/rating_silver_comma.png"></div>"#,
        r#"<img src="https://chunithm-net-eng.com/mobile/images/rating/rating_silver_09.png">"#,
        r#"<img src="https://chunithm-net-eng.com/mobile/images/rating/rating_silver_08.png"></div>"#
    ),
    concat!(
        r#"<div class="play_musicdata_title">Synthetic song</div>"#,
        r#"<img src="https://chunithm-net-eng.com/mobile/images/musiclevel_master.png">"#,
        r#"<div class="play_musicdata_score_text">1,007,235</div>"#,
        r#"<div class="box01 w420"><div class="box_inner01">2022/01/21 23:09</div></div>"#
    ),
];

fn check_request(
    bytes: &[u8],
    path: &str,
    expected_cookie: &str,
    redacted: bool,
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
    assert_eq!(headers.len(), 6);
    headers.sort_unstable();
    let session = headers[5].strip_prefix("x-saltqueue-session: ").unwrap();
    assert_eq!(uuid::Uuid::parse_str(session).unwrap().to_string(), session);
    let cookie = if redacted {
        "\0".repeat(expected_cookie.len())
    } else {
        expected_cookie.to_string()
    };
    assert_eq!(
        headers,
        [
            "accept-encoding: identity",
            "connection: close",
            &format!("cookie: {cookie}"),
            &format!("host: {DOMAIN}"),
            "user-agent: Mozilla/5.0 (Android; Mobile)",
            &format!("x-saltqueue-session: {session}")
        ]
    );
    let at = original.to_ascii_lowercase().find("\r\ncookie: ").unwrap() + 10;
    (at..at + expected_cookie.len(), session.to_owned())
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
#[ignore = "called by the local browser benchmark"]
async fn browser_peer() {
    let Ok(index) = std::env::var("TLSN_FIXTURE_ROLE") else {
        return;
    };
    let i: usize = index.parse().unwrap();
    let game = std::env::var("TLSN_FIXTURE_GAME").unwrap_or_else(|_| "maimai".to_owned());
    let combined = std::env::var_os("TLSN_FIXTURE_COMBINED").is_some();
    let detail = format!("{}{}", FIELDS[1], FIELDS[2]);
    let mut fields = FIELDS;
    if combined {
        assert_eq!(game, "maimai");
        assert_ne!(i, 1);
        fields[2] = &detail;
    }
    let (path, cookie, budget, f) = match game.as_str() {
        "maimai" => (
            PATHS[i],
            COOKIE.to_owned(),
            384,
            Fixture::for_game(
                i..i + 1,
                RequestShape::Mobile,
                &PATHS,
                &fields,
                COOKIE,
                "9876",
            ),
        ),
        "chunithm" => {
            // Keep the full synthetic friend list. The longest GET on this
            // fixture host leaves exactly 32 bytes of headroom.
            let cookie = format!("friendCodeList={}; {COOKIE}", "x".repeat(181));
            let f = Fixture::for_game(
                i..i + 1,
                RequestShape::Mobile,
                &CHUNI_PATHS,
                &CHUNI_FIELDS,
                &cookie,
                "235",
            );
            assert_eq!(f.sent.len(), [480, 461, 477][i]);
            (CHUNI_PATHS[i], cookie, 512, f)
        }
        _ => panic!("unknown fixture game"),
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
    let proxy = std::env::var_os("TLSN_FIXTURE_PROXY").is_some();
    let verify = async {
        let v = match verifier.commit().await.unwrap() {
            VerifierCommitStart::Mpc(v) => {
                assert!(!proxy && supported_managed_mpc(v.config()));
                assert_eq!(v.config().max_sent_data(), budget);
                assert_eq!(v.config().max_recv_data(), LIMIT);
                assert!(matches!(v.config().network(), NetworkSetting::CompactV2));
                v.accept().await.unwrap().run().await.unwrap()
            }
            VerifierCommitStart::Proxy(v) => {
                assert!(proxy);
                assert_eq!(v.config().server_name().as_str(), DOMAIN);
                let v = v.accept().await.unwrap();
                let socket = tokio::net::TcpStream::connect(origin.local_addr().unwrap())
                    .await
                    .unwrap();
                let v = v
                    .run(crate::proxy::Bounded::new(socket).compat())
                    .await
                    .unwrap();
                let roots = tlsn::webpki::ServerCertVerifier::new(&roots()).unwrap();
                let verify = |name, limit| {
                    crate::proxy::verify_observed(v.tls_transcript(), name, limit, LIMIT, &roots)
                };
                verify(DOMAIN, budget).unwrap();
                assert!(verify("wrong.example", budget).is_err());
                assert!(verify(DOMAIN, 1).is_err());
                v
            }
        };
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
        let mut request = vec![0; f.sent.len()];
        stream.read_exact(&mut request).await.unwrap();
        let (gap, id) = check_request(&request, path, &cookie, false);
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
    let (gap, session) = check_request(tx.sent_unsafe(), path, &cookie, true);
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
    if combined && i == 2 {
        check_fields(&f, &tx, 1..2, &game);
    }
    println!(
        "\n{}",
        json!({"verified":true,"session":session,"binding":hex::encode(h.hash.value.as_bytes())})
    );
}

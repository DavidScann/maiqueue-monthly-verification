//! Offline MPC experiment. Only the synthetic origin accepts these three requests.
//! Never turn a combined transcript into three independently admitted results.
mod browser;
use crate::{challenge, verifier::supported_managed_mpc};
use sha2::{Digest, Sha256};
use std::{
    ops::Range,
    sync::{
        atomic::{AtomicUsize, Ordering},
        Arc,
    },
    time::Duration,
};
use tlsn::{
    config::{
        prove::ProveConfig,
        prover::ProverConfig,
        tls::TlsClientConfig,
        tls_commit::mpc::{MpcTlsConfig, NetworkSetting},
        verifier::VerifierConfig,
    },
    connection::ServerName,
    hash::{Blinder, HashAlgId},
    transcript::{
        Direction, PartialTranscript, Subsequence, TranscriptCommitConfig, TranscriptCommitment,
        TranscriptCommitmentKind,
    },
    verifier::VerifierCommitStart,
    webpki::{CertificateDer, RootCertStore},
    Session,
};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio_util::{
    compat::{FuturesAsyncReadCompatExt, TokioAsyncReadCompatExt},
    io::InspectWriter,
};

const DOMAIN: &str = "test-server.io";
const LIMIT: usize = 65536;
const COOKIE: &str = "userId=synthetic-fixture-000001";
const PATHS: [&str; 3] = [
    "/maimai-mobile/friend/userFriendCode/",
    "/maimai-mobile/home/",
    "/maimai-mobile/record/playlogDetail/?idx=123456789",
];
const FIELDS: [&str; 3] = [
    r#"<div class="see_through_block m_t_5 m_b_5 p_5 t_c f_15">1234567890123</div>"#,
    r#"<div class="rating_block">15234</div>"#,
    concat!(
        r#"<div class="basic_block m_5 m_t_17 m_r_60 p_5 p_l_10 f_13 break">Synthetic song</div>"#,
        r#"<img src="https://maimaidx-eng.com/maimai-mobile/img/diff_master.png">"#,
        r#"<img src="https://maimaidx-eng.com/maimai-mobile/img/music_standard.png">"#,
        r#"<span class="v_b">2022/01/21 23:09</span><div class="playlog_achievement_txt">99.9876%</div>"#,
        r#"<img src="https://maimaidx-eng.com/maimai-mobile/img/playlog/deluxscore.png"><div class="white p_r_5 f_15 f_r">2,458 / 2,781</div>"#
    ),
];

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

#[derive(Clone, Copy, PartialEq)]
enum RequestShape {
    Padded,
    Mobile,
    OriginForm,
}

// Independent wire images. Keep the same cookie, session ID and response
// fields even for the test-only HTTP/1.1 pipelining experiments.
#[derive(Default)]
struct Fixture {
    sent: String,
    received: String,
    cookies: Vec<Range<usize>>,
    hidden: Vec<Range<usize>>,
    pages: Vec<Range<usize>>,
}
impl Fixture {
    fn new(roles: Range<usize>, shape: RequestShape) -> Self {
        Self::for_game(roles, shape, &PATHS, &FIELDS, COOKIE, "9876")
    }
    fn chunithm(roles: Range<usize>, shape: RequestShape) -> (Self, String) {
        // Keep the full synthetic friend list in every request, as in the browser.
        let cookie = format!("friendCodeList={}; {COOKIE}", "x".repeat(181));
        let fixture = Self::for_game(roles, shape, &CHUNI_PATHS, &CHUNI_FIELDS, &cookie, "235");
        (fixture, cookie)
    }
    fn for_game(
        roles: Range<usize>,
        shape: RequestShape,
        paths: &[&str; 3],
        body: &[&str; 3],
        cookie: &str,
        split_score: &str,
    ) -> Self {
        let mut f = Self::default();
        let last = roles.end - 1;
        for i in roles {
            let path = paths[i];
            let connection = if i == last { "close" } else { "keep-alive" };
            let start = f.sent.len();
            let target = if shape == RequestShape::OriginForm {
                path.to_owned()
            } else {
                format!("https://{DOMAIN}{path}")
            };
            f.sent.push_str(&format!(
                "GET {target} HTTP/1.1\r\nHost: {DOMAIN}\r\nCookie: "
            ));
            f.cookies.push(f.sent.len()..f.sent.len() + cookie.len());
            f.sent.push_str(cookie);
            // HTTP/1.1 defaults to a persistent connection. The last GET
            // still requests close to let deferred decryption finish.
            if i == last || shape != RequestShape::OriginForm {
                f.sent.push_str(&format!("\r\nConnection: {connection}"));
            }
            f.sent.push_str("\r\nAccept-Encoding: identity\r\nX-Saltqueue-Session: 00000000-0000-4000-8000-000000000001");
            match shape {
                RequestShape::Padded => {
                    f.sent.push_str("\r\nUser-Agent: ");
                    f.sent.push_str(&"x".repeat(start + 448 - f.sent.len() - 4));
                }
                RequestShape::Mobile => f
                    .sent
                    .push_str("\r\nUser-Agent: Mozilla/5.0 (Android; Mobile)"),
                RequestShape::OriginForm => {}
            }
            f.sent.push_str("\r\n\r\n");
            let offset = f.received.len();
            let fields = body[i];
            let padding = [8192, 18000, 30000][i] - fields.len();
            f.received.push_str("HTTP/1.1 200 OK\r\nSet-Cookie: ");
            f.hide("synthetic-private");
            if i == 2 {
                let (a, b) = fields.split_at(fields.find(split_score).unwrap() + 1);
                f.received.push_str(&format!(
                    "\r\nTransfer-Encoding: chunked\r\n\r\n{:x}\r\n{a}\r\n{:x}\r\n{b}",
                    a.len(),
                    b.len() + padding
                ));
                f.hide(&"p".repeat(padding));
                f.received.push_str("\r\n0\r\n\r\n");
            } else {
                f.received.push_str(&format!(
                    "\r\nContent-Length: {}\r\n\r\n{fields}",
                    fields.len() + padding
                ));
                f.hide(&"p".repeat(padding));
            }
            f.pages.push(offset..f.received.len());
        }
        assert!(f.received.len() <= LIMIT);
        f
    }
    fn hide(&mut self, s: &str) {
        self.hidden
            .push(self.received.len()..self.received.len() + s.len());
        self.received.push_str(s);
    }
}

fn public_ranges(len: usize, hidden: &[Range<usize>]) -> Vec<Range<usize>> {
    let mut ranges = vec![];
    let mut start = 0;
    for gap in hidden {
        ranges.push(start..gap.start);
        start = gap.end;
    }
    if start < len {
        ranges.push(start..len);
    }
    ranges
}

// The fixture is a byte-exact oracle, never a parser of arbitrary HTTP traffic.
// Verify every visible byte and the precise gaps before using known boundaries.
fn check_pages(f: &Fixture, tx: &PartialTranscript, roles: Range<usize>, game: &str) {
    assert_eq!(tx.len_sent(), f.sent.len());
    assert_eq!(tx.len_received(), f.received.len());
    assert_eq!(tx.sent_unauthed().iter().collect::<Vec<_>>(), f.cookies);
    assert_eq!(tx.received_unauthed().iter().collect::<Vec<_>>(), f.hidden);
    for range in tx.sent_authed().iter() {
        assert_eq!(&tx.sent_unsafe()[range.clone()], &f.sent.as_bytes()[range])
    }
    for range in tx.received_authed().iter() {
        assert_eq!(
            &tx.received_unsafe()[range.clone()],
            &f.received.as_bytes()[range]
        )
    }
    check_fields(f, tx, roles, game);
}

fn check_fields(f: &Fixture, tx: &PartialTranscript, roles: Range<usize>, game: &str) {
    let ticket: challenge::Ticket = serde_json::from_value(serde_json::json!({
        "version":"1.1.0","sessionId":"00000000-0000-4000-8000-000000000001","context":"fixture",
        "issuedAt":0,"expiresAt":1800000,"callbackUrl":"https://queue.test/callback",
        "challenge":{"id":"fixture","game":game,"tier":"MASTER","song":"Synthetic song","difficulty":"MASTER","chartType":"STD","startsAt":"2022-01-01T00:00:00Z","endsAt":"2022-02-01T00:00:00Z"}
    })).unwrap();
    if roles.len() > 1 {
        assert!(challenge::account_id(tx, game).is_err());
        // Cut the final byte off the chunk terminator. Even with all
        // disclosed fields present, incomplete framing must fail.
        let page = f.pages.last().unwrap();
        let truncated = page_response(tx, page.start..page.end - 1);
        assert!(challenge::parse_play(&truncated, &ticket).is_err());
    }
    for (role, page) in roles.zip(&f.pages) {
        let response = page_response(tx, page.clone());
        match role {
            0 => assert_eq!(
                challenge::account_id(&response, game).unwrap(),
                "1234567890123"
            ),
            1 => assert_eq!(
                challenge::player_rating(&response, &ticket).unwrap(),
                if game == "maimai" { "15234" } else { "15.98" }
            ),
            2 => {
                let play = challenge::parse_play(&response, &ticket).unwrap();
                if game == "maimai" {
                    assert_eq!(play.achievement.as_deref(), Some("99.9876"));
                    assert_eq!(play.dx_score.as_deref(), Some("2458"));
                } else {
                    assert_eq!(play.score.as_deref(), Some("1007235"));
                }
            }
            _ => unreachable!(),
        }
    }
}

fn page_response(tx: &PartialTranscript, page: Range<usize>) -> PartialTranscript {
    let mut response = PartialTranscript::new(0, page.len());
    for range in tx.received_authed().iter() {
        let a = range.start.max(page.start);
        let b = range.end.min(page.end);
        if a < b {
            response.union_subsequence(
                Direction::Received,
                &Subsequence::new(
                    (a - page.start..b - page.start).into(),
                    tx.received_unsafe()[a..b].to_vec(),
                )
                .unwrap(),
            );
        }
    }
    response
}

// The verifier receives one blinded SHA-256 digest for each private header.
// Require the exact positions and count, regardless of commitment order.
fn matches_bindings(
    expected: &[Range<usize>],
    commitments: &[TranscriptCommitment],
    digest: &[u8],
) -> bool {
    if expected.is_empty() || expected.len() != commitments.len() {
        return false;
    }
    for range in expected {
        let Some(hash) = commitments.iter().find_map(|c| match c {
            TranscriptCommitment::Hash(h)
                if h.direction == Direction::Sent
                    && h.hash.alg == HashAlgId::SHA256
                    && h.idx.iter().eq(std::iter::once(range.clone())) =>
            {
                Some(&h.hash)
            }
            _ => None,
        }) else {
            return false;
        };
        if hash.value.as_bytes() != digest {
            return false;
        }
    }
    true
}

fn roots() -> RootCertStore {
    RootCertStore {
        roots: vec![CertificateDer(
            include_bytes!(
                "../../../../vendor/tlsn/crates/server-fixture/certs/src/tls/root_ca_cert.der"
            )
            .to_vec(),
        )],
    }
}

// Independent local TLS peer, restricted to the public TLSNotary test identity.
fn acceptor() -> tokio_native_tls::TlsAcceptor {
    let identity = native_tls::Identity::from_pkcs8(
        include_bytes!(
            "../../../../vendor/tlsn/crates/server-fixture/certs/src/tls/test_server.crt"
        ),
        include_bytes!(
            "../../../../vendor/tlsn/crates/server-fixture/certs/src/tls/test_server.key"
        ),
    )
    .unwrap();
    tokio_native_tls::TlsAcceptor::from(native_tls::TlsAcceptor::new(identity).unwrap())
}

async fn origin(socket: tokio::io::DuplexStream, f: &Fixture) {
    let mut stream = acceptor().accept(socket).await.unwrap();
    let mut data = vec![0; f.sent.len()];
    stream.read_exact(&mut data).await.unwrap();
    assert_eq!(data, f.sent.as_bytes());
    // The combined response spans four TLS records, independent of HTTP
    // chunk boundaries. No application records need online decryption.
    for chunk in f.received.as_bytes().chunks(16384) {
        stream.write_all(chunk).await.unwrap();
    }
    stream.shutdown().await.unwrap();
}

#[derive(Default)]
struct Transfer {
    setup: usize,
    total: usize,
    download: usize,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
enum Profile {
    Original,
    Compact,
    Exact,
    Short,
    Bounded,
    BoundedShort,
    V2,
    V2Short,
    SharedBudget,
    SharedExact,
    OriginBudget,
    OriginExact,
    OriginTight,
    OriginTightExact,
}

async fn measure(roles: Range<usize>, profile: Profile, blinder: [u8; 16]) -> Transfer {
    measure_version(roles, profile, blinder, false, "maimai").await
}

async fn measure_version(
    roles: Range<usize>,
    profile: Profile,
    blinder: [u8; 16],
    v3: bool,
    game: &str,
) -> Transfer {
    use std::future::IntoFuture;
    let shape = match profile {
        Profile::OriginBudget
        | Profile::OriginExact
        | Profile::OriginTight
        | Profile::OriginTightExact => {
            assert_eq!(roles, 0..3);
            RequestShape::OriginForm
        }
        Profile::Short
        | Profile::BoundedShort
        | Profile::V2Short
        | Profile::SharedBudget
        | Profile::SharedExact => RequestShape::Mobile,
        _ => RequestShape::Padded,
    };
    let (f, cookie) = match game {
        "maimai" => (Fixture::new(roles.clone(), shape), COOKIE.to_owned()),
        "chunithm" => {
            assert!(shape == RequestShape::OriginForm);
            let (f, cookie) = Fixture::chunithm(roles.clone(), shape);
            assert_eq!(f.sent.len(), 1185);
            (f, cookie)
        }
        _ => panic!("unknown fixture game"),
    };
    // Exact discloses request length and leaves zero slack. Test only.
    let allowance = match profile {
        Profile::Exact
        | Profile::SharedExact
        | Profile::OriginExact
        | Profile::OriginTightExact => f.sent.len(),
        // Reserve two extra AES blocks once for the single combined write.
        Profile::OriginTight => (f.sent.len() + 32).next_multiple_of(16),
        // The three pipelined GETs use one write. Apply the same 64-byte
        // margin once, then round the combined length to a 64-byte bucket.
        Profile::SharedBudget | Profile::OriginBudget => (f.sent.len() + 64).next_multiple_of(64),
        Profile::Short | Profile::BoundedShort | Profile::V2Short => 384 * roles.len(),
        _ => 512 * roles.len(),
    };
    assert!(f.sent.len() <= allowance);
    let cfg = MpcTlsConfig::builder()
        .max_sent_data(allowance)
        .max_recv_data(LIMIT);
    let cfg = if v3 {
        assert!(
            matches!(profile, Profile::V2 | Profile::V2Short) || shape == RequestShape::OriginForm
        );
        cfg.network(NetworkSetting::CompactV3)
    } else if matches!(profile, Profile::Bounded | Profile::BoundedShort) {
        cfg.network(NetworkSetting::BoundedGhash)
    } else if matches!(
        profile,
        Profile::V2
            | Profile::V2Short
            | Profile::SharedBudget
            | Profile::SharedExact
            | Profile::OriginBudget
            | Profile::OriginExact
    ) {
        cfg.network(NetworkSetting::CompactV2)
    } else {
        cfg
    };
    let cfg = match profile {
        Profile::Original => cfg,
        Profile::Compact
        | Profile::Short
        | Profile::Bounded
        | Profile::BoundedShort
        | Profile::V2
        | Profile::SharedBudget
        | Profile::OriginBudget
        | Profile::V2Short => cfg
            .max_recv_data_online(0)
            .max_sent_records(4)
            .max_recv_records_online(3),
        Profile::Exact | Profile::SharedExact | Profile::OriginExact => cfg
            .max_recv_data_online(0)
            .max_sent_records(3)
            .max_recv_records_online(2),
        // Finished, one application write and close_notify. Only the server's
        // Finished needs an online tag before the deferred application data.
        Profile::OriginTight | Profile::OriginTightExact => {
            assert!(v3);
            cfg.max_recv_data_online(0)
                .max_sent_records(3)
                .max_recv_records_online(1)
        }
    }
    .build()
    .unwrap();
    // Match the capacity used by the vendored TLSNotary session test.
    let (client, server) = tokio::io::duplex(2 << 23);
    let count = Arc::new(AtomicUsize::new(0));
    let bytes = count.clone();
    let client = InspectWriter::new(client, move |buf: &[u8]| {
        bytes.fetch_add(buf.len(), Ordering::Relaxed);
    });
    let incoming = Arc::new(AtomicUsize::new(0));
    let down = incoming.clone();
    let server = InspectWriter::new(server, move |buf: &[u8]| {
        down.fetch_add(buf.len(), Ordering::Relaxed);
    });
    let (pd, mut ph) = Session::new(client.compat()).split();
    let (vd, mut vh) = Session::new(server.compat()).split();
    let prover = ph
        .new_prover(ProverConfig::builder().build().unwrap())
        .unwrap();
    let verifier = vh
        .new_verifier(
            VerifierConfig::builder()
                .root_store(roots())
                .build()
                .unwrap(),
        )
        .unwrap();
    let pd = tokio::spawn(tokio::task::unconstrained(pd));
    let vd = tokio::spawn(tokio::task::unconstrained(vd));
    let (client, server) = tokio::io::duplex(4096);
    let prove = async {
        let prover = tokio::time::timeout(Duration::from_secs(30), prover.commit(cfg))
            .await
            .expect("MPC setup stalled")
            .unwrap();
        let setup = count.load(Ordering::Relaxed);
        let (conn, driver) = prover
            .connect(
                TlsClientConfig::builder()
                    .server_name(ServerName::Dns(DOMAIN.try_into().unwrap()))
                    .root_store(roots())
                    .build()
                    .unwrap(),
                client.compat(),
            )
            .unwrap();
        let mut conn = conn.compat();
        let run = tokio::spawn(driver.into_future());
        // Deferred decryption requires all GETs before the first response.
        conn.write_all(f.sent.as_bytes()).await.unwrap();
        conn.shutdown().await.unwrap();
        let mut page_data = vec![];
        conn.read_to_end(&mut page_data).await.unwrap();
        let mut prover = run.await.unwrap().unwrap();
        assert!(page_data == f.received.as_bytes());
        let tx = prover.transcript();
        let mut commitments = TranscriptCommitConfig::builder(tx);
        for range in &f.cookies {
            commitments
                .commit_with_kind(
                    range,
                    Direction::Sent,
                    TranscriptCommitmentKind::Hash {
                        alg: HashAlgId::SHA256,
                    },
                )
                .unwrap();
        }
        let mut disclosure = ProveConfig::builder(tx);
        disclosure
            .server_identity()
            .hash_blinder(Blinder::from_bytes(blinder))
            .transcript_commit(commitments.build().unwrap());
        for r in public_ranges(f.sent.len(), &f.cookies) {
            disclosure.reveal_sent(&r).unwrap();
        }
        for r in public_ranges(f.received.len(), &f.hidden) {
            disclosure.reveal_recv(&r).unwrap();
        }
        prover.prove(&disclosure.build().unwrap()).await.unwrap();
        prover.close().await.unwrap();
        setup
    };
    let single = roles.len() == 1;
    let verify = tokio::spawn(async move {
        let VerifierCommitStart::Mpc(v) = verifier.commit().await.unwrap() else {
            panic!("MPC required")
        };
        assert_eq!(v.config().max_sent_data(), allowance);
        assert_eq!(v.config().max_recv_data(), LIMIT);
        if shape == RequestShape::OriginForm {
            let config = v.config();
            assert!(matches!(
                (v3, config.network()),
                (false, NetworkSetting::CompactV2) | (true, NetworkSetting::CompactV3)
            ));
            let (sent, received) = match profile {
                Profile::OriginBudget => (4, 3),
                Profile::OriginExact => (3, 2),
                Profile::OriginTight | Profile::OriginTightExact => (3, 1),
                _ => unreachable!(),
            };
            assert_eq!(config.max_sent_records(), Some(sent));
            assert_eq!(config.max_recv_records_online(), Some(received));
            assert_eq!(config.max_recv_data_online(), 0);
            assert!(config.defer_decryption_from_start());
        }
        // The experimental three-GET profile must stay out of managed admission.
        // The GHASH-only comparator is a laboratory control.
        assert_eq!(
            supported_managed_mpc(v.config()),
            single && !v3 && !matches!(profile, Profile::Bounded | Profile::BoundedShort)
        );
        let v = v.accept().await.unwrap().run().await.unwrap();
        let (out, v) = v.verify().await.unwrap().accept().await.unwrap();
        v.close().await.unwrap();
        out
    });
    let (setup, out, ()) = tokio::join!(prove, verify, origin(server, &f));
    let out = out.unwrap();
    ph.close();
    vh.close();
    let (p, v) = tokio::time::timeout(Duration::from_secs(5), async { tokio::join!(pd, vd) })
        .await
        .expect("session shutdown stalled");
    p.unwrap().unwrap();
    v.unwrap().unwrap();
    let total = count.load(Ordering::Relaxed);
    let download = incoming.load(Ordering::Relaxed);
    let ServerName::Dns(name) = out.server_name.unwrap();
    assert_eq!(name.as_str(), DOMAIN);
    let digest = Sha256::new()
        .chain_update(cookie.as_bytes())
        .chain_update(blinder)
        .finalize();
    let tx = out.transcript.unwrap();
    let mut commitments = out.transcript_commitments;
    assert!(matches_bindings(&f.cookies, &commitments, &digest));
    check_pages(&f, &tx, roles.clone(), game);
    if roles.len() > 1 {
        // Model one cookie from a different account without sending it.
        let TranscriptCommitment::Hash(h) = &mut commitments[1] else {
            unreachable!()
        };
        h.hash = tlsn::transcript::hash::hash_plaintext(
            tlsn::hash::HashProvider::default()
                .get(&HashAlgId::SHA256)
                .unwrap(),
            cookie.replace("000001", "000002").as_bytes(),
            &Blinder::from_bytes(blinder),
        );
        assert!(!matches_bindings(&f.cookies, &commitments, &digest));
        assert!(!matches_bindings(&f.cookies, &commitments[..2], &digest));
    }
    println!(
        "{}{profile:?} v3={v3} roles={roles:?} request={} allowance={allowance} response={} setup={setup} total={total} download={download}",
        game_prefix(game), f.sent.len(), f.received.len()
    );
    Transfer {
        setup,
        total,
        download,
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "runs 32 full MPC proofs against a local TLS fixture"]
async fn compare_setup_and_full_upload() {
    tokio::time::timeout(Duration::from_secs(300), async {
        use Profile::*;
        let mut sums = std::collections::HashMap::new();
        for profile in [
            Profile::Original,
            Profile::Compact,
            Profile::Short,
            Profile::Bounded,
            Profile::BoundedShort,
            Profile::V2,
            Profile::V2Short,
        ] {
            let blinder = *uuid::Uuid::new_v4().as_bytes();
            let mut sum = Transfer::default();
            for i in 0..3 {
                let t = measure(i..i + 1, profile, blinder).await;
                sum.setup += t.setup;
                sum.total += t.total;
                sum.download += t.download;
            }
            println!(
                "individual {profile:?} setup={} total={} download={}",
                sum.setup, sum.total, sum.download
            );
            sums.insert(profile, sum);
        }
        let combined = measure(0..3, Profile::Compact, *uuid::Uuid::new_v4().as_bytes()).await;
        let exact = measure(0..3, Profile::Exact, *uuid::Uuid::new_v4().as_bytes()).await;
        let short = measure(0..3, Profile::Short, *uuid::Uuid::new_v4().as_bytes()).await;
        let bounded = measure(0..3, Profile::Bounded, *uuid::Uuid::new_v4().as_bytes()).await;
        let bounded_short = measure(
            0..3,
            Profile::BoundedShort,
            *uuid::Uuid::new_v4().as_bytes(),
        )
        .await;
        let v2 = measure(0..3, Profile::V2, *uuid::Uuid::new_v4().as_bytes()).await;
        let v2_short = measure(0..3, Profile::V2Short, *uuid::Uuid::new_v4().as_bytes()).await;
        let shared = measure(
            0..3,
            Profile::SharedBudget,
            *uuid::Uuid::new_v4().as_bytes(),
        )
        .await;
        let shared_exact = measure(0..3, SharedExact, *uuid::Uuid::new_v4().as_bytes()).await;
        let origin = measure(0..3, OriginBudget, *uuid::Uuid::new_v4().as_bytes()).await;
        let origin_exact = measure(0..3, OriginExact, *uuid::Uuid::new_v4().as_bytes()).await;
        for (before, after) in [
            (&v2_short, &shared),
            (&shared, &shared_exact),
            (&shared, &origin),
            (&origin, &origin_exact),
            (&shared_exact, &origin_exact),
            (&sums[&Bounded], &sums[&V2]),
            (&sums[&BoundedShort], &sums[&V2Short]),
            (&bounded, &v2),
            (&bounded_short, &v2_short),
            (&sums[&Compact], &sums[&Bounded]),
            (&sums[&Short], &sums[&BoundedShort]),
            (&combined, &bounded),
            (&short, &bounded_short),
        ] {
            assert!(after.setup < before.setup && after.total < before.total);
            assert!(after.total + after.download < before.total + before.download);
        }
        assert!(sums[&Compact].total < sums[&Original].total);
        assert!(sums[&Short].total < sums[&Compact].total);
        assert!(combined.total < sums[&Short].total);
        assert!(exact.total < combined.total);
        assert!(short.total < exact.total);
    })
    .await
    .unwrap();
}

// Preserve the existing maimai log format for benchmark consumers.
fn game_prefix(game: &str) -> &'static str {
    match game {
        "maimai" => "",
        "chunithm" => "chunithm ",
        _ => panic!("unknown fixture game"),
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "runs paired local MPC proofs for the experimental setup profile"]
async fn compare_compact_v3() {
    use Profile::*;
    compare_profiles("maimai", &[V2Short, V2, OriginBudget, OriginExact]).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "runs paired combined CHUNITHM proofs against a local TLS fixture"]
async fn compare_combined_chunithm() {
    compare_profiles("chunithm", &[Profile::OriginBudget, Profile::OriginExact]).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "compares combined CompactV3 record and request limits on both local fixtures"]
async fn compare_combined_tight() {
    use Profile::*;
    tokio::time::timeout(Duration::from_secs(240), async {
        for game in ["maimai", "chunithm"] {
            for (baseline, tight) in [(OriginBudget, OriginTight), (OriginExact, OriginTightExact)]
            {
                let run = |profile| {
                    measure_version(0..3, profile, *uuid::Uuid::new_v4().as_bytes(), true, game)
                };
                let before = run(baseline).await;
                let after = run(tight).await;
                assert!(after.setup < before.setup && after.total < before.total);
            }
        }
    })
    .await
    .unwrap();
}

// Compare identical HTTP and disclosure plans with fresh, independent sessions.
async fn compare_profiles(game: &str, profiles: &[Profile]) {
    use Profile::*;
    tokio::time::timeout(Duration::from_secs(240), async {
        for &profile in profiles {
            let mut totals = [Transfer::default(), Transfer::default()];
            for (index, sum) in totals.iter_mut().enumerate() {
                let blinder = *uuid::Uuid::new_v4().as_bytes();
                let requests = if matches!(profile, V2Short | V2) {
                    vec![0..1, 1..2, 2..3]
                } else {
                    vec![0..3]
                };
                for roles in requests {
                    let t = measure_version(roles, profile, blinder, index == 1, game).await;
                    sum.setup += t.setup;
                    sum.total += t.total;
                    sum.download += t.download;
                }
                println!(
                    "{}paired {profile:?} v3={} setup={} total={} download={}",
                    game_prefix(game),
                    index == 1,
                    sum.setup,
                    sum.total,
                    sum.download
                );
            }
            let [before, after] = totals;
            assert!(after.setup < before.setup && after.total < before.total);
            assert!(after.total + after.download < before.total + before.download);
        }
    })
    .await
    .unwrap();
}

// Probe just the fixed preprocessing cost. Neither party contacts a TLS
// server or generates a proof. These settings cannot encode a game request.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
#[ignore = "compares preprocessing without application traffic"]
async fn setup_only() {
    let before = measure_setup(NetworkSetting::CompactV2, 2).await;
    let after = measure_setup(NetworkSetting::CompactV3, 2).await;
    let tight = measure_setup(NetworkSetting::CompactV3, 1).await;
    assert!(tight < after);
    assert!(after < before);
}

async fn measure_setup(network: NetworkSetting, online_records: usize) -> usize {
    let (client, server) = tokio::io::duplex(2 << 23);
    let count = Arc::new(AtomicUsize::new(0));
    let bytes = count.clone();
    let client = InspectWriter::new(client, move |buf: &[u8]| {
        bytes.fetch_add(buf.len(), Ordering::Relaxed);
    });
    let (pd, mut ph) = Session::new(client.compat()).split();
    let (vd, mut vh) = Session::new(server.compat()).split();
    let prover = ph
        .new_prover(ProverConfig::builder().build().unwrap())
        .unwrap();
    let verifier = vh
        .new_verifier(
            VerifierConfig::builder()
                .root_store(roots())
                .build()
                .unwrap(),
        )
        .unwrap();
    let pd = tokio::spawn(tokio::task::unconstrained(pd));
    let vd = tokio::spawn(tokio::task::unconstrained(vd));
    let cfg = MpcTlsConfig::builder()
        .network(network)
        .max_sent_data(1)
        .max_recv_data(LIMIT)
        .max_recv_data_online(0)
        .max_sent_records(3)
        .max_recv_records_online(online_records)
        .build()
        .unwrap();
    assert!(!supported_managed_mpc(&cfg));
    let accept = async {
        let VerifierCommitStart::Mpc(v) = verifier.commit().await.unwrap() else {
            panic!("MPC required")
        };
        v.accept().await.unwrap()
    };
    let (p, _v) = tokio::time::timeout(Duration::from_secs(30), async {
        tokio::join!(prover.commit(cfg), accept)
    })
    .await
    .expect("setup probe stalled");
    let _p = p.unwrap();
    let setup = count.load(Ordering::Relaxed);
    println!(
        "SetupOnly network={network:?} allowance=1 setup={setup} online_records={online_records}"
    );
    ph.close();
    vh.close();
    pd.abort();
    vd.abort();
    setup
}

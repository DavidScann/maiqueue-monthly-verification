//! Only synthetic, authenticated transcripts and a local mock compute channel.
use super::*;
use axum::{body::Bytes, http::HeaderMap, routing::post, Router};
use serde_json::json;
use tlsn::transcript::{Direction, PartialTranscript, Subsequence};

const MAI: &str = concat!(
    r#"<div class="basic_block m_5 m_t_17 m_r_60 p_5 p_l_10 f_13 break">Private song</div>"#,
    r#"<img src="https://maimaidx-eng.com/maimai-mobile/img/diff_master.png">"#,
    r#"<img src="https://maimaidx-eng.com/maimai-mobile/img/music_dx.png">"#,
    r#"<span class="v_b">2022/01/21 23:09</span>"#,
    r#"<div class="playlog_achievement_txt">99.9876%</div>"#,
    r#"<img src="https://maimaidx-eng.com/maimai-mobile/img/playlog/deluxscore.png">"#,
    r#"<div class="white p_r_5 f_15 f_r">2,458 / 2,781</div>"#,
);
const CHUNI: &str = concat!(
    r#"<div class="play_musicdata_title">Private song</div>"#,
    r#"<img src="https://chunithm-net-eng.com/mobile/images/musiclevel_master.png">"#,
    r#"<div class="box01 w420"><div class="box_inner01">2022/01/21 23:09</div></div>"#,
    r#"<div class="play_musicdata_score_text">1,007,235</div>"#,
);

fn ticket(game: &str) -> Ticket {
    let now = challenge::now_ms();
    serde_json::from_value(json!({
        "version":"1.1.0","sessionId":uuid::Uuid::new_v4(),"context":"private player",
        "issuedAt":now,"expiresAt":now+1800000,"callbackUrl":"https://queue.test/callback",
        "challenge":{"id":"example","game":game,"tier":"MASTER","song":"Private song",
                     "difficulty":"MASTER","chartType":if game == "maimai" { "DX" } else { "STD" },
                     "startsAt":"2022-01-01T00:00:00Z","endsAt":"2022-02-01T00:00:00Z"}
    }))
    .unwrap()
}

fn response(body: &[u8]) -> PartialTranscript {
    let mut wire =
        format!("HTTP/1.1 200 OK\r\nContent-Length: {}\r\n\r\n", body.len()).into_bytes();
    wire.extend_from_slice(body);
    let mut t = PartialTranscript::new(0, wire.len());
    t.union_subsequence(
        Direction::Received,
        &Subsequence::new((0..wire.len()).into(), wire).unwrap(),
    );
    t
}

#[test]
fn classifies_disclosed_record_fields_only() {
    for (game, body) in [("maimai", MAI), ("chunithm", CHUNI)] {
        let t = ticket(game);
        let parse = |body: &str| challenge::parse_play(&response(body.as_bytes()), &t);
        assert!(parse(body).is_ok());
        for (changed, field, issue) in [
            (body.repeat(2), "song_title", "multiple"),
            (
                body.replace("master.png", "unknown.png"),
                "difficulty",
                "missing",
            ),
            (body.replace("01/21", "01/39"), "play_time", "invalid"),
            (body.replace("23:09", "private"), "play_time", "invalid"),
        ] {
            let error = parse(&changed).unwrap_err();
            let detail = error.downcast_ref::<challenge::RecordError>().unwrap();
            assert_eq!(json!([detail.field, detail.issue]), json!([field, issue]));
        }
        for mismatch in [
            body.replace("Private song", "Other"),
            body.replace("01/21", "02/01"),
            body.replace("master.png", "expert.png"),
        ] {
            assert!(!parse(&mismatch).unwrap_err().is::<challenge::RecordError>());
        }
        let bad = challenge::parse_play(&PartialTranscript::new(0, 48), &t).unwrap_err();
        assert!(!bad.is::<challenge::RecordError>());
        let bad = challenge::parse_play(&response(b"private\xff"), &t).unwrap_err();
        let detail = bad.downcast_ref::<challenge::RecordError>().unwrap();
        assert_eq!(
            json!([detail.field, detail.issue]),
            json!(["record", "invalid"])
        );
    }
}

#[tokio::test]
async fn signs_only_closed_categories_and_identifiers_even_if_edge_rejects() {
    let endpoint = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let root = format!("http://{}/edge", endpoint.local_addr().unwrap());
    let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
    let app = Router::new().route(
        "/edge/diagnostic-native",
        post(move |headers: HeaderMap, body: Bytes| async move {
            tx.send((headers, body)).unwrap();
            StatusCode::SERVICE_UNAVAILABLE
        }),
    );
    let server = tokio::spawn(async move { axum::serve(endpoint, app).await.unwrap() });
    let client = Arc::new(Compute::new(root, "b".repeat(64)).unwrap());
    for (game, body, field, issue) in [
        (
            "maimai",
            MAI.replace("music_dx.png", "missing.png"),
            "chart_type",
            "missing",
        ),
        (
            "maimai",
            MAI.replace("99.9876", "102.0000"),
            "achievement",
            "invalid",
        ),
        (
            "maimai",
            MAI.replace("2,458", "9,999"),
            "dx_score",
            "invalid",
        ),
        (
            "maimai",
            format!(r#"{MAI}<div class="playlog_achievement_txt">78.9012%</div>"#),
            "achievement",
            "multiple",
        ),
        (
            "chunithm",
            CHUNI.replace("score_text", "absent"),
            "score",
            "missing",
        ),
        (
            "chunithm",
            CHUNI.replace("1,007,235", "private"),
            "score",
            "invalid",
        ),
        (
            "chunithm",
            CHUNI.replace("1,007,235", "999999999999"),
            "score",
            "invalid",
        ),
        (
            "chunithm",
            format!(r#"{CHUNI}<div class="play_musicdata_score_text">4</div>"#),
            "score",
            "multiple",
        ),
    ] {
        let proof_id = uuid::Uuid::new_v4().to_string();
        let error = challenge::parse_play(&response(body.as_bytes()), &ticket(game)).unwrap_err();
        assert_eq!(error.to_string(), "could not parse game record");
        let error = error.wrap_err("private error context");
        let detail = error.downcast_ref::<challenge::RecordError>().unwrap();
        client.report_record_error("synthetic-ticket", &proof_id, detail);
        let (headers, body) = tokio::time::timeout(Duration::from_secs(3), rx.recv())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(
            serde_json::from_slice::<serde_json::Value>(&body).unwrap(),
            json!({
                "ticket":"synthetic-ticket", "proofId":proof_id, "field":field, "issue":issue
            })
        );
        let mut mac = Hmac::<Sha256>::new_from_slice(&[b'b'; 64]).unwrap();
        mac.update(b"maiqueue:compute:v1\n/diagnostic-native\n");
        mac.update(&body);
        assert_eq!(
            headers["x-compute-signature"],
            hex::encode(mac.finalize().into_bytes())
        );
    }
    server.abort();
}

#[test]
fn combined_detail_requires_an_authenticated_current_rating_and_matching_chart() {
    let mut t = ticket("maimai");
    t.record_rating_v1 = true;
    t.challenge.tier = "EXPERT".into(); // The chart is still MASTER.
    let block = r#"<div class="rating_block">15199</div>"#;
    let detail = format!("{block}{MAI}");
    let parse = |body: &str| challenge::record_fields(&response(body.as_bytes()), &t);
    let (rating, play) = parse(&detail).unwrap();
    assert_eq!(rating.as_deref(), Some("15199"));
    assert_eq!(play.difficulty, "MASTER");
    for bad in [
        MAI.to_owned(),
        format!("{block}{detail}"),
        detail.replace("15199", "15200"),
        detail.replace("rating_block", "peak_rating_block"),
        detail.replace("master.png", "expert.png"),
    ] {
        assert!(parse(&bad).is_err());
    }
    t.expert_continuation = true;
    assert!(
        challenge::record_fields(&response(detail.replace("15199", "15200").as_bytes()), &t)
            .is_ok()
    );
    let mut other = ticket("chunithm");
    other.record_rating_v1 = true;
    assert!(check_ticket(&other).is_err());
}

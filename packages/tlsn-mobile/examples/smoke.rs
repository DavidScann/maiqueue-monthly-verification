use tlsn_mobile::*;

fn main() {
    initialize().unwrap();
    set_log_level("tlsn_mobile=info,tlsn=debug,tls_client=debug,mpc_tls=debug".into());
    let url = std::env::args().nth(1).expect("URL required");
    let host = url::Url::parse(&url).unwrap().host_str().unwrap().to_string();
    let request = HttpRequest {
        url, method: "GET".into(), body: None,
        headers: vec![
            HttpHeader {name:"Host".into(), value:host},
            HttpHeader {name:"User-Agent".into(),value:"Mozilla/5.0 (Linux; Android 14; Pixel 8 Build/UQ1A.240205.004) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.6478.122 Mobile Safari/537.36".into()},
            HttpHeader {name:"Accept-Encoding".into(),value:"identity".into()},
            HttpHeader {name:"Connection".into(),value:"close".into()},
        ],
    };
    let options = ProverOptions {
        challenge_ticket: None, proof_role: None,
        verifier_url:"http://127.0.0.1:7047".into(),
        max_sent_data:4096, max_recv_data:32768, mode:Some(Mode::Mpc),
        handlers:vec![Handler {handler_type:HandlerType::Recv,part:HandlerPart::StartLine,action:HandlerAction::Reveal,params:None}],
    };
    let result = prove(request,options,None);
    match result {
        Ok(proof) => println!("Confirmed status {}: {}",proof.response.status,proof.verification),
        Err(error) => {
            for line in drain_logs() { eprintln!("{} {}: {}",line.level,line.target,line.message); }
            panic!("{error:?}");
        },
    }
}

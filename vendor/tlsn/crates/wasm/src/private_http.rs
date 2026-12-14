//! Browser-owned TLS for the SEGA login. The websocket relay sees ciphertext.
use std::{collections::HashMap, sync::Arc};
use bytes::Bytes;
use http_body_util::{BodyExt, Full, Limited};
use serde::{Deserialize, Serialize};
use tlsn_sdk_core::io::HyperIo;
use wasm_bindgen::prelude::*;
use crate::io::{JsIo, JsIoAdapter};

#[derive(Deserialize)]
struct Request { url: String, method: String, headers: HashMap<String,String>, body: Option<String> }
#[derive(Serialize)]
struct Response { status: u16, headers: Vec<(String,String)>, body: String }

/// Runs certificate-validated HTTPS entirely in the browser WASM worker.
/// Login data is not sent to the notary and is never included in a proof.
#[wasm_bindgen]
pub async fn private_https_request(server_io: JsIo, request: JsValue) -> Result<JsValue, JsError> {
    let input: Request = serde_wasm_bindgen::from_value(request).map_err(|_| JsError::new("Invalid private request"))?;
    // Validate the same URI we pass to Hyper. The worker supplies serialized
    // URLs, so matching the full authority also excludes userinfo and ports.
    let uri = input.url.parse::<hyper::Uri>().map_err(|_| JsError::new("Invalid private origin"))?;
    let host = uri.authority().ok_or_else(|| JsError::new("Missing private origin"))?.as_str().to_owned();
    if uri.scheme_str() != Some("https") ||
       !["maimaidx-eng.com", "chunithm-net-eng.com", "lng-tgk-aime-gw.am-all.net"].contains(&host.as_str()) ||
       !["GET","POST"].contains(&input.method.as_str()) || input.body.as_ref().is_some_and(|s|s.len()>16384) {
        return Err(JsError::new("Private request is not permitted"));
    }
    let mut roots = rustls::RootCertStore::empty();
    roots.extend(webpki_roots::TLS_SERVER_ROOTS.iter().cloned());
    let config = rustls::ClientConfig::builder_with_provider(Arc::new(rustls::crypto::ring::default_provider()))
        .with_protocol_versions(&[&rustls::version::TLS13, &rustls::version::TLS12])
        .map_err(|_| JsError::new("TLS configuration failed"))?
        .with_root_certificates(roots).with_no_client_auth();
    let name = rustls::pki_types::ServerName::try_from(host.clone()).map_err(|_| JsError::new("Invalid TLS name"))?;
    let tls = futures_rustls::TlsConnector::from(Arc::new(config)).connect(name, JsIoAdapter::new(server_io)).await
        .map_err(|_| JsError::new("Could not establish private TLS to SEGA"))?;
    let (mut sender, connection) = hyper::client::conn::http1::handshake(HyperIo::new(tls)).await
        .map_err(|_| JsError::new("Private HTTP setup failed"))?;
    wasm_bindgen_futures::spawn_local(async move { let _ = connection.await; });
    let mut request = hyper::Request::builder().method(input.method.as_str()).uri(uri);
    for (name,value) in input.headers {
        if !["cookie","user-agent","accept","content-type","origin","referer"].contains(&name.to_ascii_lowercase().as_str()) {
            return Err(JsError::new("Unexpected private header"));
        }
        request = request.header(name,value);
    }
    let request = request.header("Host",host).header("Connection","close").header("Accept-Encoding","identity")
        .body(Full::new(Bytes::from(input.body.unwrap_or_default()))).map_err(|_| JsError::new("Invalid private HTTP headers"))?;
    let response = sender.send_request(request).await.map_err(|_| JsError::new("SEGA private request failed"))?;
    let (parts,body) = response.into_parts();
    let body = Limited::new(body, 2*1024*1024).collect().await.map_err(|_|JsError::new("Private response exceeds limit"))?.to_bytes();
    let output=Response { status:parts.status.as_u16(), headers:parts.headers.iter().map(|(k,v)|(k.to_string(),String::from_utf8_lossy(v.as_bytes()).into_owned())).collect(), body:String::from_utf8_lossy(&body).into_owned() };
    let serializer=serde_wasm_bindgen::Serializer::json_compatible();
    output.serialize(&serializer).map_err(|_|JsError::new("Private response conversion failed"))
}

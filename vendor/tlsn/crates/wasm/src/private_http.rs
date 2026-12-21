//! Browser-owned TLS for private SEGA pages. The relay sees only ciphertext.
use std::{collections::HashMap, sync::Arc};

use bytes::Bytes;
use http_body_util::{BodyExt, Full, LengthLimitError, Limited};
use hyper::{Version, client::conn::http1, header::CONNECTION};
use serde::{Deserialize, Serialize};
use tlsn_sdk_core::io::HyperIo;
use wasm_bindgen::prelude::*;

use crate::io::{JsIo, JsIoAdapter};

#[derive(Deserialize)]
struct Request {
    url: String,
    method: String,
    headers: HashMap<String, String>,
    body: Option<String>,
}

#[derive(Serialize)]
struct Response {
    status: u16,
    headers: Vec<(String, String)>,
    body: String,
}

/// One authenticated origin, owned by the browser worker and separate from proofs.
#[wasm_bindgen]
pub struct PrivateHttps {
    host: String,
    sender: Option<http1::SendRequest<Full<Bytes>>>,
    used: bool,
}

// Only a transport failure on a previously successful connection is eligible
// for recovery. The worker decides whether the specific request is safe to retry.
fn transport_error(reused: bool) -> JsValue {
    let error = js_sys::Error::new("SEGA private request failed");
    if reused {
        error.set_name("PrivateReuseError");
    }
    error.into()
}

#[wasm_bindgen]
impl PrivateHttps {
    pub async fn open(server_io: JsIo, host: String) -> Result<PrivateHttps, JsError> {
        if !matches!(
            host.as_str(),
            "maimaidx-eng.com" | "chunithm-net-eng.com" | "lng-tgk-aime-gw.am-all.net"
        ) {
            return Err(JsError::new("Private origin is not permitted"));
        }
        let mut roots = rustls::RootCertStore::empty();
        roots.extend(webpki_roots::TLS_SERVER_ROOTS.iter().cloned());
        let config = rustls::ClientConfig::builder_with_provider(Arc::new(
            rustls::crypto::ring::default_provider(),
        ))
        .with_protocol_versions(&[&rustls::version::TLS13, &rustls::version::TLS12])
        .map_err(|_| JsError::new("TLS configuration failed"))?
        .with_root_certificates(roots)
        .with_no_client_auth();
        let name = rustls::pki_types::ServerName::try_from(host.clone())
            .map_err(|_| JsError::new("Invalid TLS name"))?;
        let tls = futures_rustls::TlsConnector::from(Arc::new(config))
            .connect(name, JsIoAdapter::new(server_io))
            .await
            .map_err(|_| JsError::new("Could not establish private TLS to SEGA"))?;
        let (sender, connection) = http1::handshake(HyperIo::new(tls))
            .await
            .map_err(|_| JsError::new("Private HTTP setup failed"))?;
        wasm_bindgen_futures::spawn_local(async move {
            let _ = connection.await;
        });
        Ok(Self {
            host,
            sender: Some(sender),
            used: false,
        })
    }

    #[wasm_bindgen(getter)]
    pub fn closed(&self) -> bool {
        self.sender
            .as_ref()
            .is_none_or(http1::SendRequest::is_closed)
    }

    /// Consume the JS handle and drop Hyper's sender. JS also closes the relay.
    pub fn close(self) {}

    pub async fn request(&mut self, request: JsValue) -> Result<JsValue, JsValue> {
        // Return the sender to the session only after draining a complete body.
        // Any error or non-persistent response permanently retires this sender.
        let reused = self.used;
        let mut sender = self.sender.take().ok_or_else(|| transport_error(reused))?;
        let input: Request = serde_wasm_bindgen::from_value(request)
            .map_err(|_| JsError::new("Invalid private request"))?;
        let uri = input
            .url
            .parse::<hyper::Uri>()
            .map_err(|_| JsError::new("Invalid private origin"))?;
        // Validate the exact authority used by Hyper, including port and userinfo.
        if uri.scheme_str() != Some("https")
            || uri.authority().map(|a| a.as_str()) != Some(self.host.as_str())
            || !matches!(input.method.as_str(), "GET" | "POST")
            || input.body.as_ref().is_some_and(|s| s.len() > 16384)
        {
            return Err(JsError::new("Private request is not permitted").into());
        }
        let mut request = hyper::Request::builder()
            .method(input.method.as_str())
            .uri(uri);
        for (name, value) in input.headers {
            if !matches!(
                name.to_ascii_lowercase().as_str(),
                "cookie" | "user-agent" | "accept" | "content-type" | "origin" | "referer"
            ) {
                return Err(JsError::new("Unexpected private header").into());
            }
            request = request.header(name, value);
        }
        let request = request
            .header("Host", &self.host)
            .header(CONNECTION, "keep-alive")
            .header("Accept-Encoding", "identity")
            .body(Full::new(Bytes::from(input.body.unwrap_or_default())))
            .map_err(|_| JsError::new("Invalid private HTTP headers"))?;
        sender.ready().await.map_err(|_| transport_error(reused))?;
        let response = sender
            .send_request(request)
            .await
            .map_err(|err| transport_error(reused && !err.is_parse() && !err.is_user()))?;
        let (parts, body) = response.into_parts();
        let body = Limited::new(body, 2 * 1024 * 1024)
            .collect()
            .await
            .map_err(|error| {
                if error.is::<LengthLimitError>() {
                    JsValue::from(JsError::new("Private response exceeds limit"))
                } else {
                    transport_error(reused)
                }
            })?
            .to_bytes();
        let closing = parts.headers.get_all(CONNECTION).iter().any(|value| {
            value
                .as_bytes()
                .split(|b| *b == b',')
                .any(|token| token.trim_ascii().eq_ignore_ascii_case(b"close"))
        });
        let output = Response {
            status: parts.status.as_u16(),
            headers: parts
                .headers
                .iter()
                .map(|(k, v)| {
                    (
                        k.to_string(),
                        String::from_utf8_lossy(v.as_bytes()).into_owned(),
                    )
                })
                .collect(),
            body: String::from_utf8_lossy(&body).into_owned(),
        }
        .serialize(&serde_wasm_bindgen::Serializer::json_compatible())
        .map_err(|_| JsError::new("Private response conversion failed"))?;
        if !closing
            && parts.version == Version::HTTP_11
            && !parts.status.is_informational()
            && !sender.is_closed()
        {
            self.sender = Some(sender);
        }
        self.used = true;
        Ok(output)
    }
}

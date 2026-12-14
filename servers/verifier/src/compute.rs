//! Managed verifiers have no queue signing key or local persistence. Edge owns
//! ticket authentication, durable attempt accounting and result delivery.
use crate::challenge::{self, Ticket, VerifiedPart};
use eyre::{ensure, eyre, Result};
use hmac::{Hmac, Mac};
use reqwest::{Client, StatusCode};
use serde::{Deserialize, Serialize};
use sha2::Sha256;
use std::{env, sync::Arc, time::Duration};

pub struct Compute {
    client: Client,
    base: String,
    key: String,
}

#[derive(Deserialize)]
struct Admission {
    ticket: Ticket,
}

impl Compute {
    pub fn from_env() -> Result<Option<Self>> {
        if ["TLSN_COMPUTE_ONLY", "TLSN_EDGE_URL", "TLSN_COMPUTE_KEY"]
            .iter()
            .all(|name| env::var_os(name).is_none())
        {
            return Ok(None);
        }
        ensure!(
            env::var_os("TLSN_COMPUTE_ONLY").is_none()
                || env::var("TLSN_COMPUTE_ONLY").as_deref() == Ok("true"),
            "invalid compute mode"
        );
        ensure!(
            env::var("TLSN_REQUIRE_CHALLENGE").as_deref() == Ok("true")
                && env::var("TLSN_MAX_CONCURRENT_PROOFS").as_deref() == Ok("1"),
            "compute requires challenge mode and one proof slot"
        );
        ensure!(
            env::var_os("TLSN_SHARED_SECRET").is_none()
                && env::var_os("TLSN_RECEIPT_DIR").is_none()
                && env::var("TLSN_BROWSER_ENABLED").as_deref() != Ok("true"),
            "compute cannot host local challenge state, browser or receipts"
        );
        Ok(Some(Self::new(
            env::var("TLSN_EDGE_URL")?,
            env::var("TLSN_COMPUTE_KEY")?,
        )?))
    }

    fn new(base: String, key: String) -> Result<Self> {
        let url = url::Url::parse(&base)?;
        let local = matches!(url.host_str(), Some("127.0.0.1" | "localhost"));
        ensure!(
            url.as_str() == base
                && url.host_str().is_some()
                && url.username().is_empty()
                && url.password().is_none()
                && url.query().is_none()
                && url.fragment().is_none()
                && !base.ends_with('/')
                && (url.scheme() == "https" || local && url.scheme() == "http"),
            "invalid Edge base URL"
        );
        ensure!(
            key.len() == 64 && key.bytes().all(|b| matches!(b,b'0'..=b'9'|b'a'..=b'f')),
            "invalid compute key"
        );
        let client = Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .timeout(Duration::from_secs(10))
            .build()?;
        Ok(Self { client, base, key })
    }

    async fn post(&self, path: &str, data: &impl Serialize) -> Result<reqwest::Response> {
        // Serialize once. The MAC covers the exact bytes sent, including the path.
        let body = serde_json::to_vec(data)?;
        let mut mac = Hmac::<Sha256>::new_from_slice(self.key.as_bytes())?;
        mac.update(format!("maiqueue:compute:v1\n{path}\n").as_bytes());
        mac.update(&body);
        let response = self
            .client
            .post(format!("{}{path}", self.base))
            .header(
                "x-compute-signature",
                hex::encode(mac.finalize().into_bytes()),
            )
            .header("content-type", "application/json")
            .body(body)
            .send()
            .await?;
        ensure!(response.status() == StatusCode::OK, "Edge refused request");
        Ok(response)
    }

    pub async fn admit(&self, ticket: &str, role: &str, proof_id: &str) -> Result<Ticket> {
        let data = serde_json::json!({"ticket":ticket,"role":role,"proofId":proof_id});
        let mut response = self.post("/admit", &data).await?;
        let mut body = Vec::new();
        while let Some(chunk) = response.chunk().await? {
            ensure!(
                body.len() + chunk.len() <= 16384,
                "invalid admission response"
            );
            body.extend_from_slice(&chunk);
        }
        let Admission { ticket } = serde_json::from_slice(&body)?;
        check_ticket(&ticket)?;
        Ok(ticket)
    }

    /// Ask Edge to authorize one SEGA connection for this ticket. Edge checks
    /// the signed ticket, the exact host and the per-ticket budget. Returns
    /// the HTTP status so the browser can be told why a refusal happened.
    pub async fn relay(&self, ticket: &str, host: &str) -> Result<u16> {
        let response = self
            .client
            .post(format!("{}/relay", self.base))
            .header("content-type", "application/json")
            .body(serde_json::to_vec(&serde_json::json!({"ticket":ticket,"host":host}))?)
            .send()
            .await?;
        let status = response.status().as_u16();
        if status != 200 {
            return Ok(status);
        }
        let body = response.bytes().await?;
        ensure!(body.len() <= 1024, "invalid relay response");
        let ready = serde_json::from_slice::<serde_json::Value>(&body)?
            .get("ready").and_then(|v| v.as_bool()) == Some(true);
        Ok(if ready { 200 } else { 403 })
    }

    pub async fn submit(&self, part: &VerifiedPart) -> Result<()> {
        self.post("/part", part).await.map(|_| ())
    }

    pub fn report_record_error(
        self: &Arc<Self>,
        ticket: &str,
        proof_id: &str,
        error: &challenge::RecordError,
    ) {
        // Never retain the transcript or error chain. A slow or unavailable
        // diagnostic endpoint must not hold up rejection or the next proof.
        let body = serde_json::json!({
            "ticket": ticket,
            "proofId": proof_id,
            "field": error.field,
            "issue": error.issue,
        });
        let edge = Arc::clone(self);
        tokio::spawn(async move {
            let _ = edge.post("/diagnostic-native", &body).await;
        });
    }
}

pub fn check_ticket(ticket: &Ticket) -> Result<()> {
    let now = challenge::now_ms();
    if ticket.version != challenge::VERSION
        || ticket.expires_at <= now
        || ticket.issued_at > now + 60_000
        || ticket.expires_at.checked_sub(ticket.issued_at) != Some(1_800_000)
        || ticket.context.is_empty()
        || ticket.context.len() > 2048
        || uuid::Uuid::parse_str(&ticket.session_id).is_err()
        || !matches!(ticket.challenge.tier.as_str(), "EXPERT" | "MASTER")
        || challenge::host(&ticket.challenge.game).is_err()
    {
        return Err(eyre!("expired or invalid Edge admission"));
    }
    Ok(())
}

#[cfg(test)]
#[path = "tests/compute_client.rs"]
mod tests;

#[cfg(test)]
#[path = "tests/record_diagnostics.rs"]
mod record_diagnostics;

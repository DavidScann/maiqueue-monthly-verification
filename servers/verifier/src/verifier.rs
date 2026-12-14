use crate::ws::TungsteniteStream;
use eyre::eyre;
use tlsn::{
    config::{
        tls_commit::mpc::{MpcTlsConfig, NetworkSetting},
        verifier::VerifierConfig,
    },
    connection::{DnsName, ServerName},
    transcript::{PartialTranscript, TranscriptCommitment},
    verifier::{VerifierCommitStart, VerifierOutput},
    webpki::RootCertStore,
    Session,
};
use tokio::io::{AsyncRead, AsyncWrite};
use tokio::sync::oneshot;
use tokio_util::compat::TokioAsyncReadCompatExt;
use tracing::{debug, info};

// A dropped JoinHandle normally detaches its task. Ensure timeout or rejection
// closes the session driver before the server admits a new proof.
struct StopDriver(tokio::task::AbortHandle);
impl Drop for StopDriver {
    fn drop(&mut self) {
        self.0.abort();
    }
}

pub(crate) fn supported_managed_mpc(cfg: &MpcTlsConfig) -> bool {
    // Explicit counts replace TLSN's defaults, including its protocol records.
    // Permit just the tested single-GET profile alongside older clients.
    let records_ok = match (cfg.max_sent_records(), cfg.max_recv_records_online()) {
        (None, None) => {
            matches!(cfg.network(), NetworkSetting::Latency) && cfg.max_recv_data_online() <= 32
        }
        (Some(4), Some(3)) => {
            matches!(
                cfg.network(),
                NetworkSetting::Latency | NetworkSetting::CompactV2
            )
                && matches!(cfg.max_sent_data(), 384 | 512)
                && cfg.max_recv_data_online() == 0
        }
        _ => false,
    };
    records_ok && cfg.defer_decryption_from_start()
}

/// Core verifier logic that validates the TLS proof.
/// Supports both MPC and Proxy modes — the prover picks via its commit config.
///
/// `_proxy_socket_rx` is a leftover from the previous proxy plumbing
/// (`/proxy?sessionId=…`). The current `tlsn` API tunnels prover↔verifier proxy
/// traffic through the existing session multiplexer, so this channel is
/// unused. Kept on the signature to avoid rippling changes through `main.rs`
/// until that endpoint is removed.
pub async fn verifier<T: AsyncWrite + AsyncRead + Send + Unpin + 'static>(
    socket: T,
    max_sent_data: usize,
    max_recv_data: usize,
    _proxy_socket_rx: Option<oneshot::Receiver<TungsteniteStream>>,
    managed: bool,
    proxy: Option<crate::proxy::Target>,
) -> Result<(DnsName, PartialTranscript, Vec<TranscriptCommitment>), eyre::ErrReport> {
    info!(
        "Starting verification with maxSentData={}, maxRecvData={}",
        max_sent_data, max_recv_data
    );

    // Create a session with the prover
    let session = Session::new(socket.compat());
    let (driver, mut handle) = session.split();

    // Spawn the session driver to run in the background
    let mut driver_task = tokio::spawn(async move {
        let result = driver.await;
        match &result {
            Ok(_) => tracing::info!("verifier session driver completed normally (mux closed)"),
            Err(_) => tracing::error!("verifier session driver error"),
        }
        result
    });

    let _stop_driver = StopDriver(driver_task.abort_handle());
    let verifier_config = VerifierConfig::builder()
        .root_store(RootCertStore::mozilla())
        .build()
        .map_err(|e| eyre!("Failed to build verifier config: {}", e))?;

    let verifier = handle
        .new_verifier(verifier_config)
        .map_err(|e| eyre!("Failed to create verifier: {}", e))?;

    // A broken data socket can leave MPC waiting for a message forever. Race
    // the protocol with driver failure while keeping the proof permit until
    // both have stopped. A clean mux close may still leave buffered messages.
    let protocol = async move {
        info!("Starting TLS commitment protocol");

        // Run the commitment protocol — the prover's config tells us which mode.
        let verifier = match verifier
            .commit()
            .await
            .map_err(|e| eyre!("Commitment failed: {}", e))?
        {
            VerifierCommitStart::Mpc(verifier) => {
                if proxy.is_some() { return Err(eyre!("Expected Proxy-TLS")); }
                let cfg = verifier.config();
                if managed && !supported_managed_mpc(cfg) {
                    return Err(eyre!("Unsupported challenge MPC parameters"));
                }
                if cfg.max_sent_data() > max_sent_data {
                    return Err(eyre!(
                        "Prover requested max_sent_data {} exceeds limit {}",
                        cfg.max_sent_data(),
                        max_sent_data
                    ));
                }
                if cfg.max_recv_data() > max_recv_data {
                    return Err(eyre!(
                        "Prover requested max_recv_data {} exceeds limit {}",
                        cfg.max_recv_data(),
                        max_recv_data
                    ));
                }
                info!(
                    "Accepting MPC TLS commitment with max_sent={}, max_recv={}",
                    cfg.max_sent_data(),
                    cfg.max_recv_data()
                );

                verifier
                    .accept()
                    .await
                    .map_err(|e| eyre!("Accept failed: {}", e))?
                    .run()
                    .await
                    .map_err(|e| eyre!("Run failed: {}", e))?
            }
            VerifierCommitStart::Proxy(verifier) => {
                let offered = verifier.config().server_name().as_str();
                if let Some(target) = proxy.filter(|_| managed) {
                    target.check(offered)?;
                    // Finish the costly mobile setup before opening SEGA TCP.
                    let accepted = verifier.accept().await?;
                    let stream = target.connect().await?;
                    let committed = accepted.run(stream.compat()).await?;
                    target.verify(committed.tls_transcript(), max_sent_data, max_recv_data)?;
                    committed
                } else {
                    if managed || std::env::var("TLSN_SHARED_SECRET").is_ok() {
                        return Err(eyre!("Challenge sessions require MPC-TLS"));
                    }
                    let host = verifier.config().server_name().as_str().to_string();
                    info!("Accepting Proxy TLS commitment for server: {}", host);

                    let server_addr = format!("{}:443", host);
                    let server_stream =
                        tokio::net::TcpStream::connect(&server_addr)
                            .await
                            .map_err(|e| {
                                eyre!("Failed to connect to target server {}: {}", server_addr, e)
                            })?;
                    info!("Connected to target server {}", server_addr);

                    verifier
                        .accept()
                        .await
                        .map_err(|e| eyre!("Accept failed: {}", e))?
                        .run(server_stream.compat())
                        .await
                        .map_err(|e| eyre!("Run failed: {}", e))?
                }
            }
        };

        info!("TLS connection complete, starting verification");

        // Verify the proof
        let verifier = verifier
            .verify()
            .await
            .map_err(|e| eyre!("Verification failed: {}", e))?;

        let (output, verifier) = verifier
            .accept()
            .await
            .map_err(|e| eyre!("Accept verification failed: {}", e))?;

        // Close the verifier
        info!("Cryptographic verification accepted; closing verifier");
        verifier
            .close()
            .await
            .map_err(|e| eyre!("Failed to close verifier: {}", e))?;

        // Close the session handle
        handle.close();

        Ok::<_, eyre::ErrReport>(output)
    };
    tokio::pin!(protocol);
    let VerifierOutput {
        server_name,
        transcript,
        transcript_commitments,
        ..
    } = tokio::select! {
        result = &mut driver_task => {
            result.map_err(|e| eyre!("Driver task failed: {}", e))?
                .map_err(|e| eyre!("Session driver error: {}", e))?;
            protocol.await?
        }
        result = &mut protocol => {
            let output = result?;
            match tokio::time::timeout(std::time::Duration::from_secs(2), &mut driver_task).await {
                Ok(result) => {
                    result.map_err(|e| eyre!("Driver task failed: {}", e))?
                        .map_err(|e| eyre!("Session driver error: {}", e))?;
                }
                Err(_) => {
                    // The proof was accepted above. Only mux shutdown remains.
                    driver_task.abort();
                    let _ = driver_task.await;
                    info!("Closed verified session after mux shutdown deadline");
                }
            }
            output
        }
    };

    info!("verify() returned successfully");

    let server_name =
        server_name.ok_or_else(|| eyre!("prover should have revealed server name"))?;
    let transcript =
        transcript.ok_or_else(|| eyre!("prover should have revealed transcript data"))?;

    if managed {
        let ServerName::Dns(dns_name) = server_name;
        return Ok((dns_name, transcript, transcript_commitments));
    }
    info!("server_name: {:?}", server_name);
    debug!("transcript: {:?}", &transcript);

    let sent = transcript.sent_unsafe().to_vec();
    let received = transcript.received_unsafe().to_vec();

    let ServerName::Dns(dns_name) = server_name;
    info!("Server name verified: {:?}", dns_name);

    info!("============================================");
    info!("Verification successful!");
    info!("============================================");

    debug!(
        "Sent data: {:?}",
        bytes_to_redacted_string(&sent, "\u{2588}")?
    );
    debug!(
        "Received data: {:?}",
        bytes_to_redacted_string(&received, "\u{2588}")?
    );

    info!(
        "Hash commitments: {} (sent+recv)",
        transcript_commitments.len()
    );

    Ok((dns_name, transcript, transcript_commitments))
}

/// Compress long sequences of redacted emojis for better readability
#[allow(unused)]
fn compress_redacted_sequences(text: String) -> String {
    let re = regex::Regex::new(r"\u{2588}{5,}").unwrap();
    re.replace_all(&text, "\u{2588}\u{2026}\u{2588}")
        .to_string()
}

/// Render redacted bytes as block characters.
fn bytes_to_redacted_string(bytes: &[u8], to: &str) -> Result<String, eyre::ErrReport> {
    Ok(String::from_utf8(bytes.to_vec())
        .map_err(|err| eyre!("Failed to parse bytes to redacted string: {err}"))?
        .replace('\0', to))
}

//! Managed Proxy-TLS. This socket always belongs to the verifier. A proposal
//! from the browser cannot supply an address, port, root store or relay.
use crate::challenge;
use eyre::{ensure, eyre, Result};
use std::{
    io,
    pin::Pin,
    task::{Context, Poll},
};
use std::{net::Ipv4Addr, time::Duration};
use tlsn::{
    connection::{CertBinding, HandshakeData, ServerName},
    transcript::{ContentType, TlsTranscript},
    webpki::ServerCertVerifier,
};
use tokio::{
    io::{AsyncRead, AsyncWrite, ReadBuf},
    net::TcpStream,
    time::timeout,
};

#[derive(Clone, Copy)]
pub(crate) struct Target {
    host: &'static str,
    ip: Ipv4Addr,
}
impl Target {
    pub(crate) fn configured(game: &str) -> Result<Self> {
        let name = match game {
            "maimai" => "TLSN_MAIMAI_IPV4",
            "chunithm" => "TLSN_CHUNITHM_IPV4",
            _ => return Err(eyre!("unknown game")),
        };
        Self::new(game, std::env::var(name)?.parse()?)
    }
    fn new(game: &str, ip: Ipv4Addr) -> Result<Self> {
        let [a, b, c, _] = ip.octets();
        ensure!(
            !ip.is_private()
                && !ip.is_loopback()
                && !ip.is_link_local()
                && !ip.is_documentation()
                && a != 0
                && a < 224
                && !matches!(
                    (a, b, c),
                    (100, 64..=127, _) | (192, 0, 0) | (192, 88, 99) | (198, 18..=19, _)
                ),
            "expected public game address"
        );
        Ok(Self {
            host: challenge::host(game)?,
            ip,
        })
    }
    pub(crate) fn check(&self, offered: &str) -> Result<()> {
        ensure!(self.host == offered, "wrong proxy destination");
        Ok(())
    }
    pub(crate) async fn connect(&self) -> Result<Bounded<TcpStream>> {
        // Require an independently verified operator pin AND a current DNS
        // answer. Fail closed on address rotation. Connect to the checked IP.
        timeout(Duration::from_secs(12), async {
            let dest = std::net::SocketAddr::from((self.ip, 443));
            ensure!(
                tokio::net::lookup_host((self.host, 443))
                    .await?
                    .any(|addr| addr == dest),
                "game address changed"
            );
            Ok(Bounded::new(TcpStream::connect(dest).await?))
        })
        .await?
    }
    pub(crate) fn verify(&self, tx: &TlsTranscript, sent: usize, recv: usize) -> Result<()> {
        verify_observed(tx, self.host, sent, recv, &ServerCertVerifier::mozilla())
    }
}

// Check the actual wire handshake independently of the prover's disclosure.
pub(crate) fn verify_observed(
    tx: &TlsTranscript,
    host: &str,
    sent: usize,
    recv: usize,
    roots: &ServerCertVerifier,
) -> Result<()> {
    for (records, limit) in [(tx.sent(), sent), (tx.recv(), recv)] {
        let size: usize = records
            .iter()
            .filter(|r| r.typ == ContentType::ApplicationData)
            .map(|r| r.ciphertext.len())
            .sum();
        ensure!(
            size > 0 && size <= limit,
            "proxy transcript outside admission"
        );
    }
    let CertBinding::V1_2(binding) = tx.certificate_binding() else {
        return Err(eyre!("expected TLS 1.2"));
    };
    HandshakeData {
        certs: tx
            .server_cert_chain()
            .ok_or_else(|| eyre!("missing wire certificate"))?
            .to_vec(),
        sig: tx
            .server_signature()
            .ok_or_else(|| eyre!("missing wire signature"))?
            .clone(),
        binding: tx.certificate_binding().clone(),
    }
    .verify(
        roots,
        tx.time(),
        &binding.server_ephemeral_key,
        &ServerName::Dns(host.try_into()?),
    )?;
    Ok(())
}

// ProxyTlsConfig carries no byte limits. Bound ciphertext before TLSN buffers
// it, with room for the certificate chain, handshake and record overhead.
pub(crate) struct Bounded<S> {
    stream: S,
    read: usize,
    written: usize,
}
impl<S> Bounded<S> {
    pub(crate) fn new(stream: S) -> Self {
        Self {
            stream,
            read: 0,
            written: 0,
        }
    }
}
impl<S: AsyncRead + Unpin> AsyncRead for Bounded<S> {
    fn poll_read(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        out: &mut ReadBuf<'_>,
    ) -> Poll<io::Result<()>> {
        let before = out.filled().len();
        std::task::ready!(Pin::new(&mut self.stream).poll_read(cx, out))?;
        self.read += out.filled().len() - before;
        if self.read > 128 * 1024 {
            return Poll::Ready(Err(io::ErrorKind::InvalidData.into()));
        }
        Poll::Ready(Ok(()))
    }
}
impl<S: AsyncWrite + Unpin> AsyncWrite for Bounded<S> {
    fn poll_write(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &[u8],
    ) -> Poll<io::Result<usize>> {
        if buf.len() > 24 * 1024 - self.written {
            return Poll::Ready(Err(io::ErrorKind::InvalidData.into()));
        }
        let n = std::task::ready!(Pin::new(&mut self.stream).poll_write(cx, buf))?;
        self.written += n;
        Poll::Ready(Ok(n))
    }
    fn poll_flush(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        Pin::new(&mut self.stream).poll_flush(cx)
    }
    fn poll_shutdown(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        Pin::new(&mut self.stream).poll_shutdown(cx)
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    #[test]
    fn exact_game_and_public_pin_required() {
        for ip in [
            "0.0.0.0",
            "127.0.0.1",
            "10.1.1.2",
            "169.254.1.1",
            "192.0.2.1",
            "100.64.0.1",
            "198.19.0.1",
            "224.0.0.1",
        ] {
            assert!(Target::new("maimai", ip.parse().unwrap()).is_err());
        }
        let target = Target::new("maimai", Ipv4Addr::new(1, 1, 1, 1)).unwrap();
        assert!(target.check("maimaidx-eng.com").is_ok());
        for name in [
            "chunithm-net-eng.com",
            "maimaidx-eng.com.example",
            "lng-tgk-aime-gw.am-all.net",
            "localhost",
        ] {
            assert!(target.check(name).is_err());
        }
    }
    #[tokio::test]
    async fn ciphertext_has_independent_hard_caps() {
        let (a, mut b) = tokio::io::duplex(256 * 1024);
        let mut stream = Bounded::new(a);
        stream.write_all(&vec![0; 24 * 1024]).await.unwrap();
        assert!(stream.write_all(&[1]).await.is_err());
        b.write_all(&vec![0; 128 * 1024 + 1]).await.unwrap();
        stream.read_exact(&mut vec![0; 128 * 1024]).await.unwrap();
        assert!(stream.read_u8().await.is_err());
    }
}

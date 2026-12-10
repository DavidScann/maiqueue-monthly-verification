//! Private equality binding for the two authenticated game requests.
use crate::{HttpHeader, HttpRequest, TlsnError};
use std::{
    collections::HashMap,
    sync::{Mutex, OnceLock},
    time::{Duration, Instant},
};
use tlsn_sdk_core::{
    Commit, CommitRange, Handler, HandlerAction, HandlerPart, HandlerType, HashAlgorithm,
};

type Binders = HashMap<String, ([u8; 16], Instant)>;
static BINDERS: OnceLock<Mutex<Binders>> = OnceLock::new();

pub fn private_blinder(ticket: &str) -> Result<[u8; 16], TlsnError> {
    let mut values = BINDERS
        .get_or_init(|| Mutex::new(HashMap::new()))
        .lock()
        .map_err(|_| TlsnError::ProofFailed("binding store unavailable".into()))?;
    values.retain(|_, (_, at)| at.elapsed() < Duration::from_secs(1800));
    if !values.contains_key(ticket) && values.len() >= 64 {
        return Err(TlsnError::InvalidConfig(
            "too many active challenge bindings".into(),
        ));
    }
    Ok(values
        .entry(ticket.into())
        .or_insert_with(|| (*uuid::Uuid::new_v4().as_bytes(), Instant::now()))
        .0)
}

pub fn prepare_request(request: &mut HttpRequest, session_id: &str) -> Result<(), TlsnError> {
    if request.method != "GET"
        || request.body.is_some()
        || uuid::Uuid::parse_str(session_id).is_err()
    {
        return Err(TlsnError::InvalidConfig("invalid challenge request".into()));
    }
    let url = url::Url::parse(&request.url)?;
    let host = url.host_str().unwrap_or_default();
    if url.scheme() != "https"
        || !["maimaidx-eng.com", "chunithm-net-eng.com"].contains(&host)
        || url.port().is_some()
        || !url.username().is_empty()
        || url.password().is_some()
        || url.fragment().is_some()
    {
        return Err(TlsnError::InvalidConfig("invalid game origin".into()));
    }
    let mut cookies = std::collections::BTreeMap::new();
    for header in request
        .headers
        .iter()
        .filter(|h| h.name.eq_ignore_ascii_case("cookie"))
    {
        for pair in header.value.split(';') {
            let (name, value) = pair
                .trim()
                .split_once('=')
                .ok_or_else(|| TlsnError::InvalidConfig("malformed game cookie".into()))?;
            if name.is_empty()
                || !name
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b"_-.".contains(&b))
                || !value
                    .bytes()
                    .all(|b| (0x21..=0x7e).contains(&b) && b != b';')
                || cookies.insert(name, value).is_some()
            {
                return Err(TlsnError::InvalidConfig(
                    "game login cookies ambiguous".into(),
                ));
            }
        }
    }
    if !cookies.contains_key("userId") {
        return Err(TlsnError::InvalidConfig("game login cookie missing".into()));
    }
    let cookie = cookies
        .into_iter()
        .map(|(name, value)| format!("{name}={value}"))
        .collect::<Vec<_>>()
        .join("; ");
    if !(16..=4096).contains(&cookie.len()) {
        return Err(TlsnError::InvalidConfig(
            "invalid game cookie length".into(),
        ));
    }
    request.headers = vec![
        HttpHeader { name:"Host".into(), value:host.into() },
        HttpHeader { name:"Cookie".into(), value:cookie },
        HttpHeader { name:"User-Agent".into(), value:"Mozilla/5.0 (Linux; Android 14; Pixel 8 Build/UQ1A.240205.004) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.6478.122 Mobile Safari/537.36".into() },
        HttpHeader { name:"Accept".into(), value:"text/html".into() },
        HttpHeader { name:"Accept-Encoding".into(), value:"identity".into() },
        HttpHeader { name:"Connection".into(), value:"close".into() },
        HttpHeader { name:"X-Saltqueue-Session".into(), value:session_id.into() },
    ];
    Ok(())
}

pub fn bind_request(
    output: &mut tlsn_sdk_core::handler::ComputeRevealOutput,
    sent: &[u8],
) -> Result<(), TlsnError> {
    let text = std::str::from_utf8(sent)
        .map_err(|_| TlsnError::InvalidConfig("invalid HTTP request".into()))?;
    let mut cursor = 0;
    let mut range = None;
    for line in text.split_inclusive("\r\n") {
        if line.to_ascii_lowercase().starts_with("cookie: ") {
            if range.is_some() {
                return Err(TlsnError::InvalidConfig("duplicate cookie header".into()));
            }
            let start = cursor + "cookie: ".len();
            range = Some(start..cursor + line.len() - 2);
        }
        cursor += line.len();
    }
    let range = range
        .ok_or_else(|| TlsnError::InvalidConfig("cookie not present in TLS transcript".into()))?;
    let reveal = Handler {
        handler_type: HandlerType::Sent,
        part: HandlerPart::All,
        action: HandlerAction::Reveal,
        params: None,
    };
    let hash = Handler {
        action: HandlerAction::Hash {
            algorithm: HashAlgorithm::Sha256,
        },
        ..reveal.clone()
    };
    output.reveal.sent = vec![0..range.start, range.end..sent.len()];
    output
        .sent_ranges_with_handlers
        .retain(|r| matches!(r.handler.part, HandlerPart::StartLine));
    output.sent_ranges_with_handlers.extend(vec![
        tlsn_sdk_core::handler::RangeWithHandler {
            start: 0,
            end: range.start,
            handler: reveal.clone(),
        },
        tlsn_sdk_core::handler::RangeWithHandler {
            start: range.start,
            end: range.end,
            handler: hash,
        },
        tlsn_sdk_core::handler::RangeWithHandler {
            start: range.end,
            end: sent.len(),
            handler: reveal,
        },
    ]);
    output.commit = Some(Commit {
        sent: vec![CommitRange {
            start: range.start,
            end: range.end,
            algorithm: HashAlgorithm::Sha256,
        }],
        recv: vec![],
    });
    Ok(())
}

/// Reveal response framing, keeping Set-Cookie values private. Policy fields
/// must belong to the first response even with a malicious custom prover.
pub fn bind_response(
    output: &mut tlsn_sdk_core::handler::ComputeRevealOutput,
    recv: &[u8],
) -> Result<(), TlsnError> {
    let fail = || TlsnError::InvalidConfig("unsupported game HTTP framing".into());
    let header_end = recv
        .windows(4)
        .position(|w| w == b"\r\n\r\n")
        .ok_or_else(fail)?
        + 4;
    let header = std::str::from_utf8(&recv[..header_end]).map_err(|_| fail())?;
    let mut ranges = Vec::new();
    let mut offset = 0;
    let mut chunked = false;
    for line in header.split_inclusive("\r\n") {
        if line.to_ascii_lowercase().starts_with("set-cookie: ") {
            ranges.push(offset..offset + 12);
            ranges.push(offset + line.len() - 2..offset + line.len());
        } else {
            ranges.push(offset..offset + line.len());
        }
        if line.to_ascii_lowercase().trim() == "transfer-encoding: chunked" {
            chunked = true;
        }
        offset += line.len();
    }
    if chunked {
        let mut at = header_end;
        loop {
            let end = recv[at..]
                .windows(2)
                .position(|w| w == b"\r\n")
                .ok_or_else(fail)?
                + at;
            let size =
                usize::from_str_radix(std::str::from_utf8(&recv[at..end]).map_err(|_| fail())?, 16)
                    .map_err(|_| fail())?;
            ranges.push(at..end + 2);
            at = end + 2;
            let end = at.checked_add(size).ok_or_else(fail)?;
            if recv.get(end..end + 2) != Some(b"\r\n") {
                return Err(fail());
            }
            ranges.push(end..end + 2);
            at = end + 2;
            if size == 0 {
                if at != recv.len() {
                    return Err(fail());
                }
                break;
            }
        }
    }
    let handler = Handler {
        handler_type: HandlerType::Recv,
        part: HandlerPart::All,
        action: HandlerAction::Reveal,
        params: None,
    };
    for range in ranges {
        output.reveal.recv.push(range.clone());
        output
            .recv_ranges_with_handlers
            .push(tlsn_sdk_core::handler::RangeWithHandler {
                start: range.start,
                end: range.end,
                handler: handler.clone(),
            });
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    fn request(cookie: &str) -> HttpRequest {
        HttpRequest {
            url: "https://maimaidx-eng.com/maimai-mobile/record/".into(),
            method: "GET".into(),
            body: None,
            headers: vec![HttpHeader {
                name: "Cookie".into(),
                value: cookie.into(),
            }],
        }
    }
    #[test]
    fn binds_the_complete_private_cookie_header() {
        let mut r = request("_t=tracking; userId=abcdefghijklmnop12345678");
        prepare_request(&mut r, "00000000-0000-4000-8000-000000000001").unwrap();
        assert_eq!(
            r.headers.iter().find(|h| h.name == "Cookie").unwrap().value,
            "_t=tracking; userId=abcdefghijklmnop12345678"
        );
    }
    #[test]
    fn rejects_ambiguous_cookie_headers() {
        assert!(prepare_request(
            &mut request("userId=abcdefghijklmnop; userId=qrstuvwxyz123456"),
            "00000000-0000-4000-8000-000000000001"
        )
        .is_err());
    }
    #[test]
    fn reuses_a_private_blinder_only_within_a_ticket() {
        assert_eq!(
            private_blinder("same").unwrap(),
            private_blinder("same").unwrap()
        );
        assert_ne!(
            private_blinder("same").unwrap(),
            private_blinder("different").unwrap()
        );
    }
}

//! Blocking HTTP client for the inspector: rustls, optional private CA, plain http only on loopback.

use std::io::Read;
use std::net::IpAddr;
use std::path::Path;
use std::time::Duration;
use ureq::tls::{parse_pem, Certificate, PemItem, RootCerts, TlsConfig};

/// Responses (reports' answers, error bodies) are small; anything larger is cut off.
const MAX_RESPONSE_BYTES: u64 = 1024 * 1024;
const IO_TIMEOUT: Duration = Duration::from_secs(120);

#[derive(Debug)]
pub enum HttpError {
    /// The inspector answered with a non-2xx status.
    Status(u16, String),
    /// Connection, TLS, timeout or body errors.
    Transport(String),
}

impl std::fmt::Display for HttpError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            HttpError::Status(code, body) => write!(f, "status {code}: {body}"),
            HttpError::Transport(msg) => write!(f, "{msg}"),
        }
    }
}

pub struct Client {
    agent: ureq::Agent,
    base: String,
}

/// `http://` is only for tests and ssh tunnels: the host must be a loopback address.
fn check_base_url(url: &str) -> Result<String, String> {
    let rest = if let Some(rest) = url.strip_prefix("https://") {
        rest
    } else if let Some(rest) = url.strip_prefix("http://") {
        let authority = rest.split('/').next().unwrap_or("");
        let host = match authority.strip_prefix('[') {
            Some(v6) => v6.split(']').next().unwrap_or(""),
            None => authority.rsplit_once(':').map_or(authority, |(h, _)| h),
        };
        let loopback = host.parse::<IpAddr>().is_ok_and(|ip| ip.is_loopback());
        if !loopback {
            return Err(format!(
                "refusing plain http to {host:?}: http:// is only allowed for 127.0.0.1 or ::1"
            ));
        }
        rest
    } else {
        return Err("--inspector must start with https:// (or http:// on loopback)".into());
    };
    let authority = rest.split('/').next().unwrap_or("");
    if authority.is_empty() || authority.contains('@') {
        return Err("--inspector must be scheme://host[:port] without credentials".into());
    }
    Ok(url.trim_end_matches('/').to_string())
}

fn load_roots(ca: &Path) -> Result<RootCerts, String> {
    let pem = std::fs::read(ca).map_err(|e| format!("reading --ca {}: {e}", ca.display()))?;
    let certs: Vec<Certificate<'static>> = parse_pem(&pem)
        .filter_map(|item| match item {
            Ok(PemItem::Certificate(c)) => Some(Ok(c)),
            Ok(_) => None,
            Err(e) => Some(Err(format!("parsing --ca {}: {e}", ca.display()))),
        })
        .collect::<Result<_, _>>()?;
    if certs.is_empty() {
        return Err(format!("--ca {} holds no certificate", ca.display()));
    }
    Ok(RootCerts::new_with_certs(&certs))
}

impl Client {
    /// With `--ca` the given CA replaces the built-in web roots.
    pub fn new(inspector: &str, ca: Option<&Path>) -> Result<Self, String> {
        let base = check_base_url(inspector)?;
        let mut tls = TlsConfig::builder();
        if let Some(ca) = ca {
            tls = tls.root_certs(load_roots(ca)?);
        }
        let agent: ureq::Agent = ureq::Agent::config_builder()
            .http_status_as_error(false)
            .proxy(None)
            .max_redirects(0)
            .tls_config(tls.build())
            .timeout_connect(Some(Duration::from_secs(10)))
            .timeout_per_read(Some(IO_TIMEOUT))
            .timeout_per_write(Some(IO_TIMEOUT))
            .timeout_recv_response(Some(IO_TIMEOUT))
            .user_agent(format!("nyabase-sensor/{}", env!("CARGO_PKG_VERSION")))
            .build()
            .into();
        Ok(Self { agent, base })
    }

    fn finish(resp: ureq::http::Response<ureq::Body>) -> Result<Vec<u8>, HttpError> {
        let status = resp.status().as_u16();
        let mut body = Vec::new();
        resp.into_body()
            .into_reader()
            .take(MAX_RESPONSE_BYTES)
            .read_to_end(&mut body)
            .map_err(|e| HttpError::Transport(format!("reading response: {e}")))?;
        if (200..300).contains(&status) {
            Ok(body)
        } else {
            let text: String = String::from_utf8_lossy(&body).chars().take(200).collect();
            Err(HttpError::Status(status, text))
        }
    }

    /// POSTs `body` (optionally already gzipped) as JSON; the bearer credential is never logged.
    pub fn post_json(
        &self,
        path: &str,
        bearer: Option<&str>,
        body: &[u8],
        gzipped: bool,
    ) -> Result<Vec<u8>, HttpError> {
        let mut req = self
            .agent
            .post(format!("{}{path}", self.base))
            .header("Content-Type", "application/json")
            .config()
            .timeout_global(Some(IO_TIMEOUT))
            .build();
        if gzipped {
            req = req.header("Content-Encoding", "gzip");
        }
        if let Some(token) = bearer {
            req = req.header("Authorization", format!("Bearer {token}"));
        }
        let resp = req
            .send(body)
            .map_err(|e| HttpError::Transport(e.to_string()))?;
        Self::finish(resp)
    }

    /// PUTs a streamed body (chunked: the length is not known up front); the whole exchange is bounded by `overall`.
    pub fn put_stream(
        &self,
        path: &str,
        bearer: &str,
        reader: impl Read + 'static,
        overall: Duration,
    ) -> Result<Vec<u8>, HttpError> {
        let resp = self
            .agent
            .put(format!("{}{path}", self.base))
            .header("Content-Type", "application/x-tar")
            .header("Authorization", format!("Bearer {bearer}"))
            .config()
            .timeout_global(Some(overall))
            .build()
            .send(ureq::SendBody::from_owned_reader(reader))
            .map_err(|e| HttpError::Transport(e.to_string()))?;
        Self::finish(resp)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn http_only_on_loopback() {
        assert!(check_base_url("http://127.0.0.1:8080").is_ok());
        assert!(check_base_url("http://[::1]:8080/x/").is_ok());
        assert!(check_base_url("https://inspector.example/").is_ok());
        assert!(check_base_url("http://10.0.0.5:80").is_err());
        assert!(check_base_url("http://localhost:80").is_err());
        assert!(check_base_url("http://inspector.example").is_err());
        assert!(check_base_url("ftp://127.0.0.1").is_err());
        assert!(check_base_url("https://user:pw@host").is_err());
    }
}

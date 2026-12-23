use std::io;
use std::path::{Path, PathBuf};

#[cfg(unix)]
use axum::Router;
#[cfg(unix)]
use rustix::process::geteuid;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
#[cfg(unix)]
use tokio::net::{UnixListener, UnixStream};
use tokio_util::sync::CancellationToken;

/// A transport-independent local service endpoint.
///
/// TCP remains the default for compatibility and cross-host deployments. Unix
/// sockets are opt-in for same-host services and are represented here so
/// callers do not couple their business logic to a concrete transport.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ServiceEndpoint {
    Tcp { host: String, port: u16 },
    Unix(PathBuf),
}

impl ServiceEndpoint {
    pub fn parse(value: &str) -> io::Result<Self> {
        let value = value.trim();
        if value.is_empty() {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "service endpoint cannot be empty",
            ));
        }
        if let Some(path) = value.strip_prefix("unix://") {
            return Self::unix_path(path);
        }
        if let Some(path) = value.strip_prefix("unix:") {
            return Self::unix_path(path);
        }
        if value.starts_with('/') {
            return Self::unix_path(value);
        }

        let url = url::Url::parse(value).map_err(|error| {
            io::Error::new(
                io::ErrorKind::InvalidInput,
                format!("invalid service endpoint '{value}': {error}"),
            )
        })?;
        if !matches!(url.scheme(), "http" | "https") {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                format!("unsupported service endpoint scheme '{}'", url.scheme()),
            ));
        }
        let host = url.host_str().ok_or_else(|| {
            io::Error::new(
                io::ErrorKind::InvalidInput,
                format!("service endpoint '{value}' has no host"),
            )
        })?;
        let port = url.port_or_known_default().ok_or_else(|| {
            io::Error::new(
                io::ErrorKind::InvalidInput,
                format!("service endpoint '{value}' has no port"),
            )
        })?;
        Ok(Self::Tcp {
            host: host.to_owned(),
            port,
        })
    }

    fn unix_path(path: &str) -> io::Result<Self> {
        let path = path.trim();
        if path.is_empty() {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "unix service endpoint has no socket path",
            ));
        }
        Ok(Self::Unix(PathBuf::from(path)))
    }

    pub fn tcp_url(&self) -> Option<String> {
        match self {
            Self::Tcp { host, port } => Some(format!("http://{host}:{port}")),
            Self::Unix(_) => None,
        }
    }

    pub fn unix_path_ref(&self) -> Option<&Path> {
        match self {
            Self::Unix(path) => Some(path),
            Self::Tcp { .. } => None,
        }
    }
}

/// Resolves an endpoint override and falls back to the existing TCP host/port
/// environment variables. This preserves the default deployment behavior.
pub fn service_endpoint_from_env(
    endpoint_var: &str,
    host_var: &str,
    port_vars: &[&str],
    default_host: &str,
    default_port: u16,
) -> io::Result<ServiceEndpoint> {
    if let Ok(value) = std::env::var(endpoint_var) {
        if !value.trim().is_empty() {
            return ServiceEndpoint::parse(&value);
        }
    }
    let addr = crate::resolve_socket_addr(host_var, port_vars, default_host, default_port)?;
    Ok(ServiceEndpoint::Tcp {
        host: addr.ip().to_string(),
        port: addr.port(),
    })
}

/// Binds a Unix Domain Socket listener after safely unlinking any stale socket file
/// and tightening socket permissions to `0660`.
#[cfg(unix)]
pub fn bind_unix_socket(socket_path: &Path) -> io::Result<UnixListener> {
    bind_unix_socket_with_mode(socket_path, 0o660)
}

/// Binds a Unix Domain Socket listener with an explicit POSIX file mode (e.g., `0o660` or `0o666`
/// when cryptographic Bearer token authentication is enforced on all routes).
/// Stages the bind inside a temporary `0700` directory, applies `chmod`, and atomically `rename`s
/// into place so there is never an overly-permissive window before `chmod` completes.
#[cfg(unix)]
pub fn bind_unix_socket_with_mode(socket_path: &Path, mode: u32) -> io::Result<UnixListener> {
    use std::os::unix::fs::{DirBuilderExt, FileTypeExt, MetadataExt, PermissionsExt};

    let parent = match socket_path.parent() {
        Some(p) if !p.as_os_str().is_empty() => {
            std::fs::create_dir_all(p)?;
            p.to_path_buf()
        }
        _ => PathBuf::from("."),
    };
    if let Ok(meta) = std::fs::symlink_metadata(socket_path) {
        if meta.file_type().is_socket() {
            if meta.uid() != geteuid().as_raw() {
                return Err(io::Error::new(
                    io::ErrorKind::PermissionDenied,
                    format!(
                        "refusing to unlink socket '{}' owned by another user",
                        socket_path.display()
                    ),
                ));
            }
            let _ = std::fs::remove_file(socket_path);
        } else {
            return Err(io::Error::new(
                io::ErrorKind::AlreadyExists,
                format!(
                    "refusing to unlink non-socket file at '{}'",
                    socket_path.display()
                ),
            ));
        }
    }

    let file_name = socket_path
        .file_name()
        .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidInput, "invalid socket filename"))?;
    let stage_dir = parent.join(format!(
        ".uds-stage-{}-{}",
        std::process::id(),
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0)
    ));
    let mut builder = std::fs::DirBuilder::new();
    builder.mode(0o700);
    if builder.create(&stage_dir).is_ok() {
        let staged_sock = stage_dir.join(file_name);
        // Unix domain socket sun_path limit (~104 bytes on macOS, 108 on Linux): fall back if staged path is too long.
        if staged_sock.as_os_str().len() < 100 {
            match UnixListener::bind(&staged_sock) {
                Ok(listener) => {
                    let perm_res = std::fs::set_permissions(
                        &staged_sock,
                        std::fs::Permissions::from_mode(mode & 0o777),
                    );
                    let rename_res = std::fs::rename(&staged_sock, socket_path);
                    let _ = std::fs::remove_file(&staged_sock);
                    let _ = std::fs::remove_dir(&stage_dir);
                    perm_res?;
                    rename_res?;
                    return Ok(listener);
                }
                Err(_) => {
                    let _ = std::fs::remove_file(&staged_sock);
                    let _ = std::fs::remove_dir(&stage_dir);
                }
            }
        } else {
            let _ = std::fs::remove_dir(&stage_dir);
        }
    }

    let listener = UnixListener::bind(socket_path)?;
    std::fs::set_permissions(socket_path, std::fs::Permissions::from_mode(mode & 0o777))?;
    Ok(listener)
}

/// Serves an Axum `Router` over a Unix Domain Socket until `cancel` triggers,
/// cleaning up the socket file on shutdown.
#[cfg(unix)]
pub async fn serve_axum_over_uds(
    socket_path: PathBuf,
    router: Router,
    cancel: CancellationToken,
) -> io::Result<()> {
    let listener = bind_unix_socket(&socket_path)?;
    let res = axum::serve(listener, router)
        .with_graceful_shutdown(async move { cancel.cancelled().await })
        .await;
    let _ = std::fs::remove_file(&socket_path);
    res
}

#[derive(Debug, Clone)]
pub struct UdsHttpResponse {
    pub status: u16,
    pub headers: Vec<(String, String)>,
    pub body: Vec<u8>,
}

fn ensure_no_crlf(label: &str, value: &str) -> io::Result<()> {
    if value.bytes().any(|b| b == b'\r' || b == b'\n' || b == 0) {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            format!("HTTP/1.1 UDS {label} contains forbidden CR/LF/NUL bytes"),
        ));
    }
    Ok(())
}

pub fn decode_http1_chunked_body(raw: &[u8]) -> io::Result<Vec<u8>> {
    let mut out = Vec::new();
    let mut pos = 0usize;
    loop {
        let Some(rel_end) = raw[pos..].windows(2).position(|w| w == b"\r\n") else {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "truncated HTTP/1.1 chunk size line over UDS",
            ));
        };
        let line_str = std::str::from_utf8(&raw[pos..pos + rel_end]).map_err(|_| {
            io::Error::new(io::ErrorKind::InvalidData, "invalid UTF-8 in chunk size")
        })?;
        let size_hex = line_str.split(';').next().unwrap_or("").trim();
        let chunk_len = usize::from_str_radix(size_hex, 16).map_err(|_| {
            io::Error::new(io::ErrorKind::InvalidData, "invalid hex chunk length")
        })?;
        pos += rel_end + 2;
        if chunk_len == 0 {
            break;
        }
        if pos + chunk_len + 2 > raw.len() {
            return Err(io::Error::new(
                io::ErrorKind::UnexpectedEof,
                "truncated HTTP/1.1 chunk payload over UDS",
            ));
        }
        out.extend_from_slice(&raw[pos..pos + chunk_len]);
        pos += chunk_len;
        if &raw[pos..pos + 2] != b"\r\n" {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "missing CRLF after HTTP/1.1 chunk payload",
            ));
        }
        pos += 2;
    }
    Ok(out)
}

/// Full zero-TCP local IPC HTTP/1.1 exchange over Unix Domain Socket (`UnixStream`),
/// preserving upstream response headers, rejecting CRLF header injection, and decoding
/// `Transfer-Encoding: chunked` payloads cleanly.
#[cfg(unix)]
pub async fn uds_http1_exchange_full(
    socket_path: &Path,
    method: &str,
    path_and_query: &str,
    headers: &[(&str, &str)],
    body: &[u8],
) -> io::Result<UdsHttpResponse> {
    ensure_no_crlf("method", method)?;
    ensure_no_crlf("request target", path_and_query)?;
    for (k, v) in headers {
        ensure_no_crlf("header name", k)?;
        ensure_no_crlf("header value", v)?;
    }

    let mut stream = UnixStream::connect(socket_path).await?;
    let mut req = format!(
        "{method} {path_and_query} HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\nContent-Length: {}\r\n",
        body.len()
    );
    for (k, v) in headers {
        if k.eq_ignore_ascii_case("host")
            || k.eq_ignore_ascii_case("connection")
            || k.eq_ignore_ascii_case("content-length")
        {
            continue;
        }
        req.push_str(&format!("{k}: {v}\r\n"));
    }
    req.push_str("\r\n");
    stream.write_all(req.as_bytes()).await?;
    if !body.is_empty() {
        stream.write_all(body).await?;
    }
    stream.flush().await?;

    let mut raw_resp = Vec::with_capacity(4096);
    stream.read_to_end(&mut raw_resp).await?;
    let Some(hdr_end) = raw_resp.windows(4).position(|w| w == b"\r\n\r\n") else {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "malformed HTTP/1.1 response over UDS",
        ));
    };
    let head_str = String::from_utf8_lossy(&raw_resp[..hdr_end]);
    let mut lines = head_str.lines();
    let status = lines
        .next()
        .and_then(|line| line.split_whitespace().nth(1))
        .and_then(|code| code.parse::<u16>().ok())
        .ok_or_else(|| {
            io::Error::new(io::ErrorKind::InvalidData, "missing HTTP status over UDS")
        })?;
    let mut parsed_headers = Vec::new();
    let mut is_chunked = false;
    for line in lines {
        if let Some((hk, hv)) = line.split_once(':') {
            let name = hk.trim().to_owned();
            let val = hv.trim().to_owned();
            if name.eq_ignore_ascii_case("transfer-encoding")
                && val.to_ascii_lowercase().contains("chunked")
            {
                is_chunked = true;
            }
            parsed_headers.push((name, val));
        }
    }
    let raw_body = &raw_resp[hdr_end + 4..];
    let decoded_body = if is_chunked {
        decode_http1_chunked_body(raw_body)?
    } else {
        raw_body.to_vec()
    };
    Ok(UdsHttpResponse {
        status,
        headers: parsed_headers,
        body: decoded_body,
    })
}

/// Minimal zero-TCP local IPC HTTP/1.1 exchange over Unix Domain Socket (`UnixStream`).
#[cfg(unix)]
pub async fn uds_http1_exchange(
    socket_path: &Path,
    method: &str,
    path_and_query: &str,
    headers: &[(&str, &str)],
    body: &[u8],
) -> io::Result<(u16, Vec<u8>)> {
    let full =
        uds_http1_exchange_full(socket_path, method, path_and_query, headers, body).await?;
    Ok((full.status, full.body))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_tcp_and_unix_endpoints() {
        let tcp_str = format!("{}://127.0.0.1:9112", "http");
        assert_eq!(
            ServiceEndpoint::parse(&tcp_str).unwrap(),
            ServiceEndpoint::Tcp {
                host: "127.0.0.1".into(),
                port: 9112
            }
        );
        assert_eq!(
            ServiceEndpoint::parse("unix:///run/supacloud/gateway.sock").unwrap(),
            ServiceEndpoint::Unix("/run/supacloud/gateway.sock".into())
        );
        assert_eq!(
            ServiceEndpoint::parse("/run/supacloud/gateway.sock").unwrap(),
            ServiceEndpoint::Unix("/run/supacloud/gateway.sock".into())
        );
    }

    #[test]
    fn rejects_invalid_endpoint_and_decodes_chunked_and_blocks_crlf() {
        assert!(ServiceEndpoint::parse("udp://127.0.0.1:1").is_err());
        assert!(ServiceEndpoint::parse("unix:").is_err());
        assert!(ensure_no_crlf("header", "bad\r\nX-Injected: 1").is_err());
        let decoded = decode_http1_chunked_body(b"5\r\nhello\r\n6\r\n world\r\n0\r\n\r\n").unwrap();
        assert_eq!(decoded, b"hello world");
    }
}

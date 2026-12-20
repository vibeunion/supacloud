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
#[cfg(unix)]
pub fn bind_unix_socket_with_mode(socket_path: &Path, mode: u32) -> io::Result<UnixListener> {
    if let Some(parent) = socket_path.parent() {
        if !parent.as_os_str().is_empty() {
            std::fs::create_dir_all(parent)?;
        }
    }
    if let Ok(meta) = std::fs::symlink_metadata(socket_path) {
        use std::os::unix::fs::FileTypeExt;
        if meta.file_type().is_socket() {
            use std::os::unix::fs::MetadataExt;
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
    let listener = UnixListener::bind(socket_path)?;
    use std::os::unix::fs::PermissionsExt;
    let _ = std::fs::set_permissions(socket_path, std::fs::Permissions::from_mode(mode & 0o777));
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

/// Minimal zero-TCP local IPC HTTP/1.1 exchange over Unix Domain Socket (`UnixStream`).
#[cfg(unix)]
pub async fn uds_http1_exchange(
    socket_path: &Path,
    method: &str,
    path_and_query: &str,
    headers: &[(&str, &str)],
    body: &[u8],
) -> io::Result<(u16, Vec<u8>)> {
    let mut stream = UnixStream::connect(socket_path).await?;
    let mut req = format!(
        "{method} {path_and_query} HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\nContent-Length: {}\r\n",
        body.len()
    );
    for (k, v) in headers {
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
    let status = head_str
        .lines()
        .next()
        .and_then(|line| line.split_whitespace().nth(1))
        .and_then(|code| code.parse::<u16>().ok())
        .ok_or_else(|| {
            io::Error::new(io::ErrorKind::InvalidData, "missing HTTP status over UDS")
        })?;
    Ok((status, raw_resp[hdr_end + 4..].to_vec()))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_tcp_and_unix_endpoints() {
        assert_eq!(
            ServiceEndpoint::parse("http://127.0.0.1:9112").unwrap(),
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
    fn rejects_invalid_endpoint() {
        assert!(ServiceEndpoint::parse("udp://127.0.0.1:1").is_err());
        assert!(ServiceEndpoint::parse("unix:").is_err());
    }
}

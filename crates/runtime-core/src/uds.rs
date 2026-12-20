#[cfg(unix)]
use axum::Router;
use std::io;
use std::path::Path;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
#[cfg(unix)]
use tokio::net::{UnixListener, UnixStream};
use tokio_util::sync::CancellationToken;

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
    socket_path: std::path::PathBuf,
    router: Router,
    cancel: CancellationToken,
) -> io::Result<()> {
    let listener = bind_unix_socket(&socket_path)?;
    let res = axum::serve(listener, router)
        .with_graceful_shutdown(async move {
            cancel.cancelled().await;
        })
        .await;
    let _ = std::fs::remove_file(&socket_path);
    res
}

/// Minimal zero-TCP local IPC HTTP/1.1 exchange over Unix Domain Socket (`UnixStream`)
/// for high-frequency intra-host calls (`data-gateway` <-> `worker-supervisor` <-> `opsd`).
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
    let resp_body = raw_resp[hdr_end + 4..].to_vec();
    Ok((status, resp_body))
}

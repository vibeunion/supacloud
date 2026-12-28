//! Reusable streaming proxy and temporary-resource guard primitives shared by
//! `data-gateway`, `control-bff`, `studio-host`, and `standalone`.
//!
//! The helpers here intentionally contain no service-specific state:
//! - hop-by-hop header filtering preserves multi-value upstream headers such as
//!   `Set-Cookie` and `Content-Encoding`;
//! - [`TempSpoolFile`] removes orphaned spool files when a request fails,
//!   times out, or is cancelled unless ownership is explicitly persisted;
//! - [`IdleTimeoutByteStream`] bounds the gap between streamed chunks instead
//!   of the total request duration, so SSE and large upload/download streams
//!   are not truncated by a fixed total timeout.

use std::collections::HashSet;
use std::fmt;
use std::future::Future;
use std::io;
use std::path::{Path, PathBuf};
use std::pin::Pin;
use std::sync::atomic::{AtomicU64, Ordering};
use std::task::{Context, Poll};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use bytes::Bytes;
use futures_util::Stream;
use http::header::CONNECTION;
use http::{HeaderMap, HeaderName};
use tokio::io::AsyncWriteExt;

const HOP_BY_HOP_HEADERS: &[&str] = &[
    "host",
    "content-length",
    "connection",
    "keep-alive",
    "proxy-authenticate",
    "proxy-authorization",
    "te",
    "trailer",
    "transfer-encoding",
    "upgrade",
];

/// Returns `true` for hop-by-hop headers that must never cross a proxy hop.
///
/// `host` and `content-length` are included because they describe the current
/// connection/message framing rather than the proxied entity itself.
pub fn is_hop_by_hop_header(name: &HeaderName) -> bool {
    let candidate = name.as_str();
    HOP_BY_HOP_HEADERS
        .iter()
        .any(|header| candidate.eq_ignore_ascii_case(header))
}

fn connection_nominated_headers(src: &HeaderMap) -> HashSet<String> {
    let mut nominated = HashSet::new();
    for value in src.get_all(CONNECTION) {
        let Ok(text) = value.to_str() else {
            continue;
        };
        for token in text.split(',') {
            let token = token.trim();
            if !token.is_empty() {
                nominated.insert(token.to_ascii_lowercase());
            }
        }
    }
    nominated
}

/// Copies client request headers into `dst`, filtering all hop-by-hop headers
/// (including headers nominated by the `Connection` header).
///
/// Multi-value headers are appended rather than replaced so callers can also
/// accumulate sanitized headers from several sources.
pub fn sanitize_proxy_request_headers(src: &HeaderMap, dst: &mut HeaderMap) {
    let nominated = connection_nominated_headers(src);
    for (name, value) in src {
        if is_hop_by_hop_header(name) || nominated.contains(name.as_str()) {
            continue;
        }
        dst.append(name.clone(), value.clone());
    }
}

/// Appends upstream response headers into `dst`, filtering hop-by-hop headers.
///
/// Uses [`HeaderMap::append`] so multiple `Set-Cookie` values and repeated
/// `Content-Encoding` / `Vary` entries are preserved end to end.
pub fn append_upstream_response_headers(src: &HeaderMap, dst: &mut HeaderMap) {
    let nominated = connection_nominated_headers(src);
    for (name, value) in src {
        if is_hop_by_hop_header(name) || nominated.contains(name.as_str()) {
            continue;
        }
        dst.append(name.clone(), value.clone());
    }
}

fn parse_forwarded_ip_token(raw: &str) -> Option<std::net::IpAddr> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    if let Ok(ip) = trimmed.parse::<std::net::IpAddr>() {
        return Some(ip);
    }
    if let Ok(sock) = trimmed.parse::<std::net::SocketAddr>() {
        return Some(sock.ip());
    }
    if let Some(rest) = trimmed.strip_prefix('[') {
        if let Some((ip_part, _)) = rest.split_once(']') {
            if let Ok(ip) = ip_part.parse::<std::net::IpAddr>() {
                return Some(ip);
            }
        }
    }
    None
}

fn is_trusted_reverse_proxy_peer(peer_addr: Option<std::net::SocketAddr>) -> bool {
    let Some(sock) = peer_addr else {
        // In-process / UDS / local test harnesses omit TCP ConnectInfo.
        return true;
    };
    let peer_ip = sock.ip();
    if peer_ip.is_loopback() {
        return true;
    }
    for env_key in ["SUPACLOUD_TRUSTED_PROXY_IPS", "DOCKER_HOST_IP"] {
        if let Ok(raw) = std::env::var(env_key) {
            for item in raw.split(',') {
                if let Some(trusted_ip) = parse_forwarded_ip_token(item) {
                    if trusted_ip == peer_ip {
                        return true;
                    }
                }
            }
        }
    }
    false
}

/// Resolves the canonical client IP string to forward to upstream daemons (such
/// as GoTrue and Postrust) without trusting spoofed headers from untrusted peers.
///
/// When the immediate peer socket is a trusted reverse proxy (loopback Pingap,
/// UDS, or an explicitly configured `SUPACLOUD_TRUSTED_PROXY_IPS` / `DOCKER_HOST_IP`),
/// validated `X-Real-IP` or left-most `X-Forwarded-For` values are preserved.
/// Direct connections from untrusted remote peers ignore incoming forwarded headers
/// and report the immediate socket IP.
pub fn resolve_trusted_forwarded_client_ip(
    headers: &HeaderMap,
    peer_addr: Option<std::net::SocketAddr>,
) -> String {
    if !is_trusted_reverse_proxy_peer(peer_addr) {
        return peer_addr
            .map(|s| s.ip().to_string())
            .unwrap_or_else(|| "127.0.0.1".to_owned());
    }
    if let Some(real_ip) = headers
        .get("x-real-ip")
        .and_then(|v| v.to_str().ok())
        .and_then(parse_forwarded_ip_token)
    {
        return real_ip.to_string();
    }
    if let Some(xff_raw) = headers.get("x-forwarded-for").and_then(|v| v.to_str().ok()) {
        for part in xff_raw.split(',') {
            if let Some(ip) = parse_forwarded_ip_token(part) {
                return ip.to_string();
            }
        }
    }
    peer_addr
        .map(|s| s.ip().to_string())
        .unwrap_or_else(|| "127.0.0.1".to_owned())
}

/// Resolves `http` or `https` from `X-Forwarded-Proto` only when the immediate
/// peer is a trusted reverse proxy.
pub fn resolve_trusted_forwarded_proto(
    headers: &HeaderMap,
    peer_addr: Option<std::net::SocketAddr>,
) -> Option<&'static str> {
    if !is_trusted_reverse_proxy_peer(peer_addr) {
        return None;
    }
    let proto = headers
        .get("x-forwarded-proto")
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.split(',').next())
        .map(str::trim)?;
    if proto.eq_ignore_ascii_case("https") {
        Some("https")
    } else if proto.eq_ignore_ascii_case("http") {
        Some("http")
    } else {
        None
    }
}

static SPOOL_SEQUENCE: AtomicU64 = AtomicU64::new(0);

fn sanitize_spool_prefix(prefix: &str) -> String {
    let cleaned: String = prefix
        .chars()
        .filter(|ch| ch.is_ascii_alphanumeric() || matches!(ch, '-' | '_'))
        .take(48)
        .collect();
    if cleaned.is_empty() {
        "spool".to_owned()
    } else {
        cleaned
    }
}

fn unique_spool_name(prefix: &str, attempt: u32) -> String {
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|dur| dur.as_nanos())
        .unwrap_or(0);
    let sequence = SPOOL_SEQUENCE.fetch_add(1, Ordering::Relaxed);
    let pid = std::process::id();
    format!("{prefix}-{pid}-{nanos:x}-{sequence:x}-{attempt}")
}

/// RAII guard for a unique temporary spool file on disk.
///
/// If the guard is dropped without calling [`TempSpoolFile::persist`] or
/// [`TempSpoolFile::disarm`] (for example because a request future is
/// cancelled, times out, or fails halfway through a TUS upload), `Drop`
/// removes the backing file silently. This prevents orphaned large uploads
/// from accumulating in the spool directory.
#[derive(Debug)]
pub struct TempSpoolFile {
    path: PathBuf,
    armed: bool,
}

impl TempSpoolFile {
    /// Creates a unique empty spool file synchronously under `dir`.
    pub fn create_sync(dir: impl AsRef<Path>, prefix: &str) -> io::Result<Self> {
        let dir = dir.as_ref();
        std::fs::create_dir_all(dir)?;
        let prefix = sanitize_spool_prefix(prefix);
        for attempt in 0..128 {
            let path = dir.join(unique_spool_name(&prefix, attempt));
            match std::fs::OpenOptions::new()
                .write(true)
                .create_new(true)
                .open(&path)
            {
                Ok(_) => {
                    return Ok(Self { path, armed: true });
                }
                Err(err) if err.kind() == io::ErrorKind::AlreadyExists => continue,
                Err(err) => return Err(err),
            }
        }
        Err(io::Error::new(
            io::ErrorKind::AlreadyExists,
            "failed to allocate a unique temporary spool file",
        ))
    }

    /// Creates a unique empty spool file asynchronously under `dir`.
    pub async fn create_async(dir: impl AsRef<Path>, prefix: &str) -> io::Result<Self> {
        let dir = dir.as_ref();
        tokio::fs::create_dir_all(dir).await?;
        let prefix = sanitize_spool_prefix(prefix);
        for attempt in 0..128 {
            let path = dir.join(unique_spool_name(&prefix, attempt));
            match tokio::fs::OpenOptions::new()
                .write(true)
                .create_new(true)
                .open(&path)
                .await
            {
                Ok(_) => {
                    return Ok(Self { path, armed: true });
                }
                Err(err) if err.kind() == io::ErrorKind::AlreadyExists => continue,
                Err(err) => return Err(err),
            }
        }
        Err(io::Error::new(
            io::ErrorKind::AlreadyExists,
            "failed to allocate a unique temporary spool file",
        ))
    }

    /// Returns the spool file path.
    pub fn path(&self) -> &Path {
        &self.path
    }

    /// Returns whether automatic cleanup on drop is still armed.
    pub fn is_armed(&self) -> bool {
        self.armed
    }

    /// Truncates and writes `bytes` synchronously.
    pub fn write_all_sync(&self, bytes: &[u8]) -> io::Result<()> {
        std::fs::write(&self.path, bytes)
    }

    /// Appends `bytes` synchronously.
    pub fn append_sync(&self, bytes: &[u8]) -> io::Result<()> {
        use std::io::Write;
        let mut file = std::fs::OpenOptions::new().append(true).open(&self.path)?;
        file.write_all(bytes)
    }

    /// Truncates and writes `bytes` asynchronously.
    pub async fn write_all(&self, bytes: &[u8]) -> io::Result<()> {
        tokio::fs::write(&self.path, bytes).await
    }

    /// Appends `bytes` asynchronously, suitable for resumable chunk uploads.
    pub async fn append(&self, bytes: &[u8]) -> io::Result<()> {
        let mut file = tokio::fs::OpenOptions::new()
            .append(true)
            .open(&self.path)
            .await?;
        file.write_all(bytes).await?;
        file.flush().await
    }

    /// Disarms cleanup and returns the path so the caller becomes the owner.
    pub fn persist(mut self) -> PathBuf {
        self.armed = false;
        self.path.clone()
    }

    /// Alias of [`TempSpoolFile::persist`] for call sites that hand the file to
    /// an external consumer instead of keeping it.
    pub fn disarm(self) -> PathBuf {
        self.persist()
    }
}

impl Drop for TempSpoolFile {
    fn drop(&mut self) {
        if self.armed {
            let _ = std::fs::remove_file(&self.path);
        }
    }
}

/// Error emitted by [`IdleTimeoutByteStream`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum IdleTimeoutError<E> {
    IdleTimeout(Duration),
    Stream(E),
}

impl<E: fmt::Display> fmt::Display for IdleTimeoutError<E> {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::IdleTimeout(duration) => {
                write!(f, "upstream stream idle timeout after {duration:?}")
            }
            Self::Stream(err) => write!(f, "upstream stream error: {err}"),
        }
    }
}

impl<E: std::error::Error + 'static> std::error::Error for IdleTimeoutError<E> {
    fn source(&self) -> Option<&(dyn std::error::Error + 'static)> {
        match self {
            Self::IdleTimeout(_) => None,
            Self::Stream(err) => Some(err),
        }
    }
}

/// Wraps a byte stream and enforces an idle timeout between chunks.
///
/// Each time an item is yielded the idle deadline resets, so long-lived SSE
/// streams or steadily progressing large transfers are never cut off by a
/// fixed total-duration timeout. If no chunk arrives within `idle_timeout`,
/// the stream yields one [`IdleTimeoutError::IdleTimeout`] error and then
/// terminates.
pub struct IdleTimeoutByteStream<S> {
    inner: S,
    idle_timeout: Duration,
    timer: Option<Pin<Box<tokio::time::Sleep>>>,
    timed_out: bool,
}

impl<S> IdleTimeoutByteStream<S> {
    pub fn new(inner: S, idle_timeout: Duration) -> Self {
        Self {
            inner,
            idle_timeout,
            timer: None,
            timed_out: false,
        }
    }

    pub fn idle_timeout(&self) -> Duration {
        self.idle_timeout
    }

    pub fn is_timed_out(&self) -> bool {
        self.timed_out
    }

    pub fn into_inner(self) -> S {
        self.inner
    }
}

impl<S, E> Stream for IdleTimeoutByteStream<S>
where
    S: Stream<Item = Result<Bytes, E>> + Unpin,
{
    type Item = Result<Bytes, IdleTimeoutError<E>>;

    fn poll_next(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<Option<Self::Item>> {
        if self.timed_out {
            return Poll::Ready(None);
        }

        match Pin::new(&mut self.inner).poll_next(cx) {
            Poll::Ready(Some(Ok(bytes))) => {
                self.timer = None;
                Poll::Ready(Some(Ok(bytes)))
            }
            Poll::Ready(Some(Err(err))) => {
                self.timer = None;
                Poll::Ready(Some(Err(IdleTimeoutError::Stream(err))))
            }
            Poll::Ready(None) => {
                self.timer = None;
                Poll::Ready(None)
            }
            Poll::Pending => {
                let timeout = self.idle_timeout;
                let timer = self
                    .timer
                    .get_or_insert_with(|| Box::pin(tokio::time::sleep(timeout)));
                match timer.as_mut().poll(cx) {
                    Poll::Ready(()) => {
                        self.timer = None;
                        self.timed_out = true;
                        Poll::Ready(Some(Err(IdleTimeoutError::IdleTimeout(timeout))))
                    }
                    Poll::Pending => Poll::Pending,
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use futures_util::StreamExt;
    use http::HeaderValue;
    use std::time::Instant;

    #[test]
    fn filters_hop_by_hop_headers_and_preserves_entity_headers() {
        let mut src = HeaderMap::new();
        src.insert("host", HeaderValue::from_static("example.test"));
        src.insert("content-length", HeaderValue::from_static("42"));
        src.insert("connection", HeaderValue::from_static("keep-alive, x-hop"));
        src.insert("keep-alive", HeaderValue::from_static("timeout=5"));
        src.insert("proxy-authenticate", HeaderValue::from_static("Basic"));
        src.insert("proxy-authorization", HeaderValue::from_static("Basic abc"));
        src.insert("te", HeaderValue::from_static("trailers"));
        src.insert("trailer", HeaderValue::from_static("x-checksum"));
        src.insert("transfer-encoding", HeaderValue::from_static("chunked"));
        src.insert("upgrade", HeaderValue::from_static("websocket"));
        src.insert("x-hop", HeaderValue::from_static("drop-me"));
        src.insert("authorization", HeaderValue::from_static("Bearer abc"));
        src.insert("cookie", HeaderValue::from_static("a=b; c=d"));
        src.insert("x-request-id", HeaderValue::from_static("req-1"));

        assert!(is_hop_by_hop_header(&HeaderName::from_static("connection")));
        assert!(is_hop_by_hop_header(&HeaderName::from_static(
            "transfer-encoding"
        )));
        assert!(!is_hop_by_hop_header(&HeaderName::from_static(
            "authorization"
        )));

        let mut dst = HeaderMap::new();
        sanitize_proxy_request_headers(&src, &mut dst);

        assert!(dst.get("host").is_none());
        assert!(dst.get("content-length").is_none());
        assert!(dst.get("connection").is_none());
        assert!(dst.get("keep-alive").is_none());
        assert!(dst.get("proxy-authenticate").is_none());
        assert!(dst.get("proxy-authorization").is_none());
        assert!(dst.get("te").is_none());
        assert!(dst.get("trailer").is_none());
        assert!(dst.get("transfer-encoding").is_none());
        assert!(dst.get("upgrade").is_none());
        assert!(dst.get("x-hop").is_none());
        assert_eq!(
            dst.get("authorization").and_then(|v| v.to_str().ok()),
            Some("Bearer abc")
        );
        assert_eq!(
            dst.get("cookie").and_then(|v| v.to_str().ok()),
            Some("a=b; c=d")
        );
        assert_eq!(
            dst.get("x-request-id").and_then(|v| v.to_str().ok()),
            Some("req-1")
        );
    }

    #[test]
    fn appends_multi_value_response_headers_without_collapsing() {
        let mut upstream = HeaderMap::new();
        upstream.append(
            "set-cookie",
            HeaderValue::from_static("session=abc; Path=/; HttpOnly"),
        );
        upstream.append(
            "set-cookie",
            HeaderValue::from_static("theme=dark; Path=/; SameSite=Lax"),
        );
        upstream.append("vary", HeaderValue::from_static("accept-encoding"));
        upstream.append("vary", HeaderValue::from_static("origin"));
        upstream.append("content-encoding", HeaderValue::from_static("gzip"));
        upstream.append("content-encoding", HeaderValue::from_static("br"));
        upstream.insert("transfer-encoding", HeaderValue::from_static("chunked"));
        upstream.insert("connection", HeaderValue::from_static("x-upstream-hop"));
        upstream.insert("x-upstream-hop", HeaderValue::from_static("drop-me"));
        upstream.insert(
            "content-type",
            HeaderValue::from_static("text/event-stream"),
        );

        let mut dst = HeaderMap::new();
        dst.append("set-cookie", HeaderValue::from_static("existing=1"));
        append_upstream_response_headers(&upstream, &mut dst);

        let cookies: Vec<&str> = dst
            .get_all("set-cookie")
            .iter()
            .filter_map(|v| v.to_str().ok())
            .collect();
        assert_eq!(
            cookies,
            vec![
                "existing=1",
                "session=abc; Path=/; HttpOnly",
                "theme=dark; Path=/; SameSite=Lax"
            ]
        );
        let encodings: Vec<&str> = dst
            .get_all("content-encoding")
            .iter()
            .filter_map(|v| v.to_str().ok())
            .collect();
        assert_eq!(encodings, vec!["gzip", "br"]);
        let vary: Vec<&str> = dst
            .get_all("vary")
            .iter()
            .filter_map(|v| v.to_str().ok())
            .collect();
        assert_eq!(vary, vec!["accept-encoding", "origin"]);
        assert!(dst.get("transfer-encoding").is_none());
        assert!(dst.get("connection").is_none());
        assert!(dst.get("x-upstream-hop").is_none());
        assert_eq!(
            dst.get("content-type").and_then(|v| v.to_str().ok()),
            Some("text/event-stream")
        );
    }

    #[test]
    fn temp_spool_file_removes_orphans_on_drop_and_persist_keeps_file() {
        let dir = tempfile::tempdir().expect("tempdir");
        let spool_dir = dir.path().join("nested-spool");

        let orphan =
            TempSpoolFile::create_sync(&spool_dir, "tus/upload").expect("create spool file");
        let orphan_path = orphan.path().to_path_buf();
        assert!(orphan.is_armed());
        assert!(orphan_path.exists());
        orphan
            .write_all_sync(b"partial upload")
            .expect("write spool file");
        assert_eq!(
            std::fs::read(&orphan_path).expect("read spool"),
            b"partial upload"
        );
        drop(orphan);
        assert!(!orphan_path.exists(), "unpersisted spool must be cleaned");

        let kept = TempSpoolFile::create_sync(&spool_dir, "tus").expect("create second spool file");
        kept.append_sync(b"chunk-1").expect("append sync");
        kept.append_sync(b"-chunk-2").expect("append sync");
        let kept_path = kept.persist();
        assert!(kept_path.exists());
        assert_eq!(
            std::fs::read(&kept_path).expect("read kept"),
            b"chunk-1-chunk-2"
        );

        let disarmed =
            TempSpoolFile::create_sync(&spool_dir, "tus").expect("create disarmed spool");
        let disarmed_path = disarmed.disarm();
        assert!(disarmed_path.exists());
    }

    #[tokio::test]
    async fn temp_spool_file_async_helpers_clean_up_and_unique_names_differ() {
        let dir = tempfile::tempdir().expect("tempdir");
        let first = TempSpoolFile::create_async(dir.path(), "stream")
            .await
            .expect("create async spool");
        let second = TempSpoolFile::create_async(dir.path(), "stream")
            .await
            .expect("create second async spool");
        assert_ne!(first.path(), second.path());

        first.write_all(b"abc").await.expect("write async");
        first.append(b"def").await.expect("append async");
        assert_eq!(
            tokio::fs::read(first.path()).await.expect("read async"),
            b"abcdef"
        );
        let first_path = first.path().to_path_buf();
        let second_path = second.path().to_path_buf();
        drop(first);
        drop(second);
        assert!(!first_path.exists());
        assert!(!second_path.exists());
    }

    fn delayed_chunk_stream(
        schedule: Vec<(Duration, &'static [u8])>,
    ) -> impl Stream<Item = Result<Bytes, io::Error>> + Unpin {
        let items: Vec<(Duration, Bytes)> = schedule
            .into_iter()
            .map(|(delay, bytes)| (delay, Bytes::from_static(bytes)))
            .collect();
        Box::pin(futures_util::stream::unfold(
            items.into_iter(),
            |mut iter| async move {
                let (delay, bytes) = iter.next()?;
                tokio::time::sleep(delay).await;
                Some((Ok::<Bytes, io::Error>(bytes), iter))
            },
        ))
    }

    #[tokio::test]
    async fn idle_timeout_stream_renews_for_active_long_lived_streams() {
        let schedule = vec![
            (Duration::from_millis(25), b"a".as_slice()),
            (Duration::from_millis(25), b"b".as_slice()),
            (Duration::from_millis(25), b"c".as_slice()),
            (Duration::from_millis(25), b"d".as_slice()),
            (Duration::from_millis(25), b"e".as_slice()),
        ];
        let inner = delayed_chunk_stream(schedule);
        let mut stream = IdleTimeoutByteStream::new(inner, Duration::from_millis(100));
        let started = Instant::now();
        let mut received = Vec::new();
        while let Some(item) = stream.next().await {
            let chunk = item.expect("active stream must not idle-timeout");
            received.extend_from_slice(&chunk);
        }
        assert_eq!(received, b"abcde");
        assert!(
            started.elapsed() > Duration::from_millis(100),
            "test must span longer than the idle timeout to prove renewal"
        );
        assert!(!stream.is_timed_out());
    }

    #[tokio::test]
    async fn idle_timeout_stream_triggers_when_chunks_stall() {
        let schedule = vec![(Duration::from_millis(250), b"late".as_slice())];
        let inner = delayed_chunk_stream(schedule);
        let mut stream = IdleTimeoutByteStream::new(inner, Duration::from_millis(40));
        let started = Instant::now();
        let first = stream
            .next()
            .await
            .expect("timeout must yield an error item");
        match first {
            Err(IdleTimeoutError::IdleTimeout(duration)) => {
                assert_eq!(duration, Duration::from_millis(40));
            }
            other => panic!("expected idle timeout error, got {other:?}"),
        }
        assert!(stream.is_timed_out());
        assert!(started.elapsed() < Duration::from_millis(200));
        assert!(stream.next().await.is_none(), "timed-out stream terminates");
    }

    #[tokio::test]
    async fn idle_timeout_stream_propagates_upstream_errors() {
        let inner = futures_util::stream::iter(vec![Err::<Bytes, io::Error>(io::Error::new(
            io::ErrorKind::ConnectionReset,
            "reset",
        ))]);
        let mut stream = IdleTimeoutByteStream::new(inner, Duration::from_secs(5));
        let item = stream.next().await.expect("error item");
        assert!(matches!(item, Err(IdleTimeoutError::Stream(_))));
        assert!(!stream.is_timed_out());
        assert!(stream.next().await.is_none());
    }

    #[test]
    fn trusted_forwarded_client_ip_preserves_loopback_proxy_headers_and_blocks_remote_spoofing() {
        let mut headers = HeaderMap::new();
        headers.insert(
            "x-forwarded-for",
            HeaderValue::from_static("203.0.113.42, 127.0.0.1"),
        );
        headers.insert("x-real-ip", HeaderValue::from_static("203.0.113.42"));
        headers.insert("x-forwarded-proto", HeaderValue::from_static("https"));

        let loopback_peer = Some("127.0.0.1:54321".parse::<std::net::SocketAddr>().unwrap());
        assert_eq!(
            resolve_trusted_forwarded_client_ip(&headers, loopback_peer),
            "203.0.113.42"
        );
        assert_eq!(
            resolve_trusted_forwarded_proto(&headers, loopback_peer),
            Some("https")
        );

        let untrusted_remote_peer = Some(
            "198.51.100.99:44112"
                .parse::<std::net::SocketAddr>()
                .unwrap(),
        );
        assert_eq!(
            resolve_trusted_forwarded_client_ip(&headers, untrusted_remote_peer),
            "198.51.100.99"
        );
        assert_eq!(
            resolve_trusted_forwarded_proto(&headers, untrusted_remote_peer),
            None
        );

        let mut xff_only = HeaderMap::new();
        xff_only.insert(
            "x-forwarded-for",
            HeaderValue::from_static("invalid, [2001:db8::9]:8443, 127.0.0.1"),
        );
        assert_eq!(
            resolve_trusted_forwarded_client_ip(&xff_only, loopback_peer),
            "2001:db8::9"
        );
    }
}

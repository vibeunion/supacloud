//! Optional Embedded / Sidecar GoTrue (`supabase/auth` `v2.200.0`) Supervisor &
//! Zero-Buffer Streaming `/auth/v1/*` Proxy for `--full-auth` / `--auth-upstream`.

use crate::project_state::{
    extract_raw_token_from_headers_or_query, resolve_standalone_credential, ProjectSecrets,
};
use axum::body::Body;
use axum::extract::Request;
use axum::http::{HeaderMap, HeaderName, HeaderValue, Method, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::Json;
use serde_json::json;
use std::fs;
use std::net::TcpListener;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::time::{Duration, Instant};
use supacloud_dataplane_core::auth_kernel::is_opaque_api_key;
use supacloud_runtime_core::proxy_stream::{
    append_upstream_response_headers, sanitize_proxy_request_headers,
};

pub struct ManagedGotrueChild {
    pub upstream_url: String,
    child: Child,
}

impl Drop for ManagedGotrueChild {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

pub fn discover_embedded_or_path_gotrue(
    embedded_gotrue: Option<PathBuf>,
    explicit_gotrue: Option<PathBuf>,
) -> Option<PathBuf> {
    if let Some(p) = explicit_gotrue.filter(|p| p.is_file()) {
        return Some(p);
    }
    if let Ok(env_p) = std::env::var("SUPACLOUD_GOTRUE_BIN") {
        let p = PathBuf::from(env_p.trim());
        if p.is_file() {
            return Some(p);
        }
    }
    if let Some(p) = embedded_gotrue.filter(|p| p.is_file()) {
        return Some(p);
    }
    if let Ok(path_var) = std::env::var("PATH") {
        for dir in std::env::split_paths(&path_var) {
            for bin_name in ["gotrue", "auth", "supabase-auth"] {
                let cand = dir.join(if cfg!(windows) {
                    format!("{bin_name}.exe")
                } else {
                    bin_name.to_owned()
                });
                if cand.is_file() {
                    return Some(cand);
                }
            }
        }
    }
    None
}

pub async fn spawn_gotrue_if_requested(
    gotrue_bin: Option<&Path>,
    pg_sqlx_uri: &str,
    api_external_url: &str,
    jwt_secret: &str,
    project_dir: &Path,
) -> Option<ManagedGotrueChild> {
    let bin = gotrue_bin.filter(|p| p.is_file())?;
    let port = TcpListener::bind("127.0.0.1:0")
        .ok()
        .and_then(|l| l.local_addr().ok())
        .map(|a| a.port())?;

    let base_api = api_external_url.trim_end_matches('/');
    let mut cmd = Command::new(bin);
    cmd.env("GOTRUE_API_HOST", "127.0.0.1")
        .env("GOTRUE_API_PORT", port.to_string())
        .env("API_EXTERNAL_URL", format!("{base_api}/auth/v1"))
        .env("GOTRUE_SITE_URL", base_api)
        .env("GOTRUE_DB_DRIVER", "postgres")
        .env("GOTRUE_DB_DATABASE_URL", pg_sqlx_uri)
        .env("GOTRUE_DB_NAMESPACE", "auth")
        .env("GOTRUE_JWT_SECRET", jwt_secret)
        .env("GOTRUE_JWT_EXP", "3600")
        .env("GOTRUE_JWT_DEFAULT_GROUP_NAME", "authenticated")
        .env("GOTRUE_JWT_ADMIN_ROLES", "service_role,supabase_admin")
        .env("GOTRUE_EXTERNAL_EMAIL_ENABLED", "true")
        .env("GOTRUE_EXTERNAL_PHONE_ENABLED", "true")
        .env("GOTRUE_MAILER_AUTOCONFIRM", "true")
        .env("GOTRUE_SMS_AUTOCONFIRM", "true")
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());

    // Pass through any project-level `GOTRUE_*` OAuth/SSO/SMS provider variables from `.env`.
    for env_file in [
        project_dir.join(".env"),
        project_dir.join("supabase").join(".env"),
    ] {
        if let Ok(content) = fs::read_to_string(&env_file) {
            for (key, val) in supacloud_fs_authority::tenant_env::parse_env_content(&content) {
                if key.starts_with("GOTRUE_") {
                    cmd.env(key, val);
                }
            }
        }
    }

    let mut child = cmd.spawn().ok()?;
    let base = format!("http://127.0.0.1:{port}");
    let probe = reqwest::Client::builder()
        .no_proxy()
        .timeout(Duration::from_millis(500))
        .build()
        .ok()?;
    let deadline = Instant::now() + Duration::from_secs(10);
    while Instant::now() < deadline {
        if let Ok(Some(_)) = child.try_wait() {
            return None;
        }
        if let Ok(resp) = probe.get(format!("{base}/health")).send().await {
            if resp.status().is_success() {
                return Some(ManagedGotrueChild {
                    upstream_url: base,
                    child,
                });
            }
        }
        tokio::time::sleep(Duration::from_millis(80)).await;
    }
    let _ = child.kill();
    None
}

pub async fn proxy_auth_to_upstream(
    http: &reqwest::Client,
    upstream_base: &str,
    secrets: &ProjectSecrets,
    req: Request,
) -> Response {
    let (mut parts, body) = req.into_parts();
    if parts.method == Method::OPTIONS {
        return with_auth_cors(StatusCode::NO_CONTENT.into_response());
    }

    let raw_tok = extract_raw_token_from_headers_or_query(&parts.headers, parts.uri.query());
    if let Some(ref tok) = raw_tok {
        if is_opaque_api_key(tok) {
            match resolve_standalone_credential(Some(tok), secrets) {
                Ok(cred) => {
                    if let Ok(hv) = HeaderValue::from_str(&cred.translated_jwt) {
                        parts.headers.insert(HeaderName::from_static("apikey"), hv);
                    }
                    if let Ok(hv) =
                        HeaderValue::from_str(&format!("Bearer {}", cred.translated_jwt))
                    {
                        parts.headers.insert(axum::http::header::AUTHORIZATION, hv);
                    }
                }
                Err(msg) => {
                    return with_auth_cors(
                        (
                            StatusCode::UNAUTHORIZED,
                            Json(json!({ "error": "unauthorized", "msg": msg })),
                        )
                            .into_response(),
                    );
                }
            }
        }
    }

    let suffix = parts
        .uri
        .path()
        .strip_prefix("/auth/v1")
        .unwrap_or(parts.uri.path());
    let norm = if suffix.is_empty() { "/" } else { suffix };
    let base = upstream_base.trim_end_matches('/');
    let target = match parts.uri.query().filter(|q| !q.is_empty()) {
        Some(q) => format!("{base}{norm}?{q}"),
        None => format!("{base}{norm}"),
    };

    let method = reqwest::Method::from_bytes(parts.method.as_str().as_bytes())
        .unwrap_or(reqwest::Method::GET);
    let mut builder = http.request(method, &target);
    let mut fwd = HeaderMap::new();
    sanitize_proxy_request_headers(&parts.headers, &mut fwd);
    for (k, v) in &fwd {
        builder = builder.header(k, v);
    }
    builder = builder.body(reqwest::Body::wrap_stream(body.into_data_stream()));

    match builder.send().await {
        Ok(up) => {
            let status =
                StatusCode::from_u16(up.status().as_u16()).unwrap_or(StatusCode::BAD_GATEWAY);
            let up_hdrs = up.headers().clone();
            let mut out = Response::new(Body::from_stream(up.bytes_stream()));
            *out.status_mut() = status;
            append_upstream_response_headers(&up_hdrs, out.headers_mut());
            with_auth_cors(out)
        }
        Err(e) => with_auth_cors(
            (
                StatusCode::BAD_GATEWAY,
                Json(json!({ "error": "auth_upstream_error", "msg": e.to_string() })),
            )
                .into_response(),
        ),
    }
}

pub fn auth_cors_layer() -> tower_http::cors::CorsLayer {
    use axum::http::header::{AUTHORIZATION, CONTENT_TYPE};
    use tower_http::cors::{Any, CorsLayer};

    CorsLayer::new()
        .allow_origin(Any)
        .allow_methods([
            Method::GET,
            Method::POST,
            Method::PUT,
            Method::PATCH,
            Method::DELETE,
            Method::OPTIONS,
            Method::HEAD,
        ])
        .allow_headers([
            AUTHORIZATION,
            HeaderName::from_static("apikey"),
            CONTENT_TYPE,
            HeaderName::from_static("x-client-info"),
            HeaderName::from_static("x-supabase-api-version"),
        ])
}

pub fn with_auth_cors(mut resp: Response) -> Response {
    let h = resp.headers_mut();
    h.entry("access-control-allow-origin")
        .or_insert_with(|| HeaderValue::from_static("*"));
    h.entry("access-control-allow-methods").or_insert_with(|| {
        HeaderValue::from_static("GET, POST, PUT, PATCH, DELETE, OPTIONS, HEAD")
    });
    h.entry("access-control-allow-headers").or_insert_with(|| {
        HeaderValue::from_static(
            "authorization, apikey, content-type, x-client-info, x-supabase-api-version",
        )
    });
    resp
}

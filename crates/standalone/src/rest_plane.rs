//! Unified `/rest/v1/*` and `/graphql/v1` Data API plane.
//!
//! 1. Primary path: supervises `postrust` (`v3.5.0`) against the PostgreSQL UDS/TCP DSN and
//!    proxies `/rest/v1/*` + `/graphql/v1` with 100% hosted Postrust parity.
//! 2. Zero-dependency built-in path: when `postrust` is not bundled/present, executes full
//!    transactional `SET LOCAL ROLE` + `request.jwt.claims` RLS CRUD (`GET`, `HEAD`, `POST` with
//!    `on_conflict` upsert, `PATCH`, `DELETE`, and `POST /rest/v1/rpc/{fn}`) with live schema
//!    catalog cache reload.

use crate::project_state::verify_project_jwt;
use axum::body::Body;
use axum::extract::{Path, Request, State};
use axum::http::{HeaderMap, HeaderValue, Method, StatusCode, Uri};
use axum::response::{IntoResponse, Response};
use axum::routing::{any, post};
use axum::{Json, Router};
use deadpool_postgres::Pool;
use parking_lot::RwLock;
use serde_json::{json, Value};
use std::collections::{BTreeMap, BTreeSet};
use std::net::TcpListener;
use std::path::Path as StdPath;
use std::process::{Child, Command, Stdio};
use std::sync::Arc;
use std::time::{Duration, Instant};
use supacloud_dataplane_core::postrust_guard::{
    is_blocked_postrust_path, normalize_postrust_columns_query, should_reject_anon_openapi_root,
};
use supacloud_runtime_core::proxy_stream::{
    append_upstream_response_headers, sanitize_proxy_request_headers,
};

const ALLOWED_ROLES: &[&str] = &["anon", "authenticated", "service_role"];

#[derive(Debug, Clone, Default)]
pub struct RestCatalogCache {
    pub tables: BTreeMap<(String, String), BTreeSet<String>>,
    pub generation: u64,
}

pub struct ManagedPostrustChild {
    pub upstream_url: String,
    child: Child,
}

impl Drop for ManagedPostrustChild {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

pub struct RestPlaneState {
    pub pool: Pool,
    pub jwt_secret: String,
    pub exposed_schemas: Vec<String>,
    pub catalog: RwLock<RestCatalogCache>,
    pub postrust: Option<ManagedPostrustChild>,
    pub http: reqwest::Client,
}

pub async fn spawn_postrust_if_available(
    postrust_bin: Option<&StdPath>,
    pg_dsn: &str,
    jwt_secret: &str,
    schemas: &[String],
) -> Option<ManagedPostrustChild> {
    let bin = postrust_bin.filter(|p| p.is_file())?;
    let port = TcpListener::bind("127.0.0.1:0")
        .ok()
        .and_then(|l| l.local_addr().ok())
        .map(|a| a.port())?;

    let mut child = Command::new(bin)
        .env("PGRST_DB_URI", pg_dsn)
        .env("PGRST_DB_SCHEMAS", schemas.join(","))
        .env("PGRST_DB_ANON_ROLE", "anon")
        .env("PGRST_JWT_SECRET", jwt_secret)
        .env("PGRST_SERVER_HOST", "127.0.0.1")
        .env("PGRST_SERVER_PORT", port.to_string())
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .ok()?;

    let base = format!("http://127.0.0.1:{port}");
    let probe = reqwest::Client::builder()
        .no_proxy()
        .timeout(Duration::from_millis(500))
        .build()
        .ok()?;
    let deadline = Instant::now() + Duration::from_secs(6);
    while Instant::now() < deadline {
        if let Ok(Some(_)) = child.try_wait() {
            return None;
        }
        if probe.get(&base).send().await.is_ok() {
            return Some(ManagedPostrustChild {
                upstream_url: base,
                child,
            });
        }
        tokio::time::sleep(Duration::from_millis(80)).await;
    }
    let _ = child.kill();
    None
}

pub async fn reload_rest_catalog(
    pool: &Pool,
    schemas: &[String],
    catalog: &RwLock<RestCatalogCache>,
) -> Result<usize, String> {
    let client = pool.get().await.map_err(|e| e.to_string())?;
    let rows = client
        .query(
            "SELECT table_schema, table_name, column_name
             FROM information_schema.columns
             WHERE table_schema = ANY($1)",
            &[&schemas],
        )
        .await
        .map_err(|e| e.to_string())?;
    let mut tables: BTreeMap<(String, String), BTreeSet<String>> = BTreeMap::new();
    for row in rows {
        let s: String = row.get(0);
        let t: String = row.get(1);
        let c: String = row.get(2);
        tables.entry((s, t)).or_default().insert(c);
    }
    let count = tables.len();
    let mut guard = catalog.write();
    guard.tables = tables;
    guard.generation += 1;
    Ok(count)
}

fn quote_ident(s: &str) -> String {
    format!("\"{}\"", s.replace('"', "\"\""))
}

fn verify_rest_principal(
    headers: &HeaderMap,
    jwt_secret: &str,
) -> Result<(String, String), String> {
    let raw_tok = headers
        .get("authorization")
        .and_then(|v| v.to_str().ok())
        .and_then(|s| {
            s.strip_prefix("Bearer ")
                .or_else(|| s.strip_prefix("bearer "))
        })
        .map(str::trim)
        .or_else(|| {
            headers
                .get("apikey")
                .and_then(|v| v.to_str().ok())
                .map(str::trim)
        })
        .filter(|s| !s.is_empty());

    let Some(token) = raw_tok else {
        return Ok(("anon".to_owned(), "{\"role\":\"anon\"}".to_owned()));
    };
    let claims = verify_project_jwt(token, jwt_secret)?;
    let role = claims.get("role").and_then(Value::as_str).unwrap_or("anon");
    if !ALLOWED_ROLES.contains(&role) {
        return Err(format!("disallowed PostgreSQL role '{role}'"));
    }
    let claims_json = serde_json::to_string(&claims).unwrap_or_else(|_| "{}".to_owned());
    Ok((role.to_owned(), claims_json))
}

fn with_cors(mut resp: Response) -> Response {
    let h = resp.headers_mut();
    h.insert("access-control-allow-origin", HeaderValue::from_static("*"));
    h.insert(
        "access-control-allow-methods",
        HeaderValue::from_static("GET, POST, PUT, PATCH, DELETE, OPTIONS, HEAD"),
    );
    h.insert(
        "access-control-allow-headers",
        HeaderValue::from_static(
            "authorization, apikey, content-type, prefer, accept, accept-profile, content-profile, range, x-client-info, x-supabase-api-version",
        ),
    );
    h.insert(
        "access-control-expose-headers",
        HeaderValue::from_static("content-range, range-unit, content-profile, etag"),
    );
    resp
}

#[derive(Default)]
struct CompiledRestQuery {
    select_expr: String,
    where_clauses: Vec<String>,
    binds: Vec<String>,
    order_sql: String,
    limit: Option<usize>,
    offset: Option<usize>,
    on_conflict: Option<Vec<String>>,
}

fn compile_select_list(raw: &str, valid_cols: &BTreeSet<String>) -> Result<String, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed == "*" {
        return Ok("*".to_owned());
    }
    let mut cols = Vec::new();
    for part in trimmed.split(',') {
        let token = part.trim().trim_matches('"');
        if token == "*" {
            cols.push("*".to_owned());
            continue;
        }
        let col = token.split(':').next_back().unwrap_or(token).trim();
        if !valid_cols.contains(col) {
            return Err(format!("unknown select column '{col}'"));
        }
        cols.push(quote_ident(col));
    }
    Ok(cols.join(", "))
}

fn compile_order_clause(raw: &str, valid_cols: &BTreeSet<String>) -> Result<String, String> {
    let mut items = Vec::new();
    for item in raw.split(',') {
        let parts: Vec<&str> = item.trim().split('.').collect();
        let Some(&col) = parts.first() else { continue };
        if !valid_cols.contains(col) {
            return Err(format!("unknown order column '{col}'"));
        }
        let mut clause = quote_ident(col);
        for &mod_tok in &parts[1..] {
            match mod_tok {
                "asc" => clause.push_str(" ASC"),
                "desc" => clause.push_str(" DESC"),
                "nullsfirst" => clause.push_str(" NULLS FIRST"),
                "nullslast" => clause.push_str(" NULLS LAST"),
                other => return Err(format!("unsupported order modifier '{other}'")),
            }
        }
        items.push(clause);
    }
    if items.is_empty() {
        Ok(String::new())
    } else {
        Ok(format!(" ORDER BY {}", items.join(", ")))
    }
}

fn compile_rest_query(
    query: Option<&str>,
    valid_cols: &BTreeSet<String>,
) -> Result<CompiledRestQuery, String> {
    let mut out = CompiledRestQuery {
        select_expr: "*".to_owned(),
        ..Default::default()
    };
    let Some(q) = query else { return Ok(out) };

    for (k_cow, v_cow) in url::form_urlencoded::parse(q.as_bytes()) {
        let k = k_cow.as_ref();
        let v = v_cow.as_ref();
        match k {
            "select" => out.select_expr = compile_select_list(v, valid_cols)?,
            "order" => out.order_sql = compile_order_clause(v, valid_cols)?,
            "limit" => {
                out.limit = Some(v.parse().map_err(|_| format!("invalid limit '{v}'"))?);
            }
            "offset" => {
                out.offset = Some(v.parse().map_err(|_| format!("invalid offset '{v}'"))?);
            }
            "on_conflict" => {
                let mut cols = Vec::new();
                for c in v.split(',').map(str::trim).filter(|s| !s.is_empty()) {
                    if !valid_cols.contains(c) {
                        return Err(format!("unknown on_conflict column '{c}'"));
                    }
                    cols.push(c.to_owned());
                }
                if !cols.is_empty() {
                    out.on_conflict = Some(cols);
                }
            }
            "columns" => {}
            col if valid_cols.contains(col) => {
                let qc = quote_ident(col);
                if v.eq_ignore_ascii_case("is.null") {
                    out.where_clauses.push(format!("{qc} IS NULL"));
                } else if v.eq_ignore_ascii_case("not.is.null") {
                    out.where_clauses.push(format!("{qc} IS NOT NULL"));
                } else if let Some((op_sql, val)) = v
                    .strip_prefix("eq.")
                    .map(|x| ("=", x))
                    .or_else(|| v.strip_prefix("neq.").map(|x| ("<>", x)))
                    .or_else(|| v.strip_prefix("gt.").map(|x| (">", x)))
                    .or_else(|| v.strip_prefix("gte.").map(|x| (">=", x)))
                    .or_else(|| v.strip_prefix("lt.").map(|x| ("<", x)))
                    .or_else(|| v.strip_prefix("lte.").map(|x| ("<=", x)))
                    .or_else(|| v.strip_prefix("like.").map(|x| ("LIKE", x)))
                    .or_else(|| v.strip_prefix("ilike.").map(|x| ("ILIKE", x)))
                {
                    out.binds.push(val.to_owned());
                    let idx = out.binds.len();
                    out.where_clauses
                        .push(format!("{qc}::text {op_sql} ${idx}"));
                } else if let Some(list_raw) =
                    v.strip_prefix("in.(").and_then(|s| s.strip_suffix(')'))
                {
                    let mut ph = Vec::new();
                    for item in list_raw.split(',') {
                        let cleaned = item.trim().trim_matches('"').to_owned();
                        out.binds.push(cleaned);
                        ph.push(format!("${}", out.binds.len()));
                    }
                    if ph.is_empty() {
                        out.where_clauses.push("FALSE".to_owned());
                    } else {
                        out.where_clauses
                            .push(format!("{qc}::text IN ({})", ph.join(", ")));
                    }
                } else {
                    return Err(format!("unsupported filter expression '{v}' for '{col}'"));
                }
            }
            other => return Err(format!("unknown column or query parameter '{other}'")),
        }
    }
    Ok(out)
}

fn prefer_contains(headers: &HeaderMap, needle: &str) -> bool {
    headers
        .get_all("prefer")
        .iter()
        .filter_map(|v| v.to_str().ok())
        .any(|s| s.to_ascii_lowercase().contains(needle))
}

fn postrust_path_blocked_response() -> Response {
    with_cors(
        (
            StatusCode::FORBIDDEN,
            Json(json!({
                "code": "POSTRUST_PATH_BLOCKED",
                "message": "Requested Postrust system path is blocked on the public SDK gateway"
            })),
        )
            .into_response(),
    )
}

async fn proxy_to_postrust(
    http: &reqwest::Client,
    upstream_base: &str,
    strip_prefix: &str,
    req: Request,
) -> Response {
    let (parts, body) = req.into_parts();
    let path = parts
        .uri
        .path()
        .strip_prefix(strip_prefix)
        .unwrap_or(parts.uri.path());
    let norm_path = if path.is_empty() { "/" } else { path };
    let normalized_query = parts.uri.query().map(|q| {
        if strip_prefix == "/rest/v1" {
            normalize_postrust_columns_query(q)
        } else {
            q.to_owned()
        }
    });
    let target = match normalized_query.as_deref().filter(|q| !q.is_empty()) {
        Some(q) => format!("{upstream_base}{norm_path}?{q}"),
        None => format!("{upstream_base}{norm_path}"),
    };
    let Ok(bytes) = axum::body::to_bytes(body, 64 * 1024 * 1024).await else {
        return with_cors(StatusCode::PAYLOAD_TOO_LARGE.into_response());
    };
    let method = reqwest::Method::from_bytes(parts.method.as_str().as_bytes())
        .unwrap_or(reqwest::Method::GET);
    let mut builder = http.request(method, &target);
    let mut forwarded_headers = HeaderMap::new();
    sanitize_proxy_request_headers(&parts.headers, &mut forwarded_headers);
    for (k, v) in &forwarded_headers {
        builder = builder.header(k, v);
    }
    if !bytes.is_empty() {
        builder = builder.body(bytes);
    }
    match builder.send().await {
        Ok(up) => {
            let status =
                StatusCode::from_u16(up.status().as_u16()).unwrap_or(StatusCode::BAD_GATEWAY);
            let upstream_headers = up.headers().clone();
            let payload = up.bytes().await.unwrap_or_default();
            let mut out = Response::new(Body::from(payload));
            *out.status_mut() = status;
            append_upstream_response_headers(&upstream_headers, out.headers_mut());
            with_cors(out)
        }
        Err(e) => with_cors(
            (
                StatusCode::BAD_GATEWAY,
                Json(json!({ "message": format!("Postrust upstream error: {e}") })),
            )
                .into_response(),
        ),
    }
}

async fn handle_rpc(
    State(state): State<Arc<RestPlaneState>>,
    Path(fn_name): Path<String>,
    req: Request,
) -> Response {
    if is_blocked_postrust_path(&format!("rpc/{fn_name}")) {
        return postrust_path_blocked_response();
    }
    if let Some(ref pr) = state.postrust {
        return proxy_to_postrust(&state.http, &pr.upstream_url, "/rest/v1", req).await;
    }
    let (parts, body) = req.into_parts();
    if parts.method == Method::OPTIONS {
        return with_cors(StatusCode::NO_CONTENT.into_response());
    }
    if !fn_name
        .chars()
        .all(|c| c.is_ascii_alphanumeric() || c == '_')
    {
        return with_cors(
            (
                StatusCode::BAD_REQUEST,
                Json(json!({ "message": "Invalid RPC identifier" })),
            )
                .into_response(),
        );
    }
    let (role, claims_json) = match verify_rest_principal(&parts.headers, &state.jwt_secret) {
        Ok(p) => p,
        Err(msg) => {
            return with_cors(
                (
                    StatusCode::UNAUTHORIZED,
                    Json(json!({ "code": "PGRST301", "message": msg })),
                )
                    .into_response(),
            );
        }
    };
    let schema = parts
        .headers
        .get("content-profile")
        .or_else(|| parts.headers.get("accept-profile"))
        .and_then(|v| v.to_str().ok())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| state.exposed_schemas[0].as_str())
        .to_owned();

    let raw_bytes = axum::body::to_bytes(body, 16 * 1024 * 1024)
        .await
        .unwrap_or_default();
    let args_val: Value = if raw_bytes.is_empty() {
        json!({})
    } else {
        serde_json::from_slice(&raw_bytes).unwrap_or_else(|_| json!({}))
    };

    let Ok(mut conn) = state.pool.get().await else {
        return with_cors(StatusCode::SERVICE_UNAVAILABLE.into_response());
    };
    let Ok(tx) = conn.transaction().await else {
        return with_cors(StatusCode::INTERNAL_SERVER_ERROR.into_response());
    };
    if tx
        .batch_execute(&format!("SET LOCAL ROLE {}", quote_ident(&role)))
        .await
        .is_err()
    {
        return with_cors(StatusCode::FORBIDDEN.into_response());
    }
    let _ = tx
        .query(
            "SELECT set_config('request.jwt.claims', $1, true)",
            &[&claims_json],
        )
        .await;

    let fq_fn = format!("{}.{}", quote_ident(&schema), quote_ident(&fn_name));
    let mut named_args = Vec::new();
    let mut bind_strings = Vec::new();
    if let Some(obj) = args_val.as_object() {
        for (k, v) in obj {
            if !k.chars().all(|c| c.is_ascii_alphanumeric() || c == '_') {
                return with_cors(StatusCode::BAD_REQUEST.into_response());
            }
            match v {
                Value::Null => named_args.push(format!("{} => NULL", quote_ident(k))),
                Value::String(s) => {
                    bind_strings.push(s.clone());
                    named_args.push(format!("{} => ${}", quote_ident(k), bind_strings.len()));
                }
                other => {
                    bind_strings.push(other.to_string());
                    named_args.push(format!(
                        "{} => (${}::text)::jsonb",
                        quote_ident(k),
                        bind_strings.len()
                    ));
                }
            }
        }
    }

    let sql = format!(
        "SELECT to_json(res)::text FROM {fq_fn}({}) AS res",
        named_args.join(", ")
    );
    let params: Vec<&(dyn tokio_postgres::types::ToSql + Sync)> = bind_strings
        .iter()
        .map(|s| s as &(dyn tokio_postgres::types::ToSql + Sync))
        .collect();

    match tx.query_opt(&sql, &params).await {
        Ok(maybe_row) => {
            let payload = maybe_row
                .and_then(|r| r.try_get::<_, Option<String>>(0).ok().flatten())
                .unwrap_or_else(|| "null".to_owned());
            if tx.commit().await.is_err() {
                return with_cors(StatusCode::INTERNAL_SERVER_ERROR.into_response());
            }
            with_cors(
                (
                    StatusCode::OK,
                    [("content-type", "application/json; charset=utf-8")],
                    payload,
                )
                    .into_response(),
            )
        }
        Err(e) => with_cors(
            (
                StatusCode::BAD_REQUEST,
                Json(json!({ "message": e.to_string() })),
            )
                .into_response(),
        ),
    }
}

async fn handle_table(
    State(state): State<Arc<RestPlaneState>>,
    Path(table): Path<String>,
    req: Request,
) -> Response {
    if is_blocked_postrust_path(&table) {
        return postrust_path_blocked_response();
    }
    if let Some(ref pr) = state.postrust {
        return proxy_to_postrust(&state.http, &pr.upstream_url, "/rest/v1", req).await;
    }

    let (parts, body) = req.into_parts();
    let method = parts.method;
    let uri: Uri = parts.uri;
    let headers = parts.headers;

    if method == Method::OPTIONS {
        return with_cors(StatusCode::NO_CONTENT.into_response());
    }

    let (role, claims_json) = match verify_rest_principal(&headers, &state.jwt_secret) {
        Ok(p) => p,
        Err(msg) => {
            return with_cors(
                (
                    StatusCode::UNAUTHORIZED,
                    Json(json!({ "code": "PGRST301", "message": msg })),
                )
                    .into_response(),
            );
        }
    };

    let schema = headers
        .get(if matches!(method, Method::GET | Method::HEAD) {
            "accept-profile"
        } else {
            "content-profile"
        })
        .and_then(|v| v.to_str().ok())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| state.exposed_schemas[0].as_str())
        .to_owned();

    if !state.exposed_schemas.contains(&schema) {
        return with_cors(
            (
                StatusCode::NOT_ACCEPTABLE,
                Json(json!({ "code": "PGRST106" })),
            )
                .into_response(),
        );
    }

    let mut valid_cols = state
        .catalog
        .read()
        .tables
        .get(&(schema.clone(), table.clone()))
        .cloned();
    if valid_cols.is_none() {
        let _ = reload_rest_catalog(&state.pool, &state.exposed_schemas, &state.catalog).await;
        valid_cols = state
            .catalog
            .read()
            .tables
            .get(&(schema.clone(), table.clone()))
            .cloned();
    }
    let Some(valid_cols) = valid_cols else {
        return with_cors(
            (
                StatusCode::NOT_FOUND,
                Json(json!({ "code": "PGRST205", "message": format!("Table '{schema}.{table}' not found") })),
            )
                .into_response(),
        );
    };

    let compiled = match compile_rest_query(uri.query(), &valid_cols) {
        Ok(c) => c,
        Err(msg) => {
            return with_cors(
                (
                    StatusCode::BAD_REQUEST,
                    Json(json!({ "code": "PGRST100", "message": msg })),
                )
                    .into_response(),
            );
        }
    };

    let Ok(mut conn) = state.pool.get().await else {
        return with_cors(StatusCode::SERVICE_UNAVAILABLE.into_response());
    };
    let Ok(tx) = conn.transaction().await else {
        return with_cors(StatusCode::INTERNAL_SERVER_ERROR.into_response());
    };
    if tx
        .batch_execute(&format!("SET LOCAL ROLE {}", quote_ident(&role)))
        .await
        .is_err()
    {
        return with_cors(StatusCode::FORBIDDEN.into_response());
    }
    let _ = tx
        .query(
            "SELECT set_config('request.jwt.claims', $1, true)",
            &[&claims_json],
        )
        .await;

    let fq = format!("{}.{}", quote_ident(&schema), quote_ident(&table));
    let where_sql = if compiled.where_clauses.is_empty() {
        String::new()
    } else {
        format!(" WHERE {}", compiled.where_clauses.join(" AND "))
    };
    let params: Vec<&(dyn tokio_postgres::types::ToSql + Sync)> = compiled
        .binds
        .iter()
        .map(|s| s as &(dyn tokio_postgres::types::ToSql + Sync))
        .collect();

    let raw_body = axum::body::to_bytes(body, 32 * 1024 * 1024)
        .await
        .unwrap_or_default();

    let (status, payload, content_range) = match method {
        Method::GET | Method::HEAD => {
            let mut sub = format!(
                "SELECT {} FROM {fq}{where_sql}{}",
                compiled.select_expr, compiled.order_sql
            );
            if let Some(l) = compiled.limit {
                sub.push_str(&format!(" LIMIT {l}"));
            }
            if let Some(o) = compiled.offset {
                sub.push_str(&format!(" OFFSET {o}"));
            }
            let sql = format!(
                "SELECT coalesce(json_agg(row_to_json(t)), '[]'::json)::text FROM ({sub}) t"
            );
            let total_hdr = if prefer_contains(&headers, "count=exact") {
                let cnt_sql = format!("SELECT count(*)::bigint FROM {fq}{where_sql}");
                tx.query_one(&cnt_sql, &params)
                    .await
                    .ok()
                    .map(|r| format!("0-*/{}", r.get::<_, i64>(0)))
            } else {
                None
            };
            match tx.query_one(&sql, &params).await {
                Ok(row) => (
                    StatusCode::OK,
                    if method == Method::HEAD {
                        String::new()
                    } else {
                        row.get(0)
                    },
                    total_hdr,
                ),
                Err(e) => {
                    return with_cors(
                        (
                            StatusCode::BAD_REQUEST,
                            Json(json!({ "message": e.to_string() })),
                        )
                            .into_response(),
                    );
                }
            }
        }
        Method::POST => {
            let json_val: Value = match serde_json::from_slice(&raw_body) {
                Ok(v) => v,
                Err(_) => {
                    return with_cors(
                        (
                            StatusCode::BAD_REQUEST,
                            Json(json!({ "message": "Invalid JSON" })),
                        )
                            .into_response(),
                    )
                }
            };
            let rows_arr = match json_val {
                Value::Array(arr) => arr,
                Value::Object(map) => vec![Value::Object(map)],
                _ => return with_cors(StatusCode::BAD_REQUEST.into_response()),
            };
            let mut col_set = BTreeSet::new();
            for item in &rows_arr {
                if let Some(obj) = item.as_object() {
                    for key in obj.keys() {
                        if !valid_cols.contains(key) {
                            return with_cors(
                                (
                                    StatusCode::BAD_REQUEST,
                                    Json(json!({ "message": format!("Unknown column '{key}'") })),
                                )
                                    .into_response(),
                            );
                        }
                        col_set.insert(key.clone());
                    }
                }
            }
            let cols_vec: Vec<String> = col_set.into_iter().collect();
            let quoted_cols: Vec<String> = cols_vec.iter().map(|c| quote_ident(c)).collect();
            let conflict_clause = if prefer_contains(&headers, "resolution=ignore-duplicates") {
                " ON CONFLICT DO NOTHING".to_owned()
            } else if prefer_contains(&headers, "resolution=merge-duplicates") {
                if let Some(ref c_cols) = compiled.on_conflict {
                    let target = c_cols
                        .iter()
                        .map(|c| quote_ident(c))
                        .collect::<Vec<_>>()
                        .join(", ");
                    let updates: Vec<String> = cols_vec
                        .iter()
                        .filter(|c| !c_cols.contains(c))
                        .map(|c| format!("{} = EXCLUDED.{}", quote_ident(c), quote_ident(c)))
                        .collect();
                    if updates.is_empty() {
                        format!(" ON CONFLICT ({target}) DO NOTHING")
                    } else {
                        format!(
                            " ON CONFLICT ({target}) DO UPDATE SET {}",
                            updates.join(", ")
                        )
                    }
                } else {
                    String::new()
                }
            } else {
                String::new()
            };
            let arr_str = serde_json::to_string(&rows_arr).unwrap_or_else(|_| "[]".to_owned());
            let sql = if quoted_cols.is_empty() {
                format!("WITH ins AS (INSERT INTO {fq} DEFAULT VALUES RETURNING *) SELECT coalesce(json_agg(row_to_json(ins)), '[]'::json)::text FROM ins")
            } else {
                let col_csv = quoted_cols.join(", ");
                format!(
                    "WITH ins AS (INSERT INTO {fq} ({col_csv}) SELECT {col_csv} FROM json_populate_recordset(NULL::{fq}, $1::text::json){conflict_clause} RETURNING *) SELECT coalesce(json_agg(row_to_json(ins)), '[]'::json)::text FROM ins"
                )
            };
            let res = if quoted_cols.is_empty() {
                tx.query_one(&sql, &[]).await
            } else {
                tx.query_one(&sql, &[&arr_str]).await
            };
            match res {
                Ok(row) => (StatusCode::CREATED, row.get(0), None),
                Err(e) => {
                    return with_cors(
                        (
                            StatusCode::BAD_REQUEST,
                            Json(json!({ "message": e.to_string() })),
                        )
                            .into_response(),
                    )
                }
            }
        }
        Method::PATCH => {
            let patch_obj = match serde_json::from_slice::<Value>(&raw_body) {
                Ok(Value::Object(m)) if !m.is_empty() => m,
                _ => {
                    return with_cors(
                        (
                            StatusCode::BAD_REQUEST,
                            Json(json!({ "message": "Expected non-empty JSON object" })),
                        )
                            .into_response(),
                    )
                }
            };
            let mut set_frags = Vec::new();
            for k in patch_obj.keys() {
                if !valid_cols.contains(k) {
                    return with_cors(
                        (
                            StatusCode::BAD_REQUEST,
                            Json(json!({ "message": format!("Unknown column '{k}'") })),
                        )
                            .into_response(),
                    );
                }
                let qk = quote_ident(k);
                set_frags.push(format!("{qk} = (SELECT rec.{qk} FROM rec)"));
            }
            let patch_json = Value::Object(patch_obj).to_string();
            let mut all_binds = compiled.binds.clone();
            all_binds.push(patch_json);
            let json_idx = all_binds.len();
            let sql = format!(
                "WITH rec AS (SELECT * FROM json_populate_record(NULL::{fq}, ${json_idx}::text::json)), upd AS (UPDATE {fq} SET {}{where_sql} RETURNING *) SELECT coalesce(json_agg(row_to_json(upd)), '[]'::json)::text FROM upd",
                set_frags.join(", ")
            );
            let patch_params: Vec<&(dyn tokio_postgres::types::ToSql + Sync)> = all_binds
                .iter()
                .map(|s| s as &(dyn tokio_postgres::types::ToSql + Sync))
                .collect();
            match tx.query_one(&sql, &patch_params).await {
                Ok(row) => (StatusCode::OK, row.get(0), None),
                Err(e) => {
                    return with_cors(
                        (
                            StatusCode::BAD_REQUEST,
                            Json(json!({ "message": e.to_string() })),
                        )
                            .into_response(),
                    )
                }
            }
        }
        Method::DELETE => {
            let sql = format!(
                "WITH del AS (DELETE FROM {fq}{where_sql} RETURNING *) SELECT coalesce(json_agg(row_to_json(del)), '[]'::json)::text FROM del"
            );
            match tx.query_one(&sql, &params).await {
                Ok(row) => (StatusCode::OK, row.get(0), None),
                Err(e) => {
                    return with_cors(
                        (
                            StatusCode::BAD_REQUEST,
                            Json(json!({ "message": e.to_string() })),
                        )
                            .into_response(),
                    )
                }
            }
        }
        _ => return with_cors(StatusCode::METHOD_NOT_ALLOWED.into_response()),
    };

    if prefer_contains(&headers, "tx=rollback") {
        let _ = tx.rollback().await;
    } else if let Err(e) = tx.commit().await {
        return with_cors(
            (
                StatusCode::INTERNAL_SERVER_ERROR,
                Json(json!({ "message": e.to_string() })),
            )
                .into_response(),
        );
    }

    let mut resp = (
        status,
        [("content-type", "application/json; charset=utf-8")],
        payload,
    )
        .into_response();
    if let Some(cr) = content_range {
        if let Ok(hv) = HeaderValue::from_str(&cr) {
            resp.headers_mut().insert("content-range", hv);
        }
    }
    with_cors(resp)
}

async fn handle_rest_root(State(state): State<Arc<RestPlaneState>>, req: Request) -> Response {
    let (parts, body) = req.into_parts();
    let (role, _) = match verify_rest_principal(&parts.headers, &state.jwt_secret) {
        Ok(p) => p,
        Err(msg) => {
            return with_cors(
                (
                    StatusCode::UNAUTHORIZED,
                    Json(json!({ "code": "PGRST301", "message": msg })),
                )
                    .into_response(),
            );
        }
    };
    let role = match role.as_str() {
        "service_role" => supacloud_contracts::ApiPrincipalRole::ServiceRole,
        "authenticated" => supacloud_contracts::ApiPrincipalRole::Authenticated,
        _ => supacloud_contracts::ApiPrincipalRole::Anon,
    };
    if should_reject_anon_openapi_root("rest", "", Some(role)) {
        return with_cors(
            (
                StatusCode::FORBIDDEN,
                Json(json!({
                    "code": "OPENAPI_SCHEMA_FORBIDDEN",
                    "message": "OpenAPI schema root requires service_role privileges"
                })),
            )
                .into_response(),
        );
    }
    let req = Request::from_parts(parts, body);
    if let Some(ref pr) = state.postrust {
        return proxy_to_postrust(&state.http, &pr.upstream_url, "/rest/v1", req).await;
    }
    with_cors(
        (
            StatusCode::NOT_IMPLEMENTED,
            Json(json!({
                "message": "OpenAPI schema root requires Postrust binary bundled or installed"
            })),
        )
            .into_response(),
    )
}

async fn handle_graphql(State(state): State<Arc<RestPlaneState>>, req: Request) -> Response {
    if let Some(ref pr) = state.postrust {
        return proxy_to_postrust(&state.http, &pr.upstream_url, "", req).await;
    }
    with_cors(
        (
            StatusCode::NOT_IMPLEMENTED,
            Json(json!({
                "errors": [{ "message": "GraphQL requires Postrust binary bundled or installed" }]
            })),
        )
            .into_response(),
    )
}

pub fn build_rest_plane_router(state: Arc<RestPlaneState>) -> Router {
    Router::new()
        .route("/rest/v1", any(handle_rest_root))
        .route("/rest/v1/", any(handle_rest_root))
        .route("/rest/v1/rpc/{fn_name}", any(handle_rpc))
        .route("/rest/v1/{table}", any(handle_table))
        .route("/graphql/v1", post(handle_graphql))
        .with_state(state)
}

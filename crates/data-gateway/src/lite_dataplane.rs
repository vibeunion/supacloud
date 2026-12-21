//! Pure-Rust Single-Project PostgreSQL 18+ RLS Data Plane (`supacloud-dataplane`).
//!
//! Serves a PostgREST-compatible subset for native PostgreSQL deployments: binds
//! `DATA_PLANE_HOST:DATA_PLANE_PORT`, verifies project HS256 JWTs (`anon`,
//! `authenticated`, `service_role`), enforces transactional `SET LOCAL ROLE` +
//! `request.jwt.claims` RLS without superuser bypass, hot-reloads schema catalogs
//! via `LISTEN pgrst` / `LISTEN supacloud_schema_reload`, and serves
//! `/rest/v1/{table}` + `/health`.
//!
//! This is not yet a drop-in replacement for
//! `packages/supacloud-lite/src/{dataplane.ts,dataplane-main.ts}`: full PostgREST
//! parity and RLS isolation against a real PostgreSQL host are still required
//! before it can replace that implementation.

use axum::body::Bytes;
use axum::extract::{Path as AxumPath, State};
use axum::http::{HeaderMap, HeaderValue, Method, StatusCode, Uri};
use axum::response::{IntoResponse, Response};
use axum::routing::{any, get};
use axum::{Json, Router};
use deadpool_postgres::{Config as PoolConfig, Pool, Runtime};
use jsonwebtoken::{decode, Algorithm, DecodingKey, Validation};
use parking_lot::RwLock;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{BTreeMap, BTreeSet};
use std::net::SocketAddr;
use std::sync::Arc;
use tokio_postgres::{AsyncMessage, NoTls};

pub const LITE_DATAPLANE_VERSION: &str = "0.59.0-rust";
const ALLOWED_ROLES: &[&str] = &["anon", "authenticated", "service_role"];

#[derive(Debug, Clone)]
pub struct LiteDataplaneConfig {
    pub database_url: String,
    pub jwt_secret: String,
    pub host: String,
    pub port: u16,
    pub exposed_schemas: Vec<String>,
    pub max_rows: Option<usize>,
    pub project_ref: String,
}

impl LiteDataplaneConfig {
    pub fn from_env() -> Result<Self, String> {
        let database_url = std::env::var("DATA_PLANE_DATABASE_URL")
            .or_else(|_| std::env::var("PGRST_DB_URI"))
            .map_err(|_| "DATA_PLANE_DATABASE_URL (or PGRST_DB_URI) is required".to_owned())?;
        let jwt_secret = std::env::var("DATA_PLANE_JWT_SECRET")
            .or_else(|_| std::env::var("PGRST_JWT_SECRET"))
            .map_err(|_| "DATA_PLANE_JWT_SECRET (or PGRST_JWT_SECRET) is required".to_owned())?;
        let host = std::env::var("DATA_PLANE_HOST").unwrap_or_else(|_| "127.0.0.1".to_owned());
        let port = std::env::var("DATA_PLANE_PORT")
            .or_else(|_| std::env::var("PGRST_SERVER_PORT"))
            .ok()
            .and_then(|s| s.parse::<u16>().ok())
            .unwrap_or(3000);
        let raw_schemas = std::env::var("DATA_PLANE_SCHEMAS")
            .or_else(|_| std::env::var("PGRST_DB_SCHEMAS"))
            .unwrap_or_else(|_| "public".to_owned());
        let exposed_schemas: Vec<String> = raw_schemas
            .split(',')
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_owned)
            .collect();
        let max_rows = std::env::var("DATA_PLANE_MAX_ROWS")
            .or_else(|_| std::env::var("PGRST_DB_MAX_ROWS"))
            .ok()
            .and_then(|s| s.parse::<usize>().ok())
            .filter(|&n| n > 0);
        let project_ref =
            std::env::var("DATA_PLANE_PROJECT_REF").unwrap_or_else(|_| "unknown".to_owned());

        Ok(Self {
            database_url,
            jwt_secret,
            host,
            port,
            exposed_schemas: if exposed_schemas.is_empty() {
                vec!["public".to_owned()]
            } else {
                exposed_schemas
            },
            max_rows,
            project_ref,
        })
    }
}

#[derive(Debug, Clone, Default)]
pub struct SchemaCatalogCache {
    /// `(schema, table)` -> ordered set of column names
    pub tables: BTreeMap<(String, String), BTreeSet<String>>,
    pub reload_generations: u64,
}

pub struct LiteDataplaneState {
    pub config: LiteDataplaneConfig,
    pub pool: Option<Pool>,
    pub catalog: RwLock<SchemaCatalogCache>,
    pub listen_active: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct VerifiedDataplanePrincipal {
    pub role: String,
    pub claims_json: String,
}

pub fn verify_dataplane_request_jwt(
    headers: &HeaderMap,
    jwt_secret: &str,
) -> Result<VerifiedDataplanePrincipal, String> {
    let token = headers
        .get("authorization")
        .and_then(|v| v.to_str().ok())
        .and_then(|s| {
            let t = s.trim();
            if t.len() > 7 && t[..7].eq_ignore_ascii_case("bearer ") {
                Some(t[7..].trim())
            } else {
                None
            }
        })
        .or_else(|| {
            headers
                .get("apikey")
                .and_then(|v| v.to_str().ok())
                .map(str::trim)
        });

    let Some(raw) = token.filter(|s| !s.is_empty()) else {
        return Ok(VerifiedDataplanePrincipal {
            role: "anon".to_owned(),
            claims_json: "{\"role\":\"anon\"}".to_owned(),
        });
    };

    let mut validation = Validation::new(Algorithm::HS256);
    validation.validate_exp = true;
    validation.validate_aud = false;
    let decoding_key = DecodingKey::from_secret(jwt_secret.as_bytes())
        .map_err(|e| format!("JWT key error: {e}"))?;
    let decoded = decode::<Value>(raw, &decoding_key, &validation)
        .map_err(|e| format!("JWT verification failed: {e}"))?;

    let role = decoded
        .claims
        .get("role")
        .and_then(Value::as_str)
        .unwrap_or("anon");
    if !ALLOWED_ROLES.contains(&role) {
        return Err(format!("disallowed PostgreSQL role '{role}' in JWT"));
    }
    let claims_json = serde_json::to_string(&decoded.claims).unwrap_or_else(|_| "{}".to_owned());
    Ok(VerifiedDataplanePrincipal {
        role: role.to_owned(),
        claims_json,
    })
}

fn quote_ident(s: &str) -> String {
    format!("\"{}\"", s.replace('"', "\"\""))
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum RestFilterOp {
    Eq(String),
    Neq(String),
    Gt(String),
    Gte(String),
    Lt(String),
    Lte(String),
    IsNull(bool),
}

pub fn parse_postgrest_filter_expr(raw: &str) -> Option<RestFilterOp> {
    if let Some(v) = raw.strip_prefix("eq.") {
        return Some(RestFilterOp::Eq(v.to_owned()));
    }
    if let Some(v) = raw.strip_prefix("neq.") {
        return Some(RestFilterOp::Neq(v.to_owned()));
    }
    if let Some(v) = raw.strip_prefix("gt.") {
        return Some(RestFilterOp::Gt(v.to_owned()));
    }
    if let Some(v) = raw.strip_prefix("gte.") {
        return Some(RestFilterOp::Gte(v.to_owned()));
    }
    if let Some(v) = raw.strip_prefix("lt.") {
        return Some(RestFilterOp::Lt(v.to_owned()));
    }
    if let Some(v) = raw.strip_prefix("lte.") {
        return Some(RestFilterOp::Lte(v.to_owned()));
    }
    if raw.eq_ignore_ascii_case("is.null") {
        return Some(RestFilterOp::IsNull(true));
    }
    if raw.eq_ignore_ascii_case("not.is.null") {
        return Some(RestFilterOp::IsNull(false));
    }
    None
}

#[derive(Debug, Default, PartialEq, Eq)]
pub struct ParsedPostgrestQuery {
    pub where_clauses: Vec<String>,
    pub bind_values: Vec<String>,
    pub limit: Option<usize>,
    pub offset: Option<usize>,
    pub insert_columns: Option<Vec<String>>,
}

/// Parses a PostgREST column list such as `id,status` or `"id","status"`.
/// Quoted identifiers keep their interior whitespace.
pub fn parse_pg_column_list(raw: &str) -> Result<Vec<String>, String> {
    fn finish_token(
        current: &str,
        quoted: bool,
        started: bool,
        raw: &str,
    ) -> Result<Option<String>, String> {
        if !started {
            return Ok(None);
        }
        let token = if quoted {
            current.to_owned()
        } else {
            current.trim().to_owned()
        };
        if token.is_empty() {
            return Err(format!("invalid column list '{raw}'"));
        }
        Ok(Some(token))
    }
    let mut columns = Vec::new();
    let mut current = String::new();
    let mut quoted = false;
    let mut started = false;
    let mut in_quotes = false;
    let mut chars = raw.chars().peekable();
    while let Some(ch) = chars.next() {
        if in_quotes {
            if ch == '"' {
                if chars.peek() == Some(&'"') {
                    chars.next();
                    current.push('"');
                } else {
                    in_quotes = false;
                }
            } else {
                current.push(ch);
            }
            continue;
        }
        match ch {
            '"' => {
                if started {
                    return Err(format!("invalid column list '{raw}'"));
                }
                started = true;
                quoted = true;
                in_quotes = true;
            }
            ',' => {
                match finish_token(&current, quoted, started, raw)? {
                    Some(token) => columns.push(token),
                    None => return Err(format!("invalid column list '{raw}'")),
                }
                current.clear();
                quoted = false;
                started = false;
            }
            c if c.is_whitespace() => {
                if started && !quoted {
                    current.push(c);
                }
            }
            c => {
                if quoted {
                    return Err(format!("invalid column list '{raw}'"));
                }
                started = true;
                current.push(c);
            }
        }
    }
    if in_quotes {
        return Err(format!("unterminated quoted column list '{raw}'"));
    }
    if let Some(token) = finish_token(&current, quoted, started, raw)? {
        columns.push(token);
    }
    if columns.is_empty() {
        return Err(format!("invalid column list '{raw}'"));
    }
    Ok(columns)
}

/// Splits a header value on `delimiter` only outside quoted strings.
fn split_unquoted(raw: &str, delimiter: char) -> Vec<&str> {
    let mut parts = Vec::new();
    let mut start = 0usize;
    let mut in_quotes = false;
    let mut escaped = false;
    for (idx, ch) in raw.char_indices() {
        if escaped {
            escaped = false;
            continue;
        }
        match ch {
            '\\' if in_quotes => escaped = true,
            '"' => in_quotes = !in_quotes,
            c if c == delimiter && !in_quotes => {
                parts.push(&raw[start..idx]);
                start = idx + c.len_utf8();
            }
            _ => {}
        }
    }
    parts.push(&raw[start..]);
    parts
}

/// Returns the first unsupported PostgREST preference directive in any `Prefer` header.
pub fn unsupported_insert_preference(headers: &HeaderMap) -> Option<String> {
    for value in headers.get_all("prefer") {
        let Ok(text) = value.to_str() else {
            continue;
        };
        for directive in split_unquoted(text, ',') {
            let head_raw = split_unquoted(directive, ';')
                .into_iter()
                .next()
                .unwrap_or("");
            let head = head_raw.trim().to_ascii_lowercase();
            let (name, value) = head
                .split_once('=')
                .map(|(name, value)| (name.trim(), value.trim()))
                .unwrap_or((head.as_str(), ""));
            match (name, value) {
                ("resolution", "merge-duplicates" | "ignore-duplicates") => {
                    return Some(format!("{name}={value}"));
                }
                ("missing", "default") => return Some(format!("{name}={value}")),
                _ => {}
            }
        }
    }
    None
}

/// Compiles query-string filters into parameterized SQL fragments.
///
/// Any unrecognized query parameter (including an unknown column or a filter
/// expression we cannot compile) is rejected instead of silently dropped, so a
/// `DELETE` can never widen beyond the caller's request.
pub fn parse_postgrest_query(
    query: Option<&str>,
    valid_cols: &BTreeSet<String>,
    max_rows: Option<usize>,
    allow_mutation_params: bool,
) -> Result<ParsedPostgrestQuery, String> {
    let mut parsed = ParsedPostgrestQuery {
        limit: max_rows,
        ..Default::default()
    };
    let Some(q) = query else {
        return Ok(parsed);
    };
    for pair in url::form_urlencoded::parse(q.as_bytes()) {
        let k = pair.0.as_ref();
        let v = pair.1.as_ref();
        match k {
            "select" | "order" => {}
            "limit" => {
                let n = v
                    .parse::<usize>()
                    .map_err(|_| format!("invalid limit value '{v}'"))?;
                parsed.limit = Some(match max_rows {
                    Some(cap) => n.min(cap),
                    None => n,
                });
            }
            "offset" => {
                parsed.offset = Some(
                    v.parse::<usize>()
                        .map_err(|_| format!("invalid offset value '{v}'"))?,
                );
            }
            "on_conflict" if allow_mutation_params => {
                return Err("on_conflict/upsert is not supported by this data plane".to_owned());
            }
            "columns" if allow_mutation_params => {
                let columns = parse_pg_column_list(v)?;
                for column in &columns {
                    if !valid_cols.contains(column) {
                        return Err(format!("unknown column '{column}' in 'columns'"));
                    }
                }
                parsed.insert_columns = Some(columns);
            }
            col if valid_cols.contains(col) => {
                let op = parse_postgrest_filter_expr(v).ok_or_else(|| {
                    format!("unsupported filter expression for column '{col}': '{v}'")
                })?;
                let q_col = quote_ident(col);
                match op {
                    RestFilterOp::IsNull(true) => {
                        parsed.where_clauses.push(format!("{q_col} IS NULL"));
                    }
                    RestFilterOp::IsNull(false) => {
                        parsed.where_clauses.push(format!("{q_col} IS NOT NULL"));
                    }
                    RestFilterOp::Eq(val) => {
                        parsed.bind_values.push(val);
                        let idx = parsed.bind_values.len();
                        parsed.where_clauses.push(format!("{q_col}::text = ${idx}"));
                    }
                    RestFilterOp::Neq(val) => {
                        parsed.bind_values.push(val);
                        let idx = parsed.bind_values.len();
                        parsed
                            .where_clauses
                            .push(format!("{q_col}::text <> ${idx}"));
                    }
                    RestFilterOp::Gt(val) => {
                        parsed.bind_values.push(val);
                        let idx = parsed.bind_values.len();
                        parsed.where_clauses.push(format!("{q_col}::text > ${idx}"));
                    }
                    RestFilterOp::Gte(val) => {
                        parsed.bind_values.push(val);
                        let idx = parsed.bind_values.len();
                        parsed
                            .where_clauses
                            .push(format!("{q_col}::text >= ${idx}"));
                    }
                    RestFilterOp::Lt(val) => {
                        parsed.bind_values.push(val);
                        let idx = parsed.bind_values.len();
                        parsed.where_clauses.push(format!("{q_col}::text < ${idx}"));
                    }
                    RestFilterOp::Lte(val) => {
                        parsed.bind_values.push(val);
                        let idx = parsed.bind_values.len();
                        parsed
                            .where_clauses
                            .push(format!("{q_col}::text <= ${idx}"));
                    }
                }
            }
            other => return Err(format!("unknown filter column '{other}'")),
        }
    }
    Ok(parsed)
}

async fn finish_transaction(
    tx: deadpool_postgres::Transaction<'_>,
    payload: String,
    status: StatusCode,
) -> Response {
    if let Err(e) = tx.commit().await {
        return with_postgrest_cors(
            (
                StatusCode::INTERNAL_SERVER_ERROR,
                Json(json!({ "message": format!("commit failed: {e}") })),
            )
                .into_response(),
        );
    }
    with_postgrest_cors(
        (
            status,
            [("content-type", "application/json; charset=utf-8")],
            payload,
        )
            .into_response(),
    )
}

fn with_postgrest_cors(mut resp: Response) -> Response {
    let hdrs = resp.headers_mut();
    hdrs.insert("access-control-allow-origin", HeaderValue::from_static("*"));
    hdrs.insert(
        "access-control-allow-methods",
        HeaderValue::from_static("GET, POST, PUT, PATCH, DELETE, OPTIONS, HEAD"),
    );
    hdrs.insert(
        "access-control-allow-headers",
        HeaderValue::from_static(
            "authorization, apikey, content-type, prefer, accept, accept-profile, content-profile, range, x-client-info, x-supabase-api-version, cache-control",
        ),
    );
    hdrs.insert(
        "access-control-expose-headers",
        HeaderValue::from_static("content-range, range-unit, content-profile, etag"),
    );
    resp
}

pub fn build_lite_dataplane_router(state: Arc<LiteDataplaneState>) -> Router {
    Router::new()
        .route("/health", get(dataplane_health_handler))
        .route("/rest/v1/{table}", any(dataplane_table_handler))
        .with_state(state)
}

async fn dataplane_health_handler(State(state): State<Arc<LiteDataplaneState>>) -> Response {
    let cat = state.catalog.read();
    with_postgrest_cors(
        (
            StatusCode::OK,
            Json(json!({
                "ok": true,
                "service": "supacloud-dataplane",
                "version": LITE_DATAPLANE_VERSION,
                "projectRef": state.config.project_ref,
                "exposedSchemas": state.config.exposed_schemas,
                "cachedTables": cat.tables.len(),
                "reloadGenerations": cat.reload_generations,
                "schemaReload": if state.listen_active { "listening" } else { "unavailable" },
            })),
        )
            .into_response(),
    )
}

async fn reload_schema_catalog(
    pool: &Pool,
    schemas: &[String],
    cache: &RwLock<SchemaCatalogCache>,
) {
    let Ok(client) = pool.get().await else {
        return;
    };
    let Ok(rows) = client
        .query(
            "SELECT table_schema, table_name, column_name FROM information_schema.columns WHERE table_schema = ANY($1)",
            &[&schemas],
        )
        .await
    else {
        return;
    };
    let mut tables: BTreeMap<(String, String), BTreeSet<String>> = BTreeMap::new();
    for row in rows {
        let s: String = row.get(0);
        let t: String = row.get(1);
        let c: String = row.get(2);
        tables.entry((s, t)).or_default().insert(c);
    }
    let mut guard = cache.write();
    guard.tables = tables;
    guard.reload_generations += 1;
}

async fn dataplane_table_handler(
    State(state): State<Arc<LiteDataplaneState>>,
    AxumPath(table): AxumPath<String>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    if method == Method::OPTIONS {
        return with_postgrest_cors(StatusCode::NO_CONTENT.into_response());
    }

    let principal = match verify_dataplane_request_jwt(&headers, &state.config.jwt_secret) {
        Ok(p) => p,
        Err(msg) => {
            return with_postgrest_cors(
                (
                    StatusCode::UNAUTHORIZED,
                    Json(json!({ "code": "PGRST301", "message": msg })),
                )
                    .into_response(),
            );
        }
    };

    let profile_header = if matches!(method, Method::GET | Method::HEAD) {
        "accept-profile"
    } else {
        "content-profile"
    };
    let schema = headers
        .get(profile_header)
        .and_then(|v| v.to_str().ok())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| state.config.exposed_schemas[0].as_str())
        .to_owned();

    if !state.config.exposed_schemas.contains(&schema) {
        return with_postgrest_cors(
            (
                StatusCode::NOT_ACCEPTABLE,
                Json(json!({
                    "code": "PGRST106",
                    "message": format!("The schema must be one of the following: {}", state.config.exposed_schemas.join(", "))
                })),
            )
                .into_response(),
        );
    }

    let allowed_cols = state
        .catalog
        .read()
        .tables
        .get(&(schema.clone(), table.clone()))
        .cloned();
    let Some(valid_cols) = allowed_cols else {
        return with_postgrest_cors(
            (
                StatusCode::NOT_FOUND,
                Json(json!({
                    "code": "PGRST205",
                    "message": format!("Could not find the table '{schema}.{table}' in the schema cache")
                })),
            )
                .into_response(),
        );
    };

    let Some(pool) = &state.pool else {
        return with_postgrest_cors(
            (
                StatusCode::SERVICE_UNAVAILABLE,
                Json(json!({ "message": "Database pool unavailable" })),
            )
                .into_response(),
        );
    };

    let mut conn = match pool.get().await {
        Ok(c) => c,
        Err(e) => {
            return with_postgrest_cors(
                (
                    StatusCode::SERVICE_UNAVAILABLE,
                    Json(json!({ "message": e.to_string() })),
                )
                    .into_response(),
            );
        }
    };

    let tx = match conn.transaction().await {
        Ok(t) => t,
        Err(e) => {
            return with_postgrest_cors(
                (
                    StatusCode::INTERNAL_SERVER_ERROR,
                    Json(json!({ "message": e.to_string() })),
                )
                    .into_response(),
            );
        }
    };

    let role_sql = format!("SET LOCAL ROLE {}", quote_ident(&principal.role));
    if let Err(e) = tx.batch_execute(&role_sql).await {
        return with_postgrest_cors(
            (
                StatusCode::FORBIDDEN,
                Json(json!({ "message": format!("role switch failed: {e}") })),
            )
                .into_response(),
        );
    }
    if let Err(e) = tx
        .query(
            "SELECT set_config('request.jwt.claims', $1, true)",
            &[&principal.claims_json],
        )
        .await
    {
        return with_postgrest_cors(
            (
                StatusCode::INTERNAL_SERVER_ERROR,
                Json(json!({ "message": e.to_string() })),
            )
                .into_response(),
        );
    }

    let fq_table = format!("{}.{}", quote_ident(&schema), quote_ident(&table));
    let parsed = match parse_postgrest_query(
        uri.query(),
        &valid_cols,
        state.config.max_rows,
        matches!(method, Method::POST),
    ) {
        Ok(p) => p,
        Err(message) => {
            return with_postgrest_cors(
                (
                    StatusCode::BAD_REQUEST,
                    Json(json!({ "code": "PGRST100", "message": message })),
                )
                    .into_response(),
            );
        }
    };
    let bind_values = &parsed.bind_values;
    let where_sql = if parsed.where_clauses.is_empty() {
        String::new()
    } else {
        format!(" WHERE {}", parsed.where_clauses.join(" AND "))
    };

    match method {
        Method::GET => {
            let mut sql = format!(
                "SELECT coalesce(json_agg(row_to_json(t)), '[]'::json)::text FROM (SELECT * FROM {fq_table}{where_sql}"
            );
            if let Some(lim) = parsed.limit {
                sql.push_str(&format!(" LIMIT {lim}"));
            }
            if let Some(off) = parsed.offset {
                sql.push_str(&format!(" OFFSET {off}"));
            }
            sql.push_str(") t");

            let params: Vec<&(dyn tokio_postgres::types::ToSql + Sync)> = bind_values
                .iter()
                .map(|s| s as &(dyn tokio_postgres::types::ToSql + Sync))
                .collect();
            match tx.query_one(&sql, &params).await {
                Ok(row) => {
                    let payload: String = row.get(0);
                    finish_transaction(tx, payload, StatusCode::OK).await
                }
                Err(e) => with_postgrest_cors(
                    (
                        StatusCode::BAD_REQUEST,
                        Json(json!({ "message": e.to_string() })),
                    )
                        .into_response(),
                ),
            }
        }
        Method::DELETE => {
            let sql = format!(
                "WITH deleted AS (DELETE FROM {fq_table}{where_sql} RETURNING *) SELECT coalesce(json_agg(row_to_json(deleted)), '[]'::json)::text FROM deleted"
            );
            let params: Vec<&(dyn tokio_postgres::types::ToSql + Sync)> = bind_values
                .iter()
                .map(|s| s as &(dyn tokio_postgres::types::ToSql + Sync))
                .collect();
            match tx.query_one(&sql, &params).await {
                Ok(row) => {
                    let payload: String = row.get(0);
                    finish_transaction(tx, payload, StatusCode::OK).await
                }
                Err(e) => with_postgrest_cors(
                    (
                        StatusCode::BAD_REQUEST,
                        Json(json!({ "message": e.to_string() })),
                    )
                        .into_response(),
                ),
            }
        }
        Method::POST => {
            if let Some(directive) = unsupported_insert_preference(&headers) {
                return with_postgrest_cors(
                    (
                        StatusCode::BAD_REQUEST,
                        Json(json!({
                            "code": "PGRST100",
                            "message": format!("PostgREST preference '{directive}' is not supported by this data plane")
                        })),
                    )
                        .into_response(),
                );
            }
            let raw_json = match std::str::from_utf8(&body) {
                Ok(s) if !s.trim().is_empty() => s.to_owned(),
                _ => {
                    return with_postgrest_cors(
                        (
                            StatusCode::BAD_REQUEST,
                            Json(json!({ "message": "Expected JSON request body" })),
                        )
                            .into_response(),
                    );
                }
            };
            let is_array = raw_json.trim_start().starts_with('[');
            let populate_fn = if is_array {
                "json_populate_recordset"
            } else {
                "json_populate_record"
            };
            let sql = match &parsed.insert_columns {
                Some(columns) => {
                    let cols = columns
                        .iter()
                        .map(|c| quote_ident(c))
                        .collect::<Vec<_>>()
                        .join(", ");
                    format!(
                        "WITH ins AS (INSERT INTO {fq_table} ({cols}) SELECT {cols} FROM {populate_fn}(NULL::{fq_table}, $1::text::json) RETURNING *) SELECT coalesce(json_agg(row_to_json(ins)), '[]'::json)::text FROM ins"
                    )
                }
                None => format!(
                    "WITH ins AS (INSERT INTO {fq_table} SELECT * FROM {populate_fn}(NULL::{fq_table}, $1::text::json) RETURNING *) SELECT coalesce(json_agg(row_to_json(ins)), '[]'::json)::text FROM ins"
                ),
            };
            match tx.query_one(&sql, &[&raw_json]).await {
                Ok(row) => {
                    let payload: String = row.get(0);
                    finish_transaction(tx, payload, StatusCode::CREATED).await
                }
                Err(e) => with_postgrest_cors(
                    (
                        StatusCode::BAD_REQUEST,
                        Json(json!({ "message": e.to_string() })),
                    )
                        .into_response(),
                ),
            }
        }
        _ => with_postgrest_cors(
            (
                StatusCode::METHOD_NOT_ALLOWED,
                Json(json!({ "message": "Unsupported method" })),
            )
                .into_response(),
        ),
    }
}

pub async fn run_lite_dataplane_from_env() -> Result<(), String> {
    let cfg = LiteDataplaneConfig::from_env()?;
    let mut pg_cfg = PoolConfig::new();
    pg_cfg.url = Some(cfg.database_url.clone());
    let pool = pg_cfg
        .create_pool(Some(Runtime::Tokio1), NoTls)
        .map_err(|e| format!("failed to build PostgreSQL pool: {e}"))?;

    let mut listen_active = false;
    if let Ok((client, mut connection)) = tokio_postgres::connect(&cfg.database_url, NoTls).await {
        listen_active = true;
        let state_pool = pool.clone();
        let schemas = cfg.exposed_schemas.clone();
        let state = Arc::new(LiteDataplaneState {
            config: cfg.clone(),
            pool: Some(pool.clone()),
            catalog: RwLock::new(SchemaCatalogCache::default()),
            listen_active,
        });
        reload_schema_catalog(&pool, &cfg.exposed_schemas, &state.catalog).await;

        let state_for_listen = state.clone();
        tokio::spawn(async move {
            while let Some(Ok(msg)) =
                futures_util::future::poll_fn(|cx| connection.poll_message(cx)).await
            {
                if matches!(msg, AsyncMessage::Notification(_)) {
                    reload_schema_catalog(&state_pool, &schemas, &state_for_listen.catalog).await;
                }
            }
        });
        let _ = client
            .batch_execute("LISTEN pgrst; LISTEN supacloud_schema_reload;")
            .await;

        return serve_lite_dataplane_router(&cfg, state).await;
    }

    let state = Arc::new(LiteDataplaneState {
        config: cfg.clone(),
        pool: Some(pool.clone()),
        catalog: RwLock::new(SchemaCatalogCache::default()),
        listen_active,
    });
    reload_schema_catalog(&pool, &cfg.exposed_schemas, &state.catalog).await;
    serve_lite_dataplane_router(&cfg, state).await
}

async fn serve_lite_dataplane_router(
    cfg: &LiteDataplaneConfig,
    state: Arc<LiteDataplaneState>,
) -> Result<(), String> {
    let addr: SocketAddr = format!("{}:{}", cfg.host, cfg.port)
        .parse()
        .map_err(|e| format!("invalid listen address: {e}"))?;
    let listener = tokio::net::TcpListener::bind(addr)
        .await
        .map_err(|e| format!("failed to bind {addr}: {e}"))?;
    tracing::info!(
        %addr,
        project_ref = %cfg.project_ref,
        "supacloud-dataplane listening"
    );
    axum::serve(listener, build_lite_dataplane_router(state))
        .with_graceful_shutdown(supacloud_runtime_core::shutdown_signal())
        .await
        .map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;
    use jsonwebtoken::{encode, EncodingKey, Header};

    #[test]
    fn verifies_allowed_rls_roles_rejects_superuser_and_parses_postgrest_filters() {
        let secret = "lite-dataplane-jwt-secret-with-32-chars";
        let mut hdrs = HeaderMap::new();
        // No header defaults to anon
        let anon = verify_dataplane_request_jwt(&hdrs, secret).unwrap();
        assert_eq!(anon.role, "anon");

        // Forged postgres superuser role inside validly signed JWT must be rejected!
        let bad_jwt = encode(
            &Header::new(Algorithm::HS256),
            &json!({ "role": "postgres", "exp": 4_102_444_800_u64 }),
            &EncodingKey::from_secret(secret.as_bytes()).unwrap(),
        )
        .unwrap();
        hdrs.insert(
            "authorization",
            HeaderValue::from_str(&format!("Bearer {bad_jwt}")).unwrap(),
        );
        assert!(verify_dataplane_request_jwt(&hdrs, secret).is_err());

        // Authenticated role succeeds
        let ok_jwt = encode(
            &Header::new(Algorithm::HS256),
            &json!({ "role": "authenticated", "sub": "u-1", "exp": 4_102_444_800_u64 }),
            &EncodingKey::from_secret(secret.as_bytes()).unwrap(),
        )
        .unwrap();
        hdrs.insert(
            "authorization",
            HeaderValue::from_str(&format!("Bearer {ok_jwt}")).unwrap(),
        );
        assert_eq!(
            verify_dataplane_request_jwt(&hdrs, secret).unwrap().role,
            "authenticated"
        );

        assert_eq!(
            parse_postgrest_filter_expr("eq.paid"),
            Some(RestFilterOp::Eq("paid".to_owned()))
        );
        assert_eq!(
            parse_postgrest_filter_expr("is.null"),
            Some(RestFilterOp::IsNull(true))
        );
    }

    #[test]
    fn rejects_unknown_columns_and_malformed_filters_instead_of_widening_deletes() {
        let cols: BTreeSet<String> = ["id".to_owned(), "status".to_owned()].into_iter().collect();

        let parsed = parse_postgrest_query(
            Some("status=eq.paid&limit=10&select=id"),
            &cols,
            Some(100),
            false,
        )
        .unwrap();
        assert_eq!(parsed.where_clauses, vec!["\"status\"::text = $1"]);
        assert_eq!(parsed.bind_values, vec!["paid"]);
        assert_eq!(parsed.limit, Some(10));

        // Unsupported operator must fail rather than dropping the clause.
        assert!(parse_postgrest_query(Some("status=like.p%25"), &cols, None, false).is_err());
        // Unknown filter column must fail rather than being ignored.
        assert!(parse_postgrest_query(Some("bogus=eq.1"), &cols, None, false).is_err());
        // Mutation-only parameters are accepted on POST (validated against known columns)
        // but still rejected on reads/deletes.
        assert!(parse_postgrest_query(Some("columns=id,status"), &cols, None, false).is_err());
        assert!(parse_postgrest_query(Some("columns=id,status"), &cols, None, true).is_ok());
        assert!(parse_postgrest_query(Some("columns=id,bogus"), &cols, None, true).is_err());
        let quoted =
            parse_postgrest_query(Some("columns=%22id%22%2C%22status%22"), &cols, None, true)
                .unwrap();
        assert_eq!(
            quoted.insert_columns,
            Some(vec!["id".to_owned(), "status".to_owned()])
        );
        // Upsert semantics are not implemented; reject instead of downgrading to a plain insert.
        assert!(parse_postgrest_query(Some("on_conflict=id"), &cols, None, true).is_err());
        assert_eq!(
            parse_pg_column_list("\"status \"").unwrap(),
            vec!["status ".to_owned()]
        );
        assert!(parse_pg_column_list("").is_err());
        let mut headers = HeaderMap::new();
        headers.append("prefer", HeaderValue::from_static("return=representation"));
        assert!(unsupported_insert_preference(&headers).is_none());
        headers.append(
            "prefer",
            HeaderValue::from_static("resolution=merge-duplicates;foo=bar"),
        );
        assert_eq!(
            unsupported_insert_preference(&headers).as_deref(),
            Some("resolution=merge-duplicates")
        );
        let mut missing = HeaderMap::new();
        missing.append("prefer", HeaderValue::from_static("missing=default"));
        assert_eq!(
            unsupported_insert_preference(&missing).as_deref(),
            Some("missing=default")
        );
        let mut quoted_param = HeaderMap::new();
        quoted_param.append(
            "prefer",
            HeaderValue::from_static("return=representation;note=\"id,missing=default;ok\""),
        );
        assert!(unsupported_insert_preference(&quoted_param).is_none());
        // Default (no filter) still works for a deliberately unfiltered request.
        assert_eq!(
            parse_postgrest_query(None, &cols, None, false).unwrap(),
            ParsedPostgrestQuery::default()
        );
    }
}

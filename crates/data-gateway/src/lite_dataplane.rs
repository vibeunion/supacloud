//! Pure-Rust Single-Project PostgreSQL 18+ RLS Data Plane (`supacloud-dataplane`).
//!
//! Serves a PostgREST-compatible subset for native PostgreSQL deployments: binds
//! `DATA_PLANE_HOST:DATA_PLANE_PORT`, verifies project HS256 JWTs (`anon`,
//! `authenticated`, `service_role`), enforces transactional `set_config('role', ...)` +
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
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine as _;
use deadpool_postgres::{Config as PoolConfig, Pool, Runtime};
use parking_lot::RwLock;
use ring::hmac;
use serde::{Deserialize, Serialize};
use serde_json::json;
use std::borrow::Cow;
use std::collections::{BTreeSet, HashMap};
use std::net::SocketAddr;
use std::sync::Arc;
use std::time::{SystemTime, UNIX_EPOCH};
use tokio_postgres::{AsyncMessage, NoTls};

pub const LITE_DATAPLANE_VERSION: &str = "0.59.0-rust";
const JWT_EXP_LEEWAY_SECS: i64 = 60;
const INIT_RLS_SESSION_SQL: &str =
    "SELECT set_config('role', $1, true), set_config('request.jwt.claims', $2, true)";

#[derive(Copy, Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub enum DataplaneRole {
    #[serde(rename = "anon")]
    Anon,
    #[serde(rename = "authenticated")]
    Authenticated,
    #[serde(rename = "service_role")]
    ServiceRole,
}

impl DataplaneRole {
    #[inline]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Anon => "anon",
            Self::Authenticated => "authenticated",
            Self::ServiceRole => "service_role",
        }
    }

    #[inline]
    pub fn parse_claim(raw: &str) -> Result<Self, String> {
        match raw {
            "anon" => Ok(Self::Anon),
            "authenticated" => Ok(Self::Authenticated),
            "service_role" => Ok(Self::ServiceRole),
            other => Err(format!("disallowed PostgreSQL role '{other}' in JWT")),
        }
    }
}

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

/// Pre-indexed, immutable table metadata shared via `Arc` across concurrent requests
/// so hot-path lookups perform zero `String` allocations and zero `BTreeSet` clones.
#[derive(Debug, Clone)]
pub struct TableCatalogEntry {
    /// Pre-quoted `"\"schema\".\"table\""` SQL identifier.
    pub fq_sql_ident: Box<str>,
    /// Raw column name -> pre-quoted `"\"column\""` SQL identifier.
    pub quoted_columns: HashMap<Box<str>, Box<str>>,
}

impl TableCatalogEntry {
    pub fn new(schema: &str, table: &str, columns: impl IntoIterator<Item = String>) -> Self {
        let fq_sql_ident =
            format!("{}.{}", quote_ident(schema), quote_ident(table)).into_boxed_str();
        let quoted_columns = columns
            .into_iter()
            .map(|c| {
                let quoted = quote_ident(&c).into_boxed_str();
                (c.into_boxed_str(), quoted)
            })
            .collect();
        Self {
            fq_sql_ident,
            quoted_columns,
        }
    }
}

/// Zero-allocation `&str` column lookup trait implemented for both `TableCatalogEntry`
/// (returning borrowed pre-quoted identifiers) and `BTreeSet<String>` (test/standalone helper).
pub trait ColumnCatalogLookup {
    fn has_column(&self, column: &str) -> bool;
    fn quoted_column(&self, column: &str) -> Option<Cow<'_, str>>;
}

impl ColumnCatalogLookup for TableCatalogEntry {
    #[inline]
    fn has_column(&self, column: &str) -> bool {
        self.quoted_columns.contains_key(column)
    }

    #[inline]
    fn quoted_column(&self, column: &str) -> Option<Cow<'_, str>> {
        self.quoted_columns
            .get(column)
            .map(|q| Cow::Borrowed(q.as_ref()))
    }
}

impl ColumnCatalogLookup for BTreeSet<String> {
    #[inline]
    fn has_column(&self, column: &str) -> bool {
        self.contains(column)
    }

    #[inline]
    fn quoted_column(&self, column: &str) -> Option<Cow<'_, str>> {
        if self.contains(column) {
            Some(Cow::Owned(quote_ident(column)))
        } else {
            None
        }
    }
}

#[derive(Debug, Clone, Default)]
pub struct SchemaCatalogCache {
    /// Two-level `schema -> table -> Arc<TableCatalogEntry>` map queried with borrowed `&str`.
    pub tables: HashMap<Box<str>, HashMap<Box<str>, Arc<TableCatalogEntry>>>,
    pub table_count: usize,
    pub reload_generations: u64,
}

impl SchemaCatalogCache {
    #[inline]
    pub fn lookup(&self, schema: &str, table: &str) -> Option<Arc<TableCatalogEntry>> {
        self.tables
            .get(schema)
            .and_then(|by_table| by_table.get(table))
            .cloned()
    }
}

pub struct LiteDataplaneState {
    pub config: LiteDataplaneConfig,
    pub jwt_hmac_key: hmac::Key,
    pub pool: Option<Pool>,
    pub catalog: RwLock<SchemaCatalogCache>,
    pub listen_active: bool,
}

impl LiteDataplaneState {
    pub fn new(config: LiteDataplaneConfig, pool: Option<Pool>, listen_active: bool) -> Self {
        let jwt_hmac_key = hmac::Key::new(hmac::HMAC_SHA256, config.jwt_secret.as_bytes());
        Self {
            config,
            jwt_hmac_key,
            pool,
            catalog: RwLock::new(SchemaCatalogCache::default()),
            listen_active,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct VerifiedDataplanePrincipal {
    pub pg_role: DataplaneRole,
    pub role: Cow<'static, str>,
    pub claims_json: Cow<'static, str>,
}

#[derive(Deserialize)]
struct MinimalJwtHeader<'a> {
    #[serde(borrow)]
    alg: &'a str,
}

#[derive(Deserialize)]
struct MinimalJwtClaims<'a> {
    #[serde(borrow)]
    role: Option<&'a str>,
    exp: Option<i64>,
    nbf: Option<i64>,
}

fn extract_bearer_or_apikey(headers: &HeaderMap) -> Option<&str> {
    headers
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
        })
        .filter(|s| !s.is_empty())
}

/// Fast zero-DOM HS256 JWT verifier backed by a precomputed `ring::hmac::Key`.
/// Avoids rebuilding `DecodingKey`, avoids allocating a `serde_json::Value` DOM tree,
/// and avoids re-serializing claims back into JSON on every request.
pub fn verify_dataplane_request_jwt_with_key(
    headers: &HeaderMap,
    hmac_key: &hmac::Key,
) -> Result<VerifiedDataplanePrincipal, String> {
    let Some(raw) = extract_bearer_or_apikey(headers) else {
        return Ok(VerifiedDataplanePrincipal {
            pg_role: DataplaneRole::Anon,
            role: Cow::Borrowed(DataplaneRole::Anon.as_str()),
            claims_json: Cow::Borrowed("{\"role\":\"anon\"}"),
        });
    };

    let mut segments = raw.split('.');
    let (Some(header_b64), Some(payload_b64), Some(sig_b64), None) = (
        segments.next(),
        segments.next(),
        segments.next(),
        segments.next(),
    ) else {
        return Err("JWT verification failed: malformed token format".to_owned());
    };

    let mut header_buf = [0u8; 512];
    let header_len = URL_SAFE_NO_PAD
        .decode_slice(header_b64, &mut header_buf)
        .map_err(|_| "JWT verification failed: invalid header base64".to_owned())?;
    let parsed_header: MinimalJwtHeader<'_> = serde_json::from_slice(&header_buf[..header_len])
        .map_err(|_| "JWT verification failed: invalid header JSON".to_owned())?;
    if parsed_header.alg != "HS256" {
        return Err(format!(
            "JWT verification failed: unsupported algorithm '{}'",
            parsed_header.alg
        ));
    }

    let mut sig_buf = [0u8; 64];
    let sig_len = URL_SAFE_NO_PAD
        .decode_slice(sig_b64, &mut sig_buf)
        .map_err(|_| "JWT verification failed: invalid signature base64".to_owned())?;
    let signing_input_len = header_b64.len() + 1 + payload_b64.len();
    hmac::verify(
        hmac_key,
        &raw.as_bytes()[..signing_input_len],
        &sig_buf[..sig_len],
    )
    .map_err(|_| "JWT verification failed: invalid signature".to_owned())?;

    let payload_bytes = URL_SAFE_NO_PAD
        .decode(payload_b64)
        .map_err(|_| "JWT verification failed: invalid payload base64".to_owned())?;
    let payload_json = String::from_utf8(payload_bytes)
        .map_err(|_| "JWT verification failed: payload is not valid UTF-8".to_owned())?;

    let now_secs = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0);

    let pg_role = {
        let minimal: MinimalJwtClaims<'_> = serde_json::from_str(&payload_json)
            .map_err(|e| format!("JWT verification failed: invalid claims JSON ({e})"))?;
        let Some(exp) = minimal.exp else {
            return Err("JWT verification failed: missing required 'exp' claim".to_owned());
        };
        if now_secs > exp.saturating_add(JWT_EXP_LEEWAY_SECS) {
            return Err("JWT verification failed: ExpiredSignature".to_owned());
        }
        if let Some(nbf) = minimal.nbf {
            if now_secs.saturating_add(JWT_EXP_LEEWAY_SECS) < nbf {
                return Err("JWT verification failed: ImmatureSignature".to_owned());
            }
        }
        DataplaneRole::parse_claim(minimal.role.unwrap_or("anon"))?
    };

    Ok(VerifiedDataplanePrincipal {
        pg_role,
        role: Cow::Borrowed(pg_role.as_str()),
        claims_json: Cow::Owned(payload_json),
    })
}

pub fn verify_dataplane_request_jwt(
    headers: &HeaderMap,
    jwt_secret: &str,
) -> Result<VerifiedDataplanePrincipal, String> {
    let key = hmac::Key::new(hmac::HMAC_SHA256, jwt_secret.as_bytes());
    verify_dataplane_request_jwt_with_key(headers, &key)
}

fn quote_ident(s: &str) -> String {
    if !s.contains('"') {
        let mut out = String::with_capacity(s.len() + 2);
        out.push('"');
        out.push_str(s);
        out.push('"');
        return out;
    }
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

/// Compiles query-string filters into parameterized SQL fragments using pre-quoted column metadata.
///
/// Any unrecognized query parameter (including an unknown column or a filter
/// expression we cannot compile) is rejected instead of silently dropped, so a
/// `DELETE` can never widen beyond the caller's request.
pub fn parse_postgrest_query<C: ColumnCatalogLookup>(
    query: Option<&str>,
    valid_cols: &C,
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
                    if !valid_cols.has_column(column) {
                        return Err(format!("unknown column '{column}' in 'columns'"));
                    }
                }
                parsed.insert_columns = Some(columns);
            }
            col => {
                let Some(q_col) = valid_cols.quoted_column(col) else {
                    return Err(format!("unknown filter column '{col}'"));
                };
                let op = parse_postgrest_filter_expr(v).ok_or_else(|| {
                    format!("unsupported filter expression for column '{col}': '{v}'")
                })?;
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
                "cachedTables": cat.table_count,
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
    let mut grouped: HashMap<String, HashMap<String, Vec<String>>> = HashMap::new();
    for row in rows {
        let s: String = row.get(0);
        let t: String = row.get(1);
        let c: String = row.get(2);
        grouped.entry(s).or_default().entry(t).or_default().push(c);
    }

    let mut table_count = 0usize;
    let tables: HashMap<Box<str>, HashMap<Box<str>, Arc<TableCatalogEntry>>> = grouped
        .into_iter()
        .map(|(schema, by_table)| {
            let entries: HashMap<Box<str>, Arc<TableCatalogEntry>> = by_table
                .into_iter()
                .map(|(table, cols)| {
                    table_count += 1;
                    let entry = Arc::new(TableCatalogEntry::new(&schema, &table, cols));
                    (table.into_boxed_str(), entry)
                })
                .collect();
            (schema.into_boxed_str(), entries)
        })
        .collect();

    let mut guard = cache.write();
    guard.tables = tables;
    guard.table_count = table_count;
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

    let principal = match verify_dataplane_request_jwt_with_key(&headers, &state.jwt_hmac_key) {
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
    let schema: &str = headers
        .get(profile_header)
        .and_then(|v| v.to_str().ok())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| state.config.exposed_schemas[0].as_str());

    if !state.config.exposed_schemas.iter().any(|s| s == schema) {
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

    // Zero-allocation `&str` table lookup returning `Arc<TableCatalogEntry>` (single atomic increment).
    let Some(table_entry) = state.catalog.read().lookup(schema, &table) else {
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

    let parsed = match parse_postgrest_query(
        uri.query(),
        table_entry.as_ref(),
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

    // Pre-fetch cached statement on pooled connection before opening transaction, then execute in 1 round-trip.
    let init_stmt = match conn.prepare_cached(INIT_RLS_SESSION_SQL).await {
        Ok(s) => s,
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

    let role_str = principal.pg_role.as_str();
    let claims_str = principal.claims_json.as_ref();
    if let Err(e) = tx.execute(&init_stmt, &[&role_str, &claims_str]).await {
        return with_postgrest_cors(
            (
                StatusCode::FORBIDDEN,
                Json(json!({ "message": format!("RLS session initialization failed: {e}") })),
            )
                .into_response(),
        );
    }

    let fq_table = table_entry.fq_sql_ident.as_ref();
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
                Ok(s) if !s.trim().is_empty() => s,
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
                        .filter_map(|c| table_entry.quoted_columns.get(c.as_str()).map(AsRef::as_ref))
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

    if let Ok((client, mut connection)) = tokio_postgres::connect(&cfg.database_url, NoTls).await {
        let state_pool = pool.clone();
        let schemas = cfg.exposed_schemas.clone();
        let state = Arc::new(LiteDataplaneState::new(
            cfg.clone(),
            Some(pool.clone()),
            true,
        ));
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

    let state = Arc::new(LiteDataplaneState::new(
        cfg.clone(),
        Some(pool.clone()),
        false,
    ));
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
    use jsonwebtoken::{encode, Algorithm, EncodingKey, Header};

    #[test]
    fn verifies_allowed_rls_roles_rejects_superuser_and_expired_jwt_zero_dom() {
        let secret = "lite-dataplane-jwt-secret-with-32-chars";
        let precomputed_key = hmac::Key::new(hmac::HMAC_SHA256, secret.as_bytes());
        let mut hdrs = HeaderMap::new();

        // No header defaults to borrowed static anon without heap allocation
        let anon = verify_dataplane_request_jwt_with_key(&hdrs, &precomputed_key).unwrap();
        assert_eq!(anon.pg_role, DataplaneRole::Anon);
        assert_eq!(anon.role, "anon");
        assert!(matches!(anon.role, Cow::Borrowed("anon")));
        assert!(matches!(
            anon.claims_json,
            Cow::Borrowed("{\"role\":\"anon\"}")
        ));

        // Forged postgres superuser role inside validly signed JWT must be rejected
        let encoding_key = EncodingKey::from_secret(secret.as_bytes()).unwrap();
        let bad_jwt = encode(
            &Header::new(Algorithm::HS256),
            &json!({ "role": "postgres", "exp": 4_102_444_800_u64 }),
            &encoding_key,
        )
        .unwrap();
        hdrs.insert(
            "authorization",
            HeaderValue::from_str(&format!("Bearer {bad_jwt}")).unwrap(),
        );
        assert!(verify_dataplane_request_jwt_with_key(&hdrs, &precomputed_key).is_err());

        // Expired JWT must be rejected
        let expired_jwt = encode(
            &Header::new(Algorithm::HS256),
            &json!({ "role": "authenticated", "exp": 1_000_000_u64 }),
            &encoding_key,
        )
        .unwrap();
        hdrs.insert(
            "authorization",
            HeaderValue::from_str(&format!("Bearer {expired_jwt}")).unwrap(),
        );
        assert!(verify_dataplane_request_jwt_with_key(&hdrs, &precomputed_key).is_err());

        // Authenticated role succeeds and preserves raw claims JSON verbatim
        let ok_jwt = encode(
            &Header::new(Algorithm::HS256),
            &json!({ "role": "authenticated", "sub": "u-1", "exp": 4_102_444_800_u64 }),
            &encoding_key,
        )
        .unwrap();
        hdrs.insert(
            "authorization",
            HeaderValue::from_str(&format!("Bearer {ok_jwt}")).unwrap(),
        );
        let verified = verify_dataplane_request_jwt_with_key(&hdrs, &precomputed_key).unwrap();
        assert_eq!(verified.pg_role, DataplaneRole::Authenticated);
        assert_eq!(verified.role, "authenticated");
        let parsed_claims: serde_json::Value = serde_json::from_str(&verified.claims_json).unwrap();
        assert_eq!(parsed_claims["sub"], "u-1");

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
    fn rejects_unknown_columns_and_supports_zero_alloc_table_catalog_entry() {
        let entry = Arc::new(TableCatalogEntry::new(
            "public",
            "orders",
            vec!["id".to_owned(), "status".to_owned()],
        ));
        let mut cache = SchemaCatalogCache::default();
        let mut public_tables = HashMap::new();
        public_tables.insert("orders".to_owned().into_boxed_str(), entry.clone());
        cache
            .tables
            .insert("public".to_owned().into_boxed_str(), public_tables);
        cache.table_count = 1;

        let looked_up = cache
            .lookup("public", "orders")
            .expect("orders should resolve by &str");
        assert_eq!(looked_up.fq_sql_ident.as_ref(), "\"public\".\"orders\"");
        assert!(cache.lookup("public", "missing").is_none());

        let parsed = parse_postgrest_query(
            Some("status=eq.paid&limit=10&select=id"),
            looked_up.as_ref(),
            Some(100),
            false,
        )
        .unwrap();
        assert_eq!(parsed.where_clauses, vec!["\"status\"::text = $1"]);
        assert_eq!(parsed.bind_values, vec!["paid"]);
        assert_eq!(parsed.limit, Some(10));

        // Unsupported operator must fail rather than dropping the clause.
        assert!(
            parse_postgrest_query(Some("status=like.p%25"), looked_up.as_ref(), None, false)
                .is_err()
        );
        // Unknown filter column must fail rather than being ignored.
        assert!(
            parse_postgrest_query(Some("bogus=eq.1"), looked_up.as_ref(), None, false).is_err()
        );
        // Mutation-only parameters are accepted on POST (validated against known columns)
        // but still rejected on reads/deletes.
        assert!(
            parse_postgrest_query(Some("columns=id,status"), looked_up.as_ref(), None, false)
                .is_err()
        );
        assert!(
            parse_postgrest_query(Some("columns=id,status"), looked_up.as_ref(), None, true)
                .is_ok()
        );
        assert!(
            parse_postgrest_query(Some("columns=id,bogus"), looked_up.as_ref(), None, true)
                .is_err()
        );
        let quoted = parse_postgrest_query(
            Some("columns=%22id%22%2C%22status%22"),
            looked_up.as_ref(),
            None,
            true,
        )
        .unwrap();
        assert_eq!(
            quoted.insert_columns,
            Some(vec!["id".to_owned(), "status".to_owned()])
        );
        // Upsert semantics are not implemented; reject instead of downgrading to a plain insert.
        assert!(
            parse_postgrest_query(Some("on_conflict=id"), looked_up.as_ref(), None, true).is_err()
        );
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
        assert_eq!(
            parse_postgrest_query(None, looked_up.as_ref(), None, false).unwrap(),
            ParsedPostgrestQuery::default()
        );
    }
}

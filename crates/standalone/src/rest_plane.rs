//! Unified `/rest/v1/*` and `/graphql/v1` Data API plane for `supacloud-standalone`.
//!
//! 1. Primary path: supervises `postrust` (`v6.0.0+supacloud.1`) against the PostgreSQL UDS/TCP DSN,
//!    translates `sb_publishable_*` / `sb_secret_*` opaque keys into signed role JWTs, rewrites
//!    upstream `Link` pagination headers to the public `/rest/v1` origin, governs GraphQL depth /
//!    introspection, and routes `/graphql/v1` to Postrust's `/v1/graphql` endpoint with 100% parity.
//! 2. Zero-sidecar built-in path: when `postrust` is not bundled/present, executes transactional
//!    `SET LOCAL ROLE` + `request.jwt.claims` RLS CRUD (`GET`, `HEAD`, `POST` with `on_conflict`,
//!    `PATCH`, `DELETE`, `POST /rest/v1/rpc/{fn}`) with foreign-key relation embedding
//!    (`select=*,rel(*)`), `.single()` (`application/vnd.pgrst.object+json`), `Prefer: count=exact`,
//!    `Prefer: return=minimal`, `not.*`, `cs.`/`cd.`/`ov.`, `in.(...)`, and `or=(...)`.

use crate::project_state::{
    extract_raw_token_from_headers_or_query, resolve_standalone_credential, ProjectSecrets,
    ResolvedStandaloneCredential,
};
use axum::body::{Body, Bytes};
use axum::extract::{Path, Request, State};
use axum::http::{HeaderMap, HeaderName, HeaderValue, Method, StatusCode, Uri};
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
use supacloud_dataplane_core::auth_kernel::is_opaque_api_key;
use supacloud_dataplane_core::postrust_guard::{
    is_blocked_postrust_path, normalize_postrust_columns_query, should_reject_anon_openapi_root,
};
use supacloud_runtime_core::proxy_stream::{
    append_upstream_response_headers, sanitize_proxy_request_headers,
};

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ForeignKeyRelation {
    pub local_table: String,
    pub local_col: String,
    pub target_table: String,
    pub target_col: String,
    pub is_many_to_one: bool,
}

#[derive(Debug, Clone, Default)]
pub struct RestCatalogCache {
    pub tables: BTreeMap<(String, String), BTreeSet<String>>,
    pub column_types: BTreeMap<(String, String, String), String>,
    pub relations: BTreeMap<(String, String), Vec<ForeignKeyRelation>>,
    pub fn_arg_types: BTreeMap<(String, String, String), (String, String)>,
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
    pub secrets: ProjectSecrets,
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
        .env("PGRST_COMPAT_MODE", "true")
        .env("PGRST_OPENAPI_ROOT", "true")
        .env("PGRST_DB_CHANNEL_ENABLED", "true")
        .env("PGRST_DB_CHANNEL", "pgrst")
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
            "SELECT table_schema, table_name, column_name, udt_name
             FROM information_schema.columns
             WHERE table_schema = ANY($1)",
            &[&schemas],
        )
        .await
        .map_err(|e| e.to_string())?;
    let mut tables: BTreeMap<(String, String), BTreeSet<String>> = BTreeMap::new();
    let mut column_types: BTreeMap<(String, String, String), String> = BTreeMap::new();
    for row in rows {
        let s: String = row.get(0);
        let t: String = row.get(1);
        let c: String = row.get(2);
        let udt: String = row.get(3);
        column_types.insert((s.clone(), t.clone(), c.clone()), udt);
        tables.entry((s, t)).or_default().insert(c);
    }

    let fk_rows = client
        .query(
            "SELECT tc.table_schema,
                    tc.table_name,
                    kcu.column_name,
                    ccu.table_name AS foreign_table_name,
                    ccu.column_name AS foreign_column_name
             FROM information_schema.table_constraints AS tc
             JOIN information_schema.key_column_usage AS kcu
               ON tc.constraint_name = kcu.constraint_name
              AND tc.table_schema = kcu.table_schema
             JOIN information_schema.constraint_column_usage AS ccu
               ON ccu.constraint_name = tc.constraint_name
              AND ccu.table_schema = tc.table_schema
             WHERE tc.constraint_type = 'FOREIGN KEY'
               AND tc.table_schema = ANY($1)",
            &[&schemas],
        )
        .await
        .unwrap_or_default();

    let mut relations: BTreeMap<(String, String), Vec<ForeignKeyRelation>> = BTreeMap::new();
    for r in fk_rows {
        let schema: String = r.get(0);
        let child_tbl: String = r.get(1);
        let child_col: String = r.get(2);
        let parent_tbl: String = r.get(3);
        let parent_col: String = r.get(4);

        relations
            .entry((schema.clone(), child_tbl.clone()))
            .or_default()
            .push(ForeignKeyRelation {
                local_table: child_tbl.clone(),
                local_col: child_col.clone(),
                target_table: parent_tbl.clone(),
                target_col: parent_col.clone(),
                is_many_to_one: true,
            });
        relations
            .entry((schema, parent_tbl.clone()))
            .or_default()
            .push(ForeignKeyRelation {
                local_table: parent_tbl,
                local_col: parent_col,
                target_table: child_tbl,
                target_col: child_col,
                is_many_to_one: false,
            });
    }

    let fn_arg_rows = client
        .query(
            "SELECT n.nspname, p.proname, arg.arg_name, tn.nspname AS type_schema, t.typname
             FROM pg_proc p
             JOIN pg_namespace n ON n.oid = p.pronamespace
             CROSS JOIN LATERAL unnest(p.proargnames, p.proargtypes::oid[]) AS arg(arg_name, arg_oid)
             JOIN pg_type t ON t.oid = arg.arg_oid
             JOIN pg_namespace tn ON tn.oid = t.typnamespace
             WHERE n.nspname = ANY($1)
               AND p.prokind = 'f'
               AND arg.arg_name IS NOT NULL
               AND arg.arg_name <> ''",
            &[&schemas],
        )
        .await
        .unwrap_or_default();
    let mut fn_arg_types: BTreeMap<(String, String, String), (String, String)> = BTreeMap::new();
    for r in fn_arg_rows {
        let schema: String = r.get(0);
        let proname: String = r.get(1);
        let arg_name: String = r.get(2);
        let type_schema: String = r.get(3);
        let typname: String = r.get(4);
        fn_arg_types.insert((schema, proname, arg_name), (type_schema, typname));
    }

    let _ = client.batch_execute("NOTIFY pgrst, 'reload schema'").await;

    let count = tables.len();
    let mut guard = catalog.write();
    guard.tables = tables;
    guard.column_types = column_types;
    guard.relations = relations;
    guard.fn_arg_types = fn_arg_types;
    guard.generation += 1;
    Ok(count)
}

fn quote_ident(s: &str) -> String {
    debug_assert!(
        !s.contains('\0'),
        "PostgreSQL identifier must not contain NUL"
    );
    let sanitized = s.replace('\0', "");
    sqlparser::ast::Ident::with_quote('"', sanitized).to_string()
}

fn verify_rest_principal(
    headers: &HeaderMap,
    query: Option<&str>,
    secrets: &ProjectSecrets,
) -> Result<ResolvedStandaloneCredential, String> {
    let raw = extract_raw_token_from_headers_or_query(headers, query);
    resolve_standalone_credential(raw.as_deref(), secrets)
}

pub fn rest_cors_layer() -> tower_http::cors::CorsLayer {
    use axum::http::header::{ACCEPT, AUTHORIZATION, CONTENT_TYPE, ETAG, LINK, RANGE};
    use axum::http::HeaderName;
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
            HeaderName::from_static("prefer"),
            ACCEPT,
            HeaderName::from_static("accept-profile"),
            HeaderName::from_static("content-profile"),
            RANGE,
            HeaderName::from_static("x-client-info"),
            HeaderName::from_static("x-supabase-api-version"),
        ])
        .expose_headers([
            HeaderName::from_static("content-range"),
            HeaderName::from_static("range-unit"),
            HeaderName::from_static("content-profile"),
            ETAG,
            LINK,
            HeaderName::from_static("preference-applied"),
            HeaderName::from_static("x-supabase-api-version"),
        ])
}

fn with_cors(mut resp: Response) -> Response {
    let h = resp.headers_mut();
    h.entry("access-control-allow-origin")
        .or_insert_with(|| HeaderValue::from_static("*"));
    h.entry("access-control-allow-methods").or_insert_with(|| {
        HeaderValue::from_static("GET, POST, PUT, PATCH, DELETE, OPTIONS, HEAD")
    });
    h.entry("access-control-allow-headers").or_insert_with(|| {
        HeaderValue::from_static(
            "authorization, apikey, content-type, prefer, accept, accept-profile, content-profile, range, x-client-info, x-supabase-api-version",
        )
    });
    h.entry("access-control-expose-headers").or_insert_with(|| {
        HeaderValue::from_static(
            "content-range, range-unit, content-profile, etag, link, preference-applied, x-supabase-api-version",
        )
    });
    h.entry("x-supabase-api-version")
        .or_insert_with(|| HeaderValue::from_static("2024-01-01"));
    resp
}

pub fn rewrite_postrust_link_header(raw_link: &str, link_origin: &str) -> String {
    supacloud_dataplane_core::postrust_guard::rewrite_postrust_link_header(raw_link, link_origin)
}

fn derive_public_rest_origin(headers: &HeaderMap) -> Option<String> {
    let host = headers
        .get("x-forwarded-host")
        .or_else(|| headers.get(axum::http::header::HOST))
        .and_then(|v| v.to_str().ok())
        .map(str::trim)
        .filter(|s| !s.is_empty())?;
    let proto = headers
        .get("x-forwarded-proto")
        .and_then(|v| v.to_str().ok())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("http");
    Some(format!("{proto}://{host}/rest/v1"))
}

fn govern_graphql_http(
    method: &Method,
    headers: &HeaderMap,
    query: Option<&str>,
    raw_body: &[u8],
) -> Result<(), Response> {
    let disable_intro = std::env::var("SUPACLOUD_GRAPHQL_DISABLE_INTROSPECTION")
        .ok()
        .is_some_and(|v| matches!(v.trim().to_ascii_lowercase().as_str(), "1" | "true" | "yes"));
    let max_depth = std::env::var("SUPACLOUD_GRAPHQL_MAX_DEPTH")
        .ok()
        .and_then(|v| v.trim().parse::<usize>().ok())
        .filter(|n| *n > 0)
        .unwrap_or(15);
    let ct = headers
        .get(axum::http::header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok());
    supacloud_dataplane_core::postrust_guard::govern_graphql_request(
        method.as_str(),
        ct,
        query,
        raw_body,
        disable_intro,
        max_depth,
    )
    .map_err(|msg| {
        with_cors(
            (
                StatusCode::BAD_REQUEST,
                Json(json!({ "errors": [{ "message": msg }] })),
            )
                .into_response(),
        )
    })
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

fn split_top_level_commas(raw: &str) -> Vec<&str> {
    let mut out = Vec::new();
    let mut depth = 0i32;
    let mut start = 0usize;
    for (idx, ch) in raw.char_indices() {
        match ch {
            '(' => depth += 1,
            ')' => depth = (depth - 1).max(0),
            ',' if depth == 0 => {
                out.push(&raw[start..idx]);
                start = idx + 1;
            }
            _ => {}
        }
    }
    out.push(&raw[start..]);
    out
}

fn compile_select_list(
    raw: &str,
    schema: &str,
    base_table: &str,
    valid_cols: &BTreeSet<String>,
    catalog: &RestCatalogCache,
) -> Result<String, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed == "*" {
        return Ok(format!("{}.*", quote_ident(base_table)));
    }
    let rels = catalog
        .relations
        .get(&(schema.to_owned(), base_table.to_owned()));
    let mut exprs = Vec::new();

    for part in split_top_level_commas(trimmed) {
        let token = part.trim();
        if token.is_empty() {
            continue;
        }
        if token == "*" {
            exprs.push(format!("{}.*", quote_ident(base_table)));
            continue;
        }
        if let Some(open_paren) = token.find('(') {
            if token.ends_with(')') {
                let head = token[..open_paren].trim();
                let inner = token[open_paren + 1..token.len() - 1].trim();
                let head_no_bang = head.split('!').next().unwrap_or(head).trim();
                let (alias, target_tbl) = match head_no_bang.split_once(':') {
                    Some((a, t)) => (a.trim(), t.trim()),
                    None => (head_no_bang, head_no_bang),
                };
                let Some(fk) =
                    rels.and_then(|list| list.iter().find(|r| r.target_table == target_tbl))
                else {
                    return Err(format!(
                        "unknown embedded relation '{target_tbl}' on '{schema}.{base_table}'"
                    ));
                };
                let Some(target_cols) = catalog
                    .tables
                    .get(&(schema.to_owned(), target_tbl.to_owned()))
                else {
                    return Err(format!("unknown target table '{target_tbl}'"));
                };
                let sub_cols = if inner.is_empty() || inner == "*" {
                    "_rel.*".to_owned()
                } else {
                    let mut sc = Vec::new();
                    for c in inner.split(',').map(str::trim).filter(|s| !s.is_empty()) {
                        if !target_cols.contains(c) {
                            return Err(format!("unknown embedded column '{target_tbl}.{c}'"));
                        }
                        sc.push(format!("_rel.{}", quote_ident(c)));
                    }
                    sc.join(", ")
                };
                let fq_target = format!("{}.{}", quote_ident(schema), quote_ident(target_tbl));
                let join_pred = format!(
                    "_rel.{} = {}.{}",
                    quote_ident(&fk.target_col),
                    quote_ident(base_table),
                    quote_ident(&fk.local_col)
                );
                let sub_sql = if fk.is_many_to_one {
                    format!(
                        "(SELECT row_to_json(_sub) FROM (SELECT {sub_cols} FROM {fq_target} _rel WHERE {join_pred} LIMIT 1) _sub) AS {}",
                        quote_ident(alias)
                    )
                } else {
                    format!(
                        "COALESCE((SELECT json_agg(row_to_json(_sub)) FROM (SELECT {sub_cols} FROM {fq_target} _rel WHERE {join_pred}) _sub), '[]'::json) AS {}",
                        quote_ident(alias)
                    )
                };
                exprs.push(sub_sql);
                continue;
            }
        }

        let clean = token.trim_matches('"');
        let (alias_opt, col) = match clean.split_once(':') {
            Some((a, c)) => (Some(a.trim()), c.trim()),
            None => (None, clean),
        };
        if !valid_cols.contains(col) {
            return Err(format!("unknown select column '{col}'"));
        }
        match alias_opt {
            Some(a) if !a.is_empty() => exprs.push(format!(
                "{}.{} AS {}",
                quote_ident(base_table),
                quote_ident(col),
                quote_ident(a)
            )),
            _ => exprs.push(format!("{}.{}", quote_ident(base_table), quote_ident(col))),
        }
    }
    Ok(exprs.join(", "))
}

fn compile_order_clause(raw: &str, valid_cols: &BTreeSet<String>) -> Result<String, String> {
    let mut items = Vec::new();
    for item in raw.split(',') {
        let parts: Vec<&str> = item.trim().split('.').collect();
        let Some(&col) = parts.first() else { continue };
        if col.is_empty() {
            continue;
        }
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

fn pg_filter_cast_for_udt(udt_name: &str) -> Option<&'static str> {
    match udt_name {
        "int2" => Some("smallint"),
        "int4" => Some("integer"),
        "int8" => Some("bigint"),
        "float4" => Some("real"),
        "float8" => Some("double precision"),
        "numeric" => Some("numeric"),
        "money" => Some("money"),
        "bool" => Some("boolean"),
        "uuid" => Some("uuid"),
        "date" => Some("date"),
        "time" => Some("time"),
        "timetz" => Some("timetz"),
        "timestamp" => Some("timestamp"),
        "timestamptz" => Some("timestamptz"),
        "interval" => Some("interval"),
        "oid" => Some("oid"),
        _ => None,
    }
}

fn lookup_column_udt<'a>(
    catalog: &'a RestCatalogCache,
    schema: &str,
    table: &str,
    col: &str,
) -> Option<&'a str> {
    catalog
        .column_types
        .get(&(schema.to_owned(), table.to_owned(), col.to_owned()))
        .map(String::as_str)
}

fn compile_single_filter_predicate(
    col: &str,
    col_udt: Option<&str>,
    expr: &str,
    binds: &mut Vec<String>,
) -> Result<String, String> {
    let qc = quote_ident(col);
    if let Some(negated) = expr.strip_prefix("not.") {
        let inner = compile_single_filter_predicate(col, col_udt, negated, binds)?;
        return Ok(format!("NOT ({inner})"));
    }
    if expr.eq_ignore_ascii_case("is.null") {
        return Ok(format!("{qc} IS NULL"));
    }
    if expr.eq_ignore_ascii_case("is.true") {
        return Ok(format!("{qc}::boolean IS TRUE"));
    }
    if expr.eq_ignore_ascii_case("is.false") {
        return Ok(format!("{qc}::boolean IS FALSE"));
    }
    if let Some((op_sql, val)) = expr
        .strip_prefix("like.")
        .map(|x| ("LIKE", x))
        .or_else(|| expr.strip_prefix("ilike.").map(|x| ("ILIKE", x)))
    {
        binds.push(val.to_owned());
        let idx = binds.len();
        return Ok(format!("{qc}::text {op_sql} ${idx}"));
    }
    if let Some((op_sql, val)) = expr
        .strip_prefix("eq.")
        .map(|x| ("=", x))
        .or_else(|| expr.strip_prefix("neq.").map(|x| ("<>", x)))
        .or_else(|| expr.strip_prefix("gt.").map(|x| (">", x)))
        .or_else(|| expr.strip_prefix("gte.").map(|x| (">=", x)))
        .or_else(|| expr.strip_prefix("lt.").map(|x| ("<", x)))
        .or_else(|| expr.strip_prefix("lte.").map(|x| ("<=", x)))
    {
        binds.push(val.to_owned());
        let idx = binds.len();
        if let Some(pg_ty) = col_udt.and_then(pg_filter_cast_for_udt) {
            return Ok(format!("{qc} {op_sql} (${idx}::text)::{pg_ty}"));
        }
        return Ok(format!("{qc}::text {op_sql} ${idx}"));
    }
    if let Some((arr_op, val)) = expr
        .strip_prefix("cs.")
        .map(|x| ("@>", x))
        .or_else(|| expr.strip_prefix("cd.").map(|x| ("<@", x)))
        .or_else(|| expr.strip_prefix("ov.").map(|x| ("&&", x)))
    {
        binds.push(val.to_owned());
        let idx = binds.len();
        return Ok(format!("{qc}::jsonb {arr_op} (${idx}::text)::jsonb"));
    }
    if let Some(list_raw) = expr.strip_prefix("in.(").and_then(|s| s.strip_suffix(')')) {
        let pg_ty = col_udt.and_then(pg_filter_cast_for_udt);
        let mut ph = Vec::new();
        for item in split_top_level_commas(list_raw) {
            let cleaned = item.trim().trim_matches('"');
            if cleaned.is_empty() && list_raw.trim().is_empty() {
                continue;
            }
            binds.push(cleaned.to_owned());
            let idx = binds.len();
            if let Some(ty) = pg_ty {
                ph.push(format!("(${idx}::text)::{ty}"));
            } else {
                ph.push(format!("${idx}"));
            }
        }
        if ph.is_empty() {
            return Ok("FALSE".to_owned());
        }
        if pg_ty.is_some() {
            return Ok(format!("{qc} IN ({})", ph.join(", ")));
        }
        return Ok(format!("{qc}::text IN ({})", ph.join(", ")));
    }
    Err(format!(
        "unsupported filter expression '{expr}' for '{col}'"
    ))
}

fn compile_logic_group(
    joiner: &str,
    raw: &str,
    schema: &str,
    table: &str,
    valid_cols: &BTreeSet<String>,
    catalog: &RestCatalogCache,
    binds: &mut Vec<String>,
) -> Result<String, String> {
    let inner = raw
        .trim()
        .strip_prefix('(')
        .and_then(|s| s.strip_suffix(')'))
        .ok_or_else(|| format!("malformed {joiner} filter group '{raw}'"))?;
    let mut parts = Vec::new();
    for item in split_top_level_commas(inner) {
        let item = item.trim();
        if item.is_empty() {
            continue;
        }
        if let Some(sub) = item.strip_prefix("and") {
            if sub.starts_with('(') {
                parts.push(compile_logic_group(
                    "AND", sub, schema, table, valid_cols, catalog, binds,
                )?);
                continue;
            }
        }
        if let Some(sub) = item.strip_prefix("or") {
            if sub.starts_with('(') {
                parts.push(compile_logic_group(
                    "OR", sub, schema, table, valid_cols, catalog, binds,
                )?);
                continue;
            }
        }
        let Some((col, rest)) = item.split_once('.') else {
            return Err(format!("invalid filter item '{item}'"));
        };
        if !valid_cols.contains(col) {
            return Err(format!("unknown filter column '{col}'"));
        }
        let col_udt = lookup_column_udt(catalog, schema, table, col);
        parts.push(compile_single_filter_predicate(col, col_udt, rest, binds)?);
    }
    if parts.is_empty() {
        Ok("TRUE".to_owned())
    } else {
        Ok(format!("({})", parts.join(&format!(" {joiner} "))))
    }
}

fn compile_rest_query(
    query: Option<&str>,
    schema: &str,
    table: &str,
    valid_cols: &BTreeSet<String>,
    catalog: &RestCatalogCache,
) -> Result<CompiledRestQuery, String> {
    let mut out = CompiledRestQuery {
        select_expr: format!("{}.*", quote_ident(table)),
        ..Default::default()
    };
    let Some(q) = query else { return Ok(out) };

    let mut seen_select = false;
    let mut seen_on_conflict = false;
    for (k_cow, v_cow) in url::form_urlencoded::parse(q.as_bytes()) {
        let k = k_cow.as_ref();
        let v = v_cow.as_ref();
        match k {
            "select" => {
                if !seen_select {
                    seen_select = true;
                    out.select_expr = compile_select_list(v, schema, table, valid_cols, catalog)?;
                }
            }
            "order" => out.order_sql = compile_order_clause(v, valid_cols)?,
            "limit" => {
                out.limit = Some(v.parse().map_err(|_| format!("invalid limit '{v}'"))?);
            }
            "offset" => {
                out.offset = Some(v.parse().map_err(|_| format!("invalid offset '{v}'"))?);
            }
            "on_conflict" => {
                if !seen_on_conflict {
                    seen_on_conflict = true;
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
            }
            "columns" | "apikey" => {}
            "or" => {
                out.where_clauses.push(compile_logic_group(
                    "OR",
                    v,
                    schema,
                    table,
                    valid_cols,
                    catalog,
                    &mut out.binds,
                )?);
            }
            "and" => {
                out.where_clauses.push(compile_logic_group(
                    "AND",
                    v,
                    schema,
                    table,
                    valid_cols,
                    catalog,
                    &mut out.binds,
                )?);
            }
            col if valid_cols.contains(col) => {
                let col_udt = lookup_column_udt(catalog, schema, table, col);
                let pred = compile_single_filter_predicate(col, col_udt, v, &mut out.binds)?;
                out.where_clauses.push(pred);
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

fn wants_single_object(headers: &HeaderMap) -> bool {
    headers
        .get(axum::http::header::ACCEPT)
        .and_then(|v| v.to_str().ok())
        .is_some_and(|s| s.contains("application/vnd.pgrst.object+json"))
}

fn validate_postrust_v6_body_content_type(headers: &HeaderMap, is_rpc: bool) -> Result<(), String> {
    let Some(ct_val) = headers.get(axum::http::header::CONTENT_TYPE) else {
        return Ok(());
    };
    let ct_str = ct_val
        .to_str()
        .map_err(|_| "Invalid Content-Type header".to_owned())?;
    let first = ct_str.split(',').next().unwrap_or(ct_str).trim();
    let (raw_name, raw_params) = first.split_at(first.find(';').unwrap_or(first.len()));
    let base = raw_name.trim().to_ascii_lowercase();
    let strip_nulls = raw_params
        .split(';')
        .map(str::trim)
        .any(|p| p.eq_ignore_ascii_case("nulls=stripped"));
    let acceptable = match base.as_str() {
        "application/json" | "application/x-www-form-urlencoded" | "text/csv" => true,
        s if s.starts_with("application/vnd.pgrst.array") => !strip_nulls,
        "application/octet-stream" | "text/plain" | "text/xml" => is_rpc,
        _ => false,
    };
    if acceptable {
        Ok(())
    } else {
        Err(format!("Content-Type not acceptable: {base}"))
    }
}

fn is_postgrest_filter_value(val: &str) -> bool {
    const OPS: &[&str] = &[
        "eq.", "neq.", "gt.", "gte.", "lt.", "lte.", "like.", "ilike.", "is.", "in.", "cs.", "cd.",
        "ov.", "not.", "fts.", "plfts.", "phfts.", "wfts.",
    ];
    OPS.iter().any(|op| val.starts_with(op))
}

fn extract_rpc_args(
    method: &Method,
    query: Option<&str>,
    raw_bytes: &[u8],
) -> Result<Value, String> {
    if matches!(method, &Method::GET | &Method::HEAD) {
        let mut map = serde_json::Map::new();
        if let Some(q) = query {
            for (k_cow, v_cow) in url::form_urlencoded::parse(q.as_bytes()) {
                let k = k_cow.as_ref();
                let v = v_cow.as_ref();
                if matches!(
                    k,
                    "apikey" | "select" | "order" | "limit" | "offset" | "columns" | "and" | "or"
                ) || is_postgrest_filter_value(v)
                {
                    continue;
                }
                map.insert(k.to_owned(), Value::String(v.to_owned()));
            }
        }
        return Ok(Value::Object(map));
    }
    if raw_bytes.is_empty() {
        return Ok(json!({}));
    }
    serde_json::from_slice(raw_bytes).map_err(|_| "Empty or invalid json".to_owned())
}

fn postrust_invalid_body_response(msg: &str) -> Response {
    with_cors(
        (
            StatusCode::BAD_REQUEST,
            Json(json!({ "code": "PGRST102", "message": msg })),
        )
            .into_response(),
    )
}

fn postrust_path_blocked_response() -> Response {
    with_cors(
        (
            StatusCode::NOT_FOUND,
            Json(json!({ "message": "Not found" })),
        )
            .into_response(),
    )
}

async fn proxy_to_postrust(
    state: &RestPlaneState,
    upstream_base: &str,
    is_graphql: bool,
    req: Request,
) -> Response {
    let (mut parts, body) = req.into_parts();
    if parts.method == Method::OPTIONS {
        return with_cors(StatusCode::NO_CONTENT.into_response());
    }

    // Resolve and translate opaque sb_publishable_* / sb_secret_* keys for Postrust.
    let raw_tok = extract_raw_token_from_headers_or_query(&parts.headers, parts.uri.query());
    if let Some(ref tok) = raw_tok {
        if is_opaque_api_key(tok) {
            match resolve_standalone_credential(Some(tok), &state.secrets) {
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
                    return with_cors(
                        (
                            StatusCode::UNAUTHORIZED,
                            Json(json!({ "code": "PGRST301", "message": msg })),
                        )
                            .into_response(),
                    );
                }
            }
        }
    }

    let Ok(bytes) = axum::body::to_bytes(body, 64 * 1024 * 1024).await else {
        return with_cors(StatusCode::PAYLOAD_TOO_LARGE.into_response());
    };

    if is_graphql {
        let upgrade_hdr = parts
            .headers
            .get(axum::http::header::UPGRADE)
            .and_then(|v| v.to_str().ok());
        if supacloud_dataplane_core::postrust_guard::is_websocket_upgrade_header(upgrade_hdr) {
            return with_cors(
                (
                    StatusCode::BAD_REQUEST,
                    Json(json!({
                        "code": "GRAPHQL_SUBSCRIPTION_USE_REALTIME",
                        "error": "GraphQL WebSocket subscriptions are disabled; use /realtime/v1/websocket or /realtime/v1/shapes"
                    })),
                )
                    .into_response(),
            );
        }
        if let Err(resp) =
            govern_graphql_http(&parts.method, &parts.headers, parts.uri.query(), &bytes)
        {
            return resp;
        }
    }

    let link_origin = (!is_graphql)
        .then(|| derive_public_rest_origin(&parts.headers))
        .flatten();

    let target = if is_graphql {
        match parts.uri.query().filter(|q| !q.is_empty()) {
            Some(q) => format!("{upstream_base}/v1/graphql?{q}"),
            None => format!("{upstream_base}/v1/graphql"),
        }
    } else {
        let path = parts
            .uri
            .path()
            .strip_prefix("/rest/v1")
            .unwrap_or(parts.uri.path());
        let norm_path = if path.is_empty() { "/" } else { path };
        let normalized_query = parts.uri.query().map(normalize_postrust_columns_query);
        match normalized_query.as_deref().filter(|q| !q.is_empty()) {
            Some(q) => format!("{upstream_base}{norm_path}?{q}"),
            None => format!("{upstream_base}{norm_path}"),
        }
    };

    let method = reqwest::Method::from_bytes(parts.method.as_str().as_bytes())
        .unwrap_or(reqwest::Method::GET);
    let mut builder = state.http.request(method, &target);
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
            if let Some(ref origin) = link_origin {
                if let Some(raw_link) = out
                    .headers()
                    .get(axum::http::header::LINK)
                    .and_then(|v| v.to_str().ok())
                    .map(ToOwned::to_owned)
                {
                    let rewritten = rewrite_postrust_link_header(&raw_link, origin);
                    if let Ok(hv) = HeaderValue::from_str(&rewritten) {
                        out.headers_mut().insert(axum::http::header::LINK, hv);
                    }
                }
            }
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

async fn apply_rest_tx_context(
    tx: &deadpool_postgres::Transaction<'_>,
    cred: &ResolvedStandaloneCredential,
) -> Result<(), Response> {
    if tx
        .batch_execute(&format!("SET LOCAL ROLE {}", quote_ident(&cred.role)))
        .await
        .is_err()
    {
        return Err(with_cors(StatusCode::FORBIDDEN.into_response()));
    }
    let sub = cred.sub.as_deref().unwrap_or("");
    tx.query(
        "SELECT set_config('request.jwt.claims', $1, true),
                set_config('request.jwt.claim.role', $2, true),
                set_config('request.jwt.claim.sub', $3, true)",
        &[&cred.claims_json, &cred.role, &sub],
    )
    .await
    .map_err(|_| with_cors(StatusCode::FORBIDDEN.into_response()))?;
    Ok(())
}

fn build_rpc_named_args(
    obj: &serde_json::Map<String, Value>,
    fn_arg_udts: &BTreeMap<String, (String, String)>,
) -> Result<(Vec<String>, Vec<String>), ()> {
    let mut named_args = Vec::new();
    let mut bind_strings = Vec::new();
    for (k, v) in obj {
        if !k.chars().all(|c| c.is_ascii_alphanumeric() || c == '_') {
            return Err(());
        }
        match v {
            Value::Null => named_args.push(format!("{} => NULL", quote_ident(k))),
            Value::String(s) => {
                bind_strings.push(s.clone());
                named_args.push(format!("{} => ${}", quote_ident(k), bind_strings.len()));
            }
            Value::Bool(b) => {
                named_args.push(format!(
                    "{} => {}",
                    quote_ident(k),
                    if *b { "TRUE" } else { "FALSE" }
                ));
            }
            Value::Number(n) => {
                bind_strings.push(n.to_string());
                named_args.push(format!(
                    "{} => (${}::text)::numeric",
                    quote_ident(k),
                    bind_strings.len()
                ));
            }
            Value::Array(_) => {
                bind_strings.push(v.to_string());
                if let Some((type_schema, udt)) = fn_arg_udts.get(k) {
                    if matches!(udt.as_str(), "vector" | "halfvec") {
                        named_args.push(format!(
                            "{} => (${}::text)::{}.{}",
                            quote_ident(k),
                            bind_strings.len(),
                            quote_ident(type_schema),
                            quote_ident(udt)
                        ));
                        continue;
                    }
                }
                named_args.push(format!(
                    "{} => (${}::text)::jsonb",
                    quote_ident(k),
                    bind_strings.len()
                ));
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
    Ok((named_args, bind_strings))
}

async fn handle_rpc_args_sql(
    state: &RestPlaneState,
    tx: &deadpool_postgres::Transaction<'_>,
    schema: &str,
    fn_name: &str,
    args_val: &Value,
) -> Result<(Vec<String>, Vec<String>), ()> {
    let Some(obj) = args_val.as_object() else {
        return Ok((Vec::new(), Vec::new()));
    };
    let mut fn_arg_udts: BTreeMap<String, (String, String)> = {
        let guard = state.catalog.read();
        guard
            .fn_arg_types
            .iter()
            .filter(|((s, f, _), _)| s == schema && f == fn_name)
            .map(|((_, _, a), ty)| (a.clone(), ty.clone()))
            .collect()
    };
    if fn_arg_udts.is_empty() && obj.values().any(Value::is_array) {
        if let Ok(rows) = tx
            .query(
                "SELECT arg.arg_name, tn.nspname AS type_schema, t.typname
                 FROM pg_proc p
                 JOIN pg_namespace n ON n.oid = p.pronamespace
                 CROSS JOIN LATERAL unnest(p.proargnames, p.proargtypes::oid[]) AS arg(arg_name, arg_oid)
                 JOIN pg_type t ON t.oid = arg.arg_oid
                 JOIN pg_namespace tn ON tn.oid = t.typnamespace
                 WHERE n.nspname = $1
                   AND p.proname = $2
                   AND p.prokind = 'f'
                   AND arg.arg_name IS NOT NULL
                   AND arg.arg_name <> ''",
                &[&schema, &fn_name],
            )
            .await
        {
            for r in rows {
                let arg_name: String = r.get(0);
                let type_schema: String = r.get(1);
                let typname: String = r.get(2);
                fn_arg_udts.insert(arg_name, (type_schema, typname));
            }
        }
    }
    build_rpc_named_args(obj, &fn_arg_udts)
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
        return proxy_to_postrust(&state, &pr.upstream_url, false, req).await;
    }
    let (parts, body) = req.into_parts();
    if parts.method == Method::OPTIONS {
        return with_cors(StatusCode::NO_CONTENT.into_response());
    }
    if !matches!(parts.method, Method::GET | Method::HEAD | Method::POST) {
        return with_cors(StatusCode::METHOD_NOT_ALLOWED.into_response());
    }
    if parts.method == Method::POST {
        if let Err(msg) = validate_postrust_v6_body_content_type(&parts.headers, true) {
            return postrust_invalid_body_response(&msg);
        }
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
    let cred = match verify_rest_principal(&parts.headers, parts.uri.query(), &state.secrets) {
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

    if !state.exposed_schemas.contains(&schema) {
        return with_cors(
            (
                StatusCode::NOT_ACCEPTABLE,
                Json(json!({ "code": "PGRST106", "message": format!("The schema must be one of the following: {}", state.exposed_schemas.join(", ")) })),
            )
                .into_response(),
        );
    }

    let raw_bytes = if parts.method == Method::POST {
        axum::body::to_bytes(body, 16 * 1024 * 1024)
            .await
            .unwrap_or_default()
    } else {
        Bytes::new()
    };
    let args_val = match extract_rpc_args(&parts.method, parts.uri.query(), &raw_bytes) {
        Ok(v) => v,
        Err(msg) => return postrust_invalid_body_response(&msg),
    };

    let Ok(mut conn) = state.pool.get().await else {
        return with_cors(StatusCode::SERVICE_UNAVAILABLE.into_response());
    };
    let Ok(tx) = conn.transaction().await else {
        return with_cors(StatusCode::INTERNAL_SERVER_ERROR.into_response());
    };
    if let Err(resp) = apply_rest_tx_context(&tx, &cred).await {
        return resp;
    }

    let fq_fn = format!("{}.{}", quote_ident(&schema), quote_ident(&fn_name));
    let Ok((named_args, bind_strings)) =
        handle_rpc_args_sql(&state, &tx, &schema, &fn_name, &args_val).await
    else {
        return with_cors(StatusCode::BAD_REQUEST.into_response());
    };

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
            let out_body = if parts.method == Method::HEAD {
                String::new()
            } else {
                payload
            };
            with_cors(
                (
                    StatusCode::OK,
                    [("content-type", "application/json; charset=utf-8")],
                    out_body,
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
        return proxy_to_postrust(&state, &pr.upstream_url, false, req).await;
    }

    let (parts, body) = req.into_parts();
    let method = parts.method;
    let uri: Uri = parts.uri;
    let headers = parts.headers;

    if method == Method::OPTIONS {
        return with_cors(StatusCode::NO_CONTENT.into_response());
    }
    if matches!(method, Method::POST | Method::PATCH | Method::PUT) {
        if let Err(msg) = validate_postrust_v6_body_content_type(&headers, false) {
            return postrust_invalid_body_response(&msg);
        }
    }

    let cred = match verify_rest_principal(&headers, uri.query(), &state.secrets) {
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

    let mut catalog_snap = state.catalog.read().clone();
    if !catalog_snap
        .tables
        .contains_key(&(schema.clone(), table.clone()))
    {
        let _ = reload_rest_catalog(&state.pool, &state.exposed_schemas, &state.catalog).await;
        catalog_snap = state.catalog.read().clone();
    }
    let Some(valid_cols) = catalog_snap
        .tables
        .get(&(schema.clone(), table.clone()))
        .cloned()
    else {
        return with_cors(
            (
                StatusCode::NOT_FOUND,
                Json(json!({ "code": "PGRST205", "message": format!("Table '{schema}.{table}' not found") })),
            )
                .into_response(),
        );
    };

    let compiled =
        match compile_rest_query(uri.query(), &schema, &table, &valid_cols, &catalog_snap) {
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
    if let Err(resp) = apply_rest_tx_context(&tx, &cred).await {
        return resp;
    }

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

    let (mut status, mut payload, content_range) = match method {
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
                "SELECT coalesce(json_agg(row_to_json(t)), '[]'::json)::text, count(*)::bigint FROM ({sub}) t"
            );
            let want_count = prefer_contains(&headers, "count=exact")
                || prefer_contains(&headers, "count=planned")
                || prefer_contains(&headers, "count=estimated");
            let exact_total = if want_count {
                let cnt_sql = format!("SELECT count(*)::bigint FROM {fq}{where_sql}");
                tx.query_one(&cnt_sql, &params)
                    .await
                    .ok()
                    .map(|r| r.get::<_, i64>(0))
            } else {
                None
            };
            match tx.query_one(&sql, &params).await {
                Ok(row) => {
                    let body_json: String = row.get(0);
                    let returned_rows: i64 = row.get(1);
                    let start = compiled.offset.unwrap_or(0) as i64;
                    let cr = exact_total.map(|tot| {
                        if returned_rows == 0 {
                            format!("*/{tot}")
                        } else {
                            format!("{start}-{}/{tot}", start + returned_rows - 1)
                        }
                    });
                    (
                        StatusCode::OK,
                        if method == Method::HEAD {
                            String::new()
                        } else {
                            body_json
                        },
                        cr,
                    )
                }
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
            match execute_insert_mutation(&tx, &fq, &valid_cols, &headers, &compiled, &raw_body)
                .await
            {
                Ok(v) => v,
                Err(resp) => return resp,
            }
        }
        Method::PATCH => {
            match execute_patch_mutation(&tx, &fq, &valid_cols, &where_sql, &compiled, &raw_body)
                .await
            {
                Ok(v) => v,
                Err(resp) => return resp,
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

    if wants_single_object(&headers) && method != Method::HEAD {
        if let Ok(Value::Array(arr)) = serde_json::from_str::<Value>(&payload) {
            if arr.len() == 1 {
                payload = arr[0].to_string();
            } else {
                let _ = tx.rollback().await;
                return with_cors(
                    (
                        StatusCode::NOT_ACCEPTABLE,
                        Json(json!({
                            "code": "PGRST116",
                            "details": format!("The result contains {} rows", arr.len()),
                            "message": "JSON object requested, multiple (or no) rows returned"
                        })),
                    )
                        .into_response(),
                );
            }
        }
    }

    if prefer_contains(&headers, "return=minimal")
        && matches!(method, Method::POST | Method::PATCH | Method::DELETE)
    {
        payload.clear();
        if method != Method::POST {
            status = StatusCode::NO_CONTENT;
        }
    }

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

    let mut resp =
        if payload.is_empty() && (status == StatusCode::NO_CONTENT || method == Method::HEAD) {
            status.into_response()
        } else {
            (
                status,
                [("content-type", "application/json; charset=utf-8")],
                payload,
            )
                .into_response()
        };
    if let Some(cr) = content_range {
        if let Ok(hv) = HeaderValue::from_str(&cr) {
            resp.headers_mut().insert("content-range", hv);
        }
    }
    with_cors(resp)
}

async fn execute_insert_mutation(
    tx: &deadpool_postgres::Transaction<'_>,
    fq: &str,
    valid_cols: &BTreeSet<String>,
    headers: &HeaderMap,
    compiled: &CompiledRestQuery,
    raw_body: &Bytes,
) -> Result<(StatusCode, String, Option<String>), Response> {
    let json_val: Value = serde_json::from_slice(raw_body).map_err(|_| {
        with_cors(
            (
                StatusCode::BAD_REQUEST,
                Json(json!({ "message": "Invalid JSON" })),
            )
                .into_response(),
        )
    })?;
    let rows_arr = match json_val {
        Value::Array(arr) => arr,
        Value::Object(map) => vec![Value::Object(map)],
        _ => return Err(with_cors(StatusCode::BAD_REQUEST.into_response())),
    };
    let mut col_set = BTreeSet::new();
    for item in &rows_arr {
        if let Some(obj) = item.as_object() {
            for key in obj.keys() {
                if !valid_cols.contains(key) {
                    return Err(with_cors(
                        (
                            StatusCode::BAD_REQUEST,
                            Json(json!({ "message": format!("Unknown column '{key}'") })),
                        )
                            .into_response(),
                    ));
                }
                col_set.insert(key.clone());
            }
        }
    }
    let cols_vec: Vec<String> = col_set.into_iter().collect();
    let quoted_cols: Vec<String> = cols_vec.iter().map(|c| quote_ident(c)).collect();
    let conflict_clause = if prefer_contains(headers, "resolution=ignore-duplicates") {
        " ON CONFLICT DO NOTHING".to_owned()
    } else if prefer_contains(headers, "resolution=merge-duplicates") {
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
        format!(
            "WITH ins AS (INSERT INTO {fq} DEFAULT VALUES RETURNING *) SELECT coalesce(json_agg(row_to_json(ins)), '[]'::json)::text FROM ins"
        )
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
        Ok(row) => Ok((StatusCode::CREATED, row.get(0), None)),
        Err(e) => Err(with_cors(
            (
                StatusCode::BAD_REQUEST,
                Json(json!({ "message": e.to_string() })),
            )
                .into_response(),
        )),
    }
}

async fn execute_patch_mutation(
    tx: &deadpool_postgres::Transaction<'_>,
    fq: &str,
    valid_cols: &BTreeSet<String>,
    where_sql: &str,
    compiled: &CompiledRestQuery,
    raw_body: &Bytes,
) -> Result<(StatusCode, String, Option<String>), Response> {
    let patch_obj = match serde_json::from_slice::<Value>(raw_body) {
        Ok(Value::Object(m)) if !m.is_empty() => m,
        _ => {
            return Err(with_cors(
                (
                    StatusCode::BAD_REQUEST,
                    Json(json!({ "message": "Expected non-empty JSON object" })),
                )
                    .into_response(),
            ))
        }
    };
    let mut set_frags = Vec::new();
    for k in patch_obj.keys() {
        if !valid_cols.contains(k) {
            return Err(with_cors(
                (
                    StatusCode::BAD_REQUEST,
                    Json(json!({ "message": format!("Unknown column '{k}'") })),
                )
                    .into_response(),
            ));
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
        Ok(row) => Ok((StatusCode::OK, row.get(0), None)),
        Err(e) => Err(with_cors(
            (
                StatusCode::BAD_REQUEST,
                Json(json!({ "message": e.to_string() })),
            )
                .into_response(),
        )),
    }
}

async fn handle_rest_root(State(state): State<Arc<RestPlaneState>>, req: Request) -> Response {
    let (parts, body) = req.into_parts();
    if parts.method == Method::OPTIONS {
        return with_cors(StatusCode::NO_CONTENT.into_response());
    }
    let cred = match verify_rest_principal(&parts.headers, parts.uri.query(), &state.secrets) {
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
    let role = match cred.role.as_str() {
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
        return proxy_to_postrust(&state, &pr.upstream_url, false, req).await;
    }
    let tables: Vec<String> = state
        .catalog
        .read()
        .tables
        .keys()
        .map(|(s, t)| format!("{s}.{t}"))
        .collect();
    with_cors(
        Json(json!({
            "swagger": "2.0",
            "info": { "title": "SupaCloud Standalone REST API", "version": "1.0.0" },
            "x-supacloud-tables": tables,
        }))
        .into_response(),
    )
}

async fn handle_graphql(State(state): State<Arc<RestPlaneState>>, req: Request) -> Response {
    if let Some(ref pr) = state.postrust {
        return proxy_to_postrust(&state, &pr.upstream_url, true, req).await;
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
        .route("/graphql/v1", post(handle_graphql).options(handle_graphql))
        .layer(rest_cors_layer())
        .with_state(state)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn compiles_typed_scalar_filters_without_lexicographical_text_cast() {
        let mut catalog = RestCatalogCache::default();
        let cols: BTreeSet<String> = ["id", "qty", "price", "active", "created_at", "label"]
            .into_iter()
            .map(ToOwned::to_owned)
            .collect();
        catalog
            .tables
            .insert(("public".to_owned(), "orders".to_owned()), cols.clone());
        for (c, udt) in [
            ("id", "uuid"),
            ("qty", "int4"),
            ("price", "numeric"),
            ("active", "bool"),
            ("created_at", "timestamptz"),
            ("label", "text"),
        ] {
            catalog.column_types.insert(
                ("public".to_owned(), "orders".to_owned(), c.to_owned()),
                udt.to_owned(),
            );
        }

        let q = compile_rest_query(
            Some("qty=gt.9&price=in.(10.5,20)&id=eq.00000000-0000-0000-0000-000000000001&active=eq.true&created_at=gte.2026-01-01T00:00:00Z&label=ilike.*pro*&or=(qty.lt.3,qty.gte.100)"),
            "public",
            "orders",
            &cols,
            &catalog,
        )
        .expect("valid typed query");

        assert_eq!(q.where_clauses[0], "\"qty\" > ($1::text)::integer");
        assert_eq!(
            q.where_clauses[1],
            "\"price\" IN (($2::text)::numeric, ($3::text)::numeric)"
        );
        assert_eq!(q.where_clauses[2], "\"id\" = ($4::text)::uuid");
        assert_eq!(q.where_clauses[3], "\"active\" = ($5::text)::boolean");
        assert_eq!(
            q.where_clauses[4],
            "\"created_at\" >= ($6::text)::timestamptz"
        );
        assert_eq!(q.where_clauses[5], "\"label\"::text ILIKE $7");
        assert_eq!(
            q.where_clauses[6],
            "(\"qty\" < ($8::text)::integer OR \"qty\" >= ($9::text)::integer)"
        );
    }

    #[test]
    fn postrust_v6_first_duplicate_param_body_media_types_and_get_rpc_args_parity() {
        let mut catalog = RestCatalogCache::default();
        let cols: BTreeSet<String> = ["id", "qty", "label"]
            .into_iter()
            .map(ToOwned::to_owned)
            .collect();
        catalog
            .tables
            .insert(("public".to_owned(), "orders".to_owned()), cols.clone());

        let q = compile_rest_query(
            Some("select=id&select=qty&on_conflict=id&on_conflict=label"),
            "public",
            "orders",
            &cols,
            &catalog,
        )
        .expect("duplicate query parameters take first value");
        assert_eq!(q.select_expr, "\"orders\".\"id\"");
        assert_eq!(q.on_conflict, Some(vec!["id".to_owned()]));

        let mut headers = HeaderMap::new();
        assert!(validate_postrust_v6_body_content_type(&headers, false).is_ok());
        headers.insert(
            axum::http::header::CONTENT_TYPE,
            HeaderValue::from_static("application/json; charset=utf-8"),
        );
        assert!(validate_postrust_v6_body_content_type(&headers, false).is_ok());
        for raw_ct in ["text/plain", "text/xml", "application/octet-stream"] {
            headers.insert(
                axum::http::header::CONTENT_TYPE,
                HeaderValue::from_static(raw_ct),
            );
            assert!(validate_postrust_v6_body_content_type(&headers, false).is_err());
            assert!(validate_postrust_v6_body_content_type(&headers, true).is_ok());
        }
        headers.insert(
            axum::http::header::CONTENT_TYPE,
            HeaderValue::from_static("application/vnd.unknown+json"),
        );
        assert!(validate_postrust_v6_body_content_type(&headers, false).is_err());
        assert!(validate_postrust_v6_body_content_type(&headers, true).is_err());

        let get_args = extract_rpc_args(
            &Method::GET,
            Some("p_issuer=https%3A%2F%2Fauth.local&p_subject=u1&select=*&id=eq.1"),
            br#"{"p_subject":"ignored_from_body"}"#,
        )
        .expect("GET /rpc reads query string and ignores body");
        assert_eq!(get_args["p_issuer"], "https://auth.local");
        assert_eq!(get_args["p_subject"], "u1");
        assert!(get_args.get("select").is_none());
        assert!(get_args.get("id").is_none());

        assert!(extract_rpc_args(&Method::POST, None, b"{bad json").is_err());
    }

    #[test]
    fn build_rpc_named_args_casts_pgvector_arrays_and_keeps_jsonb_arrays() {
        let mut obj = serde_json::Map::new();
        obj.insert("query_embedding".to_owned(), json!([0.1, -0.2, 0.3]));
        obj.insert("half_embedding".to_owned(), json!([1.0, 2.0]));
        obj.insert("tags".to_owned(), json!(["a", "b"]));
        obj.insert("match_count".to_owned(), json!(5));

        let mut fn_arg_udts = BTreeMap::new();
        fn_arg_udts.insert(
            "query_embedding".to_owned(),
            ("public".to_owned(), "vector".to_owned()),
        );
        fn_arg_udts.insert(
            "half_embedding".to_owned(),
            ("extensions".to_owned(), "halfvec".to_owned()),
        );
        fn_arg_udts.insert(
            "tags".to_owned(),
            ("pg_catalog".to_owned(), "jsonb".to_owned()),
        );

        let (named_args, binds) =
            build_rpc_named_args(&obj, &fn_arg_udts).expect("valid rpc arguments");
        assert!(
            named_args
                .contains(&"\"query_embedding\" => ($3::text)::\"public\".\"vector\"".to_owned())
                || named_args
                    .iter()
                    .any(|s| s.starts_with("\"query_embedding\" => ($")
                        && s.ends_with("::text)::\"public\".\"vector\""))
        );
        assert!(named_args
            .iter()
            .any(|s| s.starts_with("\"half_embedding\" => ($")
                && s.ends_with("::text)::\"extensions\".\"halfvec\"")));
        assert!(named_args
            .iter()
            .any(|s| s.starts_with("\"tags\" => ($") && s.ends_with("::text)::jsonb")));
        assert!(named_args
            .iter()
            .any(|s| s.starts_with("\"match_count\" => ($") && s.ends_with("::text)::numeric")));
        assert!(binds.contains(&"[0.1,-0.2,0.3]".to_owned()));
        assert!(binds.contains(&"[1.0,2.0]".to_owned()));
    }
}

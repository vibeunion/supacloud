//! Causal WAL LSN fence (`x-supacloud-min-lsn`) and typed PostgreSQL array RPC argument
//! helpers extracted from `rest_plane.rs` to stay cleanly below the 2000-line file limit.

use axum::http::{HeaderMap, HeaderValue, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::Json;
use deadpool_postgres::{Pool, Transaction};
use serde_json::{json, Value};
use std::collections::BTreeMap;
use std::time::{Duration, Instant};
use supacloud_runtime_core::cluster_lsn::{format_pg_lsn, parse_pg_lsn};

const CAUSAL_LSN_POLL_STEP: Duration = Duration::from_millis(25);
const CAUSAL_LSN_DEFAULT_TIMEOUT: Duration = Duration::from_millis(1_500);

fn quote_ident(s: &str) -> String {
    let sanitized = s.replace('\0', "");
    sqlparser::ast::Ident::with_quote('"', sanitized).to_string()
}

pub async fn query_current_wal_lsn(pool: &Pool) -> Option<String> {
    let client = pool.get().await.ok()?;
    let row = client
        .query_opt(
            "SELECT COALESCE(
                CASE WHEN pg_is_in_recovery() THEN pg_last_wal_replay_lsn() ELSE pg_current_wal_lsn() END,
                '0/0'::pg_lsn
             )::text",
            &[],
        )
        .await
        .ok()??;
    row.try_get::<_, String>(0).ok()
}

/// Validates and waits (bounded) for `x-supacloud-min-lsn` if present on request headers.
/// Returns `Ok(Some(current_lsn))` when checked, `Ok(None)` when header is absent/query failed.
pub async fn enforce_causal_min_lsn(
    headers: &HeaderMap,
    pool: &Pool,
    cors_fn: fn(Response) -> Response,
) -> Result<Option<String>, Response> {
    let raw_min_lsn = headers
        .get("x-supacloud-min-lsn")
        .and_then(|v| v.to_str().ok())
        .map(str::trim)
        .filter(|s| !s.is_empty());

    let Some(min_str) = raw_min_lsn else {
        return Ok(query_current_wal_lsn(pool).await);
    };
    let Some(required_lsn) = parse_pg_lsn(min_str) else {
        return Err(cors_fn(
            (
                StatusCode::BAD_REQUEST,
                Json(json!({
                    "code": "INVALID_MIN_LSN",
                    "message": "Invalid x-supacloud-min-lsn header; expected PostgreSQL pg_lsn format X/Y",
                })),
            )
                .into_response(),
        ));
    };

    let deadline = Instant::now() + CAUSAL_LSN_DEFAULT_TIMEOUT;
    loop {
        if let Some(cur_str) = query_current_wal_lsn(pool).await {
            if let Some(cur_lsn) = parse_pg_lsn(&cur_str) {
                if cur_lsn >= required_lsn {
                    return Ok(Some(format_pg_lsn(cur_lsn)));
                }
            }
        }
        if Instant::now() >= deadline {
            return Err(cors_fn(
                (
                    StatusCode::SERVICE_UNAVAILABLE,
                    Json(json!({
                        "code": "CAUSAL_LSN_NOT_REACHED",
                        "message": format!("Database WAL position did not reach requested LSN {min_str}"),
                    })),
                )
                    .into_response(),
            ));
        }
        tokio::time::sleep(CAUSAL_LSN_POLL_STEP).await;
    }
}

pub fn attach_causal_headers(mut resp: Response, current_lsn: Option<&str>) -> Response {
    let h = resp.headers_mut();
    h.insert("x-supacloud-db-route", HeaderValue::from_static("primary"));
    if let Some(lsn) = current_lsn {
        if let Ok(hv) = HeaderValue::from_str(lsn) {
            h.insert("x-supacloud-lsn", hv);
        }
    }
    resp
}

/// Builds named PostgreSQL RPC argument expressions supporting `vector`, `halfvec`,
/// and typed PostgreSQL array arguments (`_jsonb`, `_text`, `_int4`, `_int8`, `_uuid`).
pub fn build_rpc_named_args_typed(
    obj: &serde_json::Map<String, Value>,
    fn_arg_udts: &BTreeMap<String, (String, String)>,
) -> Result<(Vec<String>, Vec<String>), &'static str> {
    let mut named_args = Vec::new();
    let mut bind_strings = Vec::new();
    for (k, v) in obj {
        if !k.chars().all(|c| c.is_ascii_alphanumeric() || c == '_') {
            return Err("invalid rpc argument identifier");
        }
        match v {
            Value::Null => named_args.push(format!("{} => NULL", quote_ident(k))),
            Value::String(s) => {
                bind_strings.push(s.clone());
                let idx = bind_strings.len();
                let cast = match fn_arg_udts.get(k).map(|(_, u)| u.as_str()) {
                    Some("uuid") => Some("uuid"),
                    Some("int8") => Some("bigint"),
                    Some("int4") => Some("integer"),
                    Some("timestamptz") => Some("timestamptz"),
                    _ => None,
                };
                if let Some(pg_ty) = cast {
                    named_args.push(format!("{} => (${idx}::text)::{pg_ty}", quote_ident(k)));
                } else {
                    named_args.push(format!("{} => ${idx}", quote_ident(k)));
                }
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
                let idx = bind_strings.len();
                let pg_ty = match fn_arg_udts.get(k).map(|(_, u)| u.as_str()) {
                    Some("int2") => "smallint",
                    Some("int4") => "integer",
                    Some("int8") => "bigint",
                    Some("float4") => "real",
                    Some("float8") => "double precision",
                    _ => "numeric",
                };
                named_args.push(format!("{} => (${idx}::text)::{pg_ty}", quote_ident(k)));
            }
            Value::Array(_) => {
                bind_strings.push(v.to_string());
                let idx = bind_strings.len();
                if let Some((type_schema, udt)) = fn_arg_udts.get(k) {
                    match udt.as_str() {
                        "vector" | "halfvec" => {
                            named_args.push(format!(
                                "{} => (${idx}::text)::{}.{}",
                                quote_ident(k),
                                quote_ident(type_schema),
                                quote_ident(udt)
                            ));
                            continue;
                        }
                        "_jsonb" => {
                            named_args.push(format!(
                                "{} => ARRAY(SELECT elem FROM jsonb_array_elements((${idx}::text)::jsonb) AS elem)",
                                quote_ident(k)
                            ));
                            continue;
                        }
                        "_text" | "_varchar" => {
                            named_args.push(format!(
                                "{} => ARRAY(SELECT elem FROM jsonb_array_elements_text((${idx}::text)::jsonb) AS elem)",
                                quote_ident(k)
                            ));
                            continue;
                        }
                        "_int4" => {
                            named_args.push(format!(
                                "{} => ARRAY(SELECT (elem)::integer FROM jsonb_array_elements_text((${idx}::text)::jsonb) AS elem)",
                                quote_ident(k)
                            ));
                            continue;
                        }
                        "_int8" => {
                            named_args.push(format!(
                                "{} => ARRAY(SELECT (elem)::bigint FROM jsonb_array_elements_text((${idx}::text)::jsonb) AS elem)",
                                quote_ident(k)
                            ));
                            continue;
                        }
                        "_uuid" => {
                            named_args.push(format!(
                                "{} => ARRAY(SELECT (elem)::uuid FROM jsonb_array_elements_text((${idx}::text)::jsonb) AS elem)",
                                quote_ident(k)
                            ));
                            continue;
                        }
                        _ => {}
                    }
                }
                named_args.push(format!("{} => (${idx}::text)::jsonb", quote_ident(k)));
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

/// Checks `pg_proc.proretset` so `RETURNS SETOF` / `RETURNS TABLE` functions serialize as JSON arrays.
pub async fn is_rpc_set_returning(tx: &Transaction<'_>, schema: &str, fn_name: &str) -> bool {
    tx.query_opt(
        "SELECT COALESCE(bool_or(p.proretset), false)
         FROM pg_proc p
         JOIN pg_namespace n ON n.oid = p.pronamespace
         WHERE n.nspname = $1 AND p.proname = $2 AND p.prokind = 'f'",
        &[&schema, &fn_name],
    )
    .await
    .ok()
    .flatten()
    .and_then(|r| r.try_get::<_, bool>(0).ok())
    .unwrap_or(false)
}

#[cfg(test)]
mod tests {
    use super::build_rpc_named_args_typed;
    use serde_json::json;
    use std::collections::BTreeMap;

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
            build_rpc_named_args_typed(&obj, &fn_arg_udts).expect("valid rpc arguments");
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

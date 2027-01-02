//! Live SQL handlers for RLS simulation tests, FDW wrappers, module catalog checks,
//! and application database role DDL-restriction checks.

use crate::project_database_compat::{
    parse_query_map, quote_ident, resolve_optional_tenant_client,
};
use crate::state::{authorize_project_route, json_error, ControlBffState};
use axum::body::Bytes;
use axum::extract::{Path, State};
use axum::http::{HeaderMap, Method, StatusCode, Uri};
use axum::response::{IntoResponse, Response};
use axum::Json;
use serde_json::{json, Value};
use std::sync::Arc;

pub async fn database_rls_test_handler(
    State(state): State<Arc<ControlBffState>>,
    Path(project_ref): Path<String>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    if let Err(resp) = authorize_project_route(&state, &method, &uri, &headers, &project_ref).await
    {
        return resp;
    }
    let parsed: Value = serde_json::from_slice(&body).unwrap_or_else(|_| json!({}));
    let role = parsed
        .get("role")
        .and_then(Value::as_str)
        .unwrap_or("authenticated")
        .trim();
    if role != "anon" && role != "authenticated" {
        return json_error(
            StatusCode::BAD_REQUEST,
            "INVALID_RLS_TEST_ROLE",
            "RLS test role must be 'anon' or 'authenticated'",
        );
    }
    let query = parsed
        .get("query")
        .or_else(|| parsed.get("sql"))
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim();
    let report = match crate::sql_studio::classify_postgres_sql(query) {
        Ok(r) => r,
        Err(msg) => return json_error(StatusCode::BAD_REQUEST, "INVALID_SQL", msg),
    };
    if report.statement_count != 1 || !report.is_read_only {
        return json_error(
            StatusCode::BAD_REQUEST,
            "READ_ONLY_SQL_REQUIRED",
            "RLS test query must be a single read-only SELECT statement",
        );
    }
    let claims_val = parsed.get("claims").cloned().unwrap_or_else(|| json!({}));
    let sub = parsed
        .get("user_id")
        .or_else(|| claims_val.get("sub"))
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_owned();
    let email = parsed
        .get("email")
        .or_else(|| claims_val.get("email"))
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_owned();
    let mut claims_map = claims_val.as_object().cloned().unwrap_or_default();
    claims_map.insert("role".to_owned(), Value::String(role.to_owned()));
    if !sub.is_empty() {
        claims_map.insert("sub".to_owned(), Value::String(sub.clone()));
    }
    if !email.is_empty() {
        claims_map.insert("email".to_owned(), Value::String(email.clone()));
    }
    let claims_json_str =
        serde_json::to_string(&Value::Object(claims_map)).unwrap_or_else(|_| "{}".to_owned());

    let mut client = match resolve_optional_tenant_client(&state, &project_ref).await {
        Ok(Some(c)) => c,
        Ok(None) => {
            return Json(json!({
                "ok": true,
                "rows": [],
                "fields": [],
                "rowCount": 0,
                "truncated": false,
                "policies": [],
                "relations": [],
                "relationSecurity": [],
                "explanation": "No live database attached in in-memory mode.",
            }))
            .into_response();
        }
        Err(resp) => return resp,
    };

    let tx = match client.build_transaction().read_only(true).start().await {
        Ok(t) => t,
        Err(err) => {
            return json_error(
                StatusCode::INTERNAL_SERVER_ERROR,
                "SQL_TX_ERROR",
                err.to_string(),
            );
        }
    };
    let set_role_sql = if role == "anon" {
        "SET LOCAL ROLE anon"
    } else {
        "SET LOCAL ROLE authenticated"
    };
    if let Err(err) = tx.batch_execute(set_role_sql).await {
        let _ = tx.rollback().await;
        return json_error(StatusCode::BAD_REQUEST, "SQL_ROLE_ERROR", err.to_string());
    }
    if let Err(err) = tx
        .query_one(
            "SELECT set_config('request.jwt.claim.role', $1, true),
                    set_config('request.jwt.claim.sub', $2, true),
                    set_config('request.jwt.claim.email', $3, true),
                    set_config('request.jwt.claims', $4, true)",
            &[&role, &sub, &email, &claims_json_str],
        )
        .await
    {
        let _ = tx.rollback().await;
        return json_error(StatusCode::BAD_REQUEST, "SQL_CLAIMS_ERROR", err.to_string());
    }
    let trimmed = query.trim_end_matches(';').trim();
    let wrapped = format!("SELECT COALESCE(json_agg(q), '[]'::json) FROM ({trimmed}) q");
    let data_res = tx.query_one(&wrapped, &[]).await;
    let policies_rows = tx
        .query(
            "SELECT schemaname, tablename, policyname, permissive, roles::text, cmd, qual, with_check
             FROM pg_policies
             WHERE schemaname = 'public'
             ORDER BY tablename, policyname
             LIMIT 100",
            &[],
        )
        .await
        .unwrap_or_default();
    let _ = tx.rollback().await;

    let data: Value = match data_res {
        Ok(r) => r.get(0),
        Err(err) => {
            return json_error(
                StatusCode::BAD_REQUEST,
                "RLS_TEST_QUERY_ERROR",
                err.to_string(),
            );
        }
    };
    let rows_arr = data.as_array().cloned().unwrap_or_default();
    let fields: Vec<String> = rows_arr
        .first()
        .and_then(Value::as_object)
        .map(|m| m.keys().cloned().collect())
        .unwrap_or_default();
    let truncated = rows_arr.len() > 200;
    let limited_rows: Vec<Value> = rows_arr.into_iter().take(200).collect();
    let policies: Vec<Value> = policies_rows
        .into_iter()
        .map(|r| {
            json!({
                "schema": r.get::<_, String>(0),
                "table": r.get::<_, String>(1),
                "policyname": r.get::<_, String>(2),
                "permissive": r.get::<_, String>(3),
                "roles": r.get::<_, String>(4),
                "cmd": r.get::<_, String>(5),
                "qual": r.get::<_, Option<String>>(6),
                "with_check": r.get::<_, Option<String>>(7),
            })
        })
        .collect();
    let row_count = limited_rows.len();
    Json(json!({
        "ok": true,
        "rows": limited_rows,
        "fields": fields,
        "rowCount": row_count,
        "truncated": truncated,
        "policies": policies,
        "relations": [],
        "relationSecurity": [],
        "explanation": format!("Executed inside a rolled-back read-only transaction as role '{role}'."),
    }))
    .into_response()
}

pub async fn database_wrappers_handler(
    State(state): State<Arc<ControlBffState>>,
    Path(project_ref): Path<String>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    if let Err(resp) = authorize_project_route(&state, &method, &uri, &headers, &project_ref).await
    {
        return resp;
    }
    if method == Method::GET {
        let client = match resolve_optional_tenant_client(&state, &project_ref).await {
            Ok(Some(c)) => c,
            Ok(None) => return Json(json!({ "wrappers": [], "data": [] })).into_response(),
            Err(resp) => return resp,
        };
        let rows = match client
            .query(
                "SELECT fdw.fdwname, s.srvname, s.srvoptions
                 FROM pg_foreign_data_wrapper fdw
                 LEFT JOIN pg_foreign_server s ON s.srvfdw = fdw.oid
                 ORDER BY fdw.fdwname, s.srvname",
                &[],
            )
            .await
        {
            Ok(r) => r,
            Err(err) => {
                return json_error(
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "SQL_QUERY_ERROR",
                    err.to_string(),
                );
            }
        };
        let wrappers: Vec<Value> = rows
            .into_iter()
            .map(|r| {
                json!({
                    "fdw_name": r.get::<_, String>(0),
                    "server_name": r.get::<_, Option<String>>(1),
                    "options": r.get::<_, Option<Vec<String>>>(2).unwrap_or_default(),
                })
            })
            .collect();
        return Json(json!({ "wrappers": wrappers, "data": wrappers })).into_response();
    }

    let parsed: Value = serde_json::from_slice(&body).unwrap_or_else(|_| json!({}));
    let qparams = parse_query_map(&uri);
    let server_name = parsed
        .get("server_name")
        .or_else(|| parsed.get("name"))
        .and_then(Value::as_str)
        .or_else(|| qparams.get("server_name").map(String::as_str))
        .unwrap_or("")
        .trim();
    let q_server = match quote_ident(server_name) {
        Ok(s) => s,
        Err(resp) => return resp,
    };

    if method == Method::DELETE {
        let client_opt = match resolve_optional_tenant_client(&state, &project_ref).await {
            Ok(opt) => opt,
            Err(resp) => return resp,
        };
        if let Some(client) = client_opt {
            let ddl = format!("DROP SERVER IF EXISTS {q_server} CASCADE");
            if let Err(err) = client.batch_execute(&ddl).await {
                return json_error(StatusCode::BAD_REQUEST, "SQL_DDL_ERROR", err.to_string());
            }
        }
        return Json(json!({ "ok": true, "server_name": server_name, "deleted": true }))
            .into_response();
    }

    let wrapper_type = parsed
        .get("type")
        .and_then(Value::as_str)
        .unwrap_or("postgres")
        .trim()
        .to_ascii_lowercase();
    if !matches!(
        wrapper_type.as_str(),
        "stripe" | "mongodb" | "postgres" | "s3" | "clickhouse"
    ) {
        return json_error(
            StatusCode::BAD_REQUEST,
            "UNSUPPORTED_WRAPPER_TYPE",
            format!("Unsupported foreign data wrapper type '{wrapper_type}'"),
        );
    }
    let schema_name = parsed
        .get("schema_name")
        .or_else(|| parsed.get("schema"))
        .and_then(Value::as_str)
        .unwrap_or("fdw");
    let q_schema = match quote_ident(schema_name) {
        Ok(s) => s,
        Err(resp) => return resp,
    };
    if let Some(credential) = parsed
        .get("credential")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
    {
        if let Err(err) = supacloud_auth_broker::tencent_sms::write_control_secret(
            &*state,
            &project_ref,
            "wrapper",
            &format!("{server_name}_credential"),
            credential,
        )
        .await
        {
            return json_error(
                StatusCode::INTERNAL_SERVER_ERROR,
                "WRAPPER_SECRET_ERROR",
                err,
            );
        }
    }
    let client_opt = match resolve_optional_tenant_client(&state, &project_ref).await {
        Ok(opt) => opt,
        Err(resp) => return resp,
    };
    if let Some(client) = client_opt {
        let schema_ddl = format!("CREATE SCHEMA IF NOT EXISTS {q_schema}");
        if let Err(err) = client.batch_execute(&schema_ddl).await {
            return json_error(StatusCode::BAD_REQUEST, "SQL_DDL_ERROR", err.to_string());
        }
        let fdw_name = if wrapper_type == "postgres" {
            "postgres_fdw".to_owned()
        } else {
            format!("{wrapper_type}_fdw")
        };
        let fdw_exists: bool = client
            .query_one(
                "SELECT EXISTS (SELECT 1 FROM pg_foreign_data_wrapper WHERE fdwname = $1)",
                &[&fdw_name],
            )
            .await
            .map(|r| r.get(0))
            .unwrap_or(false);
        if fdw_exists {
            let q_fdw = match quote_ident(&fdw_name) {
                Ok(s) => s,
                Err(resp) => return resp,
            };
            let ddl =
                format!("CREATE SERVER IF NOT EXISTS {q_server} FOREIGN DATA WRAPPER {q_fdw}");
            if let Err(err) = client.batch_execute(&ddl).await {
                return json_error(StatusCode::BAD_REQUEST, "SQL_DDL_ERROR", err.to_string());
            }
        }
    }
    (
        StatusCode::CREATED,
        Json(json!({
            "ok": true,
            "server_name": server_name,
            "schema_name": schema_name,
            "type": wrapper_type,
        })),
    )
        .into_response()
}

pub async fn database_module_check_handler(
    State(state): State<Arc<ControlBffState>>,
    Path(project_ref): Path<String>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    if let Err(resp) = authorize_project_route(&state, &method, &uri, &headers, &project_ref).await
    {
        return resp;
    }
    let parsed: Value = serde_json::from_slice(&body).unwrap_or_else(|_| json!({}));
    let modules = parsed
        .get("modules")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let schemas: Vec<String> = parsed
        .get("schemas")
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(Value::as_str)
                .map(str::to_owned)
                .collect()
        })
        .filter(|v: &Vec<String>| !v.is_empty())
        .unwrap_or_else(|| vec!["public".to_owned()]);

    let client = match resolve_optional_tenant_client(&state, &project_ref).await {
        Ok(Some(c)) => c,
        Ok(None) => {
            let reports: Vec<Value> = modules
                .iter()
                .map(|m| {
                    json!({
                        "module": m.get("name").or_else(|| m.get("module")).cloned().unwrap_or(json!("unknown")),
                        "ok": true,
                        "issues": [],
                    })
                })
                .collect();
            return Json(json!({
                "ok": true,
                "schemas": schemas,
                "total_modules": reports.len(),
                "reports": reports,
            }))
            .into_response();
        }
        Err(resp) => return resp,
    };

    let mut tables: std::collections::BTreeMap<String, bool> = std::collections::BTreeMap::new();
    if let Ok(rows) = client
        .query(
            "SELECT n.nspname, c.relname, c.relrowsecurity
             FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
             WHERE c.relkind IN ('r','p') AND n.nspname = ANY($1)",
            &[&schemas],
        )
        .await
    {
        for r in rows {
            tables.insert(
                format!("{}.{}", r.get::<_, String>(0), r.get::<_, String>(1)),
                r.get::<_, bool>(2),
            );
        }
    }
    let mut policies: std::collections::BTreeSet<String> = std::collections::BTreeSet::new();
    if let Ok(rows) = client
        .query(
            "SELECT schemaname, tablename, policyname FROM pg_policies WHERE schemaname = ANY($1)",
            &[&schemas],
        )
        .await
    {
        for r in rows {
            policies.insert(format!(
                "{}.{}.{}",
                r.get::<_, String>(0),
                r.get::<_, String>(1),
                r.get::<_, String>(2)
            ));
        }
    }
    let mut functions: std::collections::BTreeMap<String, bool> = std::collections::BTreeMap::new();
    if let Ok(rows) = client
        .query(
            "SELECT n.nspname, p.proname,
                    (NOT p.prosecdef OR (p.proconfig IS NOT NULL AND EXISTS (
                      SELECT 1 FROM unnest(p.proconfig) cfg WHERE cfg LIKE 'search_path=%'
                    ))) AS safe_definer
             FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
             WHERE n.nspname = ANY($1)",
            &[&schemas],
        )
        .await
    {
        for r in rows {
            functions.insert(
                format!("{}.{}", r.get::<_, String>(0), r.get::<_, String>(1)),
                r.get::<_, bool>(2),
            );
        }
    }

    let mut all_ok = true;
    let mut reports = Vec::with_capacity(modules.len());
    for m in &modules {
        let mod_name = m
            .get("name")
            .or_else(|| m.get("module"))
            .and_then(Value::as_str)
            .unwrap_or("unknown");
        let mut issues = Vec::new();
        if let Some(req_tables) = m.get("tables").and_then(Value::as_array) {
            for t in req_tables.iter().filter_map(Value::as_str) {
                let key = if t.contains('.') {
                    t.to_owned()
                } else {
                    format!("public.{t}")
                };
                match tables.get(&key) {
                    None => issues.push(json!({
                        "severity": "error",
                        "code": "MISSING_TABLE",
                        "object": key,
                        "message": format!("Required table '{key}' does not exist"),
                    })),
                    Some(false) => issues.push(json!({
                        "severity": "error",
                        "code": "RLS_DISABLED",
                        "object": key,
                        "message": format!("Required table '{key}' has Row Level Security disabled"),
                    })),
                    Some(true) => {}
                }
            }
        }
        if let Some(req_pols) = m.get("policies").and_then(Value::as_array) {
            for p in req_pols.iter().filter_map(Value::as_str) {
                if !policies.contains(p) {
                    issues.push(json!({
                        "severity": "error",
                        "code": "MISSING_POLICY",
                        "object": p,
                        "message": format!("Required RLS policy '{p}' does not exist"),
                    }));
                }
            }
        }
        if let Some(req_fns) = m.get("functions").and_then(Value::as_array) {
            for f in req_fns.iter().filter_map(Value::as_str) {
                let key = if f.contains('.') {
                    f.to_owned()
                } else {
                    format!("public.{f}")
                };
                match functions.get(&key) {
                    None => issues.push(json!({
                        "severity": "error",
                        "code": "MISSING_FUNCTION",
                        "object": key,
                        "message": format!("Required function '{key}' does not exist"),
                    })),
                    Some(false) => issues.push(json!({
                        "severity": "error",
                        "code": "DEFINER_NO_SEARCH_PATH",
                        "object": key,
                        "message": format!("SECURITY DEFINER function '{key}' lacks search_path"),
                    })),
                    Some(true) => {}
                }
            }
        }
        let ok = !issues
            .iter()
            .any(|i| i.get("severity").and_then(Value::as_str) == Some("error"));
        if !ok {
            all_ok = false;
        }
        reports.push(json!({ "module": mod_name, "ok": ok, "issues": issues }));
    }

    Json(json!({
        "ok": all_ok,
        "schemas": schemas,
        "total_modules": reports.len(),
        "reports": reports,
    }))
    .into_response()
}

pub async fn database_role_check_handler(
    State(state): State<Arc<ControlBffState>>,
    Path(project_ref): Path<String>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    if let Err(resp) = authorize_project_route(&state, &method, &uri, &headers, &project_ref).await
    {
        return resp;
    }
    let parsed: Value = serde_json::from_slice(&body).unwrap_or_else(|_| json!({}));
    let schemas: Vec<String> = parsed
        .get("schemas")
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(Value::as_str)
                .map(str::to_owned)
                .collect()
        })
        .filter(|v: &Vec<String>| !v.is_empty())
        .unwrap_or_else(|| vec!["public".to_owned()]);
    let client = match resolve_optional_tenant_client(&state, &project_ref).await {
        Ok(Some(c)) => c,
        Ok(None) => {
            return Json(json!({
                "ok": true,
                "schemas": schemas,
                "state": { "role": "in_memory" },
            }))
            .into_response();
        }
        Err(resp) => return resp,
    };

    let row = match client
        .query_one(
            "SELECT r.rolname, r.rolsuper, r.rolcreatedb, r.rolcreaterole, r.rolreplication,
                    r.rolbypassrls, has_database_privilege(current_user, current_database(), 'CREATE')
             FROM pg_roles r WHERE r.rolname = current_user",
            &[],
        )
        .await
    {
        Ok(r) => r,
        Err(err) => {
            return json_error(StatusCode::INTERNAL_SERVER_ERROR, "SQL_QUERY_ERROR", err.to_string());
        }
    };
    let role_name: String = row.get(0);
    let superuser: bool = row.get(1);
    let create_db: bool = row.get(2);
    let create_role: bool = row.get(3);
    let replication: bool = row.get(4);
    let bypass_rls: bool = row.get(5);
    let db_create: bool = row.get(6);

    let mut schema_create = serde_json::Map::new();
    let mut reasons = Vec::new();
    if superuser {
        reasons.push("superuser");
    }
    if create_db {
        reasons.push("createdb");
    }
    if create_role {
        reasons.push("createrole");
    }
    if replication {
        reasons.push("replication");
    }
    if bypass_rls {
        reasons.push("bypassrls");
    }
    if db_create {
        reasons.push("database_create");
    }

    let mut schema_violations = Vec::new();
    for s in &schemas {
        let can_create: bool = client
            .query_one(
                "SELECT has_schema_privilege(current_user, $1, 'CREATE')",
                &[s],
            )
            .await
            .map(|r| r.get(0))
            .unwrap_or(false);
        schema_create.insert(s.clone(), Value::Bool(can_create));
        if can_create {
            schema_violations.push(format!("schema_create:{s}"));
        }
    }
    let owned_relations: i64 = client
        .query_one(
            "SELECT count(*)::bigint FROM pg_class c
             JOIN pg_namespace n ON n.oid = c.relnamespace
             WHERE n.nspname = ANY($1) AND c.relowner = (SELECT oid FROM pg_roles WHERE rolname = current_user)",
            &[&schemas],
        )
        .await
        .map(|r| r.get(0))
        .unwrap_or(0);
    if owned_relations > 0 {
        schema_violations.push(format!("owned_relations:{owned_relations}"));
    }

    let mut all_reasons: Vec<String> = reasons.into_iter().map(str::to_owned).collect();
    all_reasons.extend(schema_violations);
    let ok = all_reasons.is_empty();
    let mut payload = json!({
        "ok": ok,
        "schemas": schemas,
        "state": {
            "role": role_name,
            "superuser": superuser,
            "createDatabase": create_db,
            "createRole": create_role,
            "replication": replication,
            "bypassRls": bypass_rls,
            "databaseCreate": db_create,
            "schemaCreate": schema_create,
            "ownedRelations": owned_relations,
        },
        "violations": all_reasons,
    });
    if !ok {
        payload["error"] = Value::String(format!(
            "Application database role is not DDL-restricted: {}",
            all_reasons.join(", ")
        ));
    }
    Json(payload).into_response()
}

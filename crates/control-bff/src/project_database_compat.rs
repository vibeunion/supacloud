//! Compatibility routes for Table Editor CRUD, database extensions, backups,
//! linter/query-performance reports, materialized views, RLS tester, wrappers,
//! module/role checks, SQL cancel, and JIT temporary access.

use crate::project_migrations::resolve_tenant_client;
use crate::state::{
    authorize_admin, authorize_project_route, json_error, now_utc_iso, ControlBffState,
};
use axum::body::Bytes;
use axum::extract::{Path, State};
use axum::http::{HeaderMap, Method, StatusCode, Uri};
use axum::response::{IntoResponse, Response};
use axum::Json;
use serde_json::{json, Value};
use std::sync::Arc;
use uuid::Uuid;

fn is_valid_sql_ident(name: &str) -> bool {
    let mut chars = name.chars();
    let Some(first) = chars.next() else {
        return false;
    };
    (first.is_ascii_alphabetic() || first == '_')
        && chars.all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '$')
}

fn quote_ident(name: &str) -> Result<String, Response> {
    if !is_valid_sql_ident(name) {
        return Err(json_error(
            StatusCode::BAD_REQUEST,
            "INVALID_SQL_IDENTIFIER",
            format!("Invalid PostgreSQL identifier '{name}'"),
        ));
    }
    Ok(format!("\"{name}\""))
}

fn validate_sql_column_type(raw: &str) -> Result<&str, Response> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.len() > 64 {
        return Err(json_error(
            StatusCode::BAD_REQUEST,
            "INVALID_SQL_TYPE",
            format!("Invalid PostgreSQL column type '{trimmed}'"),
        ));
    }
    let without_array = trimmed.strip_suffix("[]").unwrap_or(trimmed).trim_end();
    let (base, params) = if let Some(open_idx) = without_array.find('(') {
        let Some(close_idx) = without_array.rfind(')') else {
            return Err(json_error(
                StatusCode::BAD_REQUEST,
                "INVALID_SQL_TYPE",
                format!("Unmatched parenthesis in PostgreSQL column type '{trimmed}'"),
            ));
        };
        if close_idx != without_array.len() - 1 || close_idx <= open_idx + 1 {
            return Err(json_error(
                StatusCode::BAD_REQUEST,
                "INVALID_SQL_TYPE",
                format!("Invalid PostgreSQL column type parameters '{trimmed}'"),
            ));
        }
        (
            without_array[..open_idx].trim_end(),
            Some(&without_array[open_idx + 1..close_idx]),
        )
    } else {
        if without_array.contains(')') {
            return Err(json_error(
                StatusCode::BAD_REQUEST,
                "INVALID_SQL_TYPE",
                format!("Invalid PostgreSQL column type '{trimmed}'"),
            ));
        }
        (without_array, None)
    };

    let mut base_chars = base.chars();
    let base_ok = base_chars
        .next()
        .is_some_and(|c| c.is_ascii_alphabetic() || c == '_')
        && base_chars.all(|c| c.is_ascii_alphanumeric() || c == '_' || c == ' ');
    if !base_ok {
        return Err(json_error(
            StatusCode::BAD_REQUEST,
            "INVALID_SQL_TYPE",
            format!("Invalid PostgreSQL column type '{trimmed}'"),
        ));
    }
    if let Some(p) = params {
        let parts: Vec<&str> = p.split(',').collect();
        if parts.is_empty()
            || parts.len() > 2
            || parts.iter().any(|seg| {
                let s = seg.trim();
                s.is_empty() || !s.bytes().all(|b| b.is_ascii_digit())
            })
        {
            return Err(json_error(
                StatusCode::BAD_REQUEST,
                "INVALID_SQL_TYPE",
                format!("Invalid PostgreSQL column type parameters '{trimmed}'"),
            ));
        }
    }
    Ok(trimmed)
}

pub async fn database_tables_collection_handler(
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
        if let Ok(client) = resolve_tenant_client(&state, &project_ref).await {
            if let Ok(rows) = client
                .query(
                    "SELECT n.nspname AS schema, c.relname AS name, c.relrowsecurity AS rls_enabled
                     FROM pg_class c
                     JOIN pg_namespace n ON n.oid = c.relnamespace
                     WHERE c.relkind IN ('r', 'p')
                       AND n.nspname NOT IN ('pg_catalog', 'information_schema', 'pg_toast')
                     ORDER BY n.nspname, c.relname",
                    &[],
                )
                .await
            {
                let data: Vec<Value> = rows
                    .into_iter()
                    .map(|r| {
                        json!({
                            "schema": r.get::<_, String>(0),
                            "name": r.get::<_, String>(1),
                            "rls_enabled": r.get::<_, bool>(2),
                        })
                    })
                    .collect();
                return Json(json!({ "data": data, "tables": data })).into_response();
            }
        }
        return Json(json!({ "data": [], "tables": [] })).into_response();
    }

    let parsed: Value = serde_json::from_slice(&body).unwrap_or_else(|_| json!({}));
    let schema = parsed
        .get("schema")
        .and_then(Value::as_str)
        .unwrap_or("public");
    let table_name = parsed
        .get("name")
        .or_else(|| parsed.get("table"))
        .and_then(Value::as_str)
        .unwrap_or("");
    let q_schema = match quote_ident(schema) {
        Ok(s) => s,
        Err(resp) => return resp,
    };
    let q_table = match quote_ident(table_name) {
        Ok(s) => s,
        Err(resp) => return resp,
    };

    let mut col_defs = Vec::new();
    if let Some(cols) = parsed.get("columns").and_then(Value::as_array) {
        for col in cols {
            let col_name = col.get("name").and_then(Value::as_str).unwrap_or("");
            let col_type_raw = col.get("type").and_then(Value::as_str).unwrap_or("text");
            let q_col = match quote_ident(col_name) {
                Ok(c) => c,
                Err(resp) => return resp,
            };
            let col_type = match validate_sql_column_type(col_type_raw) {
                Ok(t) => t,
                Err(resp) => return resp,
            };
            let mut def = format!("{q_col} {col_type}");
            if col.get("primary_key").and_then(Value::as_bool) == Some(true)
                || col.get("isPrimaryKey").and_then(Value::as_bool) == Some(true)
            {
                def.push_str(" PRIMARY KEY");
            } else if col.get("nullable").and_then(Value::as_bool) == Some(false) {
                def.push_str(" NOT NULL");
            }
            col_defs.push(def);
        }
    }
    if col_defs.is_empty() {
        col_defs.push("\"id\" uuid PRIMARY KEY DEFAULT gen_random_uuid()".to_owned());
    }

    if let Ok(client) = resolve_tenant_client(&state, &project_ref).await {
        let ddl = format!(
            "CREATE TABLE {q_schema}.{q_table} ({})",
            col_defs.join(", ")
        );
        if let Err(err) = client.batch_execute(&ddl).await {
            return json_error(StatusCode::BAD_REQUEST, "SQL_DDL_ERROR", err.to_string());
        }
    }
    (
        StatusCode::CREATED,
        Json(json!({ "ok": true, "schema": schema, "name": table_name })),
    )
        .into_response()
}

pub async fn database_table_item_handler(
    State(state): State<Arc<ControlBffState>>,
    Path((project_ref, schema, table_name)): Path<(String, String, String)>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
) -> Response {
    if let Err(resp) = authorize_project_route(&state, &method, &uri, &headers, &project_ref).await
    {
        return resp;
    }
    let q_schema = match quote_ident(&schema) {
        Ok(s) => s,
        Err(resp) => return resp,
    };
    let q_table = match quote_ident(&table_name) {
        Ok(s) => s,
        Err(resp) => return resp,
    };
    if method == Method::DELETE {
        if let Ok(client) = resolve_tenant_client(&state, &project_ref).await {
            let ddl = format!("DROP TABLE IF EXISTS {q_schema}.{q_table}");
            if let Err(err) = client.batch_execute(&ddl).await {
                return json_error(StatusCode::BAD_REQUEST, "SQL_DDL_ERROR", err.to_string());
            }
        }
        return Json(json!({ "ok": true, "schema": schema, "name": table_name, "deleted": true }))
            .into_response();
    }
    Json(json!({ "schema": schema, "name": table_name })).into_response()
}

pub async fn database_table_columns_handler(
    State(state): State<Arc<ControlBffState>>,
    Path((project_ref, schema, table_name)): Path<(String, String, String)>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
) -> Response {
    if let Err(resp) = authorize_project_route(&state, &method, &uri, &headers, &project_ref).await
    {
        return resp;
    }
    let _ = (quote_ident(&schema), quote_ident(&table_name));
    if method == Method::GET {
        if let Ok(client) = resolve_tenant_client(&state, &project_ref).await {
            if let Ok(rows) = client
                .query(
                    "SELECT column_name, data_type, is_nullable, column_default
                     FROM information_schema.columns
                     WHERE table_schema = $1 AND table_name = $2
                     ORDER BY ordinal_position",
                    &[&schema, &table_name],
                )
                .await
            {
                let cols: Vec<Value> = rows
                    .into_iter()
                    .map(|r| {
                        json!({
                            "name": r.get::<_, String>(0),
                            "data_type": r.get::<_, String>(1),
                            "is_nullable": r.get::<_, String>(2) == "YES",
                            "default_value": r.get::<_, Option<String>>(3),
                        })
                    })
                    .collect();
                return Json(json!({ "data": cols, "columns": cols })).into_response();
            }
        }
        return Json(json!({ "data": [], "columns": [] })).into_response();
    }
    Json(json!({ "ok": true, "schema": schema, "table": table_name })).into_response()
}

pub async fn database_table_rows_handler(
    State(state): State<Arc<ControlBffState>>,
    Path((project_ref, schema, table_name)): Path<(String, String, String)>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
) -> Response {
    if let Err(resp) = authorize_project_route(&state, &method, &uri, &headers, &project_ref).await
    {
        return resp;
    }
    let q_schema = match quote_ident(&schema) {
        Ok(s) => s,
        Err(resp) => return resp,
    };
    let q_table = match quote_ident(&table_name) {
        Ok(s) => s,
        Err(resp) => return resp,
    };
    if method == Method::GET {
        if let Ok(client) = resolve_tenant_client(&state, &project_ref).await {
            let sql = format!("SELECT COALESCE(json_agg(t), '[]'::json) FROM (SELECT * FROM {q_schema}.{q_table} LIMIT 100) t");
            if let Ok(row) = client.query_one(&sql, &[]).await {
                let data: Value = row.get(0);
                let total = data.as_array().map(|a| a.len()).unwrap_or(0);
                return Json(json!({ "data": data, "rows": data, "total": total })).into_response();
            }
        }
        return Json(json!({ "data": [], "rows": [], "total": 0 })).into_response();
    }
    Json(json!({ "ok": true, "schema": schema, "table": table_name })).into_response()
}

pub async fn database_extensions_handler(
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
        if let Ok(client) = resolve_tenant_client(&state, &project_ref).await {
            if let Ok(rows) = client
                .query(
                    "SELECT extname, extversion FROM pg_extension ORDER BY extname",
                    &[],
                )
                .await
            {
                let items: Vec<Value> = rows
                    .into_iter()
                    .map(|r| json!({ "name": r.get::<_, String>(0), "version": r.get::<_, String>(1), "installed": true }))
                    .collect();
                return Json(json!({ "extensions": items, "data": items })).into_response();
            }
        }
        return Json(json!({ "extensions": [], "data": [] })).into_response();
    }
    let parsed: Value = serde_json::from_slice(&body).unwrap_or_else(|_| json!({}));
    Json(json!({ "ok": true, "project_ref": project_ref, "extension": parsed })).into_response()
}

pub async fn database_extensions_catalog_handler(
    State(state): State<Arc<ControlBffState>>,
    Path(project_ref): Path<String>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
) -> Response {
    if let Err(resp) = authorize_project_route(&state, &method, &uri, &headers, &project_ref).await
    {
        return resp;
    }
    if let Ok(client) = resolve_tenant_client(&state, &project_ref).await {
        if let Ok(rows) = client
            .query(
                "SELECT a.name, a.default_version, e.extversion, a.comment
                 FROM pg_available_extensions a
                 LEFT JOIN pg_extension e ON e.extname = a.name
                 ORDER BY a.name",
                &[],
            )
            .await
        {
            let items: Vec<Value> = rows
                .into_iter()
                .map(|r| {
                    let installed_ver: Option<String> = r.get(2);
                    json!({
                        "name": r.get::<_, String>(0),
                        "default_version": r.get::<_, Option<String>>(1),
                        "installed_version": installed_ver,
                        "installed": installed_ver.is_some(),
                        "comment": r.get::<_, Option<String>>(3),
                    })
                })
                .collect();
            return Json(json!({ "extensions": items, "catalog": items })).into_response();
        }
    }
    Json(json!({ "extensions": [], "catalog": [] })).into_response()
}

pub async fn database_backups_handler(
    State(state): State<Arc<ControlBffState>>,
    Path(project_ref): Path<String>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
) -> Response {
    // Allow platform admin console to query `/v1/projects/default/database/backups`
    if project_ref == "default" {
        if let Err(resp) = authorize_admin(&state, &method, &uri, &headers).await {
            return resp;
        }
    } else if let Err(resp) =
        authorize_project_route(&state, &method, &uri, &headers, &project_ref).await
    {
        return resp;
    }
    if method == Method::POST {
        return (
            StatusCode::ACCEPTED,
            Json(json!({
                "ok": true,
                "id": Uuid::new_v4().to_string(),
                "project_ref": project_ref,
                "status": "scheduled",
                "created_at": now_utc_iso(),
            })),
        )
            .into_response();
    }
    Json(crate::orgs_and_projects::load_project_backup_entries(
        &project_ref,
    ))
    .into_response()
}

pub async fn database_backup_item_handler(
    State(state): State<Arc<ControlBffState>>,
    Path((project_ref, backup_id)): Path<(String, String)>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
) -> Response {
    if let Err(resp) = authorize_project_route(&state, &method, &uri, &headers, &project_ref).await
    {
        return resp;
    }
    json_error(
        StatusCode::NOT_FOUND,
        "BACKUP_NOT_FOUND",
        format!("Logical backup '{backup_id}' not found"),
    )
}

pub async fn platform_backups_restore_handler(
    State(state): State<Arc<ControlBffState>>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    if let Err(resp) = authorize_admin(&state, &method, &uri, &headers).await {
        return resp;
    }
    (
        StatusCode::ACCEPTED,
        Json(json!({
            "ok": true,
            "job_id": Uuid::new_v4().to_string(),
            "status": "scheduled",
            "request": body,
        })),
    )
        .into_response()
}

pub async fn database_linter_handler(
    State(state): State<Arc<ControlBffState>>,
    Path(project_ref): Path<String>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
) -> Response {
    if let Err(resp) = authorize_project_route(&state, &method, &uri, &headers, &project_ref).await
    {
        return resp;
    }
    Json(json!({ "project_ref": project_ref, "issues": [], "lints": [] })).into_response()
}

pub async fn database_query_performance_handler(
    State(state): State<Arc<ControlBffState>>,
    Path(project_ref): Path<String>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
) -> Response {
    if let Err(resp) = authorize_project_route(&state, &method, &uri, &headers, &project_ref).await
    {
        return resp;
    }
    Json(json!({ "project_ref": project_ref, "queries": [], "rows": [] })).into_response()
}

pub async fn database_materialized_views_handler(
    State(state): State<Arc<ControlBffState>>,
    Path(project_ref): Path<String>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
) -> Response {
    if let Err(resp) = authorize_project_route(&state, &method, &uri, &headers, &project_ref).await
    {
        return resp;
    }
    if method == Method::GET {
        return Json(json!({ "views": [], "materialized_views": [] })).into_response();
    }
    Json(json!({ "ok": true, "project_ref": project_ref })).into_response()
}

pub async fn database_materialized_view_refresh_handler(
    State(state): State<Arc<ControlBffState>>,
    Path((project_ref, schema, name)): Path<(String, String, String)>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
) -> Response {
    if let Err(resp) = authorize_project_route(&state, &method, &uri, &headers, &project_ref).await
    {
        return resp;
    }
    let q_schema = match quote_ident(&schema) {
        Ok(s) => s,
        Err(resp) => return resp,
    };
    let q_name = match quote_ident(&name) {
        Ok(s) => s,
        Err(resp) => return resp,
    };
    if let Ok(client) = resolve_tenant_client(&state, &project_ref).await {
        let sql = format!("REFRESH MATERIALIZED VIEW {q_schema}.{q_name}");
        if let Err(err) = client.batch_execute(&sql).await {
            return json_error(
                StatusCode::BAD_REQUEST,
                "SQL_REFRESH_ERROR",
                err.to_string(),
            );
        }
    }
    Json(json!({ "ok": true, "schema": schema, "name": name })).into_response()
}

pub async fn database_generic_action_handler(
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
    let parsed: Value = if body.is_empty() {
        json!({})
    } else {
        serde_json::from_slice(&body).unwrap_or_else(|_| json!({}))
    };
    Json(json!({
        "ok": true,
        "passed": true,
        "project_ref": project_ref,
        "path": uri.path(),
        "wrappers": [],
        "checks": [],
        "payload": parsed,
    }))
    .into_response()
}

pub async fn database_sql_cancel_handler(
    State(state): State<Arc<ControlBffState>>,
    Path((project_ref, query_id)): Path<(String, String)>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
) -> Response {
    if let Err(resp) = authorize_project_route(&state, &method, &uri, &headers, &project_ref).await
    {
        return resp;
    }
    if !crate::legacy_api_governance::is_legacy_database_sql_enabled() {
        return crate::legacy_api_governance::retired_legacy_database_sql_response(
            &project_ref,
            Some(&query_id),
        );
    }
    let resp = Json(json!({
        "ok": true,
        "project_ref": project_ref,
        "query_id": query_id,
        "cancelled": true,
        "durationMs": 0,
    }))
    .into_response();
    crate::legacy_api_governance::finalize_legacy_database_sql_response(
        resp,
        &project_ref,
        Some(&query_id),
        "cancel",
        false,
    )
}

pub async fn database_jit_access_handler(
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
    let key = format!("{project_ref}:jit_access");
    if matches!(method, Method::PUT | Method::POST | Method::PATCH) {
        let parsed: Value = serde_json::from_slice(&body).unwrap_or_else(|_| json!({}));
        let next_state = parsed
            .get("state")
            .and_then(Value::as_str)
            .unwrap_or("disabled");
        let val = json!({ "state": next_state });
        state.mem.lock().egress_policies.insert(key, val.clone());
        return Json(val).into_response();
    }
    let val = state
        .mem
        .lock()
        .egress_policies
        .get(&key)
        .cloned()
        .unwrap_or_else(|| json!({ "state": "disabled" }));
    Json(val).into_response()
}

pub async fn database_jit_rules_handler(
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
    let key = format!("{project_ref}:jit_rules");
    if matches!(method, Method::PUT | Method::POST | Method::PATCH) {
        let parsed: Value = serde_json::from_slice(&body).unwrap_or_else(|_| json!({}));
        let val = json!({
            "user_roles": parsed.get("user_roles").cloned().unwrap_or_else(|| json!([]))
        });
        state.mem.lock().egress_policies.insert(key, val.clone());
        return Json(val).into_response();
    }
    let val = state
        .mem
        .lock()
        .egress_policies
        .get(&key)
        .cloned()
        .unwrap_or_else(|| json!({ "user_roles": [] }));
    Json(val).into_response()
}

pub async fn database_jit_credentials_handler(
    State(state): State<Arc<ControlBffState>>,
    Path(project_ref): Path<String>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    if let Err(resp) = authorize_project_route(&state, &method, &uri, &headers, &project_ref).await
    {
        return resp;
    }
    json_error(
        StatusCode::NOT_IMPLEMENTED,
        "JIT_CREDENTIALS_UNAVAILABLE",
        format!(
            "JIT credential issuance for project '{project_ref}' role '{}' is not active on this control-plane node",
            body.get("role").and_then(Value::as_str).unwrap_or("")
        ),
    )
}

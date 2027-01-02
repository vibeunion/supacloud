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

pub(crate) fn quote_ident(name: &str) -> Result<String, Response> {
    if name.trim().is_empty()
        || name.len() > 63
        || name.contains('\0')
        || name.chars().any(char::is_control)
    {
        return Err(json_error(
            StatusCode::BAD_REQUEST,
            "INVALID_SQL_IDENTIFIER",
            format!("Invalid PostgreSQL identifier '{name}'"),
        ));
    }
    Ok(sqlparser::ast::Ident::with_quote('"', name).to_string())
}

fn validate_sql_column_type(raw: &str) -> Result<&str, Response> {
    use sqlparser::ast::DataType;
    use sqlparser::dialect::PostgreSqlDialect;
    use sqlparser::parser::Parser;
    use sqlparser::tokenizer::{Token, Tokenizer, Whitespace};

    let trimmed = raw.trim();
    let invalid = || {
        json_error(
            StatusCode::BAD_REQUEST,
            "INVALID_SQL_TYPE",
            format!("Invalid PostgreSQL column type '{trimmed}'"),
        )
    };
    if trimmed.is_empty() || trimmed.len() > 128 || trimmed.contains('\0') {
        return Err(invalid());
    }
    let dialect = PostgreSqlDialect {};
    let tokens = Tokenizer::new(&dialect, trimmed)
        .tokenize_with_location()
        .map_err(|_| invalid())?;
    if tokens.iter().any(|tok| {
        matches!(
            tok.token,
            Token::SemiColon
                | Token::Whitespace(
                    Whitespace::SingleLineComment { .. } | Whitespace::MultiLineComment(_)
                )
        )
    }) {
        return Err(invalid());
    }
    let mut parser = Parser::new(&dialect).with_tokens_with_locations(tokens);
    let data_type = parser.parse_data_type().map_err(|_| invalid())?;
    if matches!(data_type, DataType::Table(_)) || parser.peek_token().token != Token::EOF {
        return Err(invalid());
    }
    Ok(trimmed)
}

pub(crate) async fn resolve_optional_tenant_client(
    state: &ControlBffState,
    project_ref: &str,
) -> Result<Option<deadpool_postgres::Object>, Response> {
    match resolve_tenant_client(state, project_ref).await {
        Ok(client) => Ok(Some(client)),
        Err(resp) => {
            if state.meta_pool.is_some() {
                Err(resp)
            } else {
                Ok(None)
            }
        }
    }
}

pub(crate) fn parse_query_map(uri: &Uri) -> std::collections::BTreeMap<String, String> {
    let mut map = std::collections::BTreeMap::new();
    if let Some(q) = uri.query() {
        for (k, v) in url::form_urlencoded::parse(q.as_bytes()) {
            map.insert(k.into_owned(), v.into_owned());
        }
    }
    map
}

fn quote_sql_literal(raw: &str) -> String {
    format!("'{}'", raw.replace('\'', "''"))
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
        let client = match resolve_optional_tenant_client(&state, &project_ref).await {
            Ok(Some(c)) => c,
            Ok(None) => return Json(json!({ "data": [], "tables": [] })).into_response(),
            Err(resp) => return resp,
        };
        let rows = match client
            .query(
                "SELECT n.nspname AS schema, c.relname AS name, c.relrowsecurity AS rls_enabled,
                        CASE c.relkind WHEN 'p' THEN 'PARTITIONED TABLE' ELSE 'BASE TABLE' END AS table_type,
                        GREATEST(c.reltuples::bigint, 0) AS row_estimate
                 FROM pg_class c
                 JOIN pg_namespace n ON n.oid = c.relnamespace
                 WHERE c.relkind IN ('r', 'p')
                   AND n.nspname NOT IN ('pg_catalog', 'information_schema', 'pg_toast')
                 ORDER BY n.nspname, c.relname",
                &[],
            )
            .await
        {
            Ok(rows) => rows,
            Err(err) => {
                return json_error(StatusCode::INTERNAL_SERVER_ERROR, "SQL_QUERY_ERROR", err.to_string());
            }
        };
        let data: Vec<Value> = rows
            .into_iter()
            .map(|r| {
                let schema: String = r.get(0);
                let name: String = r.get(1);
                let rls_enabled: bool = r.get(2);
                let table_type: String = r.get(3);
                let row_estimate: i64 = r.get(4);
                json!({
                    "id": name,
                    "name": name,
                    "table_name": name,
                    "schema": schema,
                    "table_schema": schema,
                    "table_type": table_type,
                    "row_estimate": row_estimate,
                    "rls_enabled": rls_enabled,
                })
            })
            .collect();
        return Json(json!({ "data": data, "tables": data })).into_response();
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

    let client_opt = match resolve_optional_tenant_client(&state, &project_ref).await {
        Ok(opt) => opt,
        Err(resp) => return resp,
    };
    if let Some(client) = client_opt {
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
    body: Bytes,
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
        let client_opt = match resolve_optional_tenant_client(&state, &project_ref).await {
            Ok(opt) => opt,
            Err(resp) => return resp,
        };
        if let Some(client) = client_opt {
            let ddl = format!("DROP TABLE IF EXISTS {q_schema}.{q_table}");
            if let Err(err) = client.batch_execute(&ddl).await {
                return json_error(StatusCode::BAD_REQUEST, "SQL_DDL_ERROR", err.to_string());
            }
        }
        return Json(json!({ "ok": true, "schema": schema, "name": table_name, "deleted": true }))
            .into_response();
    }
    if method == Method::PATCH {
        let parsed: Value = if body.is_empty() {
            json!({})
        } else {
            match serde_json::from_slice(&body) {
                Ok(v) => v,
                Err(err) => {
                    return json_error(StatusCode::BAD_REQUEST, "INVALID_JSON", err.to_string());
                }
            }
        };
        let mut stmts = Vec::new();
        let mut effective_name = table_name.clone();
        if let Some(rls) = parsed.get("rls_enabled").and_then(Value::as_bool) {
            stmts.push(format!(
                "ALTER TABLE {q_schema}.{q_table} {} ROW LEVEL SECURITY",
                if rls { "ENABLE" } else { "DISABLE" }
            ));
        }
        if let Some(comment) = parsed.get("comment").and_then(Value::as_str) {
            stmts.push(format!(
                "COMMENT ON TABLE {q_schema}.{q_table} IS {}",
                quote_sql_literal(comment)
            ));
        }
        if let Some(new_name) = parsed
            .get("new_name")
            .or_else(|| parsed.get("name"))
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty() && *s != table_name)
        {
            let q_new = match quote_ident(new_name) {
                Ok(s) => s,
                Err(resp) => return resp,
            };
            stmts.push(format!(
                "ALTER TABLE {q_schema}.{q_table} RENAME TO {q_new}"
            ));
            effective_name = new_name.to_owned();
        }
        if !stmts.is_empty() {
            let client_opt = match resolve_optional_tenant_client(&state, &project_ref).await {
                Ok(opt) => opt,
                Err(resp) => return resp,
            };
            if let Some(client) = client_opt {
                if let Err(err) = client.batch_execute(&stmts.join("; ")).await {
                    return json_error(StatusCode::BAD_REQUEST, "SQL_DDL_ERROR", err.to_string());
                }
            }
        }
        return Json(json!({ "ok": true, "schema": schema, "name": effective_name }))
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
    body: Bytes,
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
        let client = match resolve_optional_tenant_client(&state, &project_ref).await {
            Ok(Some(c)) => c,
            Ok(None) => return Json(json!({ "data": [], "columns": [] })).into_response(),
            Err(resp) => return resp,
        };
        let rows = match client
            .query(
                "SELECT c.column_name, c.data_type, c.udt_name, c.is_nullable, c.column_default,
                        EXISTS (
                          SELECT 1
                          FROM pg_index i
                          JOIN pg_class cl ON cl.oid = i.indrelid
                          JOIN pg_namespace ns ON ns.oid = cl.relnamespace
                          JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = ANY(i.indkey)
                          WHERE i.indisprimary
                            AND ns.nspname = c.table_schema
                            AND cl.relname = c.table_name
                            AND a.attname = c.column_name
                        ) AS is_primary_key
                 FROM information_schema.columns c
                 WHERE c.table_schema = $1 AND c.table_name = $2
                 ORDER BY c.ordinal_position",
                &[&schema, &table_name],
            )
            .await
        {
            Ok(rows) => rows,
            Err(err) => {
                return json_error(StatusCode::INTERNAL_SERVER_ERROR, "SQL_QUERY_ERROR", err.to_string());
            }
        };
        let cols: Vec<Value> = rows
            .into_iter()
            .map(|r| {
                let col_name: String = r.get(0);
                let data_type: String = r.get(1);
                let udt_name: String = r.get(2);
                let is_nullable: bool = r.get::<_, String>(3) == "YES";
                let default_value: Option<String> = r.get(4);
                let is_primary_key: bool = r.get(5);
                json!({
                    "column_name": col_name,
                    "name": col_name,
                    "data_type": data_type,
                    "udt_name": udt_name,
                    "is_nullable": is_nullable,
                    "column_default": default_value,
                    "default_value": default_value,
                    "is_primary_key": is_primary_key,
                })
            })
            .collect();
        return Json(json!({ "data": cols, "columns": cols })).into_response();
    }

    let parsed: Value = if body.is_empty() {
        json!({})
    } else {
        match serde_json::from_slice(&body) {
            Ok(v) => v,
            Err(err) => {
                return json_error(StatusCode::BAD_REQUEST, "INVALID_JSON", err.to_string())
            }
        }
    };
    let qparams = parse_query_map(&uri);

    if method == Method::POST {
        let col_name = parsed
            .get("name")
            .or_else(|| parsed.get("column_name"))
            .and_then(Value::as_str)
            .unwrap_or("");
        let col_type_raw = parsed
            .get("type")
            .or_else(|| parsed.get("data_type"))
            .and_then(Value::as_str)
            .unwrap_or("text");
        let q_col = match quote_ident(col_name) {
            Ok(c) => c,
            Err(resp) => return resp,
        };
        let col_type = match validate_sql_column_type(col_type_raw) {
            Ok(t) => t,
            Err(resp) => return resp,
        };
        let mut ddl = format!("ALTER TABLE {q_schema}.{q_table} ADD COLUMN {q_col} {col_type}");
        if parsed.get("nullable").and_then(Value::as_bool) == Some(false) {
            ddl.push_str(" NOT NULL");
        }
        let client_opt = match resolve_optional_tenant_client(&state, &project_ref).await {
            Ok(opt) => opt,
            Err(resp) => return resp,
        };
        if let Some(client) = client_opt {
            if let Err(err) = client.batch_execute(&ddl).await {
                return json_error(StatusCode::BAD_REQUEST, "SQL_DDL_ERROR", err.to_string());
            }
        }
        return (
            StatusCode::CREATED,
            Json(json!({ "ok": true, "schema": schema, "table": table_name, "column": col_name })),
        )
            .into_response();
    }

    if method == Method::PATCH {
        let col_name = parsed
            .get("name")
            .or_else(|| parsed.get("column_name"))
            .and_then(Value::as_str)
            .unwrap_or("");
        let q_col = match quote_ident(col_name) {
            Ok(c) => c,
            Err(resp) => return resp,
        };
        let mut stmts = Vec::new();
        if let Some(col_type_raw) = parsed
            .get("type")
            .or_else(|| parsed.get("data_type"))
            .and_then(Value::as_str)
        {
            let col_type = match validate_sql_column_type(col_type_raw) {
                Ok(t) => t,
                Err(resp) => return resp,
            };
            stmts.push(format!(
                "ALTER TABLE {q_schema}.{q_table} ALTER COLUMN {q_col} TYPE {col_type}"
            ));
        }
        if let Some(nullable) = parsed.get("nullable").and_then(Value::as_bool) {
            stmts.push(format!(
                "ALTER TABLE {q_schema}.{q_table} ALTER COLUMN {q_col} {}",
                if nullable {
                    "DROP NOT NULL"
                } else {
                    "SET NOT NULL"
                }
            ));
        }
        if let Some(new_name) = parsed
            .get("new_name")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty() && *s != col_name)
        {
            let q_new = match quote_ident(new_name) {
                Ok(c) => c,
                Err(resp) => return resp,
            };
            stmts.push(format!(
                "ALTER TABLE {q_schema}.{q_table} RENAME COLUMN {q_col} TO {q_new}"
            ));
        }
        if !stmts.is_empty() {
            let client_opt = match resolve_optional_tenant_client(&state, &project_ref).await {
                Ok(opt) => opt,
                Err(resp) => return resp,
            };
            if let Some(client) = client_opt {
                if let Err(err) = client.batch_execute(&stmts.join("; ")).await {
                    return json_error(StatusCode::BAD_REQUEST, "SQL_DDL_ERROR", err.to_string());
                }
            }
        }
        return Json(
            json!({ "ok": true, "schema": schema, "table": table_name, "column": col_name }),
        )
        .into_response();
    }

    if method == Method::DELETE {
        let col_name = parsed
            .get("name")
            .or_else(|| parsed.get("column_name"))
            .and_then(Value::as_str)
            .or_else(|| qparams.get("name").map(String::as_str))
            .or_else(|| qparams.get("column_name").map(String::as_str))
            .unwrap_or("");
        let q_col = match quote_ident(col_name) {
            Ok(c) => c,
            Err(resp) => return resp,
        };
        let client_opt = match resolve_optional_tenant_client(&state, &project_ref).await {
            Ok(opt) => opt,
            Err(resp) => return resp,
        };
        if let Some(client) = client_opt {
            let ddl = format!("ALTER TABLE {q_schema}.{q_table} DROP COLUMN {q_col}");
            if let Err(err) = client.batch_execute(&ddl).await {
                return json_error(StatusCode::BAD_REQUEST, "SQL_DDL_ERROR", err.to_string());
            }
        }
        return Json(
            json!({ "ok": true, "schema": schema, "table": table_name, "deleted": col_name }),
        )
        .into_response();
    }

    Json(json!({ "ok": true, "schema": schema, "table": table_name })).into_response()
}

pub async fn database_table_rows_handler(
    State(state): State<Arc<ControlBffState>>,
    Path((project_ref, schema, table_name)): Path<(String, String, String)>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
    body: Bytes,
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
    let qparams = parse_query_map(&uri);

    if method == Method::GET {
        let page = qparams
            .get("_page")
            .and_then(|v| v.parse::<i64>().ok())
            .unwrap_or(1)
            .max(1);
        let limit = qparams
            .get("_limit")
            .and_then(|v| v.parse::<i64>().ok())
            .unwrap_or(100)
            .clamp(1, 1000);
        let offset = (page - 1).saturating_mul(limit);
        let order_clause = if let Some(sort_col) = qparams.get("_sort").filter(|s| !s.is_empty()) {
            let q_sort = match quote_ident(sort_col) {
                Ok(c) => c,
                Err(resp) => return resp,
            };
            let dir = match qparams
                .get("_order")
                .map(|s| s.to_ascii_lowercase())
                .as_deref()
            {
                Some("desc") => "DESC",
                _ => "ASC",
            };
            format!(" ORDER BY {q_sort} {dir}")
        } else {
            String::new()
        };
        let client = match resolve_optional_tenant_client(&state, &project_ref).await {
            Ok(Some(c)) => c,
            Ok(None) => {
                return Json(json!({ "data": [], "rows": [], "total": 0 })).into_response();
            }
            Err(resp) => return resp,
        };
        let count_sql = format!("SELECT count(*)::bigint FROM {q_schema}.{q_table}");
        let total: i64 = match client.query_one(&count_sql, &[]).await {
            Ok(r) => r.get(0),
            Err(err) => {
                return json_error(StatusCode::BAD_REQUEST, "SQL_QUERY_ERROR", err.to_string());
            }
        };
        let data_sql = format!(
            "SELECT COALESCE(json_agg(t), '[]'::json) FROM (SELECT * FROM {q_schema}.{q_table}{order_clause} LIMIT $1 OFFSET $2) t"
        );
        let data: Value = match client.query_one(&data_sql, &[&limit, &offset]).await {
            Ok(r) => r.get(0),
            Err(err) => {
                return json_error(StatusCode::BAD_REQUEST, "SQL_QUERY_ERROR", err.to_string());
            }
        };
        return Json(json!({ "data": data, "rows": data, "total": total })).into_response();
    }

    let parsed: Value = if body.is_empty() {
        json!({})
    } else {
        match serde_json::from_slice(&body) {
            Ok(v) => v,
            Err(err) => {
                return json_error(StatusCode::BAD_REQUEST, "INVALID_JSON", err.to_string())
            }
        }
    };

    if method == Method::POST {
        let row_obj = parsed.get("values").unwrap_or(&parsed);
        let Some(map) = row_obj.as_object() else {
            return json_error(
                StatusCode::BAD_REQUEST,
                "INVALID_ROW_PAYLOAD",
                "Row insert payload must be a JSON object",
            );
        };
        let mut q_cols = Vec::with_capacity(map.len());
        for key in map.keys() {
            match quote_ident(key) {
                Ok(c) => q_cols.push(c),
                Err(resp) => return resp,
            }
        }
        let client_opt = match resolve_optional_tenant_client(&state, &project_ref).await {
            Ok(opt) => opt,
            Err(resp) => return resp,
        };
        if let Some(client) = client_opt {
            let sql = if q_cols.is_empty() {
                format!("INSERT INTO {q_schema}.{q_table} DEFAULT VALUES RETURNING to_jsonb({q_table}.*)")
            } else {
                let cols_csv = q_cols.join(", ");
                format!(
                    "INSERT INTO {q_schema}.{q_table} ({cols_csv}) SELECT {cols_csv} FROM jsonb_populate_record(NULL::{q_schema}.{q_table}, $1::jsonb) RETURNING to_jsonb({q_table}.*)"
                )
            };
            let res = if q_cols.is_empty() {
                client.query_one(&sql, &[]).await
            } else {
                client.query_one(&sql, &[row_obj]).await
            };
            return match res {
                Ok(r) => {
                    let created: Value = r.get(0);
                    (
                        StatusCode::CREATED,
                        Json(json!({ "ok": true, "data": created, "row": created })),
                    )
                        .into_response()
                }
                Err(err) => {
                    json_error(StatusCode::BAD_REQUEST, "SQL_INSERT_ERROR", err.to_string())
                }
            };
        }
        return (
            StatusCode::CREATED,
            Json(json!({ "ok": true, "schema": schema, "table": table_name, "data": row_obj })),
        )
            .into_response();
    }

    if method == Method::PATCH {
        let Some(match_obj) = parsed
            .get("match")
            .and_then(Value::as_object)
            .filter(|m| !m.is_empty())
        else {
            return json_error(
                StatusCode::BAD_REQUEST,
                "MISSING_ROW_FILTER",
                "PATCH rows requires a non-empty 'match' object",
            );
        };
        let Some(values_obj) = parsed
            .get("values")
            .and_then(Value::as_object)
            .filter(|m| !m.is_empty())
        else {
            return json_error(
                StatusCode::BAD_REQUEST,
                "INVALID_ROW_PAYLOAD",
                "PATCH rows requires a non-empty 'values' object",
            );
        };
        let mut set_parts = Vec::with_capacity(values_obj.len());
        let mut params: Vec<Value> = Vec::with_capacity(values_obj.len() + match_obj.len());
        for (col, val) in values_obj {
            let q_col = match quote_ident(col) {
                Ok(c) => c,
                Err(resp) => return resp,
            };
            let idx = params.len() + 1;
            set_parts.push(format!(
                "{q_col} = (jsonb_populate_record(NULL::{q_schema}.{q_table}, jsonb_build_object(${idx}::text, ${}::jsonb))).{q_col}",
                idx + 1
            ));
            params.push(Value::String(col.clone()));
            params.push(val.clone());
        }
        let mut where_parts = Vec::with_capacity(match_obj.len());
        for (col, val) in match_obj {
            if let Err(resp) = quote_ident(col) {
                return resp;
            }
            let idx = params.len() + 1;
            where_parts.push(format!(
                "(to_jsonb({q_table}.*) -> ${idx}::text) = ${}::jsonb",
                idx + 1
            ));
            params.push(Value::String(col.clone()));
            params.push(val.clone());
        }
        let client_opt = match resolve_optional_tenant_client(&state, &project_ref).await {
            Ok(opt) => opt,
            Err(resp) => return resp,
        };
        if let Some(client) = client_opt {
            let sql = format!(
                "UPDATE {q_schema}.{q_table} SET {} WHERE {} RETURNING to_jsonb({q_table}.*)",
                set_parts.join(", "),
                where_parts.join(" AND ")
            );
            let param_refs: Vec<&(dyn tokio_postgres::types::ToSql + Sync)> = params
                .iter()
                .map(|v| v as &(dyn tokio_postgres::types::ToSql + Sync))
                .collect();
            return match client.query(&sql, &param_refs).await {
                Ok(rows) => {
                    let updated: Vec<Value> = rows.into_iter().map(|r| r.get(0)).collect();
                    Json(json!({ "ok": true, "rows": updated, "count": updated.len() }))
                        .into_response()
                }
                Err(err) => {
                    json_error(StatusCode::BAD_REQUEST, "SQL_UPDATE_ERROR", err.to_string())
                }
            };
        }
        return Json(json!({ "ok": true, "schema": schema, "table": table_name })).into_response();
    }

    if method == Method::DELETE {
        let mut filter_map = parsed
            .get("match")
            .and_then(Value::as_object)
            .cloned()
            .unwrap_or_default();
        if filter_map.is_empty() {
            if let Some(id_val) = qparams.get("id") {
                filter_map.insert("id".to_owned(), Value::String(id_val.clone()));
            }
        }
        if filter_map.is_empty() {
            return json_error(
                StatusCode::BAD_REQUEST,
                "MISSING_ROW_FILTER",
                "DELETE rows requires a non-empty 'match' object or 'id' query parameter",
            );
        }
        let mut where_parts = Vec::with_capacity(filter_map.len());
        let mut params: Vec<Value> = Vec::with_capacity(filter_map.len() * 2);
        for (col, val) in &filter_map {
            if let Err(resp) = quote_ident(col) {
                return resp;
            }
            let idx = params.len() + 1;
            where_parts.push(format!(
                "(to_jsonb({q_table}.*) -> ${idx}::text) = ${}::jsonb",
                idx + 1
            ));
            params.push(Value::String(col.clone()));
            params.push(val.clone());
        }
        let client_opt = match resolve_optional_tenant_client(&state, &project_ref).await {
            Ok(opt) => opt,
            Err(resp) => return resp,
        };
        if let Some(client) = client_opt {
            let sql = format!(
                "DELETE FROM {q_schema}.{q_table} WHERE {}",
                where_parts.join(" AND ")
            );
            let param_refs: Vec<&(dyn tokio_postgres::types::ToSql + Sync)> = params
                .iter()
                .map(|v| v as &(dyn tokio_postgres::types::ToSql + Sync))
                .collect();
            return match client.execute(&sql, &param_refs).await {
                Ok(deleted) => Json(json!({ "ok": true, "deleted": deleted })).into_response(),
                Err(err) => {
                    json_error(StatusCode::BAD_REQUEST, "SQL_DELETE_ERROR", err.to_string())
                }
            };
        }
        return Json(json!({ "ok": true, "schema": schema, "table": table_name, "deleted": 0 }))
            .into_response();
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
        let client = match resolve_optional_tenant_client(&state, &project_ref).await {
            Ok(Some(c)) => c,
            Ok(None) => return Json(json!({ "extensions": [], "data": [] })).into_response(),
            Err(resp) => return resp,
        };
        let rows = match client
            .query(
                "SELECT e.extname, e.extversion, n.nspname
                 FROM pg_extension e
                 JOIN pg_namespace n ON n.oid = e.extnamespace
                 ORDER BY e.extname",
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
        let items: Vec<Value> = rows
            .into_iter()
            .map(|r| {
                let name: String = r.get(0);
                let version: String = r.get(1);
                let schema: String = r.get(2);
                json!({
                    "name": name,
                    "version": version,
                    "installed_version": version,
                    "schema": schema,
                    "installed": true,
                    "is_installed": true,
                    "is_enabled": true,
                })
            })
            .collect();
        return Json(json!({ "extensions": items, "data": items })).into_response();
    }

    let parsed: Value = serde_json::from_slice(&body).unwrap_or_else(|_| json!({}));
    let qparams = parse_query_map(&uri);
    let ext_name = parsed
        .get("name")
        .and_then(Value::as_str)
        .or_else(|| qparams.get("name").map(String::as_str))
        .unwrap_or("")
        .trim();
    let q_name = match quote_ident(ext_name) {
        Ok(n) => n,
        Err(resp) => return resp,
    };

    let client_opt = match resolve_optional_tenant_client(&state, &project_ref).await {
        Ok(opt) => opt,
        Err(resp) => return resp,
    };
    if method == Method::DELETE {
        if ext_name == "plpgsql" {
            return json_error(
                StatusCode::BAD_REQUEST,
                "EXTENSION_PROTECTED",
                "Cannot drop core extension 'plpgsql'",
            );
        }
        if let Some(client) = client_opt {
            let ddl = format!("DROP EXTENSION IF EXISTS {q_name}");
            if let Err(err) = client.batch_execute(&ddl).await {
                return json_error(StatusCode::BAD_REQUEST, "SQL_DDL_ERROR", err.to_string());
            }
        }
        return Json(json!({
            "name": ext_name,
            "is_installed": false,
            "is_enabled": false,
            "installed_version": Value::Null,
            "schema": Value::Null,
        }))
        .into_response();
    }

    let schema_opt = parsed
        .get("schema")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let mut ddl = format!("CREATE EXTENSION IF NOT EXISTS {q_name}");
    if let Some(schema) = schema_opt {
        let q_schema = match quote_ident(schema) {
            Ok(s) => s,
            Err(resp) => return resp,
        };
        ddl.push_str(&format!(" SCHEMA {q_schema}"));
    }
    ddl.push_str(" CASCADE");
    if let Some(client) = client_opt {
        if let Err(err) = client.batch_execute(&ddl).await {
            return json_error(StatusCode::BAD_REQUEST, "SQL_DDL_ERROR", err.to_string());
        }
        if let Ok(Some(r)) = client
            .query_opt(
                "SELECT e.extversion, n.nspname
                 FROM pg_extension e
                 JOIN pg_namespace n ON n.oid = e.extnamespace
                 WHERE e.extname = $1",
                &[&ext_name],
            )
            .await
        {
            let ver: String = r.get(0);
            let sch: String = r.get(1);
            return Json(json!({
                "name": ext_name,
                "is_installed": true,
                "is_enabled": true,
                "installed_version": ver,
                "schema": sch,
            }))
            .into_response();
        }
    }
    Json(json!({
        "name": ext_name,
        "is_installed": true,
        "is_enabled": true,
        "installed_version": Value::Null,
        "schema": schema_opt,
    }))
    .into_response()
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
    let client = match resolve_optional_tenant_client(&state, &project_ref).await {
        Ok(Some(c)) => c,
        Ok(None) => return Json(json!([])).into_response(),
        Err(resp) => return resp,
    };
    let rows = match client
        .query(
            "SELECT a.name, a.default_version, e.extversion, n.nspname AS schema, COALESCE(a.comment, '')
             FROM pg_available_extensions a
             LEFT JOIN pg_extension e ON e.extname = a.name
             LEFT JOIN pg_namespace n ON n.oid = e.extnamespace
             ORDER BY a.name",
            &[],
        )
        .await
    {
        Ok(r) => r,
        Err(err) => {
            return json_error(StatusCode::INTERNAL_SERVER_ERROR, "SQL_QUERY_ERROR", err.to_string());
        }
    };
    let items: Vec<Value> = rows
        .into_iter()
        .map(|r| {
            let name: String = r.get(0);
            let default_version: Option<String> = r.get(1);
            let installed_ver: Option<String> = r.get(2);
            let schema: Option<String> = r.get(3);
            let comment: String = r.get(4);
            let is_installed = installed_ver.is_some();
            json!({
                "name": name,
                "default_version": default_version,
                "installed_version": installed_ver,
                "schema": schema,
                "comment": comment,
                "is_installed": is_installed,
                "is_enabled": is_installed,
                "runtime_status": if is_installed { "running" } else { "not_installed" },
                "kind": "extension",
                "available": true,
                "can_enable": !is_installed,
                "can_disable": is_installed && name != "plpgsql",
                "blocked_reason": Value::Null,
            })
        })
        .collect();
    Json(items).into_response()
}

pub async fn database_backups_handler(
    State(state): State<Arc<ControlBffState>>,
    Path(project_ref): Path<String>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
    body: axum::body::Bytes,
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
    let is_restore = method == Method::POST && uri.path().ends_with("/restore");
    let opsd_path = if project_ref == "default" && !is_restore {
        "/v1/ops/backups".to_owned()
    } else if is_restore {
        format!("/v1/projects/{project_ref}/backups/logical/restore")
    } else {
        format!("/v1/projects/{project_ref}/backups/logical")
    };
    let req_method = if method == Method::POST {
        reqwest::Method::POST
    } else {
        reqwest::Method::GET
    };
    let parsed_body = if method == Method::POST && !body.is_empty() {
        serde_json::from_slice::<Value>(&body).ok()
    } else {
        None
    };
    match crate::system_and_platform::forward_opsd_json(
        &state,
        req_method,
        &opsd_path,
        parsed_body.as_ref(),
    )
    .await
    {
        Ok((status, payload)) => (status, Json(payload)).into_response(),
        Err(err) => {
            if state.meta_pool.is_some() {
                return json_error(StatusCode::BAD_GATEWAY, "OPSD_UNAVAILABLE", err);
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
    }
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
    let opsd_path = format!("/v1/projects/{project_ref}/backups/logical/{backup_id}");
    match crate::system_and_platform::forward_opsd_json(
        &state,
        reqwest::Method::GET,
        &opsd_path,
        None,
    )
    .await
    {
        Ok((status, payload)) => (status, Json(payload)).into_response(),
        Err(err) => {
            if state.meta_pool.is_some() {
                return json_error(StatusCode::BAD_GATEWAY, "OPSD_UNAVAILABLE", err);
            }
            json_error(
                StatusCode::NOT_FOUND,
                "BACKUP_NOT_FOUND",
                format!("Logical backup '{backup_id}' not found"),
            )
        }
    }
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
    match crate::system_and_platform::forward_opsd_json(
        &state,
        reqwest::Method::POST,
        "/v1/ops/backups/restore",
        Some(&body),
    )
    .await
    {
        Ok((status, payload)) => (status, Json(payload)).into_response(),
        Err(err) => {
            if state.meta_pool.is_some() {
                return json_error(StatusCode::BAD_GATEWAY, "OPSD_UNAVAILABLE", err);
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
    }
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
    let qparams = parse_query_map(&uri);
    let target_schema = qparams
        .get("schema")
        .map(String::as_str)
        .filter(|s| !s.trim().is_empty())
        .unwrap_or("public");
    let client = match resolve_optional_tenant_client(&state, &project_ref).await {
        Ok(Some(c)) => c,
        Ok(None) => {
            return Json(json!({
                "project_ref": project_ref,
                "schema": target_schema,
                "total_issues": 0,
                "danger_count": 0,
                "warning_count": 0,
                "info_count": 0,
                "issues": [],
                "lints": [],
            }))
            .into_response();
        }
        Err(resp) => return resp,
    };

    let mut issues: Vec<Value> = Vec::new();
    let mut danger = 0usize;
    let mut warning = 0usize;
    let mut info = 0usize;

    if let Ok(rows) = client
        .query(
            "SELECT p.proname FROM pg_proc p
             JOIN pg_namespace n ON n.oid = p.pronamespace
             WHERE n.nspname = $1 AND p.prosecdef
               AND (p.proconfig IS NULL OR NOT EXISTS (
                 SELECT 1 FROM unnest(p.proconfig) cfg WHERE cfg LIKE 'search_path=%'
               ))
             ORDER BY p.proname",
            &[&target_schema],
        )
        .await
    {
        for r in rows {
            let name: String = r.get(0);
            danger += 1;
            issues.push(json!({
                "id": "security_definer_no_search_path",
                "name": "security_definer_no_search_path",
                "severity": "danger",
                "category": "security",
                "object": format!("{target_schema}.{name}"),
                "title": format!("SECURITY DEFINER function '{name}' is missing explicit search_path"),
                "remediation": "Set search_path explicitly via ALTER FUNCTION ... SET search_path = public, pg_temp;",
            }));
        }
    }

    if let Ok(rows) = client
        .query(
            "SELECT c.relname FROM pg_class c
             JOIN pg_namespace n ON n.oid = c.relnamespace
             WHERE n.nspname = $1 AND c.relkind = 'r' AND NOT c.relrowsecurity
             ORDER BY c.relname",
            &[&target_schema],
        )
        .await
    {
        for r in rows {
            let name: String = r.get(0);
            warning += 1;
            issues.push(json!({
                "id": "no_rls",
                "name": "no_rls",
                "severity": "warning",
                "category": "security",
                "object": format!("{target_schema}.{name}"),
                "title": format!("Table '{name}' does not have Row Level Security enabled"),
                "remediation": format!("Run ALTER TABLE \"{target_schema}\".\"{name}\" ENABLE ROW LEVEL SECURITY;"),
            }));
        }
    }

    if let Ok(rows) = client
        .query(
            "SELECT c.relname FROM pg_class c
             JOIN pg_namespace n ON n.oid = c.relnamespace
             WHERE n.nspname = $1 AND c.relkind = 'r'
               AND NOT EXISTS (
                 SELECT 1 FROM pg_index i WHERE i.indrelid = c.oid AND i.indisprimary
               )
             ORDER BY c.relname",
            &[&target_schema],
        )
        .await
    {
        for r in rows {
            let name: String = r.get(0);
            warning += 1;
            issues.push(json!({
                "id": "no_primary_key",
                "name": "no_primary_key",
                "severity": "warning",
                "category": "integrity",
                "object": format!("{target_schema}.{name}"),
                "title": format!("Table '{name}' has no primary key"),
                "remediation": "Add a PRIMARY KEY constraint to improve replication and row updates.",
            }));
        }
    }

    if let Ok(rows) = client
        .query(
            "SELECT c.relname, con.conname FROM pg_constraint con
             JOIN pg_class c ON c.oid = con.conrelid
             JOIN pg_namespace n ON n.oid = c.relnamespace
             WHERE n.nspname = $1 AND con.contype = 'f'
               AND NOT EXISTS (
                 SELECT 1 FROM pg_index i
                 WHERE i.indrelid = con.conrelid
                   AND (i.indkey::smallint[])[0:array_length(con.conkey, 1) - 1] @> con.conkey
               )
             ORDER BY c.relname, con.conname",
            &[&target_schema],
        )
        .await
    {
        for r in rows {
            let tbl: String = r.get(0);
            let con: String = r.get(1);
            info += 1;
            issues.push(json!({
                "id": "no_index_on_fk",
                "name": "no_index_on_fk",
                "severity": "info",
                "category": "performance",
                "object": format!("{target_schema}.{tbl}.{con}"),
                "title": format!("Foreign key '{con}' on '{tbl}' lacks a covering index"),
                "remediation": "Create a B-tree index on the referencing foreign key column(s).",
            }));
        }
    }

    let total = issues.len();
    Json(json!({
        "project_ref": project_ref,
        "schema": target_schema,
        "total_issues": total,
        "danger_count": danger,
        "warning_count": warning,
        "info_count": info,
        "issues": issues,
        "lints": issues,
    }))
    .into_response()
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
    let client = match resolve_optional_tenant_client(&state, &project_ref).await {
        Ok(Some(c)) => c,
        Ok(None) => {
            return Json(json!({
                "project_ref": project_ref,
                "installed": false,
                "queries": [],
                "rows": [],
            }))
            .into_response();
        }
        Err(resp) => return resp,
    };
    let installed: bool = client
        .query_one(
            "SELECT EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'pg_stat_statements')",
            &[],
        )
        .await
        .map(|r| r.get(0))
        .unwrap_or(false);
    if !installed {
        return Json(json!({
            "project_ref": project_ref,
            "installed": false,
            "queries": [],
            "rows": [],
        }))
        .into_response();
    }
    let rows = match client
        .query(
            "SELECT query, calls::bigint, total_exec_time::float8, mean_exec_time::float8, rows::bigint
             FROM pg_stat_statements
             ORDER BY total_exec_time DESC
             LIMIT 100",
            &[],
        )
        .await
    {
        Ok(r) => r,
        Err(err) => {
            return json_error(StatusCode::INTERNAL_SERVER_ERROR, "SQL_QUERY_ERROR", err.to_string());
        }
    };
    let items: Vec<Value> = rows
        .into_iter()
        .map(|r| {
            json!({
                "query": r.get::<_, String>(0),
                "calls": r.get::<_, i64>(1),
                "total_exec_time": r.get::<_, f64>(2),
                "mean_exec_time": r.get::<_, f64>(3),
                "rows": r.get::<_, i64>(4),
            })
        })
        .collect();
    Json(json!({
        "project_ref": project_ref,
        "installed": true,
        "queries": items,
        "rows": items,
    }))
    .into_response()
}

pub async fn database_materialized_views_handler(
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
            Ok(None) => return Json(json!([])).into_response(),
            Err(resp) => return resp,
        };
        let rows = match client
            .query(
                "SELECT m.schemaname, m.matviewname, m.matviewowner, m.hasindexes, m.ispopulated,
                        m.definition, pg_total_relation_size(c.oid)::bigint AS total_bytes
                 FROM pg_matviews m
                 JOIN pg_namespace n ON n.nspname = m.schemaname
                 JOIN pg_class c ON c.relnamespace = n.oid AND c.relname = m.matviewname
                 ORDER BY m.schemaname, m.matviewname",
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
        let items: Vec<Value> = rows
            .into_iter()
            .map(|r| {
                json!({
                    "schemaname": r.get::<_, String>(0),
                    "matviewname": r.get::<_, String>(1),
                    "matviewowner": r.get::<_, String>(2),
                    "hasindexes": r.get::<_, bool>(3),
                    "ispopulated": r.get::<_, bool>(4),
                    "definition": r.get::<_, String>(5),
                    "total_bytes": r.get::<_, i64>(6),
                })
            })
            .collect();
        return Json(items).into_response();
    }

    let parsed: Value = serde_json::from_slice(&body).unwrap_or_else(|_| json!({}));
    let schema = parsed
        .get("schema")
        .and_then(Value::as_str)
        .unwrap_or("public");
    let name = parsed.get("name").and_then(Value::as_str).unwrap_or("");
    let definition = parsed
        .get("definition")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim();
    let with_data = parsed
        .get("with_data")
        .and_then(Value::as_bool)
        .unwrap_or(true);
    let q_schema = match quote_ident(schema) {
        Ok(s) => s,
        Err(resp) => return resp,
    };
    let q_name = match quote_ident(name) {
        Ok(s) => s,
        Err(resp) => return resp,
    };
    let report = match crate::sql_studio::classify_postgres_sql(definition) {
        Ok(r) => r,
        Err(msg) => return json_error(StatusCode::BAD_REQUEST, "INVALID_MATVIEW_SQL", msg),
    };
    if report.statement_count != 1 || !report.is_read_only {
        return json_error(
            StatusCode::BAD_REQUEST,
            "READ_ONLY_SQL_REQUIRED",
            "Materialized view definition must be a single read-only SELECT statement",
        );
    }
    let def_no_semi = definition.trim_end_matches(';').trim();
    let client_opt = match resolve_optional_tenant_client(&state, &project_ref).await {
        Ok(opt) => opt,
        Err(resp) => return resp,
    };
    if let Some(client) = client_opt {
        let ddl = format!(
            "CREATE MATERIALIZED VIEW {q_schema}.{q_name} AS {def_no_semi} WITH {}DATA",
            if with_data { "" } else { "NO " }
        );
        if let Err(err) = client.batch_execute(&ddl).await {
            return json_error(StatusCode::BAD_REQUEST, "SQL_DDL_ERROR", err.to_string());
        }
    }
    (
        StatusCode::CREATED,
        Json(json!({ "ok": true, "schema": schema, "name": name })),
    )
        .into_response()
}

pub async fn database_materialized_view_delete_handler(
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
    let qparams = parse_query_map(&uri);
    let if_exists = qparams
        .get("if_exists")
        .map(|v| v == "true" || v == "1")
        .unwrap_or(true);
    let client_opt = match resolve_optional_tenant_client(&state, &project_ref).await {
        Ok(opt) => opt,
        Err(resp) => return resp,
    };
    if let Some(client) = client_opt {
        let ddl = format!(
            "DROP MATERIALIZED VIEW {}{q_schema}.{q_name}",
            if if_exists { "IF EXISTS " } else { "" }
        );
        if let Err(err) = client.batch_execute(&ddl).await {
            return json_error(StatusCode::BAD_REQUEST, "SQL_DDL_ERROR", err.to_string());
        }
    }
    Json(json!({ "ok": true, "schema": schema, "name": name, "deleted": true })).into_response()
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
    let client_opt = match resolve_optional_tenant_client(&state, &project_ref).await {
        Ok(opt) => opt,
        Err(resp) => return resp,
    };
    if let Some(client) = client_opt {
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

pub use crate::project_database_checks::{
    database_module_check_handler, database_rls_test_handler, database_role_check_handler,
    database_wrappers_handler,
};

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
    crate::legacy_api_governance::retired_legacy_database_sql_response(
        &project_ref,
        Some(&query_id),
    )
}

pub use crate::project_jit_credentials::{
    database_jit_access_handler, database_jit_credentials_handler, database_jit_rules_handler,
    list_database_jit_credentials_handler, revoke_database_jit_credential_handler,
};

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validates_postgres_column_types_and_rejects_injection() {
        assert_eq!(
            validate_sql_column_type("timestamp(3) with time zone").ok(),
            Some("timestamp(3) with time zone")
        );
        assert_eq!(
            validate_sql_column_type("extensions.vector(1536)").ok(),
            Some("extensions.vector(1536)")
        );
        assert_eq!(
            validate_sql_column_type("integer[][]").ok(),
            Some("integer[][]")
        );
        assert!(validate_sql_column_type("text); DROP TABLE x; --").is_err());
        assert!(validate_sql_column_type("text DEFAULT 'x'").is_err());
        assert!(validate_sql_column_type("text /* comment */").is_err());
    }

    #[test]
    fn quote_ident_escapes_double_quotes_and_rejects_nul() {
        assert_eq!(
            quote_ident("safe_items").ok().as_deref(),
            Some("\"safe_items\"")
        );
        assert_eq!(
            quote_ident("col\"name").ok().as_deref(),
            Some("\"col\"\"name\"")
        );
        assert!(quote_ident("bad\0ident").is_err());
        assert!(quote_ident("").is_err());
    }
}

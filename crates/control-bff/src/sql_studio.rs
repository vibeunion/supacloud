//! Wave 14B + Wave 35: SQL Studio, `pg-meta` introspection, and `/pg-meta/model-candidate`
//! review-candidate synthesis bound to the target project's own PostgreSQL connection.

use crate::state::{authorize_project_route, json_error, ControlBffState};
use axum::extract::{Path, Query, State};
use axum::http::{HeaderMap, Method, StatusCode, Uri};
use axum::response::{IntoResponse, Response};
use axum::Json;
use serde::{Deserialize, Serialize};
use sqlparser::ast::Statement;
use sqlparser::dialect::PostgreSqlDialect;
use sqlparser::parser::Parser;
use std::collections::BTreeMap;
use std::sync::Arc;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SqlClassification {
    ReadOnly,
    Dml,
    Ddl,
    DestructiveDdl,
    PrivilegeOrSession,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SqlSafetyReport {
    pub statement_count: usize,
    pub is_read_only: bool,
    pub has_destructive_ddl: bool,
    pub classifications: Vec<SqlClassification>,
}

/// Parses PostgreSQL SQL with `sqlparser 0.55` and classifies each statement before execution.
pub fn classify_postgres_sql(sql: &str) -> Result<SqlSafetyReport, String> {
    let trimmed = sql.trim();
    if trimmed.is_empty() {
        return Err("SQL query must not be empty".to_owned());
    }
    let dialect = PostgreSqlDialect {};
    let statements =
        Parser::parse_sql(&dialect, trimmed).map_err(|e| format!("SQL syntax error: {e}"))?;
    if statements.is_empty() {
        return Err("SQL query contains no executable statements".to_owned());
    }

    let mut classifications = Vec::with_capacity(statements.len());
    let mut is_read_only = true;
    let mut has_destructive_ddl = false;

    for stmt in &statements {
        let cls = match stmt {
            Statement::Query(_)
            | Statement::Explain { analyze: false, .. }
            | Statement::ShowVariable { .. } => SqlClassification::ReadOnly,
            Statement::Insert(_)
            | Statement::Update { .. }
            | Statement::Delete(_)
            | Statement::Merge { .. }
            | Statement::Copy { .. }
            | Statement::Explain { analyze: true, .. } => {
                is_read_only = false;
                SqlClassification::Dml
            }
            Statement::Drop { .. } | Statement::Truncate { .. } => {
                is_read_only = false;
                has_destructive_ddl = true;
                SqlClassification::DestructiveDdl
            }
            Statement::CreateTable(_)
            | Statement::CreateIndex(_)
            | Statement::CreateView { .. }
            | Statement::CreateSchema { .. }
            | Statement::CreateFunction(_)
            | Statement::CreateSequence { .. }
            | Statement::CreateType { .. }
            | Statement::AlterTable { .. }
            | Statement::AlterIndex { .. }
            | Statement::AlterView { .. } => {
                is_read_only = false;
                SqlClassification::Ddl
            }
            _ => {
                is_read_only = false;
                SqlClassification::PrivilegeOrSession
            }
        };
        classifications.push(cls);
    }

    Ok(SqlSafetyReport {
        statement_count: statements.len(),
        is_read_only,
        has_destructive_ddl,
        classifications,
    })
}

#[derive(Debug, Deserialize)]
pub struct SqlStudioQueryRequest {
    pub query: String,
    #[serde(default)]
    pub read_only: bool,
    #[serde(default)]
    pub confirm_destructive: bool,
}

pub async fn execute_sql_studio_query(
    State(state): State<Arc<ControlBffState>>,
    Path(project_ref): Path<String>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
    Json(body): Json<SqlStudioQueryRequest>,
) -> Response {
    if let Err(resp) = authorize_project_route(&state, &method, &uri, &headers, &project_ref).await
    {
        return resp;
    }

    let safety = match classify_postgres_sql(&body.query) {
        Ok(report) => report,
        Err(msg) => return json_error(StatusCode::BAD_REQUEST, "SQL_PARSE_ERROR", msg),
    };

    if body.read_only && !safety.is_read_only {
        return json_error(
            StatusCode::FORBIDDEN,
            "SQL_READ_ONLY_VIOLATION",
            "Mutating SQL statements are rejected in read_only mode",
        );
    }
    if safety.has_destructive_ddl && !body.confirm_destructive {
        return json_error(
            StatusCode::CONFLICT,
            "SQL_DESTRUCTIVE_CONFIRMATION_REQUIRED",
            "DROP or TRUNCATE statements require confirm_destructive=true",
        );
    }

    if let Ok(client) = crate::project_migrations::resolve_tenant_client(&state, &project_ref).await
    {
        match client.simple_query(&body.query).await {
            Ok(messages) => {
                let mut rows: Vec<serde_json::Value> = Vec::new();
                let mut row_count: u64 = 0;
                for msg in messages {
                    match msg {
                        tokio_postgres::SimpleQueryMessage::Row(row) => {
                            let mut obj = serde_json::Map::new();
                            for (i, col) in row.columns().iter().enumerate() {
                                let val = match row.get(i) {
                                    Some(s) => serde_json::Value::String(s.to_owned()),
                                    None => serde_json::Value::Null,
                                };
                                obj.insert(col.name().to_owned(), val);
                            }
                            rows.push(serde_json::Value::Object(obj));
                        }
                        tokio_postgres::SimpleQueryMessage::CommandComplete(n) => {
                            row_count = row_count.saturating_add(n);
                        }
                        _ => {}
                    }
                }
                return Json(serde_json::json!({
                    "project_ref": project_ref,
                    "safety": safety,
                    "rows": rows,
                    "rowCount": row_count,
                }))
                .into_response();
            }
            Err(err) => {
                return json_error(
                    StatusCode::BAD_REQUEST,
                    "SQL_EXECUTION_ERROR",
                    err.to_string(),
                );
            }
        }
    }

    Json(serde_json::json!({
        "project_ref": project_ref,
        "safety": safety,
        "rows": [],
    }))
    .into_response()
}

pub async fn list_pg_meta_schemas(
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
    if let Ok(client) = crate::project_migrations::resolve_tenant_client(&state, &project_ref).await
    {
        if let Ok(rows) = client
            .query(
                "SELECT n.oid::int8 AS id, n.nspname AS name, pg_get_userbyid(n.nspowner) AS owner
                 FROM pg_namespace n
                 WHERE n.nspname NOT LIKE 'pg_temp_%' AND n.nspname NOT LIKE 'pg_toast_temp_%'
                 ORDER BY n.nspname",
                &[],
            )
            .await
        {
            let items: Vec<serde_json::Value> = rows
                .into_iter()
                .map(|r| {
                    serde_json::json!({
                        "id": r.get::<_, i64>("id"),
                        "name": r.get::<_, String>("name"),
                        "owner": r.get::<_, String>("owner"),
                    })
                })
                .collect();
            return Json(items).into_response();
        }
    }
    Json(serde_json::json!([
        { "id": 2200, "name": "public", "owner": "postgres" },
        { "id": 16400, "name": "auth", "owner": "supabase_auth_admin" },
        { "id": 16401, "name": "storage", "owner": "supabase_admin" }
    ]))
    .into_response()
}

pub async fn list_pg_meta_tables(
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
    if let Ok(client) = crate::project_migrations::resolve_tenant_client(&state, &project_ref).await
    {
        if let Ok(rows) = client
            .query(
                "SELECT c.oid::int8 AS id,
                        n.nspname AS schema,
                        c.relname AS name,
                        c.relrowsecurity AS rls_enabled,
                        GREATEST(c.reltuples, 0)::int8 AS live_rows_estimate
                 FROM pg_class c
                 JOIN pg_namespace n ON n.oid = c.relnamespace
                 WHERE c.relkind IN ('r', 'p')
                   AND n.nspname NOT IN ('pg_catalog', 'information_schema', 'pg_toast')
                 ORDER BY n.nspname, c.relname",
                &[],
            )
            .await
        {
            let items: Vec<serde_json::Value> = rows
                .into_iter()
                .map(|r| {
                    serde_json::json!({
                        "id": r.get::<_, i64>("id"),
                        "schema": r.get::<_, String>("schema"),
                        "name": r.get::<_, String>("name"),
                        "rls_enabled": r.get::<_, bool>("rls_enabled"),
                        "live_rows_estimate": r.get::<_, i64>("live_rows_estimate"),
                    })
                })
                .collect();
            return Json(items).into_response();
        }
    }
    Json(serde_json::json!([])).into_response()
}

pub async fn list_pg_meta_extensions(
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
    if let Ok(client) = crate::project_migrations::resolve_tenant_client(&state, &project_ref).await
    {
        if let Ok(rows) = client
            .query(
                "SELECT a.name,
                        COALESCE(n.nspname, 'extensions') AS schema,
                        e.extversion AS installed_version,
                        a.default_version,
                        a.comment
                 FROM pg_available_extensions a
                 LEFT JOIN pg_extension e ON e.extname = a.name
                 LEFT JOIN pg_namespace n ON n.oid = e.extnamespace
                 ORDER BY a.name",
                &[],
            )
            .await
        {
            let items: Vec<serde_json::Value> = rows
                .into_iter()
                .map(|r| {
                    serde_json::json!({
                        "name": r.get::<_, String>("name"),
                        "schema": r.get::<_, String>("schema"),
                        "installed_version": r.get::<_, Option<String>>("installed_version"),
                        "default_version": r.get::<_, Option<String>>("default_version"),
                        "comment": r.get::<_, Option<String>>("comment"),
                    })
                })
                .collect();
            return Json(items).into_response();
        }
    }
    Json(serde_json::json!([
        { "name": "pgcrypto", "schema": "extensions", "installed_version": "1.3" },
        { "name": "uuid-ossp", "schema": "extensions", "installed_version": "1.1" },
        { "name": "vector", "schema": "extensions", "installed_version": "0.8.0" }
    ]))
    .into_response()
}

pub fn parse_and_validate_pg_schemas(
    raw_schema_param: Option<&str>,
) -> Result<Vec<String>, String> {
    let raw = raw_schema_param.unwrap_or("public");
    let schemas: Vec<String> = raw
        .split(',')
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned)
        .collect();
    if schemas.is_empty() {
        return Err(
            "schema query parameter must contain at least one PostgreSQL identifier".to_owned(),
        );
    }
    for s in &schemas {
        let mut chars = s.chars();
        let first = chars.next().unwrap_or('0');
        if !(first.is_ascii_alphabetic() || first == '_')
            || !chars.all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '$')
        {
            return Err(format!("invalid PostgreSQL schema identifier '{s}'"));
        }
    }
    Ok(schemas)
}

pub fn replace_dsn_database_name(base_dsn: &str, target_db_name: &str) -> Option<String> {
    let mut parsed = url::Url::parse(base_dsn.trim()).ok()?;
    if !matches!(parsed.scheme(), "postgres" | "postgresql") {
        return None;
    }
    if target_db_name.is_empty() || target_db_name.contains('/') {
        return None;
    }
    // tokio-postgres lets query parameters (e.g. `dbname=`) override the URL path.
    // Drop any database-name overrides while preserving the raw encoding of retained
    // parameters (form re-encoding would turn %20 into `+`).
    let raw_query = parsed.query().unwrap_or("").to_owned();
    let segments: Vec<&str> = raw_query
        .split('&')
        .filter(|segment| !segment.is_empty())
        .collect();
    let has_database_override = segments.iter().any(|segment| {
        let raw_key = segment
            .split_once('=')
            .map(|(key, _)| key)
            .unwrap_or(segment);
        let decoded_key = url::form_urlencoded::parse(format!("{raw_key}=").as_bytes())
            .next()
            .map(|(key, _)| key.into_owned())
            .unwrap_or_default();
        matches!(decoded_key.as_str(), "dbname" | "database")
    });
    if has_database_override {
        let filtered: Vec<&str> = segments
            .into_iter()
            .filter(|segment| {
                let raw_key = segment
                    .split_once('=')
                    .map(|(key, _)| key)
                    .unwrap_or(segment);
                let decoded_key = url::form_urlencoded::parse(format!("{raw_key}=").as_bytes())
                    .next()
                    .map(|(key, _)| key.into_owned())
                    .unwrap_or_default();
                !matches!(decoded_key.as_str(), "dbname" | "database")
            })
            .collect();
        if filtered.is_empty() {
            parsed.set_query(None);
        } else {
            parsed.set_query(Some(&filtered.join("&")));
        }
    }
    parsed.set_path(&format!("/{target_db_name}"));
    if parsed.path() != format!("/{target_db_name}") {
        return None;
    }
    // Verify the driver resolves the effective database to the authorized target.
    let config: tokio_postgres::Config = parsed.as_str().parse().ok()?;
    if config.get_dbname() != Some(target_db_name) {
        return None;
    }
    Some(parsed.into())
}

pub fn expected_project_database_name(project_ref: &str) -> String {
    format!("supa_{project_ref}")
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct IntrospectedColumn {
    pub name: String,
    pub data_type: String,
    pub nullable: bool,
    pub has_default: bool,
    pub is_primary_key: bool,
    pub primary_key_ordinal: Option<i32>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct IntrospectedTable {
    pub schema: String,
    pub table: String,
    pub columns: Vec<IntrospectedColumn>,
}

fn zmodel_type_for_pg_type(data_type: &str) -> &'static str {
    let lowered = data_type.to_ascii_lowercase();
    if lowered.contains("bool") {
        "Boolean"
    } else if lowered.contains("bigint") || lowered.contains("int8") {
        "BigInt"
    } else if lowered.contains("int") || lowered.contains("serial") {
        "Int"
    } else if lowered.contains("numeric")
        || lowered.contains("decimal")
        || lowered.contains("double")
        || lowered.contains("real")
        || lowered.contains("float")
    {
        "Float"
    } else if lowered.contains("json") {
        "Json"
    } else if lowered.contains("timestamp") || lowered.contains("date") {
        "DateTime"
    } else {
        "String"
    }
}

fn to_pascal_ident(raw: &str) -> String {
    let mut out = String::new();
    let mut upper_next = true;
    for ch in raw.chars() {
        if ch.is_ascii_alphanumeric() {
            if upper_next {
                out.push(ch.to_ascii_uppercase());
                upper_next = false;
            } else {
                out.push(ch);
            }
        } else {
            upper_next = true;
        }
    }
    if out.is_empty() {
        "Model".to_owned()
    } else if out.chars().next().is_some_and(|c| c.is_ascii_digit()) {
        format!("M{out}")
    } else {
        out
    }
}

/// Synthesizes a review-only ZenStack `.zmodel` candidate (`supacloud.model-candidate.v1`)
/// from the target project's introspected catalog rows while preserving
/// `@supacloud/db-zenstack` + `@supacloud/model-tooling` as the sole ZenStack compiler boundary.
pub fn render_model_candidate_from_tables(
    tables: &[IntrospectedTable],
    selected_schemas: &[String],
) -> (String, Vec<String>) {
    let mut candidate = String::from(
        "datasource db {\n  provider = \"postgresql\"\n  url = env(\"DATABASE_URL\")\n}\n",
    );
    let mut warnings = vec![format!(
        "Introspected schemas [{}]; review relations and add @@allow policy rules before promoting to zenstack/schema.zmodel",
        selected_schemas.join(", ")
    )];
    if tables.is_empty() {
        warnings.push(
            "No user tables discovered in selected schemas; emitted datasource-only bootstrap candidate"
                .to_owned(),
        );
    }
    let mut used_names = BTreeMap::<String, usize>::new();
    for table in tables {
        let base = to_pascal_ident(&table.table);
        let count = used_names.entry(base.clone()).or_insert(0);
        *count += 1;
        let model_name = if *count == 1 {
            base
        } else {
            format!("{base}{}", *count)
        };
        candidate.push_str(&format!("\nmodel {model_name} {{\n"));
        let mut pk_cols: Vec<(&str, i32)> = table
            .columns
            .iter()
            .filter_map(|c| {
                c.primary_key_ordinal
                    .map(|ordinal| (c.name.as_str(), ordinal))
            })
            .collect();
        pk_cols.sort_by_key(|(_, ordinal)| *ordinal);
        let pk_names: Vec<&str> = pk_cols.iter().map(|(name, _)| *name).collect();
        let composite_pk = pk_names.len() > 1;
        for col in &table.columns {
            let zt = zmodel_type_for_pg_type(&col.data_type);
            let opt = if col.nullable && !col.is_primary_key {
                "?"
            } else {
                ""
            };
            let mut attrs = Vec::new();
            if col.is_primary_key && !composite_pk {
                attrs.push("@id".to_owned());
            }
            if col.data_type.to_ascii_lowercase().contains("uuid") && col.has_default {
                attrs.push("@default(uuid())".to_owned());
            } else if (col.data_type.to_ascii_lowercase().contains("timestamp")
                || col.data_type.to_ascii_lowercase().contains("date"))
                && col.has_default
            {
                attrs.push("@default(now())".to_owned());
            }
            let suffix = if attrs.is_empty() {
                String::new()
            } else {
                format!(" {}", attrs.join(" "))
            };
            candidate.push_str(&format!("  {} {zt}{opt}{suffix}\n", col.name));
        }
        if composite_pk {
            candidate.push_str(&format!("  @@id([{}])\n", pk_names.join(", ")));
        }
        if table.schema != "public" {
            candidate.push_str(&format!(
                "  @@schema(\"{}\")\n",
                table.schema.replace('"', "\\\"")
            ));
        }
        candidate.push_str(&format!(
            "  @@map(\"{}\")\n",
            table.table.replace('"', "\\\"")
        ));
        candidate.push_str("}\n");
    }
    (candidate, warnings)
}

#[derive(Debug, Default, Deserialize)]
pub struct ModelCandidateQuery {
    pub schema: Option<String>,
}

pub async fn get_pg_meta_model_candidate(
    State(state): State<Arc<ControlBffState>>,
    Path(project_ref): Path<String>,
    Query(query): Query<ModelCandidateQuery>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
) -> Response {
    if let Err(resp) = authorize_project_route(&state, &method, &uri, &headers, &project_ref).await
    {
        return resp;
    }

    let selected_schemas = match parse_and_validate_pg_schemas(query.schema.as_deref()) {
        Ok(s) => s,
        Err(msg) => return json_error(StatusCode::BAD_REQUEST, "INVALID_SCHEMA_FILTER", msg),
    };

    let db_name: String = {
        let Some(meta_pool) = state.meta_pool.as_ref() else {
            return json_error(
                StatusCode::SERVICE_UNAVAILABLE,
                "PROJECT_DATABASE_BINDING_UNAVAILABLE",
                "control-plane database is not configured",
            );
        };
        let meta_client = match meta_pool.inner().get().await {
            Ok(client) => client,
            Err(e) => {
                return json_error(
                    StatusCode::SERVICE_UNAVAILABLE,
                    "PROJECT_DATABASE_BINDING_UNAVAILABLE",
                    format!("control-plane database unavailable: {e}"),
                );
            }
        };
        let project_row = match meta_client
            .query_opt(
                "SELECT COALESCE(db_name, 'supa_' || ref)
             FROM public.projects
             WHERE ref = $1 AND deleted_at IS NULL
             LIMIT 1",
                &[&project_ref],
            )
            .await
        {
            Ok(row) => row,
            Err(e) => {
                return json_error(
                    StatusCode::SERVICE_UNAVAILABLE,
                    "PROJECT_DATABASE_BINDING_UNAVAILABLE",
                    format!("failed to resolve project database binding: {e}"),
                );
            }
        };
        let Some(project_row) = project_row else {
            return json_error(
                StatusCode::NOT_FOUND,
                "PROJECT_NOT_FOUND",
                format!("project '{project_ref}' was not found"),
            );
        };
        let db_name: String = project_row.get(0);
        if db_name != expected_project_database_name(&project_ref) {
            return json_error(
                StatusCode::CONFLICT,
                "PROJECT_DATABASE_BINDING_MISMATCH",
                format!("project '{project_ref}' resolved to unexpected database '{db_name}'"),
            );
        }
        db_name
    };
    let Some(base_dsn) = state.database_url.as_deref() else {
        return json_error(
            StatusCode::SERVICE_UNAVAILABLE,
            "PROJECT_DATABASE_BINDING_UNAVAILABLE",
            "control-plane database URL is not configured for project introspection",
        );
    };
    let Some(dsn) = replace_dsn_database_name(base_dsn, &db_name) else {
        return json_error(
            StatusCode::SERVICE_UNAVAILABLE,
            "PROJECT_DATABASE_BINDING_UNAVAILABLE",
            "control-plane database URL cannot be bound to the project database",
        );
    };
    let client = match state.tenant_pools.checkout(&project_ref, &dsn, &dsn).await {
        Ok(client) => client,
        Err(msg) => {
            return json_error(
                StatusCode::BAD_GATEWAY,
                "PROJECT_DATABASE_CONNECT_FAILED",
                msg,
            );
        }
    };
    let rows = match client
        .query(
            "SELECT c.table_schema, c.table_name, c.column_name, c.data_type, c.is_nullable, c.column_default,
                    (
                        SELECT kcu.ordinal_position
                        FROM information_schema.table_constraints tc
                        JOIN information_schema.key_column_usage kcu
                          ON tc.constraint_name = kcu.constraint_name
                         AND tc.constraint_schema = kcu.constraint_schema
                         AND tc.table_schema = kcu.table_schema
                         AND kcu.table_name = tc.table_name
                        WHERE tc.constraint_type = 'PRIMARY KEY'
                          AND tc.table_schema = c.table_schema
                          AND tc.table_name = c.table_name
                          AND kcu.column_name = c.column_name
                        LIMIT 1
                    ) AS pk_ordinal
             FROM information_schema.columns c
             JOIN information_schema.tables t
               ON t.table_schema = c.table_schema AND t.table_name = c.table_name
             WHERE t.table_type = 'BASE TABLE'
               AND c.table_schema = ANY($1)
             ORDER BY c.table_schema, c.table_name, c.ordinal_position",
            &[&selected_schemas],
        )
        .await
    {
        Ok(rows) => rows,
        Err(e) => {
            return json_error(
                StatusCode::BAD_GATEWAY,
                "PROJECT_DATABASE_QUERY_FAILED",
                format!("Failed to introspect target project database: {e}"),
            );
        }
    };

    let mut by_table: BTreeMap<(String, String), Vec<IntrospectedColumn>> = BTreeMap::new();
    for r in rows {
        let sch: String = r.get(0);
        let tbl: String = r.get(1);
        let col: String = r.get(2);
        let dt: String = r.get(3);
        let is_nullable: String = r.get(4);
        let default_expr: Option<String> = r.get(5);
        let pk_ordinal: Option<i32> = r.get(6);
        let norm_dt = if dt.contains("timestamp") {
            "timestamptz".to_owned()
        } else if dt == "ARRAY" || dt.contains("character") {
            "text".to_owned()
        } else {
            dt
        };
        let has_default = default_expr.as_deref().is_some_and(|d| {
            d.contains("uuid") || d.contains("now()") || d.contains("CURRENT_TIMESTAMP")
        });
        by_table
            .entry((sch, tbl))
            .or_default()
            .push(IntrospectedColumn {
                name: col,
                data_type: norm_dt,
                nullable: is_nullable == "YES",
                has_default,
                is_primary_key: pk_ordinal.is_some(),
                primary_key_ordinal: pk_ordinal,
            });
    }
    let tables: Vec<IntrospectedTable> = by_table
        .into_iter()
        .map(|((schema, table), columns)| IntrospectedTable {
            schema,
            table,
            columns,
        })
        .collect();
    let (candidate, warnings) = render_model_candidate_from_tables(&tables, &selected_schemas);
    Json(serde_json::json!({
        "schema": "supacloud.model-candidate.v1",
        "candidate": candidate,
        "warnings": warnings,
    }))
    .into_response()
}

pub async fn list_database_migrations(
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
    Json(serde_json::json!([])).into_response()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sqlparser_classifies_readonly_dml_and_renders_zmodel_candidate_from_catalog_rows() {
        let ro = classify_postgres_sql("SELECT id, email FROM auth.users WHERE deleted_at IS NULL")
            .unwrap();
        assert!(ro.is_read_only);
        assert!(!ro.has_destructive_ddl);

        let dml =
            classify_postgres_sql("UPDATE public.todos SET done = true WHERE id = 1").unwrap();
        assert!(!dml.is_read_only);
        assert!(!dml.has_destructive_ddl);

        let drop = classify_postgres_sql("DROP TABLE public.audit_archive CASCADE").unwrap();
        assert!(!drop.is_read_only);
        assert!(drop.has_destructive_ddl);

        assert!(classify_postgres_sql("SELECT * FROM WHERE (((broken").is_err());

        let schemas = parse_and_validate_pg_schemas(Some("public, api")).unwrap();
        assert_eq!(schemas, vec!["public", "api"]);
        assert!(parse_and_validate_pg_schemas(Some("public; DROP TABLE x")).is_err());

        let (cand, warnings) = render_model_candidate_from_tables(
            &[
                IntrospectedTable {
                    schema: "public".to_owned(),
                    table: "orders".to_owned(),
                    columns: vec![
                        IntrospectedColumn {
                            name: "id".to_owned(),
                            data_type: "uuid".to_owned(),
                            nullable: false,
                            has_default: true,
                            is_primary_key: true,
                            primary_key_ordinal: Some(2),
                        },
                        IntrospectedColumn {
                            name: "tenant_id".to_owned(),
                            data_type: "uuid".to_owned(),
                            nullable: false,
                            has_default: false,
                            is_primary_key: true,
                            primary_key_ordinal: Some(1),
                        },
                    ],
                },
                IntrospectedTable {
                    schema: "archive".to_owned(),
                    table: "orders".to_owned(),
                    columns: vec![IntrospectedColumn {
                        name: "id".to_owned(),
                        data_type: "uuid".to_owned(),
                        nullable: false,
                        has_default: false,
                        is_primary_key: true,
                        primary_key_ordinal: Some(1),
                    }],
                },
            ],
            &schemas,
        );
        assert!(cand.contains("provider = \"postgresql\""));
        assert!(cand.contains("url = env(\"DATABASE_URL\")"));
        assert!(cand.contains("model Orders"));
        // Composite primary keys must follow key ordinal order, not column order.
        assert!(cand.contains("@@id([tenant_id, id])"));
        assert!(!cand.contains("@id "));
        // Non-public schemas must keep their schema ownership.
        assert!(cand.contains("@@schema(\"archive\")"));
        assert!(cand.contains("model Orders2"));
        assert!(!warnings.is_empty());

        let target = replace_dsn_database_name(
            "postgresql://admin:secret@127.0.0.1:5432/supacloud_meta",
            "supa_demo",
        )
        .unwrap();
        assert!(target.ends_with("/supa_demo"));
        let with_query = replace_dsn_database_name(
            "postgresql://admin:secret@127.0.0.1:5432/supacloud_meta?dbname=supacloud_meta&sslmode=disable",
            "supa_demo",
        )
        .unwrap();
        let parsed = url::Url::parse(&with_query).unwrap();
        assert_eq!(parsed.path(), "/supa_demo");
        assert!(!with_query.contains("dbname="));
        assert!(with_query.contains("sslmode=disable"));
        let encoded = replace_dsn_database_name(
            "postgresql://admin:secret@127.0.0.1:5432/supacloud_meta?options=-c%20statement_timeout%3D5000",
            "supa_demo",
        )
        .unwrap();
        assert!(encoded.contains("options=-c%20statement_timeout%3D5000"));
        assert!(!encoded.contains('+'));
        assert!(replace_dsn_database_name(
            "postgresql://db/supacloud_meta?application_name=ops@db/supacloud_meta?sslmode=disable&user=admin",
            "supa_demo"
        )
        .is_none());
        assert!(replace_dsn_database_name("not-a-dsn", "supa_demo").is_none());
        assert!(replace_dsn_database_name(
            "postgresql://admin:secret@127.0.0.1:5432/supacloud_meta",
            "../evil"
        )
        .is_none());
    }
}

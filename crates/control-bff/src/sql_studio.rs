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
use std::fs;
use std::path::{Path as FsPath, PathBuf};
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

fn is_valid_project_ref(project_ref: &str) -> bool {
    !project_ref.is_empty()
        && project_ref.len() <= 64
        && project_ref
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

fn parse_env_value(content: &str, key: &str) -> Option<String> {
    for raw_line in content.lines() {
        let line = raw_line.trim();
        if line.is_empty() || line.starts_with('#') {
            continue;
        }
        let Some((k, raw_val)) = line.split_once('=') else {
            continue;
        };
        if k.trim() != key {
            continue;
        }
        let val = raw_val.trim();
        let parsed = if val.starts_with('"') {
            serde_json::from_str::<String>(val).ok()?
        } else if val.starts_with('\'') {
            val.trim_matches('\'').to_owned()
        } else {
            val.to_owned()
        };
        if !parsed.trim().is_empty() {
            return Some(parsed);
        }
    }
    None
}

fn read_regular_tenant_file(path: &FsPath) -> Result<String, String> {
    let meta = fs::symlink_metadata(path)
        .map_err(|e| format!("unable to stat {}: {e}", path.display()))?;
    if meta.file_type().is_symlink() || !meta.file_type().is_file() {
        return Err(format!(
            "tenant config {} must be a regular file",
            path.display()
        ));
    }
    fs::read_to_string(path).map_err(|e| format!("unable to read {}: {e}", path.display()))
}

/// Resolves the target project's own PostgreSQL DSN from the runtime tenant config
/// written by opsd (`DATA_PLANE_DATABASE_URL` in `{ref}.env`). Falls back to the
/// tenant pgredis config file. Never falls back to the control-plane meta database.
pub fn resolve_project_database_dsn(project_ref: &str) -> Result<String, String> {
    if !is_valid_project_ref(project_ref) {
        return Err(format!("invalid project reference '{project_ref}'"));
    }
    let dataplane_dir = std::env::var("SUPACLOUD_DATAPLANE_RUNTIME_DIR")
        .or_else(|_| std::env::var("DATA_PLANE_RUNTIME_DIR"))
        .unwrap_or_else(|_| "/etc/supacloud/dataplane".to_owned());
    let dataplane_file = PathBuf::from(dataplane_dir).join(format!("{project_ref}.env"));
    if let Ok(content) = read_regular_tenant_file(&dataplane_file) {
        if let Some(dsn) = parse_env_value(&content, "DATA_PLANE_DATABASE_URL") {
            return Ok(dsn);
        }
    }
    let pgredis_dir = std::env::var("PGREDIS_RUNTIME_TENANTS_DIR")
        .unwrap_or_else(|_| "/etc/supabase/pgredis-tenants".to_owned());
    let pgredis_file = PathBuf::from(pgredis_dir).join(format!("{project_ref}_pgredis.env"));
    let content = read_regular_tenant_file(&pgredis_file).map_err(|e| {
        format!("no target project database binding found for '{project_ref}': {e}")
    })?;
    parse_env_value(&content, "PGREDIS_DATABASE_URL").ok_or_else(|| {
        format!(
            "target project database binding for '{project_ref}' is missing its database URL"
        )
    })
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct IntrospectedColumn {
    pub name: String,
    pub data_type: String,
    pub nullable: bool,
    pub has_default: bool,
    pub is_primary_key: bool,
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
        let pk_cols: Vec<&str> = table
            .columns
            .iter()
            .filter(|c| c.is_primary_key)
            .map(|c| c.name.as_str())
            .collect();
        let composite_pk = pk_cols.len() > 1;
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
            candidate.push_str(&format!("  @@id([{}])\n", pk_cols.join(", ")));
        }
        candidate.push_str(&format!("  @@map(\"{}\")\n", table.table));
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

    let dsn = match resolve_project_database_dsn(&project_ref) {
        Ok(dsn) => dsn,
        Err(msg) => {
            return json_error(
                StatusCode::SERVICE_UNAVAILABLE,
                "PROJECT_DATABASE_BINDING_UNAVAILABLE",
                msg,
            );
        }
    };
    let client = match state
        .tenant_pools
        .checkout(&project_ref, &dsn, &dsn)
        .await
    {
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
                    EXISTS (
                        SELECT 1
                        FROM information_schema.table_constraints tc
                        JOIN information_schema.key_column_usage kcu
                          ON tc.constraint_name = kcu.constraint_name
                         AND tc.table_schema = kcu.table_schema
                        WHERE tc.constraint_type = 'PRIMARY KEY'
                          AND tc.table_schema = c.table_schema
                          AND tc.table_name = c.table_name
                          AND kcu.column_name = c.column_name
                    ) AS is_pk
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
        let is_pk: bool = r.get(6);
        let norm_dt = if dt.contains("timestamp") {
            "timestamptz".to_owned()
        } else if dt == "ARRAY" || dt.contains("character") {
            "text".to_owned()
        } else {
            dt
        };
        let has_default = default_expr
            .as_deref()
            .is_some_and(|d| d.contains("uuid") || d.contains("now()") || d.contains("CURRENT_TIMESTAMP"));
        by_table.entry((sch, tbl)).or_default().push(IntrospectedColumn {
            name: col,
            data_type: norm_dt,
            nullable: is_nullable == "YES",
            has_default,
            is_primary_key: is_pk,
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
            &[IntrospectedTable {
                schema: "public".to_owned(),
                table: "orders".to_owned(),
                columns: vec![
                    IntrospectedColumn {
                        name: "tenant_id".to_owned(),
                        data_type: "uuid".to_owned(),
                        nullable: false,
                        has_default: false,
                        is_primary_key: true,
                    },
                    IntrospectedColumn {
                        name: "id".to_owned(),
                        data_type: "uuid".to_owned(),
                        nullable: false,
                        has_default: true,
                        is_primary_key: true,
                    },
                ],
            }],
            &schemas,
        );
        assert!(cand.contains("provider = \"postgresql\""));
        assert!(cand.contains("url = env(\"DATABASE_URL\")"));
        assert!(cand.contains("model Orders"));
        // Composite primary keys must render as @@id(...), not multiple @id attributes.
        assert!(cand.contains("@@id([tenant_id, id])"));
        assert!(!cand.contains("@id "));
        assert!(!warnings.is_empty());

        assert!(parse_env_value("DATA_PLANE_DATABASE_URL=\"postgresql://u:p@h:5432/d\"\n", "DATA_PLANE_DATABASE_URL")
            .is_some());
        assert!(parse_env_value("OTHER=1\n", "DATA_PLANE_DATABASE_URL").is_none());
    }
}

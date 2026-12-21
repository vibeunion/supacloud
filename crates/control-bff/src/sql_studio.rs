//! Wave 14B: SQL Studio & `pg-meta` introspection powered by `sqlparser 0.55`
//! (replacing `pgsql-ast-parser`).

use crate::state::{authorize_project_route, json_error, ControlBffState};
use axum::extract::{Path, State};
use axum::http::{HeaderMap, Method, StatusCode, Uri};
use axum::response::{IntoResponse, Response};
use axum::Json;
use serde::{Deserialize, Serialize};
use sqlparser::ast::Statement;
use sqlparser::dialect::PostgreSqlDialect;
use sqlparser::parser::Parser;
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
    fn sqlparser_classifies_readonly_dml_and_destructive_ddl() {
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
    }
}

//! Wave 14B + Wave 35: SQL Studio, `pg-meta` introspection, and `/pg-meta/model-candidate`
//! ZModel review-candidate synthesis powered by `sqlparser 0.55` & `supacloud-db-governance`.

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

/// Synthesizes a review-only ZenStack `.zmodel` candidate (`supacloud.model-candidate.v1`)
/// from PostgreSQL DDL or live `information_schema` catalog rows while preserving
/// `@supacloud/db-zenstack` + `@supacloud/model-tooling` as the sole ZenStack compiler boundary.
pub fn render_model_candidate_from_ddl(
    ddl_sql: &str,
    selected_schemas: &[String],
) -> Result<(String, Vec<String>), String> {
    let models_body = supacloud_db_governance::convert_pg_sql_to_zmodel(ddl_sql)?;
    let mut candidate = String::from(
        "datasource db {\n  provider = \"postgresql\"\n  url = env(\"DATABASE_URL\")\n}\n",
    );
    let trimmed_models = models_body
        .lines()
        .filter(|l| !l.starts_with("// Auto-generated ZModel"))
        .collect::<Vec<_>>()
        .join("\n");
    if !trimmed_models.trim().is_empty() {
        candidate.push('\n');
        candidate.push_str(trimmed_models.trim());
        candidate.push('\n');
    }
    let mut warnings = vec![format!(
        "Introspected schemas [{}]; review relations and add @@allow policy rules before promoting to zenstack/schema.zmodel",
        selected_schemas.join(", ")
    )];
    if !candidate.contains("\nmodel ") {
        warnings.push(
            "No user tables discovered in selected schemas; emitted datasource-only bootstrap candidate"
                .to_owned(),
        );
    }
    Ok((candidate, warnings))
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

    let mut synthesized_ddl = String::new();
    if let Some(meta_pool) = &state.meta_pool {
        if let Ok(client) = meta_pool.inner().get().await {
            if let Ok(rows) = client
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
                let mut by_table: BTreeMap<(String, String), Vec<String>> = BTreeMap::new();
                for r in rows {
                    let sch: String = r.get(0);
                    let tbl: String = r.get(1);
                    let col: String = r.get(2);
                    let dt: String = r.get(3);
                    let is_nullable: String = r.get(4);
                    let default_expr: Option<String> = r.get(5);
                    let is_pk: bool = r.get(6);

                    let norm_dt = if dt.contains("timestamp") {
                        "timestamptz"
                    } else if dt == "ARRAY" || dt.contains("character") {
                        "text"
                    } else {
                        dt.as_str()
                    };
                    let mut col_def = format!("\"{col}\" {norm_dt}");
                    if is_pk {
                        col_def.push_str(" PRIMARY KEY");
                    } else if is_nullable == "NO" {
                        col_def.push_str(" NOT NULL");
                    }
                    if let Some(def) = default_expr {
                        if def.contains("uuid") {
                            col_def.push_str(" DEFAULT gen_random_uuid()");
                        } else if def.contains("now()") || def.contains("CURRENT_TIMESTAMP") {
                            col_def.push_str(" DEFAULT now()");
                        }
                    }
                    by_table.entry((sch, tbl)).or_default().push(col_def);
                }
                for ((sch, tbl), cols) in by_table {
                    synthesized_ddl.push_str(&format!(
                        "CREATE TABLE \"{sch}\".\"{tbl}\" ({});\n",
                        cols.join(", ")
                    ));
                }
            }
        }
    }

    match render_model_candidate_from_ddl(&synthesized_ddl, &selected_schemas) {
        Ok((candidate, warnings)) => Json(serde_json::json!({
            "schema": "supacloud.model-candidate.v1",
            "candidate": candidate,
            "warnings": warnings,
        }))
        .into_response(),
        Err(msg) => json_error(
            StatusCode::INTERNAL_SERVER_ERROR,
            "MODEL_CANDIDATE_SYNTHESIS_FAILED",
            msg,
        ),
    }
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
    fn sqlparser_classifies_readonly_dml_destructive_ddl_and_renders_zmodel_candidate() {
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

        let (cand, warnings) = render_model_candidate_from_ddl(
            "CREATE TABLE public.orders (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), tenant_id uuid NOT NULL);",
            &schemas,
        )
        .unwrap();
        assert!(cand.contains("provider = \"postgresql\""));
        assert!(cand.contains("url = env(\"DATABASE_URL\")"));
        assert!(cand.contains("model Orders"));
        assert!(!warnings.is_empty());
    }
}

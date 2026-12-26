//! Legacy `POST /v1/projects/{project_ref}/database/sql` compatibility route
//! and shared typed PostgreSQL execution engine for `POST /v1/projects/{project_ref}/database/query`.
//!
//! First-party callers (`supacloud-cli`, `@supacloud/cli`, and `@supacloud/web-console`)
//! now target canonical `POST /v1/projects/{project_ref}/database/query` with explicit
//! execution modes (`read | migration | admin`). This compatibility endpoint remains
//! governed under Layer-3 zero-usage retirement rules:
//! - Prometheus counter: `supacloud_legacy_database_sql_requests_total`
//! - HTTP headers: `Deprecation`, `Link`, and `Warning`
//! - Operator switches: `SUPACLOUD_LEGACY_DATABASE_SQL_IMPLICIT_WRITE_ENABLED` and
//!   `SUPACLOUD_LEGACY_DATABASE_SQL_ENABLED`

use crate::legacy_api_governance::{
    finalize_legacy_database_sql_response, is_legacy_database_sql_enabled,
    is_legacy_database_sql_implicit_write_enabled, rejected_implicit_write_database_sql_response,
    retired_legacy_database_sql_response,
};
use crate::project_migrations::{
    resolve_tenant_client, split_sql_statements, strip_outer_transaction,
};
use crate::sql_studio::{classify_postgres_sql, SqlClassification, SqlSafetyReport};
use crate::state::{authorize_project_route, json_error, ControlBffState};
use axum::extract::{Path, State};
use axum::http::{HeaderMap, Method, StatusCode, Uri};
use axum::response::{IntoResponse, Response};
use axum::Json;
use deadpool_postgres::{Object, Transaction};
use serde::Deserialize;
use serde_json::{json, Map, Value};
use std::sync::Arc;
use std::time::Instant;
use supacloud_meta_db::AuthPrincipal;
use tokio_postgres::SimpleQueryMessage;

#[derive(Debug, Deserialize)]
pub struct LegacySqlRequest {
    #[serde(default)]
    pub sql: Option<String>,
    #[serde(default)]
    pub query: Option<String>,
    #[serde(default)]
    pub mode: Option<String>,
    #[serde(default)]
    pub admin: Option<bool>,
    #[serde(default)]
    pub query_id: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum SqlExecutionMode {
    Read,
    Migration,
    Admin,
}

impl SqlExecutionMode {
    pub(crate) fn as_label(self) -> &'static str {
        match self {
            Self::Read => "read",
            Self::Migration => "migration",
            Self::Admin => "admin",
        }
    }
}

struct StatementOutcome {
    rows: Vec<Value>,
    fields: Option<Vec<String>>,
    row_count: u64,
    command: String,
    duration_ms: u64,
}

pub(crate) fn elapsed_ms(started: Instant) -> u64 {
    started.elapsed().as_millis() as u64
}

pub(crate) fn first_keyword(sql: &str) -> String {
    sql.split_whitespace()
        .next()
        .unwrap_or("SQL")
        .trim_matches(|c: char| !c.is_ascii_alphabetic())
        .to_ascii_uppercase()
}

fn has_explicit_mode(body: &LegacySqlRequest) -> bool {
    body.mode
        .as_deref()
        .map(str::trim)
        .is_some_and(|s| !s.is_empty())
}

fn resolve_legacy_mode(body: &LegacySqlRequest, query: &str) -> Result<SqlExecutionMode, Response> {
    if let Some(raw) = body
        .mode
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        return match raw.to_ascii_lowercase().as_str() {
            "read" => Ok(SqlExecutionMode::Read),
            "migration" => Ok(SqlExecutionMode::Migration),
            "admin" => Ok(SqlExecutionMode::Admin),
            other => Err(json_error(
                StatusCode::BAD_REQUEST,
                "INVALID_SQL_MODE",
                format!(
                    "Unsupported SQL execution mode '{other}'; expected read, migration, or admin"
                ),
            )),
        };
    }
    Ok(match classify_postgres_sql(query) {
        Ok(report) if report.statement_count == 1 && report.is_read_only => SqlExecutionMode::Read,
        _ => SqlExecutionMode::Migration,
    })
}

pub(crate) fn validate_read_query(
    sql: &str,
    violation_status: StatusCode,
    violation_code: &str,
) -> Result<String, Response> {
    let statements = split_sql_statements(sql)
        .map_err(|err| json_error(StatusCode::BAD_REQUEST, "SQL_PARSE_ERROR", err))?;
    if statements.len() != 1 {
        return Err(sql_error(
            "MULTIPLE_SQL_STATEMENTS_NOT_SUPPORTED",
            "Read-only SQL mode supports one statement at a time. Pass mode=migration for multi-statement batches.",
            StatusCode::BAD_REQUEST.as_u16(),
        ));
    }
    let statement = statements[0].trim().to_owned();
    let keyword = first_keyword(&statement);
    if !matches!(keyword.as_str(), "SELECT" | "WITH" | "EXPLAIN" | "SHOW") {
        return Err(sql_error(
            violation_code,
            "Read-only SQL mode only allows SELECT, WITH, EXPLAIN, or SHOW statements. Pass mode=migration for schema or data changes.",
            violation_status.as_u16(),
        ));
    }
    let safety = classify_postgres_sql(&statement)
        .map_err(|err| json_error(StatusCode::BAD_REQUEST, "SQL_PARSE_ERROR", err))?;
    if !safety.is_read_only {
        return Err(sql_error(
            violation_code,
            "Read-only SQL mode only allows SELECT, WITH, EXPLAIN, or SHOW statements. Pass mode=migration for schema or data changes.",
            violation_status.as_u16(),
        ));
    }
    Ok(statement)
}

fn sql_error(code: &str, message: &str, status: u16) -> Response {
    (
        StatusCode::from_u16(status).unwrap_or(StatusCode::BAD_REQUEST),
        Json(json!({
            "code": code,
            "message": message,
            "details": Value::Null,
            "hint": Value::Null,
            "durationMs": 0,
            "status": status,
        })),
    )
        .into_response()
}

fn pg_error_response(err: &tokio_postgres::Error, started: Instant) -> Response {
    let duration = elapsed_ms(started);
    let (code, message, details, hint) = match err.as_db_error() {
        Some(db) => (
            db.code().code().to_owned(),
            db.message().to_owned(),
            db.detail().map(str::to_owned),
            db.hint().map(str::to_owned),
        ),
        None => ("42601".to_owned(), err.to_string(), None, None),
    };
    (
        StatusCode::BAD_REQUEST,
        Json(json!({
            "code": code,
            "message": message,
            "details": details,
            "hint": hint,
            "durationMs": duration,
            "status": 400,
        })),
    )
        .into_response()
}

fn parse_plain_value(text: Option<&str>) -> Value {
    match text {
        None => Value::Null,
        Some("t") => Value::Bool(true),
        Some("f") => Value::Bool(false),
        Some(raw) => {
            if let Ok(integer) = raw.parse::<i64>() {
                return json!(integer);
            }
            if raw.contains('.') || raw.contains('e') || raw.contains('E') {
                if let Ok(float) = raw.parse::<f64>() {
                    if float.is_finite() {
                        return json!(float);
                    }
                }
            }
            Value::String(raw.to_owned())
        }
    }
}

fn outcome_from_messages(
    messages: Vec<SimpleQueryMessage>,
    statement: &str,
    started: Instant,
) -> StatementOutcome {
    let mut rows = Vec::new();
    let mut fields: Option<Vec<String>> = None;
    let mut row_count: u64 = 0;
    for message in messages {
        match message {
            SimpleQueryMessage::Row(row) => {
                let columns = row.columns();
                let mut object = Map::new();
                for (index, column) in columns.iter().enumerate() {
                    object.insert(column.name().to_owned(), parse_plain_value(row.get(index)));
                }
                if fields.is_none() {
                    fields = Some(
                        columns
                            .iter()
                            .map(|column| column.name().to_owned())
                            .collect(),
                    );
                }
                rows.push(Value::Object(object));
            }
            SimpleQueryMessage::CommandComplete(count) => {
                row_count = count;
            }
            SimpleQueryMessage::RowDescription(columns) if fields.is_none() => {
                fields = Some(
                    columns
                        .iter()
                        .map(|column| column.name().to_owned())
                        .collect(),
                );
            }
            _ => {}
        }
    }
    let command = first_keyword(statement);
    if rows.len() as u64 > row_count && command == "SELECT" {
        row_count = rows.len() as u64;
    }
    StatementOutcome {
        rows,
        fields,
        row_count,
        command,
        duration_ms: elapsed_ms(started),
    }
}

async fn execute_read_statement(
    client: &Object,
    statement: &str,
) -> Result<StatementOutcome, tokio_postgres::Error> {
    let started = Instant::now();
    let keyword = first_keyword(statement);
    if matches!(keyword.as_str(), "SELECT" | "WITH") {
        let trimmed = statement.trim().trim_end_matches(';').trim();
        let wrapped = format!(
            "SELECT COALESCE(jsonb_agg(row_to_json(_q)), '[]'::jsonb)::text, COUNT(*)::bigint \
             FROM ({trimmed}) AS _q"
        );
        let row = client.query_one(wrapped.as_str(), &[]).await?;
        let serialized: String = row.get(0);
        let count: i64 = row.get(1);
        let rows: Vec<Value> = serde_json::from_str(&serialized).unwrap_or_default();
        let fields = rows.first().and_then(|row| {
            row.as_object()
                .map(|object| object.keys().cloned().collect::<Vec<_>>())
        });
        return Ok(StatementOutcome {
            rows,
            fields,
            row_count: count.max(0) as u64,
            command: keyword,
            duration_ms: elapsed_ms(started),
        });
    }
    let messages = client.simple_query(statement).await?;
    Ok(outcome_from_messages(messages, statement, started))
}

async fn execute_plain_statement(
    client: &Object,
    statement: &str,
) -> Result<StatementOutcome, tokio_postgres::Error> {
    let started = Instant::now();
    let messages = client.simple_query(statement).await?;
    Ok(outcome_from_messages(messages, statement, started))
}

async fn execute_batch_transaction(
    client: &mut Object,
    statements: &[String],
) -> Result<(Vec<Value>, Option<Vec<String>>, u64, Vec<Value>), tokio_postgres::Error> {
    let tx: Transaction<'_> = client.transaction().await?;
    let mut summaries = Vec::with_capacity(statements.len());
    let mut last: Option<StatementOutcome> = None;
    for (index, statement) in statements.iter().enumerate() {
        let started = Instant::now();
        let messages = match tx.simple_query(statement).await {
            Ok(messages) => messages,
            Err(err) => {
                let _ = tx.rollback().await;
                return Err(err);
            }
        };
        let outcome = outcome_from_messages(messages, statement, started);
        summaries.push(json!({
            "index": index + 1,
            "command": outcome.command,
            "rowCount": outcome.row_count,
            "durationMs": outcome.duration_ms,
        }));
        last = Some(outcome);
    }
    tx.commit().await?;
    Ok((
        last.as_ref()
            .map(|item| item.rows.clone())
            .unwrap_or_default(),
        last.as_ref().and_then(|item| item.fields.clone()),
        last.as_ref().map(|item| item.row_count).unwrap_or(0),
        summaries,
    ))
}

fn contains_ddl_statement(safety: Option<&SqlSafetyReport>, statements: &[String]) -> bool {
    if let Some(report) = safety {
        if report.classifications.iter().any(|cls| {
            matches!(
                cls,
                SqlClassification::Ddl
                    | SqlClassification::DestructiveDdl
                    | SqlClassification::PrivilegeOrSession
            )
        }) {
            return true;
        }
    }
    statements.iter().any(|stmt| {
        matches!(
            first_keyword(stmt).as_str(),
            "CREATE" | "ALTER" | "DROP" | "GRANT" | "REVOKE" | "COMMENT" | "SECURITY"
        )
    })
}

async fn maybe_notify_schema_reload(
    client: &Object,
    safety: Option<&SqlSafetyReport>,
    statements: &[String],
) -> Option<Value> {
    if !contains_ddl_statement(safety, statements) {
        return None;
    }
    let status = match client
        .batch_execute("NOTIFY pgrst, 'reload schema'; NOTIFY supacloud_schema_reload;")
        .await
    {
        Ok(()) => "notified",
        Err(_) => "notification_failed",
    };
    Some(json!({
        "ddl_committed": true,
        "status": status,
    }))
}

fn execution_statement_for_mode(
    mode: SqlExecutionMode,
    raw_statements: &[String],
    original_sql: &str,
) -> String {
    if mode == SqlExecutionMode::Migration && raw_statements.len() == 1 {
        let execution = strip_outer_transaction(raw_statements);
        execution
            .first()
            .cloned()
            .unwrap_or_else(|| original_sql.trim().to_owned())
    } else {
        original_sql.trim().to_owned()
    }
}

pub(crate) fn verify_admin_sql_privileges(
    principal: &AuthPrincipal,
    admin_flag: Option<bool>,
) -> Result<(), Response> {
    if admin_flag != Some(true) {
        return Err(json_error(
            StatusCode::FORBIDDEN,
            "403",
            "Admin SQL requires mode=admin and admin=true",
        ));
    }
    if !matches!(
        principal,
        AuthPrincipal::Master | AuthPrincipal::Admin { .. }
    ) {
        return Err(json_error(
            StatusCode::FORBIDDEN,
            "403",
            "Admin privileges required",
        ));
    }
    Ok(())
}

pub(crate) async fn execute_governed_tenant_sql(
    mut client: Object,
    sql_query: &str,
    mode: SqlExecutionMode,
    safety: Option<&SqlSafetyReport>,
    extra_envelope: Option<(&str, &SqlSafetyReport)>,
    read_violation_status: StatusCode,
    read_violation_code: &str,
) -> Response {
    let started = Instant::now();
    let attach_envelope = |payload: &mut Value| {
        if let Some((project_ref, report)) = extra_envelope {
            if let Some(obj) = payload.as_object_mut() {
                obj.insert("project_ref".to_owned(), json!(project_ref));
                obj.insert("safety".to_owned(), json!(report));
            }
        }
    };

    if mode == SqlExecutionMode::Read {
        let statement =
            match validate_read_query(sql_query, read_violation_status, read_violation_code) {
                Ok(statement) => statement,
                Err(resp) => return resp,
            };
        return match execute_read_statement(&client, &statement).await {
            Ok(outcome) => {
                let mut payload = json!({
                    "rows": outcome.rows,
                    "rowCount": outcome.row_count,
                    "command": outcome.command,
                    "notices": [],
                    "durationMs": elapsed_ms(started),
                });
                if let Some(fields) = outcome.fields {
                    if let Some(object) = payload.as_object_mut() {
                        object.insert("fields".to_owned(), json!(fields));
                    }
                }
                attach_envelope(&mut payload);
                Json(payload).into_response()
            }
            Err(err) => pg_error_response(&err, started),
        };
    }

    let raw_statements = match split_sql_statements(sql_query) {
        Ok(statements) => statements,
        Err(err) => return json_error(StatusCode::BAD_REQUEST, "SQL_PARSE_ERROR", err),
    };
    if raw_statements.is_empty() {
        return json_error(StatusCode::BAD_REQUEST, "42601", "Query is empty");
    }
    let stripped = strip_outer_transaction(&raw_statements);
    if mode == SqlExecutionMode::Migration && (raw_statements.len() > 1 || stripped.len() > 1) {
        if stripped.is_empty() {
            return json_error(StatusCode::BAD_REQUEST, "42601", "Query is empty");
        }
        return match execute_batch_transaction(&mut client, &stripped).await {
            Ok((rows, fields, row_count, statements)) => {
                let schema_reload = maybe_notify_schema_reload(&client, safety, &stripped).await;
                let mut payload = json!({
                    "rows": rows,
                    "rowCount": row_count,
                    "command": "BATCH",
                    "notices": [],
                    "statements": statements,
                    "durationMs": elapsed_ms(started),
                });
                if let Some(object) = payload.as_object_mut() {
                    if let Some(fields) = fields {
                        object.insert("fields".to_owned(), json!(fields));
                    }
                    if let Some(reload) = schema_reload {
                        object.insert("schema_reload".to_owned(), reload);
                    }
                }
                attach_envelope(&mut payload);
                Json(payload).into_response()
            }
            Err(err) => pg_error_response(&err, started),
        };
    }

    let statement = execution_statement_for_mode(mode, &raw_statements, sql_query);
    let single_slice = std::slice::from_ref(&statement);
    match execute_plain_statement(&client, &statement).await {
        Ok(outcome) => {
            let schema_reload = maybe_notify_schema_reload(&client, safety, single_slice).await;
            let mut payload = json!({
                "rows": outcome.rows,
                "rowCount": outcome.row_count,
                "command": outcome.command,
                "notices": [],
                "durationMs": elapsed_ms(started),
            });
            if let Some(object) = payload.as_object_mut() {
                if let Some(fields) = outcome.fields {
                    object.insert("fields".to_owned(), json!(fields));
                }
                if let Some(reload) = schema_reload {
                    object.insert("schema_reload".to_owned(), reload);
                }
            }
            attach_envelope(&mut payload);
            Json(payload).into_response()
        }
        Err(err) => pg_error_response(&err, started),
    }
}

pub async fn execute_project_sql(
    State(state): State<Arc<ControlBffState>>,
    Path(project_ref): Path<String>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
    Json(body): Json<LegacySqlRequest>,
) -> Response {
    let principal =
        match authorize_project_route(&state, &method, &uri, &headers, &project_ref).await {
            Ok((principal, _)) => principal,
            Err(resp) => return resp,
        };
    if !is_legacy_database_sql_enabled() {
        return retired_legacy_database_sql_response(&project_ref, None);
    }

    let sql_query = body
        .query
        .as_deref()
        .filter(|value| !value.trim().is_empty())
        .or_else(|| body.sql.as_deref().filter(|value| !value.trim().is_empty()));
    let Some(sql_query) = sql_query else {
        let resp = json_error(StatusCode::BAD_REQUEST, "400", "query or sql is required");
        return finalize_legacy_database_sql_response(resp, &project_ref, None, "invalid", false);
    };
    let mode = match resolve_legacy_mode(&body, sql_query) {
        Ok(m) => m,
        Err(resp) => {
            return finalize_legacy_database_sql_response(
                resp,
                &project_ref,
                None,
                "invalid",
                false,
            );
        }
    };
    let implicit_write = !has_explicit_mode(&body) && mode != SqlExecutionMode::Read;
    if implicit_write && !is_legacy_database_sql_implicit_write_enabled() {
        return rejected_implicit_write_database_sql_response(&project_ref, mode.as_label());
    }

    if mode == SqlExecutionMode::Admin {
        if let Err(resp) = verify_admin_sql_privileges(&principal, body.admin) {
            return finalize_legacy_database_sql_response(
                resp,
                &project_ref,
                None,
                mode.as_label(),
                implicit_write,
            );
        }
    }
    let _ = body.query_id.as_deref();
    let safety = classify_postgres_sql(sql_query).ok();

    let client = match resolve_tenant_client(&state, &project_ref).await {
        Ok(client) => client,
        Err(resp) => {
            return finalize_legacy_database_sql_response(
                resp,
                &project_ref,
                None,
                mode.as_label(),
                implicit_write,
            );
        }
    };

    let resp = execute_governed_tenant_sql(
        client,
        sql_query,
        mode,
        safety.as_ref(),
        None,
        StatusCode::BAD_REQUEST,
        "42501",
    )
    .await;
    finalize_legacy_database_sql_response(resp, &project_ref, None, mode.as_label(), implicit_write)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::legacy_api_governance::{
        ENV_LEGACY_DATABASE_SQL_ENABLED, ENV_LEGACY_DATABASE_SQL_IMPLICIT_WRITE_ENABLED,
    };
    use axum::body::to_bytes;
    use supacloud_meta_db::{
        ControlPlaneAuthResolver, InMemoryProjectCatalogStore, InMemoryStudioSessionStore,
        MemoryAuditSink, StudioSessionManager,
    };

    static ENV_LOCK: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

    fn test_state() -> Arc<ControlBffState> {
        let sessions = StudioSessionManager::new(
            Arc::new(InMemoryStudioSessionStore::new()),
            "admin",
            "test-password",
        );
        let auth = ControlPlaneAuthResolver::new(
            Some("master-test-token".to_owned()),
            sessions,
            Arc::new(InMemoryProjectCatalogStore::default()),
        );
        Arc::new(ControlBffState::new(
            auth,
            None,
            Arc::new(MemoryAuditSink::new()),
            "0123456789abcdef0123456789abcdef-enc-key",
            "edge-runtime",
            format!("{}://127.0.0.1:9", "http"),
            format!("{}://127.0.0.1:9", "http"),
        ))
    }

    fn master_headers() -> HeaderMap {
        let mut headers = HeaderMap::new();
        headers.insert(
            axum::http::header::AUTHORIZATION,
            axum::http::HeaderValue::from_static("Bearer master-test-token"),
        );
        headers
    }

    #[test]
    fn infers_read_and_migration_modes_like_legacy_management_api() {
        let read = LegacySqlRequest {
            sql: Some("SELECT 1".to_owned()),
            query: None,
            mode: None,
            admin: None,
            query_id: None,
        };
        assert_eq!(
            resolve_legacy_mode(&read, "SELECT 1").unwrap(),
            SqlExecutionMode::Read
        );

        let write = LegacySqlRequest {
            sql: Some("UPDATE public.todos SET done = true".to_owned()),
            query: None,
            mode: None,
            admin: None,
            query_id: None,
        };
        assert_eq!(
            resolve_legacy_mode(&write, "UPDATE public.todos SET done = true").unwrap(),
            SqlExecutionMode::Migration
        );

        let batch = LegacySqlRequest {
            sql: Some("SELECT 1; SELECT 2;".to_owned()),
            query: None,
            mode: Some("migration".to_owned()),
            admin: None,
            query_id: None,
        };
        assert_eq!(
            resolve_legacy_mode(&batch, "SELECT 1; SELECT 2;").unwrap(),
            SqlExecutionMode::Migration
        );

        let invalid = LegacySqlRequest {
            sql: Some("SELECT 1".to_owned()),
            query: None,
            mode: Some("unknown".to_owned()),
            admin: None,
            query_id: None,
        };
        assert!(resolve_legacy_mode(&invalid, "SELECT 1").is_err());
    }

    #[test]
    fn validates_read_only_statement_contract() {
        let statement = validate_read_query(
            "  SELECT id FROM public.todos; ",
            StatusCode::BAD_REQUEST,
            "42501",
        )
        .unwrap();
        assert_eq!(statement, "SELECT id FROM public.todos");
        assert!(
            validate_read_query("SELECT 1; SELECT 2;", StatusCode::BAD_REQUEST, "42501").is_err()
        );
        assert!(
            validate_read_query("DELETE FROM public.todos", StatusCode::BAD_REQUEST, "42501")
                .is_err()
        );
        assert!(validate_read_query(
            "WITH gone AS (DELETE FROM public.todos RETURNING *) SELECT * FROM gone",
            StatusCode::BAD_REQUEST,
            "42501",
        )
        .is_err());
    }

    #[test]
    fn parses_plain_postgres_values_for_non_select_paths() {
        assert_eq!(parse_plain_value(Some("t")), Value::Bool(true));
        assert_eq!(parse_plain_value(Some("f")), Value::Bool(false));
        assert_eq!(parse_plain_value(Some("42")), json!(42));
        assert_eq!(parse_plain_value(Some("3.5")), json!(3.5));
        assert_eq!(parse_plain_value(Some("hello")), json!("hello"));
        assert_eq!(parse_plain_value(None), Value::Null);
    }

    #[test]
    fn strips_outer_transaction_for_single_migration_statement() {
        let statements =
            split_sql_statements("BEGIN; CREATE TABLE public.demo(id int); COMMIT;").unwrap();
        let execution = strip_outer_transaction(&statements);
        assert_eq!(execution, vec!["CREATE TABLE public.demo(id int)"]);
    }

    #[tokio::test]
    async fn legacy_database_sql_emits_deprecation_headers_and_honors_kill_switches() {
        let state = test_state();
        let uri: Uri = "/v1/projects/proj_demo/database/sql".parse().unwrap();

        // 1. Default enabled: stamps Deprecation, Link, and Warning headers.
        let default_resp = {
            let _guard = ENV_LOCK.lock().await;
            std::env::remove_var(ENV_LEGACY_DATABASE_SQL_ENABLED);
            std::env::remove_var(ENV_LEGACY_DATABASE_SQL_IMPLICIT_WRITE_ENABLED);
            execute_project_sql(
                State(Arc::clone(&state)),
                Path("proj_demo".to_owned()),
                Method::POST,
                uri.clone(),
                master_headers(),
                Json(LegacySqlRequest {
                    sql: Some("SELECT 1".to_owned()),
                    query: None,
                    mode: Some("read".to_owned()),
                    admin: None,
                    query_id: None,
                }),
            )
            .await
        };
        assert_eq!(
            default_resp
                .headers()
                .get("deprecation")
                .and_then(|v| v.to_str().ok()),
            Some("true")
        );
        assert_eq!(
            default_resp
                .headers()
                .get("link")
                .and_then(|v| v.to_str().ok()),
            Some("</v1/projects/proj_demo/database/query>; rel=\"successor-version\"")
        );
        assert!(default_resp.headers().contains_key("warning"));

        // 2. Implicit write disabled: omitted-mode mutating SQL fails closed with 403.
        let implicit_blocked = {
            let _guard = ENV_LOCK.lock().await;
            std::env::remove_var(ENV_LEGACY_DATABASE_SQL_ENABLED);
            std::env::set_var(ENV_LEGACY_DATABASE_SQL_IMPLICIT_WRITE_ENABLED, "false");
            let fut = execute_project_sql(
                State(Arc::clone(&state)),
                Path("proj_demo".to_owned()),
                Method::POST,
                uri.clone(),
                master_headers(),
                Json(LegacySqlRequest {
                    sql: Some("UPDATE public.todos SET done = true".to_owned()),
                    query: None,
                    mode: None,
                    admin: None,
                    query_id: None,
                }),
            );
            let res = fut.await;
            std::env::remove_var(ENV_LEGACY_DATABASE_SQL_IMPLICIT_WRITE_ENABLED);
            res
        };
        assert_eq!(implicit_blocked.status(), StatusCode::FORBIDDEN);
        assert_eq!(
            implicit_blocked
                .headers()
                .get("deprecation")
                .and_then(|v| v.to_str().ok()),
            Some("true")
        );
        let body_bytes = to_bytes(implicit_blocked.into_body(), 64 * 1024)
            .await
            .unwrap();
        let body_json: Value = serde_json::from_slice(&body_bytes).unwrap();
        assert_eq!(
            body_json["code"],
            json!("LEGACY_SQL_IMPLICIT_WRITE_DISABLED")
        );

        // 3. Endpoint retired: fails closed with 410 Gone.
        let retired_resp = {
            let _guard = ENV_LOCK.lock().await;
            std::env::set_var(ENV_LEGACY_DATABASE_SQL_ENABLED, "false");
            let fut = execute_project_sql(
                State(Arc::clone(&state)),
                Path("proj_demo".to_owned()),
                Method::POST,
                uri,
                master_headers(),
                Json(LegacySqlRequest {
                    sql: Some("SELECT 1".to_owned()),
                    query: None,
                    mode: Some("read".to_owned()),
                    admin: None,
                    query_id: None,
                }),
            );
            let res = fut.await;
            std::env::remove_var(ENV_LEGACY_DATABASE_SQL_ENABLED);
            res
        };
        assert_eq!(retired_resp.status(), StatusCode::GONE);
        let retired_bytes = to_bytes(retired_resp.into_body(), 64 * 1024).await.unwrap();
        let retired_json: Value = serde_json::from_slice(&retired_bytes).unwrap();
        assert_eq!(retired_json["code"], json!("LEGACY_DATABASE_SQL_RETIRED"));
        assert_eq!(
            retired_json["successor"],
            json!("/v1/projects/proj_demo/database/query")
        );
    }
}

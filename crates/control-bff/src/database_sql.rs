//! Shared typed PostgreSQL execution engine for `POST /v1/projects/{project_ref}/database/query`
//! plus the `410 LEGACY_DATABASE_SQL_RETIRED` tombstone for retired
//! `POST /v1/projects/{project_ref}/database/sql`.

use crate::legacy_api_governance::retired_legacy_database_sql_response;
use crate::project_migrations::{split_sql_statements, strip_outer_transaction};
use crate::sql_studio::{classify_postgres_sql, SqlClassification, SqlSafetyReport};
use crate::state::{authorize_project_route, json_error, ControlBffState};
use axum::body::Bytes;
use axum::extract::{Path, State};
use axum::http::{HeaderMap, Method, StatusCode, Uri};
use axum::response::{IntoResponse, Response};
use axum::Json;
use deadpool_postgres::{Object, Transaction};
use serde_json::{json, Map, Value};
use std::sync::Arc;
use std::time::Instant;
use supacloud_meta_db::AuthPrincipal;
use tokio_postgres::SimpleQueryMessage;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum SqlExecutionMode {
    Read,
    Migration,
    Admin,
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
    _body: Bytes,
) -> Response {
    if let Err(resp) = authorize_project_route(&state, &method, &uri, &headers, &project_ref).await
    {
        return resp;
    }
    retired_legacy_database_sql_response(&project_ref, None)
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::body::to_bytes;
    use supacloud_meta_db::{
        ControlPlaneAuthResolver, InMemoryProjectCatalogStore, InMemoryStudioSessionStore,
        MemoryAuditSink, StudioSessionManager,
    };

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
    async fn legacy_database_sql_and_cancel_unconditionally_return_410_with_successor_links() {
        let state = test_state();
        let uri: Uri = "/v1/projects/proj_demo/database/sql".parse().unwrap();

        let unauth_resp = execute_project_sql(
            State(Arc::clone(&state)),
            Path("proj_demo".to_owned()),
            Method::POST,
            uri.clone(),
            HeaderMap::new(),
            Bytes::from_static(b"{}"),
        )
        .await;
        assert_eq!(unauth_resp.status(), StatusCode::UNAUTHORIZED);

        let retired_resp = execute_project_sql(
            State(Arc::clone(&state)),
            Path("proj_demo".to_owned()),
            Method::POST,
            uri,
            master_headers(),
            Bytes::from_static(b"{\"sql\":\"SELECT 1\"}"),
        )
        .await;
        assert_eq!(retired_resp.status(), StatusCode::GONE);
        assert_eq!(
            retired_resp
                .headers()
                .get("deprecation")
                .and_then(|v| v.to_str().ok()),
            Some("true")
        );
        assert_eq!(
            retired_resp
                .headers()
                .get("link")
                .and_then(|v| v.to_str().ok()),
            Some("</v1/projects/proj_demo/database/query>; rel=\"successor-version\"")
        );
        assert!(retired_resp.headers().contains_key("warning"));
        let retired_bytes = to_bytes(retired_resp.into_body(), 64 * 1024).await.unwrap();
        let retired_json: Value = serde_json::from_slice(&retired_bytes).unwrap();
        assert_eq!(retired_json["code"], json!("LEGACY_DATABASE_SQL_RETIRED"));
        assert_eq!(
            retired_json["successor"],
            json!("/v1/projects/proj_demo/database/query")
        );

        let cancel_resp = crate::project_database_compat::database_sql_cancel_handler(
            State(state),
            Path(("proj_demo".to_owned(), "q_42".to_owned())),
            Method::POST,
            "/v1/projects/proj_demo/database/sql/q_42/cancel"
                .parse()
                .unwrap(),
            master_headers(),
        )
        .await;
        assert_eq!(cancel_resp.status(), StatusCode::GONE);
        assert_eq!(
            cancel_resp
                .headers()
                .get("link")
                .and_then(|v| v.to_str().ok()),
            Some("</v1/projects/proj_demo/database/query/q_42/cancel>; rel=\"successor-version\"")
        );
    }
}

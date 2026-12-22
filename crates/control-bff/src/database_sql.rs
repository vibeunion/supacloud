//! Legacy `POST /v1/projects/{project_ref}/database/sql` compatibility route.
//!
//! The retired Management API exposed a single SQL route that accepted `{sql}`
//! or `{query}` with `read | migration | admin` mode inference. Rust cutover
//! replaced it with the SQL Studio `/database/query` stub, which broke the CLI
//! `database query/list_tables/describe_columns`, FA deployment preflight and
//! `migration push`. This module restores the legacy request/response contract
//! and executes statements against the project's tenant database.

use crate::project_migrations::{
    resolve_tenant_client, split_sql_statements, strip_outer_transaction,
};
use crate::sql_studio::classify_postgres_sql;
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

#[derive(Debug, Clone, PartialEq, Eq)]
enum SqlMode {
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

fn elapsed_ms(started: Instant) -> u64 {
    started.elapsed().as_millis() as u64
}

fn first_keyword(sql: &str) -> String {
    sql.trim()
        .split_whitespace()
        .next()
        .unwrap_or("SQL")
        .trim_matches(|c: char| !c.is_ascii_alphabetic())
        .to_ascii_uppercase()
}

fn resolve_mode(body: &LegacySqlRequest, query: &str) -> SqlMode {
    if let Some(raw) = body.mode.as_deref() {
        match raw.trim().to_ascii_lowercase().as_str() {
            "read" => return SqlMode::Read,
            "migration" => return SqlMode::Migration,
            "admin" => return SqlMode::Admin,
            _ => {}
        }
    }
    match classify_postgres_sql(query) {
        Ok(report) if report.statement_count == 1 && report.is_read_only => SqlMode::Read,
        _ => SqlMode::Migration,
    }
}

fn validate_read_query(sql: &str) -> Result<String, Response> {
    let statements = split_sql_statements(sql)
        .map_err(|err| json_error(StatusCode::BAD_REQUEST, "SQL_PARSE_ERROR", err))?;
    if statements.len() != 1 {
        return Err(sql_error(
            "MULTIPLE_SQL_STATEMENTS_NOT_SUPPORTED",
            "SQL editor supports one statement at a time. Run each statement separately.",
            400,
        ));
    }
    let statement = statements[0].trim().to_owned();
    let keyword = first_keyword(&statement);
    if !matches!(keyword.as_str(), "SELECT" | "WITH" | "EXPLAIN" | "SHOW") {
        return Err(sql_error(
            "42501",
            "Read-only SQL endpoint only allows SELECT, WITH, EXPLAIN, or SHOW statements. Use the migration endpoint for schema/data changes.",
            400,
        ));
    }
    let safety = classify_postgres_sql(&statement)
        .map_err(|err| json_error(StatusCode::BAD_REQUEST, "SQL_PARSE_ERROR", err))?;
    if !safety.is_read_only {
        return Err(sql_error(
            "42501",
            "Read-only SQL endpoint only allows SELECT, WITH, EXPLAIN, or SHOW statements. Use the migration endpoint for schema/data changes.",
            400,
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
            SimpleQueryMessage::RowDescription(columns) => {
                if fields.is_none() {
                    fields = Some(
                        columns
                            .iter()
                            .map(|column| column.name().to_owned())
                            .collect(),
                    );
                }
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
        let wrapped = format!(
            "SELECT COALESCE(jsonb_agg(row_to_json(_q)), '[]'::jsonb)::text, COUNT(*)::bigint \
             FROM ({statement}) AS _q"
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
    let last = last;
    Ok((
        last.as_ref()
            .map(|item| item.rows.clone())
            .unwrap_or_default(),
        last.as_ref().and_then(|item| item.fields.clone()),
        last.as_ref().map(|item| item.row_count).unwrap_or(0),
        summaries,
    ))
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
    let sql_query = body
        .query
        .as_deref()
        .filter(|value| !value.trim().is_empty())
        .or_else(|| body.sql.as_deref().filter(|value| !value.trim().is_empty()));
    let Some(sql_query) = sql_query else {
        return json_error(StatusCode::BAD_REQUEST, "400", "query or sql is required");
    };
    let mode = resolve_mode(&body, sql_query);
    if mode == SqlMode::Admin {
        if body.admin != Some(true) {
            return json_error(
                StatusCode::FORBIDDEN,
                "403",
                "Admin SQL requires mode=admin and admin=true",
            );
        }
        if !matches!(
            principal,
            AuthPrincipal::Master | AuthPrincipal::Admin { .. }
        ) {
            return json_error(StatusCode::FORBIDDEN, "403", "Admin privileges required");
        }
    }
    let _ = body.query_id.as_deref();

    let started = Instant::now();
    let mut client = match resolve_tenant_client(&state, &project_ref).await {
        Ok(client) => client,
        Err(resp) => return resp,
    };

    if mode == SqlMode::Read {
        let statement = match validate_read_query(sql_query) {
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
    if mode == SqlMode::Migration && raw_statements.len() > 1 {
        let execution_statements = strip_outer_transaction(&raw_statements);
        if execution_statements.is_empty() {
            return json_error(StatusCode::BAD_REQUEST, "42601", "Query is empty");
        }
        return match execute_batch_transaction(&mut client, &execution_statements).await {
            Ok((rows, fields, row_count, statements)) => {
                let mut payload = json!({
                    "rows": rows,
                    "rowCount": row_count,
                    "command": "BATCH",
                    "notices": [],
                    "statements": statements,
                    "durationMs": elapsed_ms(started),
                });
                if let Some(fields) = fields {
                    if let Some(object) = payload.as_object_mut() {
                        object.insert("fields".to_owned(), json!(fields));
                    }
                }
                Json(payload).into_response()
            }
            Err(err) => pg_error_response(&err, started),
        };
    }
    let statement = execution_statement_for_mode(mode, &raw_statements, sql_query);
    match execute_plain_statement(&client, &statement).await {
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
            Json(payload).into_response()
        }
        Err(err) => pg_error_response(&err, started),
    }
}

fn execution_statement_for_mode(
    mode: SqlMode,
    raw_statements: &[String],
    original_sql: &str,
) -> String {
    if mode == SqlMode::Migration && raw_statements.len() == 1 {
        let execution = strip_outer_transaction(raw_statements);
        execution
            .first()
            .cloned()
            .unwrap_or_else(|| original_sql.trim().to_owned())
    } else {
        original_sql.trim().to_owned()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn infers_read_and_migration_modes_like_legacy_management_api() {
        let read = LegacySqlRequest {
            sql: Some("SELECT 1".to_owned()),
            query: None,
            mode: None,
            admin: None,
            query_id: None,
        };
        assert_eq!(resolve_mode(&read, "SELECT 1"), SqlMode::Read);

        let write = LegacySqlRequest {
            sql: Some("UPDATE public.todos SET done = true".to_owned()),
            query: None,
            mode: None,
            admin: None,
            query_id: None,
        };
        assert_eq!(
            resolve_mode(&write, "UPDATE public.todos SET done = true"),
            SqlMode::Migration
        );

        let batch = LegacySqlRequest {
            sql: Some("SELECT 1; SELECT 2;".to_owned()),
            query: None,
            mode: Some("migration".to_owned()),
            admin: None,
            query_id: None,
        };
        assert_eq!(
            resolve_mode(&batch, "SELECT 1; SELECT 2;"),
            SqlMode::Migration
        );
    }

    #[test]
    fn validates_read_only_statement_contract() {
        let statement = validate_read_query("  SELECT id FROM public.todos; ").unwrap();
        assert_eq!(statement, "SELECT id FROM public.todos");
        assert!(validate_read_query("SELECT 1; SELECT 2;").is_err());
        assert!(validate_read_query("DELETE FROM public.todos").is_err());
        assert!(validate_read_query(
            "WITH gone AS (DELETE FROM public.todos RETURNING *) SELECT * FROM gone"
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
}

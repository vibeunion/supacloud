//! Project database migration compatibility routes backed by the tenant
//! PostgreSQL migration ledger (`supabase_migrations.schema_migrations` plus the
//! legacy `public.schema_migrations` mirror).

use crate::sql_studio::{expected_project_database_name, replace_dsn_database_name};
use crate::state::{authorize_project_route, json_error, ControlBffState};
use axum::extract::{Path, State};
use axum::http::{HeaderMap, Method, StatusCode, Uri};
use axum::response::{IntoResponse, Response};
use axum::Json;
use deadpool_postgres::Object;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::sync::Arc;

const MAX_INVENTORY_BYTES: usize = 64 * 1024 * 1024;

#[derive(Debug, Serialize)]
struct MigrationChecksumInput<'a> {
    version: &'a str,
    name: Option<&'a str>,
    statements: &'a [String],
}

fn normalize_statement(statement: &str) -> String {
    statement
        .replace("\r\n", "\n")
        .replace('\r', "\n")
        .trim()
        .to_owned()
}

pub(crate) fn calculate_migration_checksum(
    version: &str,
    name: Option<&str>,
    statements: &[String],
) -> String {
    let normalized: Vec<String> = statements
        .iter()
        .map(|s| normalize_statement(s))
        .filter(|s| !s.is_empty())
        .collect();
    let input = MigrationChecksumInput {
        version: version.trim(),
        name: name.map(str::trim).filter(|s| !s.is_empty()),
        statements: &normalized,
    };
    let encoded = serde_json::to_string(&input).unwrap_or_default();
    let mut hasher = Sha256::new();
    hasher.update(encoded.as_bytes());
    hex::encode(hasher.finalize())
}

fn canonical_version(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.len() > 19 || !trimmed.bytes().all(|b| b.is_ascii_digit()) {
        return Err("Migration version must be a positive PostgreSQL bigint value".to_owned());
    }
    let parsed: i64 = trimmed.parse().map_err(|_| {
        "Migration version is outside the supported PostgreSQL bigint range".to_owned()
    })?;
    if parsed < 1 {
        return Err(
            "Migration version is outside the supported PostgreSQL bigint range".to_owned(),
        );
    }
    Ok(parsed.to_string())
}

fn normalize_name(raw: Option<&str>, fallback: &str) -> Result<String, String> {
    let Some(raw) = raw else {
        return Ok(fallback.to_owned());
    };
    let name = raw.trim();
    if name.is_empty() {
        return Err("Migration name must be a non-empty string".to_owned());
    }
    if name.len() > 255 {
        return Err("Migration name must be at most 255 characters".to_owned());
    }
    Ok(name.to_owned())
}

fn normalize_statement_list(raw: &[String]) -> Vec<String> {
    raw.iter()
        .map(|statement| statement.trim().to_owned())
        .filter(|statement| !statement.is_empty())
        .collect()
}

/// Splits PostgreSQL SQL into statements while preserving strings, comments,
/// identifiers, and dollar-quoted bodies. Ported from the retired Management
/// API `splitSqlStatements` contract.
pub(crate) fn split_sql_statements(sql: &str) -> Result<Vec<String>, String> {
    let chars: Vec<char> = sql.chars().collect();
    let len = chars.len();
    let mut statements = Vec::new();
    let mut buffer = String::new();
    let mut contains_sql = false;
    let mut i = 0usize;
    let mut in_single = false;
    let mut single_escape_backslash = false;
    let mut in_double = false;
    let mut in_line_comment = false;
    let mut block_depth = 0usize;
    let mut dollar_tag = String::new();

    let starts_escape = |index: usize, chars: &[char]| -> bool {
        if index == 0 {
            return false;
        }
        let prefix = chars[index - 1];
        let preceding = if index >= 2 { chars[index - 2] } else { '\0' };
        matches!(prefix, 'e' | 'E')
            && !(preceding.is_ascii_alphanumeric() || preceding == '_' || preceding == '$')
    };
    let dollar_tag_at = |index: usize, chars: &[char]| -> String {
        if index > 0 {
            let previous = chars[index - 1];
            if previous.is_ascii_alphanumeric() || previous == '_' || previous == '$' {
                return String::new();
            }
        }
        if index + 1 < chars.len() && chars[index + 1] == '$' {
            return "$$".to_owned();
        }
        if index + 1 >= chars.len()
            || !(chars[index + 1].is_ascii_alphabetic() || chars[index + 1] == '_')
        {
            return String::new();
        }
        let mut end = index + 2;
        while end < chars.len() && (chars[end].is_ascii_alphanumeric() || chars[end] == '_') {
            end += 1;
        }
        if end < chars.len() && chars[end] == '$' {
            chars[index..=end].iter().collect()
        } else {
            String::new()
        }
    };

    while i < len {
        let ch = chars[i];
        if in_line_comment {
            buffer.push(ch);
            if ch == '\n' {
                in_line_comment = false;
            }
            i += 1;
            continue;
        }
        if block_depth > 0 {
            buffer.push(ch);
            if ch == '/' && i + 1 < len && chars[i + 1] == '*' {
                buffer.push(chars[i + 1]);
                block_depth += 1;
                i += 2;
                continue;
            }
            if ch == '*' && i + 1 < len && chars[i + 1] == '/' {
                buffer.push(chars[i + 1]);
                block_depth -= 1;
                i += 2;
                continue;
            }
            i += 1;
            continue;
        }
        if in_single {
            buffer.push(ch);
            if single_escape_backslash && ch == '\\' && i + 1 < len {
                buffer.push(chars[i + 1]);
                i += 2;
                continue;
            }
            if ch == '\'' && i + 1 < len && chars[i + 1] == '\'' {
                buffer.push(chars[i + 1]);
                i += 2;
                continue;
            }
            if ch == '\'' {
                in_single = false;
                single_escape_backslash = false;
            }
            i += 1;
            continue;
        }
        if in_double {
            buffer.push(ch);
            if ch == '"' && i + 1 < len && chars[i + 1] == '"' {
                buffer.push(chars[i + 1]);
                i += 2;
                continue;
            }
            if ch == '"' {
                in_double = false;
            }
            i += 1;
            continue;
        }
        if !dollar_tag.is_empty() {
            let tag_chars: Vec<char> = dollar_tag.chars().collect();
            if chars[i..].starts_with(&tag_chars) {
                buffer.push_str(&dollar_tag);
                i += tag_chars.len();
                dollar_tag.clear();
                continue;
            }
            buffer.push(ch);
            i += 1;
            continue;
        }
        if ch == '-' && i + 1 < len && chars[i + 1] == '-' {
            buffer.push_str("--");
            in_line_comment = true;
            i += 2;
            continue;
        }
        if ch == '/' && i + 1 < len && chars[i + 1] == '*' {
            buffer.push_str("/*");
            block_depth = 1;
            i += 2;
            continue;
        }
        if ch == '\'' {
            buffer.push(ch);
            contains_sql = true;
            in_single = true;
            single_escape_backslash = starts_escape(i, &chars);
            i += 1;
            continue;
        }
        if ch == '"' {
            buffer.push(ch);
            contains_sql = true;
            in_double = true;
            i += 1;
            continue;
        }
        if ch == '$' {
            let tag = dollar_tag_at(i, &chars);
            if !tag.is_empty() {
                buffer.push_str(&tag);
                i += tag.chars().count();
                dollar_tag = tag;
                contains_sql = true;
                continue;
            }
        }
        if ch == ';' {
            let statement = buffer.trim().to_owned();
            if contains_sql && !statement.is_empty() {
                statements.push(statement);
            }
            buffer.clear();
            contains_sql = false;
            i += 1;
            continue;
        }
        buffer.push(ch);
        if !ch.is_whitespace() {
            contains_sql = true;
        }
        i += 1;
    }
    if block_depth > 0 || in_single || in_double || !dollar_tag.is_empty() {
        return Err("Unterminated SQL comment, quoted literal, or dollar-quoted body".to_owned());
    }
    let statement = buffer.trim().to_owned();
    if contains_sql && !statement.is_empty() {
        statements.push(statement);
    }
    Ok(statements)
}

pub(crate) fn strip_outer_transaction(statements: &[String]) -> Vec<String> {
    if statements.len() < 2 {
        return statements.to_vec();
    }
    let normalize = |stmt: &str| -> String {
        let mut out = String::new();
        let mut chars = stmt.chars().peekable();
        while let Some(ch) = chars.next() {
            if ch == '-' && chars.peek() == Some(&'-') {
                for next in chars.by_ref() {
                    if next == '\n' {
                        break;
                    }
                }
                out.push(' ');
            } else if ch == '/' && chars.peek() == Some(&'*') {
                chars.next();
                while let Some(next) = chars.next() {
                    if next == '*' && chars.peek() == Some(&'/') {
                        chars.next();
                        break;
                    }
                }
                out.push(' ');
            } else {
                out.push(ch);
            }
        }
        out.split_whitespace()
            .collect::<Vec<_>>()
            .join(" ")
            .trim()
            .to_owned()
    };
    let first = normalize(&statements[0]).to_ascii_uppercase();
    let last = normalize(&statements[statements.len() - 1]).to_ascii_uppercase();
    let first_ok = matches!(
        first.as_str(),
        "BEGIN" | "BEGIN WORK" | "BEGIN TRANSACTION" | "START TRANSACTION"
    );
    let last_ok = matches!(
        last.as_str(),
        "COMMIT" | "END" | "COMMIT WORK" | "COMMIT TRANSACTION" | "END WORK" | "END TRANSACTION"
    );
    if first_ok && last_ok {
        statements[1..statements.len() - 1].to_vec()
    } else {
        statements.to_vec()
    }
}

pub(crate) async fn resolve_tenant_client(
    state: &ControlBffState,
    project_ref: &str,
) -> Result<Object, Response> {
    let Some(meta_pool) = state.meta_pool.as_ref() else {
        return Err(json_error(
            StatusCode::SERVICE_UNAVAILABLE,
            "PROJECT_DATABASE_BINDING_UNAVAILABLE",
            "control-plane database is not configured",
        ));
    };
    let meta_client = meta_pool.inner().get().await.map_err(|e| {
        json_error(
            StatusCode::SERVICE_UNAVAILABLE,
            "PROJECT_DATABASE_BINDING_UNAVAILABLE",
            format!("control-plane database unavailable: {e}"),
        )
    })?;
    let row = meta_client
        .query_opt(
            "SELECT COALESCE(db_name, 'supa_' || ref)
             FROM public.projects
             WHERE ref = $1 AND deleted_at IS NULL
             LIMIT 1",
            &[&project_ref],
        )
        .await
        .map_err(|e| {
            json_error(
                StatusCode::SERVICE_UNAVAILABLE,
                "PROJECT_DATABASE_BINDING_UNAVAILABLE",
                format!("failed to resolve project database binding: {e}"),
            )
        })?;
    let Some(row) = row else {
        return Err(json_error(
            StatusCode::NOT_FOUND,
            "PROJECT_NOT_FOUND",
            format!("project '{project_ref}' was not found"),
        ));
    };
    let db_name: String = row.get(0);
    if db_name != expected_project_database_name(project_ref) {
        return Err(json_error(
            StatusCode::CONFLICT,
            "PROJECT_DATABASE_BINDING_MISMATCH",
            format!("project '{project_ref}' resolved to unexpected database '{db_name}'"),
        ));
    }
    let Some(base_dsn) = state.database_url.as_deref() else {
        return Err(json_error(
            StatusCode::SERVICE_UNAVAILABLE,
            "PROJECT_DATABASE_BINDING_UNAVAILABLE",
            "control-plane database URL is not configured for project migrations",
        ));
    };
    let Some(dsn) = replace_dsn_database_name(base_dsn, &db_name) else {
        return Err(json_error(
            StatusCode::SERVICE_UNAVAILABLE,
            "PROJECT_DATABASE_BINDING_UNAVAILABLE",
            "control-plane database URL cannot be bound to the project database",
        ));
    };
    state
        .tenant_pools
        .checkout(project_ref, &dsn, &dsn)
        .await
        .map_err(|msg| {
            json_error(
                StatusCode::BAD_GATEWAY,
                "PROJECT_DATABASE_CONNECT_FAILED",
                msg,
            )
        })
}

async fn ensure_ledger_tables(client: &Object) -> Result<(), tokio_postgres::Error> {
    client
        .batch_execute(
            "CREATE SCHEMA IF NOT EXISTS supabase_migrations;
             CREATE TABLE IF NOT EXISTS supabase_migrations.schema_migrations (
               version TEXT PRIMARY KEY,
               statements TEXT[],
               name TEXT,
               checksum TEXT,
               inserted_at TIMESTAMPTZ NOT NULL DEFAULT now()
             );
             ALTER TABLE supabase_migrations.schema_migrations
               ADD COLUMN IF NOT EXISTS statements TEXT[];
             ALTER TABLE supabase_migrations.schema_migrations
               ADD COLUMN IF NOT EXISTS name TEXT;
             ALTER TABLE supabase_migrations.schema_migrations
               ADD COLUMN IF NOT EXISTS checksum TEXT;
             ALTER TABLE supabase_migrations.schema_migrations
               ADD COLUMN IF NOT EXISTS inserted_at TIMESTAMPTZ NOT NULL DEFAULT now();
             CREATE TABLE IF NOT EXISTS public.schema_migrations (
               version VARCHAR(255) PRIMARY KEY,
               statements TEXT[],
               name TEXT,
               checksum TEXT,
               inserted_at TIMESTAMPTZ NOT NULL DEFAULT now()
             );
             ALTER TABLE public.schema_migrations
               ADD COLUMN IF NOT EXISTS statements TEXT[];
             ALTER TABLE public.schema_migrations
               ADD COLUMN IF NOT EXISTS name TEXT;
             ALTER TABLE public.schema_migrations
               ADD COLUMN IF NOT EXISTS checksum TEXT;
             ALTER TABLE public.schema_migrations
               ADD COLUMN IF NOT EXISTS inserted_at TIMESTAMPTZ NOT NULL DEFAULT now();",
        )
        .await
}

#[derive(Debug, Clone)]
pub(crate) struct LedgerRow {
    pub(crate) version: String,
    pub(crate) name: Option<String>,
    pub(crate) statements: Vec<String>,
    pub(crate) checksum: String,
    pub(crate) applied_at: Option<String>,
}

fn normalize_ledger_row(
    version: String,
    name: Option<String>,
    statements: Option<Vec<String>>,
    stored_checksum: Option<String>,
    applied_at: Option<String>,
) -> Option<LedgerRow> {
    let version = canonical_version(&version).ok()?;
    let name = name.map(|n| n.trim().to_owned()).filter(|n| !n.is_empty());
    let statements: Vec<String> = statements
        .unwrap_or_default()
        .into_iter()
        .map(|s| normalize_statement(&s))
        .filter(|s| !s.is_empty())
        .collect();
    let stored = stored_checksum.map(|s| s.trim().to_owned()).filter(|s| {
        s.len() == 64
            && s.bytes()
                .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
    });
    let checksum = if statements.is_empty() {
        stored.unwrap_or_else(|| calculate_migration_checksum(&version, name.as_deref(), &[]))
    } else {
        calculate_migration_checksum(&version, name.as_deref(), &statements)
    };
    Some(LedgerRow {
        version,
        name,
        statements,
        checksum,
        applied_at,
    })
}

async fn read_ledger_table(client: &Object, canonical: bool) -> Result<Vec<LedgerRow>, String> {
    let table = if canonical {
        "supabase_migrations.schema_migrations"
    } else {
        "public.schema_migrations"
    };
    let sql = format!(
        "SELECT version::text, name, statements, checksum,
                to_char(inserted_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"')
         FROM {table}
         ORDER BY version::bigint ASC"
    );
    let rows = client
        .query(sql.as_str(), &[])
        .await
        .map_err(|e| e.to_string())?;
    let mut out = Vec::new();
    for row in rows {
        let version: String = row.try_get(0).map_err(|e| e.to_string())?;
        let name: Option<String> = row.try_get(1).map_err(|e| e.to_string())?;
        let statements: Option<Vec<String>> = row.try_get(2).map_err(|e| e.to_string())?;
        let checksum: Option<String> = row.try_get(3).map_err(|e| e.to_string())?;
        let applied_at: Option<String> = row.try_get(4).map_err(|e| e.to_string())?;
        if let Some(row) = normalize_ledger_row(version, name, statements, checksum, applied_at) {
            out.push(row);
        }
    }
    Ok(out)
}

pub(crate) async fn read_migration_ledger(client: &Object) -> Result<Vec<LedgerRow>, String> {
    let canonical = read_ledger_table(client, true).await?;
    if !canonical.is_empty() {
        return Ok(canonical);
    }
    read_ledger_table(client, false).await
}

async fn insert_ledger_row(
    tx: &tokio_postgres::Transaction<'_>,
    version: &str,
    name: &str,
    statements: &[String],
    checksum: &str,
) -> Result<(), tokio_postgres::Error> {
    for table in [
        "supabase_migrations.schema_migrations",
        "public.schema_migrations",
    ] {
        let sql = format!(
            "INSERT INTO {table} (version, statements, name, checksum, inserted_at)
             VALUES ($1::text, $2::text[], $3::text, $4::text, NOW())"
        );
        tx.execute(sql.as_str(), &[&version, &statements, &name, &checksum])
            .await?;
    }
    Ok(())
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
    let client = match resolve_tenant_client(&state, &project_ref).await {
        Ok(client) => client,
        Err(resp) => return resp,
    };
    if let Err(err) = ensure_ledger_tables(&client).await {
        return json_error(
            StatusCode::SERVICE_UNAVAILABLE,
            "migration_ledger_unavailable",
            format!("Migration ledger initialization failed: {err}"),
        );
    }
    match read_migration_ledger(&client).await {
        Ok(rows) => {
            let payload: Vec<Value> = rows
                .into_iter()
                .map(|row| {
                    json!({
                        "version": row.version,
                        "statements": row.statements,
                        "statement_count": row.statements.len(),
                        "name": row.name,
                        "checksum": row.checksum,
                        "applied_at": row.applied_at,
                    })
                })
                .collect();
            let encoded_len = serde_json::to_vec(&payload).map(|v| v.len()).unwrap_or(0);
            if encoded_len > MAX_INVENTORY_BYTES {
                return json_error(
                    StatusCode::PAYLOAD_TOO_LARGE,
                    "migration_inventory_too_large",
                    "Migration inventory exceeds response limit",
                );
            }
            Json(payload).into_response()
        }
        Err(err) => json_error(
            StatusCode::SERVICE_UNAVAILABLE,
            "migration_ledger_unavailable",
            format!("Migration ledger is temporarily unavailable: {err}"),
        ),
    }
}

fn migration_failure(status: StatusCode, code: &str, message: String) -> Response {
    let mut body = json!({
        "message": message.clone(),
        "code": code,
        "status": status.as_u16()
    });
    if let Some(obj) = body.as_object_mut() {
        obj.insert("error".to_owned(), Value::String(message));
    }
    (status, Json(body)).into_response()
}

#[derive(Debug, Deserialize)]
#[serde(untagged)]
enum MigrationBody {
    Structured {
        name: String,
        #[serde(default)]
        sql: Option<String>,
        #[serde(default)]
        statements: Option<Vec<String>>,
        #[serde(default)]
        version: Option<Value>,
    },
    Query {
        query: String,
        #[serde(default)]
        version: Option<Value>,
    },
}

#[derive(Debug, Clone)]
struct ParsedMigration {
    version: String,
    name: String,
    structured: bool,
    raw_statements: Vec<String>,
    normalized_statements: Vec<String>,
    execution_statements: Vec<String>,
}

fn parse_requested_version(raw: Option<&Value>) -> Result<String, String> {
    match raw {
        None | Some(Value::Null) => {
            let secs = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_secs())
                .unwrap_or(1);
            Ok(secs.to_string())
        }
        Some(Value::String(s)) => canonical_version(s),
        Some(Value::Number(n)) => {
            let text = n.to_string();
            canonical_version(&text)
        }
        Some(_) => Err("Migration version must be a positive PostgreSQL bigint value".to_owned()),
    }
}

fn parse_migration_body(body: &Value) -> Result<ParsedMigration, String> {
    let raw: MigrationBody = serde_json::from_value(body.clone())
        .map_err(|_| "Body must contain {query} or {name, sql/statements}".to_owned())?;
    let (name, structured, raw_statements, version_value) = match raw {
        MigrationBody::Query { query, version } => {
            let trimmed = query.trim();
            if trimmed.is_empty() {
                return Err("Migration contains no executable statements".to_owned());
            }
            (
                "cli_push".to_owned(),
                false,
                vec![trimmed.to_owned()],
                version,
            )
        }
        MigrationBody::Structured {
            name,
            sql,
            statements,
            version,
        } => {
            let mut raw = Vec::new();
            if let Some(statements) = statements {
                raw = statements
                    .into_iter()
                    .map(|s| s.trim().to_owned())
                    .filter(|s| !s.is_empty())
                    .collect();
            } else if let Some(sql) = sql {
                let trimmed = sql.trim();
                if !trimmed.is_empty() {
                    raw.push(trimmed.to_owned());
                }
            }
            if raw.is_empty() {
                return Err("Migration contains no executable statements".to_owned());
            }
            let name = normalize_name(Some(&name), "cli_push")?;
            (name, true, raw, version)
        }
    };
    let version = parse_requested_version(version_value.as_ref())?;
    let normalized_statements: Vec<String> = raw_statements
        .iter()
        .map(|s| normalize_statement(s))
        .filter(|s| !s.is_empty())
        .collect();
    let split: Vec<String> = raw_statements
        .iter()
        .map(|s| split_sql_statements(s))
        .collect::<Result<Vec<_>, _>>()?
        .into_iter()
        .flatten()
        .collect();
    let execution_statements = strip_outer_transaction(&split);
    if execution_statements.is_empty() {
        return Err("Migration contains no executable statements".to_owned());
    }
    Ok(ParsedMigration {
        version,
        name,
        structured,
        raw_statements,
        normalized_statements,
        execution_statements,
    })
}

pub async fn apply_database_migration(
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
    let parsed = match parse_migration_body(&body) {
        Ok(parsed) => parsed,
        Err(err) => {
            return migration_failure(StatusCode::BAD_REQUEST, "invalid_migration_body", err)
        }
    };
    let checksum = calculate_migration_checksum(
        &parsed.version,
        Some(&parsed.name),
        &parsed.normalized_statements,
    );
    let mut client = match resolve_tenant_client(&state, &project_ref).await {
        Ok(client) => client,
        Err(resp) => return resp,
    };
    if let Err(err) = ensure_ledger_tables(&client).await {
        return migration_failure(
            StatusCode::SERVICE_UNAVAILABLE,
            "migration_ledger_unavailable",
            format!("Migration ledger initialization failed: {err}"),
        );
    }
    let tx = match client.transaction().await {
        Ok(tx) => tx,
        Err(err) => {
            return migration_failure(
                StatusCode::SERVICE_UNAVAILABLE,
                "migration_transaction_failed",
                err.to_string(),
            );
        }
    };
    let existing_sql = if parsed.structured {
        "SELECT version::text, name, statements, checksum
         FROM supabase_migrations.schema_migrations
         WHERE version::text = $1 OR name = $2"
    } else {
        "SELECT version::text, name, statements, checksum
         FROM supabase_migrations.schema_migrations
         WHERE version::text = $1"
    };
    let existing = if parsed.structured {
        tx.query(existing_sql, &[&parsed.version, &parsed.name])
            .await
    } else {
        tx.query(existing_sql, &[&parsed.version]).await
    };
    let existing = match existing {
        Ok(rows) => rows,
        Err(err) => {
            return migration_failure(
                StatusCode::INTERNAL_SERVER_ERROR,
                "migration_ledger_read_failed",
                err.to_string(),
            );
        }
    };
    if !existing.is_empty() {
        let mut already_applied = false;
        for row in &existing {
            let row_version: String = row.try_get(0).unwrap_or_default();
            let row_name: Option<String> = row.try_get(1).unwrap_or(None);
            let row_statements: Option<Vec<String>> = row.try_get(2).unwrap_or(None);
            let row_statements = normalize_statement_list(&row_statements.unwrap_or_default());
            if row_version.trim() == parsed.version
                && row_name.as_deref().map(str::trim) == Some(parsed.name.as_str())
                && row_statements == parsed.normalized_statements
            {
                already_applied = true;
                break;
            }
        }
        if already_applied {
            let mut body = json!({
                "message": "Migration already applied",
                "code": "409",
                "version": parsed.version,
                "name": parsed.name,
                "checksum": checksum
            });
            if !parsed.structured {
                if let Some(obj) = body.as_object_mut() {
                    obj.remove("name");
                }
            }
            return (StatusCode::CONFLICT, Json(body)).into_response();
        }
        return migration_failure(
            StatusCode::CONFLICT,
            "migration_checksum_conflict",
            format!(
                "Migration {} conflicts with an existing version, name, or checksum",
                parsed.name
            ),
        );
    }
    for statement in &parsed.execution_statements {
        if let Err(err) = tx.batch_execute(statement).await {
            return migration_failure(
                StatusCode::INTERNAL_SERVER_ERROR,
                "MIGRATION_FAILED",
                format!("Migration statement failed: {err}"),
            );
        }
    }
    if let Err(err) = insert_ledger_row(
        &tx,
        &parsed.version,
        &parsed.name,
        &parsed.raw_statements,
        &checksum,
    )
    .await
    {
        return migration_failure(
            StatusCode::INTERNAL_SERVER_ERROR,
            "migration_ledger_write_failed",
            err.to_string(),
        );
    }
    if let Err(err) = tx.commit().await {
        return migration_failure(
            StatusCode::INTERNAL_SERVER_ERROR,
            "migration_commit_failed",
            err.to_string(),
        );
    }
    let mut receipt = json!({
        "version": parsed.version,
        "statements": parsed.raw_statements,
        "checksum": checksum
    });
    if parsed.structured {
        if let Some(obj) = receipt.as_object_mut() {
            obj.insert("name".to_owned(), json!(parsed.name));
        }
    }
    Json(receipt).into_response()
}

#[derive(Debug, Deserialize)]
pub struct BaselineEntry {
    version: String,
    name: String,
}

#[derive(Debug, Deserialize)]
pub struct BaselineRequest {
    migrations: Vec<BaselineEntry>,
}

#[derive(Debug, Deserialize)]
pub struct RepairRequest {
    version: String,
    status: String,
    expected_checksum: String,
    #[serde(default)]
    name: Option<String>,
    #[serde(default)]
    sql: Option<String>,
    #[serde(default)]
    statements: Option<Vec<String>>,
    #[serde(default)]
    reason: Option<String>,
}

pub async fn baseline_database_migrations(
    State(state): State<Arc<ControlBffState>>,
    Path(project_ref): Path<String>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
    Json(body): Json<BaselineRequest>,
) -> Response {
    if let Err(resp) = authorize_project_route(&state, &method, &uri, &headers, &project_ref).await
    {
        return resp;
    }
    if body.migrations.is_empty() || body.migrations.len() > 1000 {
        return migration_failure(
            StatusCode::BAD_REQUEST,
            "invalid_migration_baseline",
            "baseline requires 1-1000 migrations".to_owned(),
        );
    }
    let mut client = match resolve_tenant_client(&state, &project_ref).await {
        Ok(client) => client,
        Err(resp) => return resp,
    };
    if let Err(err) = ensure_ledger_tables(&client).await {
        return migration_failure(
            StatusCode::SERVICE_UNAVAILABLE,
            "migration_ledger_unavailable",
            format!("Migration ledger initialization failed: {err}"),
        );
    }
    let tx = match client.transaction().await {
        Ok(tx) => tx,
        Err(err) => {
            return migration_failure(
                StatusCode::SERVICE_UNAVAILABLE,
                "migration_transaction_failed",
                err.to_string(),
            );
        }
    };
    let mut marked = Vec::new();
    let mut already_applied = 0usize;
    let mut seen = std::collections::BTreeSet::new();
    for entry in &body.migrations {
        let version = match canonical_version(&entry.version) {
            Ok(v) => v,
            Err(err) => {
                return migration_failure(StatusCode::BAD_REQUEST, "invalid_migration_version", err)
            }
        };
        let name = match normalize_name(Some(&entry.name), "baseline") {
            Ok(n) => n,
            Err(err) => {
                return migration_failure(StatusCode::BAD_REQUEST, "invalid_migration_name", err)
            }
        };
        if !seen.insert((version.clone(), name.clone())) {
            return migration_failure(
                StatusCode::BAD_REQUEST,
                "duplicate_migration_baseline",
                "Migration baseline versions and names must be unique".to_owned(),
            );
        }
        let statements = vec![format!("baseline:{name}")];
        let checksum = calculate_migration_checksum(&version, Some(&name), &statements);
        let existing = match tx
            .query(
                "SELECT name, statements, checksum
                 FROM supabase_migrations.schema_migrations
                 WHERE version::text = $1",
                &[&version],
            )
            .await
        {
            Ok(rows) => rows,
            Err(err) => {
                return migration_failure(
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "migration_ledger_read_failed",
                    err.to_string(),
                );
            }
        };
        if !existing.is_empty() {
            let row = &existing[0];
            let row_name: Option<String> = row.try_get(0).unwrap_or(None);
            let row_statements: Option<Vec<String>> = row.try_get(1).unwrap_or(None);
            let row_checksum: Option<String> = row.try_get(2).unwrap_or(None);
            let matches = row_name.as_deref() == Some(name.as_str())
                && normalize_statement_list(&row_statements.unwrap_or_default()) == statements
                && row_checksum.as_deref() == Some(checksum.as_str());
            if matches {
                already_applied += 1;
                continue;
            }
            return migration_failure(
                StatusCode::CONFLICT,
                "migration_baseline_conflict",
                format!(
                    "Migration baseline for version {version} conflicts with the existing ledger"
                ),
            );
        }
        if let Err(err) = insert_ledger_row(&tx, &version, &name, &statements, &checksum).await {
            return migration_failure(
                StatusCode::INTERNAL_SERVER_ERROR,
                "migration_ledger_write_failed",
                err.to_string(),
            );
        }
        marked.push(json!({
            "version": version,
            "name": name,
            "checksum": checksum
        }));
    }
    if let Err(err) = tx.commit().await {
        return migration_failure(
            StatusCode::INTERNAL_SERVER_ERROR,
            "migration_commit_failed",
            err.to_string(),
        );
    }
    Json(json!({
        "marked": marked.len(),
        "already_applied": already_applied,
        "migrations": marked
    }))
    .into_response()
}

pub async fn repair_database_migration(
    State(state): State<Arc<ControlBffState>>,
    Path(project_ref): Path<String>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
    Json(body): Json<RepairRequest>,
) -> Response {
    if let Err(resp) = authorize_project_route(&state, &method, &uri, &headers, &project_ref).await
    {
        return resp;
    }
    if body.status != "applied" && body.status != "reverted" {
        return migration_failure(
            StatusCode::BAD_REQUEST,
            "invalid_repair_status",
            "Migration repair status must be 'applied' or 'reverted'".to_owned(),
        );
    }
    if body.reason.as_deref().is_some_and(|r| r.len() > 500) {
        return migration_failure(
            StatusCode::BAD_REQUEST,
            "invalid_repair_reason",
            "Repair reason must be at most 500 characters".to_owned(),
        );
    }
    let version = match canonical_version(&body.version) {
        Ok(v) => v,
        Err(err) => {
            return migration_failure(StatusCode::BAD_REQUEST, "invalid_migration_version", err)
        }
    };
    let expected = body.expected_checksum.trim();
    if expected != "absent"
        && !(expected.len() == 64
            && expected
                .bytes()
                .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase()))
    {
        return migration_failure(
            StatusCode::BAD_REQUEST,
            "invalid_expected_checksum",
            "expected_checksum must be 'absent' or a lowercase SHA-256 digest".to_owned(),
        );
    }
    let mut client = match resolve_tenant_client(&state, &project_ref).await {
        Ok(client) => client,
        Err(resp) => return resp,
    };
    if let Err(err) = ensure_ledger_tables(&client).await {
        return migration_failure(
            StatusCode::SERVICE_UNAVAILABLE,
            "migration_ledger_unavailable",
            format!("Migration ledger initialization failed: {err}"),
        );
    }
    let tx = match client.transaction().await {
        Ok(tx) => tx,
        Err(err) => {
            return migration_failure(
                StatusCode::SERVICE_UNAVAILABLE,
                "migration_transaction_failed",
                err.to_string(),
            );
        }
    };
    let current = match tx
        .query(
            "SELECT name, statements, checksum
             FROM supabase_migrations.schema_migrations
             WHERE version::text = $1",
            &[&version],
        )
        .await
    {
        Ok(rows) => rows,
        Err(err) => {
            return migration_failure(
                StatusCode::INTERNAL_SERVER_ERROR,
                "migration_ledger_read_failed",
                err.to_string(),
            );
        }
    };
    if current.is_empty() {
        if expected != "absent" {
            return migration_failure(
                StatusCode::CONFLICT,
                "migration_repair_checksum_mismatch",
                "Expected migration row is absent from the ledger".to_owned(),
            );
        }
    } else if expected == "absent" {
        return migration_failure(
            StatusCode::CONFLICT,
            "migration_repair_checksum_mismatch",
            "Migration row exists but expected_checksum is 'absent'".to_owned(),
        );
    } else {
        let stored_checksum: Option<String> = current[0].try_get(2).unwrap_or(None);
        let row_name: Option<String> = current[0].try_get(0).unwrap_or(None);
        let row_statements: Option<Vec<String>> = current[0].try_get(1).unwrap_or(None);
        let observed = stored_checksum.unwrap_or_else(|| {
            calculate_migration_checksum(
                &version,
                row_name.as_deref(),
                &normalize_statement_list(&row_statements.unwrap_or_default()),
            )
        });
        if observed != expected {
            return migration_failure(
                StatusCode::CONFLICT,
                "migration_repair_checksum_mismatch",
                "Migration ledger checksum does not match expected_checksum".to_owned(),
            );
        }
    }
    if body.status == "reverted" {
        for table in [
            "supabase_migrations.schema_migrations",
            "public.schema_migrations",
        ] {
            let sql = format!("DELETE FROM {table} WHERE version::text = $1");
            if let Err(err) = tx.execute(sql.as_str(), &[&version]).await {
                return migration_failure(
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "migration_repair_failed",
                    err.to_string(),
                );
            }
        }
    } else {
        let statements = if let Some(sql) = body.sql.as_ref().filter(|s| !s.trim().is_empty()) {
            vec![sql.trim().to_owned()]
        } else if let Some(statements) = body.statements.as_ref() {
            normalize_statement_list(statements)
        } else {
            Vec::new()
        };
        let statements = if statements.is_empty() {
            vec![format!(
                "baseline:{}",
                body.name.clone().unwrap_or_else(|| version.clone())
            )]
        } else {
            statements
        };
        let name = match normalize_name(body.name.as_deref(), &version) {
            Ok(n) => n,
            Err(err) => {
                return migration_failure(StatusCode::BAD_REQUEST, "invalid_migration_name", err)
            }
        };
        let checksum = calculate_migration_checksum(&version, Some(&name), &statements);
        for table in [
            "supabase_migrations.schema_migrations",
            "public.schema_migrations",
        ] {
            let delete_sql = format!("DELETE FROM {table} WHERE version::text = $1");
            if let Err(err) = tx.execute(delete_sql.as_str(), &[&version]).await {
                return migration_failure(
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "migration_repair_failed",
                    err.to_string(),
                );
            }
        }
        if let Err(err) = insert_ledger_row(&tx, &version, &name, &statements, &checksum).await {
            return migration_failure(
                StatusCode::INTERNAL_SERVER_ERROR,
                "migration_repair_failed",
                err.to_string(),
            );
        }
    }
    if let Err(err) = tx.commit().await {
        return migration_failure(
            StatusCode::INTERNAL_SERVER_ERROR,
            "migration_commit_failed",
            err.to_string(),
        );
    }
    Json(json!({
        "project_ref": project_ref,
        "version": version,
        "status": body.status,
        "repaired": true,
        "repaired_at": crate::state::now_utc_iso()
    }))
    .into_response()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn checksum_is_stable_across_crlf_and_trim() {
        let statements = vec!["CREATE TABLE public.t (id int);".to_owned()];
        let checksum = calculate_migration_checksum("20261021120000", Some("init"), &statements);
        assert_eq!(
            checksum,
            "1c8ed3ca3e8c1647bb56e8ad0625626cf2f540126706ae0626c7305e556236aa"
        );
        let same = calculate_migration_checksum(
            "20261021120000",
            Some("init"),
            &["CREATE TABLE public.t (id int);\r\n".to_owned()],
        );
        assert_eq!(checksum, same);
        assert_ne!(
            checksum,
            calculate_migration_checksum("20261021120001", Some("init"), &statements)
        );
    }

    #[test]
    fn sql_splitter_handles_dollar_quotes_and_outer_transaction() {
        let sql = "BEGIN;\nCREATE FUNCTION f() RETURNS void AS $$ BEGIN PERFORM 1; END; $$ LANGUAGE plpgsql;\n-- trailing\nCOMMIT;";
        let split = split_sql_statements(sql).unwrap();
        assert_eq!(split.len(), 3);
        let exec = strip_outer_transaction(&split);
        assert_eq!(exec.len(), 1);
        assert!(exec[0].starts_with("CREATE FUNCTION"));
        assert!(split_sql_statements("SELECT 'unterminated").is_err());
    }
}

//! Scheduled Edge Function CRUD compatibility routes. The source of truth is
//! `public.projects.config.scheduled_functions` (read by the Rust scheduler),
//! with the `scheduled_jobs` projection kept in sync for due claims.

use crate::state::{authorize_project_route, json_error, now_utc_iso, ControlBffState};
use axum::extract::{Path, Query, State};
use axum::http::{HeaderMap, Method, StatusCode, Uri};
use axum::response::{IntoResponse, Response};
use axum::Json;
use croner::parser::{CronParser, Seconds};
use jiff::tz::TimeZone;
use jiff::{Timestamp, ZonedDateTime};
use serde::Deserialize;
use serde_json::{json, Map, Value};
use std::sync::Arc;
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use uuid::Uuid;

const MAX_SCHEDULES_PER_PROJECT: usize = 64;
const MAX_SCHEDULE_NAME_LENGTH: usize = 120;
const MAX_TIMEOUT_SECONDS: i64 = 300;
const MAX_ATTEMPTS: i64 = 10;
const MAX_BODY_BYTES: usize = 1_048_576;

fn valid_project_ref(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 64
        && value
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

fn valid_uuid(value: &str) -> bool {
    Uuid::parse_str(value).is_ok()
}

fn valid_uuid_v4(value: &str) -> bool {
    Uuid::parse_str(value)
        .map(|id| id.get_version_num() == 4)
        .unwrap_or(false)
}

fn valid_slug(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 128
        && value
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

fn valid_cron(expression: &str) -> bool {
    let trimmed = expression.trim();
    if trimmed.is_empty() || trimmed.len() > 256 || trimmed.split_whitespace().count() != 5 {
        return false;
    }
    CronParser::builder()
        .seconds(Seconds::Disallowed)
        .dom_and_dow(false)
        .build()
        .parse(&trimmed.split_whitespace().collect::<Vec<_>>().join(" "))
        .is_ok()
}

fn valid_canonical_timestamp(value: &str) -> bool {
    if value.len() != 24
        || !value.ends_with('Z')
        || value.as_bytes().get(4) != Some(&b'-')
        || value.as_bytes().get(7) != Some(&b'-')
        || value.as_bytes().get(10) != Some(&b'T')
    {
        return false;
    }
    value.parse::<Timestamp>().is_ok()
}

fn normalize_policy_string(value: Option<&Value>, default: &str, allowed: &[&str]) -> String {
    value
        .and_then(Value::as_str)
        .filter(|v| allowed.contains(v))
        .unwrap_or(default)
        .to_owned()
}

fn normalize_u64(value: Option<&Value>, default: i64, min: i64, max: i64) -> i64 {
    value
        .and_then(Value::as_i64)
        .filter(|v| *v >= min && *v <= max)
        .unwrap_or(default)
}

fn body_is_empty(value: Option<&Value>) -> bool {
    match value {
        None | Some(Value::Null) => true,
        Some(Value::Object(map)) => map.is_empty(),
        Some(Value::String(raw)) => raw.trim().is_empty() || raw.trim() == "{}",
        _ => false,
    }
}

fn header_names(value: Option<&Value>) -> Vec<String> {
    let mut names: Vec<String> = match value {
        Some(Value::Object(map)) => map.keys().map(|k| k.to_ascii_lowercase()).collect(),
        _ => Vec::new(),
    };
    names.sort();
    names.dedup();
    names
}

pub(crate) fn public_schedule(schedule: &Value) -> Option<Value> {
    let record = schedule.as_object()?;
    let id = record.get("id").and_then(Value::as_str)?;
    let name = record.get("name").and_then(Value::as_str)?.trim();
    let slug = record.get("slug").and_then(Value::as_str)?;
    let cron = record.get("cron").and_then(Value::as_str)?.trim();
    let method = record.get("method").and_then(Value::as_str)?.to_owned();
    let enabled = record.get("enabled").and_then(Value::as_bool)?;
    let created_at = record.get("created_at").and_then(Value::as_str)?;
    let updated_at = record.get("updated_at").and_then(Value::as_str)?;
    let timezone = record
        .get("timezone")
        .and_then(Value::as_str)
        .filter(|tz| !tz.trim().is_empty())
        .unwrap_or("UTC")
        .to_owned();
    let timeout_seconds = normalize_u64(record.get("timeout_seconds"), 60, 1, MAX_TIMEOUT_SECONDS);
    let overlap_policy = normalize_policy_string(
        record.get("overlap_policy"),
        "allow",
        &["allow", "skip", "buffer_one"],
    );
    let max_attempts = normalize_u64(record.get("max_attempts"), 3, 1, MAX_ATTEMPTS);
    let misfire_policy = normalize_policy_string(
        record.get("misfire_policy"),
        "fire_once",
        &["skip", "fire_once", "catch_up"],
    );
    let misfire_grace_seconds = normalize_u64(record.get("misfire_grace_seconds"), 300, 10, 86_400);
    let max_catch_up = normalize_u64(record.get("max_catch_up"), 5, 1, 50);
    Some(json!({
        "id": id,
        "name": name,
        "slug": slug,
        "cron": cron,
        "method": method,
        "enabled": enabled,
        "timezone": timezone,
        "timeout_seconds": timeout_seconds,
        "overlap_policy": overlap_policy,
        "max_attempts": max_attempts,
        "misfire_policy": misfire_policy,
        "misfire_grace_seconds": misfire_grace_seconds,
        "max_catch_up": max_catch_up,
        "body_empty": body_is_empty(record.get("body")),
        "header_names": header_names(record.get("headers")),
        "created_at": created_at,
        "updated_at": updated_at
    }))
}

fn next_run_at(cron: &str, timezone: &str) -> Option<SystemTime> {
    let fields: Vec<&str> = cron.split_whitespace().collect();
    if fields.len() != 5 {
        return None;
    }
    let parsed = CronParser::builder()
        .seconds(Seconds::Disallowed)
        .dom_and_dow(false)
        .build()
        .parse(&fields.join(" "))
        .ok()?;
    let tz = if timezone.trim().is_empty() || timezone.trim() == "UTC" {
        TimeZone::UTC
    } else {
        TimeZone::get(timezone.trim()).unwrap_or(TimeZone::UTC)
    };
    let now_ms = i64::try_from(
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .ok()?
            .as_millis(),
    )
    .ok()?;
    let base = (now_ms / 60_000) * 60_000;
    let now = ZonedDateTime::new(Timestamp::from_millisecond(base).ok()?, tz);
    let next = parsed.find_next_occurrence(&now, false).ok()?;
    let ms = u64::try_from(next.timestamp().as_millisecond()).ok()?;
    Some(UNIX_EPOCH + Duration::from_millis(ms))
}

async fn load_project_config(
    state: &ControlBffState,
    project_ref: &str,
    lock: bool,
) -> Result<(String, Value), Response> {
    let Some(pool) = state.meta_pool.as_ref() else {
        return Err(json_error(
            StatusCode::SERVICE_UNAVAILABLE,
            "CONTROL_PLANE_DB_UNAVAILABLE",
            "control-plane database is not configured",
        ));
    };
    let client = pool.inner().get().await.map_err(|err| {
        json_error(
            StatusCode::SERVICE_UNAVAILABLE,
            "CONTROL_PLANE_DB_UNAVAILABLE",
            format!("control-plane database unavailable: {err}"),
        )
    })?;
    let sql = if lock {
        "SELECT ref, config FROM public.projects WHERE ref = $1 AND deleted_at IS NULL FOR UPDATE"
    } else {
        "SELECT ref, config FROM public.projects WHERE ref = $1 AND deleted_at IS NULL"
    };
    let row = client
        .query_opt(sql, &[&project_ref])
        .await
        .map_err(|err| {
            json_error(
                StatusCode::SERVICE_UNAVAILABLE,
                "CONTROL_PLANE_DB_UNAVAILABLE",
                format!("failed to read project: {err}"),
            )
        })?;
    let Some(row) = row else {
        return Err(json_error(
            StatusCode::NOT_FOUND,
            "404",
            "Project not found",
        ));
    };
    let config: Option<Value> = row.try_get(1).unwrap_or(None);
    Ok((project_ref.to_owned(), config.unwrap_or_else(|| json!({}))))
}

fn schedules_array(config: &Value) -> Vec<Value> {
    config
        .get("scheduled_functions")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default()
}

fn public_schedules(config: &Value) -> Vec<Value> {
    schedules_array(config)
        .iter()
        .filter_map(public_schedule)
        .collect()
}

pub async fn list_scheduled_functions(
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
    if !valid_project_ref(&project_ref) {
        return json_error(StatusCode::BAD_REQUEST, "400", "Project ref is invalid");
    }
    let (_, config) = match load_project_config(&state, &project_ref, false).await {
        Ok(value) => value,
        Err(resp) => return resp,
    };
    Json(json!({
        "project_ref": project_ref,
        "schedules": public_schedules(&config)
    }))
    .into_response()
}

pub async fn get_scheduled_function(
    State(state): State<Arc<ControlBffState>>,
    Path((project_ref, schedule_id)): Path<(String, String)>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
) -> Response {
    if let Err(resp) = authorize_project_route(&state, &method, &uri, &headers, &project_ref).await
    {
        return resp;
    }
    if !valid_project_ref(&project_ref) || !valid_uuid(&schedule_id) {
        return json_error(
            StatusCode::BAD_REQUEST,
            "400",
            "Scheduled function ID is invalid",
        );
    }
    let (_, config) = match load_project_config(&state, &project_ref, false).await {
        Ok(value) => value,
        Err(resp) => return resp,
    };
    let schedule = schedules_array(&config)
        .into_iter()
        .find(|item| item.get("id").and_then(Value::as_str) == Some(schedule_id.as_str()))
        .and_then(|item| public_schedule(&item));
    match schedule {
        Some(schedule) => Json(json!({
            "project_ref": project_ref,
            "schedule": schedule
        }))
        .into_response(),
        None => json_error(StatusCode::NOT_FOUND, "404", "Scheduled function not found"),
    }
}

#[derive(Debug, Deserialize)]
pub struct CreateScheduleRequest {
    request_id: String,
    name: String,
    slug: String,
    cron: String,
    method: String,
    #[serde(default)]
    body: Option<Value>,
    #[serde(default)]
    headers: Option<Value>,
    #[serde(default)]
    timezone: Option<String>,
    #[serde(default)]
    timeout_seconds: Option<i64>,
    #[serde(default)]
    overlap_policy: Option<String>,
    #[serde(default)]
    max_attempts: Option<i64>,
    #[serde(default)]
    misfire_policy: Option<String>,
    #[serde(default)]
    misfire_grace_seconds: Option<i64>,
    #[serde(default)]
    max_catch_up: Option<i64>,
}

fn validate_body_object(value: Option<&Value>) -> Result<Value, String> {
    match value {
        None | Some(Value::Null) => Ok(json!({})),
        Some(Value::Object(map)) => {
            let encoded_len = serde_json::to_vec(&Value::Object(map.clone()))
                .map(|v| v.len())
                .unwrap_or(usize::MAX);
            if encoded_len > MAX_BODY_BYTES {
                return Err("Scheduled Function body exceeds 1 MiB".to_owned());
            }
            Ok(Value::Object(map.clone()))
        }
        Some(_) => Err("SCHEDULE_BODY_INVALID".to_owned()),
    }
}

fn validate_headers_object(value: Option<&Value>) -> Result<Value, String> {
    match value {
        None | Some(Value::Null) => Ok(json!({})),
        Some(Value::Object(map)) => {
            let mut out = Map::new();
            for (name, value) in map {
                if name.is_empty()
                    || name.len() > 256
                    || !name
                        .bytes()
                        .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
                {
                    return Err("SCHEDULE_HEADERS_INVALID".to_owned());
                }
                let Some(text) = value.as_str() else {
                    return Err("SCHEDULE_HEADERS_INVALID".to_owned());
                };
                if text.is_empty()
                    || text.len() > 4096
                    || text.contains('\r')
                    || text.contains('\n')
                {
                    return Err("SCHEDULE_HEADERS_INVALID".to_owned());
                }
                out.insert(name.to_ascii_lowercase(), json!(text));
            }
            Ok(Value::Object(out))
        }
        Some(_) => Err("SCHEDULE_HEADERS_INVALID".to_owned()),
    }
}

fn validate_timezone(value: Option<&str>) -> Result<String, String> {
    let tz = value.unwrap_or("UTC").trim();
    if tz.is_empty() || tz.len() > 128 {
        return Err("Invalid schedule timezone".to_owned());
    }
    let _ = TimeZone::get(tz)
        .map_err(|_| "timezone must be a valid IANA timezone identifier".to_owned())?;
    Ok(tz.to_owned())
}

fn validate_policy_overlap(value: Option<&str>) -> Result<String, String> {
    match value.unwrap_or("allow") {
        v @ ("allow" | "skip" | "buffer_one") => Ok(v.to_owned()),
        _ => Err("overlap_policy must be one of: skip, buffer_one, allow".to_owned()),
    }
}

fn validate_policy_attempts(value: Option<i64>) -> Result<i64, String> {
    let attempts = value.unwrap_or(3);
    if (1..=MAX_ATTEMPTS).contains(&attempts) {
        Ok(attempts)
    } else {
        Err(format!(
            "max_attempts must be an integer between 1 and {MAX_ATTEMPTS}"
        ))
    }
}

fn validate_policy_timeout(value: Option<i64>) -> Result<i64, String> {
    let timeout = value.unwrap_or(60);
    if (1..=MAX_TIMEOUT_SECONDS).contains(&timeout) {
        Ok(timeout)
    } else {
        Err(format!(
            "timeout_seconds must be an integer between 1 and {MAX_TIMEOUT_SECONDS}"
        ))
    }
}

fn validate_policy_misfire(value: Option<&str>) -> Result<String, String> {
    match value.unwrap_or("fire_once") {
        v @ ("skip" | "fire_once" | "catch_up") => Ok(v.to_owned()),
        _ => Err("misfire_policy must be one of: skip, fire_once, catch_up".to_owned()),
    }
}

fn validate_misfire_grace(value: Option<i64>) -> Result<i64, String> {
    let grace = value.unwrap_or(300);
    if (10..=86_400).contains(&grace) {
        Ok(grace)
    } else {
        Err("misfire_grace_seconds must be an integer between 10 and 86400".to_owned())
    }
}

fn validate_max_catch_up(value: Option<i64>) -> Result<i64, String> {
    let catch_up = value.unwrap_or(5);
    if (1..=50).contains(&catch_up) {
        Ok(catch_up)
    } else {
        Err("max_catch_up must be an integer between 1 and 50".to_owned())
    }
}

async fn sync_job_projection(
    tx: &tokio_postgres::Transaction<'_>,
    project_ref: &str,
    schedule: &Value,
    deleted: bool,
) -> Result<(), tokio_postgres::Error> {
    let Some(public) = public_schedule(schedule) else {
        return Ok(());
    };
    let id = public.get("id").and_then(Value::as_str).unwrap_or_default();
    let Ok(schedule_uuid) = Uuid::parse_str(id) else {
        return Ok(());
    };
    if deleted {
        tx.execute(
            "DELETE FROM public.scheduled_jobs WHERE project_ref = $1 AND schedule_id = $2",
            &[&project_ref, &schedule_uuid],
        )
        .await?;
        return Ok(());
    }
    let name = public
        .get("name")
        .and_then(Value::as_str)
        .unwrap_or_default();
    let cron = public
        .get("cron")
        .and_then(Value::as_str)
        .unwrap_or_default();
    let timezone = public
        .get("timezone")
        .and_then(Value::as_str)
        .unwrap_or("UTC");
    let method = public
        .get("method")
        .and_then(Value::as_str)
        .unwrap_or("POST");
    let enabled = public
        .get("enabled")
        .and_then(Value::as_bool)
        .unwrap_or(true);
    let misfire_policy = public
        .get("misfire_policy")
        .and_then(Value::as_str)
        .unwrap_or("fire_once");
    let grace = public
        .get("misfire_grace_seconds")
        .and_then(Value::as_i64)
        .unwrap_or(300) as i32;
    let max_catch_up = public
        .get("max_catch_up")
        .and_then(Value::as_i64)
        .unwrap_or(5) as i32;
    let body_raw = schedule.get("body").cloned().unwrap_or_else(|| json!({}));
    let headers_raw = schedule
        .get("headers")
        .cloned()
        .unwrap_or_else(|| json!({}));
    let body_text = match body_raw {
        Value::String(text) => text,
        other => serde_json::to_string(&other).unwrap_or_else(|_| "{}".to_owned()),
    };
    let headers = if headers_raw.is_object() {
        headers_raw
    } else {
        json!({})
    };
    let headers_text = serde_json::to_string(&headers).unwrap_or_else(|_| "{}".to_owned());
    let next: SystemTime = next_run_at(cron, timezone).unwrap_or_else(SystemTime::now);
    tx.execute(
        "INSERT INTO public.scheduled_jobs (
           project_ref, schedule_id, schedule_name, kind, cron, timezone,
           misfire_policy, misfire_grace_seconds, max_catch_up,
           slug, method, body, headers, enabled, next_run_at, updated_at
         ) VALUES (
           $1, $2, $3, 'cron', $4, $5, $6, $7, $8, $9, $10, $11, $12::text::jsonb, $13, $14, NOW()
         )
         ON CONFLICT (project_ref, schedule_id) DO UPDATE SET
           schedule_name = EXCLUDED.schedule_name,
           cron = EXCLUDED.cron,
           timezone = EXCLUDED.timezone,
           misfire_policy = EXCLUDED.misfire_policy,
           misfire_grace_seconds = EXCLUDED.misfire_grace_seconds,
           max_catch_up = EXCLUDED.max_catch_up,
           slug = EXCLUDED.slug,
           method = EXCLUDED.method,
           body = EXCLUDED.body,
           headers = EXCLUDED.headers,
           enabled = EXCLUDED.enabled,
           next_run_at = EXCLUDED.next_run_at,
           updated_at = NOW()",
        &[
            &project_ref,
            &schedule_uuid,
            &name,
            &cron,
            &timezone,
            &misfire_policy,
            &grace,
            &max_catch_up,
            &public
                .get("slug")
                .and_then(Value::as_str)
                .unwrap_or_default(),
            &method,
            &body_text,
            &headers_text,
            &enabled,
            &next,
        ],
    )
    .await?;
    Ok(())
}

pub async fn create_scheduled_function(
    State(state): State<Arc<ControlBffState>>,
    Path(project_ref): Path<String>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
    Json(body): Json<CreateScheduleRequest>,
) -> Response {
    if let Err(resp) = authorize_project_route(&state, &method, &uri, &headers, &project_ref).await
    {
        return resp;
    }
    if !valid_project_ref(&project_ref) {
        return json_error(StatusCode::BAD_REQUEST, "400", "Project ref is invalid");
    }
    if !valid_uuid_v4(&body.request_id) {
        return json_error(
            StatusCode::BAD_REQUEST,
            "400",
            "request_id must be a UUIDv4",
        );
    }
    let name = body.name.trim();
    if name.is_empty() || name.chars().count() > MAX_SCHEDULE_NAME_LENGTH {
        return json_error(
            StatusCode::BAD_REQUEST,
            "400",
            "Scheduled function name is invalid",
        );
    }
    if !valid_slug(body.slug.trim()) {
        return json_error(
            StatusCode::BAD_REQUEST,
            "400",
            "Scheduled function slug is invalid",
        );
    }
    if !valid_cron(&body.cron) {
        return json_error(
            StatusCode::BAD_REQUEST,
            "400",
            "cron must be a valid bounded 5-field expression",
        );
    }
    if !matches!(body.method.as_str(), "GET" | "POST") {
        return json_error(
            StatusCode::BAD_REQUEST,
            "400",
            "method must be one of: GET, POST",
        );
    }
    let schedule_body = match validate_body_object(body.body.as_ref()) {
        Ok(value) => value,
        Err(err) => return json_error(StatusCode::BAD_REQUEST, "400", err),
    };
    let schedule_headers = match validate_headers_object(body.headers.as_ref()) {
        Ok(value) => value,
        Err(err) => return json_error(StatusCode::BAD_REQUEST, "400", err),
    };
    let timezone = match validate_timezone(body.timezone.as_deref()) {
        Ok(value) => value,
        Err(err) => return json_error(StatusCode::BAD_REQUEST, "400", err),
    };
    let timeout_seconds = match validate_policy_timeout(body.timeout_seconds) {
        Ok(value) => value,
        Err(err) => return json_error(StatusCode::BAD_REQUEST, "400", err),
    };
    let overlap_policy = match validate_policy_overlap(body.overlap_policy.as_deref()) {
        Ok(value) => value,
        Err(err) => return json_error(StatusCode::BAD_REQUEST, "400", err),
    };
    let max_attempts = match validate_policy_attempts(body.max_attempts) {
        Ok(value) => value,
        Err(err) => return json_error(StatusCode::BAD_REQUEST, "400", err),
    };
    let misfire_policy = match validate_policy_misfire(body.misfire_policy.as_deref()) {
        Ok(value) => value,
        Err(err) => return json_error(StatusCode::BAD_REQUEST, "400", err),
    };
    let misfire_grace_seconds = match validate_misfire_grace(body.misfire_grace_seconds) {
        Ok(value) => value,
        Err(err) => return json_error(StatusCode::BAD_REQUEST, "400", err),
    };
    let max_catch_up = match validate_max_catch_up(body.max_catch_up) {
        Ok(value) => value,
        Err(err) => return json_error(StatusCode::BAD_REQUEST, "400", err),
    };
    let Some(pool) = state.meta_pool.as_ref() else {
        return json_error(
            StatusCode::SERVICE_UNAVAILABLE,
            "CONTROL_PLANE_DB_UNAVAILABLE",
            "control-plane database is not configured",
        );
    };
    let mut client = match pool.inner().get().await {
        Ok(client) => client,
        Err(err) => {
            return json_error(
                StatusCode::SERVICE_UNAVAILABLE,
                "CONTROL_PLANE_DB_UNAVAILABLE",
                err.to_string(),
            )
        }
    };
    let tx = match client.transaction().await {
        Ok(tx) => tx,
        Err(err) => {
            return json_error(
                StatusCode::SERVICE_UNAVAILABLE,
                "CONTROL_PLANE_DB_UNAVAILABLE",
                err.to_string(),
            )
        }
    };
    let row = match tx
        .query_opt(
            "SELECT config FROM public.projects WHERE ref = $1 AND deleted_at IS NULL FOR UPDATE",
            &[&project_ref],
        )
        .await
    {
        Ok(Some(row)) => row,
        Ok(None) => return json_error(StatusCode::NOT_FOUND, "404", "Project not found"),
        Err(err) => {
            return json_error(
                StatusCode::INTERNAL_SERVER_ERROR,
                "SCHEDULE_WRITE_FAILED",
                err.to_string(),
            )
        }
    };
    let mut config: Value = row
        .try_get::<_, Option<Value>>(0)
        .unwrap_or(None)
        .unwrap_or_else(|| json!({}));
    let mut schedules = schedules_array(&config);
    if schedules.len() >= MAX_SCHEDULES_PER_PROJECT {
        return json_error(
            StatusCode::BAD_REQUEST,
            "400",
            format!("A project can have at most {MAX_SCHEDULES_PER_PROJECT} scheduled functions"),
        );
    }
    if schedules
        .iter()
        .any(|item| item.get("name").and_then(Value::as_str).map(str::trim) == Some(name))
    {
        return json_error(
            StatusCode::CONFLICT,
            "SCHEDULE_NAME_CONFLICT",
            "A schedule with that name already exists",
        );
    }
    if schedules
        .iter()
        .any(|item| item.get("slug").and_then(Value::as_str) == Some(body.slug.trim()))
    {
        return json_error(
            StatusCode::CONFLICT,
            "SCHEDULE_SLUG_CONFLICT",
            "A schedule with that slug already exists",
        );
    }
    let now = now_utc_iso();
    let mut schedule = Map::new();
    schedule.insert("id".to_owned(), json!(Uuid::new_v4().to_string()));
    schedule.insert("name".to_owned(), json!(name));
    schedule.insert("slug".to_owned(), json!(body.slug.trim()));
    schedule.insert("cron".to_owned(), json!(body.cron.trim()));
    schedule.insert("method".to_owned(), json!(body.method));
    schedule.insert("body".to_owned(), schedule_body);
    schedule.insert("headers".to_owned(), schedule_headers);
    schedule.insert("enabled".to_owned(), json!(true));
    schedule.insert("timezone".to_owned(), json!(timezone));
    schedule.insert("timeout_seconds".to_owned(), json!(timeout_seconds));
    schedule.insert("overlap_policy".to_owned(), json!(overlap_policy));
    schedule.insert("max_attempts".to_owned(), json!(max_attempts));
    schedule.insert("misfire_policy".to_owned(), json!(misfire_policy));
    schedule.insert(
        "misfire_grace_seconds".to_owned(),
        json!(misfire_grace_seconds),
    );
    schedule.insert("max_catch_up".to_owned(), json!(max_catch_up));
    schedule.insert("created_at".to_owned(), json!(now));
    schedule.insert("updated_at".to_owned(), json!(now));
    let schedule = Value::Object(schedule);
    schedules.push(schedule.clone());
    if let Some(obj) = config.as_object_mut() {
        obj.insert("scheduled_functions".to_owned(), Value::Array(schedules));
    }
    if let Err(err) = tx
        .execute(
            "UPDATE public.projects SET config = $2, updated_at = NOW() WHERE ref = $1",
            &[&project_ref, &config],
        )
        .await
    {
        return json_error(
            StatusCode::INTERNAL_SERVER_ERROR,
            "SCHEDULE_WRITE_FAILED",
            err.to_string(),
        );
    }
    if let Err(err) = sync_job_projection(&tx, &project_ref, &schedule, false).await {
        return json_error(
            StatusCode::INTERNAL_SERVER_ERROR,
            "SCHEDULE_WRITE_FAILED",
            err.to_string(),
        );
    }
    if let Err(err) = tx.commit().await {
        return json_error(
            StatusCode::INTERNAL_SERVER_ERROR,
            "SCHEDULE_WRITE_FAILED",
            err.to_string(),
        );
    }
    Json(json!({
        "created": true,
        "project_ref": project_ref,
        "request_id": body.request_id,
        "schedule": public_schedule(&schedule)
    }))
    .into_response()
}

#[derive(Debug, Deserialize)]
pub struct UpdateScheduleRequest {
    request_id: String,
    expected_updated_at: String,
    #[serde(default)]
    name: Option<String>,
    #[serde(default)]
    cron: Option<String>,
    #[serde(default)]
    method: Option<String>,
    #[serde(default)]
    body: Option<Value>,
    #[serde(default)]
    headers: Option<Value>,
    #[serde(default)]
    enabled: Option<bool>,
    #[serde(default)]
    timezone: Option<String>,
    #[serde(default)]
    timeout_seconds: Option<i64>,
    #[serde(default)]
    overlap_policy: Option<String>,
    #[serde(default)]
    max_attempts: Option<i64>,
    #[serde(default)]
    misfire_policy: Option<String>,
    #[serde(default)]
    misfire_grace_seconds: Option<i64>,
    #[serde(default)]
    max_catch_up: Option<i64>,
}

pub async fn update_scheduled_function(
    State(state): State<Arc<ControlBffState>>,
    Path((project_ref, schedule_id)): Path<(String, String)>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
    Json(body): Json<UpdateScheduleRequest>,
) -> Response {
    if let Err(resp) = authorize_project_route(&state, &method, &uri, &headers, &project_ref).await
    {
        return resp;
    }
    if !valid_project_ref(&project_ref) || !valid_uuid_v4(&schedule_id) {
        return json_error(
            StatusCode::BAD_REQUEST,
            "400",
            "Scheduled function ID is invalid",
        );
    }
    if !valid_uuid_v4(&body.request_id) {
        return json_error(
            StatusCode::BAD_REQUEST,
            "400",
            "request_id must be a UUIDv4",
        );
    }
    if !valid_canonical_timestamp(&body.expected_updated_at) {
        return json_error(
            StatusCode::BAD_REQUEST,
            "400",
            "expected_updated_at must be a canonical UTC timestamp",
        );
    }
    let has_any = body.name.is_some()
        || body.cron.is_some()
        || body.method.is_some()
        || body.body.is_some()
        || body.headers.is_some()
        || body.enabled.is_some()
        || body.timezone.is_some()
        || body.timeout_seconds.is_some()
        || body.overlap_policy.is_some()
        || body.max_attempts.is_some()
        || body.misfire_policy.is_some()
        || body.misfire_grace_seconds.is_some()
        || body.max_catch_up.is_some();
    if !has_any {
        return json_error(
            StatusCode::BAD_REQUEST,
            "400",
            "Scheduled function update requires at least one field",
        );
    }
    let Some(pool) = state.meta_pool.as_ref() else {
        return json_error(
            StatusCode::SERVICE_UNAVAILABLE,
            "CONTROL_PLANE_DB_UNAVAILABLE",
            "control-plane database is not configured",
        );
    };
    let mut client = match pool.inner().get().await {
        Ok(client) => client,
        Err(err) => {
            return json_error(
                StatusCode::SERVICE_UNAVAILABLE,
                "CONTROL_PLANE_DB_UNAVAILABLE",
                err.to_string(),
            )
        }
    };
    let tx = match client.transaction().await {
        Ok(tx) => tx,
        Err(err) => {
            return json_error(
                StatusCode::SERVICE_UNAVAILABLE,
                "CONTROL_PLANE_DB_UNAVAILABLE",
                err.to_string(),
            )
        }
    };
    let row = match tx
        .query_opt(
            "SELECT config FROM public.projects WHERE ref = $1 AND deleted_at IS NULL FOR UPDATE",
            &[&project_ref],
        )
        .await
    {
        Ok(Some(row)) => row,
        Ok(None) => return json_error(StatusCode::NOT_FOUND, "404", "Project not found"),
        Err(err) => {
            return json_error(
                StatusCode::INTERNAL_SERVER_ERROR,
                "SCHEDULE_WRITE_FAILED",
                err.to_string(),
            )
        }
    };
    let mut config: Value = row
        .try_get::<_, Option<Value>>(0)
        .unwrap_or(None)
        .unwrap_or_else(|| json!({}));
    let mut schedules = schedules_array(&config);
    let index = schedules
        .iter()
        .position(|item| item.get("id").and_then(Value::as_str) == Some(schedule_id.as_str()));
    let Some(index) = index else {
        return json_error(StatusCode::NOT_FOUND, "404", "Scheduled function not found");
    };
    let current_updated = schedules[index]
        .get("updated_at")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_owned();
    if current_updated != body.expected_updated_at {
        return json_error(
            StatusCode::CONFLICT,
            "SCHEDULE_REVISION_CONFLICT",
            "Scheduled function revision conflict",
        );
    }
    let mut schedule = schedules[index].as_object().cloned().unwrap_or_default();
    if let Some(name) = body.name.as_deref() {
        let name = name.trim();
        if name.is_empty() || name.chars().count() > MAX_SCHEDULE_NAME_LENGTH {
            return json_error(
                StatusCode::BAD_REQUEST,
                "400",
                "Scheduled function name is invalid",
            );
        }
        if schedules.iter().enumerate().any(|(idx, item)| {
            idx != index && item.get("name").and_then(Value::as_str).map(str::trim) == Some(name)
        }) {
            return json_error(
                StatusCode::CONFLICT,
                "SCHEDULE_NAME_CONFLICT",
                "A schedule with that name already exists",
            );
        }
        schedule.insert("name".to_owned(), json!(name));
    }
    if let Some(cron) = body.cron.as_deref() {
        if !valid_cron(cron) {
            return json_error(
                StatusCode::BAD_REQUEST,
                "400",
                "cron must be a valid bounded 5-field expression",
            );
        }
        schedule.insert("cron".to_owned(), json!(cron.trim()));
    }
    if let Some(method_value) = body.method.as_deref() {
        if !matches!(method_value, "GET" | "POST") {
            return json_error(StatusCode::BAD_REQUEST, "400", "method must be GET or POST");
        }
        schedule.insert("method".to_owned(), json!(method_value));
    }
    if let Some(value) = body.body.as_ref() {
        match validate_body_object(Some(value)) {
            Ok(body_value) => {
                schedule.insert("body".to_owned(), body_value);
            }
            Err(err) => return json_error(StatusCode::BAD_REQUEST, "400", err),
        }
    }
    if let Some(value) = body.headers.as_ref() {
        match validate_headers_object(Some(value)) {
            Ok(headers_value) => {
                schedule.insert("headers".to_owned(), headers_value);
            }
            Err(err) => return json_error(StatusCode::BAD_REQUEST, "400", err),
        }
    }
    if let Some(value) = body.enabled {
        schedule.insert("enabled".to_owned(), json!(value));
    }
    if let Some(value) = body.timezone.as_deref() {
        match validate_timezone(Some(value)) {
            Ok(tz) => {
                schedule.insert("timezone".to_owned(), json!(tz));
            }
            Err(err) => return json_error(StatusCode::BAD_REQUEST, "400", err),
        }
    }
    if let Some(value) = body.timeout_seconds {
        match validate_policy_timeout(Some(value)) {
            Ok(timeout) => {
                schedule.insert("timeout_seconds".to_owned(), json!(timeout));
            }
            Err(err) => return json_error(StatusCode::BAD_REQUEST, "400", err),
        }
    }
    if let Some(value) = body.overlap_policy.as_deref() {
        match validate_policy_overlap(Some(value)) {
            Ok(policy) => {
                schedule.insert("overlap_policy".to_owned(), json!(policy));
            }
            Err(err) => return json_error(StatusCode::BAD_REQUEST, "400", err),
        }
    }
    if let Some(value) = body.max_attempts {
        match validate_policy_attempts(Some(value)) {
            Ok(attempts) => {
                schedule.insert("max_attempts".to_owned(), json!(attempts));
            }
            Err(err) => return json_error(StatusCode::BAD_REQUEST, "400", err),
        }
    }
    if let Some(value) = body.misfire_policy.as_deref() {
        match validate_policy_misfire(Some(value)) {
            Ok(policy) => {
                schedule.insert("misfire_policy".to_owned(), json!(policy));
            }
            Err(err) => return json_error(StatusCode::BAD_REQUEST, "400", err),
        }
    }
    if let Some(value) = body.misfire_grace_seconds {
        match validate_misfire_grace(Some(value)) {
            Ok(grace) => {
                schedule.insert("misfire_grace_seconds".to_owned(), json!(grace));
            }
            Err(err) => return json_error(StatusCode::BAD_REQUEST, "400", err),
        }
    }
    if let Some(value) = body.max_catch_up {
        match validate_max_catch_up(Some(value)) {
            Ok(catch_up) => {
                schedule.insert("max_catch_up".to_owned(), json!(catch_up));
            }
            Err(err) => return json_error(StatusCode::BAD_REQUEST, "400", err),
        }
    }
    let mut updated_at = now_utc_iso();
    if updated_at <= body.expected_updated_at {
        tokio::time::sleep(Duration::from_millis(2)).await;
        updated_at = now_utc_iso();
    }
    if updated_at <= body.expected_updated_at {
        return json_error(
            StatusCode::INTERNAL_SERVER_ERROR,
            "SCHEDULE_CLOCK_REGRESSION",
            "Scheduled function update timestamp did not advance",
        );
    }
    schedule.insert("updated_at".to_owned(), json!(updated_at));
    let schedule = Value::Object(schedule);
    schedules[index] = schedule.clone();
    if let Some(obj) = config.as_object_mut() {
        obj.insert("scheduled_functions".to_owned(), Value::Array(schedules));
    }
    if let Err(err) = tx
        .execute(
            "UPDATE public.projects SET config = $2, updated_at = NOW() WHERE ref = $1",
            &[&project_ref, &config],
        )
        .await
    {
        return json_error(
            StatusCode::INTERNAL_SERVER_ERROR,
            "SCHEDULE_WRITE_FAILED",
            err.to_string(),
        );
    }
    if let Err(err) = sync_job_projection(&tx, &project_ref, &schedule, false).await {
        return json_error(
            StatusCode::INTERNAL_SERVER_ERROR,
            "SCHEDULE_WRITE_FAILED",
            err.to_string(),
        );
    }
    if let Err(err) = tx.commit().await {
        return json_error(
            StatusCode::INTERNAL_SERVER_ERROR,
            "SCHEDULE_WRITE_FAILED",
            err.to_string(),
        );
    }
    Json(json!({
        "updated": true,
        "project_ref": project_ref,
        "request_id": body.request_id,
        "previous_updated_at": body.expected_updated_at,
        "schedule": public_schedule(&schedule)
    }))
    .into_response()
}

#[derive(Debug, Deserialize)]
pub struct DeleteQuery {
    expected_updated_at: String,
}

pub async fn delete_scheduled_function(
    State(state): State<Arc<ControlBffState>>,
    Path((project_ref, schedule_id)): Path<(String, String)>,
    Query(query): Query<DeleteQuery>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
) -> Response {
    if let Err(resp) = authorize_project_route(&state, &method, &uri, &headers, &project_ref).await
    {
        return resp;
    }
    if !valid_project_ref(&project_ref) || !valid_uuid_v4(&schedule_id) {
        return json_error(
            StatusCode::BAD_REQUEST,
            "400",
            "Scheduled function ID is invalid",
        );
    }
    if !valid_canonical_timestamp(&query.expected_updated_at) {
        return json_error(
            StatusCode::BAD_REQUEST,
            "400",
            "expected_updated_at must be a canonical UTC timestamp",
        );
    }
    let Some(pool) = state.meta_pool.as_ref() else {
        return json_error(
            StatusCode::SERVICE_UNAVAILABLE,
            "CONTROL_PLANE_DB_UNAVAILABLE",
            "control-plane database is not configured",
        );
    };
    let mut client = match pool.inner().get().await {
        Ok(client) => client,
        Err(err) => {
            return json_error(
                StatusCode::SERVICE_UNAVAILABLE,
                "CONTROL_PLANE_DB_UNAVAILABLE",
                err.to_string(),
            )
        }
    };
    let tx = match client.transaction().await {
        Ok(tx) => tx,
        Err(err) => {
            return json_error(
                StatusCode::SERVICE_UNAVAILABLE,
                "CONTROL_PLANE_DB_UNAVAILABLE",
                err.to_string(),
            )
        }
    };
    let row = match tx
        .query_opt(
            "SELECT config FROM public.projects WHERE ref = $1 AND deleted_at IS NULL FOR UPDATE",
            &[&project_ref],
        )
        .await
    {
        Ok(Some(row)) => row,
        Ok(None) => return json_error(StatusCode::NOT_FOUND, "404", "Project not found"),
        Err(err) => {
            return json_error(
                StatusCode::INTERNAL_SERVER_ERROR,
                "SCHEDULE_WRITE_FAILED",
                err.to_string(),
            )
        }
    };
    let mut config: Value = row
        .try_get::<_, Option<Value>>(0)
        .unwrap_or(None)
        .unwrap_or_else(|| json!({}));
    let mut schedules = schedules_array(&config);
    let index = schedules
        .iter()
        .position(|item| item.get("id").and_then(Value::as_str) == Some(schedule_id.as_str()));
    let Some(index) = index else {
        return json_error(StatusCode::NOT_FOUND, "404", "Scheduled function not found");
    };
    let current_updated = schedules[index]
        .get("updated_at")
        .and_then(Value::as_str)
        .unwrap_or_default();
    if current_updated != query.expected_updated_at {
        return json_error(
            StatusCode::CONFLICT,
            "SCHEDULE_REVISION_CONFLICT",
            "Scheduled function revision conflict",
        );
    }
    let removed = schedules.remove(index);
    if let Some(obj) = config.as_object_mut() {
        obj.insert("scheduled_functions".to_owned(), Value::Array(schedules));
    }
    if let Err(err) = tx
        .execute(
            "UPDATE public.projects SET config = $2, updated_at = NOW() WHERE ref = $1",
            &[&project_ref, &config],
        )
        .await
    {
        return json_error(
            StatusCode::INTERNAL_SERVER_ERROR,
            "SCHEDULE_WRITE_FAILED",
            err.to_string(),
        );
    }
    if let Err(err) = sync_job_projection(&tx, &project_ref, &removed, true).await {
        return json_error(
            StatusCode::INTERNAL_SERVER_ERROR,
            "SCHEDULE_WRITE_FAILED",
            err.to_string(),
        );
    }
    if let Err(err) = tx.commit().await {
        return json_error(
            StatusCode::INTERNAL_SERVER_ERROR,
            "SCHEDULE_WRITE_FAILED",
            err.to_string(),
        );
    }
    Json(json!({
        "deleted": true,
        "project_ref": project_ref,
        "schedule_id": schedule_id,
        "deleted_updated_at": query.expected_updated_at
    }))
    .into_response()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn public_schedule_projects_defaults_and_hides_payloads() {
        let schedule = json!({
            "id": "25a77949-44a3-4dc8-b43a-967d1bb92f41",
            "name": "nocr-worker-every-minute",
            "slug": "nocr-worker-scheduled",
            "cron": "* * * * *",
            "method": "POST",
            "enabled": true,
            "body": {},
            "headers": {"Authorization": "Bearer secret"},
            "overlap_policy": "skip",
            "max_attempts": 3,
            "timeout_seconds": 180,
            "created_at": "2026-10-23T16:29:45.391Z",
            "updated_at": "2026-12-14T08:55:57.803Z"
        });
        let public = public_schedule(&schedule).unwrap();
        assert_eq!(public["body_empty"], true);
        assert_eq!(public["header_names"], json!(["authorization"]));
        assert_eq!(public["overlap_policy"], "skip");
        assert_eq!(public["timeout_seconds"], 180);
        assert_eq!(public["timezone"], "UTC");
        assert!(public.get("headers").is_none());
    }

    #[test]
    fn cron_validation_and_next_run() {
        assert!(valid_cron("* * * * *"));
        assert!(!valid_cron("* * * *"));
        assert!(next_run_at("* * * * *", "UTC").is_some());
    }
}

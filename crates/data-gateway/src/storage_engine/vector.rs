//! 旧 Management API `/v1/storage/:ref/vector/:operation` 兼容实现。
//!
//! 使用项目租户 PostgreSQL 的 pgvector ANN 表（与退役 TS 服务契约一致），
//! 支持全部 Vector Bucket / Index / Vectors 操作。

use super::compat::{authorize_legacy_project, json_code_error};
use super::physical::{checkout_tenant_conn, checkout_tenant_pool};
use super::*;
use axum::body::to_bytes;
use axum::extract::{Path, State};
use axum::http::{HeaderMap, StatusCode};
use base64::Engine as _;
use serde_json::{json, Value};
use std::sync::Arc;
use tokio_postgres::error::SqlState;

const PGVECTOR_ANN_MAX_DIMENSION: i32 = 2000;
const MAX_IVFFLAT_LISTS: i32 = 32_768;
const DEFAULT_IVFFLAT_LISTS: i32 = 100;
const MAX_BUCKETS: i64 = 100;
const MAX_INDEXES_PER_BUCKET: i64 = 10;
const MAX_BATCH_SIZE: usize = 500;
const DEFAULT_LIST_PAGE_SIZE: usize = 100;
const DEFAULT_VECTOR_PAGE_SIZE: usize = 500;
const MAX_PAGE_SIZE: usize = 1000;
const MAX_VECTOR_VALUES_PER_INDEX: i64 = 1_000_000;
const MAX_JSON_BODY_BYTES: usize = 32 * 1024 * 1024;

const VECTOR_REGISTRY_SQL: &str = r#"
CREATE SCHEMA IF NOT EXISTS storage;
CREATE TABLE IF NOT EXISTS storage.vector_buckets (
  name text PRIMARY KEY,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS storage.vector_indexes (
  bucket_name text NOT NULL REFERENCES storage.vector_buckets(name) ON DELETE CASCADE,
  name text NOT NULL,
  data_type text NOT NULL,
  dimension integer NOT NULL,
  distance_metric text NOT NULL,
  metadata_configuration jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (bucket_name, name)
);
CREATE TABLE IF NOT EXISTS storage.vectors (
  bucket_name text NOT NULL,
  index_name text NOT NULL,
  key text NOT NULL,
  data jsonb NOT NULL,
  metadata jsonb,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (bucket_name, index_name, key),
  FOREIGN KEY (bucket_name, index_name)
    REFERENCES storage.vector_indexes(bucket_name, name) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS storage_vectors_listing_idx
  ON storage.vectors(bucket_name, index_name, key);
ALTER TABLE storage.vector_indexes ADD COLUMN IF NOT EXISTS index_id text;
ALTER TABLE storage.vector_indexes ADD COLUMN IF NOT EXISTS index_algorithm text;
ALTER TABLE storage.vector_indexes ADD COLUMN IF NOT EXISTS ivfflat_lists integer;
ALTER TABLE storage.vector_indexes ADD COLUMN IF NOT EXISTS ann_ready boolean NOT NULL DEFAULT false;
CREATE UNIQUE INDEX IF NOT EXISTS storage_vector_indexes_index_id_key
  ON storage.vector_indexes (index_id);
"#;

fn vector_error(status: StatusCode, code: &str, message: impl Into<String>) -> Response {
    (
        status,
        Json(json!({
            "statusCode": status.as_u16().to_string(),
            "error": code,
            "message": message.into(),
        })),
    )
        .into_response()
}

fn bad_request(message: impl Into<String>) -> Response {
    vector_error(StatusCode::BAD_REQUEST, "ValidationException", message)
}

fn not_found(kind: &str, name: &str) -> Response {
    vector_error(
        StatusCode::NOT_FOUND,
        "ResourceNotFoundException",
        format!("{kind} '{name}' was not found"),
    )
}

fn conflict(kind: &str, name: &str) -> Response {
    vector_error(
        StatusCode::CONFLICT,
        "ConflictException",
        format!("{kind} '{name}' already exists"),
    )
}

fn db_unavailable(err: impl std::fmt::Display) -> Response {
    vector_error(
        StatusCode::SERVICE_UNAVAILABLE,
        "DatabaseUnavailable",
        format!("Tenant database unavailable: {err}"),
    )
}

fn internal_error(err: impl std::fmt::Display) -> Response {
    vector_error(
        StatusCode::INTERNAL_SERVER_ERROR,
        "InternalError",
        format!("Vector storage operation failed: {err}"),
    )
}

fn is_unique_violation(err: &tokio_postgres::Error) -> bool {
    err.as_db_error()
        .is_some_and(|db| *db.code() == SqlState::UNIQUE_VIOLATION)
}

fn validate_resource_name(value: Option<&Value>, field: &str) -> Result<String, Response> {
    let Some(raw) = value.and_then(Value::as_str) else {
        return Err(bad_request(format!("{field} is required")));
    };
    let bytes = raw.as_bytes();
    let valid_chars = bytes
        .iter()
        .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || *b == b'.' || *b == b'-');
    let valid_edges = bytes
        .first()
        .is_some_and(|b| b.is_ascii_lowercase() || b.is_ascii_digit())
        && bytes
            .last()
            .is_some_and(|b| b.is_ascii_lowercase() || b.is_ascii_digit());
    if bytes.len() < 3 || bytes.len() > 63 || !valid_chars || !valid_edges {
        return Err(bad_request(format!(
            "{field} must be 3-63 lowercase letters, numbers, dots, or hyphens and must start and end with a letter or number"
        )));
    }
    Ok(raw.to_owned())
}

fn normalize_page_size(body: &Value, default_value: usize) -> Result<usize, Response> {
    match body.get("maxResults") {
        None | Some(Value::Null) => Ok(default_value),
        Some(value) => {
            let parsed = value.as_i64();
            match parsed {
                Some(n) if (1..=MAX_PAGE_SIZE as i64).contains(&n) => Ok(n as usize),
                _ => Err(bad_request(format!(
                    "maxResults must be an integer between 1 and {MAX_PAGE_SIZE}"
                ))),
            }
        }
    }
}

fn encode_next_token(after: &str) -> String {
    let payload = serde_json::to_vec(&json!({ "after": after })).unwrap_or_default();
    base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(payload)
}

fn decode_next_token(body: &Value) -> Result<Option<String>, Response> {
    let Some(token) = body
        .get("nextToken")
        .and_then(Value::as_str)
        .filter(|value| !value.is_empty())
    else {
        return Ok(None);
    };
    let trimmed = token.trim_end_matches('=');
    let decoded = base64::engine::general_purpose::URL_SAFE_NO_PAD
        .decode(trimmed)
        .map_err(|_| bad_request("nextToken is invalid"))?;
    let parsed: Value =
        serde_json::from_slice(&decoded).map_err(|_| bad_request("nextToken is invalid"))?;
    match parsed.get("after").and_then(Value::as_str) {
        Some(after) => Ok(Some(after.to_owned())),
        None => Err(bad_request("nextToken is invalid")),
    }
}

fn normalize_segment(body: &Value) -> Result<Option<(u32, u32)>, Response> {
    let count = body.get("segmentCount");
    let index = body.get("segmentIndex");
    if count.is_none() && index.is_none() {
        return Ok(None);
    }
    let count_val = count.and_then(Value::as_i64);
    let index_val = index.and_then(Value::as_i64);
    let Some(count_val) = count_val.filter(|v| (1..=16).contains(v)) else {
        return Err(bad_request(
            "segmentCount must be an integer between 1 and 16",
        ));
    };
    let Some(index_val) = index_val.filter(|v| *v >= 0 && *v < count_val) else {
        return Err(bad_request(
            "segmentIndex must be an integer between 0 and segmentCount - 1",
        ));
    };
    Ok(Some((count_val as u32, index_val as u32)))
}

fn stable_key_hash(value: &str) -> u32 {
    let mut hash: u32 = 0x811c9dc5;
    for byte in value.as_bytes() {
        hash ^= *byte as u32;
        hash = hash.wrapping_mul(0x01000193);
    }
    hash
}

fn json_number(value: f64) -> Value {
    serde_json::Number::from_f64(value)
        .map(Value::Number)
        .unwrap_or(Value::Null)
}

fn validate_metadata(metadata: Option<&Value>) -> Result<(), Response> {
    let Some(metadata) = metadata else {
        return Ok(());
    };
    let Some(map) = metadata.as_object() else {
        return Err(bad_request("metadata must be an object"));
    };
    if map.len() > 50 {
        return Err(bad_request("metadata must have at most 50 keys"));
    }
    let bytes = serde_json::to_vec(metadata)
        .map(|b| b.len())
        .unwrap_or(usize::MAX);
    if bytes > 40 * 1024 {
        return Err(bad_request("metadata must not exceed 40960 bytes"));
    }
    for (key, value) in map {
        if key.is_empty() || value.is_object() || value.is_null() {
            return Err(bad_request(
                "metadata values must be strings, numbers, booleans, or arrays of those primitives",
            ));
        }
        if let Some(items) = value.as_array() {
            if items
                .iter()
                .any(|item| !(item.is_string() || item.is_number() || item.is_boolean()))
            {
                return Err(bad_request(
                    "metadata values must be strings, numbers, booleans, or arrays of those primitives",
                ));
            }
        } else if !(value.is_string() || value.is_number() || value.is_boolean()) {
            return Err(bad_request(
                "metadata values must be strings, numbers, booleans, or arrays of those primitives",
            ));
        }
    }
    Ok(())
}

fn validate_vector_data(data: &Value, dimension: i32, field: &str) -> Result<Vec<f64>, Response> {
    let Some(values) = data.get("float32").and_then(Value::as_array) else {
        return Err(bad_request(format!(
            "{field}.float32 must contain exactly {dimension} numbers"
        )));
    };
    if values.len() != dimension as usize {
        return Err(bad_request(format!(
            "{field}.float32 must contain exactly {dimension} numbers"
        )));
    }
    let mut out = Vec::with_capacity(values.len());
    for value in values {
        let Some(number) = value.as_f64().filter(|v| v.is_finite()) else {
            return Err(bad_request(format!(
                "{field}.float32 must contain only finite numbers"
            )));
        };
        out.push(number);
    }
    Ok(out)
}

fn vector_literal(values: &[f64]) -> String {
    let joined = values
        .iter()
        .map(|value| value.to_string())
        .collect::<Vec<_>>()
        .join(",");
    format!("[{joined}]")
}

fn parse_vector_text(value: &str) -> Option<Vec<f64>> {
    let trimmed = value.trim();
    let inner = trimmed.strip_prefix('[')?.strip_suffix(']')?;
    if inner.trim().is_empty() {
        return Some(Vec::new());
    }
    inner
        .split(',')
        .map(|part| part.trim().parse::<f64>().ok().filter(|v| v.is_finite()))
        .collect()
}

fn validate_vector_keys(keys: Option<&Value>) -> Result<Vec<String>, Response> {
    let Some(items) = keys.and_then(Value::as_array) else {
        return Err(bad_request(format!(
            "keys must contain 1-{MAX_BATCH_SIZE} items"
        )));
    };
    if items.is_empty() || items.len() > MAX_BATCH_SIZE {
        return Err(bad_request(format!(
            "keys must contain 1-{MAX_BATCH_SIZE} items"
        )));
    }
    let mut out = Vec::with_capacity(items.len());
    for item in items {
        let Some(key) = item.as_str() else {
            return Err(bad_request(
                "keys must contain only 1-1024 character strings",
            ));
        };
        if key.is_empty() || key.len() > 1024 {
            return Err(bad_request(
                "keys must contain only 1-1024 character strings",
            ));
        }
        out.push(key.to_owned());
    }
    Ok(out)
}

struct FilterSql {
    sql: String,
    values: Value,
}

fn is_filter_primitive(value: &Value) -> bool {
    value.is_string()
        || value.is_boolean()
        || (value.is_number() && value.as_f64().is_some_and(|number| number.is_finite()))
}

fn validate_and_compile_filter(filter: &Value, counter: &mut usize) -> Result<FilterSql, Response> {
    let Some(object) = filter.as_object() else {
        return Err(bad_request("filter must be an object"));
    };
    if object.is_empty() {
        return Err(bad_request("filter must contain at least one condition"));
    }
    let mut condition_values = serde_json::Map::new();
    let mut parts = Vec::new();
    for (key, condition) in object {
        if key == "$and" || key == "$or" {
            let Some(children) = condition.as_array().filter(|items| !items.is_empty()) else {
                return Err(bad_request(format!("{key} must be a non-empty array")));
            };
            let mut child_sql = Vec::new();
            for child in children {
                let compiled =
                    validate_and_compile_nested_filter(child, counter, &mut condition_values)?;
                child_sql.push(format!("({})", compiled));
            }
            parts.push(format!(
                "({})",
                child_sql.join(if key == "$and" { " AND " } else { " OR " })
            ));
            continue;
        }
        if key.starts_with('$') {
            return Err(bad_request(format!(
                "Unsupported metadata filter operator '{key}'"
            )));
        }
        parts.push(compile_filter_condition(
            key,
            condition,
            counter,
            &mut condition_values,
        )?);
    }
    Ok(FilterSql {
        sql: parts.join(" AND "),
        values: Value::Object(condition_values),
    })
}

fn validate_filter(filter: Option<&Value>) -> Result<(), Response> {
    let Some(filter) = filter else {
        return Ok(());
    };
    if filter.is_null() {
        return Ok(());
    }
    if !filter.is_object() {
        return Err(bad_request("filter must be an object"));
    }
    let mut counter = 0usize;
    let _ = validate_and_compile_filter(filter, &mut counter)?;
    Ok(())
}

fn validate_and_compile_nested_filter(
    filter: &Value,
    counter: &mut usize,
    condition_values: &mut serde_json::Map<String, Value>,
) -> Result<String, Response> {
    if filter.is_null() {
        return Err(bad_request("filter conditions must be non-null objects"));
    }
    let Some(object) = filter.as_object() else {
        return Err(bad_request("filter must be an object"));
    };
    if object.is_empty() {
        return Err(bad_request("filter must contain at least one condition"));
    }
    let mut parts = Vec::new();
    for (key, condition) in object {
        if key == "$and" || key == "$or" {
            let Some(children) = condition.as_array().filter(|items| !items.is_empty()) else {
                return Err(bad_request(format!("{key} must be a non-empty array")));
            };
            let mut child_sql = Vec::new();
            for child in children {
                let compiled =
                    validate_and_compile_nested_filter(child, counter, condition_values)?;
                child_sql.push(format!("({compiled})"));
            }
            parts.push(format!(
                "({})",
                child_sql.join(if key == "$and" { " AND " } else { " OR " })
            ));
            continue;
        }
        if key.starts_with('$') {
            return Err(bad_request(format!(
                "Unsupported metadata filter operator '{key}'"
            )));
        }
        parts.push(compile_filter_condition(
            key,
            condition,
            counter,
            condition_values,
        )?);
    }
    Ok(parts.join(" AND "))
}

fn add_condition_slot(
    key: &str,
    value: &Value,
    counter: &mut usize,
    condition_values: &mut serde_json::Map<String, Value>,
) -> String {
    let slot = format!("c{}", *counter);
    *counter += 1;
    condition_values.insert(slot.clone(), json!({ "key": key, "value": value }));
    slot
}

fn compile_filter_condition(
    key: &str,
    condition: &Value,
    counter: &mut usize,
    condition_values: &mut serde_json::Map<String, Value>,
) -> Result<String, Response> {
    let equality_sql = |slot: &str| {
        let key_expr = format!("($1::jsonb -> '{slot}' ->> 'key')");
        let val_expr = format!("($1::jsonb -> '{slot}' -> 'value')");
        format!(
            "(metadata @> jsonb_build_object({key_expr}, {val_expr}) OR (jsonb_typeof(metadata -> {key_expr}) = 'array' AND EXISTS (SELECT 1 FROM jsonb_array_elements(metadata -> {key_expr}) AS elem WHERE elem = {val_expr})))"
        )
    };
    let membership_sql = |slot: &str| {
        let key_expr = format!("($1::jsonb -> '{slot}' ->> 'key')");
        let val_expr = format!("($1::jsonb -> '{slot}' -> 'value')");
        format!(
            "EXISTS (SELECT 1 FROM jsonb_array_elements({val_expr}) AS expected WHERE metadata @> jsonb_build_object({key_expr}, expected) OR (jsonb_typeof(metadata -> {key_expr}) = 'array' AND EXISTS (SELECT 1 FROM jsonb_array_elements(metadata -> {key_expr}) AS elem WHERE elem = expected)))"
        )
    };
    if let Some(operators) = condition
        .as_object()
        .filter(|_| condition.is_object() && !condition.is_array())
    {
        if operators.is_empty() {
            return Err(bad_request("metadata filter condition must not be empty"));
        }
        let mut parts = Vec::new();
        for (operator, expected) in operators {
            match operator.as_str() {
                "$eq" | "$ne" => {
                    if !is_filter_primitive(expected) {
                        return Err(bad_request(format!(
                            "{operator} must contain a string, number, or boolean"
                        )));
                    }
                    let slot = add_condition_slot(key, expected, counter, condition_values);
                    let eq = equality_sql(&slot);
                    parts.push(if operator == "$ne" {
                        format!("(NOT {eq})")
                    } else {
                        eq
                    });
                }
                "$gt" | "$gte" | "$lt" | "$lte" => {
                    let Some(number) = expected
                        .as_f64()
                        .filter(|value| value.is_finite())
                        .filter(|_| expected.is_number())
                    else {
                        return Err(bad_request(format!(
                            "{operator} must contain a finite number"
                        )));
                    };
                    let _ = number;
                    let slot = add_condition_slot(key, expected, counter, condition_values);
                    let key_expr = format!("($1::jsonb -> '{slot}' ->> 'key')");
                    let val_expr = format!("($1::jsonb -> '{slot}' -> 'value')");
                    let sql_op = match operator.as_str() {
                        "$gt" => ">",
                        "$gte" => ">=",
                        "$lt" => "<",
                        _ => "<=",
                    };
                    parts.push(format!(
                        "(jsonb_typeof(metadata -> {key_expr}) = 'number' AND (metadata ->> {key_expr})::double precision {sql_op} ({val_expr} #>> '{{}}')::double precision)"
                    ));
                }
                "$in" | "$nin" => {
                    let Some(items) = expected.as_array().filter(|items| !items.is_empty()) else {
                        return Err(bad_request(format!(
                            "{operator} must contain a non-empty array of strings, numbers, or booleans"
                        )));
                    };
                    if items.iter().any(|item| !is_filter_primitive(item)) {
                        return Err(bad_request(format!(
                            "{operator} must contain a non-empty array of strings, numbers, or booleans"
                        )));
                    }
                    let slot = add_condition_slot(key, expected, counter, condition_values);
                    let membership = membership_sql(&slot);
                    parts.push(if operator == "$nin" {
                        format!("(NOT {membership})")
                    } else {
                        membership
                    });
                }
                "$exists" => {
                    let Some(expected) = expected.as_bool() else {
                        return Err(bad_request("$exists must contain a boolean"));
                    };
                    let slot =
                        add_condition_slot(key, &Value::Bool(expected), counter, condition_values);
                    let key_expr = format!("($1::jsonb -> '{slot}' ->> 'key')");
                    parts.push(if expected {
                        format!("jsonb_exists(metadata, {key_expr})")
                    } else {
                        format!("(NOT jsonb_exists(metadata, {key_expr}))")
                    });
                }
                other => {
                    return Err(bad_request(format!(
                        "Unsupported metadata filter operator '{other}'"
                    )));
                }
            }
        }
        return Ok(parts.join(" AND "));
    }
    if !is_filter_primitive(condition) {
        return Err(bad_request(
            "metadata filter values must be strings, numbers, or booleans",
        ));
    }
    let slot = add_condition_slot(key, condition, counter, condition_values);
    Ok(equality_sql(&slot))
}

fn collect_filter_keys(filter: Option<&Value>, keys: &mut std::collections::BTreeSet<String>) {
    let Some(filter) = filter else {
        return;
    };
    let Some(object) = filter.as_object() else {
        return;
    };
    for (key, value) in object {
        if key == "$and" || key == "$or" {
            if let Some(children) = value.as_array() {
                for child in children {
                    collect_filter_keys(Some(child), keys);
                }
            }
        } else if !key.starts_with('$') {
            keys.insert(key.clone());
        }
    }
}

#[derive(Clone)]
struct VectorIndex {
    bucket_name: String,
    name: String,
    data_type: String,
    dimension: i32,
    distance_metric: String,
    index_algorithm: String,
    ivfflat_lists: Option<i32>,
    index_id: Option<String>,
    ann_ready: bool,
    metadata_configuration: Option<Value>,
    creation_time: i64,
}

fn row_to_index(row: &tokio_postgres::Row) -> VectorIndex {
    VectorIndex {
        bucket_name: row.try_get(0).unwrap_or_default(),
        name: row.try_get(1).unwrap_or_default(),
        data_type: row.try_get(2).unwrap_or_default(),
        dimension: row.try_get(3).unwrap_or(0),
        distance_metric: row.try_get(4).unwrap_or_default(),
        metadata_configuration: row.try_get::<_, Option<Value>>(5).ok().flatten(),
        creation_time: row.try_get(6).unwrap_or(0),
        index_id: row.try_get::<_, Option<String>>(7).ok().flatten(),
        index_algorithm: row.try_get(8).unwrap_or_else(|_| "hnsw".to_owned()),
        ivfflat_lists: row.try_get::<_, Option<i32>>(9).ok().flatten(),
        ann_ready: row.try_get(10).unwrap_or(false),
    }
}

const INDEX_SELECT_COLUMNS: &str = "bucket_name, name, data_type, dimension, distance_metric, metadata_configuration, extract(epoch from created_at)::bigint, index_id, COALESCE(index_algorithm, 'hnsw'), ivfflat_lists, ann_ready";

async fn fetch_index(
    conn: &tokio_postgres::Client,
    bucket_name: &str,
    index_name: &str,
) -> Result<VectorIndex, Response> {
    let sql = format!(
        "SELECT {INDEX_SELECT_COLUMNS} FROM storage.vector_indexes WHERE bucket_name = $1 AND name = $2 LIMIT 1"
    );
    let row = conn
        .query_opt(sql.as_str(), &[&bucket_name, &index_name])
        .await
        .map_err(internal_error)?;
    match row {
        Some(row) => Ok(row_to_index(&row)),
        None => Err(not_found("Vector index", index_name)),
    }
}

async fn tenant_conn(
    state: &DataGatewayState,
    project_ref: &str,
) -> Result<deadpool_postgres::Object, Response> {
    let pool = match checkout_tenant_pool(state, project_ref).await {
        Ok(Some(pool)) => pool,
        Ok(None) => {
            return Err(vector_error(
                StatusCode::SERVICE_UNAVAILABLE,
                "DatabaseUnavailable",
                "Tenant database unavailable",
            ))
        }
        Err(resp) => return Err(resp),
    };
    pool.get().await.map_err(db_unavailable)
}

async fn ensure_registry(conn: &deadpool_postgres::Object) -> Result<(), Response> {
    conn.batch_execute(VECTOR_REGISTRY_SQL)
        .await
        .map_err(internal_error)
}

fn vector_index_response(index: &VectorIndex) -> Value {
    let mut object = json!({
        "vectorBucketName": index.bucket_name,
        "indexName": index.name,
        "dataType": index.data_type,
        "dimension": index.dimension,
        "distanceMetric": index.distance_metric,
        "indexAlgorithm": index.index_algorithm,
        "queryEngine": "pgvector-ann",
        "annReady": index.ann_ready,
        "creationTime": index.creation_time,
    });
    if let Some(lists) = index.ivfflat_lists {
        if let Some(map) = object.as_object_mut() {
            map.insert("ivfflatLists".to_owned(), json!(lists));
        }
    }
    if let Some(config) = index
        .metadata_configuration
        .as_ref()
        .filter(|v| !v.is_null())
    {
        if let Some(map) = object.as_object_mut() {
            map.insert("metadataConfiguration".to_owned(), config.clone());
        }
    }
    object
}

async fn create_vector_bucket(
    conn: &deadpool_postgres::Object,
    body: &Value,
) -> Result<Response, Response> {
    let name = validate_resource_name(body.get("vectorBucketName"), "vectorBucketName")?;
    let count: i64 = conn
        .query_one("SELECT count(*)::bigint FROM storage.vector_buckets", &[])
        .await
        .map_err(internal_error)?
        .try_get(0)
        .unwrap_or(0);
    if count >= MAX_BUCKETS {
        return Err(vector_error(
            StatusCode::CONFLICT,
            "MaxBucketsExceededException",
            "Maximum vector bucket count exceeded",
        ));
    }
    match conn
        .execute(
            "INSERT INTO storage.vector_buckets (name) VALUES ($1)",
            &[&name],
        )
        .await
    {
        Ok(_) => Ok(StatusCode::OK.into_response()),
        Err(err) if is_unique_violation(&err) => Err(conflict("Vector bucket", &name)),
        Err(err) => Err(internal_error(err)),
    }
}

async fn delete_vector_bucket(
    conn: &deadpool_postgres::Object,
    body: &Value,
) -> Result<Response, Response> {
    let name = validate_resource_name(body.get("vectorBucketName"), "vectorBucketName")?;
    let has_index = conn
        .query_opt(
            "SELECT 1 FROM storage.vector_indexes WHERE bucket_name = $1 LIMIT 1",
            &[&name],
        )
        .await
        .map_err(internal_error)?
        .is_some();
    if has_index {
        return Err(vector_error(
            StatusCode::CONFLICT,
            "VectorBucketNotEmpty",
            format!("Vector bucket '{name}' is not empty"),
        ));
    }
    let deleted = conn
        .execute(
            "DELETE FROM storage.vector_buckets WHERE name = $1 RETURNING name",
            &[&name],
        )
        .await
        .map_err(internal_error)?;
    if deleted == 0 {
        return Err(not_found("Vector bucket", &name));
    }
    Ok(StatusCode::OK.into_response())
}

async fn get_vector_bucket(
    conn: &deadpool_postgres::Object,
    body: &Value,
) -> Result<Response, Response> {
    let name = validate_resource_name(body.get("vectorBucketName"), "vectorBucketName")?;
    let row = conn
        .query_opt(
            "SELECT name, extract(epoch from created_at)::bigint FROM storage.vector_buckets WHERE name = $1 LIMIT 1",
            &[&name],
        )
        .await
        .map_err(internal_error)?;
    let Some(row) = row else {
        return Err(not_found("Vector bucket", &name));
    };
    let created: i64 = row.try_get(1).unwrap_or(0);
    Ok(Json(json!({
        "vectorBucket": {
            "vectorBucketName": name,
            "creationTime": created,
        }
    }))
    .into_response())
}

async fn list_vector_buckets(
    conn: &deadpool_postgres::Object,
    body: &Value,
) -> Result<Response, Response> {
    let max_results = normalize_page_size(body, DEFAULT_LIST_PAGE_SIZE)?;
    let after = decode_next_token(body)?;
    let prefix = body
        .get("prefix")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_owned();
    let like = format!("{prefix}%");
    let after_value = after.clone().unwrap_or_default();
    let rows = conn
        .query(
            "SELECT name, extract(epoch from created_at)::bigint FROM storage.vector_buckets WHERE name LIKE $1 AND name > $2 ORDER BY name ASC LIMIT $3",
            &[&like, &after_value, &((max_results + 1) as i64)],
        )
        .await
        .map_err(internal_error)?;
    let mut buckets = Vec::new();
    for row in &rows {
        let name: String = row.try_get(0).unwrap_or_default();
        let created: i64 = row.try_get(1).unwrap_or(0);
        buckets.push((name, created));
    }
    let has_more = buckets.len() > max_results;
    buckets.truncate(max_results);
    let mut object = serde_json::Map::new();
    object.insert(
        "vectorBuckets".to_owned(),
        Value::Array(
            buckets
                .iter()
                .map(|(name, created)| json!({ "vectorBucketName": name, "creationTime": created }))
                .collect(),
        ),
    );
    if has_more {
        if let Some((last_name, _)) = buckets.last() {
            object.insert("nextToken".to_owned(), json!(encode_next_token(last_name)));
        }
    }
    Ok(Json(Value::Object(object)).into_response())
}

fn validate_index_input(
    body: &Value,
) -> Result<
    (
        String,
        String,
        i32,
        String,
        String,
        Option<i32>,
        Option<Value>,
    ),
    Response,
> {
    let bucket = validate_resource_name(body.get("vectorBucketName"), "vectorBucketName")?;
    let index_name = validate_resource_name(body.get("indexName"), "indexName")?;
    if body.get("dataType").and_then(Value::as_str) != Some("float32") {
        return Err(bad_request("dataType must be 'float32'"));
    }
    let dimension = body.get("dimension").and_then(Value::as_i64);
    let Some(dimension) = dimension.filter(|v| (1..=PGVECTOR_ANN_MAX_DIMENSION as i64).contains(v))
    else {
        return Err(bad_request(format!(
            "dimension must be an integer between 1 and {PGVECTOR_ANN_MAX_DIMENSION}; pgvector HNSW and IVFFlat indexes do not support a higher dimension, and QueryVectors will not fall back to an exact scan"
        )));
    };
    let Some(metric) = body
        .get("distanceMetric")
        .and_then(Value::as_str)
        .filter(|value| matches!(*value, "cosine" | "euclidean" | "dotproduct"))
    else {
        return Err(bad_request(
            "distanceMetric must be 'cosine', 'euclidean', or 'dotproduct'",
        ));
    };
    let algorithm = match body.get("indexAlgorithm") {
        None | Some(Value::Null) => "hnsw".to_owned(),
        Some(value) => match value.as_str() {
            Some("hnsw") => "hnsw".to_owned(),
            Some("ivfflat") => "ivfflat".to_owned(),
            _ => return Err(bad_request("indexAlgorithm must be 'hnsw' or 'ivfflat'")),
        },
    };
    let lists = match body.get("ivfflatLists") {
        None | Some(Value::Null) => None,
        Some(value) => {
            if algorithm != "ivfflat" {
                return Err(bad_request(
                    "ivfflatLists is only valid when indexAlgorithm is 'ivfflat'",
                ));
            }
            let Some(parsed) = value
                .as_i64()
                .filter(|v| (1..=MAX_IVFFLAT_LISTS as i64).contains(v))
            else {
                return Err(bad_request(
                    "ivfflatLists must be an integer from 1 to 32768",
                ));
            };
            Some(parsed as i32)
        }
    };
    let metadata_configuration = match body.get("metadataConfiguration") {
        None | Some(Value::Null) => None,
        Some(value) => {
            if !value.is_object() {
                return Err(bad_request("metadataConfiguration must be an object"));
            }
            if let Some(keys) = value.get("nonFilterableMetadataKeys") {
                let Some(items) = keys.as_array() else {
                    return Err(bad_request(
                        "nonFilterableMetadataKeys must contain 1-10 unique keys",
                    ));
                };
                let unique: std::collections::BTreeSet<_> =
                    items.iter().filter_map(Value::as_str).collect();
                let valid = items.len() >= 1
                    && items.len() <= 10
                    && unique.len() == items.len()
                    && items.iter().all(|item| {
                        item.as_str()
                            .is_some_and(|key| !key.is_empty() && key.len() <= 63)
                    });
                if !valid {
                    return Err(bad_request(
                        "nonFilterableMetadataKeys must contain 1-10 unique keys",
                    ));
                }
            }
            Some(value.clone())
        }
    };
    Ok((
        bucket,
        index_name,
        dimension as i32,
        metric.to_owned(),
        algorithm,
        lists,
        metadata_configuration,
    ))
}

fn is_valid_index_id(value: &str) -> bool {
    value.len() == 32 && value.bytes().all(|b| b.is_ascii_hexdigit())
}

fn vector_data_relation(index_id: &str) -> String {
    format!("storage.vector_data_{index_id}")
}

fn vector_ann_index(index_id: &str) -> String {
    format!("vector_ann_{index_id}")
}

fn vector_extension_failure(err: impl std::fmt::Display) -> Response {
    let raw = err.to_string();
    let detail = raw
        .lines()
        .next()
        .unwrap_or("pgvector ANN index failed")
        .chars()
        .take(300)
        .collect::<String>();
    vector_error(
        StatusCode::SERVICE_UNAVAILABLE,
        "VectorExtensionUnavailable",
        format!(
            "pgvector ANN index is unavailable ({detail}). QueryVectors will not fall back to an exact scan."
        ),
    )
}

async fn create_vector_index(
    conn: &deadpool_postgres::Object,
    body: &Value,
) -> Result<Response, Response> {
    let (bucket, index_name, dimension, metric, algorithm, lists, metadata_configuration) =
        validate_index_input(body)?;
    let bucket_exists = conn
        .query_opt(
            "SELECT 1 FROM storage.vector_buckets WHERE name = $1 LIMIT 1",
            &[&bucket],
        )
        .await
        .map_err(internal_error)?
        .is_some();
    if !bucket_exists {
        return Err(not_found("Vector bucket", &bucket));
    }
    let count: i64 = conn
        .query_one(
            "SELECT count(*)::bigint FROM storage.vector_indexes WHERE bucket_name = $1",
            &[&bucket],
        )
        .await
        .map_err(internal_error)?
        .try_get(0)
        .unwrap_or(0);
    if count >= MAX_INDEXES_PER_BUCKET {
        return Err(vector_error(
            StatusCode::CONFLICT,
            "MaxIndexesExceededException",
            "Maximum vector index count exceeded",
        ));
    }
    let index_id = uuid::Uuid::new_v4().simple().to_string();
    let lists_value = if algorithm == "ivfflat" {
        Some(lists.unwrap_or(DEFAULT_IVFFLAT_LISTS))
    } else {
        None
    };
    let insert = conn
        .execute(
            "INSERT INTO storage.vector_indexes
               (bucket_name, name, data_type, dimension, distance_metric, metadata_configuration, index_id, index_algorithm, ivfflat_lists, ann_ready)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, false)",
            &[
                &bucket,
                &index_name,
                &"float32",
                &dimension,
                &metric,
                &metadata_configuration,
                &index_id,
                &algorithm,
                &lists_value,
            ],
        )
        .await;
    match insert {
        Ok(_) => {}
        Err(err) if is_unique_violation(&err) => return Err(conflict("Vector index", &index_name)),
        Err(err) => return Err(internal_error(err)),
    }
    let relation = vector_data_relation(&index_id);
    let index_object = vector_ann_index(&index_id);
    let ops = match metric.as_str() {
        "cosine" => "vector_cosine_ops",
        "euclidean" => "vector_l2_ops",
        _ => "vector_ip_ops",
    };
    let build_result: Result<(), String> = async {
        conn.batch_execute("CREATE EXTENSION IF NOT EXISTS vector")
            .await
            .map_err(|e| e.to_string())?;
        let create_table = format!(
            "CREATE TABLE IF NOT EXISTS {relation} (
               key text PRIMARY KEY,
               embedding vector({dimension}) NOT NULL,
               metadata jsonb,
               updated_at timestamptz NOT NULL DEFAULT now()
             )"
        );
        conn.batch_execute(&create_table)
            .await
            .map_err(|e| e.to_string())?;
        let create_index = if algorithm == "hnsw" {
            format!(
                "CREATE INDEX IF NOT EXISTS {index_object} ON {relation} USING hnsw (embedding {ops})"
            )
        } else {
            format!(
                "CREATE INDEX IF NOT EXISTS {index_object} ON {relation} USING ivfflat (embedding {ops}) WITH (lists = {})",
                lists_value.unwrap_or(DEFAULT_IVFFLAT_LISTS)
            )
        };
        conn.batch_execute(&create_index)
            .await
            .map_err(|e| e.to_string())?;
        let copy_sql = format!(
            "INSERT INTO {relation} (key, embedding, metadata, updated_at)
             SELECT key, data::text::vector, metadata, updated_at
             FROM storage.vectors
             WHERE bucket_name = $1 AND index_name = $2
             ON CONFLICT (key) DO NOTHING"
        );
        conn.execute(copy_sql.as_str(), &[&bucket, &index_name])
            .await
            .map_err(|e| e.to_string())?;
        conn.execute(
            "UPDATE storage.vector_indexes SET ann_ready = true WHERE bucket_name = $1 AND name = $2 AND index_id = $3",
            &[&bucket, &index_name, &index_id],
        )
        .await
        .map_err(|e| e.to_string())?;
        Ok(())
    }
    .await;
    if let Err(err) = build_result {
        let drop_sql = format!("DROP TABLE IF EXISTS {relation}");
        let _ = conn.batch_execute(&drop_sql).await;
        let _ = conn
            .execute(
                "DELETE FROM storage.vector_indexes WHERE bucket_name = $1 AND name = $2 AND index_id = $3",
                &[&bucket, &index_name, &index_id],
            )
            .await;
        return Err(vector_extension_failure(err));
    }
    Ok(StatusCode::OK.into_response())
}

async fn delete_vector_index(
    conn: &mut deadpool_postgres::Object,
    body: &Value,
) -> Result<Response, Response> {
    let bucket = validate_resource_name(body.get("vectorBucketName"), "vectorBucketName")?;
    let index_name = validate_resource_name(body.get("indexName"), "indexName")?;
    let tx = conn.transaction().await.map_err(internal_error)?;
    let row = tx
        .query_opt(
            "DELETE FROM storage.vector_indexes WHERE bucket_name = $1 AND name = $2 RETURNING index_id",
            &[&bucket, &index_name],
        )
        .await
        .map_err(internal_error)?;
    let Some(row) = row else {
        return Err(not_found("Vector index", &index_name));
    };
    if let Ok(Some(index_id)) = row.try_get::<_, Option<String>>(0) {
        if is_valid_index_id(&index_id) {
            let drop_sql = format!("DROP TABLE IF EXISTS {}", vector_data_relation(&index_id));
            tx.batch_execute(&drop_sql).await.map_err(internal_error)?;
        }
    }
    tx.commit().await.map_err(internal_error)?;
    Ok(StatusCode::OK.into_response())
}

async fn get_vector_index(
    conn: &deadpool_postgres::Object,
    body: &Value,
) -> Result<Response, Response> {
    let bucket = validate_resource_name(body.get("vectorBucketName"), "vectorBucketName")?;
    let index_name = validate_resource_name(body.get("indexName"), "indexName")?;
    let index = fetch_index(conn, &bucket, &index_name).await?;
    Ok(Json(json!({ "index": vector_index_response(&index) })).into_response())
}

async fn list_vector_indexes(
    conn: &deadpool_postgres::Object,
    body: &Value,
) -> Result<Response, Response> {
    let bucket = validate_resource_name(body.get("vectorBucketName"), "vectorBucketName")?;
    let max_results = normalize_page_size(body, DEFAULT_LIST_PAGE_SIZE)?;
    let after = decode_next_token(body)?;
    let prefix = body
        .get("prefix")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_owned();
    let bucket_exists = conn
        .query_opt(
            "SELECT 1 FROM storage.vector_buckets WHERE name = $1 LIMIT 1",
            &[&bucket],
        )
        .await
        .map_err(internal_error)?
        .is_some();
    if !bucket_exists {
        return Err(not_found("Vector bucket", &bucket));
    }
    let like = format!("{prefix}%");
    let after_value = after.unwrap_or_default();
    let rows = conn
        .query(
            "SELECT name, extract(epoch from created_at)::bigint FROM storage.vector_indexes WHERE bucket_name = $1 AND name LIKE $2 AND name > $3 ORDER BY name ASC LIMIT $4",
            &[&bucket, &like, &after_value, &((max_results + 1) as i64)],
        )
        .await
        .map_err(internal_error)?;
    let mut indexes = Vec::new();
    for row in &rows {
        let name: String = row.try_get(0).unwrap_or_default();
        let created: i64 = row.try_get(1).unwrap_or(0);
        indexes.push((name, created));
    }
    let has_more = indexes.len() > max_results;
    indexes.truncate(max_results);
    let mut object = serde_json::Map::new();
    object.insert(
        "indexes".to_owned(),
        Value::Array(
            indexes
                .iter()
                .map(|(index_name, created)| {
                    json!({
                        "vectorBucketName": bucket,
                        "indexName": index_name,
                        "creationTime": created,
                    })
                })
                .collect(),
        ),
    );
    if has_more {
        if let Some((last_name, _)) = indexes.last() {
            object.insert("nextToken".to_owned(), json!(encode_next_token(last_name)));
        }
    }
    Ok(Json(Value::Object(object)).into_response())
}

struct VectorRecord {
    key: String,
    data: Vec<f64>,
    metadata: Option<Value>,
    #[allow(dead_code)]
    updated_at: i64,
}

async fn load_vectors(
    conn: &deadpool_postgres::Object,
    index: &VectorIndex,
) -> Result<Vec<VectorRecord>, Response> {
    if index.ann_ready && index.index_id.as_deref().is_some_and(is_valid_index_id) {
        let relation = vector_data_relation(index.index_id.as_deref().unwrap_or(""));
        let sql = format!(
            "SELECT key, embedding::text, metadata, extract(epoch from updated_at)::bigint FROM {relation} ORDER BY key ASC"
        );
        let rows = conn
            .query(sql.as_str(), &[])
            .await
            .map_err(internal_error)?;
        let mut out = Vec::with_capacity(rows.len());
        for row in &rows {
            let key: String = row.try_get(0).unwrap_or_default();
            let embedding: String = row.try_get(1).unwrap_or_default();
            let Some(data) = parse_vector_text(&embedding) else {
                return Err(internal_error("pgvector value was not a vector literal"));
            };
            let metadata: Option<Value> = row.try_get::<_, Option<Value>>(2).ok().flatten();
            let updated_at: i64 = row.try_get(3).unwrap_or(0);
            out.push(VectorRecord {
                key,
                data,
                metadata,
                updated_at,
            });
        }
        return Ok(out);
    }
    let rows = conn
        .query(
            "SELECT key, data::text, metadata, extract(epoch from updated_at)::bigint FROM storage.vectors WHERE bucket_name = $1 AND index_name = $2 ORDER BY key ASC",
            &[&index.bucket_name, &index.name],
        )
        .await
        .map_err(internal_error)?;
    let mut out = Vec::with_capacity(rows.len());
    for row in &rows {
        let key: String = row.try_get(0).unwrap_or_default();
        let raw_data: String = row.try_get(1).unwrap_or_default();
        let data = parse_vector_text(&raw_data).unwrap_or_default();
        let metadata: Option<Value> = row.try_get::<_, Option<Value>>(2).ok().flatten();
        let updated_at: i64 = row.try_get(3).unwrap_or(0);
        out.push(VectorRecord {
            key,
            data,
            metadata,
            updated_at,
        });
    }
    Ok(out)
}

fn shape_vector(record: &VectorRecord, return_data: bool, return_metadata: bool) -> Value {
    let mut object = serde_json::Map::new();
    object.insert("key".to_owned(), json!(record.key));
    if return_data {
        object.insert(
            "data".to_owned(),
            json!({
                "float32": record.data.iter().map(|value| json_number(*value)).collect::<Vec<_>>()
            }),
        );
    }
    if return_metadata {
        if let Some(metadata) = record.metadata.as_ref().filter(|value| !value.is_null()) {
            object.insert("metadata".to_owned(), metadata.clone());
        }
    }
    Value::Object(object)
}

struct PutVectorInput {
    key: String,
    data: Vec<f64>,
    metadata: Option<Value>,
}

async fn put_vectors(conn: &deadpool_postgres::Object, body: &Value) -> Result<Response, Response> {
    let items = body
        .get("vectors")
        .and_then(Value::as_array)
        .filter(|items| !items.is_empty() && items.len() <= MAX_BATCH_SIZE);
    let Some(items) = items else {
        return Err(bad_request(format!(
            "vectors must contain 1-{MAX_BATCH_SIZE} items"
        )));
    };
    let bucket = body
        .get("vectorBucketName")
        .and_then(Value::as_str)
        .unwrap_or("");
    let index_name = body.get("indexName").and_then(Value::as_str).unwrap_or("");
    let index = fetch_index(conn, bucket, index_name).await?;
    let mut normalized = Vec::with_capacity(items.len());
    for (position, item) in items.iter().enumerate() {
        let Some(key) = item.get("key").and_then(Value::as_str) else {
            return Err(bad_request(format!("vectors[{position}].key is invalid")));
        };
        if key.is_empty() || key.len() > 1024 {
            return Err(bad_request(format!("vectors[{position}].key is invalid")));
        }
        validate_metadata(item.get("metadata"))?;
        let data_value = item.get("data").cloned().unwrap_or(Value::Null);
        let data = validate_vector_data(
            &data_value,
            index.dimension,
            &format!("vectors[{position}].data"),
        )?;
        normalized.push(PutVectorInput {
            key: key.to_owned(),
            data,
            metadata: item
                .get("metadata")
                .filter(|value| !value.is_null())
                .cloned(),
        });
    }
    let unique: std::collections::BTreeSet<_> =
        normalized.iter().map(|item| item.key.clone()).collect();
    if unique.len() != normalized.len() {
        return Err(bad_request("vector keys must be unique within a batch"));
    }
    if !index.ann_ready || !index.index_id.as_deref().is_some_and(is_valid_index_id) {
        return Err(vector_error(
            StatusCode::SERVICE_UNAVAILABLE,
            "VectorIndexNotAnn",
            "Vector index has no pgvector ANN relation",
        ));
    }
    let index_id = index.index_id.clone().unwrap_or_default();
    let relation = vector_data_relation(&index_id);
    let max_vectors = (MAX_VECTOR_VALUES_PER_INDEX / index.dimension as i64).max(1);
    let tx = conn.transaction().await.map_err(internal_error)?;
    tx.query_opt(
        "SELECT 1 FROM storage.vector_indexes WHERE bucket_name = $1 AND name = $2 FOR UPDATE",
        &[&bucket, &index_name],
    )
    .await
    .map_err(internal_error)?;
    let count_sql = format!("SELECT count(*)::bigint FROM {relation}");
    let count: i64 = tx
        .query_one(count_sql.as_str(), &[])
        .await
        .map_err(internal_error)?
        .try_get(0)
        .unwrap_or(0);
    let keys: Vec<String> = normalized.iter().map(|item| item.key.clone()).collect();
    let placeholders = (1..=keys.len())
        .map(|position| format!("${position}"))
        .collect::<Vec<_>>()
        .join(", ");
    let existing_sql = format!("SELECT key FROM {relation} WHERE key IN ({placeholders})");
    let mut key_params: Vec<&(dyn tokio_postgres::types::ToSql + Sync)> = Vec::new();
    for key in &keys {
        key_params.push(key);
    }
    let existing = tx
        .query(existing_sql.as_str(), &key_params)
        .await
        .map_err(internal_error)?;
    let new_key_count = normalized.len() as i64 - existing.len() as i64;
    if count + new_key_count > max_vectors {
        return Err(vector_error(
            StatusCode::CONFLICT,
            "MaxVectorsExceededException",
            format!(
                "Vector index capacity exceeded: dimension {} supports at most {max_vectors} vectors",
                index.dimension
            ),
        ));
    }
    let upsert_sql = format!(
        "INSERT INTO {relation} (key, embedding, metadata, updated_at)
         VALUES ($1, $2::vector, $3::jsonb, now())
         ON CONFLICT (key) DO UPDATE
         SET embedding = EXCLUDED.embedding, metadata = EXCLUDED.metadata, updated_at = now()"
    );
    for item in &normalized {
        let literal = vector_literal(&item.data);
        tx.execute(upsert_sql.as_str(), &[&item.key, &literal, &item.metadata])
            .await
            .map_err(internal_error)?;
    }
    tx.commit().await.map_err(internal_error)?;
    Ok(StatusCode::OK.into_response())
}

async fn delete_vectors(
    conn: &deadpool_postgres::Object,
    body: &Value,
) -> Result<Response, Response> {
    let keys = validate_vector_keys(body.get("keys"))?;
    let bucket = body
        .get("vectorBucketName")
        .and_then(Value::as_str)
        .unwrap_or("");
    let index_name = body.get("indexName").and_then(Value::as_str).unwrap_or("");
    let index = fetch_index(conn, bucket, index_name).await?;
    if index.ann_ready && index.index_id.as_deref().is_some_and(is_valid_index_id) {
        let relation = vector_data_relation(index.index_id.as_deref().unwrap_or(""));
        let placeholders = (1..=keys.len())
            .map(|position| format!("${position}"))
            .collect::<Vec<_>>()
            .join(", ");
        let sql = format!("DELETE FROM {relation} WHERE key IN ({placeholders})");
        let mut params: Vec<&(dyn tokio_postgres::types::ToSql + Sync)> = Vec::new();
        for key in &keys {
            params.push(key);
        }
        conn.execute(sql.as_str(), &params)
            .await
            .map_err(internal_error)?;
    }
    let placeholders = (3..=(keys.len() + 2))
        .map(|position| format!("${position}"))
        .collect::<Vec<_>>()
        .join(", ");
    let legacy_sql = format!(
        "DELETE FROM storage.vectors WHERE bucket_name = $1 AND index_name = $2 AND key IN ({placeholders})"
    );
    let mut params: Vec<&(dyn tokio_postgres::types::ToSql + Sync)> =
        vec![&index.bucket_name, &index.name];
    for key in &keys {
        params.push(key);
    }
    conn.execute(legacy_sql.as_str(), &params)
        .await
        .map_err(internal_error)?;
    Ok(StatusCode::OK.into_response())
}

async fn get_vectors(conn: &deadpool_postgres::Object, body: &Value) -> Result<Response, Response> {
    let keys = validate_vector_keys(body.get("keys"))?;
    let bucket = body
        .get("vectorBucketName")
        .and_then(Value::as_str)
        .unwrap_or("");
    let index_name = body.get("indexName").and_then(Value::as_str).unwrap_or("");
    let index = fetch_index(conn, bucket, index_name).await?;
    let return_data = body
        .get("returnData")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let return_metadata = body
        .get("returnMetadata")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let order: std::collections::HashMap<&str, usize> = keys
        .iter()
        .enumerate()
        .map(|(position, key)| (key.as_str(), position))
        .collect();
    let wanted: std::collections::BTreeSet<&str> = keys.iter().map(String::as_str).collect();
    let mut vectors = load_vectors(conn, &index)
        .await?
        .into_iter()
        .filter(|record| wanted.contains(record.key.as_str()))
        .collect::<Vec<_>>();
    vectors.sort_by_key(|record| {
        order
            .get(record.key.as_str())
            .copied()
            .unwrap_or(usize::MAX)
    });
    Ok(Json(json!({
        "vectors": vectors
            .iter()
            .map(|record| shape_vector(record, return_data, return_metadata))
            .collect::<Vec<_>>()
    }))
    .into_response())
}

async fn list_vectors(
    conn: &deadpool_postgres::Object,
    body: &Value,
) -> Result<Response, Response> {
    let max_results = normalize_page_size(body, DEFAULT_VECTOR_PAGE_SIZE)?;
    let after = decode_next_token(body)?;
    let segment = normalize_segment(body)?;
    let bucket = body
        .get("vectorBucketName")
        .and_then(Value::as_str)
        .unwrap_or("");
    let index_name = body.get("indexName").and_then(Value::as_str).unwrap_or("");
    let index = fetch_index(conn, bucket, index_name).await?;
    let return_data = body
        .get("returnData")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let return_metadata = body
        .get("returnMetadata")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let mut vectors = load_vectors(conn, &index)
        .await?
        .into_iter()
        .filter(|record| {
            let Some((count, segment_index)) = segment else {
                return true;
            };
            stable_key_hash(&record.key) % count == segment_index
        })
        .filter(|record| {
            after
                .as_deref()
                .map_or(true, |after_key| record.key.as_str() > after_key)
        })
        .collect::<Vec<_>>();
    vectors.sort_by(|left, right| left.key.cmp(&right.key));
    let has_more = vectors.len() > max_results;
    vectors.truncate(max_results);
    let mut object = serde_json::Map::new();
    object.insert(
        "vectors".to_owned(),
        Value::Array(
            vectors
                .iter()
                .map(|record| shape_vector(record, return_data, return_metadata))
                .collect(),
        ),
    );
    if has_more {
        if let Some(last) = vectors.last() {
            object.insert("nextToken".to_owned(), json!(encode_next_token(&last.key)));
        }
    }
    Ok(Json(Value::Object(object)).into_response())
}

const EMBEDDING_PROVIDER_REQUIRED_MESSAGE: &str = "QueryVectors accepts a float32 queryVector and runs pgvector ANN. It does not embed text. Configure platform settings ai_api_base, ai_api_key, and ai_embedding_model, call POST /v1/embeddings, then pass the returned float32 vector. SupaCloud does not synthesize embeddings.";

async fn query_vectors(
    conn: &deadpool_postgres::Object,
    body: &Value,
) -> Result<Response, Response> {
    if body.get("queryText").is_some() || body.get("text").is_some() {
        return Err(vector_error(
            StatusCode::BAD_REQUEST,
            "EmbeddingProviderRequired",
            EMBEDDING_PROVIDER_REQUIRED_MESSAGE,
        ));
    }
    let bucket = body
        .get("vectorBucketName")
        .and_then(Value::as_str)
        .unwrap_or("");
    let index_name = body.get("indexName").and_then(Value::as_str).unwrap_or("");
    let index = fetch_index(conn, bucket, index_name).await?;
    let query_value = body.get("queryVector").cloned().unwrap_or(Value::Null);
    let query = validate_vector_data(&query_value, index.dimension, "queryVector")?;
    let filter_value = body.get("filter").filter(|value| !value.is_null());
    validate_filter(filter_value)?;
    let top_k = match body.get("topK") {
        None | Some(Value::Null) => 10i64,
        Some(value) => match value.as_i64() {
            Some(parsed) if (1..=100).contains(&parsed) => parsed,
            _ => return Err(bad_request("topK must be an integer between 1 and 100")),
        },
    };
    let non_filterable: std::collections::BTreeSet<String> = index
        .metadata_configuration
        .as_ref()
        .and_then(|config| config.get("nonFilterableMetadataKeys"))
        .and_then(Value::as_array)
        .map(|items| {
            items
                .iter()
                .filter_map(Value::as_str)
                .map(str::to_owned)
                .collect()
        })
        .unwrap_or_default();
    let mut filter_keys = std::collections::BTreeSet::new();
    collect_filter_keys(filter_value, &mut filter_keys);
    for key in filter_keys {
        if non_filterable.contains(&key) {
            return Err(bad_request(format!(
                "Metadata key '{key}' is configured as non-filterable"
            )));
        }
    }
    if !index.ann_ready || !index.index_id.as_deref().is_some_and(is_valid_index_id) {
        return Err(vector_error(
            StatusCode::CONFLICT,
            "VectorIndexNotAnn",
            "Vector index is not a pgvector ANN index. QueryVectors will not fall back to an exact scan.",
        ));
    }
    let (where_sql, filter_values) = match filter_value {
        Some(filter) => {
            let mut counter = 0usize;
            let compiled = validate_and_compile_filter(filter, &mut counter)?;
            (compiled.sql, compiled.values)
        }
        None => ("($1::jsonb IS NOT NULL)".to_owned(), json!({})),
    };
    let relation = vector_data_relation(index.index_id.as_deref().unwrap_or(""));
    let (select_distance, order_op) = match index.distance_metric.as_str() {
        "euclidean" => ("(embedding <-> $2::vector)", "<->"),
        "dotproduct" => ("(1 + (embedding <#> $2::vector))", "<#>"),
        _ => (
            "CASE WHEN (embedding <=> $2::vector) = 'NaN'::double precision THEN 1::double precision ELSE (embedding <=> $2::vector) END",
            "<=>",
        ),
    };
    let sql = format!(
        "SELECT key, metadata, {select_distance} AS distance FROM {relation} WHERE {where_sql} ORDER BY embedding {order_op} $2::vector LIMIT $3"
    );
    let literal = vector_literal(&query);
    let params: [&(dyn tokio_postgres::types::ToSql + Sync); 3] =
        [&filter_values, &literal, &top_k];
    let rows = conn
        .query(sql.as_str(), &params)
        .await
        .map_err(internal_error)?;
    let return_distance = body
        .get("returnDistance")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let return_metadata = body
        .get("returnMetadata")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let mut vectors = Vec::with_capacity(rows.len());
    for row in &rows {
        let key: String = row.try_get(0).unwrap_or_default();
        let metadata: Option<Value> = row.try_get::<_, Option<Value>>(1).ok().flatten();
        let distance: f64 = row.try_get(2).unwrap_or(0.0);
        let mut object = serde_json::Map::new();
        object.insert("key".to_owned(), json!(key));
        if return_distance {
            object.insert("distance".to_owned(), json_number(distance));
        }
        if return_metadata {
            if let Some(metadata) = metadata.filter(|value| !value.is_null()) {
                object.insert("metadata".to_owned(), metadata);
            }
        }
        vectors.push(Value::Object(object));
    }
    Ok(Json(json!({ "vectors": vectors })).into_response())
}

pub async fn legacy_vector_operation(
    State(state): State<Arc<DataGatewayState>>,
    Path((project_ref, operation)): Path<(String, String)>,
    headers: HeaderMap,
    body: Body,
) -> Response {
    if let Err(resp) = authorize_legacy_project(&state, &project_ref, &headers).await {
        return resp;
    }
    let bytes = match to_bytes(body, MAX_JSON_BODY_BYTES).await {
        Ok(bytes) => bytes,
        Err(_) => {
            return json_code_error(
                StatusCode::PAYLOAD_TOO_LARGE,
                "413",
                "Vector request body too large",
            )
        }
    };
    let payload: Value = if bytes.is_empty() {
        json!({})
    } else {
        match serde_json::from_slice(&bytes) {
            Ok(value) => value,
            Err(_) => return bad_request("Invalid JSON body"),
        }
    };
    let payload = if payload.is_object() {
        payload
    } else {
        json!({})
    };
    let mut conn = match tenant_conn(&state, &project_ref).await {
        Ok(conn) => conn,
        Err(resp) => return resp,
    };
    if let Err(resp) = ensure_registry(&conn).await {
        return resp;
    }
    let result = match operation.as_str() {
        "CreateVectorBucket" => create_vector_bucket(&conn, &payload).await,
        "DeleteVectorBucket" => delete_vector_bucket(&conn, &payload).await,
        "GetVectorBucket" => get_vector_bucket(&conn, &payload).await,
        "ListVectorBuckets" => list_vector_buckets(&conn, &payload).await,
        "CreateIndex" => create_vector_index(&conn, &payload).await,
        "DeleteIndex" => delete_vector_index(&mut conn, &payload).await,
        "GetIndex" => get_vector_index(&conn, &payload).await,
        "ListIndexes" => list_vector_indexes(&conn, &payload).await,
        "PutVectors" => put_vectors(&conn, &payload).await,
        "DeleteVectors" => delete_vectors(&conn, &payload).await,
        "GetVectors" => get_vectors(&conn, &payload).await,
        "ListVectors" => list_vectors(&conn, &payload).await,
        "QueryVectors" => query_vectors(&conn, &payload).await,
        other => Err(vector_error(
            StatusCode::NOT_FOUND,
            "ResourceNotFoundException",
            format!("Unknown vector operation '{other}'"),
        )),
    };
    match result {
        Ok(response) => response,
        Err(response) => response,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validates_resource_names_like_legacy_contract() {
        assert!(validate_resource_name(Some(&json!("vector-bucket.1")), "name").is_ok());
        assert!(validate_resource_name(Some(&json!("ab")), "name").is_err());
        assert!(validate_resource_name(Some(&json!("BadName")), "name").is_err());
        assert!(validate_resource_name(Some(&json!("-bad")), "name").is_err());
    }

    #[test]
    fn compiles_metadata_filters_without_embedding_keys_in_sql() {
        let filter = json!({
            "$and": [
                { "category": { "$in": ["a", "b"] } },
                { "score": { "$gte": 0.5 } },
                { "archived": { "$exists": false } }
            ]
        });
        let mut counter = 0usize;
        let compiled = validate_and_compile_filter(&filter, &mut counter).expect("filter compiles");
        assert!(compiled.sql.contains("jsonb_build_object"));
        assert!(!compiled.sql.contains("category"));
        assert_eq!(counter, 3);
    }

    #[test]
    fn formats_vector_literals_and_stable_keys() {
        assert_eq!(vector_literal(&[0.5, -1.0, 2.0]), "[0.5,-1,2]");
        assert_eq!(stable_key_hash("alpha"), stable_key_hash("alpha"));
        assert_ne!(stable_key_hash("alpha"), stable_key_hash("beta"));
    }
}

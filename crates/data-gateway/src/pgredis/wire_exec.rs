use super::*;
use bytes::Bytes;
use serde_json::{json, Value};
use std::time::Instant;

fn validate_cache_key(key: &str) -> Result<(), PgredisError> {
    if key.is_empty() || key.chars().count() > 512 {
        return Err(PgredisError::BadRequest("Invalid cache request".to_owned()));
    }
    Ok(())
}

fn serialize_checked_value(value: &Value, max_bytes: usize) -> Result<Bytes, PgredisError> {
    let vec = serde_json::to_vec(value)
        .map_err(|_| PgredisError::BadRequest("Cache value is missing or too large".to_owned()))?;
    if vec.len() > max_bytes {
        return Err(PgredisError::BadRequest(
            "Cache value is missing or too large".to_owned(),
        ));
    }
    Ok(Bytes::from(vec))
}

fn parse_optional_ttl(
    obj: &serde_json::Map<String, Value>,
    max_ttl_ms: u64,
) -> Result<Option<u64>, PgredisError> {
    match obj.get("ttlMs") {
        None | Some(Value::Null) => Ok(None),
        Some(v) => {
            let Some(n) = v.as_i64() else {
                return Err(PgredisError::BadRequest("Invalid cache request".to_owned()));
            };
            if n < 0 {
                return Err(PgredisError::BadRequest("Invalid cache request".to_owned()));
            }
            let ttl = n as u64;
            if ttl > max_ttl_ms {
                return Err(PgredisError::BadRequest(
                    "Cache TTL exceeds the configured maximum".to_owned(),
                ));
            }
            Ok(Some(ttl))
        }
    }
}

fn wrap_single_value_json(raw: Option<Bytes>) -> Bytes {
    match raw {
        None => Bytes::from_static(b"{\"value\":null}"),
        Some(b) => {
            let mut buf = Vec::with_capacity(b.len() + 11);
            buf.extend_from_slice(b"{\"value\":");
            buf.extend_from_slice(&b);
            buf.push(b'}');
            Bytes::from(buf)
        }
    }
}

fn wrap_batch_values_json(items: Vec<Option<Bytes>>) -> Bytes {
    let extra: usize = items
        .iter()
        .map(|x| x.as_ref().map_or(5, |b| b.len() + 1))
        .sum();
    let mut buf = Vec::with_capacity(extra + 14);
    buf.extend_from_slice(b"{\"values\":[");
    for (idx, item) in items.into_iter().enumerate() {
        if idx > 0 {
            buf.push(b',');
        }
        match item {
            Some(b) => buf.extend_from_slice(&b),
            None => buf.extend_from_slice(b"null"),
        }
    }
    buf.extend_from_slice(b"]}");
    Bytes::from(buf)
}

pub async fn execute_cache_payload(
    registry: &TenantCacheRegistry,
    project_ref: &str,
    body: &Value,
    allow_flush: bool,
) -> Result<Bytes, PgredisError> {
    let Some(obj) = body.as_object() else {
        return Err(PgredisError::BadRequest("Invalid cache request".to_owned()));
    };
    let Some(op) = obj.get("op").and_then(Value::as_str) else {
        return Err(PgredisError::BadRequest("Invalid cache request".to_owned()));
    };

    if op == "flush" {
        if !allow_flush {
            return Err(PgredisError::BadRequest("Invalid cache request".to_owned()));
        }
        let confirm = obj
            .get("confirmProjectRef")
            .and_then(Value::as_str)
            .unwrap_or("");
        if confirm != project_ref {
            return Err(PgredisError::BadRequest(
                "Project cache flush confirmation does not match".to_owned(),
            ));
        }
        let lease = registry.acquire(project_ref).await?;
        let deleted = lease.kv_flush().await?;
        return Ok(Bytes::from(json!({ "deleted": deleted }).to_string()));
    }

    let lease = registry.acquire(project_ref).await?;
    let started = Instant::now();
    let outcome: Result<Bytes, PgredisError> =
        async {
            match op {
                "get" => {
                    let key = obj.get("key").and_then(Value::as_str).ok_or_else(|| {
                        PgredisError::BadRequest("Invalid cache request".to_owned())
                    })?;
                    validate_cache_key(key)?;
                    Ok(wrap_single_value_json(lease.kv_get(key).await?))
                }
                "delete" => {
                    let key = obj.get("key").and_then(Value::as_str).ok_or_else(|| {
                        PgredisError::BadRequest("Invalid cache request".to_owned())
                    })?;
                    validate_cache_key(key)?;
                    let deleted = lease.kv_delete(key).await?;
                    Ok(Bytes::from(json!({ "deleted": deleted }).to_string()))
                }
                "ttl" => {
                    let key = obj.get("key").and_then(Value::as_str).ok_or_else(|| {
                        PgredisError::BadRequest("Invalid cache request".to_owned())
                    })?;
                    validate_cache_key(key)?;
                    let ttl_ms = lease.kv_ttl(key).await?;
                    Ok(Bytes::from(json!({ "ttlMs": ttl_ms }).to_string()))
                }
                "getdel" => {
                    let key = obj.get("key").and_then(Value::as_str).ok_or_else(|| {
                        PgredisError::BadRequest("Invalid cache request".to_owned())
                    })?;
                    validate_cache_key(key)?;
                    Ok(wrap_single_value_json(lease.kv_getdel(key).await?))
                }
                "set" => {
                    let key = obj.get("key").and_then(Value::as_str).ok_or_else(|| {
                        PgredisError::BadRequest("Invalid cache request".to_owned())
                    })?;
                    validate_cache_key(key)?;
                    let val = obj.get("value").ok_or_else(|| {
                        PgredisError::BadRequest("Cache value is missing or too large".to_owned())
                    })?;
                    let raw = serialize_checked_value(val, registry.config.max_value_bytes)?;
                    let ttl_ms = parse_optional_ttl(obj, registry.config.max_ttl_ms)?;
                    let written = lease.kv_set(key, raw, ttl_ms).await?;
                    Ok(Bytes::from(json!({ "written": written }).to_string()))
                }
                "getset" => {
                    let key = obj.get("key").and_then(Value::as_str).ok_or_else(|| {
                        PgredisError::BadRequest("Invalid cache request".to_owned())
                    })?;
                    validate_cache_key(key)?;
                    let val = obj.get("value").ok_or_else(|| {
                        PgredisError::BadRequest("Cache value is missing or too large".to_owned())
                    })?;
                    let raw = serialize_checked_value(val, registry.config.max_value_bytes)?;
                    Ok(wrap_single_value_json(lease.kv_getset(key, raw).await?))
                }
                "mget" => {
                    let arr = obj.get("keys").and_then(Value::as_array).ok_or_else(|| {
                        PgredisError::BadRequest("Invalid cache request".to_owned())
                    })?;
                    if arr.is_empty() || arr.len() > 512 {
                        return Err(PgredisError::BadRequest("Invalid cache request".to_owned()));
                    }
                    if arr.len() > registry.config.max_keys_per_request {
                        return Err(PgredisError::BadRequest(
                            "Cache batch exceeds the configured key limit".to_owned(),
                        ));
                    }
                    let mut keys = Vec::with_capacity(arr.len());
                    for item in arr {
                        let k = item.as_str().ok_or_else(|| {
                            PgredisError::BadRequest("Invalid cache request".to_owned())
                        })?;
                        validate_cache_key(k)?;
                        keys.push(k.to_owned());
                    }
                    Ok(wrap_batch_values_json(lease.kv_mget(&keys).await?))
                }
                "mset" => {
                    let arr = obj
                        .get("entries")
                        .and_then(Value::as_array)
                        .ok_or_else(|| {
                            PgredisError::BadRequest("Invalid cache request".to_owned())
                        })?;
                    if arr.is_empty() || arr.len() > 512 {
                        return Err(PgredisError::BadRequest("Invalid cache request".to_owned()));
                    }
                    if arr.len() > registry.config.max_keys_per_request {
                        return Err(PgredisError::BadRequest(
                            "Cache batch exceeds the configured key limit".to_owned(),
                        ));
                    }
                    let ttl_ms = parse_optional_ttl(obj, registry.config.max_ttl_ms)?;
                    let mut pairs = Vec::with_capacity(arr.len());
                    for item in arr {
                        let entry_obj = item.as_object().ok_or_else(|| {
                            PgredisError::BadRequest("Invalid cache request".to_owned())
                        })?;
                        let k = entry_obj
                            .get("key")
                            .and_then(Value::as_str)
                            .ok_or_else(|| {
                                PgredisError::BadRequest("Invalid cache request".to_owned())
                            })?;
                        validate_cache_key(k)?;
                        let v = entry_obj.get("value").ok_or_else(|| {
                            PgredisError::BadRequest(
                                "Cache value is missing or too large".to_owned(),
                            )
                        })?;
                        let raw = serialize_checked_value(v, registry.config.max_value_bytes)?;
                        pairs.push((k.to_owned(), raw));
                    }
                    let written = lease.kv_mset(&pairs, ttl_ms).await?;
                    Ok(Bytes::from(json!({ "written": written }).to_string()))
                }
                _ => Err(PgredisError::BadRequest("Invalid cache request".to_owned())),
            }
        }
        .await;

    let elapsed_ms = started.elapsed().as_secs_f64() * 1_000.0;
    registry
        .metrics
        .record_cache_op(op, if outcome.is_ok() { "ok" } else { "error" }, elapsed_ms);
    outcome
}

fn req_bounded_i64(
    obj: &serde_json::Map<String, Value>,
    field: &str,
    min: i64,
    max: i64,
) -> Result<i64, PgredisError> {
    let n = obj
        .get(field)
        .and_then(Value::as_i64)
        .ok_or_else(|| PgredisError::BadRequest("Invalid cache request".to_owned()))?;
    if n < min || n > max {
        return Err(PgredisError::BadRequest("Invalid cache request".to_owned()));
    }
    Ok(n)
}

fn opt_bounded_i64(
    obj: &serde_json::Map<String, Value>,
    field: &str,
    min: i64,
    max: i64,
    default_val: i64,
) -> Result<i64, PgredisError> {
    match obj.get(field) {
        None | Some(Value::Null) => Ok(default_val),
        Some(v) => {
            let n = v
                .as_i64()
                .ok_or_else(|| PgredisError::BadRequest("Invalid cache request".to_owned()))?;
            if n < min || n > max {
                return Err(PgredisError::BadRequest("Invalid cache request".to_owned()));
            }
            Ok(n)
        }
    }
}

pub async fn execute_ratelimit_payload(
    registry: &TenantCacheRegistry,
    project_ref: &str,
    body: &Value,
) -> Result<Value, PgredisError> {
    let Some(obj) = body.as_object() else {
        return Err(PgredisError::BadRequest("Invalid cache request".to_owned()));
    };
    let Some(op) = obj.get("op").and_then(Value::as_str) else {
        return Err(PgredisError::BadRequest("Invalid cache request".to_owned()));
    };
    let key = obj
        .get("key")
        .and_then(Value::as_str)
        .ok_or_else(|| PgredisError::BadRequest("Invalid cache request".to_owned()))?;
    validate_cache_key(key)?;
    let lease = registry.acquire(project_ref).await?;

    match op {
        "fixed_window_hit" => {
            let limit = req_bounded_i64(obj, "limit", 1, 1_000_000)?;
            let window_ms = req_bounded_i64(obj, "windowMs", 100, 86_400_000 * 30)?;
            let cost = opt_bounded_i64(obj, "cost", 1, 10_000, 1)?;
            serde_json::to_value(lease.rl_fixed_hit(key, limit, window_ms, cost).await?)
                .map_err(|e| PgredisError::Unavailable(e.to_string()))
        }
        "fixed_window_get" => {
            let limit = req_bounded_i64(obj, "limit", 1, 1_000_000)?;
            let window_ms = req_bounded_i64(obj, "windowMs", 100, 86_400_000 * 30)?;
            Ok(json!({ "result": lease.rl_fixed_get(key, limit, window_ms).await? }))
        }
        "fixed_window_block" => {
            let limit = req_bounded_i64(obj, "limit", 1, 1_000_000)?;
            let _window_ms = req_bounded_i64(obj, "windowMs", 100, 86_400_000 * 30)?;
            let block_ms = req_bounded_i64(obj, "blockMs", 100, 86_400_000 * 30)?;
            let count = match obj.get("count") {
                None | Some(Value::Null) => None,
                Some(v) => {
                    let c = v.as_i64().ok_or_else(|| {
                        PgredisError::BadRequest("Invalid cache request".to_owned())
                    })?;
                    if c < 0 {
                        return Err(PgredisError::BadRequest("Invalid cache request".to_owned()));
                    }
                    Some(c)
                }
            };
            serde_json::to_value(lease.rl_fixed_block(key, limit, block_ms, count).await?)
                .map_err(|e| PgredisError::Unavailable(e.to_string()))
        }
        "fixed_window_reward" => {
            let limit = req_bounded_i64(obj, "limit", 1, 1_000_000)?;
            let window_ms = req_bounded_i64(obj, "windowMs", 100, 86_400_000 * 30)?;
            let cost = opt_bounded_i64(obj, "cost", 1, 10_000, 1)?;
            Ok(json!({ "result": lease.rl_fixed_reward(key, limit, window_ms, cost).await? }))
        }
        "fixed_window_delete" => Ok(json!({ "deleted": lease.rl_fixed_delete(key).await? })),
        "sliding_window_hit" => {
            let limit = req_bounded_i64(obj, "limit", 1, 1_000_000)?;
            let window_ms = req_bounded_i64(obj, "windowMs", 100, 86_400_000 * 30)?;
            let cost = opt_bounded_i64(obj, "cost", 1, 10_000, 1)?;
            serde_json::to_value(lease.rl_sliding_hit(key, limit, window_ms, cost).await?)
                .map_err(|e| PgredisError::Unavailable(e.to_string()))
        }
        "token_bucket_consume" => {
            let capacity = req_bounded_i64(obj, "capacity", 1, 1_000_000)?;
            let refill_tokens = req_bounded_i64(obj, "refillTokens", 1, 1_000_000)?;
            let refill_interval_ms = req_bounded_i64(obj, "refillIntervalMs", 100, 86_400_000)?;
            let cost = opt_bounded_i64(obj, "cost", 1, 10_000, 1)?;
            serde_json::to_value(
                lease
                    .rl_token_bucket(key, capacity, refill_tokens, refill_interval_ms, cost)
                    .await?,
            )
            .map_err(|e| PgredisError::Unavailable(e.to_string()))
        }
        "counter_get" => Ok(json!({ "value": lease.rl_counter_get(key).await? })),
        "counter_delete" => Ok(json!({ "deleted": lease.rl_counter_delete(key).await? })),
        "counter_set" => {
            let val = obj
                .get("value")
                .and_then(|v| v.as_i64().or_else(|| v.as_f64().map(|f| f as i64)))
                .ok_or_else(|| PgredisError::BadRequest("Invalid cache request".to_owned()))?;
            let ttl_ms =
                match obj.get("ttlMs") {
                    None | Some(Value::Null) => None,
                    Some(v) => Some(v.as_i64().filter(|n| *n >= 0).ok_or_else(|| {
                        PgredisError::BadRequest("Invalid cache request".to_owned())
                    })?),
                };
            Ok(json!({ "value": lease.rl_counter_set(key, val, ttl_ms).await? }))
        }
        "counter_incr" | "counter_decr" => {
            let amount = opt_bounded_i64(obj, "amount", 1, 1_000_000, 1)?;
            let signed = if op == "counter_decr" {
                -amount
            } else {
                amount
            };
            let ttl_ms =
                match obj.get("ttlMs") {
                    None | Some(Value::Null) => None,
                    Some(v) => Some(v.as_i64().filter(|n| *n >= 0).ok_or_else(|| {
                        PgredisError::BadRequest("Invalid cache request".to_owned())
                    })?),
                };
            Ok(json!({ "value": lease.rl_counter_incr(key, signed, ttl_ms).await? }))
        }
        _ => Err(PgredisError::BadRequest("Invalid cache request".to_owned())),
    }
}

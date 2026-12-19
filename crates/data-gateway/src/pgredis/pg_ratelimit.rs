use super::*;
use crate::capability::{format_iso8601_utc_ms, system_time_to_ms};
use crate::gateway::{current_epoch_ms, BoxFuture};
use crate::locks::{
    execute_sql_idempotency_begin, execute_sql_idempotency_complete, execute_sql_idempotency_fail,
    execute_sql_lock_acquire, execute_sql_lock_release, execute_sql_lock_renew, AcquireLockResult,
    IdempotencyBeginResult, IdempotencyCompleteResult, IdempotencyFailResult, LockError,
    ReleaseLockResult,
};
use serde_json::Value;
use std::collections::BTreeMap;
use std::time::SystemTime;

impl TenantPostgresBackend {
    pub(super) fn impl_rl_fixed_hit<'a>(
        &'a self,
        key: &'a str,
        limit: i64,
        window_ms: i64,
        cost: i64,
    ) -> BoxFuture<'a, Result<FixedWindowResult, PgredisError>> {
        Box::pin(async move {
            self.ensure_fixed_schema().await?;
            let _permit = self.acquire_budget().await?;
            let client = self.get_client().await?;
            let now_ms = current_epoch_ms() as i64;
            if let Some(blocked) = self.get_active_block(&client, key, limit, now_ms).await? {
                return Ok(blocked);
            }
            let window_start = (now_ms / window_ms) * window_ms;
            let reset_at_ms = window_start + window_ms;
            let rows = client
                .query(
                    &format!(
                        "INSERT INTO {PGREDIS_FIXED_TABLE} (namespace, key, window_start, count, expires_at, updated_at)
                         VALUES ($1, $2, $3, $4, NOW() + ($5::bigint * INTERVAL '1 millisecond'), NOW())
                         ON CONFLICT (namespace, key, window_start) DO UPDATE
                         SET count = {PGREDIS_FIXED_TABLE}.count + EXCLUDED.count,
                             expires_at = GREATEST({PGREDIS_FIXED_TABLE}.expires_at, EXCLUDED.expires_at),
                             updated_at = NOW()
                         RETURNING count"
                    ),
                    &[&PGREDIS_NAMESPACE, &key, &window_start, &cost, &window_ms],
                )
                .await
                .map_err(|e| PgredisError::Unavailable(e.to_string()))?;
            let count: i64 = rows.first().map(|r| r.get(0)).unwrap_or(cost);
            let allowed = count <= limit;
            Ok(FixedWindowResult {
                allowed,
                limit,
                count,
                remaining: (limit - count).max(0),
                reset_at: format_iso8601_utc_ms(reset_at_ms.max(0) as u64),
                retry_after_ms: if allowed {
                    0
                } else {
                    (reset_at_ms - now_ms).max(0)
                },
            })
        })
    }

    pub(super) fn impl_rl_fixed_get<'a>(
        &'a self,
        key: &'a str,
        limit: i64,
        window_ms: i64,
    ) -> BoxFuture<'a, Result<Option<FixedWindowResult>, PgredisError>> {
        Box::pin(async move {
            self.ensure_fixed_schema().await?;
            let _permit = self.acquire_budget().await?;
            let client = self.get_client().await?;
            let now_ms = current_epoch_ms() as i64;
            if let Some(blocked) = self.get_active_block(&client, key, limit, now_ms).await? {
                return Ok(Some(blocked));
            }
            let window_start = (now_ms / window_ms) * window_ms;
            let rows = client
                .query(
                    &format!(
                        "SELECT count, expires_at FROM {PGREDIS_FIXED_TABLE}
                         WHERE namespace = $1 AND key = $2 AND window_start = $3 AND expires_at > NOW()
                         LIMIT 1"
                    ),
                    &[&PGREDIS_NAMESPACE, &key, &window_start],
                )
                .await
                .map_err(|e| PgredisError::Unavailable(e.to_string()))?;
            let Some(row) = rows.first() else {
                return Ok(None);
            };
            let count: i64 = row.get(0);
            let exp: SystemTime = row.get(1);
            let reset_at_ms = system_time_to_ms(exp) as i64;
            let allowed = count <= limit;
            Ok(Some(FixedWindowResult {
                allowed,
                limit,
                count,
                remaining: (limit - count).max(0),
                reset_at: format_iso8601_utc_ms(reset_at_ms.max(0) as u64),
                retry_after_ms: if allowed {
                    0
                } else {
                    (reset_at_ms - now_ms).max(0)
                },
            }))
        })
    }

    pub(super) fn impl_rl_fixed_block<'a>(
        &'a self,
        key: &'a str,
        limit: i64,
        block_ms: i64,
        count: Option<i64>,
    ) -> BoxFuture<'a, Result<FixedWindowResult, PgredisError>> {
        Box::pin(async move {
            self.ensure_fixed_schema().await?;
            let _permit = self.acquire_budget().await?;
            let client = self.get_client().await?;
            let now_ms = current_epoch_ms() as i64;
            let eff_count = count.unwrap_or_else(|| (limit + 1).max(1));
            let rows = client
                .query(
                    &format!(
                        "INSERT INTO {PGREDIS_FIXED_TABLE} (namespace, key, window_start, count, expires_at, updated_at)
                         VALUES ($1, $2, $3, $4, NOW() + ($5::bigint * INTERVAL '1 millisecond'), NOW())
                         ON CONFLICT (namespace, key, window_start) DO UPDATE
                         SET count = GREATEST({PGREDIS_FIXED_TABLE}.count, EXCLUDED.count),
                             expires_at = GREATEST({PGREDIS_FIXED_TABLE}.expires_at, EXCLUDED.expires_at),
                             updated_at = NOW()
                         RETURNING count, expires_at"
                    ),
                    &[
                        &PGREDIS_NAMESPACE,
                        &key,
                        &BLOCK_WINDOW_START,
                        &eff_count,
                        &block_ms,
                    ],
                )
                .await
                .map_err(|e| PgredisError::Unavailable(e.to_string()))?;
            let (final_count, reset_at_ms) = if let Some(r) = rows.first() {
                (
                    r.get::<_, i64>(0),
                    system_time_to_ms(r.get::<_, SystemTime>(1)) as i64,
                )
            } else {
                (eff_count, now_ms + block_ms)
            };
            let allowed = final_count <= limit;
            Ok(FixedWindowResult {
                allowed,
                limit,
                count: final_count,
                remaining: (limit - final_count).max(0),
                reset_at: format_iso8601_utc_ms(reset_at_ms.max(0) as u64),
                retry_after_ms: if allowed {
                    0
                } else {
                    (reset_at_ms - now_ms).max(0)
                },
            })
        })
    }

    pub(super) fn impl_rl_fixed_reward<'a>(
        &'a self,
        key: &'a str,
        limit: i64,
        window_ms: i64,
        cost: i64,
    ) -> BoxFuture<'a, Result<Option<FixedWindowResult>, PgredisError>> {
        Box::pin(async move {
            self.ensure_fixed_schema().await?;
            let _permit = self.acquire_budget().await?;
            let client = self.get_client().await?;
            let now_ms = current_epoch_ms() as i64;
            let window_start = (now_ms / window_ms) * window_ms;
            let sql = format!(
                "UPDATE {PGREDIS_FIXED_TABLE}
                 SET count = GREATEST(count - $4, 0), updated_at = NOW()
                 WHERE namespace = $1 AND key = $2 AND window_start = $3 AND expires_at > NOW()
                 RETURNING count, expires_at"
            );
            let block_rows = client
                .query(
                    &sql,
                    &[&PGREDIS_NAMESPACE, &key, &BLOCK_WINDOW_START, &cost],
                )
                .await
                .map_err(|e| PgredisError::Unavailable(e.to_string()))?;
            let target_row = if let Some(r) = block_rows.into_iter().next() {
                Some(r)
            } else {
                client
                    .query(&sql, &[&PGREDIS_NAMESPACE, &key, &window_start, &cost])
                    .await
                    .map_err(|e| PgredisError::Unavailable(e.to_string()))?
                    .into_iter()
                    .next()
            };
            let Some(row) = target_row else {
                return Ok(None);
            };
            let count: i64 = row.get(0);
            let reset_at_ms = system_time_to_ms(row.get::<_, SystemTime>(1)) as i64;
            let allowed = count <= limit;
            Ok(Some(FixedWindowResult {
                allowed,
                limit,
                count,
                remaining: (limit - count).max(0),
                reset_at: format_iso8601_utc_ms(reset_at_ms.max(0) as u64),
                retry_after_ms: if allowed {
                    0
                } else {
                    (reset_at_ms - now_ms).max(0)
                },
            }))
        })
    }

    pub(super) fn impl_rl_fixed_delete<'a>(
        &'a self,
        key: &'a str,
    ) -> BoxFuture<'a, Result<bool, PgredisError>> {
        Box::pin(async move {
            self.ensure_fixed_schema().await?;
            let _permit = self.acquire_budget().await?;
            let client = self.get_client().await?;
            let rows = client
                .query(
                    &format!(
                        "DELETE FROM {PGREDIS_FIXED_TABLE} WHERE namespace = $1 AND key = $2 RETURNING key"
                    ),
                    &[&PGREDIS_NAMESPACE, &key],
                )
                .await
                .map_err(|e| PgredisError::Unavailable(e.to_string()))?;
            Ok(!rows.is_empty())
        })
    }

    pub(super) fn impl_rl_sliding_hit<'a>(
        &'a self,
        key: &'a str,
        limit: i64,
        window_ms: i64,
        cost: i64,
    ) -> BoxFuture<'a, Result<FixedWindowResult, PgredisError>> {
        Box::pin(async move {
            self.ensure_sliding_schema().await?;
            let _permit = self.acquire_budget().await?;
            let client = self.get_client().await?;
            let now_ms = current_epoch_ms() as i64;
            let bucket_start = (now_ms / SLIDING_PRECISION_MS) * SLIDING_PRECISION_MS;
            let window_start = now_ms - window_ms;
            let rows = client
                .query(
                    &format!(
                        "WITH upserted AS (
                           INSERT INTO {PGREDIS_SLIDING_TABLE} (namespace, key, bucket_start, count, expires_at, updated_at)
                           VALUES ($1, $2, $3, $4, NOW() + ($5::bigint * INTERVAL '1 millisecond'), NOW())
                           ON CONFLICT (namespace, key, bucket_start) DO UPDATE
                           SET count = {PGREDIS_SLIDING_TABLE}.count + EXCLUDED.count,
                               expires_at = GREATEST({PGREDIS_SLIDING_TABLE}.expires_at, EXCLUDED.expires_at),
                               updated_at = NOW()
                         )
                         SELECT COALESCE(SUM(count), 0)::bigint + $4::bigint - COALESCE(
                           (SELECT count FROM {PGREDIS_SLIDING_TABLE} WHERE namespace = $1 AND key = $2 AND bucket_start = $3), 0
                         ) + COALESCE(
                           (SELECT count FROM {PGREDIS_SLIDING_TABLE} WHERE namespace = $1 AND key = $2 AND bucket_start = $3), 0
                         ) AS count
                         FROM {PGREDIS_SLIDING_TABLE}
                         WHERE namespace = $1 AND key = $2 AND bucket_start > $6"
                    ),
                    &[
                        &PGREDIS_NAMESPACE,
                        &key,
                        &bucket_start,
                        &cost,
                        &window_ms,
                        &window_start,
                    ],
                )
                .await
                .map_err(|e| PgredisError::Unavailable(e.to_string()))?;
            // Note: in PG CTEs, the outer SELECT sees the table snapshot before `upserted`,
            // so adding `$4` (`cost`) gives the exact post-upsert sliding sum!
            let base_sum: i64 = rows.first().map(|r| r.get(0)).unwrap_or(cost);
            let allowed = base_sum <= limit;
            Ok(FixedWindowResult {
                allowed,
                limit,
                count: base_sum,
                remaining: (limit - base_sum).max(0),
                reset_at: format_iso8601_utc_ms((bucket_start + window_ms).max(0) as u64),
                retry_after_ms: if allowed { 0 } else { SLIDING_PRECISION_MS },
            })
        })
    }

    pub(super) fn impl_rl_token_bucket<'a>(
        &'a self,
        key: &'a str,
        capacity: i64,
        refill_tokens: i64,
        refill_interval_ms: i64,
        cost: i64,
    ) -> BoxFuture<'a, Result<TokenBucketResult, PgredisError>> {
        Box::pin(async move {
            self.ensure_bucket_schema().await?;
            let _permit = self.acquire_budget().await?;
            let client = self.get_client().await?;
            let now_ms = current_epoch_ms() as i64;
            let cap_f64 = capacity as f64;
            let refill_tokens_f64 = refill_tokens as f64;
            let refill_interval_f64 = refill_interval_ms as f64;
            let cost_f64 = cost as f64;
            let rows = client
                .query(
                    &format!(
                        "WITH prev AS (
                           SELECT tokens, last_refill_ms
                           FROM {PGREDIS_BUCKET_TABLE}
                           WHERE namespace = $1 AND key = $2
                           FOR UPDATE
                         ), upserted AS (
                           INSERT INTO {PGREDIS_BUCKET_TABLE} (namespace, key, tokens, last_refill_ms, updated_at)
                           VALUES (
                             $1,
                             $2,
                             CASE WHEN $3::float8 >= $7::float8 THEN $3::float8 - $7::float8 ELSE $3::float8 END,
                             $4::bigint,
                             NOW()
                           )
                           ON CONFLICT (namespace, key) DO UPDATE
                           SET tokens = CASE
                                 WHEN LEAST($3::float8, {PGREDIS_BUCKET_TABLE}.tokens + GREATEST(0, $4::bigint - {PGREDIS_BUCKET_TABLE}.last_refill_ms)::float8 / $5::float8 * $6::float8) >= $7::float8
                                 THEN LEAST($3::float8, {PGREDIS_BUCKET_TABLE}.tokens + GREATEST(0, $4::bigint - {PGREDIS_BUCKET_TABLE}.last_refill_ms)::float8 / $5::float8 * $6::float8) - $7::float8
                                 ELSE LEAST($3::float8, {PGREDIS_BUCKET_TABLE}.tokens + GREATEST(0, $4::bigint - {PGREDIS_BUCKET_TABLE}.last_refill_ms)::float8 / $5::float8 * $6::float8)
                               END,
                               last_refill_ms = $4::bigint,
                               updated_at = NOW()
                           RETURNING tokens
                         )
                         SELECT
                           upserted.tokens,
                           COALESCE(
                             (SELECT LEAST($3::float8, prev.tokens + GREATEST(0, $4::bigint - prev.last_refill_ms)::float8 / $5::float8 * $6::float8) FROM prev),
                             $3::float8
                           ) AS available
                         FROM upserted"
                    ),
                    &[
                        &PGREDIS_NAMESPACE,
                        &key,
                        &cap_f64,
                        &now_ms,
                        &refill_interval_f64,
                        &refill_tokens_f64,
                        &cost_f64,
                    ],
                )
                .await
                .map_err(|e| PgredisError::Unavailable(e.to_string()))?;
            let (tokens, available): (f64, f64) = rows
                .first()
                .map(|r| (r.get(0), r.get(1)))
                .unwrap_or((cap_f64, cap_f64));
            let allowed = available + 1e-9 >= cost_f64;
            let retry_after_ms = if allowed {
                0
            } else {
                (((cost_f64 - available).max(0.0) / refill_tokens_f64) * refill_interval_f64).ceil()
                    as i64
            };
            Ok(TokenBucketResult {
                allowed,
                capacity,
                tokens,
                remaining: tokens.floor().max(0.0) as i64,
                retry_after_ms,
            })
        })
    }

    pub(super) fn impl_rl_counter_get<'a>(
        &'a self,
        key: &'a str,
    ) -> BoxFuture<'a, Result<Option<i64>, PgredisError>> {
        Box::pin(async move {
            self.ensure_counter_schema().await?;
            let _permit = self.acquire_budget().await?;
            let client = self.get_client().await?;
            let rows = client
                .query(
                    &format!(
                        "SELECT value FROM {PGREDIS_COUNTER_TABLE}
                         WHERE namespace = $1 AND key = $2
                           AND (expires_at IS NULL OR expires_at > NOW())
                         LIMIT 1"
                    ),
                    &[&PGREDIS_NAMESPACE, &key],
                )
                .await
                .map_err(|e| PgredisError::Unavailable(e.to_string()))?;
            Ok(rows.first().map(|r| r.get(0)))
        })
    }

    pub(super) fn impl_rl_counter_set<'a>(
        &'a self,
        key: &'a str,
        value: i64,
        ttl_ms: Option<i64>,
    ) -> BoxFuture<'a, Result<i64, PgredisError>> {
        Box::pin(async move {
            self.ensure_counter_schema().await?;
            let _permit = self.acquire_budget().await?;
            let client = self.get_client().await?;
            let rows = client
                .query(
                    &format!(
                        "INSERT INTO {PGREDIS_COUNTER_TABLE} (namespace, key, value, expires_at, updated_at)
                         VALUES (
                           $1, $2, $3,
                           CASE WHEN $4::bigint IS NULL THEN NULL ELSE NOW() + ($4::bigint * INTERVAL '1 millisecond') END,
                           NOW()
                         )
                         ON CONFLICT (namespace, key) DO UPDATE
                         SET value = EXCLUDED.value,
                             expires_at = EXCLUDED.expires_at,
                             updated_at = NOW()
                         RETURNING value"
                    ),
                    &[&PGREDIS_NAMESPACE, &key, &value, &ttl_ms],
                )
                .await
                .map_err(|e| PgredisError::Unavailable(e.to_string()))?;
            Ok(rows.first().map(|r| r.get(0)).unwrap_or(value))
        })
    }

    pub(super) fn impl_rl_counter_incr<'a>(
        &'a self,
        key: &'a str,
        amount: i64,
        ttl_ms: Option<i64>,
    ) -> BoxFuture<'a, Result<i64, PgredisError>> {
        Box::pin(async move {
            self.ensure_counter_schema().await?;
            let _permit = self.acquire_budget().await?;
            let client = self.get_client().await?;
            let rows = client
                .query(
                    &format!(
                        "INSERT INTO {PGREDIS_COUNTER_TABLE} (namespace, key, value, expires_at, updated_at)
                         VALUES (
                           $1, $2, $3,
                           CASE WHEN $4::bigint IS NULL THEN NULL ELSE NOW() + ($4::bigint * INTERVAL '1 millisecond') END,
                           NOW()
                         )
                         ON CONFLICT (namespace, key) DO UPDATE
                         SET value = CASE
                               WHEN {PGREDIS_COUNTER_TABLE}.expires_at IS NOT NULL AND {PGREDIS_COUNTER_TABLE}.expires_at <= NOW()
                                 THEN EXCLUDED.value
                               ELSE {PGREDIS_COUNTER_TABLE}.value + EXCLUDED.value
                             END,
                             expires_at = COALESCE(EXCLUDED.expires_at, {PGREDIS_COUNTER_TABLE}.expires_at),
                             updated_at = NOW()
                         RETURNING value"
                    ),
                    &[&PGREDIS_NAMESPACE, &key, &amount, &ttl_ms],
                )
                .await
                .map_err(|e| PgredisError::Unavailable(e.to_string()))?;
            Ok(rows.first().map(|r| r.get(0)).unwrap_or(amount))
        })
    }

    pub(super) fn impl_rl_counter_delete<'a>(
        &'a self,
        key: &'a str,
    ) -> BoxFuture<'a, Result<bool, PgredisError>> {
        Box::pin(async move {
            self.ensure_counter_schema().await?;
            let _permit = self.acquire_budget().await?;
            let client = self.get_client().await?;
            let rows = client
                .query(
                    &format!(
                        "DELETE FROM {PGREDIS_COUNTER_TABLE} WHERE namespace = $1 AND key = $2 RETURNING key"
                    ),
                    &[&PGREDIS_NAMESPACE, &key],
                )
                .await
                .map_err(|e| PgredisError::Unavailable(e.to_string()))?;
            Ok(!rows.is_empty())
        })
    }

    pub(super) fn impl_locks_acquire<'a>(
        &'a self,
        project_ref: &'a str,
        key: &'a str,
        owner: &'a str,
        now_ms: u64,
        expires_at_ms: u64,
    ) -> BoxFuture<'a, Option<Result<AcquireLockResult, LockError>>> {
        Box::pin(async move {
            if let Err(e) = self.ensure_locks_schema().await {
                return Some(Err(e));
            }
            let _permit = self.acquire_budget().await.ok();
            let client = match self.get_client().await {
                Ok(c) => c,
                Err(e) => return Some(Err(LockError::Unavailable(e.to_string()))),
            };
            Some(
                execute_sql_lock_acquire(
                    &client,
                    PGREDIS_LOCK_TABLE,
                    project_ref,
                    key,
                    owner,
                    now_ms,
                    expires_at_ms,
                )
                .await,
            )
        })
    }

    pub(super) fn impl_locks_renew<'a>(
        &'a self,
        project_ref: &'a str,
        key: &'a str,
        owner: &'a str,
        now_ms: u64,
        expires_at_ms: u64,
    ) -> BoxFuture<'a, Option<Result<AcquireLockResult, LockError>>> {
        Box::pin(async move {
            if let Err(e) = self.ensure_locks_schema().await {
                return Some(Err(e));
            }
            let _permit = self.acquire_budget().await.ok();
            let client = match self.get_client().await {
                Ok(c) => c,
                Err(e) => return Some(Err(LockError::Unavailable(e.to_string()))),
            };
            Some(
                execute_sql_lock_renew(
                    &client,
                    PGREDIS_LOCK_TABLE,
                    project_ref,
                    key,
                    owner,
                    now_ms,
                    expires_at_ms,
                )
                .await,
            )
        })
    }

    pub(super) fn impl_locks_release<'a>(
        &'a self,
        project_ref: &'a str,
        key: &'a str,
        owner: &'a str,
    ) -> BoxFuture<'a, Option<Result<ReleaseLockResult, LockError>>> {
        Box::pin(async move {
            if let Err(e) = self.ensure_locks_schema().await {
                return Some(Err(e));
            }
            let _permit = self.acquire_budget().await.ok();
            let client = match self.get_client().await {
                Ok(c) => c,
                Err(e) => return Some(Err(LockError::Unavailable(e.to_string()))),
            };
            Some(
                execute_sql_lock_release(&client, PGREDIS_LOCK_TABLE, project_ref, key, owner)
                    .await,
            )
        })
    }

    pub(super) fn impl_idempotency_begin<'a>(
        &'a self,
        project_ref: &'a str,
        key: &'a str,
        request_hash: &'a str,
        now_ms: u64,
        expires_at_ms: u64,
    ) -> BoxFuture<'a, Option<Result<IdempotencyBeginResult, LockError>>> {
        Box::pin(async move {
            if let Err(e) = self.ensure_locks_schema().await {
                return Some(Err(e));
            }
            let _permit = self.acquire_budget().await.ok();
            let client = match self.get_client().await {
                Ok(c) => c,
                Err(e) => return Some(Err(LockError::Unavailable(e.to_string()))),
            };
            Some(
                execute_sql_idempotency_begin(
                    &client,
                    PGREDIS_IDEM_TABLE,
                    project_ref,
                    key,
                    request_hash,
                    now_ms,
                    expires_at_ms,
                )
                .await,
            )
        })
    }

    pub(super) fn impl_idempotency_complete<'a>(
        &'a self,
        project_ref: &'a str,
        key: &'a str,
        status_code: u16,
        headers: Option<BTreeMap<String, String>>,
        body: Option<Value>,
    ) -> BoxFuture<'a, Option<Result<IdempotencyCompleteResult, LockError>>> {
        Box::pin(async move {
            if let Err(e) = self.ensure_locks_schema().await {
                return Some(Err(e));
            }
            let _permit = self.acquire_budget().await.ok();
            let client = match self.get_client().await {
                Ok(c) => c,
                Err(e) => return Some(Err(LockError::Unavailable(e.to_string()))),
            };
            Some(
                execute_sql_idempotency_complete(
                    &client,
                    PGREDIS_IDEM_TABLE,
                    project_ref,
                    key,
                    status_code,
                    headers,
                    body,
                )
                .await,
            )
        })
    }

    pub(super) fn impl_idempotency_fail<'a>(
        &'a self,
        project_ref: &'a str,
        key: &'a str,
    ) -> BoxFuture<'a, Option<Result<IdempotencyFailResult, LockError>>> {
        Box::pin(async move {
            if let Err(e) = self.ensure_locks_schema().await {
                return Some(Err(e));
            }
            let _permit = self.acquire_budget().await.ok();
            let client = match self.get_client().await {
                Ok(c) => c,
                Err(e) => return Some(Err(LockError::Unavailable(e.to_string()))),
            };
            Some(execute_sql_idempotency_fail(&client, PGREDIS_IDEM_TABLE, project_ref, key).await)
        })
    }
}

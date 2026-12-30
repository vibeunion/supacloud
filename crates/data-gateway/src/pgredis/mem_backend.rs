use super::*;
use crate::capability::format_iso8601_utc_ms;
use crate::gateway::{current_epoch_ms, BoxFuture};
use bytes::Bytes;
use parking_lot::Mutex;
use std::collections::HashMap;
use std::sync::Arc;

#[derive(Clone)]
struct MemKvItem {
    raw: Bytes,
    expires_at_ms: Option<u64>,
}

#[derive(Clone, Default)]
pub struct SharedMemKvStore(Arc<Mutex<HashMap<String, MemKvItem>>>);

struct MemCounterItem {
    value: i64,
    expires_at_ms: Option<u64>,
}

struct MemFixedItem {
    count: i64,
    expires_at_ms: i64,
}

struct MemBucketItem {
    tokens: f64,
    last_refill_ms: i64,
}

pub struct InMemoryTenantBackend {
    l1: Arc<TenantL1Cache>,
    kv: SharedMemKvStore,
    counters: Mutex<HashMap<String, MemCounterItem>>,
    fixed: Mutex<HashMap<(String, i64), MemFixedItem>>,
    sliding: Mutex<HashMap<(String, i64), MemFixedItem>>,
    buckets: Mutex<HashMap<String, MemBucketItem>>,
    cluster_hook: parking_lot::RwLock<Option<backend_port::ClusterInvalidationHook>>,
}

impl InMemoryTenantBackend {
    pub fn new(l1_opts: TenantL1Options) -> Arc<Self> {
        Self::with_shared_store(l1_opts, SharedMemKvStore::default())
    }

    pub fn with_shared_store(l1_opts: TenantL1Options, kv: SharedMemKvStore) -> Arc<Self> {
        Arc::new(Self {
            l1: Arc::new(TenantL1Cache::new(l1_opts, false)),
            kv,
            counters: Mutex::new(HashMap::new()),
            fixed: Mutex::new(HashMap::new()),
            sliding: Mutex::new(HashMap::new()),
            buckets: Mutex::new(HashMap::new()),
            cluster_hook: parking_lot::RwLock::new(None),
        })
    }

    pub fn l1(&self) -> &Arc<TenantL1Cache> {
        &self.l1
    }

    fn emit_cluster_invalidation(&self, op: &str, key: Option<&str>) {
        let guard = self.cluster_hook.read();
        let Some(ref hook) = *guard else {
            return;
        };
        let payload = match key {
            Some(k) => serde_json::json!({
                "namespace": PGREDIS_NAMESPACE,
                "senderId": self.l1.instance_id(),
                "op": op,
                "key": k,
            })
            .to_string(),
            None => serde_json::json!({
                "namespace": PGREDIS_NAMESPACE,
                "senderId": self.l1.instance_id(),
                "op": op,
            })
            .to_string(),
        };
        hook(&payload);
    }
}

impl TenantBackendPort for InMemoryTenantBackend {
    fn kv_get<'a>(&'a self, key: &'a str) -> BoxFuture<'a, Result<Option<Bytes>, PgredisError>> {
        Box::pin(async move {
            let now = current_epoch_ms();
            match self.l1.get(key, now) {
                L1Lookup::Hit(val) => Ok(val),
                L1Lookup::Miss { generation } => {
                    let mut g = self.kv.0.lock();
                    if g.get(key)
                        .is_some_and(|it| it.expires_at_ms.is_some_and(|exp| exp <= now))
                    {
                        g.remove(key);
                    }
                    if let Some(it) = g.get(key) {
                        self.l1
                            .put(key, it.raw.clone(), it.expires_at_ms, now, Some(generation));
                        Ok(Some(it.raw.clone()))
                    } else {
                        self.l1.put_negative(key, now, generation);
                        Ok(None)
                    }
                }
            }
        })
    }

    fn kv_mget<'a>(
        &'a self,
        keys: &'a [String],
    ) -> BoxFuture<'a, Result<Vec<Option<Bytes>>, PgredisError>> {
        Box::pin(async move {
            let mut out = Vec::with_capacity(keys.len());
            for k in keys {
                out.push(self.kv_get(k).await?);
            }
            Ok(out)
        })
    }

    fn kv_set<'a>(
        &'a self,
        key: &'a str,
        raw_json: Bytes,
        ttl_ms: Option<u64>,
    ) -> BoxFuture<'a, Result<bool, PgredisError>> {
        Box::pin(async move {
            let now = current_epoch_ms();
            let exp = ttl_ms.map(|t| now.saturating_add(t));
            self.kv.0.lock().insert(
                key.to_owned(),
                MemKvItem {
                    raw: raw_json.clone(),
                    expires_at_ms: exp,
                },
            );
            self.l1.put(key, raw_json, exp, now, None);
            self.emit_cluster_invalidation("set", Some(key));
            Ok(true)
        })
    }

    fn kv_mset<'a>(
        &'a self,
        entries: &'a [(String, Bytes)],
        ttl_ms: Option<u64>,
    ) -> BoxFuture<'a, Result<usize, PgredisError>> {
        Box::pin(async move {
            for (k, v) in entries {
                self.kv_set(k, v.clone(), ttl_ms).await?;
            }
            Ok(entries.len())
        })
    }

    fn kv_delete<'a>(&'a self, key: &'a str) -> BoxFuture<'a, Result<bool, PgredisError>> {
        Box::pin(async move {
            let existed = self.kv.0.lock().remove(key).is_some();
            self.l1.invalidate(key);
            self.emit_cluster_invalidation("delete", Some(key));
            Ok(existed)
        })
    }

    fn kv_ttl<'a>(&'a self, key: &'a str) -> BoxFuture<'a, Result<Option<i64>, PgredisError>> {
        Box::pin(async move {
            let now = current_epoch_ms();
            let mut g = self.kv.0.lock();
            if g.get(key)
                .is_some_and(|it| it.expires_at_ms.is_some_and(|exp| exp <= now))
            {
                g.remove(key);
                return Ok(None);
            }
            Ok(g.get(key)
                .and_then(|it| it.expires_at_ms.map(|exp| exp.saturating_sub(now) as i64)))
        })
    }

    fn kv_getset<'a>(
        &'a self,
        key: &'a str,
        raw_json: Bytes,
    ) -> BoxFuture<'a, Result<Option<Bytes>, PgredisError>> {
        Box::pin(async move {
            let now = current_epoch_ms();
            let prev = {
                let mut g = self.kv.0.lock();
                let old = g.remove(key).and_then(|it| {
                    if it.expires_at_ms.is_some_and(|exp| exp <= now) {
                        None
                    } else {
                        Some(it.raw)
                    }
                });
                g.insert(
                    key.to_owned(),
                    MemKvItem {
                        raw: raw_json.clone(),
                        expires_at_ms: None,
                    },
                );
                old
            };
            self.l1.put(key, raw_json, None, now, None);
            self.emit_cluster_invalidation("set", Some(key));
            Ok(prev)
        })
    }

    fn kv_getdel<'a>(&'a self, key: &'a str) -> BoxFuture<'a, Result<Option<Bytes>, PgredisError>> {
        Box::pin(async move {
            let now = current_epoch_ms();
            let old = self.kv.0.lock().remove(key).and_then(|it| {
                if it.expires_at_ms.is_some_and(|exp| exp <= now) {
                    None
                } else {
                    Some(it.raw)
                }
            });
            self.l1.invalidate(key);
            self.emit_cluster_invalidation("delete", Some(key));
            Ok(old)
        })
    }

    fn kv_flush(&self) -> BoxFuture<'_, Result<usize, PgredisError>> {
        Box::pin(async move {
            let mut g = self.kv.0.lock();
            let n = g.len();
            g.clear();
            self.l1.invalidate_all();
            self.emit_cluster_invalidation("clearNamespace", None);
            Ok(n)
        })
    }

    fn cleanup_expired(&self, _limit: i64) -> BoxFuture<'_, Result<usize, PgredisError>> {
        Box::pin(async move {
            let now = current_epoch_ms();
            let mut g = self.kv.0.lock();
            let before = g.len();
            g.retain(|_, v| v.expires_at_ms.is_none_or(|exp| exp > now));
            Ok(before.saturating_sub(g.len()))
        })
    }

    fn l1_stats(&self) -> L1StatsSnapshot {
        self.l1.stats(current_epoch_ms())
    }

    fn rl_fixed_hit<'a>(
        &'a self,
        key: &'a str,
        limit: i64,
        window_ms: i64,
        cost: i64,
    ) -> BoxFuture<'a, Result<FixedWindowResult, PgredisError>> {
        Box::pin(async move {
            let now = current_epoch_ms() as i64;
            let mut g = self.fixed.lock();
            if let Some(blk) = g.get(&(key.to_owned(), BLOCK_WINDOW_START)) {
                if blk.expires_at_ms > now && blk.count > limit {
                    return Ok(FixedWindowResult {
                        allowed: false,
                        limit,
                        count: blk.count,
                        remaining: 0,
                        reset_at: format_iso8601_utc_ms(blk.expires_at_ms as u64),
                        retry_after_ms: (blk.expires_at_ms - now).max(0),
                    });
                }
            }
            let win_start = (now / window_ms) * window_ms;
            let reset_at_ms = win_start + window_ms;
            let entry = g
                .entry((key.to_owned(), win_start))
                .or_insert(MemFixedItem {
                    count: 0,
                    expires_at_ms: reset_at_ms,
                });
            entry.count += cost;
            entry.expires_at_ms = entry.expires_at_ms.max(reset_at_ms);
            let allowed = entry.count <= limit;
            Ok(FixedWindowResult {
                allowed,
                limit,
                count: entry.count,
                remaining: (limit - entry.count).max(0),
                reset_at: format_iso8601_utc_ms(reset_at_ms as u64),
                retry_after_ms: if allowed {
                    0
                } else {
                    (reset_at_ms - now).max(0)
                },
            })
        })
    }

    fn rl_fixed_get<'a>(
        &'a self,
        key: &'a str,
        limit: i64,
        window_ms: i64,
    ) -> BoxFuture<'a, Result<Option<FixedWindowResult>, PgredisError>> {
        Box::pin(async move {
            let now = current_epoch_ms() as i64;
            let g = self.fixed.lock();
            if let Some(blk) = g.get(&(key.to_owned(), BLOCK_WINDOW_START)) {
                if blk.expires_at_ms > now && blk.count > limit {
                    return Ok(Some(FixedWindowResult {
                        allowed: false,
                        limit,
                        count: blk.count,
                        remaining: 0,
                        reset_at: format_iso8601_utc_ms(blk.expires_at_ms as u64),
                        retry_after_ms: (blk.expires_at_ms - now).max(0),
                    }));
                }
            }
            let win_start = (now / window_ms) * window_ms;
            let Some(entry) = g.get(&(key.to_owned(), win_start)) else {
                return Ok(None);
            };
            if entry.expires_at_ms <= now {
                return Ok(None);
            }
            let allowed = entry.count <= limit;
            Ok(Some(FixedWindowResult {
                allowed,
                limit,
                count: entry.count,
                remaining: (limit - entry.count).max(0),
                reset_at: format_iso8601_utc_ms(entry.expires_at_ms as u64),
                retry_after_ms: if allowed {
                    0
                } else {
                    (entry.expires_at_ms - now).max(0)
                },
            }))
        })
    }

    fn rl_fixed_block<'a>(
        &'a self,
        key: &'a str,
        limit: i64,
        block_ms: i64,
        count: Option<i64>,
    ) -> BoxFuture<'a, Result<FixedWindowResult, PgredisError>> {
        Box::pin(async move {
            let now = current_epoch_ms() as i64;
            let eff_count = count.unwrap_or_else(|| (limit + 1).max(1));
            let exp_ms = now + block_ms;
            let mut g = self.fixed.lock();
            let entry = g
                .entry((key.to_owned(), BLOCK_WINDOW_START))
                .or_insert(MemFixedItem {
                    count: eff_count,
                    expires_at_ms: exp_ms,
                });
            entry.count = entry.count.max(eff_count);
            entry.expires_at_ms = entry.expires_at_ms.max(exp_ms);
            let allowed = entry.count <= limit;
            Ok(FixedWindowResult {
                allowed,
                limit,
                count: entry.count,
                remaining: (limit - entry.count).max(0),
                reset_at: format_iso8601_utc_ms(entry.expires_at_ms as u64),
                retry_after_ms: if allowed {
                    0
                } else {
                    (entry.expires_at_ms - now).max(0)
                },
            })
        })
    }

    fn rl_fixed_reward<'a>(
        &'a self,
        key: &'a str,
        limit: i64,
        window_ms: i64,
        cost: i64,
    ) -> BoxFuture<'a, Result<Option<FixedWindowResult>, PgredisError>> {
        Box::pin(async move {
            let now = current_epoch_ms() as i64;
            let win_start = (now / window_ms) * window_ms;
            let mut g = self.fixed.lock();
            let target_key = if g
                .get(&(key.to_owned(), BLOCK_WINDOW_START))
                .is_some_and(|b| b.expires_at_ms > now)
            {
                (key.to_owned(), BLOCK_WINDOW_START)
            } else {
                (key.to_owned(), win_start)
            };
            let Some(entry) = g.get_mut(&target_key) else {
                return Ok(None);
            };
            if entry.expires_at_ms <= now {
                return Ok(None);
            }
            entry.count = (entry.count - cost).max(0);
            let allowed = entry.count <= limit;
            Ok(Some(FixedWindowResult {
                allowed,
                limit,
                count: entry.count,
                remaining: (limit - entry.count).max(0),
                reset_at: format_iso8601_utc_ms(entry.expires_at_ms as u64),
                retry_after_ms: if allowed {
                    0
                } else {
                    (entry.expires_at_ms - now).max(0)
                },
            }))
        })
    }

    fn rl_fixed_delete<'a>(&'a self, key: &'a str) -> BoxFuture<'a, Result<bool, PgredisError>> {
        Box::pin(async move {
            let mut g = self.fixed.lock();
            let before = g.len();
            g.retain(|(k, _), _| k != key);
            Ok(g.len() < before)
        })
    }

    fn rl_sliding_hit<'a>(
        &'a self,
        key: &'a str,
        limit: i64,
        window_ms: i64,
        cost: i64,
    ) -> BoxFuture<'a, Result<FixedWindowResult, PgredisError>> {
        Box::pin(async move {
            let now = current_epoch_ms() as i64;
            let bucket_start = (now / SLIDING_PRECISION_MS) * SLIDING_PRECISION_MS;
            let win_start = now - window_ms;
            let mut g = self.sliding.lock();
            let entry = g
                .entry((key.to_owned(), bucket_start))
                .or_insert(MemFixedItem {
                    count: 0,
                    expires_at_ms: now + window_ms,
                });
            entry.count += cost;
            entry.expires_at_ms = entry.expires_at_ms.max(now + window_ms);
            let total: i64 = g
                .iter()
                .filter(|((k, b), _)| k == key && *b > win_start)
                .map(|(_, v)| v.count)
                .sum();
            let allowed = total <= limit;
            Ok(FixedWindowResult {
                allowed,
                limit,
                count: total,
                remaining: (limit - total).max(0),
                reset_at: format_iso8601_utc_ms((bucket_start + window_ms) as u64),
                retry_after_ms: if allowed { 0 } else { SLIDING_PRECISION_MS },
            })
        })
    }

    fn rl_token_bucket<'a>(
        &'a self,
        key: &'a str,
        capacity: i64,
        refill_tokens: i64,
        refill_interval_ms: i64,
        cost: i64,
    ) -> BoxFuture<'a, Result<TokenBucketResult, PgredisError>> {
        Box::pin(async move {
            let now = current_epoch_ms() as i64;
            let cap_f64 = capacity as f64;
            let cost_f64 = cost as f64;
            let mut g = self.buckets.lock();
            let entry = g.entry(key.to_owned()).or_insert(MemBucketItem {
                tokens: cap_f64,
                last_refill_ms: now,
            });
            let elapsed = (now - entry.last_refill_ms).max(0) as f64;
            let available = (entry.tokens
                + elapsed / (refill_interval_ms as f64) * (refill_tokens as f64))
                .min(cap_f64);
            let allowed = available >= cost_f64;
            entry.tokens = if allowed {
                available - cost_f64
            } else {
                available
            };
            entry.last_refill_ms = now;
            let retry_after_ms = if allowed {
                0
            } else {
                (((cost_f64 - available).max(0.0) / (refill_tokens as f64))
                    * (refill_interval_ms as f64))
                    .ceil() as i64
            };
            Ok(TokenBucketResult {
                allowed,
                capacity,
                tokens: entry.tokens,
                remaining: entry.tokens.floor().max(0.0) as i64,
                retry_after_ms,
            })
        })
    }

    fn rl_counter_get<'a>(
        &'a self,
        key: &'a str,
    ) -> BoxFuture<'a, Result<Option<i64>, PgredisError>> {
        Box::pin(async move {
            let now = current_epoch_ms();
            let mut g = self.counters.lock();
            if g.get(key)
                .is_some_and(|c| c.expires_at_ms.is_some_and(|exp| exp <= now))
            {
                g.remove(key);
                return Ok(None);
            }
            Ok(g.get(key).map(|c| c.value))
        })
    }

    fn rl_counter_set<'a>(
        &'a self,
        key: &'a str,
        value: i64,
        ttl_ms: Option<i64>,
    ) -> BoxFuture<'a, Result<i64, PgredisError>> {
        Box::pin(async move {
            let now = current_epoch_ms();
            let exp = ttl_ms.map(|t| now.saturating_add(t.max(0) as u64));
            self.counters.lock().insert(
                key.to_owned(),
                MemCounterItem {
                    value,
                    expires_at_ms: exp,
                },
            );
            Ok(value)
        })
    }

    fn rl_counter_incr<'a>(
        &'a self,
        key: &'a str,
        amount: i64,
        ttl_ms: Option<i64>,
    ) -> BoxFuture<'a, Result<i64, PgredisError>> {
        Box::pin(async move {
            let now = current_epoch_ms();
            let new_exp = ttl_ms.map(|t| now.saturating_add(t.max(0) as u64));
            let mut g = self.counters.lock();
            if let Some(existing) = g.get_mut(key) {
                if existing.expires_at_ms.is_some_and(|exp| exp <= now) {
                    existing.value = amount;
                    existing.expires_at_ms = new_exp;
                } else {
                    existing.value = existing.value.saturating_add(amount);
                    if new_exp.is_some() {
                        existing.expires_at_ms = new_exp;
                    }
                }
                return Ok(existing.value);
            }
            g.insert(
                key.to_owned(),
                MemCounterItem {
                    value: amount,
                    expires_at_ms: new_exp,
                },
            );
            Ok(amount)
        })
    }

    fn rl_counter_delete<'a>(&'a self, key: &'a str) -> BoxFuture<'a, Result<bool, PgredisError>> {
        Box::pin(async move { Ok(self.counters.lock().remove(key).is_some()) })
    }

    fn apply_invalidation_payload(&self, payload: &str) -> bool {
        self.l1.handle_notification(payload)
    }

    fn set_cluster_invalidation_hook(&self, hook: backend_port::ClusterInvalidationHook) {
        *self.cluster_hook.write() = Some(hook);
    }

    fn shutdown(&self) {}
}

// ─── Prometheus Metrics Collector (`supacloud_pgredis_*`) ────────────────────

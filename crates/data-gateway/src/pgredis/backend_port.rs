use super::*;
use crate::gateway::BoxFuture;
use crate::locks::{
    AcquireLockResult, IdempotencyBeginResult, IdempotencyCompleteResult, IdempotencyFailResult,
    LockError, ReleaseLockResult,
};
use bytes::Bytes;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::BTreeMap;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct FixedWindowResult {
    pub allowed: bool,
    pub limit: i64,
    pub count: i64,
    pub remaining: i64,
    #[serde(rename = "resetAt")]
    pub reset_at: String,
    #[serde(rename = "retryAfterMs")]
    pub retry_after_ms: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TokenBucketResult {
    pub allowed: bool,
    pub capacity: i64,
    pub tokens: f64,
    pub remaining: i64,
    #[serde(rename = "retryAfterMs")]
    pub retry_after_ms: i64,
}

pub type ClusterInvalidationHook = std::sync::Arc<dyn Fn(&str) + Send + Sync>;

pub trait TenantBackendPort: Send + Sync {
    fn kv_get<'a>(&'a self, key: &'a str) -> BoxFuture<'a, Result<Option<Bytes>, PgredisError>>;
    fn kv_mget<'a>(
        &'a self,
        keys: &'a [String],
    ) -> BoxFuture<'a, Result<Vec<Option<Bytes>>, PgredisError>>;
    fn kv_set<'a>(
        &'a self,
        key: &'a str,
        raw_json: Bytes,
        ttl_ms: Option<u64>,
    ) -> BoxFuture<'a, Result<bool, PgredisError>>;
    fn kv_mset<'a>(
        &'a self,
        entries: &'a [(String, Bytes)],
        ttl_ms: Option<u64>,
    ) -> BoxFuture<'a, Result<usize, PgredisError>>;
    fn kv_delete<'a>(&'a self, key: &'a str) -> BoxFuture<'a, Result<bool, PgredisError>>;
    fn kv_ttl<'a>(&'a self, key: &'a str) -> BoxFuture<'a, Result<Option<i64>, PgredisError>>;
    fn kv_getset<'a>(
        &'a self,
        key: &'a str,
        raw_json: Bytes,
    ) -> BoxFuture<'a, Result<Option<Bytes>, PgredisError>>;
    fn kv_getdel<'a>(&'a self, key: &'a str) -> BoxFuture<'a, Result<Option<Bytes>, PgredisError>>;
    fn kv_flush(&self) -> BoxFuture<'_, Result<usize, PgredisError>>;
    fn cleanup_expired(&self, limit: i64) -> BoxFuture<'_, Result<usize, PgredisError>>;
    fn l1_stats(&self) -> L1StatsSnapshot;

    fn rl_fixed_hit<'a>(
        &'a self,
        key: &'a str,
        limit: i64,
        window_ms: i64,
        cost: i64,
    ) -> BoxFuture<'a, Result<FixedWindowResult, PgredisError>>;
    fn rl_fixed_get<'a>(
        &'a self,
        key: &'a str,
        limit: i64,
        window_ms: i64,
    ) -> BoxFuture<'a, Result<Option<FixedWindowResult>, PgredisError>>;
    fn rl_fixed_block<'a>(
        &'a self,
        key: &'a str,
        limit: i64,
        block_ms: i64,
        count: Option<i64>,
    ) -> BoxFuture<'a, Result<FixedWindowResult, PgredisError>>;
    fn rl_fixed_reward<'a>(
        &'a self,
        key: &'a str,
        limit: i64,
        window_ms: i64,
        cost: i64,
    ) -> BoxFuture<'a, Result<Option<FixedWindowResult>, PgredisError>>;
    fn rl_fixed_delete<'a>(&'a self, key: &'a str) -> BoxFuture<'a, Result<bool, PgredisError>>;
    fn rl_sliding_hit<'a>(
        &'a self,
        key: &'a str,
        limit: i64,
        window_ms: i64,
        cost: i64,
    ) -> BoxFuture<'a, Result<FixedWindowResult, PgredisError>>;
    fn rl_token_bucket<'a>(
        &'a self,
        key: &'a str,
        capacity: i64,
        refill_tokens: i64,
        refill_interval_ms: i64,
        cost: i64,
    ) -> BoxFuture<'a, Result<TokenBucketResult, PgredisError>>;

    fn rl_counter_get<'a>(
        &'a self,
        key: &'a str,
    ) -> BoxFuture<'a, Result<Option<i64>, PgredisError>>;
    fn rl_counter_set<'a>(
        &'a self,
        key: &'a str,
        value: i64,
        ttl_ms: Option<i64>,
    ) -> BoxFuture<'a, Result<i64, PgredisError>>;
    fn rl_counter_incr<'a>(
        &'a self,
        key: &'a str,
        amount: i64,
        ttl_ms: Option<i64>,
    ) -> BoxFuture<'a, Result<i64, PgredisError>>;
    fn rl_counter_delete<'a>(&'a self, key: &'a str) -> BoxFuture<'a, Result<bool, PgredisError>>;

    fn locks_acquire<'a>(
        &'a self,
        _project_ref: &'a str,
        _key: &'a str,
        _owner: &'a str,
        _now_ms: u64,
        _expires_at_ms: u64,
    ) -> BoxFuture<'a, Option<Result<AcquireLockResult, LockError>>> {
        Box::pin(async move { None })
    }
    fn locks_renew<'a>(
        &'a self,
        _project_ref: &'a str,
        _key: &'a str,
        _owner: &'a str,
        _now_ms: u64,
        _expires_at_ms: u64,
    ) -> BoxFuture<'a, Option<Result<AcquireLockResult, LockError>>> {
        Box::pin(async move { None })
    }
    fn locks_release<'a>(
        &'a self,
        _project_ref: &'a str,
        _key: &'a str,
        _owner: &'a str,
    ) -> BoxFuture<'a, Option<Result<ReleaseLockResult, LockError>>> {
        Box::pin(async move { None })
    }
    fn idempotency_begin<'a>(
        &'a self,
        _project_ref: &'a str,
        _key: &'a str,
        _request_hash: &'a str,
        _now_ms: u64,
        _expires_at_ms: u64,
    ) -> BoxFuture<'a, Option<Result<IdempotencyBeginResult, LockError>>> {
        Box::pin(async move { None })
    }
    fn idempotency_complete<'a>(
        &'a self,
        _project_ref: &'a str,
        _key: &'a str,
        _status_code: u16,
        _headers: Option<BTreeMap<String, String>>,
        _body: Option<Value>,
    ) -> BoxFuture<'a, Option<Result<IdempotencyCompleteResult, LockError>>> {
        Box::pin(async move { None })
    }
    fn idempotency_fail<'a>(
        &'a self,
        _project_ref: &'a str,
        _key: &'a str,
    ) -> BoxFuture<'a, Option<Result<IdempotencyFailResult, LockError>>> {
        Box::pin(async move { None })
    }

    fn raw_pg_pool(&self) -> Option<deadpool_postgres::Pool> {
        None
    }

    fn apply_invalidation_payload(&self, _payload: &str) -> bool {
        false
    }

    fn set_cluster_invalidation_hook(&self, _hook: ClusterInvalidationHook) {}

    fn shutdown(&self);
}

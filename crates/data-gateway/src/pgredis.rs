use crate::capability::{format_iso8601_utc_ms, is_valid_project_ref, system_time_to_ms};
use crate::gateway::{current_epoch_ms, BoxFuture};
use crate::locks::{
    execute_sql_idempotency_begin, execute_sql_idempotency_complete, execute_sql_idempotency_fail,
    execute_sql_lock_acquire, execute_sql_lock_release, execute_sql_lock_renew, AcquireLockResult,
    IdempotencyBeginResult, IdempotencyCompleteResult, IdempotencyFailResult, LockError,
    ReleaseLockResult,
};
use bytes::Bytes;
use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, HashMap, VecDeque};
use std::future::poll_fn;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant, SystemTime};
use thiserror::Error;
use tokio::sync::{broadcast, Semaphore};
use tokio_postgres::AsyncMessage;
use uuid::Uuid;

pub const PGREDIS_NAMESPACE: &str = "supacloud-edge-runtime";
pub const PGREDIS_KV_TABLE: &str = "\"public\".\"supacloud_pgredis_kv\"";
pub const PGREDIS_COUNTER_TABLE: &str = "\"public\".\"supacloud_pgredis_counters\"";
pub const PGREDIS_FIXED_TABLE: &str = "\"public\".\"supacloud_pgredis_ratelimit_fixed\"";
pub const PGREDIS_SLIDING_TABLE: &str = "\"public\".\"supacloud_pgredis_ratelimit_sliding\"";
pub const PGREDIS_BUCKET_TABLE: &str = "\"public\".\"supacloud_pgredis_ratelimit_bucket\"";
pub const PGREDIS_LOCK_TABLE: &str = "\"public\".\"supacloud_distributed_locks\"";
pub const PGREDIS_IDEM_TABLE: &str = "\"public\".\"supacloud_idempotency_keys\"";
pub const PGREDIS_NOTIFY_CHANNEL: &str = "supacloud_pgredis_invalidate";
const BLOCK_WINDOW_START: i64 = -1;
const SLIDING_PRECISION_MS: i64 = 1_000;

#[derive(Debug, Error)]
pub enum PgredisError {
    #[error("{0}")]
    BadRequest(String),
    #[error("Unauthorized")]
    Unauthorized,
    #[error("{0}")]
    NotFound(String),
    #[error("{0}")]
    Unavailable(String),
}

impl PgredisError {
    pub fn status_code(&self) -> u16 {
        match self {
            Self::BadRequest(_) => 400,
            Self::Unauthorized => 401,
            Self::NotFound(_) => 404,
            Self::Unavailable(_) => 503,
        }
    }
}

#[derive(Debug, Clone)]
pub struct TenantDatabaseConfig {
    pub database_url: String,
    pub fingerprint: String,
}

fn percent_decode(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut idx = 0;
    while idx < bytes.len() {
        if bytes[idx] == b'%' && idx + 2 < bytes.len() {
            if let Ok(hex_str) = std::str::from_utf8(&bytes[idx + 1..idx + 3]) {
                if let Ok(val) = u8::from_str_radix(hex_str, 16) {
                    out.push(val);
                    idx += 3;
                    continue;
                }
            }
        }
        out.push(bytes[idx]);
        idx += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

fn validate_tenant_database_url(project_ref: &str, raw_url: &str) -> Result<String, PgredisError> {
    let trimmed = raw_url.trim();
    let rest = trimmed
        .strip_prefix("postgresql://")
        .or_else(|| trimmed.strip_prefix("postgres://"))
        .ok_or_else(|| {
            PgredisError::Unavailable("Tenant pgredis database URL must use PostgreSQL".to_owned())
        })?;
    let (authority, path_and_query) = rest.split_once('/').ok_or_else(|| {
        PgredisError::Unavailable("Tenant pgredis database URL is incomplete".to_owned())
    })?;
    let db_name = path_and_query.split('?').next().unwrap_or("");
    if db_name.is_empty() {
        return Err(PgredisError::Unavailable(
            "Tenant pgredis database URL is incomplete".to_owned(),
        ));
    }
    let (userinfo, hostport) = authority.rsplit_once('@').ok_or_else(|| {
        PgredisError::Unavailable("Tenant pgredis database URL is invalid".to_owned())
    })?;
    let host = hostport.split(':').next().unwrap_or("");
    if host.is_empty() {
        return Err(PgredisError::Unavailable(
            "Tenant pgredis database URL is incomplete".to_owned(),
        ));
    }
    let raw_user = userinfo.split(':').next().unwrap_or("");
    let decoded_user = percent_decode(raw_user);
    if decoded_user != format!("role_{project_ref}") {
        return Err(PgredisError::Unavailable(
            "Tenant pgredis database role does not match the project".to_owned(),
        ));
    }
    Ok(trimmed.to_owned())
}

pub fn load_tenant_database_config(
    tenants_dir: &Path,
    project_ref: &str,
) -> Result<TenantDatabaseConfig, PgredisError> {
    if !is_valid_project_ref(project_ref) {
        return Err(PgredisError::NotFound(
            "Project reference is invalid".to_owned(),
        ));
    }
    let config_path = tenants_dir.join(format!("{project_ref}_pgredis.env"));
    let meta = match std::fs::symlink_metadata(&config_path) {
        Ok(m) => m,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
            return Err(PgredisError::NotFound(
                "Tenant pgredis configuration was not found".to_owned(),
            ));
        }
        Err(_) => {
            return Err(PgredisError::Unavailable(
                "Tenant pgredis configuration is unavailable".to_owned(),
            ));
        }
    };
    if meta.file_type().is_symlink() || !meta.file_type().is_file() {
        return Err(PgredisError::Unavailable(
            "Tenant pgredis configuration must be a regular file".to_owned(),
        ));
    }
    let content = std::fs::read_to_string(&config_path).map_err(|_| {
        PgredisError::Unavailable("Tenant pgredis configuration is unavailable".to_owned())
    })?;

    let mut database_url: Option<String> = None;
    for raw_line in content.lines() {
        let line = raw_line.trim();
        if line.is_empty() || line.starts_with('#') {
            continue;
        }
        let Some((key, raw_val)) = line.split_once('=') else {
            continue;
        };
        if key != "PGREDIS_DATABASE_URL" {
            continue;
        }
        let val = raw_val.trim();
        let parsed_val = if val.starts_with('"') {
            serde_json::from_str::<String>(val).map_err(|_| {
                PgredisError::Unavailable("Tenant pgredis configuration is invalid".to_owned())
            })?
        } else {
            val.to_owned()
        };
        database_url = Some(parsed_val);
    }

    let url = database_url.ok_or_else(|| {
        PgredisError::Unavailable("Tenant pgredis database URL is missing".to_owned())
    })?;
    let validated = validate_tenant_database_url(project_ref, &url)?;
    let mut hasher = Sha256::new();
    hasher.update(content.as_bytes());
    let fingerprint = hex::encode(hasher.finalize());
    Ok(TenantDatabaseConfig {
        database_url: validated,
        fingerprint,
    })
}

pub struct DatabaseBudget {
    pub limit: usize,
    semaphore: Arc<Semaphore>,
    in_flight: AtomicUsize,
}

impl DatabaseBudget {
    pub fn new(limit: usize) -> Self {
        let bounded = limit.max(1);
        Self {
            limit: bounded,
            semaphore: Arc::new(Semaphore::new(bounded)),
            in_flight: AtomicUsize::new(0),
        }
    }

    pub fn in_flight(&self) -> usize {
        self.in_flight.load(Ordering::Relaxed)
    }

    pub async fn acquire(&self) -> Result<DatabaseBudgetPermit<'_>, PgredisError> {
        let permit = self
            .semaphore
            .clone()
            .acquire_owned()
            .await
            .map_err(|_| PgredisError::Unavailable("database budget closed".to_owned()))?;
        self.in_flight.fetch_add(1, Ordering::Relaxed);
        Ok(DatabaseBudgetPermit {
            budget: self,
            _permit: permit,
        })
    }
}

pub struct DatabaseBudgetPermit<'a> {
    budget: &'a DatabaseBudget,
    _permit: tokio::sync::OwnedSemaphorePermit,
}

impl Drop for DatabaseBudgetPermit<'_> {
    fn drop(&mut self) {
        self.budget.in_flight.fetch_sub(1, Ordering::Relaxed);
    }
}

#[derive(Debug, Clone)]
pub struct TenantL1Options {
    pub max_entries: usize,
    pub ttl_ms: u64,
    pub negative_ttl_ms: u64,
    pub max_bytes: usize,
    pub max_entry_bytes: usize,
}

impl Default for TenantL1Options {
    fn default() -> Self {
        Self {
            max_entries: 2_000,
            ttl_ms: 30_000,
            negative_ttl_ms: 0,
            max_bytes: 16 * 1024 * 1024,
            max_entry_bytes: 256 * 1024,
        }
    }
}

#[derive(Debug, Clone)]
struct L1Entry {
    raw_json: Option<Bytes>,
    expires_at_ms: Option<u64>,
    byte_len: usize,
}

#[derive(Debug, Clone, Default)]
pub struct L1StatsSnapshot {
    pub size: usize,
    pub hits: u64,
    pub misses: u64,
    pub negative_hits: u64,
    pub inflight_reads: usize,
    pub coalesced_reads: u64,
    pub bytes: usize,
    pub paused: bool,
}

struct L1Inner {
    entries: HashMap<String, L1Entry>,
    lru: VecDeque<String>,
    total_bytes: usize,
    generation: u64,
    paused: bool,
    hits: u64,
    misses: u64,
    negative_hits: u64,
    coalesced_reads: u64,
    inflight: HashMap<String, broadcast::Sender<Result<Option<Bytes>, String>>>,
}

/// Zero-copy raw JSON `Bytes` L1 cache with singleflight read coalescing and
/// pause-on-disconnect cross-instance `LISTEN/NOTIFY` safety.
pub struct TenantL1Cache {
    opts: TenantL1Options,
    instance_id: String,
    inner: Mutex<L1Inner>,
}

pub enum L1Lookup {
    Hit(Option<Bytes>),
    Miss { generation: u64 },
}

pub enum SingleflightAcquire {
    Leader {
        generation: u64,
        tx: broadcast::Sender<Result<Option<Bytes>, String>>,
    },
    Follower(broadcast::Receiver<Result<Option<Bytes>, String>>),
}

impl TenantL1Cache {
    pub fn new(opts: TenantL1Options, paused_initially: bool) -> Self {
        Self {
            opts,
            instance_id: Uuid::new_v4().to_string(),
            inner: Mutex::new(L1Inner {
                entries: HashMap::new(),
                lru: VecDeque::new(),
                total_bytes: 0,
                generation: 0,
                paused: paused_initially,
                hits: 0,
                misses: 0,
                negative_hits: 0,
                coalesced_reads: 0,
                inflight: HashMap::new(),
            }),
        }
    }

    pub fn instance_id(&self) -> &str {
        &self.instance_id
    }

    pub fn get(&self, key: &str, now_ms: u64) -> L1Lookup {
        let mut g = self.inner.lock();
        if g.paused || self.opts.max_entries == 0 {
            return L1Lookup::Miss {
                generation: g.generation,
            };
        }
        let Some(entry) = g.entries.get(key).cloned() else {
            g.misses += 1;
            return L1Lookup::Miss {
                generation: g.generation,
            };
        };
        if entry.expires_at_ms.is_some_and(|exp| exp <= now_ms) {
            Self::remove_entry_locked(&mut g, key);
            g.misses += 1;
            return L1Lookup::Miss {
                generation: g.generation,
            };
        }
        if entry.raw_json.is_some() {
            g.hits += 1;
        } else {
            g.negative_hits += 1;
        }
        g.lru.retain(|k| k != key);
        g.lru.push_back(key.to_owned());
        L1Lookup::Hit(entry.raw_json)
    }

    pub fn begin_singleflight(&self, key: &str) -> SingleflightAcquire {
        let mut g = self.inner.lock();
        if let Some(rx) = g.inflight.get(key).map(broadcast::Sender::subscribe) {
            g.coalesced_reads += 1;
            return SingleflightAcquire::Follower(rx);
        }
        let (tx, _) = broadcast::channel(1);
        g.inflight.insert(key.to_owned(), tx.clone());
        SingleflightAcquire::Leader {
            generation: g.generation,
            tx,
        }
    }

    pub fn finish_singleflight(&self, key: &str) {
        self.inner.lock().inflight.remove(key);
    }

    pub fn put(
        &self,
        key: &str,
        raw_json: Bytes,
        l2_expires_at_ms: Option<u64>,
        now_ms: u64,
        expected_generation: Option<u64>,
    ) {
        let mut g = self.inner.lock();
        if g.paused || self.opts.max_entries == 0 {
            return;
        }
        if expected_generation.is_some_and(|gen| gen != g.generation) {
            return;
        }
        let local_exp = if self.opts.ttl_ms > 0 {
            Some(now_ms.saturating_add(self.opts.ttl_ms))
        } else {
            None
        };
        let effective_exp = match (local_exp, l2_expires_at_ms) {
            (Some(a), Some(b)) => Some(a.min(b)),
            (Some(a), None) => Some(a),
            (None, Some(b)) => Some(b),
            (None, None) => None,
        };
        if effective_exp.is_some_and(|exp| exp <= now_ms) {
            Self::remove_entry_locked(&mut g, key);
            return;
        }
        let byte_len = raw_json.len();
        if self.opts.max_entry_bytes > 0 && byte_len > self.opts.max_entry_bytes {
            Self::remove_entry_locked(&mut g, key);
            return;
        }
        Self::remove_entry_locked(&mut g, key);
        g.total_bytes += byte_len;
        g.entries.insert(
            key.to_owned(),
            L1Entry {
                raw_json: Some(raw_json),
                expires_at_ms: effective_exp,
                byte_len,
            },
        );
        g.lru.push_back(key.to_owned());
        Self::enforce_limits_locked(&mut g, &self.opts);
    }

    pub fn put_negative(&self, key: &str, now_ms: u64, expected_generation: u64) {
        if self.opts.negative_ttl_ms == 0 {
            self.invalidate(key);
            return;
        }
        let mut g = self.inner.lock();
        if g.paused || self.opts.max_entries == 0 || g.generation != expected_generation {
            return;
        }
        Self::remove_entry_locked(&mut g, key);
        g.entries.insert(
            key.to_owned(),
            L1Entry {
                raw_json: None,
                expires_at_ms: Some(now_ms.saturating_add(self.opts.negative_ttl_ms)),
                byte_len: 0,
            },
        );
        g.lru.push_back(key.to_owned());
        Self::enforce_limits_locked(&mut g, &self.opts);
    }

    pub fn invalidate(&self, key: &str) {
        let mut g = self.inner.lock();
        g.generation = g.generation.wrapping_add(1);
        Self::remove_entry_locked(&mut g, key);
    }

    pub fn invalidate_all(&self) {
        let mut g = self.inner.lock();
        g.generation = g.generation.wrapping_add(1);
        g.entries.clear();
        g.lru.clear();
        g.total_bytes = 0;
    }

    pub fn pause(&self) {
        let mut g = self.inner.lock();
        g.paused = true;
        g.generation = g.generation.wrapping_add(1);
        g.entries.clear();
        g.lru.clear();
        g.total_bytes = 0;
    }

    pub fn resume(&self) {
        let mut g = self.inner.lock();
        g.generation = g.generation.wrapping_add(1);
        g.entries.clear();
        g.lru.clear();
        g.total_bytes = 0;
        g.paused = false;
    }

    pub fn handle_notification(&self, payload: &str) -> bool {
        let Ok(val) = serde_json::from_str::<Value>(payload) else {
            return false;
        };
        if val.get("namespace").and_then(Value::as_str) != Some(PGREDIS_NAMESPACE) {
            return false;
        }
        if val.get("senderId").and_then(Value::as_str) == Some(self.instance_id.as_str()) {
            return false;
        }
        match val.get("op").and_then(Value::as_str) {
            Some("set" | "delete") => {
                if let Some(key) = val.get("key").and_then(Value::as_str) {
                    self.invalidate(key);
                    return true;
                }
                false
            }
            Some("clearPrefix") => {
                let Some(prefix) = val.get("prefix").and_then(Value::as_str) else {
                    return false;
                };
                let mut g = self.inner.lock();
                g.generation = g.generation.wrapping_add(1);
                let matching: Vec<String> = g
                    .entries
                    .keys()
                    .filter(|k| k.starts_with(prefix))
                    .cloned()
                    .collect();
                for k in matching {
                    Self::remove_entry_locked(&mut g, &k);
                }
                true
            }
            Some("clearNamespace") => {
                self.invalidate_all();
                true
            }
            _ => false,
        }
    }

    pub fn stats(&self, now_ms: u64) -> L1StatsSnapshot {
        let mut g = self.inner.lock();
        let expired: Vec<String> = g
            .entries
            .iter()
            .filter_map(|(k, v)| {
                if v.expires_at_ms.is_some_and(|exp| exp <= now_ms) {
                    Some(k.clone())
                } else {
                    None
                }
            })
            .collect();
        for k in expired {
            Self::remove_entry_locked(&mut g, &k);
        }
        L1StatsSnapshot {
            size: g.entries.len(),
            hits: g.hits,
            misses: g.misses,
            negative_hits: g.negative_hits,
            inflight_reads: g.inflight.len(),
            coalesced_reads: g.coalesced_reads,
            bytes: g.total_bytes,
            paused: g.paused,
        }
    }

    fn remove_entry_locked(g: &mut L1Inner, key: &str) {
        if let Some(removed) = g.entries.remove(key) {
            g.total_bytes = g.total_bytes.saturating_sub(removed.byte_len);
            g.lru.retain(|k| k != key);
        }
    }

    fn enforce_limits_locked(g: &mut L1Inner, opts: &TenantL1Options) {
        while g.entries.len() > opts.max_entries
            || (opts.max_bytes > 0 && g.total_bytes > opts.max_bytes)
        {
            let Some(oldest) = g.lru.pop_front() else {
                break;
            };
            if let Some(removed) = g.entries.remove(&oldest) {
                g.total_bytes = g.total_bytes.saturating_sub(removed.byte_len);
            }
        }
    }
}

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

    fn shutdown(&self);
}

/// Real PostgreSQL backend for one tenant (`role_<ref>`), implementing L1 + L2 KV,
/// cross-instance `LISTEN/NOTIFY` coherency, 4 rate-limiters, counters, and locks/idempotency.
pub struct TenantPostgresBackend {
    database_url: String,
    pool_size: usize,
    clients: Vec<tokio::sync::Mutex<Option<Arc<tokio_postgres::Client>>>>,
    rr_cursor: AtomicUsize,
    l1: Arc<TenantL1Cache>,
    cross_instance: bool,
    budget: Option<Arc<DatabaseBudget>>,
    metrics: Arc<PgredisMetricsCollector>,
    kv_ready: tokio::sync::OnceCell<()>,
    counter_ready: tokio::sync::OnceCell<()>,
    fixed_ready: tokio::sync::OnceCell<()>,
    sliding_ready: tokio::sync::OnceCell<()>,
    bucket_ready: tokio::sync::OnceCell<()>,
    locks_ready: tokio::sync::OnceCell<()>,
    stop_flag: Arc<AtomicBool>,
}

fn is_serialization_error(err: &tokio_postgres::Error) -> bool {
    err.code().is_some_and(|c| c.code() == "40001")
}

impl TenantPostgresBackend {
    pub async fn connect(
        database_url: String,
        connections_per_tenant: usize,
        l1_opts: TenantL1Options,
        cross_instance: bool,
        budget: Option<Arc<DatabaseBudget>>,
        metrics: Arc<PgredisMetricsCollector>,
    ) -> Result<Arc<Self>, PgredisError> {
        let pool_size = connections_per_tenant.clamp(1, 32);
        let mut slots = Vec::with_capacity(pool_size);
        for _ in 0..pool_size {
            slots.push(tokio::sync::Mutex::new(None));
        }
        let l1 = Arc::new(TenantL1Cache::new(l1_opts, cross_instance));
        let stop_flag = Arc::new(AtomicBool::new(false));
        let backend = Arc::new(Self {
            database_url: database_url.clone(),
            pool_size,
            clients: slots,
            rr_cursor: AtomicUsize::new(0),
            l1: l1.clone(),
            cross_instance,
            budget,
            metrics,
            kv_ready: tokio::sync::OnceCell::new(),
            counter_ready: tokio::sync::OnceCell::new(),
            fixed_ready: tokio::sync::OnceCell::new(),
            sliding_ready: tokio::sync::OnceCell::new(),
            bucket_ready: tokio::sync::OnceCell::new(),
            locks_ready: tokio::sync::OnceCell::new(),
            stop_flag: stop_flag.clone(),
        });

        // Verify connectivity & ensure core UNLOGGED KV schema upfront.
        backend.ensure_kv_schema().await?;

        if cross_instance {
            let (ready_tx, ready_rx) = tokio::sync::oneshot::channel();
            Self::spawn_listener_loop(database_url, l1, stop_flag, Some(ready_tx));
            let _ = tokio::time::timeout(Duration::from_secs(5), ready_rx).await;
        }

        Ok(backend)
    }

    fn spawn_listener_loop(
        database_url: String,
        l1: Arc<TenantL1Cache>,
        stop_flag: Arc<AtomicBool>,
        mut initial_ready: Option<tokio::sync::oneshot::Sender<()>>,
    ) {
        tokio::spawn(async move {
            let mut backoff_ms = 200_u64;
            while !stop_flag.load(Ordering::Relaxed) {
                match tokio_postgres::connect(&database_url, tokio_postgres::NoTls).await {
                    Ok((client, mut conn)) => {
                        let (msg_tx, mut msg_rx) = tokio::sync::mpsc::unbounded_channel();
                        tokio::spawn(async move {
                            while let Some(res) = poll_fn(|cx| conn.poll_message(cx)).await {
                                match res {
                                    Ok(AsyncMessage::Notification(n)) => {
                                        if msg_tx.send(Ok(n)).is_err() {
                                            break;
                                        }
                                    }
                                    Ok(_) => {}
                                    Err(e) => {
                                        let _ = msg_tx.send(Err(e.to_string()));
                                        break;
                                    }
                                }
                            }
                        });

                        let listen_sql = format!("LISTEN \"{PGREDIS_NOTIFY_CHANNEL}\"");
                        if client.batch_execute(&listen_sql).await.is_err() {
                            l1.pause();
                        } else {
                            // Clear L1 upon listener connect/reconnect before resuming L1 reads.
                            l1.resume();
                            backoff_ms = 200;
                            if let Some(tx) = initial_ready.take() {
                                let _ = tx.send(());
                            }
                            while !stop_flag.load(Ordering::Relaxed) {
                                match tokio::time::timeout(Duration::from_secs(15), msg_rx.recv())
                                    .await
                                {
                                    Ok(Some(Ok(note))) => {
                                        l1.handle_notification(note.payload());
                                    }
                                    Ok(Some(Err(_))) | Ok(None) => {
                                        l1.pause();
                                        break;
                                    }
                                    Err(_) => {
                                        if client.simple_query("SELECT 1").await.is_err() {
                                            l1.pause();
                                            break;
                                        }
                                    }
                                }
                            }
                        }
                    }
                    Err(_) => {
                        l1.pause();
                        if let Some(tx) = initial_ready.take() {
                            let _ = tx.send(());
                        }
                    }
                }
                if stop_flag.load(Ordering::Relaxed) {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(backoff_ms)).await;
                backoff_ms = (backoff_ms * 2).min(5_000);
            }
        });
    }

    async fn get_client(&self) -> Result<Arc<tokio_postgres::Client>, PgredisError> {
        let idx = self.rr_cursor.fetch_add(1, Ordering::Relaxed) % self.pool_size;
        let mut slot = self.clients[idx].lock().await;
        if let Some(existing) = slot.as_ref() {
            if !existing.is_closed() {
                return Ok(existing.clone());
            }
        }
        let (client, conn) = tokio_postgres::connect(&self.database_url, tokio_postgres::NoTls)
            .await
            .map_err(|e| PgredisError::Unavailable(e.to_string()))?;
        tokio::spawn(async move {
            let _ = conn.await;
        });
        let arc = Arc::new(client);
        *slot = Some(arc.clone());
        Ok(arc)
    }

    async fn acquire_budget(&self) -> Result<Option<DatabaseBudgetPermit<'_>>, PgredisError> {
        match &self.budget {
            Some(b) => Ok(Some(b.acquire().await?)),
            None => Ok(None),
        }
    }

    async fn ensure_kv_schema(&self) -> Result<(), PgredisError> {
        self.kv_ready
            .get_or_try_init(|| async {
                let _permit = self.acquire_budget().await?;
                let client = self.get_client().await?;
                client
                    .batch_execute(&format!(
                        "CREATE UNLOGGED TABLE IF NOT EXISTS {PGREDIS_KV_TABLE} (
                            namespace TEXT NOT NULL,
                            key TEXT NOT NULL,
                            value JSONB NOT NULL,
                            expires_at TIMESTAMPTZ,
                            updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
                            PRIMARY KEY (namespace, key)
                        );
                        CREATE INDEX IF NOT EXISTS \"idx_public_supacloud_pgredis_kv_expires_at\"
                            ON {PGREDIS_KV_TABLE} (expires_at) WHERE expires_at IS NOT NULL;
                        CREATE INDEX IF NOT EXISTS \"idx_public_supacloud_pgredis_kv_namespace_key_p\"
                            ON {PGREDIS_KV_TABLE} (namespace, key text_pattern_ops);"
                    ))
                    .await
                    .map_err(|e| PgredisError::Unavailable(e.to_string()))
            })
            .await
            .map(|_| ())
    }

    async fn ensure_counter_schema(&self) -> Result<(), PgredisError> {
        self.counter_ready
            .get_or_try_init(|| async {
                let client = self.get_client().await?;
                client
                    .batch_execute(&format!(
                        "CREATE TABLE IF NOT EXISTS {PGREDIS_COUNTER_TABLE} (
                            namespace TEXT NOT NULL,
                            key TEXT NOT NULL,
                            value BIGINT NOT NULL,
                            expires_at TIMESTAMPTZ,
                            updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
                            PRIMARY KEY (namespace, key)
                        );
                        CREATE INDEX IF NOT EXISTS \"idx_public_supacloud_pgredis_counters_expires_a\"
                            ON {PGREDIS_COUNTER_TABLE} (expires_at) WHERE expires_at IS NOT NULL;"
                    ))
                    .await
                    .map_err(|e| PgredisError::Unavailable(e.to_string()))
            })
            .await
            .map(|_| ())
    }

    async fn ensure_fixed_schema(&self) -> Result<(), PgredisError> {
        self.fixed_ready
            .get_or_try_init(|| async {
                let client = self.get_client().await?;
                client
                    .batch_execute(&format!(
                        "CREATE TABLE IF NOT EXISTS {PGREDIS_FIXED_TABLE} (
                            namespace TEXT NOT NULL,
                            key TEXT NOT NULL,
                            window_start BIGINT NOT NULL,
                            count BIGINT NOT NULL,
                            expires_at TIMESTAMPTZ NOT NULL,
                            updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
                            PRIMARY KEY (namespace, key, window_start)
                        );
                        CREATE INDEX IF NOT EXISTS \"idx_public_supacloud_pgredis_ratelimit_fixed_ex\"
                            ON {PGREDIS_FIXED_TABLE} (expires_at);"
                    ))
                    .await
                    .map_err(|e| PgredisError::Unavailable(e.to_string()))
            })
            .await
            .map(|_| ())
    }

    async fn ensure_sliding_schema(&self) -> Result<(), PgredisError> {
        self.sliding_ready
            .get_or_try_init(|| async {
                let client = self.get_client().await?;
                client
                    .batch_execute(&format!(
                        "CREATE TABLE IF NOT EXISTS {PGREDIS_SLIDING_TABLE} (
                            namespace TEXT NOT NULL,
                            key TEXT NOT NULL,
                            bucket_start BIGINT NOT NULL,
                            count BIGINT NOT NULL,
                            expires_at TIMESTAMPTZ NOT NULL,
                            updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
                            PRIMARY KEY (namespace, key, bucket_start)
                        );
                        CREATE INDEX IF NOT EXISTS \"idx_public_supacloud_pgredis_ratelimit_sliding_\"
                            ON {PGREDIS_SLIDING_TABLE} (expires_at);"
                    ))
                    .await
                    .map_err(|e| PgredisError::Unavailable(e.to_string()))
            })
            .await
            .map(|_| ())
    }

    async fn ensure_bucket_schema(&self) -> Result<(), PgredisError> {
        self.bucket_ready
            .get_or_try_init(|| async {
                let client = self.get_client().await?;
                client
                    .batch_execute(&format!(
                        "CREATE TABLE IF NOT EXISTS {PGREDIS_BUCKET_TABLE} (
                            namespace TEXT NOT NULL,
                            key TEXT NOT NULL,
                            tokens DOUBLE PRECISION NOT NULL,
                            last_refill_ms BIGINT NOT NULL,
                            updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
                            PRIMARY KEY (namespace, key)
                        );"
                    ))
                    .await
                    .map_err(|e| PgredisError::Unavailable(e.to_string()))
            })
            .await
            .map(|_| ())
    }

    async fn ensure_locks_schema(&self) -> Result<(), LockError> {
        self.locks_ready
            .get_or_try_init(|| async {
                let client = self
                    .get_client()
                    .await
                    .map_err(|e| LockError::Unavailable(e.to_string()))?;
                client
                    .batch_execute(&format!(
                        "CREATE TABLE IF NOT EXISTS {PGREDIS_LOCK_TABLE} (
                            project_ref text NOT NULL,
                            lock_key text NOT NULL,
                            owner text NOT NULL,
                            fencing_token bigint NOT NULL DEFAULT 1,
                            expires_at timestamptz NOT NULL,
                            updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
                            PRIMARY KEY (project_ref, lock_key)
                        );
                        CREATE INDEX IF NOT EXISTS idx_supacloud_dist_locks_exp
                            ON {PGREDIS_LOCK_TABLE} (expires_at);
                        CREATE TABLE IF NOT EXISTS {PGREDIS_IDEM_TABLE} (
                            project_ref text NOT NULL,
                            idem_key text NOT NULL,
                            request_hash text NOT NULL,
                            status text NOT NULL CHECK (status IN ('in_progress', 'completed')),
                            status_code integer,
                            response_headers jsonb NOT NULL DEFAULT '{{}}'::jsonb,
                            response_body jsonb,
                            expires_at timestamptz NOT NULL,
                            created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
                            updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
                            PRIMARY KEY (project_ref, idem_key)
                        );
                        CREATE INDEX IF NOT EXISTS idx_supacloud_idem_keys_exp
                            ON {PGREDIS_IDEM_TABLE} (expires_at);"
                    ))
                    .await
                    .map_err(|e| LockError::Unavailable(e.to_string()))
            })
            .await
            .map(|_| ())
    }

    fn notify_payload(&self, op: &str, key: Option<&str>) -> String {
        match key {
            Some(k) => json!({
                "namespace": PGREDIS_NAMESPACE,
                "senderId": self.l1.instance_id(),
                "op": op,
                "key": k,
            })
            .to_string(),
            None => json!({
                "namespace": PGREDIS_NAMESPACE,
                "senderId": self.l1.instance_id(),
                "op": op,
            })
            .to_string(),
        }
    }

    async fn get_active_block(
        &self,
        client: &tokio_postgres::Client,
        key: &str,
        limit: i64,
        now_ms: i64,
    ) -> Result<Option<FixedWindowResult>, PgredisError> {
        let rows = client
            .query(
                &format!(
                    "SELECT count, expires_at FROM {PGREDIS_FIXED_TABLE}
                     WHERE namespace = $1 AND key = $2 AND window_start = $3 AND expires_at > NOW()
                     LIMIT 1"
                ),
                &[&PGREDIS_NAMESPACE, &key, &BLOCK_WINDOW_START],
            )
            .await
            .map_err(|e| PgredisError::Unavailable(e.to_string()))?;
        let Some(row) = rows.first() else {
            return Ok(None);
        };
        let count: i64 = row.get(0);
        if count <= limit {
            return Ok(None);
        }
        let exp: SystemTime = row.get(1);
        let reset_at_ms = system_time_to_ms(exp) as i64;
        Ok(Some(FixedWindowResult {
            allowed: false,
            limit,
            count,
            remaining: 0,
            reset_at: format_iso8601_utc_ms(reset_at_ms.max(0) as u64),
            retry_after_ms: (reset_at_ms - now_ms).max(0),
        }))
    }
}

impl TenantBackendPort for TenantPostgresBackend {
    fn kv_get<'a>(&'a self, key: &'a str) -> BoxFuture<'a, Result<Option<Bytes>, PgredisError>> {
        Box::pin(async move {
            let now_ms = current_epoch_ms();
            if let L1Lookup::Hit(val) = self.l1.get(key, now_ms) {
                return Ok(val);
            }
            match self.l1.begin_singleflight(key) {
                SingleflightAcquire::Follower(mut rx) => match rx.recv().await {
                    Ok(Ok(v)) => Ok(v),
                    Ok(Err(e)) => Err(PgredisError::Unavailable(e)),
                    Err(_) => Err(PgredisError::Unavailable(
                        "coalesced read cancelled".to_owned(),
                    )),
                },
                SingleflightAcquire::Leader { generation, tx } => {
                    let outcome = async {
                        let _permit = self.acquire_budget().await?;
                        let client = self.get_client().await?;
                        let rows = client
                            .query(
                                &format!(
                                    "SELECT value::text, expires_at
                                     FROM {PGREDIS_KV_TABLE}
                                     WHERE namespace = $1 AND key = $2
                                       AND (expires_at IS NULL OR expires_at > NOW())
                                     LIMIT 1"
                                ),
                                &[&PGREDIS_NAMESPACE, &key],
                            )
                            .await
                            .map_err(|e| PgredisError::Unavailable(e.to_string()))?;
                        let read_now = current_epoch_ms();
                        if let Some(row) = rows.first() {
                            let raw_text: String = row.get(0);
                            let exp: Option<SystemTime> = row.get(1);
                            let raw_bytes = Bytes::from(raw_text);
                            self.l1.put(
                                key,
                                raw_bytes.clone(),
                                exp.map(system_time_to_ms),
                                read_now,
                                Some(generation),
                            );
                            Ok(Some(raw_bytes))
                        } else {
                            self.l1.put_negative(key, read_now, generation);
                            Ok(None)
                        }
                    }
                    .await;
                    self.l1.finish_singleflight(key);
                    let _ = tx.send(
                        outcome
                            .as_ref()
                            .cloned()
                            .map_err(std::string::ToString::to_string),
                    );
                    outcome
                }
            }
        })
    }

    fn kv_mget<'a>(
        &'a self,
        keys: &'a [String],
    ) -> BoxFuture<'a, Result<Vec<Option<Bytes>>, PgredisError>> {
        Box::pin(async move {
            let now_ms = current_epoch_ms();
            let mut resolved: HashMap<String, Option<Bytes>> = HashMap::with_capacity(keys.len());
            let mut missing: Vec<String> = Vec::new();
            let mut miss_gen = 0_u64;
            for key in keys {
                match self.l1.get(key, now_ms) {
                    L1Lookup::Hit(val) => {
                        resolved.insert(key.clone(), val);
                    }
                    L1Lookup::Miss { generation } => {
                        miss_gen = generation;
                        if !missing.contains(key) {
                            missing.push(key.clone());
                        }
                    }
                }
            }
            if !missing.is_empty() {
                let _permit = self.acquire_budget().await?;
                let client = self.get_client().await?;
                let rows = client
                    .query(
                        &format!(
                            "SELECT key, value::text, expires_at
                             FROM {PGREDIS_KV_TABLE}
                             WHERE namespace = $1
                               AND key = ANY($2::text[])
                               AND (expires_at IS NULL OR expires_at > NOW())"
                        ),
                        &[&PGREDIS_NAMESPACE, &missing],
                    )
                    .await
                    .map_err(|e| PgredisError::Unavailable(e.to_string()))?;
                let read_now = current_epoch_ms();
                for row in rows {
                    let k: String = row.get(0);
                    let raw_text: String = row.get(1);
                    let exp: Option<SystemTime> = row.get(2);
                    let raw_bytes = Bytes::from(raw_text);
                    self.l1.put(
                        &k,
                        raw_bytes.clone(),
                        exp.map(system_time_to_ms),
                        read_now,
                        Some(miss_gen),
                    );
                    resolved.insert(k, Some(raw_bytes));
                }
                for k in &missing {
                    if !resolved.contains_key(k) {
                        self.l1.put_negative(k, read_now, miss_gen);
                        resolved.insert(k.clone(), None);
                    }
                }
            }
            Ok(keys
                .iter()
                .map(|k| resolved.get(k).cloned().flatten())
                .collect())
        })
    }

    fn kv_set<'a>(
        &'a self,
        key: &'a str,
        raw_json: Bytes,
        ttl_ms: Option<u64>,
    ) -> BoxFuture<'a, Result<bool, PgredisError>> {
        Box::pin(async move {
            let _permit = self.acquire_budget().await?;
            let (mut client, conn) =
                tokio_postgres::connect(&self.database_url, tokio_postgres::NoTls)
                    .await
                    .map_err(|e| PgredisError::Unavailable(e.to_string()))?;
            tokio::spawn(async move {
                let _ = conn.await;
            });
            let tx = client
                .transaction()
                .await
                .map_err(|e| PgredisError::Unavailable(e.to_string()))?;
            let raw_str = std::str::from_utf8(&raw_json)
                .map_err(|_| PgredisError::BadRequest("Invalid UTF-8 JSON".to_owned()))?;
            let ttl_i64 = ttl_ms.map(|v| v as i64);
            tx.execute(
                &format!(
                    "INSERT INTO {PGREDIS_KV_TABLE} (namespace, key, value, expires_at, updated_at)
                     VALUES (
                       $1, $2, $3::text::jsonb,
                       CASE WHEN $4::bigint IS NULL THEN NULL ELSE NOW() + ($4::bigint * INTERVAL '1 millisecond') END,
                       NOW()
                     )
                     ON CONFLICT (namespace, key) DO UPDATE
                     SET value = EXCLUDED.value,
                         expires_at = EXCLUDED.expires_at,
                         updated_at = NOW()"
                ),
                &[&PGREDIS_NAMESPACE, &key, &raw_str, &ttl_i64],
            )
            .await
            .map_err(|e| PgredisError::Unavailable(e.to_string()))?;
            if self.cross_instance {
                let payload = self.notify_payload("set", Some(key));
                self.metrics.record_invalidation_publish("set");
                tx.execute(
                    "SELECT pg_notify($1, $2)",
                    &[&PGREDIS_NOTIFY_CHANNEL, &payload],
                )
                .await
                .map_err(|e| PgredisError::Unavailable(e.to_string()))?;
            }
            tx.commit()
                .await
                .map_err(|e| PgredisError::Unavailable(e.to_string()))?;
            let now_ms = current_epoch_ms();
            self.l1.put(
                key,
                raw_json,
                ttl_ms.map(|t| now_ms.saturating_add(t)),
                now_ms,
                None,
            );
            Ok(true)
        })
    }

    fn kv_mset<'a>(
        &'a self,
        entries: &'a [(String, Bytes)],
        ttl_ms: Option<u64>,
    ) -> BoxFuture<'a, Result<usize, PgredisError>> {
        Box::pin(async move {
            if entries.is_empty() {
                return Ok(0);
            }
            let _permit = self.acquire_budget().await?;
            let (mut client, conn) =
                tokio_postgres::connect(&self.database_url, tokio_postgres::NoTls)
                    .await
                    .map_err(|e| PgredisError::Unavailable(e.to_string()))?;
            tokio::spawn(async move {
                let _ = conn.await;
            });
            let tx = client
                .transaction()
                .await
                .map_err(|e| PgredisError::Unavailable(e.to_string()))?;
            let ttl_i64 = ttl_ms.map(|v| v as i64);
            let stmt = tx
                .prepare(&format!(
                    "INSERT INTO {PGREDIS_KV_TABLE} (namespace, key, value, expires_at, updated_at)
                     VALUES (
                       $1, $2, $3::text::jsonb,
                       CASE WHEN $4::bigint IS NULL THEN NULL ELSE NOW() + ($4::bigint * INTERVAL '1 millisecond') END,
                       NOW()
                     )
                     ON CONFLICT (namespace, key) DO UPDATE
                     SET value = EXCLUDED.value,
                         expires_at = EXCLUDED.expires_at,
                         updated_at = NOW()"
                ))
                .await
                .map_err(|e| PgredisError::Unavailable(e.to_string()))?;
            for (k, raw_bytes) in entries {
                let raw_str = std::str::from_utf8(raw_bytes)
                    .map_err(|_| PgredisError::BadRequest("Invalid UTF-8 JSON".to_owned()))?;
                tx.execute(&stmt, &[&PGREDIS_NAMESPACE, k, &raw_str, &ttl_i64])
                    .await
                    .map_err(|e| PgredisError::Unavailable(e.to_string()))?;
            }
            if self.cross_instance {
                let payload = self.notify_payload("clearNamespace", None);
                tx.execute(
                    "SELECT pg_notify($1, $2)",
                    &[&PGREDIS_NOTIFY_CHANNEL, &payload],
                )
                .await
                .map_err(|e| PgredisError::Unavailable(e.to_string()))?;
            }
            tx.commit()
                .await
                .map_err(|e| PgredisError::Unavailable(e.to_string()))?;
            let now_ms = current_epoch_ms();
            let exp_ms = ttl_ms.map(|t| now_ms.saturating_add(t));
            for (k, raw_bytes) in entries {
                self.l1.put(k, raw_bytes.clone(), exp_ms, now_ms, None);
            }
            Ok(entries.len())
        })
    }

    fn kv_delete<'a>(&'a self, key: &'a str) -> BoxFuture<'a, Result<bool, PgredisError>> {
        Box::pin(async move {
            let _permit = self.acquire_budget().await?;
            let client = self.get_client().await?;
            let rows = client
                .query(
                    &format!(
                        "DELETE FROM {PGREDIS_KV_TABLE} WHERE namespace = $1 AND key = $2 RETURNING key"
                    ),
                    &[&PGREDIS_NAMESPACE, &key],
                )
                .await
                .map_err(|e| PgredisError::Unavailable(e.to_string()))?;
            self.l1.invalidate(key);
            if self.cross_instance {
                let payload = self.notify_payload("delete", Some(key));
                self.metrics.record_invalidation_publish("delete");
                let _ = client
                    .execute(
                        "SELECT pg_notify($1, $2)",
                        &[&PGREDIS_NOTIFY_CHANNEL, &payload],
                    )
                    .await;
            }
            Ok(!rows.is_empty())
        })
    }

    fn kv_ttl<'a>(&'a self, key: &'a str) -> BoxFuture<'a, Result<Option<i64>, PgredisError>> {
        Box::pin(async move {
            let _permit = self.acquire_budget().await?;
            let client = self.get_client().await?;
            let rows = client
                .query(
                    &format!(
                        "SELECT CASE
                           WHEN expires_at IS NULL THEN NULL
                           ELSE GREATEST(0, FLOOR(EXTRACT(EPOCH FROM (expires_at - NOW())) * 1000))::bigint
                         END AS ttl_ms
                         FROM {PGREDIS_KV_TABLE}
                         WHERE namespace = $1 AND key = $2
                           AND (expires_at IS NULL OR expires_at > NOW())
                         LIMIT 1"
                    ),
                    &[&PGREDIS_NAMESPACE, &key],
                )
                .await
                .map_err(|e| PgredisError::Unavailable(e.to_string()))?;
            Ok(rows.first().and_then(|r| r.get::<_, Option<i64>>(0)))
        })
    }

    fn kv_getset<'a>(
        &'a self,
        key: &'a str,
        raw_json: Bytes,
    ) -> BoxFuture<'a, Result<Option<Bytes>, PgredisError>> {
        Box::pin(async move {
            let raw_str = std::str::from_utf8(&raw_json)
                .map_err(|_| PgredisError::BadRequest("Invalid UTF-8 JSON".to_owned()))?;
            let _permit = self.acquire_budget().await?;
            for attempt in 0..3 {
                let (mut client, conn) =
                    tokio_postgres::connect(&self.database_url, tokio_postgres::NoTls)
                        .await
                        .map_err(|e| PgredisError::Unavailable(e.to_string()))?;
                tokio::spawn(async move {
                    let _ = conn.await;
                });
                let tx = client
                    .transaction()
                    .await
                    .map_err(|e| PgredisError::Unavailable(e.to_string()))?;
                let step_res: Result<Option<Bytes>, tokio_postgres::Error> = async {
                    tx.batch_execute("SET TRANSACTION ISOLATION LEVEL SERIALIZABLE")
                        .await?;
                    let prev_rows = tx
                        .query(
                            &format!(
                                "SELECT value::text FROM {PGREDIS_KV_TABLE}
                                 WHERE namespace = $1 AND key = $2
                                   AND (expires_at IS NULL OR expires_at > NOW())
                                 FOR UPDATE"
                            ),
                            &[&PGREDIS_NAMESPACE, &key],
                        )
                        .await?;
                    tx.execute(
                        &format!(
                            "INSERT INTO {PGREDIS_KV_TABLE} (namespace, key, value, expires_at, updated_at)
                             VALUES ($1, $2, $3::text::jsonb, NULL, NOW())
                             ON CONFLICT (namespace, key) DO UPDATE
                             SET value = EXCLUDED.value,
                                 expires_at = NULL,
                                 updated_at = NOW()"
                        ),
                        &[&PGREDIS_NAMESPACE, &key, &raw_str],
                    )
                    .await?;
                    if self.cross_instance {
                        let payload = self.notify_payload("set", Some(key));
                        self.metrics.record_invalidation_publish("set");
                        tx.execute(
                            "SELECT pg_notify($1, $2)",
                            &[&PGREDIS_NOTIFY_CHANNEL, &payload],
                        )
                        .await?;
                    }
                    let previous = prev_rows
                        .first()
                        .map(|r| Bytes::from(r.get::<_, String>(0)));
                    tx.commit().await?;
                    Ok(previous)
                }
                .await;

                match step_res {
                    Ok(previous) => {
                        self.l1.put(key, raw_json, None, current_epoch_ms(), None);
                        return Ok(previous);
                    }
                    Err(err) if is_serialization_error(&err) => {
                        if attempt == 2 {
                            self.metrics.record_tx_retry_exhausted();
                            return Err(PgredisError::Unavailable(err.to_string()));
                        }
                        self.metrics.record_tx_retry();
                    }
                    Err(err) => return Err(PgredisError::Unavailable(err.to_string())),
                }
            }
            Err(PgredisError::Unavailable(
                "pgredis transaction retry exhausted".to_owned(),
            ))
        })
    }

    fn kv_getdel<'a>(&'a self, key: &'a str) -> BoxFuture<'a, Result<Option<Bytes>, PgredisError>> {
        Box::pin(async move {
            let _permit = self.acquire_budget().await?;
            let client = self.get_client().await?;
            let rows = client
                .query(
                    &format!(
                        "WITH deleted AS (
                           DELETE FROM {PGREDIS_KV_TABLE}
                           WHERE namespace = $1 AND key = $2
                           RETURNING value::text, expires_at
                         )
                         SELECT value, (expires_at IS NULL OR expires_at > NOW()) AS is_live
                         FROM deleted"
                    ),
                    &[&PGREDIS_NAMESPACE, &key],
                )
                .await
                .map_err(|e| PgredisError::Unavailable(e.to_string()))?;
            self.l1.invalidate(key);
            let Some(row) = rows.first() else {
                return Ok(None);
            };
            if self.cross_instance {
                let payload = self.notify_payload("delete", Some(key));
                self.metrics.record_invalidation_publish("delete");
                let _ = client
                    .execute(
                        "SELECT pg_notify($1, $2)",
                        &[&PGREDIS_NOTIFY_CHANNEL, &payload],
                    )
                    .await;
            }
            let is_live: bool = row.get(1);
            if is_live {
                Ok(Some(Bytes::from(row.get::<_, String>(0))))
            } else {
                Ok(None)
            }
        })
    }

    fn kv_flush(&self) -> BoxFuture<'_, Result<usize, PgredisError>> {
        Box::pin(async move {
            let _permit = self.acquire_budget().await?;
            let client = self.get_client().await?;
            let rows = client
                .query(
                    &format!("DELETE FROM {PGREDIS_KV_TABLE} WHERE namespace = $1 RETURNING key"),
                    &[&PGREDIS_NAMESPACE],
                )
                .await
                .map_err(|e| PgredisError::Unavailable(e.to_string()))?;
            self.l1.invalidate_all();
            if self.cross_instance {
                let payload = self.notify_payload("clearNamespace", None);
                let _ = client
                    .execute(
                        "SELECT pg_notify($1, $2)",
                        &[&PGREDIS_NOTIFY_CHANNEL, &payload],
                    )
                    .await;
            }
            Ok(rows.len())
        })
    }

    fn cleanup_expired(&self, limit: i64) -> BoxFuture<'_, Result<usize, PgredisError>> {
        Box::pin(async move {
            let bounded = limit.clamp(1, 10_000);
            let _permit = self.acquire_budget().await?;
            let client = self.get_client().await?;
            let rows = client
                .query(
                    &format!(
                        "DELETE FROM {PGREDIS_KV_TABLE}
                         WHERE ctid IN (
                           SELECT ctid FROM {PGREDIS_KV_TABLE}
                           WHERE namespace = $1 AND expires_at IS NOT NULL AND expires_at <= NOW()
                           LIMIT $2
                         ) RETURNING key"
                    ),
                    &[&PGREDIS_NAMESPACE, &bounded],
                )
                .await
                .map_err(|e| PgredisError::Unavailable(e.to_string()))?;
            for r in &rows {
                let k: String = r.get(0);
                self.l1.invalidate(&k);
            }
            Ok(rows.len())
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

    fn rl_fixed_get<'a>(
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

    fn rl_fixed_block<'a>(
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

    fn rl_fixed_reward<'a>(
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

    fn rl_fixed_delete<'a>(&'a self, key: &'a str) -> BoxFuture<'a, Result<bool, PgredisError>> {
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

    fn rl_sliding_hit<'a>(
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

    fn rl_token_bucket<'a>(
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

    fn rl_counter_get<'a>(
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

    fn rl_counter_set<'a>(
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

    fn rl_counter_incr<'a>(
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

    fn rl_counter_delete<'a>(&'a self, key: &'a str) -> BoxFuture<'a, Result<bool, PgredisError>> {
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

    fn locks_acquire<'a>(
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

    fn locks_renew<'a>(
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

    fn locks_release<'a>(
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

    fn idempotency_begin<'a>(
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

    fn idempotency_complete<'a>(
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

    fn idempotency_fail<'a>(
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

    fn shutdown(&self) {
        self.stop_flag.store(true, Ordering::Relaxed);
    }
}

// ─── In-Memory Backend (for fast unit tests and standalone environments) ─────

struct MemKvItem {
    raw: Bytes,
    expires_at_ms: Option<u64>,
}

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
    kv: Mutex<HashMap<String, MemKvItem>>,
    counters: Mutex<HashMap<String, MemCounterItem>>,
    fixed: Mutex<HashMap<(String, i64), MemFixedItem>>,
    sliding: Mutex<HashMap<(String, i64), MemFixedItem>>,
    buckets: Mutex<HashMap<String, MemBucketItem>>,
}

impl InMemoryTenantBackend {
    pub fn new(l1_opts: TenantL1Options) -> Arc<Self> {
        Arc::new(Self {
            l1: Arc::new(TenantL1Cache::new(l1_opts, false)),
            kv: Mutex::new(HashMap::new()),
            counters: Mutex::new(HashMap::new()),
            fixed: Mutex::new(HashMap::new()),
            sliding: Mutex::new(HashMap::new()),
            buckets: Mutex::new(HashMap::new()),
        })
    }

    pub fn l1(&self) -> &Arc<TenantL1Cache> {
        &self.l1
    }
}

impl TenantBackendPort for InMemoryTenantBackend {
    fn kv_get<'a>(&'a self, key: &'a str) -> BoxFuture<'a, Result<Option<Bytes>, PgredisError>> {
        Box::pin(async move {
            let now = current_epoch_ms();
            match self.l1.get(key, now) {
                L1Lookup::Hit(val) => Ok(val),
                L1Lookup::Miss { generation } => {
                    let mut g = self.kv.lock();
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
            self.kv.lock().insert(
                key.to_owned(),
                MemKvItem {
                    raw: raw_json.clone(),
                    expires_at_ms: exp,
                },
            );
            self.l1.put(key, raw_json, exp, now, None);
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
            let existed = self.kv.lock().remove(key).is_some();
            self.l1.invalidate(key);
            Ok(existed)
        })
    }

    fn kv_ttl<'a>(&'a self, key: &'a str) -> BoxFuture<'a, Result<Option<i64>, PgredisError>> {
        Box::pin(async move {
            let now = current_epoch_ms();
            let mut g = self.kv.lock();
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
                let mut g = self.kv.lock();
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
            Ok(prev)
        })
    }

    fn kv_getdel<'a>(&'a self, key: &'a str) -> BoxFuture<'a, Result<Option<Bytes>, PgredisError>> {
        Box::pin(async move {
            let now = current_epoch_ms();
            let old = self.kv.lock().remove(key).and_then(|it| {
                if it.expires_at_ms.is_some_and(|exp| exp <= now) {
                    None
                } else {
                    Some(it.raw)
                }
            });
            self.l1.invalidate(key);
            Ok(old)
        })
    }

    fn kv_flush(&self) -> BoxFuture<'_, Result<usize, PgredisError>> {
        Box::pin(async move {
            let mut g = self.kv.lock();
            let n = g.len();
            g.clear();
            self.l1.invalidate_all();
            Ok(n)
        })
    }

    fn cleanup_expired(&self, _limit: i64) -> BoxFuture<'_, Result<usize, PgredisError>> {
        Box::pin(async move {
            let now = current_epoch_ms();
            let mut g = self.kv.lock();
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

    fn shutdown(&self) {}
}

// ─── Prometheus Metrics Collector (`supacloud_pgredis_*`) ────────────────────

const DURATION_BUCKETS_MS: [f64; 10] = [
    1.0, 5.0, 10.0, 25.0, 50.0, 100.0, 250.0, 500.0, 1_000.0, 5_000.0,
];

#[derive(Default)]
struct HistogramState {
    buckets: [u64; 10],
    sum: f64,
    count: u64,
}

#[derive(Default)]
pub struct PgredisMetricsCollector {
    ops: Mutex<BTreeMap<(String, String), u64>>,
    durations: Mutex<BTreeMap<String, HistogramState>>,
    invalidations: Mutex<BTreeMap<String, u64>>,
    tx_retries: AtomicU64,
    tx_retry_exhausted: AtomicU64,
}

impl PgredisMetricsCollector {
    pub fn record_cache_op(&self, op: &str, outcome: &str, duration_ms: f64) {
        *self
            .ops
            .lock()
            .entry((op.to_owned(), outcome.to_owned()))
            .or_insert(0) += 1;
        let mut d = self.durations.lock();
        let state = d.entry(op.to_owned()).or_default();
        state.count += 1;
        state.sum += duration_ms;
        for (idx, b) in DURATION_BUCKETS_MS.iter().enumerate() {
            if duration_ms <= *b {
                state.buckets[idx] += 1;
            }
        }
    }

    pub fn record_invalidation_publish(&self, op: &str) {
        *self.invalidations.lock().entry(op.to_owned()).or_insert(0) += 1;
    }

    pub fn record_tx_retry(&self) {
        self.tx_retries.fetch_add(1, Ordering::Relaxed);
    }

    pub fn record_tx_retry_exhausted(&self) {
        self.tx_retry_exhausted.fetch_add(1, Ordering::Relaxed);
    }

    pub fn render_prometheus(
        &self,
        snap: &TenantCacheRegistrySnapshot,
        cross_instance: bool,
        db_in_flight: usize,
        db_limit: usize,
    ) -> String {
        let mut lines = Vec::with_capacity(64);
        lines.push("# HELP supacloud_pgredis_cache_operations_total Cache data-plane operations by op and outcome.".to_owned());
        lines.push("# TYPE supacloud_pgredis_cache_operations_total counter".to_owned());
        for ((op, outcome), count) in self.ops.lock().iter() {
            lines.push(format!(
                "supacloud_pgredis_cache_operations_total{{op=\"{op}\",outcome=\"{outcome}\"}} {count}"
            ));
        }

        lines.push("# HELP supacloud_pgredis_cache_operation_duration_ms Cache operation duration in milliseconds.".to_owned());
        lines.push("# TYPE supacloud_pgredis_cache_operation_duration_ms histogram".to_owned());
        for (op, state) in self.durations.lock().iter() {
            for (idx, bucket) in DURATION_BUCKETS_MS.iter().enumerate() {
                lines.push(format!(
                    "supacloud_pgredis_cache_operation_duration_ms_bucket{{op=\"{op}\",le=\"{bucket}\"}} {}",
                    state.buckets[idx]
                ));
            }
            lines.push(format!(
                "supacloud_pgredis_cache_operation_duration_ms_bucket{{op=\"{op}\",le=\"+Inf\"}} {}",
                state.count
            ));
            lines.push(format!(
                "supacloud_pgredis_cache_operation_duration_ms_sum{{op=\"{op}\"}} {}",
                state.sum
            ));
            lines.push(format!(
                "supacloud_pgredis_cache_operation_duration_ms_count{{op=\"{op}\"}} {}",
                state.count
            ));
        }

        lines.push("# HELP supacloud_pgredis_invalidation_publishes_total Cross-instance invalidation notifications published.".to_owned());
        lines.push("# TYPE supacloud_pgredis_invalidation_publishes_total counter".to_owned());
        for (op, count) in self.invalidations.lock().iter() {
            lines.push(format!(
                "supacloud_pgredis_invalidation_publishes_total{{op=\"{op}\"}} {count}"
            ));
        }

        let l1_reads = snap.l1.hits + snap.l1.misses;
        let hit_ratio = if l1_reads == 0 {
            0.0
        } else {
            (snap.l1.hits as f64) / (l1_reads as f64)
        };
        lines.extend([
            "# HELP supacloud_pgredis_transaction_retries_total Transactions retried after a serialization failure.".to_owned(),
            "# TYPE supacloud_pgredis_transaction_retries_total counter".to_owned(),
            format!("supacloud_pgredis_transaction_retries_total {}", self.tx_retries.load(Ordering::Relaxed)),
            "# HELP supacloud_pgredis_transaction_retry_exhausted_total Transactions that exhausted serialization retries.".to_owned(),
            "# TYPE supacloud_pgredis_transaction_retry_exhausted_total counter".to_owned(),
            format!("supacloud_pgredis_transaction_retry_exhausted_total {}", self.tx_retry_exhausted.load(Ordering::Relaxed)),
            "# HELP supacloud_pgredis_cross_instance_invalidation Whether cross-instance invalidation is enabled.".to_owned(),
            "# TYPE supacloud_pgredis_cross_instance_invalidation gauge".to_owned(),
            format!("supacloud_pgredis_cross_instance_invalidation {}", usize::from(cross_instance)),
            "# HELP supacloud_pgredis_active_tenants Tenants with a live cache backend.".to_owned(),
            "# TYPE supacloud_pgredis_active_tenants gauge".to_owned(),
            format!("supacloud_pgredis_active_tenants {}", snap.active_tenants),
            "# HELP supacloud_pgredis_tenant_capacity Maximum number of tenant cache backends.".to_owned(),
            "# TYPE supacloud_pgredis_tenant_capacity gauge".to_owned(),
            format!("supacloud_pgredis_tenant_capacity {}", snap.max_tenants),
            "# HELP supacloud_pgredis_l1_max_entries Configured maximum L1 entries per tenant.".to_owned(),
            "# TYPE supacloud_pgredis_l1_max_entries gauge".to_owned(),
            format!("supacloud_pgredis_l1_max_entries {}", snap.l1.max_entries),
            "# HELP supacloud_pgredis_l1_hits L1 read hits across tenant caches currently held.".to_owned(),
            "# TYPE supacloud_pgredis_l1_hits gauge".to_owned(),
            format!("supacloud_pgredis_l1_hits {}", snap.l1.hits),
            "# HELP supacloud_pgredis_l1_misses L1 read misses across tenant caches currently held.".to_owned(),
            "# TYPE supacloud_pgredis_l1_misses gauge".to_owned(),
            format!("supacloud_pgredis_l1_misses {}", snap.l1.misses),
            "# HELP supacloud_pgredis_l1_hit_ratio L1 hit ratio across tenant caches currently held (0 when no reads).".to_owned(),
            "# TYPE supacloud_pgredis_l1_hit_ratio gauge".to_owned(),
            format!("supacloud_pgredis_l1_hit_ratio {hit_ratio}"),
            "# HELP supacloud_pgredis_l1_negative_hits Reads served from a cached L2 miss across tenant caches currently held.".to_owned(),
            "# TYPE supacloud_pgredis_l1_negative_hits gauge".to_owned(),
            format!("supacloud_pgredis_l1_negative_hits {}", snap.l1.negative_hits),
            "# HELP supacloud_pgredis_l1_inflight_reads Reads currently coalesced into an in-flight query.".to_owned(),
            "# TYPE supacloud_pgredis_l1_inflight_reads gauge".to_owned(),
            format!("supacloud_pgredis_l1_inflight_reads {}", snap.l1.inflight_reads),
            "# HELP supacloud_pgredis_l1_coalesced_reads Reads that joined an in-flight query for the same key.".to_owned(),
            "# TYPE supacloud_pgredis_l1_coalesced_reads gauge".to_owned(),
            format!("supacloud_pgredis_l1_coalesced_reads {}", snap.l1.coalesced_reads),
            "# HELP supacloud_pgredis_l1_bytes Approximate bytes held across tenant L1 caches currently held.".to_owned(),
            "# TYPE supacloud_pgredis_l1_bytes gauge".to_owned(),
            format!("supacloud_pgredis_l1_bytes {}", snap.l1.bytes),
            "# HELP supacloud_pgredis_l1_paused_tenants Tenants whose L1 is paused because the invalidation listener is unhealthy.".to_owned(),
            "# TYPE supacloud_pgredis_l1_paused_tenants gauge".to_owned(),
            format!("supacloud_pgredis_l1_paused_tenants {}", snap.l1.paused_tenants),
            "# HELP supacloud_pgredis_database_operations_in_flight Tenant database operations currently holding a budget permit.".to_owned(),
            "# TYPE supacloud_pgredis_database_operations_in_flight gauge".to_owned(),
            format!("supacloud_pgredis_database_operations_in_flight {db_in_flight}"),
            "# HELP supacloud_pgredis_database_operation_limit Aggregate database operation budget (0 means no explicit budget).".to_owned(),
            "# TYPE supacloud_pgredis_database_operation_limit gauge".to_owned(),
            format!("supacloud_pgredis_database_operation_limit {db_limit}"),
        ]);
        format!(
            "{}
",
            lines.join(
                "
"
            )
        )
    }
}

// ─── Multi-Tenant Registry with LRU Eviction & Lease Draining ────────────────

struct RegistryEntry {
    project_ref: String,
    fingerprint: String,
    backend: Arc<dyn TenantBackendPort>,
    leases: AtomicUsize,
    last_used_ms: AtomicU64,
    retiring: AtomicBool,
}

pub struct TenantCacheLease {
    entry: Arc<RegistryEntry>,
}

impl std::ops::Deref for TenantCacheLease {
    type Target = dyn TenantBackendPort;
    fn deref(&self) -> &Self::Target {
        &*self.entry.backend
    }
}

impl Drop for TenantCacheLease {
    fn drop(&mut self) {
        let now = current_epoch_ms();
        self.entry.last_used_ms.store(now, Ordering::Relaxed);
        let prev = self.entry.leases.fetch_sub(1, Ordering::AcqRel);
        if prev == 1 && self.entry.retiring.load(Ordering::Acquire) {
            self.entry.backend.shutdown();
        }
    }
}

#[derive(Debug, Clone, Serialize)]
pub struct TenantSummary {
    #[serde(rename = "projectRef")]
    pub project_ref: String,
    pub leases: usize,
    #[serde(rename = "lastUsedAt")]
    pub last_used_at: String,
}

#[derive(Debug, Clone, Serialize)]
pub struct AggregatedL1Snapshot {
    pub enabled: bool,
    #[serde(rename = "maxEntries")]
    pub max_entries: usize,
    #[serde(rename = "ttlMs")]
    pub ttl_ms: u64,
    pub hits: u64,
    pub misses: u64,
    #[serde(rename = "negativeHits")]
    pub negative_hits: u64,
    #[serde(rename = "inflightReads")]
    pub inflight_reads: usize,
    #[serde(rename = "coalescedReads")]
    pub coalesced_reads: u64,
    pub bytes: usize,
    #[serde(rename = "pausedTenants")]
    pub paused_tenants: usize,
}

#[derive(Debug, Clone, Serialize)]
pub struct TenantCacheRegistrySnapshot {
    #[serde(rename = "activeTenants")]
    pub active_tenants: usize,
    #[serde(rename = "maxTenants")]
    pub max_tenants: usize,
    #[serde(rename = "connectionsPerTenant")]
    pub connections_per_tenant: usize,
    pub l1: AggregatedL1Snapshot,
    pub tenants: Vec<TenantSummary>,
}

#[derive(Debug, Clone, Serialize)]
pub struct TenantCacheProjectStatus {
    #[serde(rename = "projectRef")]
    pub project_ref: String,
    pub configured: bool,
    pub active: bool,
    #[serde(rename = "configurationCurrent")]
    pub configuration_current: bool,
    pub leases: usize,
    #[serde(rename = "lastUsedAt")]
    pub last_used_at: Option<String>,
}

#[derive(Debug, Clone)]
pub struct PgredisConfig {
    pub tenants_dir: PathBuf,
    pub signing_secret: String,
    pub admin_token: String,
    pub capability_max_ttl_ms: u64,
    pub max_value_bytes: usize,
    pub max_ttl_ms: u64,
    pub max_keys_per_request: usize,
    pub max_tenants: usize,
    pub connections_per_tenant: usize,
    pub tenant_idle_ms: u64,
    pub cross_instance_invalidation: bool,
    pub max_total_connections: Option<usize>,
    pub l1: TenantL1Options,
}

impl PgredisConfig {
    pub fn from_env(fallback_internal_token: Option<&str>) -> Self {
        let signing_secret = std::env::var("PGREDIS_RUNTIME_INTERNAL_TOKEN")
            .ok()
            .filter(|s| !s.trim().is_empty())
            .or_else(|| fallback_internal_token.map(str::to_owned))
            .unwrap_or_default();
        let admin_token = std::env::var("PGREDIS_RUNTIME_ADMIN_TOKEN")
            .ok()
            .filter(|s| !s.trim().is_empty())
            .unwrap_or_else(|| signing_secret.clone());
        let single_instance = std::env::var("PGREDIS_RUNTIME_SINGLE_INSTANCE")
            .ok()
            .is_some_and(|v| {
                matches!(v.trim().to_ascii_lowercase().as_str(), "1" | "true" | "yes")
            });
        Self {
            tenants_dir: PathBuf::from(
                std::env::var("PGREDIS_RUNTIME_TENANTS_DIR")
                    .unwrap_or_else(|_| "/etc/supabase/pgredis-tenants".to_owned()),
            ),
            signing_secret,
            admin_token,
            capability_max_ttl_ms: std::env::var("PGREDIS_RUNTIME_CAPABILITY_MAX_TTL_MS")
                .ok()
                .and_then(|v| v.parse().ok())
                .unwrap_or(600_000),
            max_value_bytes: std::env::var("PGREDIS_RUNTIME_MAX_VALUE_BYTES")
                .ok()
                .and_then(|v| v.parse().ok())
                .unwrap_or(1_048_576),
            max_ttl_ms: std::env::var("PGREDIS_RUNTIME_MAX_TTL_MS")
                .ok()
                .and_then(|v| v.parse().ok())
                .unwrap_or(86_400_000 * 30),
            max_keys_per_request: std::env::var("PGREDIS_RUNTIME_MAX_KEYS_PER_REQUEST")
                .ok()
                .and_then(|v| v.parse().ok())
                .unwrap_or(100),
            max_tenants: std::env::var("PGREDIS_RUNTIME_MAX_TENANTS")
                .ok()
                .and_then(|v| v.parse().ok())
                .unwrap_or(128),
            connections_per_tenant: std::env::var("PGREDIS_RUNTIME_CONNECTIONS_PER_TENANT")
                .ok()
                .and_then(|v| v.parse().ok())
                .unwrap_or(2),
            tenant_idle_ms: std::env::var("PGREDIS_RUNTIME_TENANT_IDLE_MS")
                .ok()
                .and_then(|v| v.parse().ok())
                .unwrap_or(300_000),
            cross_instance_invalidation: !single_instance,
            max_total_connections: std::env::var("PGREDIS_RUNTIME_MAX_TOTAL_CONNECTIONS")
                .ok()
                .and_then(|v| v.parse().ok()),
            l1: TenantL1Options {
                max_entries: std::env::var("PGREDIS_RUNTIME_L1_MAX_ENTRIES")
                    .ok()
                    .and_then(|v| v.parse().ok())
                    .unwrap_or(2_000),
                ttl_ms: std::env::var("PGREDIS_RUNTIME_L1_TTL_MS")
                    .ok()
                    .and_then(|v| v.parse().ok())
                    .unwrap_or(30_000),
                negative_ttl_ms: std::env::var("PGREDIS_RUNTIME_L1_NEGATIVE_TTL_MS")
                    .ok()
                    .and_then(|v| v.parse().ok())
                    .unwrap_or(0),
                max_bytes: std::env::var("PGREDIS_RUNTIME_L1_MAX_BYTES")
                    .ok()
                    .and_then(|v| v.parse().ok())
                    .unwrap_or(16 * 1024 * 1024),
                max_entry_bytes: std::env::var("PGREDIS_RUNTIME_L1_MAX_ENTRY_BYTES")
                    .ok()
                    .and_then(|v| v.parse().ok())
                    .unwrap_or(256 * 1024),
            },
        }
    }
}

pub type CustomBackendFactory = Arc<
    dyn Fn(
            &str,
            &TenantDatabaseConfig,
            &TenantL1Options,
        ) -> Result<Arc<dyn TenantBackendPort>, PgredisError>
        + Send
        + Sync,
>;

pub struct TenantCacheRegistry {
    pub config: PgredisConfig,
    pub metrics: Arc<PgredisMetricsCollector>,
    pub budget: Option<Arc<DatabaseBudget>>,
    entries: tokio::sync::Mutex<HashMap<String, Arc<RegistryEntry>>>,
    custom_factory: Option<CustomBackendFactory>,
}

impl TenantCacheRegistry {
    pub fn new(config: PgredisConfig, custom_factory: Option<CustomBackendFactory>) -> Self {
        let budget = config
            .max_total_connections
            .map(|limit| Arc::new(DatabaseBudget::new(limit)));
        Self {
            config,
            metrics: Arc::new(PgredisMetricsCollector::default()),
            budget,
            entries: tokio::sync::Mutex::new(HashMap::new()),
            custom_factory,
        }
    }

    pub fn in_memory_for_test(config: PgredisConfig) -> Self {
        let factory: CustomBackendFactory = Arc::new(|_ref, _db_cfg, l1_opts| {
            let backend: Arc<dyn TenantBackendPort> = InMemoryTenantBackend::new(l1_opts.clone());
            Ok(backend)
        });
        Self::new(config, Some(factory))
    }

    pub async fn active_count(&self) -> usize {
        self.entries.lock().await.len()
    }

    pub async fn acquire(&self, project_ref: &str) -> Result<TenantCacheLease, PgredisError> {
        let now_ms = current_epoch_ms();
        let db_cfg = load_tenant_database_config(&self.config.tenants_dir, project_ref)?;
        let mut map = self.entries.lock().await;

        // Sweep idle zero-lease entries first.
        let cutoff = now_ms.saturating_sub(self.config.tenant_idle_ms);
        let idle_refs: Vec<String> = map
            .iter()
            .filter_map(|(k, entry)| {
                if entry.leases.load(Ordering::Acquire) == 0
                    && entry.last_used_ms.load(Ordering::Relaxed) <= cutoff
                {
                    Some(k.clone())
                } else {
                    None
                }
            })
            .collect();
        for k in idle_refs {
            if let Some(retired) = map.remove(&k) {
                retired.retiring.store(true, Ordering::Release);
                retired.backend.shutdown();
            }
        }

        if let Some(existing) = map.get(project_ref) {
            if existing.fingerprint == db_cfg.fingerprint
                && !existing.retiring.load(Ordering::Acquire)
            {
                existing.leases.fetch_add(1, Ordering::AcqRel);
                existing.last_used_ms.store(now_ms, Ordering::Relaxed);
                return Ok(TenantCacheLease {
                    entry: existing.clone(),
                });
            }
            if let Some(old) = map.remove(project_ref) {
                old.retiring.store(true, Ordering::Release);
                if old.leases.load(Ordering::Acquire) == 0 {
                    old.backend.shutdown();
                }
            }
        }

        while map.len() >= self.config.max_tenants {
            let oldest = map
                .iter()
                .filter(|(_, e)| e.leases.load(Ordering::Acquire) == 0)
                .min_by_key(|(_, e)| e.last_used_ms.load(Ordering::Relaxed))
                .map(|(k, _)| k.clone());
            let Some(victim_key) = oldest else {
                return Err(PgredisError::Unavailable(
                    "pgredis runtime tenant capacity is temporarily exhausted".to_owned(),
                ));
            };
            if let Some(victim) = map.remove(&victim_key) {
                victim.retiring.store(true, Ordering::Release);
                victim.backend.shutdown();
            }
        }

        let backend: Arc<dyn TenantBackendPort> = if let Some(factory) = &self.custom_factory {
            factory(project_ref, &db_cfg, &self.config.l1)?
        } else {
            TenantPostgresBackend::connect(
                db_cfg.database_url.clone(),
                self.config.connections_per_tenant,
                self.config.l1.clone(),
                self.config.cross_instance_invalidation,
                self.budget.clone(),
                self.metrics.clone(),
            )
            .await?
        };

        let entry = Arc::new(RegistryEntry {
            project_ref: project_ref.to_owned(),
            fingerprint: db_cfg.fingerprint,
            backend,
            leases: AtomicUsize::new(1),
            last_used_ms: AtomicU64::new(now_ms),
            retiring: AtomicBool::new(false),
        });
        map.insert(project_ref.to_owned(), entry.clone());
        Ok(TenantCacheLease { entry })
    }

    pub async fn snapshot(&self) -> TenantCacheRegistrySnapshot {
        let map = self.entries.lock().await;
        let mut hits = 0_u64;
        let mut misses = 0_u64;
        let mut negative_hits = 0_u64;
        let mut inflight_reads = 0_usize;
        let mut coalesced_reads = 0_u64;
        let mut bytes = 0_usize;
        let mut paused_tenants = 0_usize;
        let mut tenants = Vec::with_capacity(map.len());
        for entry in map.values() {
            let s = entry.backend.l1_stats();
            hits += s.hits;
            misses += s.misses;
            negative_hits += s.negative_hits;
            inflight_reads += s.inflight_reads;
            coalesced_reads += s.coalesced_reads;
            bytes += s.bytes;
            if s.paused {
                paused_tenants += 1;
            }
            tenants.push(TenantSummary {
                project_ref: entry.project_ref.clone(),
                leases: entry.leases.load(Ordering::Acquire),
                last_used_at: format_iso8601_utc_ms(entry.last_used_ms.load(Ordering::Relaxed)),
            });
        }
        tenants.sort_by(|a, b| a.project_ref.cmp(&b.project_ref));
        TenantCacheRegistrySnapshot {
            active_tenants: map.len(),
            max_tenants: self.config.max_tenants,
            connections_per_tenant: self.config.connections_per_tenant,
            l1: AggregatedL1Snapshot {
                enabled: true,
                max_entries: self.config.l1.max_entries,
                ttl_ms: self.config.l1.ttl_ms,
                hits,
                misses,
                negative_hits,
                inflight_reads,
                coalesced_reads,
                bytes,
                paused_tenants,
            },
            tenants,
        }
    }

    pub async fn project_status(
        &self,
        project_ref: &str,
    ) -> Result<TenantCacheProjectStatus, PgredisError> {
        let cfg = match load_tenant_database_config(&self.config.tenants_dir, project_ref) {
            Ok(c) => c,
            Err(PgredisError::NotFound(_)) => {
                return Ok(TenantCacheProjectStatus {
                    project_ref: project_ref.to_owned(),
                    configured: false,
                    active: false,
                    configuration_current: false,
                    leases: 0,
                    last_used_at: None,
                });
            }
            Err(other) => return Err(other),
        };
        let map = self.entries.lock().await;
        let entry = map.get(project_ref);
        Ok(TenantCacheProjectStatus {
            project_ref: project_ref.to_owned(),
            configured: true,
            active: entry.is_some(),
            configuration_current: entry.is_none_or(|e| e.fingerprint == cfg.fingerprint),
            leases: entry.map_or(0, |e| e.leases.load(Ordering::Acquire)),
            last_used_at: entry
                .map(|e| format_iso8601_utc_ms(e.last_used_ms.load(Ordering::Relaxed))),
        })
    }

    pub async fn sweep_expired(&self, limit: i64) -> usize {
        let entries: Vec<Arc<RegistryEntry>> = {
            let map = self.entries.lock().await;
            map.values().cloned().collect()
        };
        let mut total = 0;
        for entry in entries {
            if entry.retiring.load(Ordering::Acquire) {
                continue;
            }
            if let Ok(n) = entry.backend.cleanup_expired(limit).await {
                total += n;
            }
        }
        total
    }
}

// ─── Zero-Copy HTTP Request Dispatchers (`/internal/v1/cache` & `/ratelimit`) ─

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

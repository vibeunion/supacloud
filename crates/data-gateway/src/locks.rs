use crate::capability::{format_iso8601_utc_ms, ms_to_system_time, system_time_to_ms};
use crate::gateway::{current_epoch_ms, BoxFuture};
use crate::pgredis::TenantCacheRegistry;
use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::{BTreeMap, HashMap};
use std::sync::Arc;
use std::time::SystemTime;
use thiserror::Error;
use uuid::Uuid;

const DEFAULT_LOCK_TTL_MS: u64 = 30_000;
const MAX_LOCK_TTL_MS: u64 = 3_600_000;
const DEFAULT_IDEM_TTL_MS: u64 = 86_400_000;
const MAX_IDEM_TTL_MS: u64 = 30 * 86_400_000;

#[derive(Debug, Error)]
pub enum LockError {
    #[error("{0}")]
    Validation(String),
    #[error("Project '{0}' was not found")]
    ProjectNotFound(String),
    #[error("Lock data plane is temporarily unavailable: {0}")]
    Unavailable(String),
}

#[derive(Debug, Clone, Deserialize)]
pub struct AcquireLockInput {
    pub key: String,
    pub owner: Option<String>,
    pub ttl_ms: Option<u64>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct RenewLockInput {
    pub key: String,
    pub owner: String,
    pub ttl_ms: Option<u64>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct ReleaseLockInput {
    pub key: String,
    pub owner: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct AcquireLockResult {
    pub acquired: bool,
    pub key: String,
    pub owner: Option<String>,
    pub fencing_token: Option<i64>,
    pub expires_at: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub retry_after_ms: Option<u64>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct ReleaseLockResult {
    pub released: bool,
    pub key: String,
}

#[derive(Debug, Clone, Deserialize)]
pub struct IdempotencyBeginInput {
    pub key: String,
    pub request_hash: String,
    pub ttl_ms: Option<u64>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct IdempotencyCompleteInput {
    pub key: String,
    pub status_code: u16,
    pub headers: Option<BTreeMap<String, String>>,
    pub body: Option<Value>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct IdempotencyFailInput {
    pub key: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct IdempotencyBeginResult {
    pub state: String,
    pub key: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub expires_at: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub status_code: Option<u16>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub headers: Option<BTreeMap<String, String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub body: Option<Value>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct IdempotencyCompleteResult {
    pub completed: bool,
    pub key: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct IdempotencyFailResult {
    pub deleted: bool,
    pub key: String,
}

fn validate_key(raw: &str, label: &str, max_len: usize) -> Result<String, LockError> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.chars().count() > max_len {
        return Err(LockError::Validation(format!(
            "{label} must be between 1 and {max_len} characters"
        )));
    }
    Ok(trimmed.to_owned())
}

fn clamp_ttl(ttl_ms: Option<u64>, fallback: u64, max: u64) -> u64 {
    match ttl_ms {
        Some(v) => v.clamp(100, max),
        None => fallback,
    }
}

pub trait DistributedLockPort: Send + Sync {
    fn acquire<'a>(
        &'a self,
        project_ref: &'a str,
        input: AcquireLockInput,
        now_ms: u64,
    ) -> BoxFuture<'a, Result<AcquireLockResult, LockError>>;

    fn renew<'a>(
        &'a self,
        project_ref: &'a str,
        input: RenewLockInput,
        now_ms: u64,
    ) -> BoxFuture<'a, Result<AcquireLockResult, LockError>>;

    fn release<'a>(
        &'a self,
        project_ref: &'a str,
        input: ReleaseLockInput,
    ) -> BoxFuture<'a, Result<ReleaseLockResult, LockError>>;

    fn begin_idempotency<'a>(
        &'a self,
        project_ref: &'a str,
        input: IdempotencyBeginInput,
        now_ms: u64,
    ) -> BoxFuture<'a, Result<IdempotencyBeginResult, LockError>>;

    fn complete_idempotency<'a>(
        &'a self,
        project_ref: &'a str,
        input: IdempotencyCompleteInput,
    ) -> BoxFuture<'a, Result<IdempotencyCompleteResult, LockError>>;

    fn fail_idempotency<'a>(
        &'a self,
        project_ref: &'a str,
        input: IdempotencyFailInput,
    ) -> BoxFuture<'a, Result<IdempotencyFailResult, LockError>>;
}

#[derive(Debug, Clone)]
struct MemoryLockRow {
    owner: String,
    fencing_token: i64,
    expires_at_ms: u64,
}

#[derive(Debug, Clone)]
struct MemoryIdemRow {
    request_hash: String,
    completed: bool,
    status_code: Option<u16>,
    headers: BTreeMap<String, String>,
    body: Value,
    expires_at_ms: u64,
}

#[derive(Default)]
pub struct InMemoryLockStore {
    locks: Mutex<HashMap<(String, String), MemoryLockRow>>,
    idem: Mutex<HashMap<(String, String), MemoryIdemRow>>,
}

impl DistributedLockPort for InMemoryLockStore {
    fn acquire<'a>(
        &'a self,
        project_ref: &'a str,
        input: AcquireLockInput,
        now_ms: u64,
    ) -> BoxFuture<'a, Result<AcquireLockResult, LockError>> {
        Box::pin(async move {
            let key = validate_key(&input.key, "lock key", 512)?;
            let owner = match input
                .owner
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                Some(explicit) => validate_key(explicit, "lock owner", 256)?,
                None => format!("owner_{}", Uuid::new_v4().simple()),
            };
            let ttl_ms = clamp_ttl(input.ttl_ms, DEFAULT_LOCK_TTL_MS, MAX_LOCK_TTL_MS);
            let expires_at_ms = now_ms.saturating_add(ttl_ms);

            let mut guard = self.locks.lock();
            let composite = (project_ref.to_owned(), key.clone());
            if let Some(existing) = guard.get_mut(&composite) {
                if existing.expires_at_ms <= now_ms || existing.owner == owner {
                    existing.owner = owner.clone();
                    existing.fencing_token = existing.fencing_token.saturating_add(1);
                    existing.expires_at_ms = expires_at_ms;
                    return Ok(AcquireLockResult {
                        acquired: true,
                        key,
                        owner: Some(owner),
                        fencing_token: Some(existing.fencing_token),
                        expires_at: Some(format_iso8601_utc_ms(expires_at_ms)),
                        retry_after_ms: None,
                    });
                }
                return Ok(AcquireLockResult {
                    acquired: false,
                    key,
                    owner: Some(existing.owner.clone()),
                    fencing_token: None,
                    expires_at: Some(format_iso8601_utc_ms(existing.expires_at_ms)),
                    retry_after_ms: Some(existing.expires_at_ms.saturating_sub(now_ms)),
                });
            }

            guard.insert(
                composite,
                MemoryLockRow {
                    owner: owner.clone(),
                    fencing_token: 1,
                    expires_at_ms,
                },
            );
            Ok(AcquireLockResult {
                acquired: true,
                key,
                owner: Some(owner),
                fencing_token: Some(1),
                expires_at: Some(format_iso8601_utc_ms(expires_at_ms)),
                retry_after_ms: None,
            })
        })
    }

    fn renew<'a>(
        &'a self,
        project_ref: &'a str,
        input: RenewLockInput,
        now_ms: u64,
    ) -> BoxFuture<'a, Result<AcquireLockResult, LockError>> {
        Box::pin(async move {
            let key = validate_key(&input.key, "lock key", 512)?;
            let owner = validate_key(&input.owner, "lock owner", 256)?;
            let ttl_ms = clamp_ttl(input.ttl_ms, DEFAULT_LOCK_TTL_MS, MAX_LOCK_TTL_MS);
            let expires_at_ms = now_ms.saturating_add(ttl_ms);

            let mut guard = self.locks.lock();
            if let Some(existing) = guard.get_mut(&(project_ref.to_owned(), key.clone())) {
                if existing.owner == owner && existing.expires_at_ms > now_ms {
                    existing.expires_at_ms = expires_at_ms;
                    return Ok(AcquireLockResult {
                        acquired: true,
                        key,
                        owner: Some(owner),
                        fencing_token: Some(existing.fencing_token),
                        expires_at: Some(format_iso8601_utc_ms(expires_at_ms)),
                        retry_after_ms: None,
                    });
                }
            }
            Ok(AcquireLockResult {
                acquired: false,
                key,
                owner: None,
                fencing_token: None,
                expires_at: None,
                retry_after_ms: None,
            })
        })
    }

    fn release<'a>(
        &'a self,
        project_ref: &'a str,
        input: ReleaseLockInput,
    ) -> BoxFuture<'a, Result<ReleaseLockResult, LockError>> {
        Box::pin(async move {
            let key = validate_key(&input.key, "lock key", 512)?;
            let owner = validate_key(&input.owner, "lock owner", 256)?;
            let mut guard = self.locks.lock();
            let composite = (project_ref.to_owned(), key.clone());
            let mut released = false;
            if let Some(existing) = guard.get_mut(&composite) {
                if !existing.owner.is_empty() && existing.owner == owner {
                    existing.owner.clear();
                    existing.expires_at_ms = 0;
                    released = true;
                }
            }
            Ok(ReleaseLockResult { released, key })
        })
    }

    fn begin_idempotency<'a>(
        &'a self,
        project_ref: &'a str,
        input: IdempotencyBeginInput,
        now_ms: u64,
    ) -> BoxFuture<'a, Result<IdempotencyBeginResult, LockError>> {
        Box::pin(async move {
            let key = validate_key(&input.key, "idempotency key", 512)?;
            let request_hash = validate_key(&input.request_hash, "request_hash", 256)?;
            let ttl_ms = clamp_ttl(input.ttl_ms, DEFAULT_IDEM_TTL_MS, MAX_IDEM_TTL_MS);
            let expires_at_ms = now_ms.saturating_add(ttl_ms);

            let mut guard = self.idem.lock();
            let composite = (project_ref.to_owned(), key.clone());
            if guard
                .get(&composite)
                .is_some_and(|row| row.expires_at_ms <= now_ms)
            {
                guard.remove(&composite);
            }

            if let Some(existing) = guard.get(&composite) {
                if existing.request_hash != request_hash {
                    return Ok(IdempotencyBeginResult {
                        state: "mismatch".to_owned(),
                        key,
                        expires_at: None,
                        status_code: None,
                        headers: None,
                        body: None,
                    });
                }
                if !existing.completed {
                    return Ok(IdempotencyBeginResult {
                        state: "in_progress".to_owned(),
                        key,
                        expires_at: Some(format_iso8601_utc_ms(existing.expires_at_ms)),
                        status_code: None,
                        headers: None,
                        body: None,
                    });
                }
                return Ok(IdempotencyBeginResult {
                    state: "replayed".to_owned(),
                    key,
                    expires_at: Some(format_iso8601_utc_ms(existing.expires_at_ms)),
                    status_code: Some(existing.status_code.unwrap_or(200)),
                    headers: Some(existing.headers.clone()),
                    body: Some(existing.body.clone()),
                });
            }

            guard.insert(
                composite,
                MemoryIdemRow {
                    request_hash,
                    completed: false,
                    status_code: None,
                    headers: BTreeMap::new(),
                    body: Value::Null,
                    expires_at_ms,
                },
            );
            Ok(IdempotencyBeginResult {
                state: "acquired".to_owned(),
                key,
                expires_at: Some(format_iso8601_utc_ms(expires_at_ms)),
                status_code: None,
                headers: None,
                body: None,
            })
        })
    }

    fn complete_idempotency<'a>(
        &'a self,
        project_ref: &'a str,
        input: IdempotencyCompleteInput,
    ) -> BoxFuture<'a, Result<IdempotencyCompleteResult, LockError>> {
        Box::pin(async move {
            let key = validate_key(&input.key, "idempotency key", 512)?;
            let status_code = input.status_code.clamp(100, 599);
            let mut guard = self.idem.lock();
            if let Some(existing) = guard.get_mut(&(project_ref.to_owned(), key.clone())) {
                existing.completed = true;
                existing.status_code = Some(status_code);
                existing.headers = input.headers.unwrap_or_default();
                existing.body = input.body.unwrap_or(Value::Null);
                return Ok(IdempotencyCompleteResult {
                    completed: true,
                    key,
                });
            }
            Ok(IdempotencyCompleteResult {
                completed: false,
                key,
            })
        })
    }

    fn fail_idempotency<'a>(
        &'a self,
        project_ref: &'a str,
        input: IdempotencyFailInput,
    ) -> BoxFuture<'a, Result<IdempotencyFailResult, LockError>> {
        Box::pin(async move {
            let key = validate_key(&input.key, "idempotency key", 512)?;
            let mut guard = self.idem.lock();
            let composite = (project_ref.to_owned(), key.clone());
            let should_delete = guard.get(&composite).is_some_and(|row| !row.completed);
            if should_delete {
                guard.remove(&composite);
            }
            Ok(IdempotencyFailResult {
                deleted: should_delete,
                key,
            })
        })
    }
}

/// Hybrid Tenant-Isolated Postgres Lock & Idempotency Store:
/// - Prefers the tenant's own `role_<ref>` database connection pool in `TenantCacheRegistry`
///   (`public.supacloud_distributed_locks` & `public.supacloud_idempotency_keys`), achieving
///   100% tenant isolation and zero control-plane database dependency.
/// - Falls back to the control-plane Postgres client (`project_distributed_locks` &
///   `project_idempotency_keys`) or `InMemoryLockStore` when `<ref>_pgredis.env` is absent.
pub struct TenantPostgresLockStore {
    pub tenant_registry: Arc<TenantCacheRegistry>,
    pub control_db_dsn: Option<String>,
    pub fallback_memory: InMemoryLockStore,
    control_client: tokio::sync::Mutex<Option<Arc<tokio_postgres::Client>>>,
    control_schema_ready: tokio::sync::OnceCell<()>,
}

impl TenantPostgresLockStore {
    pub fn new(tenant_registry: Arc<TenantCacheRegistry>, control_db_dsn: Option<String>) -> Self {
        Self {
            tenant_registry,
            control_db_dsn,
            fallback_memory: InMemoryLockStore::default(),
            control_client: tokio::sync::Mutex::new(None),
            control_schema_ready: tokio::sync::OnceCell::new(),
        }
    }

    async fn get_control_client(&self) -> Result<Option<Arc<tokio_postgres::Client>>, LockError> {
        let Some(dsn) = &self.control_db_dsn else {
            return Ok(None);
        };
        let mut guard = self.control_client.lock().await;
        if let Some(existing) = guard.as_ref() {
            if !existing.is_closed() {
                return Ok(Some(existing.clone()));
            }
        }
        let (client, conn) = tokio_postgres::connect(dsn, tokio_postgres::NoTls)
            .await
            .map_err(|e| LockError::Unavailable(e.to_string()))?;
        tokio::spawn(async move {
            let _ = conn.await;
        });
        let arc = Arc::new(client);
        *guard = Some(arc.clone());
        Ok(Some(arc))
    }

    async fn ensure_control_schema(
        &self,
        client: &tokio_postgres::Client,
    ) -> Result<(), LockError> {
        self.control_schema_ready
            .get_or_try_init(|| async {
                client
                    .batch_execute(
                        "CREATE TABLE IF NOT EXISTS project_distributed_locks (
                            project_ref text NOT NULL,
                            lock_key text NOT NULL,
                            owner text NOT NULL,
                            fencing_token bigint NOT NULL DEFAULT 1,
                            expires_at timestamptz NOT NULL,
                            updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
                            PRIMARY KEY (project_ref, lock_key)
                        );
                        CREATE INDEX IF NOT EXISTS idx_proj_distributed_locks_exp
                            ON project_distributed_locks (expires_at);
                        CREATE TABLE IF NOT EXISTS project_idempotency_keys (
                            project_ref text NOT NULL,
                            idem_key text NOT NULL,
                            request_hash text NOT NULL,
                            status text NOT NULL CHECK (status IN ('in_progress', 'completed')),
                            status_code integer,
                            response_headers jsonb NOT NULL DEFAULT '{}'::jsonb,
                            response_body jsonb,
                            expires_at timestamptz NOT NULL,
                            created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
                            updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
                            PRIMARY KEY (project_ref, idem_key)
                        );
                        CREATE INDEX IF NOT EXISTS idx_proj_idempotency_exp
                            ON project_idempotency_keys (expires_at);",
                    )
                    .await
                    .map_err(|e| LockError::Unavailable(e.to_string()))
            })
            .await
            .map(|_| ())
    }
}

pub async fn execute_sql_lock_acquire(
    client: &tokio_postgres::Client,
    lock_table: &str,
    project_ref: &str,
    key: &str,
    owner: &str,
    now_ms: u64,
    expires_at_ms: u64,
) -> Result<AcquireLockResult, LockError> {
    let now_ts = ms_to_system_time(now_ms);
    let exp_ts = ms_to_system_time(expires_at_ms);
    let upsert_sql = format!(
        "INSERT INTO {lock_table} (project_ref, lock_key, owner, fencing_token, expires_at, updated_at)
         VALUES ($1, $2, $3, 1, $4, NOW())
         ON CONFLICT (project_ref, lock_key)
         DO UPDATE SET
           owner = EXCLUDED.owner,
           fencing_token = {lock_table}.fencing_token + 1,
           expires_at = EXCLUDED.expires_at,
           updated_at = NOW()
         WHERE {lock_table}.expires_at <= $5
            OR {lock_table}.owner = EXCLUDED.owner
         RETURNING owner, fencing_token, expires_at"
    );
    let rows = client
        .query(&upsert_sql, &[&project_ref, &key, &owner, &exp_ts, &now_ts])
        .await
        .map_err(|e| LockError::Unavailable(e.to_string()))?;
    if let Some(row) = rows.first() {
        let holder_owner: String = row.get(0);
        let fencing_token: i64 = row.get(1);
        let exp: SystemTime = row.get(2);
        return Ok(AcquireLockResult {
            acquired: true,
            key: key.to_owned(),
            owner: Some(holder_owner),
            fencing_token: Some(fencing_token),
            expires_at: Some(format_iso8601_utc_ms(system_time_to_ms(exp))),
            retry_after_ms: None,
        });
    }

    let select_sql = format!(
        "SELECT owner, expires_at FROM {lock_table}
         WHERE project_ref = $1 AND lock_key = $2 LIMIT 1"
    );
    let holder_rows = client
        .query(&select_sql, &[&project_ref, &key])
        .await
        .map_err(|e| LockError::Unavailable(e.to_string()))?;
    if let Some(holder) = holder_rows.first() {
        let holder_owner: String = holder.get(0);
        let exp: SystemTime = holder.get(1);
        let exp_ms = system_time_to_ms(exp);
        return Ok(AcquireLockResult {
            acquired: false,
            key: key.to_owned(),
            owner: Some(holder_owner),
            fencing_token: None,
            expires_at: Some(format_iso8601_utc_ms(exp_ms)),
            retry_after_ms: Some(exp_ms.saturating_sub(now_ms)),
        });
    }
    Ok(AcquireLockResult {
        acquired: false,
        key: key.to_owned(),
        owner: None,
        fencing_token: None,
        expires_at: None,
        retry_after_ms: None,
    })
}

pub async fn execute_sql_lock_renew(
    client: &tokio_postgres::Client,
    lock_table: &str,
    project_ref: &str,
    key: &str,
    owner: &str,
    now_ms: u64,
    expires_at_ms: u64,
) -> Result<AcquireLockResult, LockError> {
    let now_ts = ms_to_system_time(now_ms);
    let exp_ts = ms_to_system_time(expires_at_ms);
    let sql = format!(
        "UPDATE {lock_table}
         SET expires_at = $4, updated_at = NOW()
         WHERE project_ref = $1 AND lock_key = $2 AND owner = $3 AND expires_at > $5
         RETURNING owner, fencing_token, expires_at"
    );
    let rows = client
        .query(&sql, &[&project_ref, &key, &owner, &exp_ts, &now_ts])
        .await
        .map_err(|e| LockError::Unavailable(e.to_string()))?;
    if let Some(row) = rows.first() {
        let holder_owner: String = row.get(0);
        let fencing_token: i64 = row.get(1);
        let exp: SystemTime = row.get(2);
        return Ok(AcquireLockResult {
            acquired: true,
            key: key.to_owned(),
            owner: Some(holder_owner),
            fencing_token: Some(fencing_token),
            expires_at: Some(format_iso8601_utc_ms(system_time_to_ms(exp))),
            retry_after_ms: None,
        });
    }
    Ok(AcquireLockResult {
        acquired: false,
        key: key.to_owned(),
        owner: None,
        fencing_token: None,
        expires_at: None,
        retry_after_ms: None,
    })
}

pub async fn execute_sql_lock_release(
    client: &tokio_postgres::Client,
    lock_table: &str,
    project_ref: &str,
    key: &str,
    owner: &str,
) -> Result<ReleaseLockResult, LockError> {
    let sql = format!(
        "UPDATE {lock_table}
         SET owner = '', expires_at = to_timestamp(0), updated_at = NOW()
         WHERE project_ref = $1 AND lock_key = $2 AND owner = $3 AND owner <> ''
         RETURNING lock_key"
    );
    let rows = client
        .query(&sql, &[&project_ref, &key, &owner])
        .await
        .map_err(|e| LockError::Unavailable(e.to_string()))?;
    Ok(ReleaseLockResult {
        released: !rows.is_empty(),
        key: key.to_owned(),
    })
}

pub async fn execute_sql_idempotency_begin(
    client: &tokio_postgres::Client,
    idem_table: &str,
    project_ref: &str,
    key: &str,
    request_hash: &str,
    now_ms: u64,
    expires_at_ms: u64,
) -> Result<IdempotencyBeginResult, LockError> {
    let now_ts = ms_to_system_time(now_ms);
    let exp_ts = ms_to_system_time(expires_at_ms);
    let purge_sql = format!(
        "DELETE FROM {idem_table}
         WHERE project_ref = $1 AND idem_key = $2 AND expires_at <= $3"
    );
    client
        .execute(&purge_sql, &[&project_ref, &key, &now_ts])
        .await
        .map_err(|e| LockError::Unavailable(e.to_string()))?;

    let insert_sql = format!(
        "INSERT INTO {idem_table} (project_ref, idem_key, request_hash, status, expires_at)
         VALUES ($1, $2, $3, 'in_progress', $4)
         ON CONFLICT (project_ref, idem_key) DO NOTHING
         RETURNING expires_at"
    );
    let inserted = client
        .query(&insert_sql, &[&project_ref, &key, &request_hash, &exp_ts])
        .await
        .map_err(|e| LockError::Unavailable(e.to_string()))?;
    if !inserted.is_empty() {
        return Ok(IdempotencyBeginResult {
            state: "acquired".to_owned(),
            key: key.to_owned(),
            expires_at: Some(format_iso8601_utc_ms(expires_at_ms)),
            status_code: None,
            headers: None,
            body: None,
        });
    }

    let select_sql = format!(
        "SELECT request_hash, status, status_code, response_headers, response_body, expires_at
         FROM {idem_table}
         WHERE project_ref = $1 AND idem_key = $2
         LIMIT 1"
    );
    let existing = client
        .query(&select_sql, &[&project_ref, &key])
        .await
        .map_err(|e| LockError::Unavailable(e.to_string()))?;
    let Some(row) = existing.first() else {
        return Ok(IdempotencyBeginResult {
            state: "in_progress".to_owned(),
            key: key.to_owned(),
            expires_at: None,
            status_code: None,
            headers: None,
            body: None,
        });
    };
    let stored_hash: String = row.get(0);
    if stored_hash != request_hash {
        return Ok(IdempotencyBeginResult {
            state: "mismatch".to_owned(),
            key: key.to_owned(),
            expires_at: None,
            status_code: None,
            headers: None,
            body: None,
        });
    }
    let status: String = row.get(1);
    let exp: SystemTime = row.get(5);
    let exp_iso = format_iso8601_utc_ms(system_time_to_ms(exp));
    if status == "in_progress" {
        return Ok(IdempotencyBeginResult {
            state: "in_progress".to_owned(),
            key: key.to_owned(),
            expires_at: Some(exp_iso),
            status_code: None,
            headers: None,
            body: None,
        });
    }
    let status_code: Option<i32> = row.get(2);
    let headers_val: Value = row.get(3);
    let body_val: Option<Value> = row.get(4);
    let headers: BTreeMap<String, String> = serde_json::from_value(headers_val).unwrap_or_default();
    Ok(IdempotencyBeginResult {
        state: "replayed".to_owned(),
        key: key.to_owned(),
        expires_at: Some(exp_iso),
        status_code: Some(status_code.unwrap_or(200).clamp(100, 599) as u16),
        headers: Some(headers),
        body: Some(body_val.unwrap_or(Value::Null)),
    })
}

pub async fn execute_sql_idempotency_complete(
    client: &tokio_postgres::Client,
    idem_table: &str,
    project_ref: &str,
    key: &str,
    status_code: u16,
    headers: Option<BTreeMap<String, String>>,
    body: Option<Value>,
) -> Result<IdempotencyCompleteResult, LockError> {
    let code_i32 = i32::from(status_code.clamp(100, 599));
    let headers_json =
        serde_json::to_value(headers.unwrap_or_default()).unwrap_or_else(|_| serde_json::json!({}));
    let sql = format!(
        "UPDATE {idem_table}
         SET status = 'completed',
             status_code = $3,
             response_headers = $4,
             response_body = $5,
             updated_at = NOW()
         WHERE project_ref = $1 AND idem_key = $2
         RETURNING idem_key"
    );
    let rows = client
        .query(&sql, &[&project_ref, &key, &code_i32, &headers_json, &body])
        .await
        .map_err(|e| LockError::Unavailable(e.to_string()))?;
    Ok(IdempotencyCompleteResult {
        completed: !rows.is_empty(),
        key: key.to_owned(),
    })
}

pub async fn execute_sql_idempotency_fail(
    client: &tokio_postgres::Client,
    idem_table: &str,
    project_ref: &str,
    key: &str,
) -> Result<IdempotencyFailResult, LockError> {
    let sql = format!(
        "DELETE FROM {idem_table}
         WHERE project_ref = $1 AND idem_key = $2 AND status = 'in_progress'
         RETURNING idem_key"
    );
    let rows = client
        .query(&sql, &[&project_ref, &key])
        .await
        .map_err(|e| LockError::Unavailable(e.to_string()))?;
    Ok(IdempotencyFailResult {
        deleted: !rows.is_empty(),
        key: key.to_owned(),
    })
}

impl DistributedLockPort for TenantPostgresLockStore {
    fn acquire<'a>(
        &'a self,
        project_ref: &'a str,
        input: AcquireLockInput,
        now_ms: u64,
    ) -> BoxFuture<'a, Result<AcquireLockResult, LockError>> {
        Box::pin(async move {
            let key = validate_key(&input.key, "lock key", 512)?;
            let owner = match input
                .owner
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                Some(explicit) => validate_key(explicit, "lock owner", 256)?,
                None => format!("owner_{}", Uuid::new_v4().simple()),
            };
            let ttl_ms = clamp_ttl(input.ttl_ms, DEFAULT_LOCK_TTL_MS, MAX_LOCK_TTL_MS);
            let expires_at_ms = now_ms.saturating_add(ttl_ms);

            if let Ok(lease) = self.tenant_registry.acquire(project_ref).await {
                if let Some(res) = lease
                    .locks_acquire(project_ref, &key, &owner, now_ms, expires_at_ms)
                    .await
                {
                    return res;
                }
            }

            if let Some(client) = self.get_control_client().await? {
                self.ensure_control_schema(&client).await?;
                return execute_sql_lock_acquire(
                    &client,
                    "project_distributed_locks",
                    project_ref,
                    &key,
                    &owner,
                    now_ms,
                    expires_at_ms,
                )
                .await;
            }

            self.fallback_memory
                .acquire(
                    project_ref,
                    AcquireLockInput {
                        key,
                        owner: Some(owner),
                        ttl_ms: Some(ttl_ms),
                    },
                    now_ms,
                )
                .await
        })
    }

    fn renew<'a>(
        &'a self,
        project_ref: &'a str,
        input: RenewLockInput,
        now_ms: u64,
    ) -> BoxFuture<'a, Result<AcquireLockResult, LockError>> {
        Box::pin(async move {
            let key = validate_key(&input.key, "lock key", 512)?;
            let owner = validate_key(&input.owner, "lock owner", 256)?;
            let ttl_ms = clamp_ttl(input.ttl_ms, DEFAULT_LOCK_TTL_MS, MAX_LOCK_TTL_MS);
            let expires_at_ms = now_ms.saturating_add(ttl_ms);

            if let Ok(lease) = self.tenant_registry.acquire(project_ref).await {
                if let Some(res) = lease
                    .locks_renew(project_ref, &key, &owner, now_ms, expires_at_ms)
                    .await
                {
                    return res;
                }
            }

            if let Some(client) = self.get_control_client().await? {
                self.ensure_control_schema(&client).await?;
                return execute_sql_lock_renew(
                    &client,
                    "project_distributed_locks",
                    project_ref,
                    &key,
                    &owner,
                    now_ms,
                    expires_at_ms,
                )
                .await;
            }

            self.fallback_memory
                .renew(
                    project_ref,
                    RenewLockInput {
                        key,
                        owner,
                        ttl_ms: Some(ttl_ms),
                    },
                    now_ms,
                )
                .await
        })
    }

    fn release<'a>(
        &'a self,
        project_ref: &'a str,
        input: ReleaseLockInput,
    ) -> BoxFuture<'a, Result<ReleaseLockResult, LockError>> {
        Box::pin(async move {
            let key = validate_key(&input.key, "lock key", 512)?;
            let owner = validate_key(&input.owner, "lock owner", 256)?;

            if let Ok(lease) = self.tenant_registry.acquire(project_ref).await {
                if let Some(res) = lease.locks_release(project_ref, &key, &owner).await {
                    return res;
                }
            }

            if let Some(client) = self.get_control_client().await? {
                self.ensure_control_schema(&client).await?;
                return execute_sql_lock_release(
                    &client,
                    "project_distributed_locks",
                    project_ref,
                    &key,
                    &owner,
                )
                .await;
            }

            self.fallback_memory
                .release(project_ref, ReleaseLockInput { key, owner })
                .await
        })
    }

    fn begin_idempotency<'a>(
        &'a self,
        project_ref: &'a str,
        input: IdempotencyBeginInput,
        now_ms: u64,
    ) -> BoxFuture<'a, Result<IdempotencyBeginResult, LockError>> {
        Box::pin(async move {
            let key = validate_key(&input.key, "idempotency key", 512)?;
            let request_hash = validate_key(&input.request_hash, "request_hash", 256)?;
            let ttl_ms = clamp_ttl(input.ttl_ms, DEFAULT_IDEM_TTL_MS, MAX_IDEM_TTL_MS);
            let expires_at_ms = now_ms.saturating_add(ttl_ms);

            if let Ok(lease) = self.tenant_registry.acquire(project_ref).await {
                if let Some(res) = lease
                    .idempotency_begin(project_ref, &key, &request_hash, now_ms, expires_at_ms)
                    .await
                {
                    return res;
                }
            }

            if let Some(client) = self.get_control_client().await? {
                self.ensure_control_schema(&client).await?;
                return execute_sql_idempotency_begin(
                    &client,
                    "project_idempotency_keys",
                    project_ref,
                    &key,
                    &request_hash,
                    now_ms,
                    expires_at_ms,
                )
                .await;
            }

            self.fallback_memory
                .begin_idempotency(
                    project_ref,
                    IdempotencyBeginInput {
                        key,
                        request_hash,
                        ttl_ms: Some(ttl_ms),
                    },
                    now_ms,
                )
                .await
        })
    }

    fn complete_idempotency<'a>(
        &'a self,
        project_ref: &'a str,
        input: IdempotencyCompleteInput,
    ) -> BoxFuture<'a, Result<IdempotencyCompleteResult, LockError>> {
        Box::pin(async move {
            let key = validate_key(&input.key, "idempotency key", 512)?;
            let status_code = input.status_code.clamp(100, 599);

            if let Ok(lease) = self.tenant_registry.acquire(project_ref).await {
                if let Some(res) = lease
                    .idempotency_complete(
                        project_ref,
                        &key,
                        status_code,
                        input.headers.clone(),
                        input.body.clone(),
                    )
                    .await
                {
                    return res;
                }
            }

            if let Some(client) = self.get_control_client().await? {
                self.ensure_control_schema(&client).await?;
                return execute_sql_idempotency_complete(
                    &client,
                    "project_idempotency_keys",
                    project_ref,
                    &key,
                    status_code,
                    input.headers,
                    input.body,
                )
                .await;
            }

            self.fallback_memory
                .complete_idempotency(
                    project_ref,
                    IdempotencyCompleteInput {
                        key,
                        status_code,
                        headers: input.headers,
                        body: input.body,
                    },
                )
                .await
        })
    }

    fn fail_idempotency<'a>(
        &'a self,
        project_ref: &'a str,
        input: IdempotencyFailInput,
    ) -> BoxFuture<'a, Result<IdempotencyFailResult, LockError>> {
        Box::pin(async move {
            let key = validate_key(&input.key, "idempotency key", 512)?;

            if let Ok(lease) = self.tenant_registry.acquire(project_ref).await {
                if let Some(res) = lease.idempotency_fail(project_ref, &key).await {
                    return res;
                }
            }

            if let Some(client) = self.get_control_client().await? {
                self.ensure_control_schema(&client).await?;
                return execute_sql_idempotency_fail(
                    &client,
                    "project_idempotency_keys",
                    project_ref,
                    &key,
                )
                .await;
            }

            self.fallback_memory
                .fail_idempotency(project_ref, IdempotencyFailInput { key })
                .await
        })
    }
}

pub fn current_lock_now_ms() -> u64 {
    current_epoch_ms()
}

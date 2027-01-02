use super::*;
use crate::capability::{format_iso8601_utc_ms, system_time_to_ms};
use crate::gateway::{current_epoch_ms, BoxFuture};
use crate::locks::{
    AcquireLockResult, IdempotencyBeginResult, IdempotencyCompleteResult, IdempotencyFailResult,
    LockError, ReleaseLockResult,
};
use bytes::Bytes;
use deadpool_postgres::{Object, Pool};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::future::poll_fn;
use std::sync::Arc;
use std::time::{Duration, SystemTime};
use supacloud_runtime_core::lifecycle::DaemonLifecycle;
use supacloud_runtime_core::pg_pool::build_pg_pool;
use tokio_postgres::AsyncMessage;

/// Per-tenant PostgreSQL backend backed by a bounded `deadpool-postgres` warm connection pool,
/// `moka` L1 cache, `DaemonLifecycle` `LISTEN/NOTIFY` coherency, 4 rate-limiters, counters, and locks.
pub struct TenantPostgresBackend {
    pub(super) pool: Pool,
    pub(super) l1: Arc<TenantL1Cache>,
    pub(super) cross_instance: bool,
    pub(super) budget: Option<Arc<DatabaseBudget>>,
    pub(super) metrics: Arc<PgredisMetricsCollector>,
    pub(super) kv_ready: tokio::sync::OnceCell<()>,
    pub(super) counter_ready: tokio::sync::OnceCell<()>,
    pub(super) fixed_ready: tokio::sync::OnceCell<()>,
    pub(super) sliding_ready: tokio::sync::OnceCell<()>,
    pub(super) bucket_ready: tokio::sync::OnceCell<()>,
    pub(super) locks_ready: tokio::sync::OnceCell<()>,
    pub(super) lifecycle: DaemonLifecycle,
    pub(super) cluster_hook: parking_lot::RwLock<Option<backend_port::ClusterInvalidationHook>>,
}

pub(super) fn is_serialization_error(err: &tokio_postgres::Error) -> bool {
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
        let pool = build_pg_pool(&database_url, pool_size).map_err(PgredisError::Unavailable)?;
        let l1 = Arc::new(TenantL1Cache::new(l1_opts, cross_instance));
        let lifecycle = DaemonLifecycle::new();
        let backend = Arc::new(Self {
            pool,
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
            lifecycle: lifecycle.clone(),
            cluster_hook: parking_lot::RwLock::new(None),
        });

        backend.ensure_kv_schema().await?;

        if cross_instance {
            let (ready_tx, ready_rx) = tokio::sync::oneshot::channel();
            Self::spawn_listener_loop(database_url, l1, lifecycle, Some(ready_tx));
            let _ = tokio::time::timeout(Duration::from_secs(5), ready_rx).await;
        }

        Ok(backend)
    }

    pub fn from_pool(
        pool: Pool,
        l1_opts: TenantL1Options,
        metrics: Arc<PgredisMetricsCollector>,
    ) -> Arc<Self> {
        let l1 = Arc::new(TenantL1Cache::new(l1_opts, false));
        let lifecycle = DaemonLifecycle::new();
        Arc::new(Self {
            pool,
            l1,
            cross_instance: false,
            budget: None,
            metrics,
            kv_ready: tokio::sync::OnceCell::new(),
            counter_ready: tokio::sync::OnceCell::new(),
            fixed_ready: tokio::sync::OnceCell::new(),
            sliding_ready: tokio::sync::OnceCell::new(),
            bucket_ready: tokio::sync::OnceCell::new(),
            locks_ready: tokio::sync::OnceCell::new(),
            lifecycle,
            cluster_hook: parking_lot::RwLock::new(None),
        })
    }

    pub fn raw_pool(&self) -> Pool {
        self.pool.clone()
    }

    fn spawn_listener_loop(
        database_url: String,
        l1: Arc<TenantL1Cache>,
        lifecycle: DaemonLifecycle,
        mut initial_ready: Option<tokio::sync::oneshot::Sender<()>>,
    ) {
        let cancel = lifecycle.child_token();
        lifecycle.spawn(async move {
            use backon::{BackoffBuilder, ExponentialBuilder};

            let make_backoff = || {
                ExponentialBuilder::default()
                    .with_min_delay(Duration::from_millis(200))
                    .with_max_delay(Duration::from_secs(5))
                    .without_max_times()
                    .with_jitter()
                    .build()
            };
            let mut backoff = make_backoff();
            while !cancel.is_cancelled() {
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
                            l1.resume();
                            backoff = make_backoff();
                            if let Some(tx) = initial_ready.take() {
                                let _ = tx.send(());
                            }
                            loop {
                                tokio::select! {
                                    _ = cancel.cancelled() => {
                                        return;
                                    }
                                    res = tokio::time::timeout(Duration::from_secs(15), msg_rx.recv()) => {
                                        match res {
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
                        }
                    }
                    Err(_) => {
                        l1.pause();
                        if let Some(tx) = initial_ready.take() {
                            let _ = tx.send(());
                        }
                    }
                }
                let delay = backoff.next().unwrap_or(Duration::from_secs(5));
                tokio::select! {
                    _ = cancel.cancelled() => break,
                    _ = tokio::time::sleep(delay) => {}
                }
            }
        });
    }

    pub(super) async fn get_client(&self) -> Result<Object, PgredisError> {
        self.pool
            .get()
            .await
            .map_err(|e| PgredisError::Unavailable(e.to_string()))
    }

    pub(super) async fn acquire_budget(
        &self,
    ) -> Result<Option<DatabaseBudgetPermit<'_>>, PgredisError> {
        match &self.budget {
            Some(b) => Ok(Some(b.acquire().await?)),
            None => Ok(None),
        }
    }

    pub(super) async fn ensure_kv_schema(&self) -> Result<(), PgredisError> {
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

    pub(super) async fn ensure_counter_schema(&self) -> Result<(), PgredisError> {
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

    pub(super) async fn ensure_fixed_schema(&self) -> Result<(), PgredisError> {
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

    pub(super) async fn ensure_sliding_schema(&self) -> Result<(), PgredisError> {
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

    pub(super) async fn ensure_bucket_schema(&self) -> Result<(), PgredisError> {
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

    pub(super) async fn ensure_locks_schema(&self) -> Result<(), LockError> {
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

    pub(super) fn emit_cluster_invalidation(&self, op: &str, key: Option<&str>) {
        let guard = self.cluster_hook.read();
        if let Some(ref hook) = *guard {
            let payload = self.notify_payload(op, key);
            hook(&payload);
        }
    }

    pub(super) fn notify_payload(&self, op: &str, key: Option<&str>) -> String {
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

    pub(super) async fn get_active_block(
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
            self.l1
                .coalesce_l2_read(key, |generation| async move {
                    self.ensure_kv_schema().await?;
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
                })
                .await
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
                self.ensure_kv_schema().await?;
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
            self.ensure_kv_schema().await?;
            let _permit = self.acquire_budget().await?;
            let mut client = self.get_client().await?;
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
            if entries.is_empty() {
                return Ok(0);
            }
            self.ensure_kv_schema().await?;
            let _permit = self.acquire_budget().await?;
            let mut client = self.get_client().await?;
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
            self.emit_cluster_invalidation("clearNamespace", None);
            Ok(entries.len())
        })
    }

    fn kv_delete<'a>(&'a self, key: &'a str) -> BoxFuture<'a, Result<bool, PgredisError>> {
        Box::pin(async move {
            self.ensure_kv_schema().await?;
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
            self.emit_cluster_invalidation("delete", Some(key));
            Ok(!rows.is_empty())
        })
    }

    fn kv_ttl<'a>(&'a self, key: &'a str) -> BoxFuture<'a, Result<Option<i64>, PgredisError>> {
        Box::pin(async move {
            self.ensure_kv_schema().await?;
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
            self.ensure_kv_schema().await?;
            let _permit = self.acquire_budget().await?;
            for attempt in 0..3 {
                let mut client = self.get_client().await?;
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
                        self.emit_cluster_invalidation("set", Some(key));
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
            self.ensure_kv_schema().await?;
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
            self.emit_cluster_invalidation("delete", Some(key));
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
            self.ensure_kv_schema().await?;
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
            self.emit_cluster_invalidation("clearNamespace", None);
            Ok(rows.len())
        })
    }

    fn cleanup_expired(&self, limit: i64) -> BoxFuture<'_, Result<usize, PgredisError>> {
        Box::pin(async move {
            let bounded = limit.clamp(1, 10_000);
            self.ensure_kv_schema().await?;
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
        self.impl_rl_fixed_hit(key, limit, window_ms, cost)
    }
    fn rl_fixed_get<'a>(
        &'a self,
        key: &'a str,
        limit: i64,
        window_ms: i64,
    ) -> BoxFuture<'a, Result<Option<FixedWindowResult>, PgredisError>> {
        self.impl_rl_fixed_get(key, limit, window_ms)
    }
    fn rl_fixed_block<'a>(
        &'a self,
        key: &'a str,
        limit: i64,
        block_ms: i64,
        count: Option<i64>,
    ) -> BoxFuture<'a, Result<FixedWindowResult, PgredisError>> {
        self.impl_rl_fixed_block(key, limit, block_ms, count)
    }
    fn rl_fixed_reward<'a>(
        &'a self,
        key: &'a str,
        limit: i64,
        window_ms: i64,
        cost: i64,
    ) -> BoxFuture<'a, Result<Option<FixedWindowResult>, PgredisError>> {
        self.impl_rl_fixed_reward(key, limit, window_ms, cost)
    }
    fn rl_fixed_delete<'a>(&'a self, key: &'a str) -> BoxFuture<'a, Result<bool, PgredisError>> {
        self.impl_rl_fixed_delete(key)
    }
    fn rl_sliding_hit<'a>(
        &'a self,
        key: &'a str,
        limit: i64,
        window_ms: i64,
        cost: i64,
    ) -> BoxFuture<'a, Result<FixedWindowResult, PgredisError>> {
        self.impl_rl_sliding_hit(key, limit, window_ms, cost)
    }
    fn rl_token_bucket<'a>(
        &'a self,
        key: &'a str,
        capacity: i64,
        refill_tokens: i64,
        refill_interval_ms: i64,
        cost: i64,
    ) -> BoxFuture<'a, Result<TokenBucketResult, PgredisError>> {
        self.impl_rl_token_bucket(key, capacity, refill_tokens, refill_interval_ms, cost)
    }
    fn rl_counter_get<'a>(
        &'a self,
        key: &'a str,
    ) -> BoxFuture<'a, Result<Option<i64>, PgredisError>> {
        self.impl_rl_counter_get(key)
    }
    fn rl_counter_set<'a>(
        &'a self,
        key: &'a str,
        value: i64,
        ttl_ms: Option<i64>,
    ) -> BoxFuture<'a, Result<i64, PgredisError>> {
        self.impl_rl_counter_set(key, value, ttl_ms)
    }
    fn rl_counter_incr<'a>(
        &'a self,
        key: &'a str,
        amount: i64,
        ttl_ms: Option<i64>,
    ) -> BoxFuture<'a, Result<i64, PgredisError>> {
        self.impl_rl_counter_incr(key, amount, ttl_ms)
    }
    fn rl_counter_delete<'a>(&'a self, key: &'a str) -> BoxFuture<'a, Result<bool, PgredisError>> {
        self.impl_rl_counter_delete(key)
    }
    fn locks_acquire<'a>(
        &'a self,
        project_ref: &'a str,
        key: &'a str,
        owner: &'a str,
        now_ms: u64,
        expires_at_ms: u64,
    ) -> BoxFuture<'a, Option<Result<AcquireLockResult, LockError>>> {
        self.impl_locks_acquire(project_ref, key, owner, now_ms, expires_at_ms)
    }
    fn locks_renew<'a>(
        &'a self,
        project_ref: &'a str,
        key: &'a str,
        owner: &'a str,
        now_ms: u64,
        expires_at_ms: u64,
    ) -> BoxFuture<'a, Option<Result<AcquireLockResult, LockError>>> {
        self.impl_locks_renew(project_ref, key, owner, now_ms, expires_at_ms)
    }
    fn locks_release<'a>(
        &'a self,
        project_ref: &'a str,
        key: &'a str,
        owner: &'a str,
    ) -> BoxFuture<'a, Option<Result<ReleaseLockResult, LockError>>> {
        self.impl_locks_release(project_ref, key, owner)
    }
    fn idempotency_begin<'a>(
        &'a self,
        project_ref: &'a str,
        key: &'a str,
        request_hash: &'a str,
        now_ms: u64,
        expires_at_ms: u64,
    ) -> BoxFuture<'a, Option<Result<IdempotencyBeginResult, LockError>>> {
        self.impl_idempotency_begin(project_ref, key, request_hash, now_ms, expires_at_ms)
    }
    fn idempotency_complete<'a>(
        &'a self,
        project_ref: &'a str,
        key: &'a str,
        status_code: u16,
        headers: Option<std::collections::BTreeMap<String, String>>,
        body: Option<Value>,
    ) -> BoxFuture<'a, Option<Result<IdempotencyCompleteResult, LockError>>> {
        self.impl_idempotency_complete(project_ref, key, status_code, headers, body)
    }
    fn idempotency_fail<'a>(
        &'a self,
        project_ref: &'a str,
        key: &'a str,
    ) -> BoxFuture<'a, Option<Result<IdempotencyFailResult, LockError>>> {
        self.impl_idempotency_fail(project_ref, key)
    }
    fn raw_pg_pool(&self) -> Option<deadpool_postgres::Pool> {
        Some(self.pool.clone())
    }

    fn apply_invalidation_payload(&self, payload: &str) -> bool {
        self.l1.handle_notification(payload)
    }

    fn set_cluster_invalidation_hook(&self, hook: backend_port::ClusterInvalidationHook) {
        *self.cluster_hook.write() = Some(hook);
    }

    fn shutdown(&self) {
        self.lifecycle.cancel();
    }
}

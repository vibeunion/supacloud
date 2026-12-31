use crate::broadcast::ChannelHub;
use crate::cluster_cdc::RealtimeClusterCoordinator;
use crate::shape_stream::ShapeStreamHub;
use crate::tenant::TenantConfig;
use crate::wal::{self, ChangeFeed, PublicationFilter};
use dashmap::DashMap;
use parking_lot::RwLock;
use serde_json::{json, Value};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Arc;
use std::time::Duration;
use tokio::sync::{oneshot, Notify};
use tokio_postgres::error::SqlState;
use tracing::{debug, info, warn};
use uuid::Uuid;

/// Membership is refreshed on a timer rather than on every poll: the gateway
/// polls a few times per second per tenant, and `ALTER PUBLICATION` is rare.
const PUBLICATION_REFRESH: Duration = Duration::from_secs(3);

/// How long a slot may keep producing rows before the poller yields, so one
/// busy tenant cannot starve the runtime.
const POLL_YIELD_AFTER: usize = 8;

/// Bounded wait when an HTTP `/pull` or Shape WebSocket handshake asks an
/// active/standby listener to drain pending WAL before reading `ShapeStreamHub`.
const SYNC_WAIT_TIMEOUT: Duration = Duration::from_millis(1500);

/// A persisted slot is adopted instead of a second one being created.
///
/// Upstream Realtime names its slot `supabase_realtime_<ref>_<random suffix>`,
/// while this gateway asks for exactly `supabase_realtime_<ref>`. Creating a
/// second slot next to an existing one would retain the same WAL twice, so an
/// existing slot with that prefix is adopted and the suffix kept.
const SLOT_LOOKUP_SQL: &str = "\
SELECT slot_name FROM pg_replication_slots \
WHERE database = current_database() AND plugin = 'wal2json' \
  AND (slot_name = $1 OR starts_with(slot_name, $1 || '_')) \
ORDER BY slot_name LIMIT 1";

const SLOT_CREATE_SQL: &str = "SELECT pg_create_logical_replication_slot($1, 'wal2json')";

const PUBLICATION_SQL: &str = "\
SELECT p.pubinsert, p.pubupdate, p.pubdelete, \
       coalesce((SELECT string_agg(t.schemaname || chr(1) || t.tablename, chr(2)) \
                 FROM pg_publication_tables t WHERE t.pubname = p.pubname), '') \
FROM pg_publication p WHERE p.pubname = $1";

const HAS_APPLY_RLS_SQL: &str =
    "SELECT to_regprocedure('realtime.apply_rls(jsonb,integer)') IS NOT NULL";

const HAS_PERSISTED_SHAPES_SQL: &str = "SELECT EXISTS (SELECT 1 FROM realtime.shape_streams)";

/// Official `realtime.list_changes`: one slot read, then `realtime.apply_rls`.
/// Rows with no matching subscription are already removed. A null `wal` is the
/// sentinel that reports how many slot records were consumed.
const LIST_CHANGES_SQL: &str = "\
SELECT wal, subscription_ids::text[], errors \
FROM realtime.list_changes($1::name, $2::name, $3::integer, $4::integer) \
WHERE wal IS NOT NULL";

/// Single-slot dual-consumer query used when the tenant has registered shapes in
/// `ShapeStreamHub` (`realtime.shape_streams` or in-memory `$5::text[]`).
///
/// `w2j AS MATERIALIZED` invokes `pg_logical_slot_get_changes` **once** with the
/// exact options `realtime.list_changes` uses, then fans each decoded row out to:
/// - `row_kind = 0`: `realtime.apply_rls(...)` for `postgres_changes` subscribers
/// - `row_kind = 1`: `ShapeStreamHub::ingest_wal_change` for local-first Shapes
const DUAL_LIST_CHANGES_SQL: &str = "\
WITH pub AS (
  SELECT
    concat_ws(
      ',',
      CASE WHEN bool_or(pubinsert) THEN 'insert' ELSE NULL END,
      CASE WHEN bool_or(pubupdate) THEN 'update' ELSE NULL END,
      CASE WHEN bool_or(pubdelete) THEN 'delete' ELSE NULL END
    ) AS w2j_actions,
    coalesce(
      string_agg(
        realtime.quote_wal2json(format('%I.%I', schemaname, tablename)::regclass),
        ','
      ) filter (WHERE ppt.tablename IS NOT NULL),
      ''
    ) AS w2j_add_tables
  FROM pg_publication pp
  LEFT JOIN pg_publication_tables ppt ON pp.pubname = ppt.pubname
  WHERE pp.pubname = $1::name
  GROUP BY pp.pubname
  LIMIT 1
),
w2j AS MATERIALIZED (
  SELECT x.seq, x.lsn, x.data::jsonb AS raw_wal, pub.w2j_add_tables
  FROM pub
  CROSS JOIN LATERAL pg_logical_slot_get_changes(
    $2::name, null, $3::integer,
    'include-pk', 'true',
    'include-transaction', 'false',
    'include-timestamp', 'true',
    'include-type-oids', 'true',
    'format-version', '2',
    'actions', pub.w2j_actions,
    'add-tables', pub.w2j_add_tables
  ) WITH ORDINALITY AS x(lsn, xid, data, seq)
),
rls_rows AS (
  SELECT
    0::smallint AS row_kind,
    w2j.seq,
    xyz.wal,
    xyz.subscription_ids::text[] AS subscription_ids,
    xyz.errors
  FROM w2j,
       realtime.apply_rls(
         wal := w2j.raw_wal,
         max_record_bytes := $4::integer
       ) xyz(wal, is_rls_enabled, subscription_ids, errors)
  WHERE w2j.w2j_add_tables <> ''
    AND xyz.subscription_ids[1] IS NOT NULL
),
shape_rows AS (
  SELECT
    1::smallint AS row_kind,
    w2j.seq,
    jsonb_set(w2j.raw_wal, '{_lsn}', to_jsonb(w2j.lsn::text), true) AS wal,
    ARRAY[]::text[] AS subscription_ids,
    ARRAY[]::text[] AS errors
  FROM w2j
  WHERE w2j.w2j_add_tables <> ''
    AND (
      ((w2j.raw_wal ->> 'schema') || '.' || (w2j.raw_wal ->> 'table')) = ANY($5::text[])
      OR EXISTS (
        SELECT 1
        FROM realtime.shape_streams ss
        WHERE ss.schema_name = (w2j.raw_wal ->> 'schema')
          AND ss.table_name = (w2j.raw_wal ->> 'table')
      )
    )
)
SELECT row_kind, wal, subscription_ids, errors
FROM (
  SELECT * FROM rls_rows
  UNION ALL
  SELECT * FROM shape_rows
) combined
ORDER BY seq ASC, row_kind ASC";

const DUAL_LIST_CHANGES_MEM_SQL: &str = "\
WITH pub AS (
  SELECT
    concat_ws(
      ',',
      CASE WHEN bool_or(pubinsert) THEN 'insert' ELSE NULL END,
      CASE WHEN bool_or(pubupdate) THEN 'update' ELSE NULL END,
      CASE WHEN bool_or(pubdelete) THEN 'delete' ELSE NULL END
    ) AS w2j_actions,
    coalesce(
      string_agg(
        realtime.quote_wal2json(format('%I.%I', schemaname, tablename)::regclass),
        ','
      ) filter (WHERE ppt.tablename IS NOT NULL),
      ''
    ) AS w2j_add_tables
  FROM pg_publication pp
  LEFT JOIN pg_publication_tables ppt ON pp.pubname = ppt.pubname
  WHERE pp.pubname = $1::name
  GROUP BY pp.pubname
  LIMIT 1
),
w2j AS MATERIALIZED (
  SELECT x.seq, x.lsn, x.data::jsonb AS raw_wal, pub.w2j_add_tables
  FROM pub
  CROSS JOIN LATERAL pg_logical_slot_get_changes(
    $2::name, null, $3::integer,
    'include-pk', 'true',
    'include-transaction', 'false',
    'include-timestamp', 'true',
    'include-type-oids', 'true',
    'format-version', '2',
    'actions', pub.w2j_actions,
    'add-tables', pub.w2j_add_tables
  ) WITH ORDINALITY AS x(lsn, xid, data, seq)
),
rls_rows AS (
  SELECT
    0::smallint AS row_kind,
    w2j.seq,
    xyz.wal,
    xyz.subscription_ids::text[] AS subscription_ids,
    xyz.errors
  FROM w2j,
       realtime.apply_rls(
         wal := w2j.raw_wal,
         max_record_bytes := $4::integer
       ) xyz(wal, is_rls_enabled, subscription_ids, errors)
  WHERE w2j.w2j_add_tables <> ''
    AND xyz.subscription_ids[1] IS NOT NULL
),
shape_rows AS (
  SELECT
    1::smallint AS row_kind,
    w2j.seq,
    jsonb_set(w2j.raw_wal, '{_lsn}', to_jsonb(w2j.lsn::text), true) AS wal,
    ARRAY[]::text[] AS subscription_ids,
    ARRAY[]::text[] AS errors
  FROM w2j
  WHERE w2j.w2j_add_tables <> ''
    AND ((w2j.raw_wal ->> 'schema') || '.' || (w2j.raw_wal ->> 'table')) = ANY($5::text[])
)
SELECT row_kind, wal, subscription_ids, errors
FROM (
  SELECT * FROM rls_rows
  UNION ALL
  SELECT * FROM shape_rows
) combined
ORDER BY seq ASC, row_kind ASC";

/// Fallback Shape-only WAL query when a lightweight tenant database has
/// `wal2json` + a logical publication, without the full `2.150.0` `realtime.apply_rls`
/// PL/pgSQL functions installed.
const SHAPE_ONLY_CHANGES_SQL: &str = "\
WITH w2j AS MATERIALIZED (
  SELECT x.seq, x.lsn, x.data::jsonb AS raw_wal
  FROM pg_logical_slot_get_changes(
    $1::name, null, $2::integer,
    'include-pk', 'true',
    'include-transaction', 'false',
    'include-timestamp', 'true',
    'include-type-oids', 'true',
    'format-version', '2',
    'actions', $3::text,
    'add-tables', $4::text
  ) WITH ORDINALITY AS x(lsn, xid, data, seq)
)
SELECT jsonb_set(w2j.raw_wal, '{_lsn}', to_jsonb(w2j.lsn::text), true)
FROM w2j
WHERE $4::text <> ''
  AND (
    ((w2j.raw_wal ->> 'schema') || '.' || (w2j.raw_wal ->> 'table')) = ANY($5::text[])
    OR EXISTS (
      SELECT 1
      FROM realtime.shape_streams ss
      WHERE ss.schema_name = (w2j.raw_wal ->> 'schema')
        AND ss.table_name = (w2j.raw_wal ->> 'table')
    )
  )
ORDER BY w2j.seq ASC";

const SHAPE_ONLY_CHANGES_MEM_SQL: &str = "\
WITH w2j AS MATERIALIZED (
  SELECT x.seq, x.lsn, x.data::jsonb AS raw_wal
  FROM pg_logical_slot_get_changes(
    $1::name, null, $2::integer,
    'include-pk', 'true',
    'include-transaction', 'false',
    'include-timestamp', 'true',
    'include-type-oids', 'true',
    'format-version', '2',
    'actions', $3::text,
    'add-tables', $4::text
  ) WITH ORDINALITY AS x(lsn, xid, data, seq)
)
SELECT jsonb_set(w2j.raw_wal, '{_lsn}', to_jsonb(w2j.lsn::text), true)
FROM w2j
WHERE $4::text <> ''
  AND ((w2j.raw_wal ->> 'schema') || '.' || (w2j.raw_wal ->> 'table')) = ANY($5::text[])
ORDER BY w2j.seq ASC";

/// `realtime.messages` is partitioned by day and the pinned schema ships no
/// partitions. Create a small rolling window before the first insert so
/// `realtime.send()` and the private-channel probe can write.
pub(crate) const ENSURE_MESSAGE_PARTITIONS_SQL: &str = "\
DO $$
DECLARE
  day date;
  partition_name text;
BEGIN
  IF to_regclass('realtime.messages') IS NULL THEN
    RETURN;
  END IF;
  FOR day_offset IN 0..2 LOOP
    day := (now() AT TIME ZONE 'utc')::date + day_offset;
    partition_name := 'messages_' || to_char(day, 'YYYYMMDD');
    EXECUTE format(
      'CREATE TABLE IF NOT EXISTS realtime.%I PARTITION OF realtime.messages FOR VALUES FROM (%L) TO (%L)',
      partition_name,
      day::timestamp,
      (day + 1)::timestamp
    );
  END LOOP;
END
$$";

/// Broadcast rows written by `realtime.send()` / `realtime.broadcast_changes()`.
const BROADCAST_CURSOR_SQL: &str = "\
SELECT extract(epoch FROM now())::double precision, '00000000-0000-0000-0000-000000000000'::uuid";

const BROADCAST_SQL: &str = "\
SELECT id, topic, event, payload::text, extract(epoch FROM inserted_at)::double precision \
FROM realtime.messages \
WHERE extension = 'broadcast' AND payload IS NOT NULL \
  AND (extract(epoch FROM inserted_at)::double precision > $1 \
       OR (extract(epoch FROM inserted_at)::double precision = $1::double precision AND id > $2)) \
ORDER BY inserted_at, id LIMIT $3";

const DISCARD_SLOT_SQL: &str = "\
SELECT count(*) FROM pg_logical_slot_get_changes(\
$1, NULL, $2, \
'include-pk', 'true', \
'include-transaction', 'false', \
'include-timestamp', 'true', \
'include-type-oids', 'true', \
'format-version', '2', \
'actions', '', \
'add-tables', '')";

#[derive(Clone)]
struct ListenerSyncState {
    wake_notify: Arc<Notify>,
    poll_done_notify: Arc<Notify>,
    poll_active: Arc<AtomicBool>,
    poll_epoch: Arc<AtomicU64>,
    slot_ready: Arc<AtomicBool>,
    initial_probe_done: Arc<AtomicBool>,
}

struct TenantListenerControl {
    stop_tx: oneshot::Sender<()>,
    sync: ListenerSyncState,
}

pub struct PostgresListenerManager {
    hub: Arc<ChannelHub>,
    shape_hub: Option<Arc<ShapeStreamHub>>,
    active_listeners: Arc<DashMap<String, TenantListenerControl>>,
    cluster: RwLock<Option<Arc<RealtimeClusterCoordinator>>>,
}

impl PostgresListenerManager {
    pub fn new(hub: Arc<ChannelHub>) -> Arc<Self> {
        Self::build(hub, None)
    }

    pub fn with_shape_hub(hub: Arc<ChannelHub>, shape_hub: Arc<ShapeStreamHub>) -> Arc<Self> {
        Self::build(hub, Some(shape_hub))
    }

    /// Attaches a [`RealtimeClusterCoordinator`] so multiple `realtime-gateway` replicas
    /// elect a single active `wal2json` logical replication slot holder per tenant and
    /// fan out CDC / Shape / DB-broadcast events in 1-hop over `PeerMeshNode`.
    pub fn attach_cluster_coordinator(&self, coord: Arc<RealtimeClusterCoordinator>) {
        let listeners_for_cluster = Arc::clone(&self.active_listeners);
        coord.set_leader_wake_hook(Arc::new(move |tenant_id: &str| {
            if let Some(ctrl) = listeners_for_cluster.get(tenant_id) {
                ctrl.sync.wake_notify.notify_one();
            }
        }));
        *self.cluster.write() = Some(coord);
    }

    fn build(hub: Arc<ChannelHub>, shape_hub: Option<Arc<ShapeStreamHub>>) -> Arc<Self> {
        let active_listeners: Arc<DashMap<String, TenantListenerControl>> =
            Arc::new(DashMap::new());
        let listeners_for_hub = Arc::clone(&active_listeners);
        hub.set_tenant_wake_hook(Arc::new(move |tenant_id: &str| {
            if let Some(ctrl) = listeners_for_hub.get(tenant_id) {
                ctrl.sync.wake_notify.notify_one();
            }
        }));
        if let Some(ref sh) = shape_hub {
            let listeners_for_shape = Arc::clone(&active_listeners);
            sh.set_tenant_wake_hook(Arc::new(move |tenant_id: &str| {
                if let Some(ctrl) = listeners_for_shape.get(tenant_id) {
                    ctrl.sync.wake_notify.notify_one();
                }
            }));
        }
        Arc::new(Self {
            hub,
            shape_hub,
            active_listeners,
            cluster: RwLock::new(None),
        })
    }

    /// Start a Postgres CDC poller for a given tenant
    pub fn start_listener(&self, tenant: TenantConfig) {
        let tenant_id = tenant.id.clone();
        if let Some((_, prev)) = self.active_listeners.remove(&tenant_id) {
            let _ = prev.stop_tx.send(());
        }

        let (stop_tx, stop_rx) = oneshot::channel();
        let sync = ListenerSyncState {
            wake_notify: Arc::new(Notify::new()),
            poll_done_notify: Arc::new(Notify::new()),
            poll_active: Arc::new(AtomicBool::new(false)),
            poll_epoch: Arc::new(AtomicU64::new(0)),
            slot_ready: Arc::new(AtomicBool::new(false)),
            initial_probe_done: Arc::new(AtomicBool::new(false)),
        };
        self.active_listeners.insert(
            tenant_id,
            TenantListenerControl {
                stop_tx,
                sync: sync.clone(),
            },
        );

        let hub = self.hub.clone();
        let shape_hub = self.shape_hub.clone();
        let cluster = self.cluster.read().clone();
        tokio::spawn(async move {
            run_listener_loop(hub, shape_hub, cluster, tenant, stop_rx, sync).await;
        });
    }

    /// Stop listener for a tenant
    pub fn stop_listener(&self, tenant_id: &str) {
        if let Some((_, prev)) = self.active_listeners.remove(tenant_id) {
            prev.sync.slot_ready.store(false, Ordering::Release);
            prev.sync.initial_probe_done.store(true, Ordering::Release);
            prev.sync.poll_done_notify.notify_waiters();
            let _ = prev.stop_tx.send(());
        }
    }

    /// Gracefully stops all active Postgres `wal2json` pollers, releases owned
    /// `supacloud_realtime_slot_leases` rows, and broadcasts 1-hop `RealtimeSlotHandoff`
    /// so surviving replicas take over active WAL slots in `< 100ms` during rolling upgrades.
    pub async fn shutdown_and_drain(&self) -> Vec<String> {
        let tenant_ids: Vec<String> = self
            .active_listeners
            .iter()
            .map(|e| e.key().clone())
            .collect();
        for tid in tenant_ids {
            self.stop_listener(&tid);
        }
        let cluster = self.cluster.read().clone();
        if let Some(coord) = cluster {
            coord.drain_and_handoff_all().await
        } else {
            Vec::new()
        }
    }

    /// Wakes the tenant's CDC listener (if its `wal2json` slot is ready/standby)
    /// and awaits one poll drain cycle so HTTP `/pull` and Shape WebSocket
    /// handshakes observe any WAL mutations committed while idle.
    ///
    /// Returns immediately (`0ns`) when no live replication slot is ready (e.g.
    /// unit tests without a running Postgres replication slot).
    pub async fn sync_if_ready(&self, tenant_id: &str) {
        let Some(sync) = self.active_listeners.get(tenant_id).and_then(|ctrl| {
            let ready = ctrl.sync.slot_ready.load(Ordering::Acquire);
            let probed = ctrl.sync.initial_probe_done.load(Ordering::Acquire);
            (ready || !probed).then(|| ctrl.sync.clone())
        }) else {
            return;
        };

        // If the listener just started and is still performing its initial slot
        // handshake, wait for `initial_probe_done` before deciding whether a live
        // replication slot is active. Use the full sync budget so a cold start on
        // a loaded host is not mistaken for a tenant without a replication slot.
        if !sync.slot_ready.load(Ordering::Acquire)
            && !sync.initial_probe_done.load(Ordering::Acquire)
        {
            let probe_deadline = tokio::time::Instant::now() + SYNC_WAIT_TIMEOUT;
            while !sync.initial_probe_done.load(Ordering::Acquire) {
                let notified = sync.poll_done_notify.notified();
                tokio::pin!(notified);
                notified.as_mut().enable();
                if sync.initial_probe_done.load(Ordering::Acquire) {
                    break;
                }
                if tokio::time::timeout_at(probe_deadline, notified)
                    .await
                    .is_err()
                {
                    break;
                }
            }
            if !sync.slot_ready.load(Ordering::Acquire) {
                return;
            }
        }

        // Require a poll that completes after this wake request. If a poll is
        // already in flight it may have queried the WAL slot before the caller
        // wrote its mutation; skip its completion and wait for the next one.
        let in_flight = sync.poll_active.load(Ordering::Acquire);
        let target_epoch = sync
            .poll_epoch
            .load(Ordering::Acquire)
            .saturating_add(1)
            .saturating_add(u64::from(in_flight));
        let deadline = tokio::time::Instant::now() + SYNC_WAIT_TIMEOUT;
        loop {
            let notified = sync.poll_done_notify.notified();
            tokio::pin!(notified);
            notified.as_mut().enable();
            sync.wake_notify.notify_one();

            if sync.poll_epoch.load(Ordering::Acquire) >= target_epoch
                || !sync.slot_ready.load(Ordering::Acquire)
            {
                return;
            }

            let now = tokio::time::Instant::now();
            if now >= deadline {
                return;
            }
            if tokio::time::timeout_at(deadline, notified).await.is_err() {
                return;
            }
            if sync.poll_epoch.load(Ordering::Acquire) >= target_epoch
                || !sync.slot_ready.load(Ordering::Acquire)
            {
                return;
            }
        }
    }
}

pub(crate) fn connection_config(tenant: &TenantConfig) -> tokio_postgres::Config {
    let mut config = tokio_postgres::Config::new();
    config
        .host(&tenant.db_host)
        .port(tenant.db_port)
        .user(&tenant.db_user);
    if !tenant.db_name.trim().is_empty() {
        config.dbname(&tenant.db_name);
    }
    if !tenant.db_password.is_empty() {
        config.password(&tenant.db_password);
    }
    config
}

/// The slot this tenant's change stream lives in.
pub(crate) fn slot_name(tenant: &TenantConfig) -> String {
    match tenant
        .slot_name
        .as_deref()
        .map(str::trim)
        .filter(|name| !name.is_empty())
    {
        Some(name) => name.to_owned(),
        None => format!("supabase_realtime_{}", tenant.id.replace(['-', '.'], "_")),
    }
}

fn change_feed(tenant: &TenantConfig) -> ChangeFeed {
    ChangeFeed::new(
        tenant.publication.clone(),
        slot_name(tenant),
        tenant.poll_interval_ms,
        tenant.poll_max_changes,
        tenant.poll_max_record_bytes,
    )
}

fn active_consumer_count(
    hub: &Arc<ChannelHub>,
    shape_hub: Option<&Arc<ShapeStreamHub>>,
    cluster: Option<&Arc<RealtimeClusterCoordinator>>,
    tenant_id: &str,
) -> usize {
    hub.tenant_connection_count(tenant_id)
        + shape_hub
            .map(|sh| sh.tenant_active_subscriber_count(tenant_id))
            .unwrap_or(0)
        + usize::from(cluster.is_some_and(|c| c.has_remote_demand(tenant_id)))
}

enum Outcome {
    Stopped,
    IdleStandby,
    Retry(String),
}

const IDLE_DISCONNECT_GRACE: Duration = Duration::from_secs(2);
const IDLE_SLOT_STANDBY_HEARTBEAT: Duration = Duration::from_secs(30);
const FOLLOWER_LEASE_RETRY_INTERVAL: Duration = Duration::from_secs(1);

async fn run_listener_loop(
    hub: Arc<ChannelHub>,
    shape_hub: Option<Arc<ShapeStreamHub>>,
    cluster: Option<Arc<RealtimeClusterCoordinator>>,
    tenant: TenantConfig,
    mut stop_rx: oneshot::Receiver<()>,
    sync: ListenerSyncState,
) {
    let tenant_id = tenant.id.clone();
    let feed = change_feed(&tenant);
    info!(
        tenant = %tenant_id,
        publication = %feed.publication,
        slot = %feed.slot,
        "Starting Postgres CDC poller for tenant"
    );

    use backon::{BackoffBuilder, ExponentialBuilder};
    let make_backoff = || {
        ExponentialBuilder::default()
            .with_min_delay(Duration::from_millis(500))
            .with_max_delay(Duration::from_secs(10))
            .without_max_times()
            .with_jitter()
            .build()
    };
    let mut backoff = make_backoff();
    let mut attempts = 0_u32;

    loop {
        // In multi-node cluster mode, ensure at most ONE replica opens and drains the
        // single-consumer `wal2json` replication slot (`supabase_realtime_<ref>`) at a time.
        if let Some(ref coord) = cluster {
            match coord.try_acquire_slot_lease(&tenant_id).await {
                Ok(true) => {}
                Ok(false) => {
                    sync.slot_ready.store(false, Ordering::Release);
                    sync.initial_probe_done.store(true, Ordering::Release);
                    sync.poll_done_notify.notify_waiters();
                    let local_demand = hub.tenant_connection_count(&tenant_id)
                        + shape_hub
                            .as_ref()
                            .map(|sh| sh.tenant_active_subscriber_count(&tenant_id))
                            .unwrap_or(0);
                    if local_demand > 0 {
                        coord.signal_remote_demand(&tenant_id);
                    }
                    tokio::select! {
                        biased;
                        _ = &mut stop_rx => return,
                        _ = sync.wake_notify.notified() => {
                            coord.signal_remote_demand(&tenant_id);
                        }
                        _ = tokio::time::sleep(FOLLOWER_LEASE_RETRY_INTERVAL) => {}
                    }
                    continue;
                }
                Err(err) => {
                    debug!(tenant = %tenant_id, %err, "slot lease check failed; proceeding conservatively");
                }
            }
        }

        let config = connection_config(&tenant);
        let connection = tokio::select! {
            biased;
            _ = &mut stop_rx => {
                if let Some(ref coord) = cluster {
                    let _ = coord.release_slot_lease(&tenant_id).await;
                }
                sync.slot_ready.store(false, Ordering::Release);
                sync.poll_done_notify.notify_waiters();
                info!(tenant = %tenant_id, "Stopping Postgres listener (canceled)");
                return;
            }
            connection = config.connect(tokio_postgres::NoTls) => connection,
        };
        attempts += 1;

        match connection {
            Ok((client, connection)) => {
                debug!(tenant = %tenant_id, "Connected to Postgres for the change stream");
                backoff = make_backoff();
                let driver = tokio::spawn(async move {
                    if let Err(error) = connection.await {
                        debug!(error = %error, "Postgres change stream connection closed");
                    }
                });
                let outcome = poll_changes(
                    &hub,
                    shape_hub.as_ref(),
                    cluster.as_ref(),
                    &tenant_id,
                    &client,
                    &feed,
                    &mut stop_rx,
                    &sync,
                )
                .await;
                driver.abort();
                match outcome {
                    Outcome::Stopped => {
                        if let Some(ref coord) = cluster {
                            let _ = coord.release_slot_lease(&tenant_id).await;
                        }
                        sync.slot_ready.store(false, Ordering::Release);
                        sync.poll_done_notify.notify_waiters();
                        info!(tenant = %tenant_id, "Stopping Postgres CDC poller");
                        return;
                    }
                    Outcome::IdleStandby => {
                        debug!(
                            tenant = %tenant_id,
                            "No active WebSocket subscribers; releasing Postgres socket for Scale-to-Zero standby"
                        );
                        drop(client);
                        if let Some(ref coord) = cluster {
                            let _ = coord.release_slot_lease(&tenant_id).await;
                        }
                        if active_consumer_count(
                            &hub,
                            shape_hub.as_ref(),
                            cluster.as_ref(),
                            &tenant_id,
                        ) == 0
                        {
                            tokio::select! {
                                biased;
                                _ = &mut stop_rx => {
                                    sync.slot_ready.store(false, Ordering::Release);
                                    sync.poll_done_notify.notify_waiters();
                                    return;
                                }
                                _ = sync.wake_notify.notified() => {}
                                _ = tokio::time::sleep(IDLE_SLOT_STANDBY_HEARTBEAT) => {}
                            }
                        }
                        continue;
                    }
                    Outcome::Retry(error) => {
                        sync.slot_ready.store(false, Ordering::Release);
                        sync.initial_probe_done.store(true, Ordering::Release);
                        sync.poll_done_notify.notify_waiters();
                        warn!(tenant = %tenant_id, error = %error, "Postgres CDC poller stopped, reconnecting");
                    }
                }
            }
            Err(error) => {
                sync.slot_ready.store(false, Ordering::Release);
                sync.initial_probe_done.store(true, Ordering::Release);
                sync.poll_done_notify.notify_waiters();
                if attempts == 1 {
                    warn!(tenant = %tenant_id, error = %error, "Failed to connect to Postgres for the change stream, retrying...");
                } else {
                    debug!(tenant = %tenant_id, error = %error, "Failed to connect to Postgres, retrying...");
                }
            }
        }

        let delay = backoff.next().unwrap_or(Duration::from_secs(10));
        tokio::select! {
            biased;
            _ = &mut stop_rx => {
                sync.slot_ready.store(false, Ordering::Release);
                sync.poll_done_notify.notify_waiters();
                return;
            }
            _ = tokio::time::sleep(delay) => {}
        }
    }
}

/// Streams the slot into `ChannelHub` and `ShapeStreamHub` while subscribers
/// exist, and releases the PG connection after `IDLE_DISCONNECT_GRACE` when 0
/// sockets are connected (draining into `ShapeStreamHub` rather than discarding
/// whenever the tenant has registered local-first shapes).
#[allow(clippy::too_many_arguments)]
async fn poll_changes(
    hub: &Arc<ChannelHub>,
    shape_hub: Option<&Arc<ShapeStreamHub>>,
    cluster: Option<&Arc<RealtimeClusterCoordinator>>,
    tenant_id: &str,
    client: &tokio_postgres::Client,
    feed: &ChangeFeed,
    stop_rx: &mut oneshot::Receiver<()>,
    sync: &ListenerSyncState,
) -> Outcome {
    let has_apply_rls = client
        .query_one(HAS_APPLY_RLS_SQL, &[])
        .await
        .map(|row| row.get::<_, bool>(0))
        .unwrap_or(true);

    // Capture the broadcast baseline and ensure the destination tables before
    // announcing the slot as ready. A client that observes the slot and then
    // calls `realtime.send()` must not race ahead of the baseline query, or its
    // row would carry an `inserted_at` older than the cursor and be skipped.
    let mut broadcast_cursor = match client.query_one(BROADCAST_CURSOR_SQL, &[]).await {
        Ok(row) => BroadcastCursor::default_from(&row),
        Err(_) => BroadcastCursor {
            inserted_at: 0.0,
            id: Uuid::nil(),
        },
    };
    let mut broadcast_polling = true;
    if let Err(error) = client.batch_execute(ENSURE_MESSAGE_PARTITIONS_SQL).await {
        debug!(tenant = %tenant_id, %error, "Could not create realtime.messages partitions");
    }
    if let Err(error) = client
        .batch_execute(crate::crdt_store::ENSURE_CRDT_SNAPSHOTS_SQL)
        .await
    {
        debug!(tenant = %tenant_id, %error, "Could not ensure realtime.crdt_snapshots table");
    }
    let shape_tables_ready = match client
        .batch_execute(crate::shape_store::ENSURE_SHAPE_STREAMS_SQL)
        .await
    {
        Ok(()) => true,
        Err(error) => {
            debug!(tenant = %tenant_id, %error, "Could not ensure realtime.shape_streams tables");
            false
        }
    };
    let mut partitions_refreshed_at = std::time::Instant::now();

    let slot = match ensure_slot(client, &feed.slot).await {
        Ok(slot) => slot,
        Err(error) => return Outcome::Retry(error),
    };
    sync.slot_ready.store(true, Ordering::Release);
    sync.initial_probe_done.store(true, Ordering::Release);
    sync.poll_done_notify.notify_waiters();

    let mut publication: Option<PublicationFilter> = None;
    let mut publication_missing = false;
    let mut has_persisted_shapes = false;
    let mut refresh_at = std::time::Instant::now();
    let mut lease_renew_at = std::time::Instant::now();
    let lease_renew_every = cluster
        .map(|c| Duration::from_millis((c.lease_ttl_ms() / 3).max(250)))
        .unwrap_or(Duration::from_secs(3));
    let mut warned_missing_publication = false;
    let mut idle_since: Option<std::time::Instant> = None;
    let mut first_pass = true;

    loop {
        let mut woke_explicitly = false;
        if first_pass {
            first_pass = false;
        } else {
            if active_consumer_count(hub, shape_hub, cluster, tenant_id) == 0 {
                let since = *idle_since.get_or_insert_with(std::time::Instant::now);
                if since.elapsed() >= IDLE_DISCONNECT_GRACE {
                    sync.poll_active.store(true, Ordering::Release);
                    if shape_hub.is_some() && shape_tables_ready {
                        has_persisted_shapes =
                            check_has_persisted_shapes(client, has_persisted_shapes).await;
                    }
                    let tenant_has_shapes = shape_hub.is_some_and(|sh| {
                        sh.has_in_memory_tenant_shapes(tenant_id) || has_persisted_shapes
                    });
                    if tenant_has_shapes && !publication_missing {
                        let pub_filter = publication.clone().unwrap_or_default();
                        let _ = poll_slot_once(
                            hub,
                            shape_hub,
                            cluster,
                            tenant_id,
                            client,
                            feed,
                            &slot,
                            &pub_filter,
                            has_apply_rls,
                            shape_tables_ready,
                            true,
                        )
                        .await;
                        if let Some(sh) = shape_hub {
                            sh.flush_tenant(tenant_id).await;
                        }
                    } else {
                        let _ = client
                            .query(DISCARD_SLOT_SQL, &[&slot, &feed.max_changes])
                            .await;
                    }
                    sync.poll_epoch.fetch_add(1, Ordering::AcqRel);
                    sync.poll_active.store(false, Ordering::Release);
                    sync.poll_done_notify.notify_waiters();
                    return Outcome::IdleStandby;
                }
            } else {
                idle_since = None;
            }

            tokio::select! {
                biased;
                _ = &mut *stop_rx => return Outcome::Stopped,
                _ = sync.wake_notify.notified() => {
                    idle_since = None;
                    woke_explicitly = true;
                }
                _ = tokio::time::sleep(feed.interval) => {}
            }
        }

        if let Some(coord) = cluster {
            if std::time::Instant::now() >= lease_renew_at {
                match coord.try_acquire_slot_lease(tenant_id).await {
                    Ok(true) => {
                        lease_renew_at = std::time::Instant::now() + lease_renew_every;
                    }
                    Ok(false) => {
                        return Outcome::Retry(
                            "lost cluster WAL replication slot lease".to_owned(),
                        );
                    }
                    Err(err) => {
                        debug!(tenant = %tenant_id, %err, "transient cluster slot lease renewal failure");
                    }
                }
            }
        }

        if client.is_closed() {
            return Outcome::Retry("the change stream connection closed".to_owned());
        }

        sync.poll_active.store(true, Ordering::Release);

        if partitions_refreshed_at.elapsed() >= Duration::from_secs(6 * 60 * 60) {
            partitions_refreshed_at = std::time::Instant::now();
            if let Err(error) = client.batch_execute(ENSURE_MESSAGE_PARTITIONS_SQL).await {
                debug!(tenant = %tenant_id, %error, "Could not refresh realtime.messages partitions");
            }
        }

        if broadcast_polling {
            match poll_broadcasts(
                hub,
                cluster,
                tenant_id,
                client,
                feed.max_changes,
                &mut broadcast_cursor,
            )
            .await
            {
                Ok(()) => {}
                Err(BroadcastPollError::Unsupported(error)) => {
                    broadcast_polling = false;
                    debug!(tenant = %tenant_id, %error, "Database broadcasts are unavailable for this tenant");
                }
                Err(BroadcastPollError::Transient(error)) => {
                    warn!(tenant = %tenant_id, %error, "Database broadcast poll failed");
                }
            }
        }

        let needs_meta_refresh =
            publication.is_none() || woke_explicitly || std::time::Instant::now() >= refresh_at;
        if needs_meta_refresh {
            refresh_at = std::time::Instant::now() + PUBLICATION_REFRESH;
            if shape_hub.is_some() && shape_tables_ready {
                has_persisted_shapes =
                    check_has_persisted_shapes(client, has_persisted_shapes).await;
            }
            match load_publication(client, &feed.publication).await {
                Ok(Some(filter)) => {
                    publication_missing = false;
                    if filter.is_empty() && !warned_missing_publication {
                        warned_missing_publication = true;
                        warn!(
                            tenant = %tenant_id,
                            publication = %feed.publication,
                            "The Realtime publication has no tables; subscriptions will not receive changes until a table is added"
                        );
                    }
                    publication = Some(filter);
                }
                Ok(None) => {
                    publication_missing = true;
                    if !warned_missing_publication {
                        warned_missing_publication = true;
                        warn!(
                            tenant = %tenant_id,
                            publication = %feed.publication,
                            "The Realtime publication does not exist in this database; nothing will be delivered"
                        );
                    }
                    publication = Some(PublicationFilter::default());
                }
                Err(error) => {
                    sync.poll_active.store(false, Ordering::Release);
                    return Outcome::Retry(error);
                }
            }
        }

        if publication_missing {
            if let Err(error) = client
                .query(DISCARD_SLOT_SQL, &[&slot, &feed.max_changes])
                .await
            {
                sync.poll_active.store(false, Ordering::Release);
                return Outcome::Retry(error.to_string());
            }
            sync.poll_epoch.fetch_add(1, Ordering::AcqRel);
            sync.poll_active.store(false, Ordering::Release);
            sync.poll_done_notify.notify_waiters();
            continue;
        }

        let tenant_has_shapes = shape_hub
            .is_some_and(|sh| sh.has_in_memory_tenant_shapes(tenant_id) || has_persisted_shapes);
        let pub_filter = publication.clone().unwrap_or_default();

        if let Err(error) = poll_slot_once(
            hub,
            shape_hub,
            cluster,
            tenant_id,
            client,
            feed,
            &slot,
            &pub_filter,
            has_apply_rls,
            shape_tables_ready,
            tenant_has_shapes,
        )
        .await
        {
            sync.poll_active.store(false, Ordering::Release);
            return Outcome::Retry(error);
        }

        sync.poll_epoch.fetch_add(1, Ordering::AcqRel);
        sync.poll_active.store(false, Ordering::Release);
        sync.poll_done_notify.notify_waiters();
    }
}

async fn check_has_persisted_shapes(client: &tokio_postgres::Client, fallback: bool) -> bool {
    client
        .query_one(HAS_PERSISTED_SHAPES_SQL, &[])
        .await
        .map(|row| row.get::<_, bool>(0))
        .unwrap_or(fallback)
}

#[allow(clippy::too_many_arguments)]
async fn poll_slot_once(
    hub: &Arc<ChannelHub>,
    shape_hub: Option<&Arc<ShapeStreamHub>>,
    cluster: Option<&Arc<RealtimeClusterCoordinator>>,
    tenant_id: &str,
    client: &tokio_postgres::Client,
    feed: &ChangeFeed,
    slot: &str,
    pub_filter: &PublicationFilter,
    has_apply_rls: bool,
    shape_tables_ready: bool,
    tenant_has_shapes: bool,
) -> Result<(), String> {
    let max_bytes = i32::try_from(feed.max_record_bytes).unwrap_or(i32::MAX);

    if !tenant_has_shapes {
        if !has_apply_rls {
            client
                .query(DISCARD_SLOT_SQL, &[&slot, &feed.max_changes])
                .await
                .map_err(|e| e.to_string())?;
            return Ok(());
        }
        let rows = client
            .query(
                LIST_CHANGES_SQL,
                &[&feed.publication, &slot, &feed.max_changes, &max_bytes],
            )
            .await
            .map_err(|e| e.to_string())?;

        for (index, row) in rows.iter().enumerate() {
            let wal: Value = row.get(0);
            let subscription_ids: Vec<String> = row.get(1);
            let errors: Vec<String> = row.get::<_, Option<Vec<String>>>(2).unwrap_or_default();
            if subscription_ids.is_empty() {
                continue;
            }
            hub.dispatch_applied(tenant_id, &wal, &errors, &subscription_ids);
            if let Some(coord) = cluster {
                coord.relay_applied_wal(tenant_id, &wal, &errors, &subscription_ids);
            }
            if index + 1 >= POLL_YIELD_AFTER {
                tokio::task::yield_now().await;
            }
        }
        return Ok(());
    }

    let Some(shape_hub) = shape_hub else {
        return Ok(());
    };
    let in_memory_tables = shape_hub.tenant_indexed_tables(tenant_id);
    let batch_cap = usize::try_from(feed.max_changes.max(1)).unwrap_or(100);

    for _batch in 0..POLL_YIELD_AFTER {
        if has_apply_rls {
            let sql = if shape_tables_ready {
                DUAL_LIST_CHANGES_SQL
            } else {
                DUAL_LIST_CHANGES_MEM_SQL
            };
            let rows = client
                .query(
                    sql,
                    &[
                        &feed.publication,
                        &slot,
                        &feed.max_changes,
                        &max_bytes,
                        &in_memory_tables,
                    ],
                )
                .await
                .map_err(|e| e.to_string())?;

            let row_count = rows.len();
            for (index, row) in rows.iter().enumerate() {
                let row_kind: i16 = row.get(0);
                let wal: Value = row.get(1);
                if row_kind == 0 {
                    let subscription_ids: Vec<String> = row.get(2);
                    let errors: Vec<String> =
                        row.get::<_, Option<Vec<String>>>(3).unwrap_or_default();
                    if !subscription_ids.is_empty() {
                        hub.dispatch_applied(tenant_id, &wal, &errors, &subscription_ids);
                        if let Some(coord) = cluster {
                            coord.relay_applied_wal(tenant_id, &wal, &errors, &subscription_ids);
                        }
                    }
                } else if row_kind == 1 {
                    if let Err(err) = shape_hub.ingest_wal_change(tenant_id, &wal).await {
                        warn!(
                            tenant = %tenant_id,
                            error = %err,
                            "Failed to route CDC WAL mutation into ShapeStreamHub"
                        );
                    } else if let Some(coord) = cluster {
                        coord.relay_shape_wal(tenant_id, &wal);
                    }
                }
                if index + 1 >= POLL_YIELD_AFTER {
                    tokio::task::yield_now().await;
                }
            }
            if row_count < batch_cap {
                break;
            }
        } else {
            if pub_filter.is_empty() {
                client
                    .query(DISCARD_SLOT_SQL, &[&slot, &feed.max_changes])
                    .await
                    .map_err(|e| e.to_string())?;
                break;
            }
            let sql = if shape_tables_ready {
                SHAPE_ONLY_CHANGES_SQL
            } else {
                SHAPE_ONLY_CHANGES_MEM_SQL
            };
            let rows = client
                .query(
                    sql,
                    &[
                        &slot,
                        &feed.max_changes,
                        &pub_filter.actions,
                        &pub_filter.tables,
                        &in_memory_tables,
                    ],
                )
                .await
                .map_err(|e| e.to_string())?;

            let row_count = rows.len();
            for (index, row) in rows.iter().enumerate() {
                let wal: Value = row.get(0);
                if let Err(err) = shape_hub.ingest_wal_change(tenant_id, &wal).await {
                    warn!(
                        tenant = %tenant_id,
                        error = %err,
                        "Failed to route shape-only WAL mutation into ShapeStreamHub"
                    );
                } else if let Some(coord) = cluster {
                    coord.relay_shape_wal(tenant_id, &wal);
                }
                if index + 1 >= POLL_YIELD_AFTER {
                    tokio::task::yield_now().await;
                }
            }
            if row_count < batch_cap {
                break;
            }
        }
        tokio::task::yield_now().await;
    }

    Ok(())
}

enum BroadcastPollError {
    Unsupported(String),
    Transient(String),
}

struct BroadcastCursor {
    inserted_at: f64,
    id: Uuid,
}

impl BroadcastCursor {
    fn default_from(row: &tokio_postgres::Row) -> Self {
        Self {
            inserted_at: row.get(0),
            id: row.get(1),
        }
    }
}

async fn poll_broadcasts(
    hub: &Arc<ChannelHub>,
    cluster: Option<&Arc<RealtimeClusterCoordinator>>,
    tenant_id: &str,
    client: &tokio_postgres::Client,
    limit: i32,
    cursor: &mut BroadcastCursor,
) -> Result<(), BroadcastPollError> {
    let rows = client
        .query(
            BROADCAST_SQL,
            &[&cursor.inserted_at, &cursor.id, &i64::from(limit.max(1))],
        )
        .await
        .map_err(|error| {
            if error.code() == Some(&SqlState::UNDEFINED_TABLE) {
                BroadcastPollError::Unsupported(error.to_string())
            } else {
                BroadcastPollError::Transient(error.to_string())
            }
        })?;

    for row in rows {
        let id: Uuid = row.get(0);
        let topic: String = row.get(1);
        let event: String = row.get(2);
        let payload: String = row.get(3);
        let inserted_at: f64 = row.get(4);
        cursor.id = id;
        cursor.inserted_at = inserted_at;

        let payload: Value = serde_json::from_str(&payload).unwrap_or(Value::Null);
        let full_topic = format!("realtime:{topic}");
        hub.send_to_topic(
            tenant_id,
            &full_topic,
            None,
            crate::protocol::PhoenixV2Message::broadcast(
                full_topic.clone(),
                json!({ "type": "broadcast", "event": event.clone(), "payload": payload.clone() }),
            ),
        );
        if let Some(coord) = cluster {
            coord.relay_db_broadcast(tenant_id, &full_topic, &event, &payload);
        }
    }
    Ok(())
}

/// Returns the slot to poll, adopting an existing one or creating it once.
async fn ensure_slot(client: &tokio_postgres::Client, wanted: &str) -> Result<String, String> {
    let existing = client
        .query(SLOT_LOOKUP_SQL, &[&wanted])
        .await
        .map_err(|error| format!("failed to look for the replication slot: {error}"))?;
    if let Some(row) = existing.first() {
        let name: String = row.get(0);
        if name != wanted {
            info!(slot = %name, requested = %wanted, "Adopting the existing wal2json replication slot");
        }
        return Ok(name);
    }

    client
        .query(SLOT_CREATE_SQL, &[&wanted])
        .await
        .map_err(|error| {
            format!(
                "failed to create the replication slot {wanted} (the database needs the wal2json \
                 output plugin and a user with REPLICATION): {error}"
            )
        })?;
    info!(slot = %wanted, "Created the wal2json replication slot");
    Ok(wanted.to_owned())
}

async fn load_publication(
    client: &tokio_postgres::Client,
    publication: &str,
) -> Result<Option<PublicationFilter>, String> {
    let rows = client
        .query(PUBLICATION_SQL, &[&publication])
        .await
        .map_err(|error| format!("failed to read the publication {publication}: {error}"))?;
    let Some(row) = rows.first() else {
        return Ok(None);
    };

    let mut actions = Vec::new();
    if row.get::<_, Option<bool>>(0).unwrap_or(false) {
        actions.push("insert");
    }
    if row.get::<_, Option<bool>>(1).unwrap_or(false) {
        actions.push("update");
    }
    if row.get::<_, Option<bool>>(2).unwrap_or(false) {
        actions.push("delete");
    }

    let membership: String = row.get::<_, Option<String>>(3).unwrap_or_default();
    let tables: Vec<(String, String)> = membership
        .split('\u{2}')
        .filter(|entry| !entry.is_empty())
        .filter_map(|entry| {
            let (schema, table) = entry.split_once('\u{1}')?;
            Some((schema.to_owned(), table.to_owned()))
        })
        .collect();

    Ok(Some(PublicationFilter {
        actions: actions.join(","),
        tables: wal::add_tables(
            tables
                .iter()
                .map(|(schema, table)| (schema.as_str(), table.as_str())),
        ),
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tenant(id: &str, slot: Option<&str>) -> TenantConfig {
        TenantConfig {
            id: id.to_owned(),
            external_id: Some(id.to_owned()),
            jwt_secret: "secret".to_owned(),
            jwt_jwks: None,
            publishable_key: None,
            secret_key_hash: None,
            previous_secret_key_hash: None,
            anon_key_hash: None,
            service_role_key_hash: None,
            legacy_api_keys_enabled: true,
            db_host: "127.0.0.1".to_owned(),
            db_port: 5432,
            db_name: "postgres".to_owned(),
            db_user: "postgres".to_owned(),
            db_password: String::new(),
            slot_name: slot.map(str::to_owned),
            publication: wal::DEFAULT_PUBLICATION.to_owned(),
            poll_interval_ms: wal::DEFAULT_POLL_INTERVAL_MS,
            poll_max_changes: wal::DEFAULT_POLL_MAX_CHANGES,
            poll_max_record_bytes: wal::DEFAULT_POLL_MAX_RECORD_BYTES as i32,
            domains: Vec::new(),
        }
    }

    #[test]
    fn a_tenant_without_a_slot_name_gets_a_default() {
        assert_eq!(
            slot_name(&tenant("proj-1.example", None)),
            "supabase_realtime_proj_1_example"
        );
        assert_eq!(
            slot_name(&tenant("proj-1", Some("supabase_realtime_proj_1_ab12"))),
            "supabase_realtime_proj_1_ab12"
        );
        assert_eq!(
            slot_name(&tenant("proj-1", Some("   "))),
            "supabase_realtime_proj_1"
        );
    }

    #[test]
    fn the_poll_uses_the_registration_parameters() {
        let mut config = tenant("proj-1", None);
        config.publication = "other_pub".to_owned();
        config.poll_max_changes = 5;
        config.poll_max_record_bytes = 2048;
        config.poll_interval_ms = 250;

        let feed = change_feed(&config);
        assert_eq!(feed.publication, "other_pub");
        assert_eq!(feed.slot, "supabase_realtime_proj_1");
        assert_eq!(feed.max_changes, 5);
        assert_eq!(feed.max_record_bytes, 2048);
        assert_eq!(feed.interval, Duration::from_millis(250));
    }

    #[test]
    fn a_passwordless_tenant_sends_no_password() {
        let config = connection_config(&tenant("proj-1", None));
        assert_eq!(
            config.get_password(),
            None,
            "an empty password must not be sent"
        );
        assert_eq!(config.get_user(), Some("postgres"));
        assert_eq!(config.get_dbname(), Some("postgres"));

        let mut with_password = tenant("proj-1", None);
        with_password.db_password = "with space".to_owned();
        let config = connection_config(&with_password);
        assert_eq!(config.get_password(), Some("with space".as_bytes()));
    }
}

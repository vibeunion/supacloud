use crate::broadcast::ChannelHub;
use crate::cluster_cdc::RealtimeClusterCoordinator;
use crate::pgoutput::{build_table_invalidation_ticks, PgOutputStream, ReplicationFrame};
use crate::shape_stream::ShapeStreamHub;
use crate::tenant::TenantConfig;
use crate::wal::ChangeFeed;
use dashmap::DashMap;
use parking_lot::RwLock;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::sync::{oneshot, Notify};
use tracing::{debug, info, warn};

/// Bounded wait when an HTTP `/pull` or Shape WebSocket handshake asks an
/// active/standby listener to confirm WAL catch-up before reading `ShapeStreamHub`.
const SYNC_WAIT_TIMEOUT: Duration = Duration::from_millis(1500);

/// Grace period after active WebSocket subscribers drop to `0` before flushing
/// dirty shapes, sending `CopyDone`, and releasing the replication connection.
const IDLE_DISCONNECT_GRACE: Duration = Duration::from_secs(2);
const IDLE_SLOT_STANDBY_HEARTBEAT: Duration = Duration::from_secs(30);
const FOLLOWER_LEASE_RETRY_INTERVAL: Duration = Duration::from_secs(1);
const STATUS_FEEDBACK_INTERVAL: Duration = Duration::from_secs(10);
const PARTITION_REFRESH_INTERVAL: Duration = Duration::from_secs(6 * 60 * 60);
const MAINTENANCE_TICK_INTERVAL: Duration = Duration::from_millis(500);

/// Adopt an existing `pgoutput` replication slot for this database/prefix.
const PGOUTPUT_SLOT_LOOKUP_SQL: &str = "\
SELECT slot_name FROM pg_replication_slots \
WHERE database = current_database() AND plugin = 'pgoutput' \
  AND (slot_name = $1 OR starts_with(slot_name, $1 || '_')) \
ORDER BY slot_name LIMIT 1";

/// Find legacy inactive `wal2json` slots matching this tenant prefix so they can
/// be dropped during upgrade instead of retaining unbounded WAL on disk.
const LEGACY_WAL2JSON_SLOT_LOOKUP_SQL: &str = "\
SELECT slot_name FROM pg_replication_slots \
WHERE database = current_database() AND plugin = 'wal2json' AND NOT active \
  AND (slot_name = $1 OR starts_with(slot_name, $1 || '_'))";

const SLOT_DROP_SQL: &str = "SELECT pg_drop_replication_slot($1)";
const SLOT_CREATE_PGOUTPUT_SQL: &str = "SELECT pg_create_logical_replication_slot($1, 'pgoutput')";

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
    /// elect a single active `pgoutput` logical replication slot holder per tenant and
    /// fan out invalidation / Shape / DB-broadcast events in 1-hop over `PeerMeshNode`.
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

    /// Start a native `pgoutput` streaming CDC listener for a given tenant.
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

    /// Stop listener for a tenant.
    pub fn stop_listener(&self, tenant_id: &str) {
        if let Some((_, prev)) = self.active_listeners.remove(tenant_id) {
            prev.sync.slot_ready.store(false, Ordering::Release);
            prev.sync.initial_probe_done.store(true, Ordering::Release);
            prev.sync.poll_done_notify.notify_waiters();
            let _ = prev.stop_tx.send(());
        }
    }

    /// Gracefully stops all active `pgoutput` streaming listeners, releases owned
    /// `supacloud_realtime_slot_leases` rows, and broadcasts 1-hop `RealtimeSlotHandoff`
    /// so surviving replicas take over active WAL slots during rolling upgrades.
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

    /// Wakes the tenant's streaming CDC listener and waits for the stream to confirm
    /// WAL catch-up up to the server's current head so HTTP `/pull` and Shape
    /// WebSocket handshakes observe recently committed writes without SQL polling.
    pub async fn sync_if_ready(&self, tenant_id: &str) {
        let Some(sync) = self.active_listeners.get(tenant_id).and_then(|ctrl| {
            let ready = ctrl.sync.slot_ready.load(Ordering::Acquire);
            let probed = ctrl.sync.initial_probe_done.load(Ordering::Acquire);
            (ready || !probed).then(|| ctrl.sync.clone())
        }) else {
            return;
        };

        if !sync.slot_ready.load(Ordering::Acquire)
            && !sync.initial_probe_done.load(Ordering::Acquire)
        {
            let probe_deadline = tokio::time::Instant::now() + SYNC_WAIT_TIMEOUT;
            while !sync.initial_probe_done.load(Ordering::Acquire) {
                let notified = sync.poll_done_notify.notified();
                tokio::pin!(notified);
                notified.as_mut().enable();
                sync.wake_notify.notify_one();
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
            if tokio::time::Instant::now() >= deadline {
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
    Stopped(u64),
    IdleStandby(u64),
    Retry(String),
}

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
        "Starting native pgoutput streaming CDC listener for tenant"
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

        let control_cfg = connection_config(&tenant);
        let control_conn = tokio::select! {
            biased;
            _ = &mut stop_rx => {
                if let Some(ref coord) = cluster {
                    let _ = coord.release_slot_lease(&tenant_id).await;
                }
                sync.slot_ready.store(false, Ordering::Release);
                sync.poll_done_notify.notify_waiters();
                return;
            }
            conn = control_cfg.connect(tokio_postgres::NoTls) => conn,
        };
        attempts += 1;

        let (client, connection) = match control_conn {
            Ok(pair) => pair,
            Err(error) => {
                sync.slot_ready.store(false, Ordering::Release);
                sync.initial_probe_done.store(true, Ordering::Release);
                sync.poll_done_notify.notify_waiters();
                if attempts == 1 {
                    warn!(tenant = %tenant_id, error = %error, "Failed to connect to Postgres control session, retrying...");
                } else {
                    debug!(tenant = %tenant_id, error = %error, "Failed to connect to Postgres control session, retrying...");
                }
                let delay = backoff.next().unwrap_or(Duration::from_secs(10));
                tokio::select! {
                    biased;
                    _ = &mut stop_rx => return,
                    _ = tokio::time::sleep(delay) => continue,
                }
            }
        };

        let driver = tokio::spawn(async move {
            if let Err(error) = connection.await {
                debug!(error = %error, "Postgres control connection closed");
            }
        });

        let slot = match bootstrap_tenant_metadata_and_slot(&tenant_id, &client, &feed).await {
            Ok(s) => s,
            Err(error) => {
                driver.abort();
                sync.slot_ready.store(false, Ordering::Release);
                sync.initial_probe_done.store(true, Ordering::Release);
                sync.poll_done_notify.notify_waiters();
                warn!(tenant = %tenant_id, error = %error, "Failed to bootstrap pgoutput slot, retrying...");
                let delay = backoff.next().unwrap_or(Duration::from_secs(10));
                tokio::select! {
                    biased;
                    _ = &mut stop_rx => return,
                    _ = tokio::time::sleep(delay) => continue,
                }
            }
        };

        let stream_res = tokio::select! {
            biased;
            _ = &mut stop_rx => {
                driver.abort();
                if let Some(ref coord) = cluster {
                    let _ = coord.release_slot_lease(&tenant_id).await;
                }
                sync.slot_ready.store(false, Ordering::Release);
                sync.poll_done_notify.notify_waiters();
                return;
            }
            res = PgOutputStream::connect(&tenant) => res,
        };

        let mut pg_stream = match stream_res {
            Ok(s) => s,
            Err(error) => {
                driver.abort();
                sync.slot_ready.store(false, Ordering::Release);
                sync.initial_probe_done.store(true, Ordering::Release);
                sync.poll_done_notify.notify_waiters();
                warn!(tenant = %tenant_id, error = %error, "Failed to open pgoutput replication stream, retrying...");
                let delay = backoff.next().unwrap_or(Duration::from_secs(10));
                tokio::select! {
                    biased;
                    _ = &mut stop_rx => return,
                    _ = tokio::time::sleep(delay) => continue,
                }
            }
        };

        backoff = make_backoff();
        let outcome = stream_changes(
            &hub,
            shape_hub.as_ref(),
            cluster.as_ref(),
            &tenant_id,
            &client,
            &mut pg_stream,
            &feed,
            &slot,
            &mut stop_rx,
            &sync,
        )
        .await;

        driver.abort();
        drop(client);

        match outcome {
            Outcome::Stopped(flushed_lsn) => {
                pg_stream.close_gracefully(flushed_lsn).await;
                if let Some(ref coord) = cluster {
                    let _ = coord.release_slot_lease(&tenant_id).await;
                }
                sync.slot_ready.store(false, Ordering::Release);
                sync.poll_done_notify.notify_waiters();
                info!(tenant = %tenant_id, "Stopping native pgoutput CDC listener");
                return;
            }
            Outcome::IdleStandby(flushed_lsn) => {
                pg_stream.close_gracefully(flushed_lsn).await;
                if let Some(ref coord) = cluster {
                    let _ = coord.release_slot_lease(&tenant_id).await;
                }
                sync.slot_ready.store(false, Ordering::Release);
                sync.initial_probe_done.store(false, Ordering::Release);
                if active_consumer_count(&hub, shape_hub.as_ref(), cluster.as_ref(), &tenant_id)
                    == 0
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
                drop(pg_stream);
                sync.slot_ready.store(false, Ordering::Release);
                sync.initial_probe_done.store(true, Ordering::Release);
                sync.poll_done_notify.notify_waiters();
                warn!(tenant = %tenant_id, error = %error, "pgoutput CDC stream stopped, reconnecting");
                let delay = backoff.next().unwrap_or(Duration::from_secs(10));
                tokio::select! {
                    biased;
                    _ = &mut stop_rx => return,
                    _ = tokio::time::sleep(delay) => {}
                }
            }
        }
    }
}

async fn bootstrap_tenant_metadata_and_slot(
    tenant_id: &str,
    client: &tokio_postgres::Client,
    feed: &ChangeFeed,
) -> Result<String, String> {
    if let Err(error) = client.batch_execute(ENSURE_MESSAGE_PARTITIONS_SQL).await {
        debug!(tenant = %tenant_id, %error, "Could not create realtime.messages partitions");
    }
    if let Err(error) = client
        .batch_execute(crate::crdt_store::ENSURE_CRDT_SNAPSHOTS_SQL)
        .await
    {
        debug!(tenant = %tenant_id, %error, "Could not ensure realtime.crdt_snapshots table");
    }
    if let Err(error) = client
        .batch_execute(crate::shape_store::ENSURE_SHAPE_STREAMS_SQL)
        .await
    {
        debug!(tenant = %tenant_id, %error, "Could not ensure realtime.shape_streams tables");
    }

    // Best-effort enable partition-root publishing & include realtime.messages for DB broadcasts.
    let pub_ident = crate::pgoutput::escape_pg_ident(&feed.publication);
    let _ = client
        .batch_execute(&format!(
            "ALTER PUBLICATION \"{pub_ident}\" SET (publish_via_partition_root = true)"
        ))
        .await;
    let _ = client
        .batch_execute(&format!(
            "ALTER PUBLICATION \"{pub_ident}\" ADD TABLE realtime.messages"
        ))
        .await;

    ensure_pgoutput_slot(client, &feed.slot).await
}

/// Adopts an existing `pgoutput` slot, drops any inactive legacy `wal2json` slot with the
/// same tenant prefix to avoid WAL retention bloat, and creates the `pgoutput` slot once.
async fn ensure_pgoutput_slot(
    client: &tokio_postgres::Client,
    wanted: &str,
) -> Result<String, String> {
    let existing = client
        .query(PGOUTPUT_SLOT_LOOKUP_SQL, &[&wanted])
        .await
        .map_err(|error| format!("failed to look up pgoutput replication slot: {error}"))?;
    if let Some(row) = existing.first() {
        let name: String = row.get(0);
        if name != wanted {
            info!(slot = %name, requested = %wanted, "Adopting existing pgoutput replication slot");
        }
        return Ok(name);
    }

    if let Ok(legacy_rows) = client
        .query(LEGACY_WAL2JSON_SLOT_LOOKUP_SQL, &[&wanted])
        .await
    {
        for row in legacy_rows {
            let legacy_name: String = row.get(0);
            if let Err(err) = client.query(SLOT_DROP_SQL, &[&legacy_name]).await {
                debug!(slot = %legacy_name, error = %err, "Could not drop legacy inactive wal2json slot");
            } else {
                info!(slot = %legacy_name, "Dropped legacy inactive wal2json replication slot");
            }
        }
    }

    client
        .query(SLOT_CREATE_PGOUTPUT_SQL, &[&wanted])
        .await
        .map_err(|error| {
            format!(
                "failed to create pgoutput replication slot {wanted} (requires wal_level=logical and REPLICATION): {error}"
            )
        })?;
    info!(slot = %wanted, "Created native pgoutput replication slot");
    Ok(wanted.to_owned())
}

#[allow(clippy::too_many_arguments)]
async fn stream_changes(
    hub: &Arc<ChannelHub>,
    shape_hub: Option<&Arc<ShapeStreamHub>>,
    cluster: Option<&Arc<RealtimeClusterCoordinator>>,
    tenant_id: &str,
    client: &tokio_postgres::Client,
    pg_stream: &mut PgOutputStream,
    feed: &ChangeFeed,
    slot: &str,
    stop_rx: &mut oneshot::Receiver<()>,
    sync: &ListenerSyncState,
) -> Outcome {
    let initial_head_lsn = match pg_stream.identify_system().await {
        Ok(lsn) => lsn,
        Err(err) => return Outcome::Retry(format!("IDENTIFY_SYSTEM failed: {err}")),
    };
    if let Err(err) = pg_stream
        .start_replication(slot, &feed.publication, 0)
        .await
    {
        return Outcome::Retry(format!("START_REPLICATION failed: {err}"));
    }

    let mut flushed_lsn: u64 = 0;
    let mut fence_requested = false;
    let mut last_feedback_at = Instant::now();
    let mut partitions_refreshed_at = Instant::now();
    let lease_renew_every = cluster
        .map(|c| Duration::from_millis((c.lease_ttl_ms() / 3).max(250)))
        .unwrap_or(Duration::from_secs(3));
    let mut lease_renew_at = Instant::now() + lease_renew_every;
    let mut idle_since: Option<Instant> = None;
    let mut initial_ready_signaled = false;
    // Ask the server for an immediate keepalive watermark so readiness completes in <1ms.
    let _ = pg_stream.send_standby_status_update(0, true).await;

    let mut tick = tokio::time::interval(MAINTENANCE_TICK_INTERVAL);
    tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);

    loop {
        tokio::select! {
            biased;
            _ = &mut *stop_rx => return Outcome::Stopped(flushed_lsn),
            _ = sync.wake_notify.notified() => {
                idle_since = None;
                fence_requested = true;
                sync.poll_active.store(true, Ordering::Release);
                if let Err(err) = pg_stream.send_standby_status_update(flushed_lsn, true).await {
                    sync.poll_active.store(false, Ordering::Release);
                    return Outcome::Retry(err);
                }
                last_feedback_at = Instant::now();
            }
            ev = pg_stream.next_event() => {
                let frame = match ev {
                    Ok(f) => f,
                    Err(err) => {
                        sync.poll_active.store(false, Ordering::Release);
                        return Outcome::Retry(err);
                    }
                };
                match frame {
                    ReplicationFrame::Transaction(tx) => {
                        for bcast in &tx.db_broadcasts {
                            let full_topic = format!("realtime:{}", bcast.topic);
                            hub.send_to_topic(
                                tenant_id,
                                &full_topic,
                                None,
                                crate::protocol::PhoenixV2Message::broadcast(
                                    full_topic.clone(),
                                    serde_json::json!({
                                        "type": "broadcast",
                                        "event": bcast.event,
                                        "payload": bcast.payload,
                                    }),
                                ),
                            );
                            if let Some(coord) = cluster {
                                coord.relay_db_broadcast(
                                    tenant_id,
                                    &full_topic,
                                    &bcast.event,
                                    &bcast.payload,
                                );
                            }
                        }

                        if let Some(sh) = shape_hub {
                            for mutation in &tx.mutations {
                                if let Err(err) = sh.ingest_mutation(tenant_id, mutation).await {
                                    warn!(
                                        tenant = %tenant_id,
                                        error = %err,
                                        "Failed to route pgoutput WAL mutation into ShapeStreamHub"
                                    );
                                } else if let Some(coord) = cluster {
                                    coord.relay_shape_mutation(tenant_id, mutation);
                                }
                            }
                        }

                        let ticks = build_table_invalidation_ticks(&tx);
                        for inv_tick in &ticks {
                            hub.dispatch_table_invalidation(tenant_id, inv_tick);
                            if let Some(coord) = cluster {
                                coord.relay_table_invalidation(tenant_id, inv_tick);
                            }
                        }

                        flushed_lsn = flushed_lsn.max(tx.end_lsn);
                        if let Err(err) = pg_stream.send_standby_status_update(flushed_lsn, false).await {
                            sync.poll_active.store(false, Ordering::Release);
                            return Outcome::Retry(err);
                        }
                        last_feedback_at = Instant::now();

                        if !initial_ready_signaled && flushed_lsn >= initial_head_lsn {
                            initial_ready_signaled = true;
                            sync.slot_ready.store(true, Ordering::Release);
                            sync.initial_probe_done.store(true, Ordering::Release);
                            sync.poll_epoch.fetch_add(1, Ordering::AcqRel);
                            sync.poll_done_notify.notify_waiters();
                        }
                        if fence_requested {
                            fence_requested = false;
                            sync.poll_epoch.fetch_add(1, Ordering::AcqRel);
                            sync.poll_active.store(false, Ordering::Release);
                            sync.poll_done_notify.notify_waiters();
                        }
                    }
                    ReplicationFrame::Keepalive { wal_end, reply_requested } => {
                        if !pg_stream.in_transaction() && wal_end > flushed_lsn {
                            flushed_lsn = wal_end;
                        }
                        if reply_requested || last_feedback_at.elapsed() >= STATUS_FEEDBACK_INTERVAL {
                            if let Err(err) = pg_stream.send_standby_status_update(flushed_lsn, false).await {
                                sync.poll_active.store(false, Ordering::Release);
                                return Outcome::Retry(err);
                            }
                            last_feedback_at = Instant::now();
                        }
                        if !initial_ready_signaled && flushed_lsn >= initial_head_lsn {
                            initial_ready_signaled = true;
                            sync.slot_ready.store(true, Ordering::Release);
                            sync.initial_probe_done.store(true, Ordering::Release);
                            sync.poll_epoch.fetch_add(1, Ordering::AcqRel);
                            sync.poll_done_notify.notify_waiters();
                        }
                        if fence_requested && flushed_lsn >= wal_end {
                            fence_requested = false;
                            sync.poll_epoch.fetch_add(1, Ordering::AcqRel);
                            sync.poll_active.store(false, Ordering::Release);
                            sync.poll_done_notify.notify_waiters();
                        }
                    }
                    ReplicationFrame::CopyDone => {
                        sync.poll_active.store(false, Ordering::Release);
                        return Outcome::Retry("server ended pgoutput CopyBoth stream".to_owned());
                    }
                }
            }
            _ = tick.tick() => {
                if let Some(coord) = cluster {
                    if Instant::now() >= lease_renew_at {
                        match coord.try_acquire_slot_lease(tenant_id).await {
                            Ok(true) => {
                                lease_renew_at = Instant::now() + lease_renew_every;
                            }
                            Ok(false) => {
                                return Outcome::Retry("lost cluster WAL replication slot lease".to_owned());
                            }
                            Err(err) => {
                                debug!(tenant = %tenant_id, %err, "transient cluster slot lease renewal failure");
                            }
                        }
                    }
                }

                if partitions_refreshed_at.elapsed() >= PARTITION_REFRESH_INTERVAL {
                    partitions_refreshed_at = Instant::now();
                    if let Err(error) = client.batch_execute(ENSURE_MESSAGE_PARTITIONS_SQL).await {
                        debug!(tenant = %tenant_id, %error, "Could not refresh realtime.messages partitions");
                    }
                }

                if last_feedback_at.elapsed() >= STATUS_FEEDBACK_INTERVAL {
                    if let Err(err) = pg_stream.send_standby_status_update(flushed_lsn, false).await {
                        return Outcome::Retry(err);
                    }
                    last_feedback_at = Instant::now();
                }

                if active_consumer_count(hub, shape_hub, cluster, tenant_id) == 0 {
                    let since = *idle_since.get_or_insert_with(Instant::now);
                    if since.elapsed() >= IDLE_DISCONNECT_GRACE {
                        if let Some(sh) = shape_hub {
                            sh.flush_tenant(tenant_id).await;
                        }
                        sync.poll_epoch.fetch_add(1, Ordering::AcqRel);
                        sync.poll_active.store(false, Ordering::Release);
                        sync.poll_done_notify.notify_waiters();
                        return Outcome::IdleStandby(flushed_lsn);
                    }
                } else {
                    idle_since = None;
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::wal;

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
    fn the_feed_uses_the_registration_parameters() {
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

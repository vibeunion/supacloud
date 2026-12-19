use crate::broadcast::ChannelHub;
use crate::tenant::TenantConfig;
use crate::wal::{self, ChangeFeed, PublicationFilter};
use dashmap::DashMap;
use serde_json::{json, Value};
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

/// Official `realtime.list_changes`: one slot read, then `realtime.apply_rls`.
/// Rows with no matching subscription are already removed. A null `wal` is the
/// sentinel that reports how many slot records were consumed.
const LIST_CHANGES_SQL: &str = "\
SELECT wal, subscription_ids::text[], errors \
FROM realtime.list_changes($1::name, $2::name, $3::integer, $4::integer) \
WHERE wal IS NOT NULL";

/// Advances a slot whose publication does not exist yet. `list_changes` does
/// not call `pg_logical_slot_get_changes` when the publication is missing, and
/// a stalled slot retains WAL. Nothing from this call is delivered.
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
///
/// The official tenant schema stores them in `realtime.messages`; upstream
/// Realtime delivers them to the topic's subscribers. The gateway polls the
/// table with a `(inserted_at, id)` cursor so a DB broadcast reaches the same
/// clients as a socket broadcast without a second schema object.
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

struct TenantListenerControl {
    stop_tx: oneshot::Sender<()>,
    wake_notify: Arc<Notify>,
}

pub struct PostgresListenerManager {
    hub: Arc<ChannelHub>,
    active_listeners: Arc<DashMap<String, TenantListenerControl>>,
}

impl PostgresListenerManager {
    pub fn new(hub: Arc<ChannelHub>) -> Arc<Self> {
        let active_listeners: Arc<DashMap<String, TenantListenerControl>> =
            Arc::new(DashMap::new());
        let listeners_for_hook = Arc::clone(&active_listeners);
        hub.set_tenant_wake_hook(Arc::new(move |tenant_id: &str| {
            if let Some(ctrl) = listeners_for_hook.get(tenant_id) {
                ctrl.wake_notify.notify_one();
            }
        }));
        Arc::new(Self {
            hub,
            active_listeners,
        })
    }

    /// Start a Postgres CDC poller for a given tenant
    pub fn start_listener(&self, tenant: TenantConfig) {
        let tenant_id = tenant.id.clone();
        if let Some((_, prev)) = self.active_listeners.remove(&tenant_id) {
            let _ = prev.stop_tx.send(());
        }

        let (stop_tx, stop_rx) = oneshot::channel();
        let wake_notify = Arc::new(Notify::new());
        self.active_listeners.insert(
            tenant_id,
            TenantListenerControl {
                stop_tx,
                wake_notify: Arc::clone(&wake_notify),
            },
        );

        let hub = self.hub.clone();
        tokio::spawn(async move {
            run_listener_loop(hub, tenant, stop_rx, wake_notify).await;
        });
    }

    /// Stop listener for a tenant
    pub fn stop_listener(&self, tenant_id: &str) {
        if let Some((_, prev)) = self.active_listeners.remove(tenant_id) {
            let _ = prev.stop_tx.send(());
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

enum Outcome {
    Stopped,
    IdleStandby,
    Retry(String),
}

const IDLE_DISCONNECT_GRACE: Duration = Duration::from_secs(2);
const IDLE_SLOT_STANDBY_HEARTBEAT: Duration = Duration::from_secs(30);

async fn run_listener_loop(
    hub: Arc<ChannelHub>,
    tenant: TenantConfig,
    mut stop_rx: oneshot::Receiver<()>,
    wake_notify: Arc<Notify>,
) {
    let tenant_id = tenant.id.clone();
    let feed = change_feed(&tenant);
    info!(
        tenant = %tenant_id,
        publication = %feed.publication,
        slot = %feed.slot,
        "Starting Postgres CDC poller for tenant"
    );

    let mut backoff = Duration::from_millis(500);
    let max_backoff = Duration::from_secs(10);
    let mut attempts = 0_u32;

    loop {
        let config = connection_config(&tenant);
        let connection = tokio::select! {
            _ = &mut stop_rx => {
                info!(tenant = %tenant_id, "Stopping Postgres listener (canceled)");
                return;
            }
            connection = config.connect(tokio_postgres::NoTls) => connection,
        };
        attempts += 1;

        match connection {
            Ok((client, connection)) => {
                debug!(tenant = %tenant_id, "Connected to Postgres for the change stream");
                backoff = Duration::from_millis(500);
                let driver = tokio::spawn(async move {
                    if let Err(error) = connection.await {
                        debug!(error = %error, "Postgres change stream connection closed");
                    }
                });
                let outcome =
                    poll_changes(&hub, &tenant_id, &client, &feed, &mut stop_rx, &wake_notify)
                        .await;
                driver.abort();
                match outcome {
                    Outcome::Stopped => {
                        info!(tenant = %tenant_id, "Stopping Postgres CDC poller");
                        return;
                    }
                    Outcome::IdleStandby => {
                        debug!(
                            tenant = %tenant_id,
                            "No active WebSocket subscribers; releasing Postgres socket for Scale-to-Zero standby"
                        );
                        drop(client);
                        if hub.tenant_connection_count(&tenant_id) == 0 {
                            tokio::select! {
                                _ = &mut stop_rx => return,
                                _ = wake_notify.notified() => {}
                                _ = tokio::time::sleep(IDLE_SLOT_STANDBY_HEARTBEAT) => {}
                            }
                        }
                        continue;
                    }
                    Outcome::Retry(error) => {
                        warn!(tenant = %tenant_id, error = %error, "Postgres CDC poller stopped, reconnecting");
                    }
                }
            }
            Err(error) => {
                if attempts == 1 {
                    warn!(tenant = %tenant_id, error = %error, "Failed to connect to Postgres for the change stream, retrying...");
                } else {
                    debug!(tenant = %tenant_id, error = %error, "Failed to connect to Postgres, retrying...");
                }
            }
        }

        tokio::select! {
            _ = &mut stop_rx => return,
            _ = tokio::time::sleep(backoff) => {
                backoff = (backoff * 2).min(max_backoff);
            }
        }
    }
}

/// Streams the slot into the hub while subscribers exist, and releases the PG
/// connection after `IDLE_DISCONNECT_GRACE` when 0 sockets are connected.
async fn poll_changes(
    hub: &Arc<ChannelHub>,
    tenant_id: &str,
    client: &tokio_postgres::Client,
    feed: &ChangeFeed,
    stop_rx: &mut oneshot::Receiver<()>,
    wake_notify: &Arc<Notify>,
) -> Outcome {
    let slot = match ensure_slot(client, &feed.slot).await {
        Ok(slot) => slot,
        Err(error) => return Outcome::Retry(error),
    };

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
    if let Err(error) = client
        .batch_execute(crate::shape_store::ENSURE_SHAPE_STREAMS_SQL)
        .await
    {
        debug!(tenant = %tenant_id, %error, "Could not ensure realtime.shape_streams tables");
    }
    let mut partitions_refreshed_at = std::time::Instant::now();

    let mut publication: Option<PublicationFilter> = None;
    let mut publication_missing = false;
    let mut refresh_at = std::time::Instant::now();
    let mut warned_missing_publication = false;
    let mut idle_since: Option<std::time::Instant> = None;

    loop {
        if hub.tenant_connection_count(tenant_id) == 0 {
            let since = *idle_since.get_or_insert_with(std::time::Instant::now);
            if since.elapsed() >= IDLE_DISCONNECT_GRACE {
                // Drain/advance slot once before parking into Scale-to-Zero standby
                let _ = client
                    .query(DISCARD_SLOT_SQL, &[&slot, &feed.max_changes])
                    .await;
                return Outcome::IdleStandby;
            }
        } else {
            idle_since = None;
        }

        tokio::select! {
            _ = &mut *stop_rx => return Outcome::Stopped,
            _ = wake_notify.notified() => {
                idle_since = None;
            }
            _ = tokio::time::sleep(feed.interval) => {}
        }
        if client.is_closed() {
            return Outcome::Retry("the change stream connection closed".to_owned());
        }

        if partitions_refreshed_at.elapsed() >= Duration::from_secs(6 * 60 * 60) {
            partitions_refreshed_at = std::time::Instant::now();
            if let Err(error) = client.batch_execute(ENSURE_MESSAGE_PARTITIONS_SQL).await {
                debug!(tenant = %tenant_id, %error, "Could not refresh realtime.messages partitions");
            }
        }

        if broadcast_polling {
            match poll_broadcasts(
                hub,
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

        if publication.is_none() || std::time::Instant::now() >= refresh_at {
            refresh_at = std::time::Instant::now() + PUBLICATION_REFRESH;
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
                Err(error) => return Outcome::Retry(error),
            }
        }

        if publication_missing {
            if let Err(error) = client
                .query(DISCARD_SLOT_SQL, &[&slot, &feed.max_changes])
                .await
            {
                return Outcome::Retry(error.to_string());
            }
            continue;
        }

        let max_bytes = i32::try_from(feed.max_record_bytes).unwrap_or(i32::MAX);
        let rows = match client
            .query(
                LIST_CHANGES_SQL,
                &[&feed.publication, &slot, &feed.max_changes, &max_bytes],
            )
            .await
        {
            Ok(rows) => rows,
            Err(error) => return Outcome::Retry(error.to_string()),
        };

        for (index, row) in rows.iter().enumerate() {
            let wal: Value = row.get(0);
            let subscription_ids: Vec<String> = row.get(1);
            let errors: Vec<String> = row.get::<_, Option<Vec<String>>>(2).unwrap_or_default();
            if subscription_ids.is_empty() {
                continue;
            }
            hub.dispatch_applied(tenant_id, &wal, &errors, &subscription_ids);
            if index + 1 >= POLL_YIELD_AFTER {
                tokio::task::yield_now().await;
            }
        }
    }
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
                json!({ "type": "broadcast", "event": event, "payload": payload }),
            ),
        );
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

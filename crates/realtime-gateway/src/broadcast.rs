use crate::presence::{PresenceDiff, PresenceManager};
use crate::protocol::PhoenixV2Message;
use bytes::Bytes;
use dashmap::DashMap;
use parking_lot::RwLock;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use smallvec::SmallVec;
use std::collections::{BTreeMap, HashMap, HashSet};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use supacloud_runtime_core::cluster_mesh::{MeshChannel, PeerMeshNode, PeerMeshStats};
use tokio::sync::{mpsc, Notify};

pub const CONN_OUTBOX_CAPACITY: usize = 512;

static CONN_COUNTER: AtomicU64 = AtomicU64::new(1);

pub fn next_connection_id() -> String {
    format!("conn_{}", CONN_COUNTER.fetch_add(1, Ordering::Relaxed))
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PostgresChangeSubscription {
    pub id: Option<String>,
    pub db_id: Option<String>,
    pub event: String,
    pub schema: String,
    pub table: Option<String>,
}

#[derive(Clone)]
pub struct TopicSubscriptionConfig {
    pub join_ref: Option<String>,
    pub broadcast_self: bool,
    pub broadcast_ack: bool,
    pub presence_enabled: bool,
    pub presence_key: Option<String>,
    pub crdt_enabled: bool,
    pub crdt_lease: Option<Arc<crate::crdt::CrdtSubscriberLease>>,
    pub private: bool,
    pub can_broadcast: bool,
    pub postgres_changes: Vec<PostgresChangeSubscription>,
}

impl std::fmt::Debug for TopicSubscriptionConfig {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("TopicSubscriptionConfig")
            .field("join_ref", &self.join_ref)
            .field("broadcast_self", &self.broadcast_self)
            .field("broadcast_ack", &self.broadcast_ack)
            .field("presence_enabled", &self.presence_enabled)
            .field("presence_key", &self.presence_key)
            .field("crdt_enabled", &self.crdt_enabled)
            .field("has_crdt_lease", &self.crdt_lease.is_some())
            .field("private", &self.private)
            .field("can_broadcast", &self.can_broadcast)
            .field("postgres_changes", &self.postgres_changes)
            .finish()
    }
}

pub struct ConnectionState {
    pub id: String,
    pub tenant_id: String,
    pub role: String,
    pub claims: Value,
    pub tx: mpsc::Sender<PhoenixV2Message>,
    pub lagged_notify: Arc<Notify>,
    pub subscriptions: HashMap<String, TopicSubscriptionConfig>,
}

fn topic_key(tenant_id: &str, topic: &str) -> String {
    format!("{tenant_id}\u{1f}{topic}")
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PostgresChangeEvent {
    pub schema: String,
    pub table: String,
    #[serde(rename = "type")]
    pub change_type: String,
    #[serde(default)]
    pub record: Value,
    #[serde(default)]
    pub old_record: Option<Value>,
    #[serde(default)]
    pub columns: Option<Value>,
    #[serde(default)]
    pub commit_timestamp: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
enum RealtimeMeshBroadcastPayload {
    Json {
        payload: Value,
    },
    RawBinary {
        user_event: String,
        payload: Vec<u8>,
    },
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "op", rename_all = "snake_case")]
enum RealtimeMeshPresencePayload {
    Track {
        connection_id: String,
        key: Option<String>,
        payload: Value,
    },
    Untrack {
        connection_id: String,
    },
    Disconnect {
        connection_id: String,
    },
}

type WakeTenantFn = Arc<dyn Fn(&str) + Send + Sync>;
/// Inverted index entry: `(connection_id, topic, echoed_client_sub_id)`
type InvertedSubTargets = SmallVec<[(String, String, String); 4]>;

pub struct ChannelHub {
    connections: DashMap<String, ConnectionState>,
    topic_subscribers: DashMap<String, HashSet<String>>,
    /// O(1) inverted CDC dispatch index: `db_subscription_id -> SmallVec<[(conn_id, topic, client_id); 4]>`
    db_sub_index: DashMap<String, InvertedSubTargets>,
    tenant_conn_counts: DashMap<String, usize>,
    presence: RwLock<PresenceManager>,
    wake_hook: RwLock<Option<WakeTenantFn>>,
    cluster_mesh: RwLock<Option<Arc<PeerMeshNode>>>,
    lagging_drops: AtomicU64,
}

impl ChannelHub {
    pub fn new() -> Arc<Self> {
        Arc::new(Self {
            connections: DashMap::new(),
            topic_subscribers: DashMap::new(),
            db_sub_index: DashMap::new(),
            tenant_conn_counts: DashMap::new(),
            presence: RwLock::new(PresenceManager::new()),
            wake_hook: RwLock::new(None),
            cluster_mesh: RwLock::new(None),
            lagging_drops: AtomicU64::new(0),
        })
    }

    /// Attaches an embedded [`PeerMeshNode`] backplane for 1-hop multi-node WebSocket
    /// broadcasts, raw binary frames, and distributed presence with dead-peer eviction.
    /// Single-node deployments with `peer_count == 0` pay zero serialization cost.
    pub fn attach_cluster_mesh(self: &Arc<Self>, mesh: Arc<PeerMeshNode>) {
        let weak_rx = Arc::downgrade(self);
        mesh.on_receive(move |env| {
            let Some(hub) = weak_rx.upgrade() else {
                return;
            };
            let Some(tenant_id) = env.tenant_id.as_deref() else {
                return;
            };
            match env.channel {
                MeshChannel::RealtimeBroadcast => {
                    let Ok(decoded) =
                        serde_json::from_slice::<RealtimeMeshBroadcastPayload>(&env.payload)
                    else {
                        return;
                    };
                    match decoded {
                        RealtimeMeshBroadcastPayload::Json { payload } => {
                            let msg = PhoenixV2Message::broadcast(&env.topic, payload);
                            hub.send_to_topic(tenant_id, &env.topic, None, msg);
                        }
                        RealtimeMeshBroadcastPayload::RawBinary {
                            user_event,
                            payload,
                        } => {
                            let msg = PhoenixV2Message::binary_user_broadcast(
                                &env.topic, user_event, &payload,
                            );
                            hub.send_to_topic(tenant_id, &env.topic, None, msg);
                        }
                    }
                }
                MeshChannel::RealtimePresence => {
                    let Ok(decoded) =
                        serde_json::from_slice::<RealtimeMeshPresencePayload>(&env.payload)
                    else {
                        return;
                    };
                    match decoded {
                        RealtimeMeshPresencePayload::Track {
                            connection_id,
                            key,
                            payload,
                        } => {
                            let diff = hub.presence.write().track_remote(
                                &env.origin_node_id,
                                tenant_id,
                                &connection_id,
                                &env.topic,
                                key,
                                payload,
                            );
                            if !diff.is_empty() {
                                let msg = PhoenixV2Message::presence_diff(
                                    &env.topic,
                                    json!(diff.joins),
                                    json!(diff.leaves),
                                );
                                hub.send_to_topic(tenant_id, &env.topic, None, msg);
                            }
                        }
                        RealtimeMeshPresencePayload::Untrack { connection_id } => {
                            let maybe_diff = hub.presence.write().untrack_remote(
                                &env.origin_node_id,
                                tenant_id,
                                &connection_id,
                                &env.topic,
                            );
                            if let Some(diff) = maybe_diff {
                                if !diff.is_empty() {
                                    let msg = PhoenixV2Message::presence_diff(
                                        &env.topic,
                                        json!(diff.joins),
                                        json!(diff.leaves),
                                    );
                                    hub.send_to_topic(tenant_id, &env.topic, None, msg);
                                }
                            }
                        }
                        RealtimeMeshPresencePayload::Disconnect { connection_id } => {
                            let diffs = hub.presence.write().untrack_remote_all(
                                &env.origin_node_id,
                                tenant_id,
                                &connection_id,
                            );
                            for (topic, diff) in diffs {
                                if !diff.is_empty() {
                                    let msg = PhoenixV2Message::presence_diff(
                                        &topic,
                                        json!(diff.joins),
                                        json!(diff.leaves),
                                    );
                                    hub.send_to_topic(tenant_id, &topic, None, msg);
                                }
                            }
                        }
                    }
                }
                _ => {}
            }
        });

        let weak_disc = Arc::downgrade(self);
        mesh.on_peer_disconnected(move |dead_peer_id| {
            let Some(hub) = weak_disc.upgrade() else {
                return;
            };
            let evicted = hub.presence.write().evict_remote_node(dead_peer_id);
            for (tenant_id, topic, diff) in evicted {
                let msg =
                    PhoenixV2Message::presence_diff(&topic, json!(diff.joins), json!(diff.leaves));
                hub.send_to_topic(&tenant_id, &topic, None, msg);
            }
        });

        *self.cluster_mesh.write() = Some(mesh);
    }

    pub fn cluster_mesh_stats(&self) -> Option<PeerMeshStats> {
        self.cluster_mesh.read().as_ref().map(|m| m.stats())
    }

    fn relay_mesh_broadcast(
        &self,
        tenant_id: &str,
        topic: &str,
        payload: &RealtimeMeshBroadcastPayload,
    ) {
        let guard = self.cluster_mesh.read();
        let Some(ref mesh) = *guard else {
            return;
        };
        if mesh.is_single_node() {
            return;
        }
        if let Ok(bytes) = serde_json::to_vec(payload) {
            mesh.broadcast(
                MeshChannel::RealtimeBroadcast,
                Some(tenant_id),
                topic,
                Bytes::from(bytes),
            );
        }
    }

    fn relay_mesh_presence(
        &self,
        tenant_id: &str,
        topic: &str,
        payload: &RealtimeMeshPresencePayload,
    ) {
        let guard = self.cluster_mesh.read();
        let Some(ref mesh) = *guard else {
            return;
        };
        if mesh.is_single_node() {
            return;
        }
        if let Ok(bytes) = serde_json::to_vec(payload) {
            mesh.broadcast(
                MeshChannel::RealtimePresence,
                Some(tenant_id),
                topic,
                Bytes::from(bytes),
            );
        }
    }

    pub fn set_tenant_wake_hook(&self, hook: WakeTenantFn) {
        *self.wake_hook.write() = Some(hook);
    }

    fn notify_tenant_activity(&self, tenant_id: &str) {
        if let Some(ref hook) = *self.wake_hook.read() {
            hook(tenant_id);
        }
    }

    pub fn tenant_connection_count(&self, tenant_id: &str) -> usize {
        self.tenant_conn_counts
            .get(tenant_id)
            .map(|c| *c.value())
            .unwrap_or(0)
    }

    pub fn lagging_drops_total(&self) -> u64 {
        self.lagging_drops.load(Ordering::Relaxed)
    }

    fn enqueue_bounded(&self, conn: &ConnectionState, msg: PhoenixV2Message) {
        match conn.tx.try_send(msg) {
            Ok(()) => {}
            Err(mpsc::error::TrySendError::Full(_)) => {
                self.lagging_drops.fetch_add(1, Ordering::Relaxed);
                metrics::counter!("supacloud_realtime_lagging_drops_total").increment(1);
                conn.lagged_notify.notify_one();
            }
            Err(mpsc::error::TrySendError::Closed(_)) => {}
        }
    }

    /// Register a new active WebSocket connection with bounded backpressure outbox.
    pub fn add_connection(
        &self,
        id: String,
        tenant_id: String,
        role: String,
        tx: mpsc::Sender<PhoenixV2Message>,
    ) -> Arc<Notify> {
        let lagged_notify = Arc::new(Notify::new());
        let state = ConnectionState {
            id: id.clone(),
            tenant_id: tenant_id.clone(),
            role: role.clone(),
            claims: json!({ "role": role }),
            tx,
            lagged_notify: Arc::clone(&lagged_notify),
            subscriptions: HashMap::new(),
        };
        self.connections.insert(id, state);
        let became_active = {
            let mut count = self
                .tenant_conn_counts
                .entry(tenant_id.clone())
                .or_insert(0);
            *count += 1;
            *count == 1
        };
        if became_active {
            self.notify_tenant_activity(&tenant_id);
        }
        lagged_notify
    }

    pub fn update_connection_auth(&self, connection_id: &str, role: String, claims: Value) {
        if let Some(mut conn) = self.connections.get_mut(connection_id) {
            conn.role = role;
            conn.claims = claims;
        }
    }

    pub fn connection_claims(&self, connection_id: &str) -> Option<Value> {
        self.connections
            .get(connection_id)
            .map(|conn| conn.claims.clone())
    }

    pub fn connection_role(&self, connection_id: &str) -> Option<String> {
        self.connections
            .get(connection_id)
            .map(|conn| conn.role.clone())
    }

    pub fn is_crdt_enabled(&self, connection_id: &str, topic: &str) -> bool {
        self.connections
            .get(connection_id)
            .and_then(|conn| conn.subscriptions.get(topic).map(|sub| sub.crdt_enabled))
            .unwrap_or(false)
    }

    pub fn subscription_private(&self, connection_id: &str, topic: &str) -> bool {
        self.connections
            .get(connection_id)
            .and_then(|conn| conn.subscriptions.get(topic).map(|sub| sub.private))
            .unwrap_or(false)
    }

    pub fn broadcast_ack_enabled(&self, connection_id: &str, topic: &str) -> bool {
        self.connections
            .get(connection_id)
            .and_then(|conn| conn.subscriptions.get(topic).map(|sub| sub.broadcast_ack))
            .unwrap_or(false)
    }

    pub fn can_broadcast(&self, connection_id: &str, topic: &str) -> bool {
        self.connections
            .get(connection_id)
            .and_then(|conn| {
                conn.subscriptions
                    .get(topic)
                    .map(|sub| !sub.private || sub.can_broadcast)
            })
            .unwrap_or(false)
    }

    pub fn presence_enabled(&self, connection_id: &str, topic: &str) -> bool {
        self.connections
            .get(connection_id)
            .and_then(|conn| {
                conn.subscriptions
                    .get(topic)
                    .map(|sub| sub.presence_enabled)
            })
            .unwrap_or(true)
    }

    pub fn private_topics(&self, connection_id: &str) -> Vec<String> {
        self.connections
            .get(connection_id)
            .map(|conn| {
                conn.subscriptions
                    .iter()
                    .filter(|(_, sub)| sub.private)
                    .map(|(topic, _)| topic.clone())
                    .collect()
            })
            .unwrap_or_default()
    }

    pub fn set_can_broadcast(&self, connection_id: &str, topic: &str, can_broadcast: bool) {
        if let Some(mut conn) = self.connections.get_mut(connection_id) {
            if let Some(sub) = conn.subscriptions.get_mut(topic) {
                sub.can_broadcast = can_broadcast;
            }
        }
    }

    fn unindex_topic_db_subs(
        &self,
        connection_id: &str,
        topic: &str,
        sub: &TopicSubscriptionConfig,
    ) {
        for change in &sub.postgres_changes {
            let Some(db_id) = change.db_id.as_deref() else {
                continue;
            };
            let mut empty = false;
            if let Some(mut slot) = self.db_sub_index.get_mut(db_id) {
                slot.retain(|(cid, top, _)| !(cid == connection_id && top == topic));
                empty = slot.is_empty();
            }
            if empty {
                self.db_sub_index.remove_if(db_id, |_, v| v.is_empty());
            }
        }
    }

    pub fn subscribe(
        &self,
        connection_id: &str,
        tenant_id: &str,
        topic: &str,
        config: TopicSubscriptionConfig,
    ) {
        if let Some(mut conn) = self.connections.get_mut(connection_id) {
            if let Some(prev) = conn.subscriptions.remove(topic) {
                self.unindex_topic_db_subs(connection_id, topic, &prev);
            }
            for change in &config.postgres_changes {
                if let Some(db_id) = change.db_id.as_deref() {
                    let client_id = change.id.clone().unwrap_or_else(|| db_id.to_owned());
                    self.db_sub_index
                        .entry(db_id.to_owned())
                        .or_default()
                        .push((connection_id.to_owned(), topic.to_owned(), client_id));
                }
            }
            conn.subscriptions.insert(topic.to_string(), config);
        }

        self.topic_subscribers
            .entry(topic_key(tenant_id, topic))
            .or_default()
            .insert(connection_id.to_string());
        self.notify_tenant_activity(tenant_id);
    }

    pub fn unsubscribe(
        &self,
        connection_id: &str,
        tenant_id: &str,
        topic: &str,
    ) -> Option<PresenceDiff> {
        if let Some(mut conn) = self.connections.get_mut(connection_id) {
            if let Some(removed) = conn.subscriptions.remove(topic) {
                self.unindex_topic_db_subs(connection_id, topic, &removed);
            }
        }

        let key = topic_key(tenant_id, topic);
        let mut remove_topic = false;
        if let Some(mut subs) = self.topic_subscribers.get_mut(&key) {
            subs.remove(connection_id);
            remove_topic = subs.is_empty();
        }
        if remove_topic {
            self.topic_subscribers.remove_if(&key, |_, s| s.is_empty());
        }

        let diff = self
            .presence
            .write()
            .untrack(tenant_id, connection_id, topic);
        if diff.is_some() {
            self.relay_mesh_presence(
                tenant_id,
                topic,
                &RealtimeMeshPresencePayload::Untrack {
                    connection_id: connection_id.to_owned(),
                },
            );
        }
        diff
    }

    pub fn subscription_db_ids(&self, connection_id: &str) -> Vec<String> {
        self.subscription_db_ids_for_topic(connection_id, None)
    }

    pub fn subscription_db_ids_for_topic(
        &self,
        connection_id: &str,
        topic: Option<&str>,
    ) -> Vec<String> {
        let Some(conn) = self.connections.get(connection_id) else {
            return Vec::new();
        };
        conn.subscriptions
            .iter()
            .filter(|(name, _)| topic.is_none_or(|wanted| wanted == name.as_str()))
            .flat_map(|(_, sub)| sub.postgres_changes.iter())
            .filter_map(|change| change.db_id.clone())
            .collect()
    }

    pub fn remove_connection(&self, connection_id: &str) -> Vec<(String, PresenceDiff)> {
        let Some((_, conn)) = self.connections.remove(connection_id) else {
            return Vec::new();
        };
        let tenant_id = conn.tenant_id;

        {
            let mut zero = false;
            if let Some(mut count) = self.tenant_conn_counts.get_mut(&tenant_id) {
                *count = count.saturating_sub(1);
                zero = *count == 0;
            }
            if zero {
                self.tenant_conn_counts
                    .remove_if(&tenant_id, |_, c| *c == 0);
            }
        }

        let mut joined_topics = Vec::with_capacity(conn.subscriptions.len());
        for (topic, sub) in &conn.subscriptions {
            self.unindex_topic_db_subs(connection_id, topic, sub);
            let key = topic_key(&tenant_id, topic);
            let mut remove_topic = false;
            if let Some(mut subs) = self.topic_subscribers.get_mut(&key) {
                subs.remove(connection_id);
                remove_topic = subs.is_empty();
            }
            if remove_topic {
                self.topic_subscribers.remove_if(&key, |_, s| s.is_empty());
            }
            joined_topics.push(topic.clone());
        }

        let mut diffs = Vec::new();
        for topic in joined_topics {
            if let Some(diff) = self
                .presence
                .write()
                .untrack(&tenant_id, connection_id, &topic)
            {
                diffs.push((topic, diff));
            }
        }
        if !diffs.is_empty() {
            self.relay_mesh_presence(
                &tenant_id,
                "",
                &RealtimeMeshPresencePayload::Disconnect {
                    connection_id: connection_id.to_owned(),
                },
            );
        }
        diffs
    }

    pub fn send_to_connection(&self, connection_id: &str, msg: PhoenixV2Message) {
        if let Some(conn) = self.connections.get(connection_id) {
            self.enqueue_bounded(&conn, msg);
        }
    }

    pub fn broadcast(&self, sender_id: Option<&str>, tenant_id: &str, topic: &str, payload: Value) {
        let msg = PhoenixV2Message::broadcast(topic, payload.clone());
        self.send_to_topic(tenant_id, topic, sender_id, msg);
        self.relay_mesh_broadcast(
            tenant_id,
            topic,
            &RealtimeMeshBroadcastPayload::Json { payload },
        );
    }

    pub fn broadcast_binary(
        &self,
        sender_id: Option<&str>,
        tenant_id: &str,
        topic: &str,
        user_event: &str,
        payload: &[u8],
    ) {
        let outbound = PhoenixV2Message::binary_user_broadcast(topic, user_event, payload);
        self.send_to_topic(tenant_id, topic, sender_id, outbound);
        let needs_mesh = self
            .cluster_mesh
            .read()
            .as_ref()
            .is_some_and(|m| !m.is_single_node());
        if needs_mesh {
            self.relay_mesh_broadcast(
                tenant_id,
                topic,
                &RealtimeMeshBroadcastPayload::RawBinary {
                    user_event: user_event.to_owned(),
                    payload: payload.to_vec(),
                },
            );
        }
    }

    pub fn send_to_topic(
        &self,
        tenant_id: &str,
        topic: &str,
        sender_id: Option<&str>,
        msg: PhoenixV2Message,
    ) {
        let subscriber_ids = self
            .topic_subscribers
            .get(&topic_key(tenant_id, topic))
            .map(|s| s.value().clone())
            .unwrap_or_default();

        for conn_id in subscriber_ids {
            if let Some(conn) = self.connections.get(&conn_id) {
                if let Some(sid) = sender_id {
                    if sid == conn_id {
                        let self_allowed = conn
                            .subscriptions
                            .get(topic)
                            .map(|sub| sub.broadcast_self)
                            .unwrap_or(false);
                        if !self_allowed {
                            continue;
                        }
                    }
                }
                self.enqueue_bounded(&conn, msg.clone());
            }
        }
    }

    pub fn track_presence(
        &self,
        connection_id: &str,
        tenant_id: &str,
        topic: &str,
        key: Option<String>,
        payload: Value,
    ) -> PresenceDiff {
        let diff = self.presence.write().track(
            tenant_id,
            connection_id,
            topic,
            key.clone(),
            payload.clone(),
        );
        self.relay_mesh_presence(
            tenant_id,
            topic,
            &RealtimeMeshPresencePayload::Track {
                connection_id: connection_id.to_owned(),
                key,
                payload,
            },
        );
        diff
    }

    pub fn presence_key(&self, connection_id: &str, topic: &str) -> Option<String> {
        self.connections
            .get(connection_id)?
            .subscriptions
            .get(topic)?
            .presence_key
            .clone()
    }

    pub fn untrack_presence(
        &self,
        connection_id: &str,
        tenant_id: &str,
        topic: &str,
    ) -> Option<PresenceDiff> {
        let diff = self
            .presence
            .write()
            .untrack(tenant_id, connection_id, topic);
        if diff.is_some() {
            self.relay_mesh_presence(
                tenant_id,
                topic,
                &RealtimeMeshPresencePayload::Untrack {
                    connection_id: connection_id.to_owned(),
                },
            );
        }
        diff
    }

    pub fn get_presence_state(&self, tenant_id: &str, topic: &str) -> Value {
        self.presence.read().get_state(tenant_id, topic)
    }

    /// O(K_matched) inverted-index CDC fanout: touches ONLY connections registered
    /// for `subscription_ids` rather than scanning all sockets in the process.
    pub fn dispatch_applied(
        &self,
        tenant_id: &str,
        wal: &Value,
        errors: &[String],
        subscription_ids: &[String],
    ) {
        if subscription_ids.is_empty() {
            return;
        }
        let mut grouped: BTreeMap<(String, String), Vec<String>> = BTreeMap::new();
        for db_id in subscription_ids {
            if let Some(targets) = self.db_sub_index.get(db_id) {
                for (conn_id, topic, client_id) in targets.value().iter() {
                    let list = grouped.entry((conn_id.clone(), topic.clone())).or_default();
                    if !list.contains(client_id) {
                        list.push(client_id.clone());
                    }
                }
            }
        }
        if grouped.is_empty() {
            return;
        }

        let mut data = wal.as_object().cloned().unwrap_or_default();
        data.insert("errors".to_owned(), json!(errors));

        for ((conn_id, topic), matched_ids) in grouped {
            if let Some(conn) = self.connections.get(&conn_id) {
                if conn.tenant_id != tenant_id {
                    continue;
                }
                let payload = json!({
                    "data": data,
                    "ids": matched_ids,
                });
                self.enqueue_bounded(&conn, PhoenixV2Message::postgres_changes(topic, payload));
            }
        }
    }

    pub fn connection_count(&self) -> usize {
        self.connections.len()
    }

    pub fn topic_count(&self) -> usize {
        self.topic_subscribers.len()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn default_sub_config() -> TopicSubscriptionConfig {
        TopicSubscriptionConfig {
            join_ref: Some("1".into()),
            broadcast_self: false,
            broadcast_ack: false,
            presence_key: None,
            presence_enabled: true,
            crdt_enabled: false,
            crdt_lease: None,
            private: false,
            can_broadcast: true,
            postgres_changes: vec![],
        }
    }

    #[tokio::test]
    async fn test_broadcast_and_subscription() {
        let hub = ChannelHub::new();
        let (tx1, mut rx1) = mpsc::channel(CONN_OUTBOX_CAPACITY);
        let (tx2, mut rx2) = mpsc::channel(CONN_OUTBOX_CAPACITY);

        hub.add_connection("c1".into(), "tenant1".into(), "service_role".into(), tx1);
        hub.add_connection("c2".into(), "tenant1".into(), "service_role".into(), tx2);
        assert_eq!(hub.tenant_connection_count("tenant1"), 2);

        for conn in ["c1", "c2"] {
            hub.subscribe(conn, "tenant1", "room1", default_sub_config());
        }

        hub.broadcast(Some("c1"), "tenant1", "room1", json!({"hello": "world"}));
        assert!(rx1.try_recv().is_err());
        let received = rx2.try_recv().unwrap();
        assert_eq!(received.event, "broadcast");
        assert_eq!(received.payload["hello"], "world");
    }

    #[tokio::test]
    async fn access_token_replaces_connection_claims() {
        let hub = ChannelHub::new();
        let (tx, _rx) = mpsc::channel(CONN_OUTBOX_CAPACITY);
        hub.add_connection("c1".into(), "tenant1".into(), "anon".into(), tx);
        assert_eq!(
            hub.connection_claims("c1")
                .unwrap()
                .get("role")
                .and_then(Value::as_str),
            Some("anon")
        );

        hub.update_connection_auth(
            "c1",
            "authenticated".into(),
            json!({"role": "authenticated", "sub": "user-1"}),
        );
        let claims = hub.connection_claims("c1").unwrap();
        assert_eq!(
            claims.get("role").and_then(Value::as_str),
            Some("authenticated")
        );
        assert_eq!(claims.get("sub").and_then(Value::as_str), Some("user-1"));
    }

    #[tokio::test]
    async fn test_broadcast_is_tenant_scoped() {
        let hub = ChannelHub::new();
        let (tx_a, mut rx_a) = mpsc::channel(CONN_OUTBOX_CAPACITY);
        let (tx_b, mut rx_b) = mpsc::channel(CONN_OUTBOX_CAPACITY);

        hub.add_connection("a".into(), "tenant_a".into(), "service_role".into(), tx_a);
        hub.add_connection("b".into(), "tenant_b".into(), "service_role".into(), tx_b);

        for (conn, tenant) in [("a", "tenant_a"), ("b", "tenant_b")] {
            hub.subscribe(conn, tenant, "room1", default_sub_config());
        }

        hub.broadcast(Some("a"), "tenant_a", "room1", json!({"hello": "a"}));
        assert!(rx_a.try_recv().is_err());
        assert!(rx_b.try_recv().is_err());
        assert_eq!(hub.get_presence_state("tenant_b", "room1"), json!({}));
    }

    #[tokio::test]
    async fn test_cdc_dispatch_with_inverted_index_and_slow_consumer_backpressure() {
        let hub = ChannelHub::new();
        let (tx, mut rx) = mpsc::channel(2);
        let lagged = hub.add_connection("c1".into(), "tenant_a".into(), "service_role".into(), tx);

        let mut cfg = default_sub_config();
        cfg.postgres_changes = vec![PostgresChangeSubscription {
            id: Some("sub_1".into()),
            db_id: Some("11111111-1111-1111-1111-111111111111".into()),
            event: "INSERT".into(),
            schema: "public".into(),
            table: Some("messages".into()),
        }];
        hub.subscribe("c1", "tenant_a", "realtime:public:messages", cfg);

        let row = json!({
            "schema": "public",
            "table": "messages",
            "type": "INSERT",
            "record": {"id": 42, "text": "match!"},
            "commit_timestamp": "2026-01-01T00:00:00.000Z"
        });
        hub.dispatch_applied(
            "tenant_a",
            &row,
            &[],
            &["22222222-2222-2222-2222-222222222222".into()],
        );
        assert!(rx.try_recv().is_err());

        hub.dispatch_applied(
            "tenant_a",
            &row,
            &[],
            &["11111111-1111-1111-1111-111111111111".into()],
        );
        let event = rx.try_recv().unwrap();
        assert_eq!(event.event, "postgres_changes");
        assert_eq!(event.payload["data"]["record"]["id"], 42);
        assert_eq!(event.payload["ids"], json!(["sub_1"]));

        for _ in 0..3 {
            hub.dispatch_applied(
                "tenant_a",
                &row,
                &[],
                &["11111111-1111-1111-1111-111111111111".into()],
            );
        }
        assert_eq!(hub.lagging_drops_total(), 1);
        tokio::time::timeout(std::time::Duration::from_millis(50), lagged.notified())
            .await
            .expect("slow consumer eviction signal must fire");

        hub.remove_connection("c1");
        assert_eq!(hub.tenant_connection_count("tenant_a"), 0);
        assert!(hub.db_sub_index.is_empty());
    }

    #[tokio::test]
    async fn multi_node_cluster_mesh_relays_json_binary_presence_and_evicts_dead_peer_without_echo_loops(
    ) {
        let secret = b"realtime-peer-mesh-secret-key-32";
        let mesh_a = PeerMeshNode::new("rt-node-a", "realtime-gateway", "10.0.0.1:9450", secret);
        let mesh_b = PeerMeshNode::new("rt-node-b", "realtime-gateway", "10.0.0.2:9450", secret);
        PeerMeshNode::connect_duplex_pair(&mesh_a, &mesh_b);

        let hub_a = ChannelHub::new();
        let hub_b = ChannelHub::new();
        hub_a.attach_cluster_mesh(mesh_a.clone());
        hub_b.attach_cluster_mesh(mesh_b.clone());

        let (tx_a, mut rx_a) = mpsc::channel(CONN_OUTBOX_CAPACITY);
        let (tx_b, mut rx_b) = mpsc::channel(CONN_OUTBOX_CAPACITY);
        hub_a.add_connection(
            "conn_a".into(),
            "proj_x".into(),
            "authenticated".into(),
            tx_a,
        );
        hub_b.add_connection(
            "conn_b".into(),
            "proj_x".into(),
            "authenticated".into(),
            tx_b,
        );
        hub_a.subscribe("conn_a", "proj_x", "realtime:canvas", default_sub_config());
        hub_b.subscribe("conn_b", "proj_x", "realtime:canvas", default_sub_config());

        // 1. JSON broadcast from Node A reaches subscriber on Node B (1-hop, zero echo back to A)
        hub_a.broadcast(
            Some("conn_a"),
            "proj_x",
            "realtime:canvas",
            json!({"event": "cursor", "x": 128, "y": 256}),
        );
        let msg_b = tokio::time::timeout(std::time::Duration::from_secs(1), rx_b.recv())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(msg_b.event, "broadcast");
        assert_eq!(msg_b.payload["x"], 128);
        tokio::time::sleep(std::time::Duration::from_millis(20)).await;
        assert!(rx_a.try_recv().is_err(), "no echo loop back to sender node");
        assert_eq!(mesh_b.stats().frames_sent, 0);

        // 2. Raw binary broadcast (e.g. Yjs CRDT / mouse delta) relays bit-exact across nodes
        let raw_payload = [0xde, 0xad, 0xbe, 0xef];
        hub_b.broadcast_binary(
            Some("conn_b"),
            "proj_x",
            "realtime:canvas",
            "yjs_update",
            &raw_payload,
        );
        let bin_a = tokio::time::timeout(std::time::Duration::from_secs(1), rx_a.recv())
            .await
            .unwrap()
            .unwrap();
        let raw_frame = bin_a.raw_binary.expect("expected raw binary frame");
        assert_eq!(raw_frame[0], 4);
        assert!(raw_frame.ends_with(&raw_payload));

        // 3. Presence tracked on Node A appears in Node B's presence_diff & presence_state
        let _ = hub_a.track_presence(
            "conn_a",
            "proj_x",
            "realtime:canvas",
            Some("user_alice".into()),
            json!({"status": "editing"}),
        );
        let pres_b = tokio::time::timeout(std::time::Duration::from_secs(1), rx_b.recv())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(pres_b.event, "presence_diff");
        assert!(pres_b.payload["joins"].get("user_alice").is_some());
        assert!(hub_b
            .get_presence_state("proj_x", "realtime:canvas")
            .get("user_alice")
            .is_some());

        // 4. Evicting Node A (simulating node crash / heartbeat timeout) immediately emits a
        //    presence_diff leave on Node B and cleans up remote ghost presence!
        assert!(mesh_b.evict_peer("rt-node-a"));
        let leave_b = tokio::time::timeout(std::time::Duration::from_secs(1), rx_b.recv())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(leave_b.event, "presence_diff");
        assert!(leave_b.payload["leaves"].get("user_alice").is_some());
        assert_eq!(
            hub_b.get_presence_state("proj_x", "realtime:canvas"),
            json!({})
        );
    }
}

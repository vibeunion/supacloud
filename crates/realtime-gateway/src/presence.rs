use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::{HashMap, HashSet};
use supacloud_realtime_core::presence::PresenceManager as CorePresenceManager;
use uuid::Uuid;

pub use supacloud_realtime_core::presence::PresenceMeta;

fn topic_key(tenant_id: &str, topic: &str) -> String {
    format!("{tenant_id}\u{1f}{topic}")
}

fn strip_topic_key<'a>(tenant_id: &str, key: &'a str) -> Option<&'a str> {
    key.strip_prefix(&format!("{tenant_id}\u{1f}"))
}

fn remote_synthetic_conn_id(origin_node_id: &str, remote_conn_id: &str) -> String {
    format!("mesh:{origin_node_id}\u{1f}{remote_conn_id}")
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PresenceDiff {
    pub joins: HashMap<String, Value>,
    pub leaves: HashMap<String, Value>,
}

impl PresenceDiff {
    pub fn is_empty(&self) -> bool {
        self.joins.is_empty() && self.leaves.is_empty()
    }
}

impl From<supacloud_realtime_core::presence::PresenceDiff> for PresenceDiff {
    fn from(diff: supacloud_realtime_core::presence::PresenceDiff) -> Self {
        Self {
            joins: diff.joins.into_iter().collect(),
            leaves: diff.leaves.into_iter().collect(),
        }
    }
}

/// Multi-tenant presence manager backed directly by `supacloud_realtime_core::presence::PresenceManager`,
/// extended with remote cluster peer presence tracking and automatic dead-peer eviction.
#[derive(Debug, Default)]
pub struct PresenceManager {
    core: CorePresenceManager,
    /// `origin_node_id -> HashSet<(tenant_id, synthetic_conn_id)>` for O(K_node) dead-peer eviction.
    remote_node_conns: HashMap<String, HashSet<(String, String)>>,
}

impl PresenceManager {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn track(
        &mut self,
        tenant_id: &str,
        connection_id: &str,
        topic: &str,
        key: Option<String>,
        payload: Value,
    ) -> PresenceDiff {
        let scoped_topic = topic_key(tenant_id, topic);
        let scoped_conn = topic_key(tenant_id, connection_id);
        let phx_ref = format!("F{}", Uuid::new_v4().simple());
        self.core
            .track(&scoped_topic, &scoped_conn, key, phx_ref, payload)
            .into()
    }

    pub fn untrack(
        &mut self,
        tenant_id: &str,
        connection_id: &str,
        topic: &str,
    ) -> Option<PresenceDiff> {
        let scoped_topic = topic_key(tenant_id, topic);
        let scoped_conn = topic_key(tenant_id, connection_id);
        self.core
            .untrack(&scoped_topic, &scoped_conn)
            .map(Into::into)
    }

    pub fn untrack_all(
        &mut self,
        tenant_id: &str,
        connection_id: &str,
    ) -> Vec<(String, PresenceDiff)> {
        let scoped_conn = topic_key(tenant_id, connection_id);
        self.core
            .untrack_all(&scoped_conn)
            .into_iter()
            .filter_map(|(scoped_topic, diff)| {
                let raw_topic = strip_topic_key(tenant_id, &scoped_topic)?.to_owned();
                Some((raw_topic, diff.into()))
            })
            .collect()
    }

    pub fn track_remote(
        &mut self,
        origin_node_id: &str,
        tenant_id: &str,
        remote_connection_id: &str,
        topic: &str,
        key: Option<String>,
        payload: Value,
    ) -> PresenceDiff {
        let synthetic_conn = remote_synthetic_conn_id(origin_node_id, remote_connection_id);
        self.remote_node_conns
            .entry(origin_node_id.to_owned())
            .or_default()
            .insert((tenant_id.to_owned(), synthetic_conn.clone()));
        self.track(tenant_id, &synthetic_conn, topic, key, payload)
    }

    pub fn untrack_remote(
        &mut self,
        origin_node_id: &str,
        tenant_id: &str,
        remote_connection_id: &str,
        topic: &str,
    ) -> Option<PresenceDiff> {
        let synthetic_conn = remote_synthetic_conn_id(origin_node_id, remote_connection_id);
        self.untrack(tenant_id, &synthetic_conn, topic)
    }

    pub fn untrack_remote_all(
        &mut self,
        origin_node_id: &str,
        tenant_id: &str,
        remote_connection_id: &str,
    ) -> Vec<(String, PresenceDiff)> {
        let synthetic_conn = remote_synthetic_conn_id(origin_node_id, remote_connection_id);
        let mut remove_node = false;
        if let Some(set) = self.remote_node_conns.get_mut(origin_node_id) {
            set.remove(&(tenant_id.to_owned(), synthetic_conn.clone()));
            remove_node = set.is_empty();
        }
        if remove_node {
            self.remote_node_conns.remove(origin_node_id);
        }
        self.untrack_all(tenant_id, &synthetic_conn)
    }

    /// Evicts every presence session owned by `origin_node_id` across all tenants and topics,
    /// returning `(tenant_id, topic, diff)` tuples ready to deliver as `presence_diff` frames.
    pub fn evict_remote_node(
        &mut self,
        origin_node_id: &str,
    ) -> Vec<(String, String, PresenceDiff)> {
        let Some(entries) = self.remote_node_conns.remove(origin_node_id) else {
            return Vec::new();
        };
        let mut out = Vec::new();
        for (tenant_id, synthetic_conn) in entries {
            for (topic, diff) in self.untrack_all(&tenant_id, &synthetic_conn) {
                if !diff.is_empty() {
                    out.push((tenant_id.clone(), topic, diff));
                }
            }
        }
        out
    }

    pub fn get_state(&self, tenant_id: &str, topic: &str) -> Value {
        self.core.state(&topic_key(tenant_id, topic))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn test_presence_lifecycle() {
        let mut manager = PresenceManager::new();
        let topic = "realtime:chat";
        let conn_id = "conn_1";

        let diff = manager.track(
            "tenant_a",
            conn_id,
            topic,
            Some("user_alice".to_string()),
            json!({"name": "Alice", "online_at": "now"}),
        );
        assert!(diff.joins.contains_key("user_alice"));
        assert!(diff.leaves.is_empty());

        let state = manager.get_state("tenant_a", topic);
        assert!(state.get("user_alice").is_some());

        let untrack_diff = manager.untrack("tenant_a", conn_id, topic).unwrap();
        assert!(untrack_diff.leaves.contains_key("user_alice"));

        let empty_state = manager.get_state("tenant_a", topic);
        assert_eq!(empty_state, json!({}));
    }

    #[test]
    fn test_untrack_all_on_disconnect() {
        let mut manager = PresenceManager::new();
        manager.track(
            "tenant_a",
            "conn_x",
            "realtime:room1",
            Some("u1".into()),
            json!({}),
        );
        manager.track(
            "tenant_a",
            "conn_x",
            "realtime:room2",
            Some("u1".into()),
            json!({}),
        );

        let diffs = manager.untrack_all("tenant_a", "conn_x");
        assert_eq!(diffs.len(), 2);
    }

    #[test]
    fn remote_node_presence_merges_and_evicts_cleanly_on_peer_disconnect() {
        let mut manager = PresenceManager::new();
        manager.track(
            "tenant_a",
            "local_c1",
            "realtime:lobby",
            Some("alice".into()),
            json!({"node": "node-1"}),
        );
        let remote_join = manager.track_remote(
            "node-2",
            "tenant_a",
            "remote_c9",
            "realtime:lobby",
            Some("bob".into()),
            json!({"node": "node-2"}),
        );
        assert!(remote_join.joins.contains_key("bob"));

        let merged = manager.get_state("tenant_a", "realtime:lobby");
        assert!(merged.get("alice").is_some());
        assert!(merged.get("bob").is_some());

        let evicted = manager.evict_remote_node("node-2");
        assert_eq!(evicted.len(), 1);
        assert_eq!(evicted[0].0, "tenant_a");
        assert_eq!(evicted[0].1, "realtime:lobby");
        assert!(evicted[0].2.leaves.contains_key("bob"));

        let post_evict = manager.get_state("tenant_a", "realtime:lobby");
        assert!(post_evict.get("alice").is_some());
        assert!(post_evict.get("bob").is_none());
    }
}

use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::HashMap;
use supacloud_realtime_core::presence::PresenceManager as CorePresenceManager;
use uuid::Uuid;

pub use supacloud_realtime_core::presence::PresenceMeta;

fn topic_key(tenant_id: &str, topic: &str) -> String {
    format!("{tenant_id}\u{1f}{topic}")
}

fn strip_topic_key<'a>(tenant_id: &str, key: &'a str) -> Option<&'a str> {
    key.strip_prefix(&format!("{tenant_id}\u{1f}"))
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PresenceDiff {
    pub joins: HashMap<String, Value>,
    pub leaves: HashMap<String, Value>,
}

impl From<supacloud_realtime_core::presence::PresenceDiff> for PresenceDiff {
    fn from(diff: supacloud_realtime_core::presence::PresenceDiff) -> Self {
        Self {
            joins: diff.joins.into_iter().collect(),
            leaves: diff.leaves.into_iter().collect(),
        }
    }
}

/// Multi-tenant presence manager backed directly by `supacloud_realtime_core::presence::PresenceManager`.
#[derive(Debug, Default)]
pub struct PresenceManager {
    core: CorePresenceManager,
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
}

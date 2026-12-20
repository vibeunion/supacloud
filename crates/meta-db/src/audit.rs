use crate::studio_session::BoxFuture;
use deadpool_postgres::Pool;
use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use std::sync::Arc;

const SENSITIVE_KEYS: &[&str] = &[
    "authorization",
    "cookie",
    "token",
    "accesstoken",
    "refreshtoken",
    "idtoken",
    "password",
    "smtppass",
    "secret",
    "secrets",
    "clientsecret",
    "apikey",
    "privatekey",
    "code",
    "verifier",
    "codeverifier",
    "jwt",
    "session",
    "signingkey",
];

fn is_sensitive_key(key: &str) -> bool {
    let normalized: String = key
        .chars()
        .filter(|c| *c != '_' && *c != '-')
        .flat_map(char::to_lowercase)
        .collect();
    SENSITIVE_KEYS.contains(&normalized.as_str())
}

pub fn redact_audit_json(value: &serde_json::Value) -> serde_json::Value {
    match value {
        serde_json::Value::Object(map) => {
            let mut out = serde_json::Map::with_capacity(map.len());
            for (k, v) in map {
                if is_sensitive_key(k) {
                    out.insert(
                        k.clone(),
                        serde_json::Value::String("[REDACTED]".to_owned()),
                    );
                } else {
                    out.insert(k.clone(), redact_audit_json(v));
                }
            }
            serde_json::Value::Object(out)
        }
        serde_json::Value::Array(items) => {
            serde_json::Value::Array(items.iter().map(redact_audit_json).collect())
        }
        other => other.clone(),
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AuditEventRecord {
    pub project_ref: Option<String>,
    pub actor: String,
    pub actor_type: String,
    pub action: String,
    pub method: String,
    pub path: String,
    pub status: u16,
    pub ip_address: Option<String>,
    pub user_agent: Option<String>,
    pub request_id: String,
    pub metadata: serde_json::Value,
}

pub trait AuditSink: Send + Sync {
    fn record_event(&self, event: AuditEventRecord) -> BoxFuture<'_, ()>;
}

#[derive(Clone, Default)]
pub struct MemoryAuditSink {
    events: Arc<Mutex<Vec<AuditEventRecord>>>,
}

impl MemoryAuditSink {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn snapshot(&self) -> Vec<AuditEventRecord> {
        self.events.lock().clone()
    }
}

impl AuditSink for MemoryAuditSink {
    fn record_event(&self, mut event: AuditEventRecord) -> BoxFuture<'_, ()> {
        Box::pin(async move {
            event.metadata = redact_audit_json(&event.metadata);
            self.events.lock().push(event);
        })
    }
}

#[derive(Clone)]
pub struct PostgresAuditSink {
    pool: Pool,
}

impl PostgresAuditSink {
    pub fn new(pool: Pool) -> Self {
        Self { pool }
    }
}

impl AuditSink for PostgresAuditSink {
    fn record_event(&self, event: AuditEventRecord) -> BoxFuture<'_, ()> {
        Box::pin(async move {
            let Ok(client) = self.pool.get().await else {
                return;
            };
            let redacted = redact_audit_json(&event.metadata);
            let status_i32 = i32::from(event.status);
            let _ = client
                .execute(
                    "INSERT INTO audit_logs (
                       project_ref, actor, actor_type, source, action, method, path,
                       status, ip_address, user_agent, request_id, metadata
                     ) VALUES ($1, $2, $3, 'supacloud-studio-host', $4, $5, $6, $7, $8, $9, $10, $11)",
                    &[
                        &event.project_ref,
                        &event.actor,
                        &event.actor_type,
                        &event.action,
                        &event.method,
                        &event.path,
                        &status_i32,
                        &event.ip_address,
                        &event.user_agent,
                        &event.request_id,
                        &redacted,
                    ],
                )
                .await;
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn redacts_sensitive_fields_recursively() {
        let raw = serde_json::json!({
            "username": "admin",
            "password": "secret-value",
            "nested": {
                "client_secret": "oauth-secret",
                "safe_count": 3
            }
        });
        let redacted = redact_audit_json(&raw);
        assert_eq!(redacted["username"], "admin");
        assert_eq!(redacted["password"], "[REDACTED]");
        assert_eq!(redacted["nested"]["client_secret"], "[REDACTED]");
        assert_eq!(redacted["nested"]["safe_count"], 3);
    }
}

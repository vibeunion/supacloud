//! Shared Mainline `RMQTT 5.0 -> PGMQ` Durable Ingestion & Credential Store Kernel.
//!
//! Used by both `supacloud-mqtt-ingress` (`src/mqtt_ingress/main.rs`) and single-binary
//! `supacloud-standalone` (`crates/standalone/src/mqtt_host.rs`) so topic validation,
//! `job_key` rules, `source: "rmqtt"` durable JSON fingerprinting, PostgreSQL batch-and-bisect
//! `pgmq_public.send_idempotent` execution, and `public.supacloud_mqtt_credentials` storage
//! share a single authoritative mainline implementation.

use deadpool_postgres::{Object, Pool};
use ring::rand::{SecureRandom, SystemRandom};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, BTreeSet};
use std::time::Duration;
use supacloud_runtime_core::security::constant_time_str_eq;
use tokio::sync::Semaphore;
use tokio::time::timeout;
use uuid::Uuid;

static MQTT_PGMQ_WRITERS: Semaphore = Semaphore::const_new(16);

#[derive(Debug, Clone, PartialEq)]
pub struct MqttIngressJob {
    pub queue: String,
    pub key: String,
    pub body: Value,
}

/// Validates and decodes an incoming MQTT 5.0 `PUBLISH` frame into a durable [`MqttIngressJob`].
///
/// Enforces:
/// - `is_qos1 == true` (`QoS::AtLeastOnce`) and `retain == false`
/// - Topic format `tenants/{project_ref}/{jobs|queues}/{queue}[/{subtopic...}]`
/// - `project_ref` matches `allowed_project_refs`
/// - `queue` is not `supacloud_internal_*` and (when `allowed_queues` is `Some`) is allowlisted
/// - Valid `job_key` (`1..=195` ASCII `[A-Za-z0-9_.:@-]`) from MQTT 5 `UserProperty` (or JSON fallback when `allow_json_job_key_fallback` is true)
/// - Deterministic `source: "rmqtt"` payload envelope free of volatile packet IDs or `DUP` flags.
#[allow(clippy::too_many_arguments)]
pub fn decode_mqtt_ingress_job(
    allowed_project_refs: &[&str],
    allowed_queues: Option<&BTreeSet<String>>,
    topic: &str,
    is_qos1: bool,
    retain: bool,
    user_properties: &BTreeMap<String, String>,
    payload: &[u8],
    allow_json_job_key_fallback: bool,
) -> Result<MqttIngressJob, &'static str> {
    if !is_qos1 || retain {
        return Err("RMQTT -> PGMQ ingress requires QoS 1 with retain=false");
    }
    let mut parts = topic.splitn(5, '/');
    if parts.next() != Some("tenants") {
        return Err("Topic must start with tenants/<project_ref>/");
    }
    let tenant = parts.next().unwrap_or("");
    if !allowed_project_refs.contains(&tenant) {
        return Err("Cross-tenant topic rejected");
    }
    if !matches!(parts.next(), Some("jobs" | "queues")) {
        return Err("Topic segment 3 must be 'jobs' or 'queues'");
    }
    let queue = parts.next().unwrap_or("").trim();
    if queue.is_empty()
        || queue.len() > 48
        || !queue.as_bytes()[0].is_ascii_alphanumeric()
        || !queue
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'_' || b == b'-')
        || queue.starts_with("supacloud_internal_")
    {
        return Err("Invalid or reserved queue name");
    }
    if let Some(allowlist) = allowed_queues {
        if !allowlist.contains(queue) {
            return Err("Queue is not in project MQTT allowlist");
        }
    }
    let subtopic = parts.next();

    let raw = std::str::from_utf8(payload).map_err(|_| "MQTT payload must be valid UTF-8")?;
    let parsed_json = serde_json::from_str::<Value>(raw).ok();

    let raw_key = user_properties
        .get("job_key")
        .map(String::as_str)
        .or_else(|| {
            if allow_json_job_key_fallback {
                parsed_json
                    .as_ref()
                    .and_then(|v| v.get("job_key").and_then(Value::as_str))
            } else {
                None
            }
        })
        .ok_or("Missing MQTT v5 job_key UserProperty")?;

    if raw_key.is_empty()
        || raw_key.len() > 195
        || !raw_key
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"_.:@-".contains(&b))
    {
        return Err("Invalid MQTT v5 job_key format");
    }

    let key = format!("mqtt:{raw_key}");
    let data = parsed_json.unwrap_or_else(|| Value::String(raw.to_owned()));
    let body = json!({
        "source": "rmqtt",
        "topic": topic,
        "subtopic": subtopic,
        "qos": 1,
        "retain": false,
        "user_properties": user_properties,
        "data": data,
    });

    Ok(MqttIngressJob {
        queue: queue.to_owned(),
        key,
        body,
    })
}

const BATCH_SEND_IDEMPOTENT_SQL: &str = "
    SELECT r.msg_id
    FROM unnest($1::text[], $2::jsonb[], $3::text[]) WITH ORDINALITY AS i(q, body, k, n)
    CROSS JOIN LATERAL pgmq_public.send_idempotent(i.q, i.body, i.k, 0) AS r
    ORDER BY i.n";

/// Batch-enqueues [`MqttIngressJob`] items into PostgreSQL `pgmq_public.send_idempotent`
/// within one implicit transaction per batch, bisecting deterministic SQLSTATE `22*`
/// data/conflict errors down to the offending singleton while preserving input order.
pub async fn enqueue_mqtt_jobs_on_pool(
    pool: &Pool,
    auto_create_queues: bool,
    jobs: &[MqttIngressJob],
) -> Result<Vec<Option<String>>, &'static str> {
    if jobs.is_empty() {
        return Ok(Vec::new());
    }
    let _permit = MQTT_PGMQ_WRITERS
        .acquire()
        .await
        .map_err(|_| "writer stopped")?;
    let client = pool
        .get()
        .await
        .map_err(|_| "tenant database unavailable")?;

    if auto_create_queues {
        let mut unique_queues = BTreeSet::new();
        for job in jobs {
            if unique_queues.insert(job.queue.as_str()) {
                let _ = timeout(
                    Duration::from_secs(5),
                    client.execute("SELECT pgmq.create($1)", &[&job.queue]),
                )
                .await;
            }
        }
    }

    let statement = timeout(
        Duration::from_secs(5),
        client.prepare_cached(BATCH_SEND_IDEMPOTENT_SQL),
    )
    .await
    .map_err(|_| "tenant prepare timeout")?
    .map_err(|_| "tenant queue module unavailable")?;

    let queues: Vec<&str> = jobs.iter().map(|j| j.queue.as_str()).collect();
    let bodies: Vec<&Value> = jobs.iter().map(|j| &j.body).collect();
    let keys: Vec<&str> = jobs.iter().map(|j| j.key.as_str()).collect();
    let mut results = vec![None; jobs.len()];
    let mut ranges = vec![(0usize, jobs.len())];

    while let Some((start, end)) = ranges.pop() {
        let len = end - start;
        let result = timeout(
            Duration::from_secs(5),
            client.query(
                &statement,
                &[
                    &&queues[start..end],
                    &&bodies[start..end],
                    &&keys[start..end],
                ],
            ),
        )
        .await;
        match result {
            Ok(Ok(rows)) if rows.len() == len => {
                for (i, row) in (start..end).zip(rows) {
                    let id: String = row.try_get(0).map_err(|_| "missing receipt")?;
                    if !id.parse::<i64>().is_ok_and(|id| id > 0) {
                        return Err("invalid receipt");
                    }
                    results[i] = Some(id);
                }
            }
            Ok(Err(e)) if e.code().is_some_and(|code| code.code().starts_with("22")) => {
                if len > 1 {
                    let mid = start + len / 2;
                    ranges.push((mid, end));
                    ranges.push((start, mid));
                }
            }
            Err(_) => {
                drop(Object::take(client));
                return Err("tenant write timeout");
            }
            _ => return Err("tenant write unconfirmed"),
        }
    }
    Ok(results)
}

// ─── PostgreSQL-Backed Durable MQTT Credential Store ─────────────────────────

const MQTT_CRED_DDL: &str = "
CREATE TABLE IF NOT EXISTS public.supacloud_mqtt_credentials (
    id TEXT PRIMARY KEY,
    project_ref TEXT NOT NULL,
    username TEXT NOT NULL,
    token_sha256 TEXT NOT NULL,
    topic_prefix_mqtt TEXT NOT NULL,
    description TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    revoked_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_supacloud_mqtt_creds_proj
    ON public.supacloud_mqtt_credentials (project_ref)
    WHERE revoked_at IS NULL;
";

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct MqttCredentialView {
    pub id: String,
    pub username: String,
    pub topic_prefix_mqtt: String,
    pub description: Option<String>,
    pub created_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct MqttIssuedSecret {
    pub credential: MqttCredentialView,
    pub raw_token: String,
}

pub struct MqttCredentialStore {
    pool: Pool,
    schema_ready: tokio::sync::OnceCell<()>,
}

impl MqttCredentialStore {
    pub fn new(pool: Pool) -> Self {
        Self {
            pool,
            schema_ready: tokio::sync::OnceCell::new(),
        }
    }

    async fn ensure_schema(&self) -> Result<(), String> {
        self.schema_ready
            .get_or_try_init(|| async {
                let conn = self.pool.get().await.map_err(|e| e.to_string())?;
                conn.batch_execute(MQTT_CRED_DDL)
                    .await
                    .map_err(|e| e.to_string())
            })
            .await
            .map(|_| ())
    }

    pub async fn issue(
        &self,
        project_ref: &str,
        requested_username: Option<&str>,
        description: Option<&str>,
    ) -> Result<MqttIssuedSecret, String> {
        self.ensure_schema().await?;
        let mut secret_bytes = [0u8; 24];
        SystemRandom::new()
            .fill(&mut secret_bytes)
            .map_err(|_| "RNG failure".to_owned())?;
        let raw_token = format!("sc_mqtt_{project_ref}_{}", hex::encode(secret_bytes));
        let digest = hex::encode(Sha256::digest(raw_token.as_bytes()));
        let id = Uuid::new_v4().to_string();
        let username = requested_username
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_owned)
            .unwrap_or_else(|| format!("{project_ref}:device-{}", &id[..8]));
        let topic_prefix_mqtt = format!("tenants/{project_ref}");

        let conn = self.pool.get().await.map_err(|e| e.to_string())?;
        let row = conn
            .query_one(
                "INSERT INTO public.supacloud_mqtt_credentials
                   (id, project_ref, username, token_sha256, topic_prefix_mqtt, description)
                 VALUES ($1, $2, $3, $4, $5, $6)
                 RETURNING created_at::text",
                &[
                    &id,
                    &project_ref,
                    &username,
                    &digest,
                    &topic_prefix_mqtt,
                    &description,
                ],
            )
            .await
            .map_err(|e| e.to_string())?;
        let created_at: String = row.get(0);

        Ok(MqttIssuedSecret {
            credential: MqttCredentialView {
                id,
                username,
                topic_prefix_mqtt,
                description: description.map(str::to_owned),
                created_at,
            },
            raw_token,
        })
    }

    pub async fn list_active(&self, project_ref: &str) -> Result<Vec<MqttCredentialView>, String> {
        self.ensure_schema().await?;
        let conn = self.pool.get().await.map_err(|e| e.to_string())?;
        let rows = conn
            .query(
                "SELECT id, username, topic_prefix_mqtt, description, created_at::text
                 FROM public.supacloud_mqtt_credentials
                 WHERE project_ref = $1 AND revoked_at IS NULL
                 ORDER BY created_at DESC",
                &[&project_ref],
            )
            .await
            .map_err(|e| e.to_string())?;
        Ok(rows
            .into_iter()
            .map(|r| MqttCredentialView {
                id: r.get(0),
                username: r.get(1),
                topic_prefix_mqtt: r.get(2),
                description: r.get(3),
                created_at: r.get(4),
            })
            .collect())
    }

    pub async fn revoke(&self, project_ref: &str, cred_id: &str) -> Result<bool, String> {
        self.ensure_schema().await?;
        let conn = self.pool.get().await.map_err(|e| e.to_string())?;
        let n = conn
            .execute(
                "UPDATE public.supacloud_mqtt_credentials
                 SET revoked_at = now()
                 WHERE id = $1 AND project_ref = $2 AND revoked_at IS NULL",
                &[&cred_id, &project_ref],
            )
            .await
            .map_err(|e| e.to_string())?;
        Ok(n > 0)
    }

    pub async fn verify_login(
        &self,
        project_ref: &str,
        username: Option<&str>,
        raw_password: &str,
    ) -> bool {
        if raw_password.is_empty() || self.ensure_schema().await.is_err() {
            return false;
        }
        let Ok(conn) = self.pool.get().await else {
            return false;
        };
        let Ok(rows) = conn
            .query(
                "SELECT username, token_sha256
                 FROM public.supacloud_mqtt_credentials
                 WHERE project_ref = $1 AND revoked_at IS NULL",
                &[&project_ref],
            )
            .await
        else {
            return false;
        };
        let digest = hex::encode(Sha256::digest(raw_password.as_bytes()));
        let user_trimmed = username.unwrap_or("").trim();
        for row in rows {
            let db_user: String = row.get(0);
            let db_hash: String = row.get(1);
            if (user_trimmed.is_empty() || db_user == user_trimmed)
                && constant_time_str_eq(&db_hash, &digest)
            {
                return true;
            }
        }
        false
    }
}

#![allow(unused_imports)]
use super::*;
use crate::cron::{
    classify_scheduled_run_error, next_scheduled_function_run_at, parse_cron,
    resolve_misfire_occurrences, validate_outbound_webhook_url,
};
use crate::crypto::{sign_background_invocation, sign_webhook_payload, EnvelopeContext};
use futures_util::StreamExt;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::future::poll_fn;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant, SystemTime};
use tokio_postgres::{AsyncMessage, Client, NoTls};
use tracing::{debug, info, warn};
use uuid::Uuid;

impl AsyncSchedulerRuntime {
    pub(super) async fn run_webhook_delivery_loop(self: Arc<Self>) {
        let mut ticker = tokio::time::interval(Duration::from_millis(self.cfg.webhook_poll_ms));
        ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);

        while !self.stop_flag.load(Ordering::Relaxed) {
            ticker.tick().await;
            if self.stop_flag.load(Ordering::Relaxed) {
                break;
            }
            for _ in 0..16 {
                if self.stop_flag.load(Ordering::Relaxed) {
                    break;
                }
                match self.process_one_webhook_delivery().await {
                    Ok(true) => continue,
                    Ok(false) | Err(_) => break,
                }
            }
        }
    }

    pub(super) async fn process_one_webhook_delivery(&self) -> Result<bool, String> {
        let mut tx_client = self.control_db.get().await?;
        let tx = tx_client.transaction().await.map_err(|e| e.to_string())?;
        let local_region = self.local_region();
        let active_regions = self.active_worker_regions();
        let grace_ms = i64::try_from(self.cfg.webhook_region_affinity_grace_ms).unwrap_or(2_000);
        let row = tx
            .query_opt(
                "SELECT o.id, o.event_id, o.event_type, COALESCE(o.payload, '{}'::jsonb),
                        COALESCE(o.attempt_count, 0), COALESCE(o.max_attempts, 5),
                        o.occurred_at, COALESCE(o.api_version, '2026-07-01'),
                        o.replay_of_delivery_id,
                        w.id, w.project_ref, w.url, COALESCE(w.secret_version, 1), w.secret_encrypted
                 FROM public.webhook_outbox o
                 JOIN public.project_webhooks w ON w.id = o.webhook_id
                 LEFT JOIN public.projects p ON p.ref = w.project_ref
                 CROSS JOIN LATERAL (
                   SELECT
                     NULLIF(NULLIF(LOWER(BTRIM(COALESCE(p.region, ''))), ''), 'local') AS pref_region,
                     LOWER(BTRIM(COALESCE(
                       p.config->'background_tasks'->>'region_pinning',
                       'soft'
                     ))) AS pinning_mode
                 ) eff
                 WHERE (
                   (o.status IN ('pending', 'retry_scheduled') AND o.next_attempt_at <= NOW())
                   OR (o.status = 'delivering' AND o.locked_at < NOW() - INTERVAL '5 minutes')
                 )
                   AND w.deleted_at IS NULL
                   AND (
                     eff.pref_region IS NULL
                     OR ($1::text IS NOT NULL AND eff.pref_region = $1::text)
                     OR (
                       eff.pinning_mode <> 'strict'
                       AND (
                         $1::text IS NULL
                         OR NOT (eff.pref_region = ANY($2::text[]))
                         OR o.next_attempt_at <= NOW() - ($3::bigint * INTERVAL '1 millisecond')
                       )
                     )
                   )
                 ORDER BY
                   CASE
                     WHEN $1::text IS NOT NULL AND eff.pref_region = $1::text THEN 0
                     WHEN eff.pref_region IS NULL THEN 1
                     ELSE 2
                   END ASC,
                   o.next_attempt_at ASC,
                   o.created_at ASC
                 LIMIT 1
                 FOR UPDATE OF o SKIP LOCKED",
                &[&local_region, &active_regions, &grace_ms],
            )
            .await
            .map_err(|e| e.to_string())?;

        let Some(row) = row else {
            return Ok(false);
        };

        let outbox_id: Uuid = row.get(0);
        let event_id: Uuid = row.get(1);
        let event_type: String = row.get(2);
        let payload: Value = row.get(3);
        let prev_attempts: i32 = row.get(4);
        let max_attempts: i32 = row.get(5);
        let occurred_at: SystemTime = row.get(6);
        let api_version: String = row.get(7);
        let replay_of: Option<Uuid> = row.get(8);
        let webhook_id: Uuid = row.get(9);
        let project_ref: String = row.get(10);
        let target_url: String = row.get(11);
        let secret_version: i32 = row.get(12);
        let legacy_secret: Option<String> = row.get(13);

        let attempt_no = prev_attempts + 1;
        tx.execute(
            "UPDATE public.webhook_outbox
             SET status = 'delivering', locked_at = NOW(), attempt_count = $2, updated_at = NOW()
             WHERE id = $1",
            &[&outbox_id, &attempt_no],
        )
        .await
        .map_err(|e| e.to_string())?;
        tx.commit().await.map_err(|e| e.to_string())?;
        self.metrics
            .webhooks_claimed
            .fetch_add(1, Ordering::Relaxed);

        let delivery_id = Uuid::new_v4();
        let delivery_id_str = delivery_id.to_string();
        let timestamp_sec = (now_epoch_ms() / 1_000).to_string();
        let body_str = json!({
            "id": event_id.to_string(),
            "type": event_type,
            "occurred_at": format_iso8601_utc_ms(system_time_to_ms(occurred_at)),
            "api_version": api_version,
            "delivery_id": delivery_id_str,
            "payload": payload,
        })
        .to_string();

        let outcome = self
            .send_single_webhook(
                &project_ref,
                &webhook_id,
                &target_url,
                secret_version,
                legacy_secret.as_deref(),
                &delivery_id_str,
                &event_type,
                &timestamp_sec,
                &body_str,
                replay_of,
            )
            .await;

        let (ok, status_code, err_msg, resp_preview) = match outcome {
            Ok((code, preview)) => {
                let is_2xx = (200..300).contains(&code);
                let err = if is_2xx {
                    None
                } else {
                    Some(format!("Webhook returned HTTP {code}"))
                };
                (is_2xx, Some(i32::from(code)), err, Some(preview))
            }
            Err(err) => (false, None, Some(err), None),
        };

        let exhausted = !ok && attempt_no >= max_attempts.max(1);
        let delivery_status = if ok {
            "delivered"
        } else if exhausted {
            "dead_lettered"
        } else {
            "failed"
        };
        let outbox_status = if ok {
            "delivered"
        } else if exhausted {
            "dead_lettered"
        } else {
            "retry_scheduled"
        };
        let retry_idx =
            (attempt_no.saturating_sub(1) as usize).min(WEBHOOK_RETRY_DELAYS_SEC.len() - 1);
        let retry_delay_sec = WEBHOOK_RETRY_DELAYS_SEC[retry_idx];
        let next_attempt_ts = ms_to_system_time(now_epoch_ms() + (retry_delay_sec as u64) * 1_000);
        let request_bytes = body_str.len() as i32;

        let mut persist_client = self.control_db.get().await?;
        let ptx = persist_client
            .transaction()
            .await
            .map_err(|e| e.to_string())?;
        ptx.execute(
            "INSERT INTO public.webhook_deliveries (
               id, outbox_id, project_ref, webhook_id, attempt, status, status_code,
               error, response_preview, request_bytes, signature_version, secret_version,
               request_body, signature_timestamp, request_api_version, completed_at
             ) VALUES (
               $1, $2, $3, $4, $5, $6, $7,
               $8, $9, $10, 'v1', $11,
               $12, $13, $14, NOW()
             )",
            &[
                &delivery_id,
                &outbox_id,
                &project_ref,
                &webhook_id,
                &attempt_no,
                &delivery_status,
                &status_code,
                &err_msg,
                &resp_preview,
                &request_bytes,
                &secret_version,
                &body_str,
                &timestamp_sec,
                &api_version,
            ],
        )
        .await
        .map_err(|e| e.to_string())?;

        ptx.execute(
            "UPDATE public.webhook_outbox
             SET status = $2,
                 next_attempt_at = CASE WHEN $2 = 'retry_scheduled' THEN $3 ELSE next_attempt_at END,
                 locked_at = NULL,
                 last_error = $4,
                 updated_at = NOW()
             WHERE id = $1",
            &[&outbox_id, &outbox_status, &next_attempt_ts, &err_msg],
        )
        .await
        .map_err(|e| e.to_string())?;
        ptx.commit().await.map_err(|e| e.to_string())?;

        match outbox_status {
            "delivered" => {
                self.metrics
                    .webhooks_delivered
                    .fetch_add(1, Ordering::Relaxed);
            }
            "dead_lettered" => {
                self.metrics
                    .webhooks_dead_lettered
                    .fetch_add(1, Ordering::Relaxed);
            }
            _ => {
                self.metrics
                    .webhooks_retried
                    .fetch_add(1, Ordering::Relaxed);
            }
        }
        Ok(true)
    }

    #[allow(clippy::too_many_arguments)]
    pub(super) async fn send_single_webhook(
        &self,
        project_ref: &str,
        webhook_id: &Uuid,
        target_url: &str,
        secret_version: i32,
        legacy_secret: Option<&str>,
        delivery_id: &str,
        event_type: &str,
        timestamp_sec: &str,
        body_str: &str,
        replay_of: Option<Uuid>,
    ) -> Result<(u16, String), String> {
        let validated_url = validate_outbound_webhook_url(
            target_url,
            self.cfg.webhook_allow_insecure_http,
            self.cfg.webhook_allow_private_ip,
        )
        .await?;

        let policy_client = self.control_db.get().await.map_err(|e| e.to_string())?;
        crate::egress_policy::evaluate_project_egress_policy(
            &policy_client,
            project_ref,
            validated_url.as_str(),
            "webhook",
        )
        .await?;

        let secret = self
            .resolve_webhook_signing_secret(project_ref, webhook_id, legacy_secret)
            .await?;
        let signature = sign_webhook_payload(&secret, timestamp_sec, body_str);

        let mut req = self
            .webhook_http
            .post(validated_url)
            .header("Content-Type", "application/json")
            .header("User-Agent", "SupaCloud-Webhook/2")
            .header("X-SupaCloud-Delivery-Id", delivery_id)
            .header("X-SupaCloud-Event", event_type)
            .header("X-SupaCloud-Timestamp", timestamp_sec)
            .header("X-SupaCloud-Key-Id", format!("v{secret_version}"))
            .header("X-SupaCloud-Signature", signature)
            .body(body_str.to_owned());
        if let Some(local_reg) = self.local_region() {
            req = req.header("X-SupaCloud-Worker-Region", local_reg);
        }

        if let Some(orig) = replay_of {
            req = req.header("X-SupaCloud-Replay-Of", orig.to_string());
        }

        let resp = req.send().await.map_err(|e| e.to_string())?;
        let code = resp.status().as_u16();
        let text = resp.text().await.unwrap_or_default();
        let preview = redact_and_bound_preview(&text, WEBHOOK_RESPONSE_PREVIEW_LIMIT);
        Ok((code, preview))
    }

    pub(super) async fn resolve_webhook_signing_secret(
        &self,
        project_ref: &str,
        webhook_id: &Uuid,
        legacy_secret: Option<&str>,
    ) -> Result<String, String> {
        let secret_name = format!("webhook-{webhook_id}");
        let client = self.control_db.get().await?;
        let managed = client
            .query_opt(
                "SELECT value_encrypted FROM public.project_control_secrets
                 WHERE project_ref = $1 AND scope = 'webhook' AND name = $2
                 LIMIT 1",
                &[&project_ref, &secret_name],
            )
            .await
            .map_err(|e| e.to_string())?;

        if let Some(row) = managed {
            let raw: String = row.get(0);
            let ctx = EnvelopeContext {
                project_ref: Some(project_ref.to_owned()),
                scope: Some("webhook".to_owned()),
                name: Some(secret_name),
                purpose: None,
            };
            return self
                .decryptor
                .decrypt_if_needed(&raw, Some(&ctx))
                .await
                .map_err(|e| e.to_string());
        }

        if let Some(legacy) = legacy_secret.filter(|s| !s.is_empty()) {
            return self
                .decryptor
                .decrypt_if_needed(legacy, None)
                .await
                .map_err(|e| e.to_string());
        }

        Err(format!(
            "Managed webhook signing secret is unavailable for {webhook_id}"
        ))
    }

    /// Cancels an active or queued `edge_function` task in PostgreSQL AND aborts its live flight on this node.
    pub async fn cancel_task(&self, task_id: &str) -> Result<bool, String> {
        let Ok(task_uuid) = Uuid::parse_str(task_id) else {
            return Ok(false);
        };
        let mut tx_client = self.control_db.get().await?;
        let tx = tx_client.transaction().await.map_err(|e| e.to_string())?;
        let row = tx
            .query_opt(
                "SELECT status, COALESCE(attempt, 0)
                 FROM public.project_tasks
                 WHERE id = $1 AND task_type = 'edge_function'
                 FOR UPDATE",
                &[&task_uuid],
            )
            .await
            .map_err(|e| e.to_string())?;
        let Some(row) = row else {
            // Even if DB row isn't found locally, abort any matching flight in memory
            return Ok(self.aborts.abort(task_id, None));
        };
        let cur_status: String = row.get(0);
        let attempt: i32 = row.get(1);
        if !matches!(
            cur_status.as_str(),
            "pending" | "retry_scheduled" | "leased" | "running"
        ) {
            return Ok(false);
        }
        let queued = matches!(cur_status.as_str(), "pending" | "retry_scheduled");
        let next_status = if queued {
            "cancelled"
        } else {
            cur_status.as_str()
        };
        tx.execute(
            "UPDATE public.project_tasks
             SET status = $2,
                 cancel_requested_at = COALESCE(cancel_requested_at, clock_timestamp()),
                 cancellation_reason = COALESCE(cancellation_reason, 'Cancelled by user'),
                 completed_at = CASE WHEN $3 THEN clock_timestamp() ELSE completed_at END,
                 lease_until = CASE WHEN $3 THEN NULL ELSE lease_until END,
                 updated_at = clock_timestamp()
             WHERE id = $1",
            &[&task_uuid, &next_status, &queued],
        )
        .await
        .map_err(|e| e.to_string())?;
        tx.commit().await.map_err(|e| e.to_string())?;
        let _ = self.aborts.abort(task_id, Some(attempt));
        let _ = self.broadcast_task_cancel(task_id, Some(attempt));
        warn!(task_id = %task_id, attempt, "Accepted cancellation for background edge_function task");
        Ok(true)
    }
}

fn redact_sensitive_json(val: Value) -> Value {
    match val {
        Value::Object(map) => {
            let mut clean = BTreeMap::new();
            for (k, v) in map {
                let lower = k.to_ascii_lowercase();
                if lower.contains("secret")
                    || lower.contains("password")
                    || lower.contains("token")
                    || lower.contains("apikey")
                    || lower == "authorization"
                {
                    clean.insert(k, Value::String("[REDACTED]".to_owned()));
                } else {
                    clean.insert(k, redact_sensitive_json(v));
                }
            }
            serde_json::to_value(clean).unwrap_or(Value::Null)
        }
        Value::Array(arr) => Value::Array(arr.into_iter().map(redact_sensitive_json).collect()),
        other => other,
    }
}

pub fn redact_and_bound_preview(raw: &str, max_chars: usize) -> String {
    let preview_src = match serde_json::from_str::<Value>(raw) {
        Ok(parsed) => redact_sensitive_json(parsed).to_string(),
        Err(_) => raw.to_owned(),
    };
    preview_src.chars().take(max_chars).collect()
}

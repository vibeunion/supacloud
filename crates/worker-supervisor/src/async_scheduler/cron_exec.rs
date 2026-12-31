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
    pub(super) async fn claim_one_scheduled_run(
        &self,
    ) -> Option<(Uuid, String, Uuid, String, i32, i32)> {
        let mut tx_client = self.control_db.get().await.ok()?;
        let tx = tx_client.transaction().await.ok()?;
        let local_region = self.local_region();
        let active_regions = self.active_worker_regions();
        let grace_ms = i64::try_from(self.cfg.cron_region_affinity_grace_ms).unwrap_or(5_000);
        let cand = tx
            .query_opt(
                "SELECT r.id
                 FROM public.scheduled_function_runs r
                 LEFT JOIN public.projects p ON p.ref = r.project_ref
                 CROSS JOIN LATERAL (
                   SELECT
                     NULLIF(NULLIF(LOWER(BTRIM(COALESCE(p.region, ''))), ''), 'local') AS pref_region,
                     LOWER(BTRIM(COALESCE(
                       p.config->'background_tasks'->>'region_pinning',
                       'soft'
                     ))) AS pinning_mode
                 ) eff
                 WHERE r.status IN ('pending', 'retry_scheduled')
                   AND r.next_attempt_at <= NOW()
                   AND (
                     eff.pref_region IS NULL
                     OR ($1::text IS NOT NULL AND eff.pref_region = $1::text)
                     OR (
                       eff.pinning_mode <> 'strict'
                       AND (
                         $1::text IS NULL
                         OR NOT (eff.pref_region = ANY($2::text[]))
                         OR r.next_attempt_at <= NOW() - ($3::bigint * INTERVAL '1 millisecond')
                       )
                     )
                   )
                 ORDER BY
                   CASE
                     WHEN $1::text IS NOT NULL AND eff.pref_region = $1::text THEN 0
                     WHEN eff.pref_region IS NULL THEN 1
                     ELSE 2
                   END ASC,
                   r.next_attempt_at ASC,
                   r.created_at ASC
                 LIMIT 1
                 FOR UPDATE OF r SKIP LOCKED",
                &[&local_region, &active_regions, &grace_ms],
            )
            .await
            .ok()??;
        let run_id: Uuid = cand.get(0);
        let lease_until = ms_to_system_time(now_epoch_ms() + 60_000);
        let updated = tx
            .query_opt(
                "UPDATE public.scheduled_function_runs
                 SET status = 'running',
                     attempt = attempt + 1,
                     locked_at = NOW(),
                     locked_by = $2,
                     lease_until = $3,
                     started_at = COALESCE(started_at, NOW()),
                     updated_at = NOW()
                 WHERE id = $1
                 RETURNING id, project_ref, schedule_id, schedule_name, attempt, max_attempts",
                &[&run_id, &self.cfg.worker_id, &lease_until],
            )
            .await
            .ok()??;
        tx.commit().await.ok()?;
        Some((
            updated.get(0),
            updated.get(1),
            updated.get(2),
            updated.get(3),
            updated.get(4),
            updated.get(5),
        ))
    }

    pub(super) async fn execute_claimed_scheduled_run(
        self: Arc<Self>,
        claimed: (Uuid, String, Uuid, String, i32, i32),
    ) {
        let (run_id, project_ref, schedule_uuid, _schedule_name, attempt, max_attempts) = claimed;
        let schedule_id = schedule_uuid.to_string();
        let Ok(client) = self.control_db.get().await else {
            return;
        };

        let proj_info = match self.lookup_project_status_and_db(&project_ref).await {
            Ok(Some(info)) => info,
            Ok(None) => {
                let _ = client
                    .execute(
                        "UPDATE public.scheduled_function_runs
                         SET status = 'skipped', error = 'SCHEDULE_PROJECT_NOT_FOUND',
                             finished_at = NOW(), locked_at = NULL, locked_by = NULL, lease_until = NULL, updated_at = NOW()
                         WHERE id = $1 AND status = 'running'",
                        &[&run_id],
                    )
                    .await;
                return;
            }
            Err(err) => {
                self.fail_scheduled_run(&client, run_id, attempt, max_attempts, None, &err)
                    .await;
                return;
            }
        };

        let (_, _, raw_service_role_key, proj_cfg) = proj_info;
        let service_role_key = self
            .decryptor
            .decrypt_if_needed(&raw_service_role_key, None)
            .await
            .unwrap_or(raw_service_role_key);

        // Resolve schedule from project config or one-shot row in scheduled_jobs
        let mut resolved_sched: Option<Value> = proj_cfg
            .get("scheduled_functions")
            .and_then(Value::as_array)
            .and_then(|arr| {
                arr.iter()
                    .find(|s| {
                        s.get("id").and_then(Value::as_str) == Some(schedule_id.as_str())
                            && s.get("enabled").and_then(Value::as_bool) == Some(true)
                    })
                    .cloned()
            });

        if resolved_sched.is_none() {
            if let Ok(Some(row)) = client
                .query_opt(
                    "SELECT slug, COALESCE(method, 'POST'), body, headers
                     FROM public.scheduled_jobs
                     WHERE project_ref = $1 AND schedule_id = $2 AND kind = 'once'
                     LIMIT 1",
                    &[&project_ref, &schedule_id],
                )
                .await
            {
                let slug: Option<String> = row.get(0);
                let method: String = row.get(1);
                let body_raw: Option<String> = row.get(2);
                let headers_val: Option<Value> = row.get(3);
                if let Some(slug) = slug {
                    let parsed_body = body_raw
                        .as_deref()
                        .and_then(|s| serde_json::from_str::<Value>(s).ok());
                    resolved_sched = Some(json!({
                        "id": schedule_id,
                        "slug": slug,
                        "method": method,
                        "body": parsed_body,
                        "headers": headers_val,
                        "timeout_seconds": 60,
                    }));
                }
            }
        }

        let Some(sched) = resolved_sched else {
            let _ = client
                .execute(
                    "UPDATE public.scheduled_function_runs
                     SET status = 'skipped', error = 'SCHEDULE_CONFIG_INVALID',
                         finished_at = NOW(), locked_at = NULL, locked_by = NULL, lease_until = NULL, updated_at = NOW()
                     WHERE id = $1 AND status = 'running'",
                    &[&run_id],
                )
                .await;
            return;
        };

        let timeout_sec = sched
            .get("timeout_seconds")
            .and_then(Value::as_i64)
            .map(|n| n.clamp(1, 900) as i32)
            .unwrap_or(60);
        let lease_secs = (timeout_sec + RUN_LEASE_GRACE_SECONDS).clamp(1, 3_600);
        let lease_secs_f64 = f64::from(lease_secs);
        let renewed = match client
            .execute(
                "UPDATE public.scheduled_function_runs
                 SET lease_until = NOW() + make_interval(secs => $2::double precision), updated_at = NOW()
                 WHERE id = $1 AND status = 'running'",
                &[&run_id, &lease_secs_f64],
            )
            .await
        {
            Ok(count) => count,
            Err(error) => {
                warn!(run_id = %run_id, %error, "Failed to renew scheduled function run lease");
                return;
            }
        };
        if renewed != 1 {
            return;
        }

        let slug = sched.get("slug").and_then(Value::as_str).unwrap_or("");
        let method_str = sched
            .get("method")
            .and_then(Value::as_str)
            .unwrap_or("POST");
        let timeout_ms = (timeout_sec as u64) * 1_000;
        let is_bg_lane = timeout_ms > FOREGROUND_LANE_BUDGET_MS;
        let target_url = if is_bg_lane {
            format!(
                "{}/internal/background/{}/{}",
                self.cfg.bun_worker_url, project_ref, slug
            )
        } else {
            format!("{}/functions/v1/{}", self.cfg.edge_runtime_url, slug)
        };

        let req_method =
            reqwest::Method::from_bytes(method_str.as_bytes()).unwrap_or(reqwest::Method::POST);
        let mut req = self
            .dispatch_http
            .request(req_method.clone(), &target_url)
            .timeout(Duration::from_millis(
                timeout_ms
                    + if is_bg_lane {
                        BACKGROUND_ENVELOPE_GRACE_MS
                    } else {
                        0
                    },
            ));

        if let Some(hdrs) = sched.get("headers").and_then(Value::as_object) {
            for (k, v) in hdrs {
                let lower = k.to_ascii_lowercase();
                if matches!(
                    lower.as_str(),
                    "tracestate" | "baggage" | "traceparent" | "x-supacloud-trace-id"
                ) {
                    continue;
                }
                if let Some(s) = v.as_str() {
                    req = req.header(k.as_str(), s);
                }
            }
        }
        if is_bg_lane {
            req = req
                .header(
                    "x-supacloud-internal-auth",
                    format!("Bearer {}", self.cfg.master_token),
                )
                .header(
                    "x-supacloud-auth-authorization",
                    format!("Bearer {service_role_key}"),
                )
                .header("x-supacloud-auth-apikey", &service_role_key)
                .header("x-supacloud-background", "true");
        } else {
            req = req
                .header("apikey", &service_role_key)
                .header("authorization", format!("Bearer {service_role_key}"));
        }
        req = req.header("x-supacloud-project-ref", &project_ref);
        if let Some(local_reg) = self.local_region() {
            req = req.header("x-supacloud-worker-region", local_reg);
        }

        if req_method == reqwest::Method::POST {
            if let Some(body_val) = sched.get("body").filter(|b| !b.is_null()) {
                req = req
                    .header("content-type", "application/json")
                    .body(body_val.to_string());
            }
        }

        match req.send().await {
            Ok(mut resp) => {
                let status_opt = if is_bg_lane {
                    let mut buf = Vec::new();
                    while buf.len() < BACKGROUND_ENVELOPE_PREFIX_BYTES {
                        match resp.chunk().await {
                            Ok(Some(chunk)) => {
                                let take = chunk
                                    .len()
                                    .min(BACKGROUND_ENVELOPE_PREFIX_BYTES - buf.len());
                                buf.extend_from_slice(&chunk[..take]);
                                if let Some(_code) = extract_envelope_status_from_prefix(
                                    &String::from_utf8_lossy(&buf),
                                ) {
                                    break;
                                }
                            }
                            _ => break,
                        }
                    }
                    extract_envelope_status_from_prefix(&String::from_utf8_lossy(&buf))
                } else {
                    Some(resp.status().as_u16())
                };

                match status_opt {
                    Some(code) if (200..300).contains(&code) => {
                        let code_i32 = i32::from(code);
                        let _ = client
                            .execute(
                                "UPDATE public.scheduled_function_runs
                                 SET status = 'succeeded', http_status = $2, error = NULL, error_class = NULL,
                                     finished_at = NOW(), locked_at = NULL, locked_by = NULL, lease_until = NULL, updated_at = NOW()
                                 WHERE id = $1 AND status = 'running'",
                                &[&run_id, &code_i32],
                            )
                            .await;
                        self.metrics
                            .cron_runs_succeeded
                            .fetch_add(1, Ordering::Relaxed);
                    }
                    Some(code) => {
                        self.fail_scheduled_run(
                            &client,
                            run_id,
                            attempt,
                            max_attempts,
                            Some(code),
                            "SCHEDULE_INVOKE_FAILED",
                        )
                        .await;
                    }
                    None => {
                        self.fail_scheduled_run(
                            &client,
                            run_id,
                            attempt,
                            max_attempts,
                            Some(502),
                            "SCHEDULE_BACKGROUND_ENVELOPE_INVALID",
                        )
                        .await;
                    }
                }
            }
            Err(err) => {
                self.fail_scheduled_run(
                    &client,
                    run_id,
                    attempt,
                    max_attempts,
                    None,
                    &err.to_string(),
                )
                .await;
            }
        }
    }

    pub(super) async fn fail_scheduled_run(
        &self,
        client: &Client,
        run_id: Uuid,
        attempt: i32,
        max_attempts: i32,
        http_status: Option<u16>,
        raw_err: &str,
    ) {
        self.metrics
            .cron_runs_failed
            .fetch_add(1, Ordering::Relaxed);
        let bounded_err: String = raw_err.chars().take(2_048).collect();
        let error_class = classify_scheduled_run_error(http_status, &bounded_err);
        let http_i32 = http_status.map(i32::from);

        if attempt >= max_attempts.max(1) {
            let _ = client
                .execute(
                    "UPDATE public.scheduled_function_runs
                     SET status = 'dead_lettered', http_status = $2, error = $3, error_class = $4,
                         finished_at = NOW(), locked_at = NULL, locked_by = NULL, lease_until = NULL, updated_at = NOW()
                     WHERE id = $1 AND status = 'running'",
                    &[&run_id, &http_i32, &bounded_err, &error_class],
                )
                .await;
        } else {
            let idx =
                (attempt.saturating_sub(1) as usize).min(SCHEDULED_RETRY_DELAYS_SEC.len() - 1);
            let delay_sec = SCHEDULED_RETRY_DELAYS_SEC[idx];
            let next_ts = ms_to_system_time(now_epoch_ms() + (delay_sec as u64) * 1_000);
            let _ = client
                .execute(
                    "UPDATE public.scheduled_function_runs
                     SET status = 'retry_scheduled', http_status = $2, error = $3, error_class = $4,
                         next_attempt_at = $5, finished_at = NULL,
                         locked_at = NULL, locked_by = NULL, lease_until = NULL, updated_at = NOW()
                     WHERE id = $1 AND status = 'running'",
                    &[&run_id, &http_i32, &bounded_err, &error_class, &next_ts],
                )
                .await;
        }
    }

    // ─── Engine 3: Outbound Webhook Delivery Worker (`webhook_outbox`) ────────
}

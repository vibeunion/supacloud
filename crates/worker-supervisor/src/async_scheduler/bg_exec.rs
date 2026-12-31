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
    #[allow(clippy::too_many_arguments)]
    pub(super) async fn finish_bg_attempt_row(
        &self,
        task: &ClaimedBgTask,
        desired_status: &str,
        result_json: Option<String>,
        error_msg: Option<String>,
        next_run_at: Option<SystemTime>,
        response_status: Option<i32>,
        duration_ms: i32,
        logs_json: String,
    ) -> Result<Option<String>, String> {
        let mut tx_client = self.control_db.get().await?;
        let tx = tx_client.transaction().await.map_err(|e| e.to_string())?;
        let row = tx
            .query_opt(
                "SELECT status, cancel_requested_at IS NOT NULL, cancellation_reason
                 FROM public.project_tasks
                 WHERE id = $1 AND project_ref = $2 AND task_type = 'edge_function' AND attempt = $3
                 FOR UPDATE",
                &[&task.id, &task.project_ref, &task.attempt],
            )
            .await
            .map_err(|e| e.to_string())?;
        let Some(row) = row else {
            return Ok(None);
        };
        let cur_status: String = row.get(0);
        let cancel_req: bool = row.get(1);
        let cancel_reason: Option<String> = row.get(2);
        if !matches!(cur_status.as_str(), "leased" | "running") {
            return Ok(None);
        }
        let live = tx
            .query_one(
                "SELECT COALESCE(lease_until > clock_timestamp(), false) FROM public.project_tasks WHERE id = $1",
                &[&task.id],
            )
            .await
            .map_err(|e| e.to_string())?
            .get::<_, bool>(0);
        if !live {
            return Ok(None);
        }

        let final_status = if cancel_req {
            "cancelled"
        } else {
            desired_status
        };
        let final_error = if final_status == "succeeded" {
            None
        } else if final_status == "cancelled" {
            Some(
                cancel_reason
                    .or(error_msg)
                    .unwrap_or_else(|| "Cancelled by user".to_owned()),
            )
        } else {
            error_msg
        };
        let final_result = if final_status == "succeeded" {
            result_json
        } else {
            None
        };

        tx.execute(
            "UPDATE public.project_tasks
             SET status = $2,
                 result = $3::text::jsonb,
                 error = $4,
                 lease_until = NULL,
                 next_run_at = CASE WHEN $2 = 'retry_scheduled' THEN COALESCE($5, NOW()) ELSE next_run_at END,
                 completed_at = CASE WHEN $2 = 'retry_scheduled' THEN NULL ELSE clock_timestamp() END,
                 cancel_requested_at = CASE WHEN $2 = 'cancelled'
                   THEN COALESCE(cancel_requested_at, clock_timestamp()) ELSE NULL END,
                 cancellation_reason = CASE WHEN $2 = 'cancelled' THEN $4 ELSE NULL END,
                 updated_at = clock_timestamp()
             WHERE id = $1",
            &[
                &task.id,
                &final_status,
                &final_result,
                &final_error,
                &next_run_at,
            ],
        )
        .await
        .map_err(|e| e.to_string())?;

        let local_reg = self.local_region();
        let attempt_res = tx
            .execute(
                "INSERT INTO public.project_task_attempts (
                   task_id, project_ref, attempt_no, status, worker_id, executed_region, started_at, completed_at,
                   duration_ms, error, response_status, logs
                 )
                 VALUES (
                   $1, $2, $3, $4, $9, $10,
                   clock_timestamp() - ($5::int * INTERVAL '1 millisecond'),
                   clock_timestamp(),
                   $5, $6, $7, $8::text::jsonb
                 )
                 ON CONFLICT (task_id, attempt_no) DO UPDATE SET
                   status = EXCLUDED.status,
                   worker_id = COALESCE(project_task_attempts.worker_id, EXCLUDED.worker_id),
                   executed_region = COALESCE(project_task_attempts.executed_region, EXCLUDED.executed_region),
                   completed_at = EXCLUDED.completed_at,
                   duration_ms = EXCLUDED.duration_ms,
                   error = EXCLUDED.error,
                   response_status = EXCLUDED.response_status,
                   logs = EXCLUDED.logs,
                   updated_at = clock_timestamp()
                 WHERE project_task_attempts.project_ref = EXCLUDED.project_ref
                   AND project_task_attempts.status = 'running'",
                &[
                    &task.id,
                    &task.project_ref,
                    &task.attempt,
                    &final_status,
                    &duration_ms,
                    &final_error,
                    &response_status,
                    &logs_json,
                    &self.cfg.worker_id,
                    &local_reg,
                ],
            )
            .await;
        if let Err(e) = attempt_res {
            let msg = e.to_string();
            if msg.contains("executed_region") || msg.contains("worker_id") {
                tx.execute(
                    "INSERT INTO public.project_task_attempts (
                       task_id, project_ref, attempt_no, status, started_at, completed_at,
                       duration_ms, error, response_status, logs
                     )
                     VALUES (
                       $1, $2, $3, $4,
                       clock_timestamp() - ($5::int * INTERVAL '1 millisecond'),
                       clock_timestamp(),
                       $5, $6, $7, $8::text::jsonb
                     )
                     ON CONFLICT (task_id, attempt_no) DO UPDATE SET
                       status = EXCLUDED.status,
                       completed_at = EXCLUDED.completed_at,
                       duration_ms = EXCLUDED.duration_ms,
                       error = EXCLUDED.error,
                       response_status = EXCLUDED.response_status,
                       logs = EXCLUDED.logs,
                       updated_at = clock_timestamp()
                     WHERE project_task_attempts.project_ref = EXCLUDED.project_ref
                       AND project_task_attempts.status = 'running'",
                    &[
                        &task.id,
                        &task.project_ref,
                        &task.attempt,
                        &final_status,
                        &duration_ms,
                        &final_error,
                        &response_status,
                        &logs_json,
                    ],
                )
                .await
                .map_err(|err| err.to_string())?;
            } else {
                return Err(msg);
            }
        }

        tx.commit().await.map_err(|e| e.to_string())?;
        Ok(Some(final_status.to_owned()))
    }

    pub(super) async fn execute_claimed_bg_task(self: Arc<Self>, task: ClaimedBgTask) {
        let proj_info = match self.lookup_project_status_and_db(&task.project_ref).await {
            Ok(Some(info)) => info,
            Ok(None) => {
                let _ = self
                    .finish_bg_attempt_row(
                        &task,
                        "cancelled",
                        None,
                        Some("Project not found".to_owned()),
                        None,
                        None,
                        0,
                        "[]".to_owned(),
                    )
                    .await;
                self.metrics
                    .bg_tasks_cancelled
                    .fetch_add(1, Ordering::Relaxed);
                return;
            }
            Err(_) => return,
        };

        let (proj_status, proj_db_name, _, _) = proj_info;
        if proj_status != "active" {
            let _ = self
                .finish_bg_attempt_row(
                    &task,
                    "cancelled",
                    None,
                    Some(format!("Project is {proj_status}")),
                    None,
                    None,
                    0,
                    "[]".to_owned(),
                )
                .await;
            self.metrics
                .bg_tasks_cancelled
                .fetch_add(1, Ordering::Relaxed);
            return;
        }

        let lease_seconds = compute_bg_lease_seconds(task.timeout_sec);
        if !matches!(
            self.renew_bg_attempt_lease(&task, lease_seconds).await,
            Ok(true)
        ) {
            return;
        }

        let mirror_created = match self
            .check_gotrue_invoker_and_mirror(&task, &proj_db_name, true)
            .await
        {
            Ok(created) => created,
            Err((retryable, status_opt, msg)) => {
                self.record_bg_failure(&task, retryable, status_opt, msg, 0, "[]".to_owned())
                    .await;
                return;
            }
        };

        match self.start_bg_attempt_row(&task, lease_seconds).await {
            Ok(true) => {}
            Ok(false) => {
                if mirror_created {
                    self.cleanup_bg_mirror(&task, &proj_db_name).await;
                }
                return;
            }
            Err(err) => {
                self.record_bg_failure(&task, true, None, err, 0, "[]".to_owned())
                    .await;
                if mirror_created {
                    self.cleanup_bg_mirror(&task, &proj_db_name).await;
                }
                return;
            }
        }

        // Second authoritative GoTrue check right before dispatch
        if let Err((retryable, status_opt, msg)) = self
            .check_gotrue_invoker_and_mirror(&task, &proj_db_name, false)
            .await
        {
            self.record_bg_failure(&task, retryable, status_opt, msg, 0, "[]".to_owned())
                .await;
            if mirror_created {
                self.cleanup_bg_mirror(&task, &proj_db_name).await;
            }
            return;
        }

        self.metrics
            .bg_active_attempts
            .fetch_add(1, Ordering::Relaxed);
        let mut cancel_rx = self.aborts.register(&task.id_str, task.attempt);
        let lease_lost = Arc::new(AtomicBool::new(false));
        let hb_stop = Arc::new(AtomicBool::new(false));
        {
            let hb_rt = self.clone();
            let hb_task = task.clone();
            let hb_lost = lease_lost.clone();
            let hb_stop_flag = hb_stop.clone();
            tokio::spawn(async move {
                let mut interval = tokio::time::interval(Duration::from_secs(10));
                interval.tick().await;
                while !hb_stop_flag.load(Ordering::Relaxed) {
                    interval.tick().await;
                    if hb_stop_flag.load(Ordering::Relaxed) {
                        break;
                    }
                    if !matches!(
                        hb_rt.renew_bg_attempt_lease(&hb_task, lease_seconds).await,
                        Ok(true)
                    ) {
                        hb_lost.store(true, Ordering::Relaxed);
                        hb_rt.aborts.abort(&hb_task.id_str, Some(hb_task.attempt));
                        break;
                    }
                }
            });
        }

        let started = Instant::now();
        let dispatch_outcome = tokio::select! {
            res = self.dispatch_background_http(&task) => res,
            _ = async {
                while !*cancel_rx.borrow_and_update() {
                    if cancel_rx.changed().await.is_err() {
                        std::future::pending::<()>().await;
                    }
                }
            } => {
                if lease_lost.load(Ordering::Relaxed) {
                    Err((false, None, "Background invocation outcome is unknown after lease verification failed".to_owned()))
                } else {
                    Ok((499_u16, json!({}), String::new(), "[]".to_owned()))
                }
            }
        };

        hb_stop.store(true, Ordering::Relaxed);
        self.aborts.unregister(&task.id_str, task.attempt);
        self.metrics
            .bg_active_attempts
            .fetch_sub(1, Ordering::Relaxed);
        let duration_ms = (started.elapsed().as_millis() as i32).max(0);

        let committed = match dispatch_outcome {
            Ok((499, _, _, logs_json)) => {
                let out = self
                    .finish_bg_attempt_row(
                        &task,
                        "cancelled",
                        None,
                        Some("Cancelled by user".to_owned()),
                        None,
                        Some(499),
                        duration_ms,
                        logs_json,
                    )
                    .await;
                self.metrics
                    .bg_tasks_cancelled
                    .fetch_add(1, Ordering::Relaxed);
                out.ok().flatten().is_some()
            }
            Ok((status, headers_val, body_text, logs_json)) if (200..300).contains(&status) => {
                let truncated_body: String = body_text.chars().take(16_384).collect();
                let res_json = json!({
                    "status": status,
                    "headers": headers_val,
                    "body": truncated_body,
                })
                .to_string();
                let out = self
                    .finish_bg_attempt_row(
                        &task,
                        "succeeded",
                        Some(res_json),
                        None,
                        None,
                        Some(i32::from(status)),
                        duration_ms,
                        logs_json,
                    )
                    .await;
                if let Ok(Some(ref final_st)) = out {
                    if final_st == "cancelled" {
                        self.metrics
                            .bg_tasks_cancelled
                            .fetch_add(1, Ordering::Relaxed);
                    } else {
                        self.metrics
                            .bg_tasks_succeeded
                            .fetch_add(1, Ordering::Relaxed);
                    }
                }
                out.ok().flatten().is_some()
            }
            Ok((status, _, _, logs_json)) => {
                self.record_bg_failure(
                    &task,
                    true,
                    Some(status),
                    format!("Background function returned HTTP {status}"),
                    duration_ms,
                    logs_json,
                )
                .await
            }
            Err((retryable, status_opt, err_msg)) => {
                let non_retryable_lease = lease_lost.load(Ordering::Relaxed);
                self.record_bg_failure(
                    &task,
                    retryable && !non_retryable_lease,
                    status_opt,
                    err_msg,
                    duration_ms,
                    "[]".to_owned(),
                )
                .await
            }
        };

        if committed && mirror_created {
            self.cleanup_bg_mirror(&task, &proj_db_name).await;
        }
    }

    pub(super) async fn record_bg_failure(
        &self,
        task: &ClaimedBgTask,
        retryable: bool,
        response_status: Option<u16>,
        error_msg: String,
        duration_ms: i32,
        logs_json: String,
    ) -> bool {
        let dead_letter = !retryable
            || error_msg.contains("USER_DELETION_FENCED")
            || task.attempt >= task.max_attempts.max(1);
        let (desired, next_run) = if dead_letter {
            ("dead_lettered", None)
        } else {
            let next_ms = now_epoch_ms().saturating_add(compute_bg_retry_delay_ms(task.attempt));
            ("retry_scheduled", Some(ms_to_system_time(next_ms)))
        };
        let out = self
            .finish_bg_attempt_row(
                task,
                desired,
                None,
                Some(error_msg),
                next_run,
                response_status.map(i32::from),
                duration_ms,
                logs_json,
            )
            .await;
        if let Ok(Some(ref st)) = out {
            match st.as_str() {
                "cancelled" => {
                    self.metrics
                        .bg_tasks_cancelled
                        .fetch_add(1, Ordering::Relaxed);
                }
                "dead_lettered" => {
                    self.metrics
                        .bg_tasks_dead_lettered
                        .fetch_add(1, Ordering::Relaxed);
                }
                _ => {
                    self.metrics
                        .bg_tasks_retried
                        .fetch_add(1, Ordering::Relaxed);
                }
            }
            return true;
        }
        false
    }

    pub(super) async fn dispatch_background_http(
        &self,
        task: &ClaimedBgTask,
    ) -> Result<(u16, Value, String, String), (bool, Option<u16>, String)> {
        let slug = task.function_slug.as_deref().unwrap_or("");
        if slug.is_empty() {
            return Err((false, Some(400), "Missing function_slug".to_owned()));
        }
        let maybe_cs = self.cluster_sync.read().clone();
        if let Some(cs) = maybe_cs {
            if let Err(err) = cs
                .ensure_function_materialized(&task.project_ref, slug)
                .await
            {
                warn!(
                    project_ref = %task.project_ref,
                    slug = %slug,
                    %err,
                    "background task cluster CAS lazy materialization warning"
                );
            }
        }
        let (_permit, _) = self
            .pool
            .admit_execution(&task.project_ref, 2)
            .map_err(|e| (true, Some(429), e.to_string()))?;

        let method_str = task
            .payload
            .get("method")
            .and_then(Value::as_str)
            .unwrap_or("POST");
        let path_part = task
            .payload
            .get("path")
            .and_then(Value::as_str)
            .unwrap_or("");
        let query_part = task
            .payload
            .get("query")
            .and_then(Value::as_str)
            .unwrap_or("");
        let url = format!(
            "{}/internal/background/{}/{}{}{}",
            self.cfg.bun_worker_url, task.project_ref, slug, path_part, query_part
        );

        let method =
            reqwest::Method::from_bytes(method_str.as_bytes()).unwrap_or(reqwest::Method::POST);
        let timeout_sec = task.timeout_sec.filter(|v| *v > 0).unwrap_or(300) as u64;
        let mut req = self
            .dispatch_http
            .request(method.clone(), &url)
            .timeout(Duration::from_secs(timeout_sec + 15));

        if let Some(hdrs) = task.payload.get("headers").and_then(Value::as_object) {
            for (k, v) in hdrs {
                let lower = k.to_ascii_lowercase();
                if matches!(
                    lower.as_str(),
                    "tracestate" | "baggage" | "host" | "content-length"
                ) {
                    continue;
                }
                if let Some(val_str) = v.as_str() {
                    req = req.header(k.as_str(), val_str);
                }
            }
        }

        let auth_obj = task.payload.get("auth").and_then(Value::as_object);
        let auth_kind = auth_obj
            .and_then(|a| a.get("kind"))
            .and_then(Value::as_str)
            .unwrap_or("none");
        let timestamp_iso = format_iso8601_utc_ms(now_epoch_ms());
        let sig = sign_background_invocation(
            &self.cfg.master_token,
            &task.id_str,
            &task.project_ref,
            Some(slug),
            task.attempt,
            &timestamp_iso,
        );

        req = req
            .header("x-supacloud-project-ref", &task.project_ref)
            .header("x-supacloud-task-id", &task.id_str)
            .header("x-supacloud-background", "true")
            .header("x-supacloud-attempt", task.attempt.to_string())
            .header(
                "x-supacloud-function-version",
                task.function_version.as_deref().unwrap_or("1"),
            )
            .header("x-supacloud-auth-kind", auth_kind)
            .header(
                "x-supacloud-internal-auth",
                format!("Bearer {}", self.cfg.master_token),
            )
            .header("x-supacloud-signature-version", "v1")
            .header("x-supacloud-signature-timestamp", &timestamp_iso)
            .header("x-supacloud-signature", sig)
            .header("x-supacloud-task-locality", task.claim_locality.as_str());
        if let Some(local_reg) = self.local_region() {
            req = req.header("x-supacloud-worker-region", local_reg);
        }
        if let Some(ref pref_reg) = task.preferred_region {
            req = req.header("x-supacloud-preferred-region", pref_reg.as_str());
        }

        if let Some(auth) = auth_obj {
            if let Some(uid) = auth.get("invoker_user_id").and_then(Value::as_str) {
                req = req.header("x-supacloud-invoker-user-id", uid);
            }
            if let Some(role) = auth.get("invoker_role").and_then(Value::as_str) {
                req = req.header("x-supacloud-invoker-role", role);
            }
            if let Some(kind) = auth.get("apikey_kind").and_then(Value::as_str) {
                req = req.header("x-supacloud-apikey-kind", kind);
            }
            if let Some(raw_authz) = auth.get("authorization").and_then(Value::as_str) {
                let plain = self
                    .decryptor
                    .decrypt_if_needed(raw_authz, None)
                    .await
                    .map_err(|e| (false, Some(422), e.to_string()))?;
                req = req.header("x-supacloud-auth-authorization", plain);
            }
            if let Some(raw_apikey) = auth.get("apikey").and_then(Value::as_str) {
                let plain = self
                    .decryptor
                    .decrypt_if_needed(raw_apikey, None)
                    .await
                    .map_err(|e| (false, Some(422), e.to_string()))?;
                req = req.header("x-supacloud-auth-apikey", plain);
            }
        }

        if !matches!(method, reqwest::Method::GET | reqwest::Method::HEAD) {
            if let Some(body_str) = task.payload.get("body").and_then(Value::as_str) {
                req = req.body(body_str.to_owned());
            }
        }

        let resp = req
            .send()
            .await
            .map_err(|e| (true, None, format!("Background dispatch failed: {e}")))?;
        let transport_status = resp.status().as_u16();
        let text = resp.text().await.unwrap_or_default();

        if let Ok(env_val) = serde_json::from_str::<Value>(&text) {
            let fn_status = env_val
                .get("status")
                .and_then(Value::as_u64)
                .map(|n| n as u16)
                .unwrap_or(transport_status);
            let headers_val = env_val.get("headers").cloned().unwrap_or_else(|| json!({}));
            let body_text = env_val
                .get("bodyText")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_owned();
            let logs_json = env_val
                .get("logs")
                .filter(|v| v.is_array())
                .map(Value::to_string)
                .unwrap_or_else(|| "[]".to_owned());
            Ok((fn_status, headers_val, body_text, logs_json))
        } else {
            Ok((transport_status, json!({}), text, "[]".to_owned()))
        }
    }

    // ─── Engine 2: Scheduled Cron & One-Shot Function Dispatcher ──────────────
}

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
    pub(super) async fn run_bg_listen_loop(self: Arc<Self>) {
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
        let cancel_tok = self.lifecycle.token();

        while !self.stop_flag.load(Ordering::Relaxed) && !cancel_tok.is_cancelled() {
            match tokio_postgres::connect(&self.cfg.database_url, NoTls).await {
                Ok((client, mut conn)) => {
                    let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
                    tokio::spawn(async move {
                        while let Some(msg) = poll_fn(|cx| conn.poll_message(cx)).await {
                            match msg {
                                Ok(AsyncMessage::Notification(n)) => {
                                    if tx.send(Ok(n)).is_err() {
                                        break;
                                    }
                                }
                                Ok(_) => {}
                                Err(e) => {
                                    let _ = tx.send(Err(e.to_string()));
                                    break;
                                }
                            }
                        }
                    });
                    if client
                        .batch_execute("LISTEN task_pending; LISTEN task_retry_scheduled;")
                        .await
                        .is_ok()
                    {
                        backoff = make_backoff();
                        self.bg_wake.notify_one();
                        while !self.stop_flag.load(Ordering::Relaxed) {
                            let recv_item = tokio::select! {
                                _ = cancel_tok.cancelled() => break,
                                msg = rx.recv() => msg,
                            };
                            match recv_item {
                                Some(Ok(note)) => {
                                    let payload = note.payload();
                                    let Ok(parsed) = serde_json::from_str::<Value>(payload) else {
                                        continue;
                                    };
                                    if parsed.get("task_type").and_then(Value::as_str)
                                        != Some("edge_function")
                                    {
                                        continue;
                                    }
                                    let pref_reg = parsed
                                        .get("preferred_region")
                                        .and_then(Value::as_str)
                                        .and_then(supacloud_runtime_core::cluster_mesh::normalize_region_tag)
                                        .filter(|r| r != "local");
                                    let cross_region_defer = match (&pref_reg, self.local_region())
                                    {
                                        (Some(pref), Some(local)) if pref != &local => {
                                            self.has_live_worker_in_region(pref)
                                        }
                                        _ => false,
                                    };
                                    if cross_region_defer {
                                        let delay_ms =
                                            self.cfg.bg_region_affinity_grace_ms.max(250);
                                        let wake = self.bg_wake.clone();
                                        tokio::spawn(async move {
                                            tokio::time::sleep(Duration::from_millis(delay_ms))
                                                .await;
                                            wake.notify_one();
                                        });
                                    } else if note.channel() == "task_retry_scheduled" {
                                        let wake = self.bg_wake.clone();
                                        tokio::spawn(async move {
                                            tokio::time::sleep(Duration::from_millis(250)).await;
                                            wake.notify_one();
                                        });
                                    } else {
                                        self.bg_wake.notify_one();
                                    }
                                }
                                Some(Err(_)) | None => break,
                            }
                        }
                    }
                }
                Err(err) => {
                    debug!("background LISTEN connect failed (will retry): {err}");
                }
            }
            if self.stop_flag.load(Ordering::Relaxed) || cancel_tok.is_cancelled() {
                break;
            }
            let delay = backoff.next().unwrap_or(Duration::from_secs(10));
            tokio::select! {
                _ = cancel_tok.cancelled() => break,
                _ = self.bg_wake.notified(), if self.stop_flag.load(Ordering::Relaxed) => break,
                _ = tokio::time::sleep(delay) => {}
            }
        }
    }

    pub(super) async fn run_bg_worker_loop(self: Arc<Self>) {
        let mut ticker = tokio::time::interval(Duration::from_millis(self.cfg.bg_poll_ms));
        ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
        while !self.stop_flag.load(Ordering::Relaxed) {
            tokio::select! {
                _ = ticker.tick() => {}
                _ = self.bg_wake.notified() => {}
            }
            if self.stop_flag.load(Ordering::Relaxed) {
                break;
            }
            if let Err(err) = self.poll_background_tasks_once().await {
                debug!("background task poll cycle skipped: {err}");
            }
        }
    }

    pub(super) async fn poll_background_tasks_once(self: &Arc<Self>) -> Result<(), String> {
        let client = self.control_db.get().await?;
        let _ = self.recover_expired_and_cancelled_bg_tasks(&client).await;

        loop {
            if self.stop_flag.load(Ordering::Relaxed) {
                break;
            }
            let Some(task) = self.claim_next_edge_task(&client).await? else {
                break;
            };
            self.metrics
                .bg_tasks_claimed
                .fetch_add(1, Ordering::Relaxed);
            self.metrics.record_claim_locality(task.claim_locality);
            let rt = self.clone();
            tokio::spawn(async move {
                rt.execute_claimed_bg_task(task).await;
            });
        }
        Ok(())
    }

    pub(super) async fn recover_expired_and_cancelled_bg_tasks(
        &self,
        client: &Client,
    ) -> Result<(), String> {
        let _ = client
            .execute(
                "UPDATE public.project_tasks
                 SET status = 'cancelled',
                     lease_until = NULL,
                     error = COALESCE(cancellation_reason, 'Cancelled by user'),
                     completed_at = clock_timestamp(),
                     updated_at = clock_timestamp()
                 WHERE task_type = 'edge_function'
                   AND status IN ('leased', 'running')
                   AND cancel_requested_at IS NOT NULL
                   AND lease_until <= clock_timestamp()",
                &[],
            )
            .await;

        let _ = client
            .execute(
                "UPDATE public.project_tasks
                 SET status = CASE
                       WHEN status = 'running' THEN 'dead_lettered'
                       WHEN COALESCE(attempt, 0) < COALESCE(max_attempts, 3) THEN 'retry_scheduled'
                       ELSE 'dead_lettered'
                     END,
                     error = CASE
                       WHEN status = 'running'
                         THEN 'Background invocation outcome is unknown after lease expiry; automatic retry is disabled'
                       ELSE COALESCE(NULLIF(error, ''), 'Lease expired before acknowledgement')
                     END,
                     lease_until = NULL,
                     next_run_at = CASE
                       WHEN status <> 'running' AND COALESCE(attempt, 0) < COALESCE(max_attempts, 3) THEN NOW()
                       ELSE next_run_at
                     END,
                     completed_at = CASE
                       WHEN status = 'running' OR COALESCE(attempt, 0) >= COALESCE(max_attempts, 3) THEN NOW()
                       ELSE completed_at
                     END,
                     updated_at = NOW()
                 WHERE task_type = 'edge_function'
                   AND status IN ('leased', 'running')
                   AND lease_until IS NOT NULL
                   AND lease_until <= NOW()
                   AND cancel_requested_at IS NULL",
                &[],
            )
            .await;
        Ok(())
    }

    pub(super) async fn claim_next_edge_task(
        &self,
        client: &Client,
    ) -> Result<Option<ClaimedBgTask>, String> {
        let default_concurrency = self.cfg.bg_concurrency_per_project;
        let lease_seconds: i32 = 900;
        let local_region = self.local_region();
        let active_regions = self.active_worker_regions();
        let grace_ms = i64::try_from(self.cfg.bg_region_affinity_grace_ms).unwrap_or(1_500);
        let worker_id = &self.cfg.worker_id;

        let regional_res = client
            .query(
                "WITH candidate AS (
                   SELECT pt.id,
                          COALESCE(pt.next_run_at, pt.created_at, NOW()) AS due_at,
                          eff.pref_region,
                          CASE
                            WHEN eff.pref_region IS NULL THEN 'unpinned'
                            WHEN $3::text IS NOT NULL AND eff.pref_region = $3::text THEN 'same_region'
                            WHEN $3::text IS NULL THEN 'unpinned'
                            WHEN NOT (eff.pref_region = ANY($4::text[])) THEN 'failover_no_peer'
                            ELSE 'cross_region_steal'
                          END AS claim_locality
                   FROM public.project_tasks pt
                   JOIN public.projects p ON p.ref = pt.project_ref
                   CROSS JOIN LATERAL (
                     SELECT
                       NULLIF(NULLIF(LOWER(BTRIM(COALESCE(pt.preferred_region, p.region, ''))), ''), 'local') AS pref_region,
                       LOWER(BTRIM(COALESCE(
                         pt.metadata->>'region_pinning',
                         p.config->'background_tasks'->>'region_pinning',
                         'soft'
                       ))) AS pinning_mode
                   ) eff
                   WHERE pt.task_type = 'edge_function'
                     AND pt.status IN ('pending', 'retry_scheduled')
                     AND COALESCE(pt.next_run_at, pt.created_at, NOW()) <= NOW()
                     AND pt.cancel_requested_at IS NULL
                     AND (
                       eff.pref_region IS NULL
                       OR ($3::text IS NOT NULL AND eff.pref_region = $3::text)
                       OR (
                         eff.pinning_mode <> 'strict'
                         AND (
                           $3::text IS NULL
                           OR NOT (eff.pref_region = ANY($4::text[]))
                           OR COALESCE(pt.next_run_at, pt.created_at, NOW())
                                <= NOW() - ($5::bigint * INTERVAL '1 millisecond')
                         )
                       )
                     )
                     AND (
                       SELECT COUNT(*)::int
                       FROM public.project_tasks active
                       WHERE active.project_ref = pt.project_ref
                         AND active.task_type = 'edge_function'
                         AND active.status IN ('leased', 'running')
                         AND active.lease_until IS NOT NULL
                         AND active.lease_until > NOW()
                     ) < LEAST(
                       $1::int,
                       GREATEST(
                         1,
                         COALESCE(
                           NULLIF((p.config->'background_tasks'->>'concurrency'), '')::int,
                           $1::int
                         )
                       )
                     )
                   ORDER BY
                     CASE
                       WHEN $3::text IS NOT NULL AND eff.pref_region = $3::text THEN 0
                       WHEN eff.pref_region IS NULL THEN 1
                       ELSE 2
                     END ASC,
                     COALESCE(pt.next_run_at, pt.created_at, NOW()) ASC,
                     pt.created_at ASC
                   FOR UPDATE OF pt SKIP LOCKED
                   LIMIT 1
                 )
                 UPDATE public.project_tasks pt
                 SET status = 'leased',
                     attempt = COALESCE(pt.attempt, 0) + 1,
                     retries = GREATEST(COALESCE(pt.attempt, 0), COALESCE(pt.retries, 0)) + 1,
                     lease_until = NOW() + ($2::int * INTERVAL '1 second'),
                     claimed_by = $6::text,
                     claimed_region = $3::text,
                     started_at = COALESCE(pt.started_at, NOW()),
                     updated_at = NOW()
                 FROM candidate
                 WHERE pt.id = candidate.id
                 RETURNING pt.id, pt.project_ref, pt.function_slug, pt.function_version,
                           COALESCE(pt.payload, '{}'::jsonb), COALESCE(pt.attempt, 1),
                           COALESCE(pt.max_attempts, 3), pt.timeout_sec, pt.trace_id,
                           pt.invoker_user_id, pt.auth_authority_ref,
                           GREATEST(0.0, EXTRACT(EPOCH FROM (NOW() - candidate.due_at)))::float8,
                           candidate.pref_region, candidate.claim_locality",
                &[
                    &default_concurrency,
                    &lease_seconds,
                    &local_region,
                    &active_regions,
                    &grace_ms,
                    worker_id,
                ],
            )
            .await;

        let rows = match regional_res {
            Ok(r) => r,
            Err(e) => {
                let msg = e.to_string();
                if !msg.contains("preferred_region") && !msg.contains("claimed_region") {
                    return Err(msg);
                }
                client
                    .query(
                        "WITH candidate AS (
                           SELECT pt.id, COALESCE(pt.next_run_at, pt.created_at, NOW()) AS due_at
                           FROM public.project_tasks pt
                           JOIN public.projects p ON p.ref = pt.project_ref
                           WHERE pt.task_type = 'edge_function'
                             AND pt.status IN ('pending', 'retry_scheduled')
                             AND COALESCE(pt.next_run_at, pt.created_at, NOW()) <= NOW()
                             AND pt.cancel_requested_at IS NULL
                             AND (
                               SELECT COUNT(*)::int
                               FROM public.project_tasks active
                               WHERE active.project_ref = pt.project_ref
                                 AND active.task_type = 'edge_function'
                                 AND active.status IN ('leased', 'running')
                                 AND active.lease_until IS NOT NULL
                                 AND active.lease_until > NOW()
                             ) < LEAST(
                               $1::int,
                               GREATEST(
                                 1,
                                 COALESCE(
                                   NULLIF((p.config->'background_tasks'->>'concurrency'), '')::int,
                                   $1::int
                                 )
                               )
                             )
                           ORDER BY COALESCE(pt.next_run_at, pt.created_at, NOW()) ASC, pt.created_at ASC
                           FOR UPDATE OF pt SKIP LOCKED
                           LIMIT 1
                         )
                         UPDATE public.project_tasks pt
                         SET status = 'leased',
                             attempt = COALESCE(pt.attempt, 0) + 1,
                             retries = GREATEST(COALESCE(pt.attempt, 0), COALESCE(pt.retries, 0)) + 1,
                             lease_until = NOW() + ($2::int * INTERVAL '1 second'),
                             started_at = COALESCE(pt.started_at, NOW()),
                             updated_at = NOW()
                         FROM candidate
                         WHERE pt.id = candidate.id
                         RETURNING pt.id, pt.project_ref, pt.function_slug, pt.function_version,
                                   COALESCE(pt.payload, '{}'::jsonb), COALESCE(pt.attempt, 1),
                                   COALESCE(pt.max_attempts, 3), pt.timeout_sec, pt.trace_id,
                                   pt.invoker_user_id, pt.auth_authority_ref,
                                   GREATEST(0.0, EXTRACT(EPOCH FROM (NOW() - candidate.due_at)))::float8,
                                   NULL::text, 'unpinned'::text",
                        &[&default_concurrency, &lease_seconds],
                    )
                    .await
                    .map_err(|err| err.to_string())?
            }
        };

        let Some(row) = rows.first() else {
            return Ok(None);
        };
        let wait_secs: f64 = row.get(11);
        self.metrics.record_queue_wait_seconds(wait_secs);
        let id: Uuid = row.get(0);
        let pref_region: Option<String> = row.get(12);
        let locality_raw: String = row.get(13);
        Ok(Some(ClaimedBgTask {
            id,
            id_str: id.to_string(),
            project_ref: row.get(1),
            function_slug: row.get(2),
            function_version: row.get(3),
            payload: row.get(4),
            attempt: row.get(5),
            max_attempts: row.get(6),
            timeout_sec: row.get(7),
            trace_id: row.get(8),
            invoker_user_id: row.get(9),
            auth_authority_ref: row.get(10),
            preferred_region: pref_region,
            claim_locality: TaskClaimLocality::from_wire(&locality_raw),
        }))
    }

    pub(super) async fn lookup_project_status_and_db(
        &self,
        project_ref: &str,
    ) -> Result<Option<(String, String, String, Value)>, String> {
        let client = self.control_db.get().await?;
        let rows = client
            .query(
                "SELECT status, COALESCE(db_name, 'supa_' || ref), COALESCE(service_role_key, ''),
                        COALESCE(service_role_key_encrypted, ''), COALESCE(config, '{}'::jsonb)
                 FROM public.projects
                 WHERE ref = $1 AND deleted_at IS NULL
                 LIMIT 1",
                &[&project_ref],
            )
            .await
            .map_err(|e| e.to_string())?;
        let Some(row) = rows.first() else {
            return Ok(None);
        };
        let plaintext: String = row.get(2);
        let encrypted: String = row.get(3);
        let service_role_key = if !plaintext.is_empty() {
            plaintext
        } else if !encrypted.is_empty() {
            self.decryptor
                .decrypt_if_needed(&encrypted, None)
                .await
                .map_err(|e| format!("failed to decrypt project service_role_key: {e}"))?
        } else {
            String::new()
        };
        Ok(Some((row.get(0), row.get(1), service_role_key, row.get(4))))
    }

    pub(super) async fn check_gotrue_invoker_and_mirror(
        &self,
        task: &ClaimedBgTask,
        project_db_name: &str,
        write_mirror: bool,
    ) -> Result<bool, (bool, Option<u16>, String)> {
        let payload_uid = task
            .payload
            .get("auth")
            .and_then(|a| a.get("invoker_user_id"))
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty());

        let effective_uid = match (task.invoker_user_id, payload_uid) {
            (Some(col_uuid), Some(p_str)) => {
                let parsed = Uuid::parse_str(p_str).map_err(|_| {
                    (
                        false,
                        Some(422),
                        "Background task invoker identity is inconsistent".to_owned(),
                    )
                })?;
                if parsed != col_uuid {
                    return Err((
                        false,
                        Some(422),
                        "Background task invoker identity is inconsistent".to_owned(),
                    ));
                }
                Some(col_uuid)
            }
            (Some(_), None) => {
                return Err((
                    false,
                    Some(422),
                    "Background task invoker identity is inconsistent".to_owned(),
                ))
            }
            (None, Some(p_str)) => Some(Uuid::parse_str(p_str).map_err(|_| {
                (
                    false,
                    Some(400),
                    "Background invoker user id is invalid".to_owned(),
                )
            })?),
            (None, None) => None,
        };

        let Some(user_uuid) = effective_uid else {
            return Ok(false);
        };

        let authority_ref = task
            .auth_authority_ref
            .as_deref()
            .filter(|s| !s.is_empty())
            .unwrap_or(&task.project_ref);
        let authority_db_name = if authority_ref == task.project_ref {
            project_db_name.to_owned()
        } else {
            match self.lookup_project_status_and_db(authority_ref).await {
                Ok(Some((_, dbn, _, _))) => dbn,
                _ => format!("supa_{}", authority_ref.replace('-', "_")),
            }
        };

        let Some(authority_dsn) =
            replace_dsn_database_name(&self.cfg.database_url, &authority_db_name)
        else {
            return Err((
                true,
                None,
                "Background invoker authority DSN could not be derived".to_owned(),
            ));
        };
        let auth_client = self
            .checkout_db(&authority_db_name, &authority_dsn)
            .await
            .map_err(|e| {
                (
                    true,
                    None,
                    format!("Background invoker state is unavailable: {e}"),
                )
            })?;
        let user_rows = auth_client
            .query(
                "SELECT 1 FROM auth.users WHERE id = $1 AND deleted_at IS NULL LIMIT 1",
                &[&user_uuid],
            )
            .await
            .map_err(|e| {
                (
                    true,
                    None,
                    format!("Background invoker state is unavailable: {e}"),
                )
            })?;
        if user_rows.is_empty() {
            return Err((
                false,
                Some(410),
                "Background invoker user no longer exists".to_owned(),
            ));
        }

        if !write_mirror {
            return Ok(false);
        }

        let mut mirror_inserted = false;
        if let Some(project_dsn) =
            replace_dsn_database_name(&self.cfg.database_url, project_db_name)
        {
            if let Ok(proj_client) = self.checkout_db(project_db_name, &project_dsn).await {
                let table_exists = proj_client
                    .query_opt(
                        "SELECT to_regclass('public.background_task_mirrors') IS NOT NULL",
                        &[],
                    )
                    .await
                    .ok()
                    .flatten()
                    .is_some_and(|r| r.get::<_, bool>(0));
                if table_exists {
                    mirror_inserted = proj_client
                        .execute(
                            "INSERT INTO public.background_task_mirrors (
                               id, project_ref, task_type, function_slug, status,
                               invoker_user_id, attempt, max_attempts, trace_id, created_at
                             )
                             VALUES ($1, $2, 'edge_function', $3, 'running', $4, $5, $6, $7, NOW())
                             ON CONFLICT (id) DO UPDATE SET
                               status = EXCLUDED.status,
                               attempt = EXCLUDED.attempt,
                               max_attempts = EXCLUDED.max_attempts,
                               trace_id = EXCLUDED.trace_id,
                               updated_at = NOW()
                             WHERE background_task_mirrors.project_ref = EXCLUDED.project_ref
                               AND background_task_mirrors.attempt <= EXCLUDED.attempt",
                            &[
                                &task.id,
                                &task.project_ref,
                                &task.function_slug,
                                &user_uuid,
                                &task.attempt,
                                &task.max_attempts,
                                &task.trace_id,
                            ],
                        )
                        .await
                        .is_ok();
                }
            }
        }
        Ok(mirror_inserted)
    }

    pub(super) async fn cleanup_bg_mirror(&self, task: &ClaimedBgTask, project_db_name: &str) {
        if let Some(project_dsn) =
            replace_dsn_database_name(&self.cfg.database_url, project_db_name)
        {
            if let Ok(proj_client) = self.checkout_db(project_db_name, &project_dsn).await {
                let _ = proj_client
                    .execute(
                        "DELETE FROM public.background_task_mirrors
                         WHERE id = $1 AND project_ref = $2 AND attempt = $3",
                        &[&task.id, &task.project_ref, &task.attempt],
                    )
                    .await;
            }
        }
    }

    pub(super) async fn renew_bg_attempt_lease(
        &self,
        task: &ClaimedBgTask,
        lease_seconds: i32,
    ) -> Result<bool, String> {
        let mut tx_client = self.control_db.get().await?;
        let tx = tx_client.transaction().await.map_err(|e| e.to_string())?;
        let row = tx
            .query_opt(
                "SELECT status, cancel_requested_at IS NOT NULL
                 FROM public.project_tasks
                 WHERE id = $1 AND project_ref = $2 AND task_type = 'edge_function' AND attempt = $3
                 FOR UPDATE",
                &[&task.id, &task.project_ref, &task.attempt],
            )
            .await
            .map_err(|e| e.to_string())?;
        let Some(row) = row else {
            return Ok(false);
        };
        let status: String = row.get(0);
        let cancel_req: bool = row.get(1);
        if !matches!(status.as_str(), "leased" | "running") || cancel_req {
            return Ok(false);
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
            return Ok(false);
        }
        tx.execute(
            "UPDATE public.project_tasks
             SET lease_until = clock_timestamp() + ($2::int * INTERVAL '1 second'),
                 updated_at = clock_timestamp()
             WHERE id = $1",
            &[&task.id, &lease_seconds],
        )
        .await
        .map_err(|e| e.to_string())?;
        tx.commit().await.map_err(|e| e.to_string())?;
        Ok(true)
    }

    pub(super) async fn start_bg_attempt_row(
        &self,
        task: &ClaimedBgTask,
        lease_seconds: i32,
    ) -> Result<bool, String> {
        let mut tx_client = self.control_db.get().await?;
        let tx = tx_client.transaction().await.map_err(|e| e.to_string())?;
        let row = tx
            .query_opt(
                "SELECT status, cancel_requested_at IS NOT NULL
                 FROM public.project_tasks
                 WHERE id = $1 AND project_ref = $2 AND task_type = 'edge_function' AND attempt = $3
                 FOR UPDATE",
                &[&task.id, &task.project_ref, &task.attempt],
            )
            .await
            .map_err(|e| e.to_string())?;
        let Some(row) = row else {
            return Ok(false);
        };
        let status: String = row.get(0);
        let cancel_req: bool = row.get(1);
        if status != "leased" || cancel_req {
            return Ok(false);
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
            return Ok(false);
        }
        let local_reg = self.local_region();
        let inserted = match tx
            .execute(
                "INSERT INTO public.project_task_attempts (task_id, project_ref, attempt_no, status, worker_id, executed_region, started_at)
                 VALUES ($1, $2, $3, 'running', $4, $5, clock_timestamp())
                 ON CONFLICT (task_id, attempt_no) DO NOTHING",
                &[
                    &task.id,
                    &task.project_ref,
                    &task.attempt,
                    &self.cfg.worker_id,
                    &local_reg,
                ],
            )
            .await
        {
            Ok(n) => n,
            Err(e) if e.to_string().contains("executed_region") || e.to_string().contains("worker_id") => tx
                .execute(
                    "INSERT INTO public.project_task_attempts (task_id, project_ref, attempt_no, status, started_at)
                     VALUES ($1, $2, $3, 'running', clock_timestamp())
                     ON CONFLICT (task_id, attempt_no) DO NOTHING",
                    &[&task.id, &task.project_ref, &task.attempt],
                )
                .await
                .map_err(|err| err.to_string())?,
            Err(e) => return Err(e.to_string()),
        };
        if inserted != 1 {
            return Err("Background attempt already started".to_owned());
        }
        tx.execute(
            "UPDATE public.project_tasks
             SET status = 'running',
                 lease_until = clock_timestamp() + ($2::int * INTERVAL '1 second'),
                 started_at = COALESCE(started_at, clock_timestamp()),
                 updated_at = clock_timestamp()
             WHERE id = $1",
            &[&task.id, &lease_seconds],
        )
        .await
        .map_err(|e| e.to_string())?;
        tx.commit().await.map_err(|e| e.to_string())?;
        Ok(true)
    }
}

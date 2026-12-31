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

// Explicit casts pin PostgreSQL parameter types for INSERT ... SELECT: the
// untyped SELECT values otherwise conflict with varchar/uuid columns in
// PostgreSQL's type inference (SQLSTATE 42P08).
const OVERLAP_ENQUEUE_SQL: &str = "INSERT INTO public.scheduled_function_runs (
       project_ref, schedule_id, schedule_name, scheduled_for,
       status, attempt, max_attempts, next_attempt_at,
       trigger_source, timezone, misfire_delay_ms
     )
     SELECT $1::character varying, $2::uuid, $3::text, $4::timestamptz, 'pending', 0, $5::integer, NOW(), $6::character varying, $7::text, $8::integer
     WHERE (
       SELECT COUNT(*)
       FROM public.scheduled_function_runs
       WHERE project_ref = $1
         AND schedule_id = $2
         AND status IN ('pending', 'running', 'retry_scheduled')
     ) < $9::bigint
     ON CONFLICT (project_ref, schedule_id, scheduled_for) DO NOTHING
     RETURNING id";

impl AsyncSchedulerRuntime {
    pub(super) async fn run_scheduled_cron_loop(self: Arc<Self>) {
        let mut projection_backfilled = false;
        let mut ticker = tokio::time::interval(Duration::from_millis(self.cfg.cron_poll_ms));
        ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);

        while !self.stop_flag.load(Ordering::Relaxed) {
            ticker.tick().await;
            if self.stop_flag.load(Ordering::Relaxed) {
                break;
            }
            if let Ok(client) = self.control_db.get().await {
                if !projection_backfilled && self.backfill_scheduled_jobs(&client).await.is_ok() {
                    projection_backfilled = true;
                }
                let _ = self.tick_scheduled_functions(&client).await;
            }
        }
    }

    pub(super) async fn backfill_scheduled_jobs(&self, client: &Client) -> Result<(), String> {
        let rows = client
            .query(
                "SELECT ref, config FROM public.projects
                 WHERE deleted_at IS NULL
                   AND jsonb_typeof(config -> 'scheduled_functions') = 'array'",
                &[],
            )
            .await
            .map_err(|e| e.to_string())?;
        let now_ms = now_epoch_ms();
        for row in rows {
            let project_ref: String = row.get(0);
            let config: Value = row.get(1);
            let Some(arr) = config.get("scheduled_functions").and_then(Value::as_array) else {
                continue;
            };
            for sched in arr {
                let enabled = sched
                    .get("enabled")
                    .and_then(Value::as_bool)
                    .unwrap_or(false);
                if !enabled {
                    continue;
                }
                let Some(schedule_id) = sched.get("id").and_then(Value::as_str) else {
                    continue;
                };
                let schedule_name = sched
                    .get("name")
                    .and_then(Value::as_str)
                    .unwrap_or(schedule_id);
                let Some(slug) = sched.get("slug").and_then(Value::as_str) else {
                    continue;
                };
                let Some(cron_expr) = sched.get("cron").and_then(Value::as_str) else {
                    continue;
                };
                let tz = sched
                    .get("timezone")
                    .and_then(Value::as_str)
                    .unwrap_or("UTC");
                let Some(next_ms) = next_scheduled_function_run_at(cron_expr, now_ms, tz) else {
                    continue;
                };
                let method = sched
                    .get("method")
                    .and_then(Value::as_str)
                    .unwrap_or("POST");
                let misfire_policy = sched
                    .get("misfire_policy")
                    .and_then(Value::as_str)
                    .unwrap_or("fire_once");
                let grace_sec = sched
                    .get("misfire_grace_seconds")
                    .and_then(Value::as_i64)
                    .unwrap_or(300) as i32;
                let max_catch_up = sched
                    .get("max_catch_up")
                    .and_then(Value::as_i64)
                    .unwrap_or(1) as i32;
                let body_str = sched.get("body").map(Value::to_string);
                let headers_str = sched.get("headers").map(Value::to_string);
                let next_ts = ms_to_system_time(next_ms);

                let _ = client
                    .execute(
                        "INSERT INTO public.scheduled_jobs (
                           project_ref, schedule_id, schedule_name, kind, cron, timezone,
                           misfire_policy, misfire_grace_seconds, max_catch_up,
                           slug, method, body, headers, enabled, next_run_at, updated_at
                         ) VALUES (
                           $1, $2, $3, 'cron', $4, $5,
                           $6, $7, $8,
                           $9, $10, $11, $12::text::jsonb, TRUE, $13, NOW()
                         )
                         ON CONFLICT (project_ref, schedule_id) DO NOTHING",
                        &[
                            &project_ref,
                            &schedule_id,
                            &schedule_name,
                            &cron_expr,
                            &tz,
                            &misfire_policy,
                            &grace_sec,
                            &max_catch_up,
                            &slug,
                            &method,
                            &body_str,
                            &headers_str,
                            &next_ts,
                        ],
                    )
                    .await;
            }
        }
        Ok(())
    }

    pub(super) async fn tick_scheduled_functions(
        self: &Arc<Self>,
        client: &Client,
    ) -> Result<(), String> {
        let now_ms = now_epoch_ms();
        let now_ts = ms_to_system_time(now_ms);

        // 1. Reclaim expired run leases
        let _ = client
            .execute(
                "UPDATE public.scheduled_function_runs
                 SET status = CASE WHEN attempt >= max_attempts THEN 'dead_lettered' ELSE 'retry_scheduled' END,
                     next_attempt_at = CASE WHEN attempt >= max_attempts THEN next_attempt_at ELSE NOW() + INTERVAL '5 seconds' END,
                     finished_at = CASE WHEN attempt >= max_attempts THEN NOW() ELSE NULL END,
                     error = COALESCE(error, 'worker_lease_expired'),
                     error_class = COALESCE(error_class, 'lease_expired'),
                     locked_at = NULL,
                     locked_by = NULL,
                     lease_until = NULL,
                     updated_at = NOW()
                 WHERE status = 'running'
                   AND lease_until IS NOT NULL
                   AND lease_until <= $1",
                &[&now_ts],
            )
            .await;

        // 2. Claim due scheduled_jobs via FOR UPDATE SKIP LOCKED
        if let Ok(mut tx_client) = self.control_db.get().await {
            if let Ok(tx) = tx_client.transaction().await {
                let lease_until = ms_to_system_time(now_ms + 60_000);
                let local_region = self.local_region();
                let active_regions = self.active_worker_regions();
                let grace_ms =
                    i64::try_from(self.cfg.cron_region_affinity_grace_ms).unwrap_or(5_000);
                let due_rows = tx
                    .query(
                        "WITH candidates AS (
                           SELECT sj.project_ref, sj.schedule_id
                           FROM public.scheduled_jobs sj
                           LEFT JOIN public.projects p ON p.ref = sj.project_ref
                           CROSS JOIN LATERAL (
                             SELECT
                               NULLIF(NULLIF(LOWER(BTRIM(COALESCE(p.region, ''))), ''), 'local') AS pref_region,
                               LOWER(BTRIM(COALESCE(
                                 p.config->'background_tasks'->>'region_pinning',
                                 'soft'
                               ))) AS pinning_mode
                           ) eff
                           WHERE sj.enabled
                             AND sj.next_run_at <= $1
                             AND (sj.claim_lease_until IS NULL OR sj.claim_lease_until <= $1)
                             AND (
                               eff.pref_region IS NULL
                               OR ($4::text IS NOT NULL AND eff.pref_region = $4::text)
                               OR (
                                 eff.pinning_mode <> 'strict'
                                 AND (
                                   $4::text IS NULL
                                   OR NOT (eff.pref_region = ANY($5::text[]))
                                   OR sj.next_run_at <= $1 - ($6::bigint * INTERVAL '1 millisecond')
                                 )
                               )
                             )
                           ORDER BY
                             CASE
                               WHEN $4::text IS NOT NULL AND eff.pref_region = $4::text THEN 0
                               WHEN eff.pref_region IS NULL THEN 1
                               ELSE 2
                             END ASC,
                             sj.next_run_at ASC
                           LIMIT 100
                           FOR UPDATE OF sj SKIP LOCKED
                         )
                         UPDATE public.scheduled_jobs j
                         SET claim_lease_until = $2,
                             claimed_by = $3,
                             updated_at = NOW()
                         FROM candidates c
                         WHERE j.project_ref = c.project_ref
                           AND j.schedule_id = c.schedule_id
                           AND j.enabled
                         RETURNING j.project_ref, j.schedule_id, j.schedule_name,
                                   COALESCE(j.kind, 'cron'), j.cron, COALESCE(j.timezone, 'UTC'),
                                   COALESCE(j.misfire_policy, 'fire_once'),
                                   COALESCE(j.misfire_grace_seconds, 300),
                                   COALESCE(j.max_catch_up, 1),
                                   j.slug, j.next_run_at",
                        &[
                            &now_ts,
                            &lease_until,
                            &self.cfg.worker_id,
                            &local_region,
                            &active_regions,
                            &grace_ms,
                        ],
                    )
                    .await
                    .unwrap_or_default();
                let _ = tx.commit().await;

                for row in due_rows {
                    let project_ref: String = row.get(0);
                    let schedule_uuid: Uuid = row.get(1);
                    let schedule_id = schedule_uuid.to_string();
                    let schedule_name: String = row.get(2);
                    let kind: String = row.get(3);
                    let cron_expr: String = row.get(4);
                    let timezone: String = row.get(5);
                    let misfire_policy: String = row.get(6);
                    let grace_sec: i32 = row.get(7);
                    let max_catch_up: i32 = row.get(8);
                    let slug: Option<String> = row.get(9);
                    let due_at: SystemTime = row.get(10);
                    let due_at_ms = system_time_to_ms(due_at);

                    if kind == "once" {
                        let completed = client
                            .execute(
                                "UPDATE public.scheduled_jobs
                                 SET enabled = FALSE, completed_at = NOW(),
                                     claim_lease_until = NULL, claimed_by = NULL, updated_at = NOW()
                                 WHERE project_ref = $1 AND schedule_id = $2 AND kind = 'once' AND enabled",
                                &[&project_ref, &schedule_uuid],
                            )
                            .await
                            .unwrap_or(0);
                        if completed > 0 && slug.is_some() {
                            self.metrics
                                .cron_jobs_advanced
                                .fetch_add(1, Ordering::Relaxed);
                            let delay = (now_ms as i64 - due_at_ms as i64).max(0);
                            let _ = self
                                .enqueue_scheduled_run(
                                    &project_ref,
                                    &schedule_id,
                                    &schedule_name,
                                    due_at,
                                    3,
                                    "allow",
                                    "once",
                                    &timezone,
                                    Some(delay),
                                )
                                .await;
                        }
                        continue;
                    }

                    // Resolve schedule config from project
                    let proj_cfg = match self.lookup_project_status_and_db(&project_ref).await {
                        Ok(Some((_, _, _, cfg))) => cfg,
                        Ok(None) => {
                            let _ = client
                                .execute(
                                    "DELETE FROM public.scheduled_jobs WHERE project_ref = $1 AND schedule_id = $2",
                                    &[&project_ref, &schedule_uuid],
                                )
                                .await;
                            continue;
                        }
                        Err(_) => continue,
                    };
                    let sched_cfg = proj_cfg
                        .get("scheduled_functions")
                        .and_then(Value::as_array)
                        .and_then(|arr| {
                            arr.iter().find(|item| {
                                item.get("id").and_then(Value::as_str) == Some(schedule_id.as_str())
                            })
                        });
                    let Some(next_ms) =
                        next_scheduled_function_run_at(&cron_expr, now_ms, &timezone)
                    else {
                        let _ = client
                            .execute(
                                "DELETE FROM public.scheduled_jobs WHERE project_ref = $1 AND schedule_id = $2",
                                &[&project_ref, &schedule_uuid],
                            )
                            .await;
                        continue;
                    };
                    let next_ts = ms_to_system_time(next_ms);
                    let advanced = client
                        .execute(
                            "UPDATE public.scheduled_jobs
                             SET next_run_at = $3, claim_lease_until = NULL, claimed_by = NULL, updated_at = NOW()
                             WHERE project_ref = $1 AND schedule_id = $2 AND enabled AND next_run_at = $4",
                            &[&project_ref, &schedule_uuid, &next_ts, &due_at],
                        )
                        .await
                        .unwrap_or(0);
                    if advanced == 0 {
                        continue;
                    }
                    self.metrics
                        .cron_jobs_advanced
                        .fetch_add(1, Ordering::Relaxed);

                    let Some(sched_val) = sched_cfg else {
                        continue;
                    };
                    if !sched_val
                        .get("enabled")
                        .and_then(Value::as_bool)
                        .unwrap_or(false)
                    {
                        continue;
                    }
                    let max_attempts = sched_val
                        .get("max_attempts")
                        .and_then(Value::as_i64)
                        .map(|n| n.clamp(1, 10) as i32)
                        .unwrap_or(3);
                    let overlap_policy = sched_val
                        .get("overlap_policy")
                        .and_then(Value::as_str)
                        .unwrap_or("allow");

                    let misfire = resolve_misfire_occurrences(
                        due_at_ms,
                        now_ms,
                        &cron_expr,
                        &timezone,
                        &misfire_policy,
                        i64::from(grace_sec),
                        max_catch_up.max(1) as usize,
                    );
                    let misfire_delay_ms =
                        i32::try_from(misfire.misfire_delay_ms.max(0)).unwrap_or(i32::MAX);
                    for skipped_ms in misfire.skip {
                        let skipped_ts = ms_to_system_time(skipped_ms);
                        let reason = format!("misfire_skipped_after_{grace_sec}s");
                        if let Err(err) = client
                            .execute(
                                "INSERT INTO public.scheduled_function_runs (
                                   project_ref, schedule_id, schedule_name, scheduled_for,
                                   status, attempt, max_attempts, next_attempt_at,
                                   trigger_source, timezone, misfire_delay_ms, error, finished_at
                                 ) VALUES (
                                   $1, $2, $3, $4,
                                   'skipped', 0, 1, NOW(),
                                   'schedule', $5, $6, $7, NOW()
                                 )
                                 ON CONFLICT (project_ref, schedule_id, scheduled_for) DO NOTHING",
                                &[
                                    &project_ref,
                                    &schedule_uuid,
                                    &schedule_name,
                                    &skipped_ts,
                                    &timezone,
                                    &misfire_delay_ms,
                                    &reason,
                                ],
                            )
                            .await
                        {
                            warn!(
                                project = %project_ref,
                                schedule_id = %schedule_id,
                                error = %err,
                                "Failed to record skipped scheduled function run"
                            );
                        }
                    }
                    for occ_ms in misfire.enqueue {
                        if let Err(err) = self
                            .enqueue_scheduled_run(
                                &project_ref,
                                &schedule_id,
                                &schedule_name,
                                ms_to_system_time(occ_ms),
                                max_attempts,
                                overlap_policy,
                                "schedule",
                                &timezone,
                                Some(i64::from(misfire_delay_ms)),
                            )
                            .await
                        {
                            warn!(
                                project = %project_ref,
                                schedule_id = %schedule_id,
                                error = %err,
                                "Failed to enqueue scheduled function run"
                            );
                        }
                    }
                }
            }
        } else {
            // Fallback scan if scheduled_jobs table is absent
            let _ = self
                .fallback_scan_due_project_schedules(client, now_ms)
                .await;
        }

        // 3. Drain up to 10 due scheduled_function_runs
        for _ in 0..10 {
            let Some(claimed) = self.claim_one_scheduled_run().await else {
                break;
            };
            self.metrics
                .cron_runs_claimed
                .fetch_add(1, Ordering::Relaxed);
            let rt = self.clone();
            tokio::spawn(async move {
                rt.execute_claimed_scheduled_run(claimed).await;
            });
        }
        Ok(())
    }

    pub(super) async fn fallback_scan_due_project_schedules(
        &self,
        client: &Client,
        now_ms: u64,
    ) -> Result<(), String> {
        let minute_ts = ms_to_system_time((now_ms / 60_000) * 60_000);
        let rows = client
            .query(
                "SELECT ref, config FROM public.projects WHERE deleted_at IS NULL",
                &[],
            )
            .await
            .map_err(|e| e.to_string())?;
        for row in rows {
            let project_ref: String = row.get(0);
            let cfg: Value = row.get(1);
            let Some(arr) = cfg.get("scheduled_functions").and_then(Value::as_array) else {
                continue;
            };
            for sched in arr {
                if !sched
                    .get("enabled")
                    .and_then(Value::as_bool)
                    .unwrap_or(false)
                {
                    continue;
                }
                let (Some(id), Some(cron_expr)) = (
                    sched.get("id").and_then(Value::as_str),
                    sched.get("cron").and_then(Value::as_str),
                ) else {
                    continue;
                };
                let tz = sched
                    .get("timezone")
                    .and_then(Value::as_str)
                    .unwrap_or("UTC");
                let Some(parsed) = parse_cron(cron_expr) else {
                    continue;
                };
                if cron_matches_at(&parsed, now_ms, tz) {
                    let name = sched.get("name").and_then(Value::as_str).unwrap_or(id);
                    let max_attempts = sched
                        .get("max_attempts")
                        .and_then(Value::as_i64)
                        .unwrap_or(3) as i32;
                    let overlap = sched
                        .get("overlap_policy")
                        .and_then(Value::as_str)
                        .unwrap_or("allow");
                    let _ = self
                        .enqueue_scheduled_run(
                            &project_ref,
                            id,
                            name,
                            minute_ts,
                            max_attempts,
                            overlap,
                            "schedule",
                            tz,
                            None,
                        )
                        .await;
                }
            }
        }
        Ok(())
    }

    #[allow(clippy::too_many_arguments)]
    pub(super) async fn enqueue_scheduled_run(
        &self,
        project_ref: &str,
        schedule_id: &str,
        schedule_name: &str,
        scheduled_for: SystemTime,
        max_attempts: i32,
        overlap_policy: &str,
        trigger_source: &str,
        timezone: &str,
        misfire_delay_ms: Option<i64>,
    ) -> Result<(), String> {
        let Ok(schedule_uuid) = Uuid::parse_str(schedule_id) else {
            return Ok(());
        };
        let misfire_delay_ms =
            misfire_delay_ms.map(|delay| i32::try_from(delay.max(0)).unwrap_or(i32::MAX));
        let mut tx_client = self.control_db.get().await?;
        let tx = tx_client.transaction().await.map_err(|e| e.to_string())?;
        let inflight_limit: Option<i64> = match overlap_policy {
            "skip" => Some(1),
            "buffer_one" => Some(2),
            _ => None,
        };
        if let Some(limit) = inflight_limit {
            let lock_key = format!("scheduled-run:{project_ref}:{schedule_id}");
            tx.query("SELECT pg_advisory_xact_lock(hashtext($1))", &[&lock_key])
                .await
                .map_err(|e| e.to_string())?;
            let inserted = tx
                .query(
                    OVERLAP_ENQUEUE_SQL,
                    &[
                        &project_ref,
                        &schedule_uuid,
                        &schedule_name,
                        &scheduled_for,
                        &max_attempts,
                        &trigger_source,
                        &timezone,
                        &misfire_delay_ms,
                        &limit,
                    ],
                )
                .await
                .map_err(|e| e.to_string())?;
            if inserted.is_empty() {
                let exists = tx
                    .query_opt(
                        "SELECT 1 FROM public.scheduled_function_runs
                         WHERE project_ref = $1 AND schedule_id = $2 AND scheduled_for = $3",
                        &[&project_ref, &schedule_uuid, &scheduled_for],
                    )
                    .await
                    .map_err(|e| e.to_string())?
                    .is_some();
                if !exists {
                    let skip_reason = format!("overlap_skipped_({overlap_policy})");
                    tx.execute(
                        "INSERT INTO public.scheduled_function_runs (
                               project_ref, schedule_id, schedule_name, scheduled_for,
                               status, attempt, max_attempts, next_attempt_at,
                               trigger_source, timezone, misfire_delay_ms, error, finished_at
                             ) VALUES (
                               $1, $2, $3, $4, 'skipped', 0, $5, NOW(), $6, $7, $8, $9, NOW()
                             )
                             ON CONFLICT (project_ref, schedule_id, scheduled_for) DO NOTHING",
                        &[
                            &project_ref,
                            &schedule_uuid,
                            &schedule_name,
                            &scheduled_for,
                            &max_attempts,
                            &trigger_source,
                            &timezone,
                            &misfire_delay_ms,
                            &skip_reason,
                        ],
                    )
                    .await
                    .map_err(|e| e.to_string())?;
                }
            }
        } else {
            tx.execute(
                "INSERT INTO public.scheduled_function_runs (
                   project_ref, schedule_id, schedule_name, scheduled_for,
                   status, attempt, max_attempts, next_attempt_at,
                   trigger_source, timezone, misfire_delay_ms
                 ) VALUES (
                   $1, $2, $3, $4, 'pending', 0, $5, NOW(), $6, $7, $8
                 )
                 ON CONFLICT (project_ref, schedule_id, scheduled_for) DO NOTHING",
                &[
                    &project_ref,
                    &schedule_uuid,
                    &schedule_name,
                    &scheduled_for,
                    &max_attempts,
                    &trigger_source,
                    &timezone,
                    &misfire_delay_ms,
                ],
            )
            .await
            .map_err(|e| e.to_string())?;
        }
        tx.commit().await.map_err(|e| e.to_string())
    }
}

#[cfg(test)]
mod tests {
    use super::OVERLAP_ENQUEUE_SQL;

    #[test]
    fn overlap_enqueue_sql_pins_postgres_parameter_types() {
        for cast in [
            "$1::character varying",
            "$2::uuid",
            "$3::text",
            "$4::timestamptz",
            "$5::integer",
            "$6::character varying",
            "$7::text",
            "$8::integer",
            "$9::bigint",
        ] {
            assert!(
                OVERLAP_ENQUEUE_SQL.contains(cast),
                "overlap enqueue SQL must include explicit cast {cast}"
            );
        }
    }
}

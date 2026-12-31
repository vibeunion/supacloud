//! Host database & Realtime maintenance CLIs (`task-output-retention`, `migrate-task-output-journal`,
//! `reconcile-realtime-schema-privileges`, `reconcile-realtime-tenants`).
//!
//! Replaces `packages/management-api/scripts/{task-output-retention,migrate-task-output-journal,reconcile-realtime-schema-privileges,reconcile-realtime-tenants}.ts`
//! using 100% safe `#![forbid(unsafe_code)]` Rust.

use crate::control_plane_safety::{
    control_plane_database_fingerprint, inspect_control_plane_database_identity_pg,
};
use base64::Engine;
use hmac::{Hmac, Mac};
use regex::Regex;
use serde::Serialize;
use sha2::Sha256;
use std::collections::BTreeMap;
use std::sync::LazyLock;
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use supacloud_opsd::tokio_postgres::{self, NoTls};
use url::Url;

type HmacSha256 = Hmac<Sha256>;

const TASK_OUTPUT_JOURNAL_SQL: &str = include_str!("../../meta-db/sql/task-output-journal.sql");
const TASK_OUTPUT_GOVERNANCE_SQL: &str =
    include_str!("../../meta-db/sql/task-output-governance.sql");

static SHA256_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^[0-9a-f]{64}$").expect("sha256 regex"));

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TaskOutputRetentionArgs {
    pub mode: &'static str,
    pub limit: i32,
}

pub fn parse_task_output_retention_args(
    args: &[String],
) -> Result<TaskOutputRetentionArgs, String> {
    let mut mode: Option<&'static str> = None;
    let mut limit: i32 = 25;
    let mut idx = 0usize;
    while idx < args.len() {
        match args[idx].as_str() {
            "--inspect" => {
                if mode.replace("inspect").is_some() {
                    return Err("Conflicting task-output-retention modes".to_owned());
                }
                idx += 1;
            }
            "--dry-run" => {
                if mode.replace("dry-run").is_some() {
                    return Err("Conflicting task-output-retention modes".to_owned());
                }
                idx += 1;
            }
            "--apply" => {
                if mode.replace("apply").is_some() {
                    return Err("Conflicting task-output-retention modes".to_owned());
                }
                idx += 1;
            }
            "--limit" => {
                let raw = args
                    .get(idx + 1)
                    .ok_or_else(|| "Missing value for --limit".to_owned())?;
                let parsed: i32 = raw
                    .parse()
                    .map_err(|_| "Invalid --limit integer".to_owned())?;
                if !(1..=100).contains(&parsed) {
                    return Err("--limit must be between 1 and 100".to_owned());
                }
                limit = parsed;
                idx += 2;
            }
            other => return Err(format!("Unknown task-output-retention argument: {other}")),
        }
    }
    Ok(TaskOutputRetentionArgs {
        mode: mode.unwrap_or("dry-run"),
        limit,
    })
}

#[derive(Debug, Serialize)]
pub struct TaskOutputMaintenanceReport {
    pub schema_version: u8,
    pub mode: String,
    pub lock_acquired: Option<bool>,
    pub pruned_tasks: i32,
    pub eligible_tasks: Option<i32>,
    pub has_more: Option<bool>,
    pub oldest_eligible_at: Option<String>,
}

pub async fn run_task_output_retention_cli(args: &[String]) -> i32 {
    let run = async {
        let opts = parse_task_output_retention_args(args)?;
        let expected_fp = if opts.mode == "inspect" {
            None
        } else {
            let raw = std::env::var("SUPACLOUD_TASK_OUTPUT_CONTROL_FINGERPRINT")
                .map_err(|_| "SUPACLOUD_TASK_OUTPUT_CONTROL_FINGERPRINT is required".to_owned())?;
            let trimmed = raw.trim().to_owned();
            if !SHA256_RE.is_match(&trimmed) {
                return Err("Invalid SUPACLOUD_TASK_OUTPUT_CONTROL_FINGERPRINT".to_owned());
            }
            Some(trimmed)
        };
        let dsn = std::env::var("DATABASE_URL")
            .map_err(|_| "DATABASE_URL is required".to_owned())?;
        let (mut client, conn) = tokio_postgres::connect(&dsn, NoTls)
            .await
            .map_err(|_| "connect failed".to_owned())?;
        tokio::spawn(async move {
            let _ = conn.await;
        });

        if opts.mode == "inspect" {
            let id = inspect_control_plane_database_identity_pg(&client).await?;
            let fp = control_plane_database_fingerprint(&id);
            println!(
                "{}",
                serde_json::to_string(&serde_json::json!({
                    "schema_version": 1,
                    "mode": "inspect",
                    "database_name": id.database_name,
                    "fingerprint": fp,
                }))
                .unwrap()
            );
            return Ok(());
        }

        let tx = client.transaction().await.map_err(|_| "tx failed".to_owned())?;
        tx.batch_execute("SET LOCAL lock_timeout = '2s'; SET LOCAL statement_timeout = '20s';")
            .await
            .map_err(|_| "timeout setup failed".to_owned())?;

        let id_row = tx
            .query_one(
                "SELECT (pg_control_system()).system_identifier::text AS system_identifier,
                        database.oid::text AS database_oid,
                        database.datname::text AS database_name,
                        pg_get_userbyid(database.datdba)::text AS database_owner
                 FROM pg_database AS database
                 WHERE database.datname = current_database()",
                &[],
            )
            .await
            .map_err(|_| "identity query failed".to_owned())?;
        let actual_fp = control_plane_database_fingerprint(
            &crate::control_plane_safety::ControlPlaneDatabaseIdentity {
                system_identifier: id_row.get("system_identifier"),
                database_oid: id_row.get("database_oid"),
                database_name: id_row.get("database_name"),
                database_owner: id_row.get("database_owner"),
            },
        );
        if Some(actual_fp.as_str()) != expected_fp.as_deref() {
            return Err("Task output maintenance database identity mismatch".to_owned());
        }

        let ready_row = tx
            .query_one(
                "SELECT to_regclass('public.projects') IS NOT NULL
                    AND to_regclass('public.project_tasks') IS NOT NULL
                    AND to_regclass('public.project_task_output_quotas') IS NOT NULL AS ready",
                &[],
            )
            .await
            .map_err(|_| "readiness query failed".to_owned())?;
        let ready: bool = ready_row.get("ready");
        if !ready {
            return Err("Task output governance migration is required".to_owned());
        }

        let mut report = TaskOutputMaintenanceReport {
            schema_version: 1,
            mode: opts.mode.to_owned(),
            lock_acquired: None,
            pruned_tasks: 0,
            eligible_tasks: None,
            has_more: None,
            oldest_eligible_at: None,
        };

        if opts.mode == "apply" {
            let lock_row = tx
                .query_one(
                    "SELECT pg_try_advisory_xact_lock(hashtextextended('supacloud.task-output-retention.v1', 0)) AS acquired",
                    &[],
                )
                .await
                .map_err(|_| "advisory lock failed".to_owned())?;
            let acquired: bool = lock_row.get("acquired");
            report.lock_acquired = Some(acquired);
            if !acquired {
                tx.commit().await.map_err(|_| "commit failed".to_owned())?;
                println!("{}", serde_json::to_string(&report).unwrap());
                return Ok(());
            }
            let pruned_row = tx
                .query_one(
                    "SELECT public.supacloud_prune_task_output(clock_timestamp() - interval '7 days', $1::integer) AS count",
                    &[&opts.limit],
                )
                .await
                .map_err(|_| "prune failed".to_owned())?;
            let pruned: i32 = pruned_row.get("count");
            if pruned < 0 || pruned > opts.limit {
                return Err("Invalid retention receipt".to_owned());
            }
            report.pruned_tasks = pruned;
        }

        let limit_plus_one = (opts.limit + 1) as i64;
        let rows = tx
            .query(
                "SELECT to_char(task.completed_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS completed_iso
                 FROM public.project_tasks AS task
                 JOIN public.project_task_output_streams AS stream ON stream.task_id = task.id
                 WHERE task.status IN ('succeeded', 'failed', 'dead_lettered', 'cancelled')
                   AND task.completed_at < clock_timestamp() - interval '7 days'
                   AND stream.retained_after < stream.last_sequence
                 ORDER BY task.completed_at, task.id
                 LIMIT $1",
                &[&limit_plus_one],
            )
            .await
            .map_err(|_| "backlog query failed".to_owned())?;

        report.eligible_tasks = Some((rows.len() as i32).min(opts.limit));
        report.has_more = Some((rows.len() as i32) > opts.limit);
        report.oldest_eligible_at = rows
            .first()
            .and_then(|r| r.get::<_, Option<String>>("completed_iso"));

        tx.commit().await.map_err(|_| "commit failed".to_owned())?;
        println!("{}", serde_json::to_string(&report).unwrap());
        Ok(())
    }
    .await;

    match run {
        Ok(()) => 0,
        Err(_) => {
            eprintln!("{{\"schema_version\":1,\"code\":\"TASK_OUTPUT_RETENTION_FAILED\"}}");
            1
        }
    }
}

pub async fn run_migrate_task_output_journal_cli(args: &[String]) -> i32 {
    if !args.iter().any(|a| a == "--apply") {
        eprintln!(
            "Usage: supacloud-platformd migrate-task-output-journal --apply (control-plane DATABASE_URL only)"
        );
        return 2;
    }
    let res = async {
        let dsn = std::env::var("DATABASE_URL")
            .map_err(|_| "DATABASE_URL is required".to_owned())?;
        let (mut client, conn) = tokio_postgres::connect(&dsn, NoTls)
            .await
            .map_err(|e| e.to_string())?;
        tokio::spawn(async move {
            let _ = conn.await;
        });
        let tx = client.transaction().await.map_err(|e| e.to_string())?;
        tx.batch_execute(
            "SET LOCAL lock_timeout = '5s';
             SET LOCAL statement_timeout = '60s';
             SELECT pg_advisory_xact_lock(hashtextextended('supacloud.task-output-journal.v1', 0));",
        )
        .await
        .map_err(|e| e.to_string())?;
        let row = tx
            .query_one(
                "SELECT to_regclass('public.project_tasks') IS NOT NULL
                    AND to_regclass('public.projects') IS NOT NULL AS ready",
                &[],
            )
            .await
            .map_err(|e| e.to_string())?;
        if !row.get::<_, bool>("ready") {
            return Err(
                "Initialize the control-plane schema before enabling task output".to_owned(),
            );
        }
        tx.batch_execute(TASK_OUTPUT_JOURNAL_SQL)
            .await
            .map_err(|e| e.to_string())?;
        tx.batch_execute(TASK_OUTPUT_GOVERNANCE_SQL)
            .await
            .map_err(|e| e.to_string())?;
        tx.commit().await.map_err(|e| e.to_string())?;
        Ok::<(), String>(())
    }
    .await;

    match res {
        Ok(()) => {
            println!(
                "Optional task output journal and shared project quotas enabled; configure retention before production use."
            );
            0
        }
        Err(err) => {
            eprintln!("Task output migration failed {err}");
            1
        }
    }
}

fn replace_url_db_name(dsn: &str, db_name: &str) -> Result<String, String> {
    let mut parsed = Url::parse(dsn).map_err(|e| e.to_string())?;
    parsed.set_path(&format!("/{db_name}"));
    Ok(parsed.into())
}

pub async fn run_reconcile_realtime_schema_privileges_cli() -> Result<(), String> {
    let dsn = std::env::var("DATABASE_URL").map_err(|_| "DATABASE_URL is required".to_owned())?;
    let (client, conn) = tokio_postgres::connect(&dsn, NoTls)
        .await
        .map_err(|e| e.to_string())?;
    tokio::spawn(async move {
        let _ = conn.await;
    });

    let rows = client
        .query(
            "SELECT ref, db_name, db_user
             FROM projects
             WHERE status IS NULL OR status <> 'deleted'
             ORDER BY ref",
            &[],
        )
        .await
        .map_err(|e| e.to_string())?;

    let mut failures = Vec::new();
    for row in rows {
        let project_ref: String = row.get("ref");
        let db_name = row
            .get::<_, Option<String>>("db_name")
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| format!("supa_{project_ref}"));
        let role_name = row
            .get::<_, Option<String>>("db_user")
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| format!("role_{project_ref}"));

        let exists_row = client
            .query_one(
                "SELECT EXISTS (SELECT 1 FROM pg_database WHERE datname = $1) AS exists",
                &[&db_name],
            )
            .await
            .map_err(|e| e.to_string())?;
        if !exists_row.get::<_, bool>("exists") {
            continue;
        }

        let escaped_role = role_name.replace('"', "\"\"");
        let sql_script = format!(
            "CREATE SCHEMA IF NOT EXISTS realtime AUTHORIZATION supabase_admin;
             GRANT USAGE, CREATE ON SCHEMA realtime TO \"{escaped_role}\";
             GRANT ALL PRIVILEGES ON ALL TABLES IN SCHEMA realtime TO \"{escaped_role}\";
             GRANT ALL PRIVILEGES ON ALL SEQUENCES IN SCHEMA realtime TO \"{escaped_role}\";
             GRANT ALL PRIVILEGES ON ALL ROUTINES IN SCHEMA realtime TO \"{escaped_role}\";
             ALTER DEFAULT PRIVILEGES FOR ROLE supabase_admin IN SCHEMA realtime GRANT ALL PRIVILEGES ON TABLES TO \"{escaped_role}\";
             ALTER DEFAULT PRIVILEGES FOR ROLE supabase_admin IN SCHEMA realtime GRANT ALL PRIVILEGES ON SEQUENCES TO \"{escaped_role}\";
             ALTER DEFAULT PRIVILEGES FOR ROLE supabase_admin IN SCHEMA realtime GRANT ALL PRIVILEGES ON ROUTINES TO \"{escaped_role}\";
             DO $$
             BEGIN
               IF NOT EXISTS (SELECT 1 FROM pg_publication WHERE pubname = 'supabase_realtime') THEN
                 CREATE PUBLICATION supabase_realtime;
               END IF;
               IF to_regclass('public.tasks') IS NOT NULL THEN
                 ALTER TABLE public.tasks REPLICA IDENTITY FULL;
                 IF NOT EXISTS (
                   SELECT 1 FROM pg_publication_tables
                   WHERE pubname = 'supabase_realtime' AND schemaname = 'public' AND tablename = 'tasks'
                 ) THEN
                   ALTER PUBLICATION supabase_realtime ADD TABLE public.tasks;
                 END IF;
               END IF;
             EXCEPTION WHEN OTHERS THEN NULL;
             END $$;"
        );

        let tenant_dsn = replace_url_db_name(&dsn, &db_name)?;
        // 直接用 tokio-postgres 执行：不再 spawn `psql`，DSN（含密码）不会出现在进程命令行/`ps` 中，
        // 也不再依赖宿主机安装 psql 客户端。simple-query 协议的 batch_execute 与 `psql -c` 语义一致。
        let tenant_result = async {
            let (tenant_client, tenant_conn) = tokio_postgres::connect(&tenant_dsn, NoTls)
                .await
                .map_err(|e| e.to_string())?;
            tokio::spawn(async move {
                let _ = tenant_conn.await;
            });
            tenant_client
                .batch_execute(&sql_script)
                .await
                .map_err(|e| e.to_string())
        }
        .await;
        if let Err(error) = tenant_result {
            failures.push(serde_json::json!({
                "ref": project_ref,
                "error": error.trim(),
            }));
        }
    }

    if !failures.is_empty() {
        return Err(
            serde_json::to_string_pretty(&serde_json::json!({ "failures": failures })).unwrap(),
        );
    }
    Ok(())
}

fn sign_realtime_admin_jwt(secret: &str) -> String {
    let engine = base64::engine::general_purpose::URL_SAFE_NO_PAD;
    let header = engine.encode(r#"{"alg":"HS256","typ":"JWT"}"#);
    let now = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs();
    let payload = engine.encode(
        serde_json::to_vec(&serde_json::json!({
            "iss": "supabase",
            "role": "supabase_admin",
            "iat": now,
            "exp": now + 3600,
        }))
        .unwrap(),
    );
    let signing_input = format!("{header}.{payload}");
    let mut mac = HmacSha256::new_from_slice(secret.as_bytes()).expect("HMAC key");
    mac.update(signing_input.as_bytes());
    let sig = engine.encode(mac.finalize().into_bytes());
    format!("{signing_input}.{sig}")
}

pub async fn run_reconcile_realtime_tenants_cli() -> Result<(), String> {
    let dsn = std::env::var("DATABASE_URL").map_err(|_| "DATABASE_URL is required".to_owned())?;
    let default_rt = format!("{}://127.0.0.1:4000", "http");
    let realtime_url = std::env::var("REALTIME_ADMIN_URL")
        .unwrap_or(default_rt)
        .trim_end_matches('/')
        .to_owned();
    let control_token = std::env::var("REALTIME_CONTROL_TOKEN")
        .ok()
        .map(|s| s.trim().to_owned())
        .filter(|s| !s.is_empty());
    let secret = std::env::var("REALTIME_API_SECRET")
        .or_else(|_| std::env::var("JWT_SECRET"))
        .ok()
        .map(|s| s.trim().to_owned())
        .filter(|s| !s.is_empty());
    let token = if let Some(ctrl) = control_token {
        ctrl
    } else if let Some(ref sec) = secret {
        sign_realtime_admin_jwt(sec)
    } else {
        return Err(
            "REALTIME_CONTROL_TOKEN (or REALTIME_API_SECRET / JWT_SECRET) is required".to_owned(),
        );
    };
    let enc_key = std::env::var("SECRETS_ENCRYPTION_KEY")
        .ok()
        .map(|s| s.trim().to_owned())
        .filter(|s| s.len() >= 32);
    let prev_enc_key = supacloud_runtime_core::security::previous_secrets_encryption_key_from_env();

    let (client, conn) = tokio_postgres::connect(&dsn, NoTls)
        .await
        .map_err(|e| e.to_string())?;
    tokio::spawn(async move {
        let _ = conn.await;
    });

    let rows = client
        .query(
            "SELECT ref, db_name, db_user,
                    db_password, db_password_encrypted,
                    jwt_secret, jwt_secret_encrypted,
                    publishable_key, secret_key_hash, anon_key_hash, service_role_key_hash,
                    COALESCE(config, '{}'::jsonb) AS config
             FROM projects
             WHERE deleted_at IS NULL AND (status IS NULL OR status <> 'deleted')
             ORDER BY ref",
            &[],
        )
        .await
        .map_err(|e| e.to_string())?;

    let pg_host = std::env::var("PG_HOST").unwrap_or_else(|_| "127.0.0.1".to_owned());
    let pg_port = std::env::var("PG_PORT").unwrap_or_else(|_| "5432".to_owned());
    let tenants_dir = std::env::var_os("TENANT_CONFIG_DIR")
        .or_else(|| std::env::var_os("SUPACLOUD_TENANTS_DIR"))
        .map(std::path::PathBuf::from)
        .unwrap_or_else(|| std::path::PathBuf::from("/etc/supabase/tenants"));
    let http = reqwest::Client::builder()
        .timeout(Duration::from_secs(10))
        .build()
        .map_err(|e| e.to_string())?;

    let decrypt_col = |enc_opt: Option<String>| -> Option<String> {
        let raw = enc_opt.filter(|s| !s.trim().is_empty())?;
        let key = enc_key.as_deref()?;
        supacloud_runtime_core::security::decrypt_secret_envelope_v2_only(
            raw.trim(),
            key,
            prev_enc_key.as_deref(),
            None,
        )
        .ok()
        .filter(|s| !s.is_empty())
    };

    for row in rows {
        let project_ref: String = row.get("ref");
        let tenant_env =
            supacloud_fs_authority::tenant_env::read_tenant_env(&tenants_dir, &project_ref)
                .unwrap_or_default();
        let db_name = row
            .get::<_, Option<String>>("db_name")
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| format!("supa_{project_ref}"));
        let db_user = row
            .get::<_, Option<String>>("db_user")
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| format!("role_{project_ref}"));
        let db_password = decrypt_col(row.get::<_, Option<String>>("db_password_encrypted"))
            .or_else(|| {
                row.get::<_, Option<String>>("db_password")
                    .filter(|s| !s.is_empty())
            })
            .or_else(|| {
                tenant_env
                    .get("DB_PASSWORD")
                    .or_else(|| tenant_env.get("PGPASSWORD"))
                    .map(|s| s.trim().to_owned())
                    .filter(|s| !s.is_empty())
            });
        let Some(db_password) = db_password else {
            continue;
        };
        let jwt_secret = decrypt_col(row.get::<_, Option<String>>("jwt_secret_encrypted"))
            .or_else(|| {
                row.get::<_, Option<String>>("jwt_secret")
                    .filter(|s| !s.is_empty())
            })
            .or_else(|| {
                tenant_env
                    .get("JWT_SECRET")
                    .map(|s| s.trim().to_owned())
                    .filter(|s| !s.is_empty())
            });
        let Some(jwt_secret) = jwt_secret else {
            continue;
        };
        let publishable_key = row
            .get::<_, Option<String>>("publishable_key")
            .filter(|s| !s.trim().is_empty())
            .or_else(|| {
                tenant_env
                    .get("SUPABASE_PUBLISHABLE_KEY")
                    .map(|s| s.trim().to_owned())
                    .filter(|s| !s.is_empty())
            });
        let secret_key_hash = row
            .get::<_, Option<String>>("secret_key_hash")
            .filter(|s| !s.trim().is_empty());
        let anon_key_hash = row
            .get::<_, Option<String>>("anon_key_hash")
            .filter(|s| !s.trim().is_empty());
        let service_role_key_hash = row
            .get::<_, Option<String>>("service_role_key_hash")
            .filter(|s| !s.trim().is_empty());
        let config: serde_json::Value = row.get("config");
        let legacy_enabled = if tenant_env.contains_key("SUPACLOUD_LEGACY_API_KEYS_ENABLED") {
            supacloud_fs_authority::tenant_env::legacy_api_keys_enabled(&tenant_env)
        } else {
            config
                .get("legacy_api_keys_enabled")
                .and_then(serde_json::Value::as_bool)
                .unwrap_or(true)
        };

        let slot_name = format!(
            "supabase_realtime_replication_slot_{}",
            project_ref.replace('-', "_")
        );
        let domains = collect_realtime_tenant_domains(&config, &tenant_env);
        let body = serde_json::json!({
            "tenant": {
                "name": project_ref,
                "external_id": project_ref,
                "jwt_secret": jwt_secret,
                "publishable_key": publishable_key,
                "secret_key_hash": secret_key_hash,
                "anon_key_hash": anon_key_hash,
                "service_role_key_hash": service_role_key_hash,
                "legacy_api_keys_enabled": legacy_enabled,
                "domains": domains,
                "extensions": [{
                    "type": "postgres_cdc_rls",
                    "settings": {
                        "db_name": db_name,
                        "db_host": pg_host,
                        "db_user": db_user,
                        "db_password": db_password,
                        "db_port": pg_port,
                        "region": "us-east-1",
                        "poll_interval_ms": 100,
                        "poll_max_record_bytes": 1048576,
                        "slot_name": slot_name,
                    }
                }]
            }
        });
        let resp = http
            .put(format!("{realtime_url}/api/tenants/{project_ref}"))
            .bearer_auth(&token)
            .json(&body)
            .send()
            .await
            .map_err(|e| e.to_string())?;
        if !resp.status().is_success() {
            return Err(format!(
                "Failed to reconcile Realtime tenant {project_ref}: HTTP {}",
                resp.status()
            ));
        }
    }
    Ok(())
}

fn normalize_realtime_tenant_domain(raw: &str) -> Option<String> {
    let first = raw.split(',').next().unwrap_or(raw).trim();
    if first.is_empty() {
        return None;
    }
    let without_scheme = first
        .strip_prefix("https://")
        .or_else(|| first.strip_prefix("http://"))
        .unwrap_or(first);
    let authority = without_scheme
        .split('/')
        .next()
        .unwrap_or(without_scheme)
        .trim();
    let host = authority
        .strip_prefix('[')
        .and_then(|s| s.split_once(']').map(|(ip, _)| ip))
        .unwrap_or_else(|| authority.split(':').next().unwrap_or(authority))
        .trim()
        .trim_end_matches('.')
        .to_ascii_lowercase();
    if host.is_empty() {
        return None;
    }
    Some(host)
}

fn collect_realtime_tenant_domains(
    config: &serde_json::Value,
    tenant_env: &BTreeMap<String, String>,
) -> Vec<String> {
    let mut domains = Vec::new();
    let mut push = |raw: &str| {
        for item in raw.split(',') {
            if let Some(host) = normalize_realtime_tenant_domain(item) {
                if !domains.contains(&host) {
                    domains.push(host);
                }
            }
        }
    };
    for key in [
        "custom_hostname",
        "custom_domain",
        "api_domain",
        "auth_domain",
        "studio_domain",
    ] {
        if let Some(value) = config.get(key).and_then(serde_json::Value::as_str) {
            push(value);
        }
    }
    for key in ["api_domains", "additional_api_domains"] {
        if let Some(items) = config.get(key).and_then(serde_json::Value::as_array) {
            for value in items.iter().filter_map(serde_json::Value::as_str) {
                push(value);
            }
        }
    }
    for key in [
        "SUPABASE_URL",
        "SUPACLOUD_PROJECT_API_HOST",
        "API_EXTERNAL_URL",
        "SUPABASE_PUBLIC_URL",
        "SUPACLOUD_API_DOMAINS",
    ] {
        if let Some(value) = tenant_env.get(key) {
            push(value);
        }
    }
    domains
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn collects_realtime_tenant_domains_from_config_and_env() {
        let config = serde_json::json!({
            "custom_hostname": "https://SAPI.Example.Top/",
            "api_domain": "api.example.top",
            "api_domains": ["extra.example.top", "sapi.example.top"]
        });
        let mut tenant_env = BTreeMap::new();
        tenant_env.insert(
            "SUPABASE_URL".to_owned(),
            "https://nocr-api.xai.xigu.team".to_owned(),
        );
        tenant_env.insert(
            "SUPACLOUD_PROJECT_API_HOST".to_owned(),
            "host.example.top:443".to_owned(),
        );
        assert_eq!(
            collect_realtime_tenant_domains(&config, &tenant_env),
            vec![
                "sapi.example.top",
                "api.example.top",
                "extra.example.top",
                "nocr-api.xai.xigu.team",
                "host.example.top",
            ]
        );
    }

    #[test]
    fn parses_retention_options_and_signs_hs256_admin_jwt() {
        let def = parse_task_output_retention_args(&[]).unwrap();
        assert_eq!(def.mode, "dry-run");
        assert_eq!(def.limit, 25);

        let app = parse_task_output_retention_args(&[
            "--apply".to_owned(),
            "--limit".to_owned(),
            "50".to_owned(),
        ])
        .unwrap();
        assert_eq!(app.mode, "apply");
        assert_eq!(app.limit, 50);

        assert!(
            parse_task_output_retention_args(&["--apply".to_owned(), "--dry-run".to_owned()])
                .is_err()
        );
        assert!(
            parse_task_output_retention_args(&["--limit".to_owned(), "200".to_owned()]).is_err()
        );

        let jwt = sign_realtime_admin_jwt("unit-test-secret");
        assert_eq!(jwt.split('.').count(), 3);
    }
}

//! Embedded Native PostgreSQL 18/19 Unix-Domain-Socket supervisor, core schema bootstrap,
//! SHA-256 immutable forward migration ledger, and `complete` / `db check` RLS reconciliation.

use crate::embedded_runtime::sha256_hex;
use deadpool_postgres::{Config as PoolConfig, Pool, Runtime};
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::time::{Duration, Instant};
use tokio_postgres::NoTls;

#[cfg(unix)]
use std::os::unix::fs::PermissionsExt;

const TUNED_POSTGRES_CONF: &str = "\n\
# SupaCloud Standalone memory-lean single-node PostgreSQL settings\n\
listen_addresses = ''\n\
shared_buffers = 16MB\n\
dynamic_shared_memory_type = posix\n\
max_connections = 32\n\
wal_level = minimal\n\
max_wal_senders = 0\n\
max_replication_slots = 0\n\
logging_collector = off\n";

pub const CORE_BOOTSTRAP_SQL: &str = r#"
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    CREATE ROLE anon NOLOGIN NOINHERIT;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
    CREATE ROLE authenticated NOLOGIN NOINHERIT;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
    CREATE ROLE service_role NOLOGIN NOINHERIT BYPASSRLS;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'supabase_admin') THEN
    CREATE ROLE supabase_admin LOGIN SUPERUSER;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'supabase_auth_admin') THEN
    CREATE ROLE supabase_auth_admin LOGIN NOINHERIT CREATEROLE;
  END IF;
END $$;

GRANT anon, authenticated, service_role TO CURRENT_USER;
GRANT USAGE ON SCHEMA public TO anon, authenticated, service_role;

CREATE SCHEMA IF NOT EXISTS extensions;
GRANT USAGE ON SCHEMA extensions TO anon, authenticated, service_role;
CREATE EXTENSION IF NOT EXISTS pgcrypto;

CREATE SCHEMA IF NOT EXISTS _supacloud;
CREATE TABLE IF NOT EXISTS _supacloud.schema_migrations (
  version TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  sha256 TEXT NOT NULL,
  applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE SCHEMA IF NOT EXISTS auth;
GRANT USAGE ON SCHEMA auth TO anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION auth.jwt() RETURNS jsonb
LANGUAGE sql STABLE AS $$
  SELECT COALESCE(
    NULLIF(current_setting('request.jwt.claims', true), ''),
    NULLIF(current_setting('request.jwt.claim', true), ''),
    '{}'
  )::jsonb
$$;

CREATE OR REPLACE FUNCTION auth.role() RETURNS text
LANGUAGE sql STABLE AS $$
  SELECT COALESCE(
    NULLIF(auth.jwt() ->> 'role', ''),
    NULLIF(current_setting('role', true), ''),
    'anon'
  )
$$;

CREATE OR REPLACE FUNCTION auth.uid() RETURNS uuid
LANGUAGE sql STABLE AS $$
  SELECT NULLIF(auth.jwt() ->> 'sub', '')::uuid
$$;

CREATE TABLE IF NOT EXISTS auth.users (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  email TEXT UNIQUE,
  encrypted_password TEXT NOT NULL DEFAULT '',
  email_confirmed_at TIMESTAMPTZ,
  raw_app_meta_data JSONB NOT NULL DEFAULT '{}'::jsonb,
  raw_user_meta_data JSONB NOT NULL DEFAULT '{}'::jsonb,
  role TEXT NOT NULL DEFAULT 'authenticated',
  aud TEXT NOT NULL DEFAULT 'authenticated',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
GRANT SELECT ON TABLE auth.users TO service_role;

CREATE SCHEMA IF NOT EXISTS storage;
GRANT USAGE ON SCHEMA storage TO anon, authenticated, service_role;

CREATE TABLE IF NOT EXISTS storage.buckets (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL UNIQUE,
  owner UUID,
  public BOOLEAN NOT NULL DEFAULT false,
  file_size_limit BIGINT,
  allowed_mime_types TEXT[],
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS storage.objects (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  bucket_id TEXT NOT NULL REFERENCES storage.buckets(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  owner UUID,
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
  version TEXT NOT NULL DEFAULT '1',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (bucket_id, name)
);
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE storage.buckets TO anon, authenticated, service_role;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE storage.objects TO anon, authenticated, service_role;

CREATE SCHEMA IF NOT EXISTS realtime;
GRANT USAGE ON SCHEMA realtime TO anon, authenticated, service_role;
CREATE TABLE IF NOT EXISTS realtime.messages (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  topic TEXT NOT NULL,
  extension TEXT NOT NULL DEFAULT 'broadcast',
  payload JSONB,
  private BOOLEAN NOT NULL DEFAULT false,
  inserted_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
ALTER TABLE realtime.messages ENABLE ROW LEVEL SECURITY;
GRANT SELECT, INSERT ON TABLE realtime.messages TO anon, authenticated, service_role;
"#;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct DiscoveredMigration {
    pub version: String,
    pub name: String,
    pub path: PathBuf,
    pub sql: String,
    pub sha256: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct MigrationRunReport {
    pub applied_now: Vec<String>,
    pub total_applied: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RlsCompletionReport {
    pub ok: bool,
    pub done: bool,
    pub skipped_is_done: bool,
    pub rls_checks: String,
    pub checked_tables: Vec<String>,
    pub unguarded_tables: Vec<String>,
}

pub struct ManagedPostgresHandle {
    pub dsn: String,
    pub pool: Pool,
    pub is_embedded: bool,
    child: Option<Child>,
    socket_dir: Option<PathBuf>,
}

impl ManagedPostgresHandle {
    pub fn shutdown(&mut self) {
        if let Some(mut child) = self.child.take() {
            #[cfg(unix)]
            {
                if let Ok(pid) = i32::try_from(child.id()) {
                    if let Some(raw_pid) = rustix::process::Pid::from_raw(pid) {
                        let _ =
                            rustix::process::kill_process(raw_pid, rustix::process::Signal::INT);
                    }
                }
            }
            let deadline = Instant::now() + Duration::from_secs(5);
            loop {
                if let Ok(Some(_)) = child.try_wait() {
                    break;
                }
                if Instant::now() >= deadline {
                    let _ = child.kill();
                    let _ = child.wait();
                    break;
                }
                std::thread::sleep(Duration::from_millis(50));
            }
        }
        if let Some(dir) = self.socket_dir.take() {
            let _ = fs::remove_dir_all(dir);
        }
    }
}

impl Drop for ManagedPostgresHandle {
    fn drop(&mut self) {
        self.shutdown();
    }
}

pub fn discover_postgres_install_dir(
    embedded_pg_dir: Option<&Path>,
    explicit_pg_dir: Option<&Path>,
    cache_dir: &Path,
) -> Option<PathBuf> {
    let mut candidates: Vec<PathBuf> = Vec::new();
    if let Some(d) = explicit_pg_dir {
        candidates.push(d.to_path_buf());
    }
    if let Ok(env_dir) = std::env::var("SUPACLOUD_POSTGRES_DIR")
        .or_else(|_| std::env::var("SUPACLOUD_LITE_POSTGRES_DIR"))
    {
        if !env_dir.trim().is_empty() {
            candidates.push(PathBuf::from(env_dir.trim()));
        }
    }
    if let Some(d) = embedded_pg_dir {
        candidates.push(d.to_path_buf());
    }

    // Check cached Theseus PostgreSQL directories under ~/.cache/supacloud or ~/.cache/supacloud-lite.
    for cache_root in [
        cache_dir.to_path_buf(),
        cache_dir
            .parent()
            .map(|p| p.join("supacloud-lite"))
            .unwrap_or_default(),
    ] {
        if let Ok(entries) = fs::read_dir(&cache_root) {
            let mut dirs: Vec<PathBuf> = entries
                .flatten()
                .map(|e| e.path())
                .filter(|p| {
                    p.file_name()
                        .and_then(|n| n.to_str())
                        .is_some_and(|n| n.starts_with("postgresql-"))
                })
                .collect();
            dirs.sort();
            dirs.reverse();
            candidates.extend(dirs);
        }
    }

    candidates.extend([
        PathBuf::from("/opt/homebrew/opt/postgresql@18"),
        PathBuf::from("/opt/homebrew/opt/postgresql@19"),
        PathBuf::from("/opt/homebrew/opt/postgresql"),
        PathBuf::from("/usr/local/opt/postgresql@18"),
        PathBuf::from("/usr/local/opt/postgresql"),
        PathBuf::from("/usr/lib/postgresql/18"),
        PathBuf::from("/usr/lib/postgresql/17"),
    ]);

    if let Ok(path_var) = std::env::var("PATH") {
        for entry in std::env::split_paths(&path_var) {
            if entry.join("postgres").is_file() && entry.join("initdb").is_file() {
                if let Some(parent) = entry.parent() {
                    candidates.push(parent.to_path_buf());
                }
            }
        }
    }

    candidates.into_iter().find(|dir| {
        dir.join("bin").join("postgres").is_file() && dir.join("bin").join("initdb").is_file()
    })
}

fn clean_stale_postmaster_pid(data_dir: &Path) {
    let pid_file = data_dir.join("postmaster.pid");
    let Ok(raw) = fs::read_to_string(&pid_file) else {
        return;
    };
    let Some(pid_num) = raw
        .lines()
        .next()
        .and_then(|l| l.trim().parse::<i32>().ok())
        .filter(|&p| p > 0)
    else {
        let _ = fs::remove_file(&pid_file);
        return;
    };
    #[cfg(unix)]
    {
        if let Some(pid) = rustix::process::Pid::from_raw(pid_num) {
            if rustix::process::test_kill_process(pid).is_err() {
                let _ = fs::remove_file(&pid_file);
            }
        }
    }
}

pub async fn start_or_connect_postgres(
    external_db_url: Option<&str>,
    data_dir: &Path,
    embedded_pg_dir: Option<&Path>,
    explicit_pg_dir: Option<&Path>,
    cache_dir: &Path,
) -> Result<ManagedPostgresHandle, String> {
    if let Some(dsn) = external_db_url.filter(|s| !s.trim().is_empty()) {
        let mut cfg = PoolConfig::new();
        cfg.url = Some(dsn.to_owned());
        let pool = cfg
            .create_pool(Some(Runtime::Tokio1), NoTls)
            .map_err(|e| format!("failed to build PostgreSQL pool: {e}"))?;
        let client = pool
            .get()
            .await
            .map_err(|e| format!("failed to connect to PostgreSQL ({dsn}): {e}"))?;
        client
            .batch_execute(CORE_BOOTSTRAP_SQL)
            .await
            .map_err(|e| format!("PostgreSQL core bootstrap failed: {e}"))?;
        return Ok(ManagedPostgresHandle {
            dsn: dsn.to_owned(),
            pool,
            is_embedded: false,
            child: None,
            socket_dir: None,
        });
    }

    let pg_install = discover_postgres_install_dir(embedded_pg_dir, explicit_pg_dir, cache_dir)
        .ok_or_else(|| {
            "No embedded or local PostgreSQL installation found (provide --db-url, --postgres-dir, install postgresql@18, or use a fat single-file build packed with --postgres-dir)".to_owned()
        })?;
    let initdb_bin = pg_install.join("bin").join("initdb");
    let postgres_bin = pg_install.join("bin").join("postgres");

    if !data_dir.join("PG_VERSION").is_file() {
        fs::create_dir_all(data_dir).map_err(|e| e.to_string())?;
        #[cfg(unix)]
        {
            let _ = fs::set_permissions(data_dir, fs::Permissions::from_mode(0o700));
        }
        let out = Command::new(&initdb_bin)
            .args([
                "-U",
                "postgres",
                "-A",
                "trust",
                "-E",
                "UTF8",
                "--no-locale",
                "-D",
            ])
            .arg(data_dir)
            .output()
            .map_err(|e| format!("failed to execute initdb: {e}"))?;
        if !out.status.success() {
            return Err(format!(
                "initdb failed: {}",
                String::from_utf8_lossy(&out.stderr).trim()
            ));
        }
        let conf_path = data_dir.join("postgresql.conf");
        let existing_conf = fs::read_to_string(&conf_path).unwrap_or_default();
        fs::write(&conf_path, format!("{existing_conf}{TUNED_POSTGRES_CONF}"))
            .map_err(|e| e.to_string())?;
    }

    clean_stale_postmaster_pid(data_dir);

    let socket_dir = std::env::temp_dir().join(format!(
        "sc-pg-{}",
        &uuid::Uuid::new_v4().simple().to_string()[..12]
    ));
    fs::create_dir_all(&socket_dir).map_err(|e| e.to_string())?;
    #[cfg(unix)]
    {
        fs::set_permissions(&socket_dir, fs::Permissions::from_mode(0o700))
            .map_err(|e| e.to_string())?;
    }

    let mut child = Command::new(&postgres_bin)
        .arg("-D")
        .arg(data_dir)
        .arg("-k")
        .arg(&socket_dir)
        .args([
            "-c",
            "listen_addresses=",
            "-c",
            "timezone=UTC",
            "-c",
            "wal_level=minimal",
            "-c",
            "max_wal_senders=0",
            "-c",
            "max_replication_slots=0",
        ])
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|e| format!("failed to spawn embedded postgres: {e}"))?;

    let dsn = format!(
        "host={} user=postgres dbname=postgres",
        socket_dir.display()
    );
    let mut cfg = PoolConfig::new();
    cfg.url = Some(dsn.clone());
    let pool = cfg
        .create_pool(Some(Runtime::Tokio1), NoTls)
        .map_err(|e| format!("failed to build UDS pool: {e}"))?;

    let deadline = Instant::now() + Duration::from_secs(20);
    loop {
        if let Ok(Some(status)) = child.try_wait() {
            let _ = fs::remove_dir_all(&socket_dir);
            return Err(format!(
                "embedded postgres exited early with status {status}"
            ));
        }
        if let Ok(client) = pool.get().await {
            if client.simple_query("SELECT 1").await.is_ok() {
                client
                    .batch_execute(CORE_BOOTSTRAP_SQL)
                    .await
                    .map_err(|e| format!("PostgreSQL core bootstrap failed: {e}"))?;
                return Ok(ManagedPostgresHandle {
                    dsn,
                    pool,
                    is_embedded: true,
                    child: Some(child),
                    socket_dir: Some(socket_dir),
                });
            }
        }
        if Instant::now() >= deadline {
            let _ = child.kill();
            let _ = fs::remove_dir_all(&socket_dir);
            return Err("timed out waiting for embedded PostgreSQL UDS readiness".to_owned());
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
}

/// Discovers forward migrations supporting both `123_name.sql` and `123_name/migration.sql`.
pub fn discover_migrations(migrations_dir: &Path) -> Result<Vec<DiscoveredMigration>, String> {
    if !migrations_dir.exists() {
        return Ok(Vec::new());
    }
    let entries = fs::read_dir(migrations_dir).map_err(|e| e.to_string())?;
    let mut by_version: BTreeMap<String, DiscoveredMigration> = BTreeMap::new();

    for entry in entries {
        let entry = entry.map_err(|e| e.to_string())?;
        let path = entry.path();
        let meta = fs::symlink_metadata(&path).map_err(|e| e.to_string())?;
        if meta.file_type().is_symlink() {
            return Err(format!(
                "symlinked migration '{}' is forbidden",
                path.display()
            ));
        }
        let file_name = entry.file_name().to_string_lossy().into_owned();
        if file_name.starts_with('.') {
            continue;
        }

        let (stem, sql_path) = if meta.is_file() && file_name.ends_with(".sql") {
            (file_name.trim_end_matches(".sql").to_owned(), path)
        } else if meta.is_dir() {
            let nested = path.join("migration.sql");
            if !nested.is_file() {
                return Err(format!(
                    "migration folder '{}' is missing migration.sql",
                    path.display()
                ));
            }
            (file_name, nested)
        } else {
            continue;
        };

        let (version, name) = match stem.split_once('_') {
            Some((v, n)) if !v.is_empty() && v.chars().all(|c| c.is_ascii_digit()) => {
                (v.to_owned(), n.to_owned())
            }
            _ if stem.chars().all(|c| c.is_ascii_digit()) => (stem.clone(), stem),
            _ => continue,
        };

        if by_version.contains_key(&version) {
            return Err(format!("duplicate migration version '{version}'"));
        }

        let sql = fs::read_to_string(&sql_path).map_err(|e| e.to_string())?;
        let sha256 = sha256_hex(sql.as_bytes());
        by_version.insert(
            version.clone(),
            DiscoveredMigration {
                version,
                name,
                path: sql_path,
                sql,
                sha256,
            },
        );
    }

    Ok(by_version.into_values().collect())
}

pub async fn apply_forward_migrations(
    pool: &Pool,
    migrations_dir: &Path,
) -> Result<MigrationRunReport, String> {
    let migrations = discover_migrations(migrations_dir)?;
    let mut client = pool.get().await.map_err(|e| e.to_string())?;
    let rows = client
        .query(
            "SELECT version, sha256 FROM _supacloud.schema_migrations ORDER BY version",
            &[],
        )
        .await
        .map_err(|e| e.to_string())?;

    let mut recorded: BTreeMap<String, String> = BTreeMap::new();
    for row in rows {
        recorded.insert(row.get(0), row.get(1));
    }

    // Verify immutability of all applied migrations BEFORE running any pending migration.
    for mig in &migrations {
        if let Some(expected_sha) = recorded.get(&mig.version) {
            if !expected_sha.eq_ignore_ascii_case(&mig.sha256) {
                return Err(format!(
                    "applied migration '{}' ({}) checksum changed (expected {}, got {}); author a new forward migration instead",
                    mig.version, mig.name, expected_sha, mig.sha256
                ));
            }
        }
    }

    let mut applied_now = Vec::new();
    for mig in &migrations {
        if recorded.contains_key(&mig.version) {
            continue;
        }
        let tx = client.transaction().await.map_err(|e| e.to_string())?;
        tx.batch_execute(&mig.sql)
            .await
            .map_err(|e| format!("migration '{}_{}' failed: {e}", mig.version, mig.name))?;
        tx.execute(
            "INSERT INTO _supacloud.schema_migrations (version, name, sha256) VALUES ($1, $2, $3)",
            &[&mig.version, &mig.name, &mig.sha256],
        )
        .await
        .map_err(|e| e.to_string())?;
        tx.commit().await.map_err(|e| e.to_string())?;
        applied_now.push(format!("{}_{}", mig.version, mig.name));
    }

    let _ = client
        .batch_execute("NOTIFY pgrst, 'reload schema'; NOTIFY supacloud_schema_reload;")
        .await;

    Ok(MigrationRunReport {
        total_applied: recorded.len() + applied_now.len(),
        applied_now,
    })
}

pub async fn check_rls_completion(
    pool: &Pool,
    module_file: Option<&Path>,
) -> Result<RlsCompletionReport, String> {
    if let Some(mf) = module_file {
        if !mf.is_file() {
            return Ok(RlsCompletionReport {
                ok: false,
                done: false,
                skipped_is_done: false,
                rls_checks: "skipped".to_owned(),
                checked_tables: Vec::new(),
                unguarded_tables: Vec::new(),
            });
        }
    }

    let client = pool.get().await.map_err(|e| e.to_string())?;
    let rows = client
        .query(
            "SELECT n.nspname, c.relname, c.relrowsecurity
             FROM pg_class c
             JOIN pg_namespace n ON n.oid = c.relnamespace
             WHERE c.relkind = 'r'
               AND n.nspname = 'public'
               AND c.relname NOT LIKE 'schema_migrations%'
             ORDER BY c.relname",
            &[],
        )
        .await
        .map_err(|e| e.to_string())?;

    if rows.is_empty() {
        return Ok(RlsCompletionReport {
            ok: false,
            done: false,
            skipped_is_done: false,
            rls_checks: "skipped".to_owned(),
            checked_tables: Vec::new(),
            unguarded_tables: Vec::new(),
        });
    }

    let mut checked = Vec::new();
    let mut unguarded = Vec::new();
    for row in rows {
        let schema: String = row.get(0);
        let table: String = row.get(1);
        let rls_enabled: bool = row.get(2);
        let fq = format!("{schema}.{table}");
        checked.push(fq.clone());
        if !rls_enabled {
            unguarded.push(fq);
        }
    }

    let ok = unguarded.is_empty();
    Ok(RlsCompletionReport {
        ok,
        done: ok,
        skipped_is_done: false,
        rls_checks: if ok { "passed" } else { "failed" }.to_owned(),
        checked_tables: checked,
        unguarded_tables: unguarded,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn discovers_flat_and_folder_migrations_and_rejects_duplicate_versions() {
        let tmp = tempfile::tempdir().unwrap();
        let migs = tmp.path().join("migrations");
        fs::create_dir_all(migs.join("002_items")).unwrap();
        fs::write(migs.join("001_init.sql"), "CREATE TABLE t1(id int);").unwrap();
        fs::write(
            migs.join("002_items/migration.sql"),
            "CREATE TABLE t2(id int);",
        )
        .unwrap();

        let list = discover_migrations(&migs).unwrap();
        assert_eq!(list.len(), 2);
        assert_eq!(list[0].version, "001");
        assert_eq!(list[1].version, "002");

        fs::write(migs.join("002_dup.sql"), "SELECT 1;").unwrap();
        assert!(discover_migrations(&migs).is_err());
    }
}

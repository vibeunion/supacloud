//! Idempotent PostgreSQL SQL module bootstrapper for `supacloud-standalone`:
//! - Full 14+ function pure-SQL `pgmq` fallback (upgrades existing `.supacloud/pgdata` in place
//!   when the native `pgmq` C extension is absent)
//! - Exact mainline `crates/meta-db/sql/sql-modules/pgmq-public.sql` contract plus `set_vt` and
//!   `service_role` queue management RPCs (`create_queue`, `purge_queue`, `drop_queue`,
//!   `list_queues`, `metrics`)
//! - Optional mainline SQL modules (`auth-jwt-helpers`, `postrust-request-context`,
//!   `storage-path-helpers`, `commands-public`, `artifacts-public`, `search-public`,
//!   `workflows-public`)
//! - In-database `pg_cron` compatibility layer (`cron.job`, `cron.job_run_details`,
//!   `cron.schedule`, `cron.unschedule`, `cron.alter_job`)

use deadpool_postgres::Client;

pub const MAINLINE_PGMQ_PUBLIC_SQL: &str =
    include_str!("../../meta-db/sql/sql-modules/pgmq-public.sql");
const MAINLINE_AUTH_JWT_HELPERS_SQL: &str =
    include_str!("../../meta-db/sql/sql-modules/auth-jwt-helpers.sql");
const MAINLINE_POSTRUST_CTX_SQL: &str =
    include_str!("../../meta-db/sql/sql-modules/postrust-request-context.sql");
const MAINLINE_STORAGE_HELPERS_SQL: &str =
    include_str!("../../meta-db/sql/sql-modules/storage-path-helpers.sql");
const MAINLINE_COMMANDS_PUBLIC_SQL: &str =
    include_str!("../../meta-db/sql/sql-modules/commands-public.sql");
const MAINLINE_ARTIFACTS_PUBLIC_SQL: &str =
    include_str!("../../meta-db/sql/sql-modules/artifacts-public.sql");
const MAINLINE_SEARCH_PUBLIC_SQL: &str =
    include_str!("../../meta-db/sql/sql-modules/search-public.sql");
const MAINLINE_WORKFLOWS_PUBLIC_SQL: &str =
    include_str!("../../meta-db/sql/sql-modules/workflows-public.sql");

/// Upgrades `pgmq` pure-SQL fallback in place with full 14+ function parity whenever
/// the native `pgmq` C extension is not installed.
const PGMQ_FULL_FALLBACK_SQL: &str = r#"
DO $pgmq_full_upgrade$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'pgmq') THEN
    RETURN;
  END IF;

  IF EXISTS (SELECT 1 FROM pg_available_extensions WHERE name = 'pgmq') THEN
    BEGIN
      CREATE EXTENSION IF NOT EXISTS pgmq;
      RETURN;
    EXCEPTION WHEN OTHERS THEN
      NULL;
    END;
  END IF;

  CREATE SCHEMA IF NOT EXISTS pgmq;
  REVOKE ALL ON SCHEMA pgmq FROM PUBLIC, anon, authenticated;
  GRANT USAGE ON SCHEMA pgmq TO service_role;

  CREATE TABLE IF NOT EXISTS pgmq.meta (
    queue_name TEXT PRIMARY KEY,
    physical_name TEXT NOT NULL UNIQUE,
    is_partitioned BOOLEAN NOT NULL DEFAULT false,
    is_unlogged BOOLEAN NOT NULL DEFAULT false,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
  );

  IF NOT EXISTS (
    SELECT 1 FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace
    WHERE t.typname = 'message_record' AND n.nspname = 'pgmq'
  ) THEN
    CREATE TYPE pgmq.message_record AS (
      msg_id BIGINT,
      read_ct INTEGER,
      enqueued_at TIMESTAMPTZ,
      vt TIMESTAMPTZ,
      message JSONB
    );
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace
    WHERE t.typname = 'metrics_result' AND n.nspname = 'pgmq'
  ) THEN
    CREATE TYPE pgmq.metrics_result AS (
      queue_name TEXT,
      queue_length BIGINT,
      newest_msg_age_sec INTEGER,
      oldest_msg_age_sec INTEGER,
      total_messages BIGINT,
      scrape_time TIMESTAMPTZ
    );
  END IF;

  CREATE OR REPLACE FUNCTION pgmq._normalize_queue_name(queue_name TEXT)
  RETURNS TEXT LANGUAGE plpgsql IMMUTABLE SET search_path = pgmq, pg_catalog, public AS $fn$
  DECLARE normalized TEXT := lower(btrim(queue_name));
  BEGIN
    IF normalized IS NULL OR normalized !~ '^[a-z0-9][a-z0-9_-]{0,127}$' THEN
      RAISE EXCEPTION 'invalid pgmq queue name: %', queue_name USING ERRCODE = '22023';
    END IF;
    RETURN normalized;
  END $fn$;

  CREATE OR REPLACE FUNCTION pgmq._physical_queue_name(queue_name TEXT)
  RETURNS TEXT LANGUAGE sql IMMUTABLE SET search_path = pgmq, pg_catalog, public AS $fn$
    SELECT CASE WHEN length(normalized) <= 61 THEN normalized
      ELSE left(normalized, 28) || '_' || md5(normalized) END
    FROM (SELECT pgmq._normalize_queue_name(queue_name) AS normalized) names;
  $fn$;

  CREATE OR REPLACE FUNCTION pgmq._resolve_queue(queue_name TEXT)
  RETURNS TEXT LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pgmq, pg_catalog, public AS $fn$
  DECLARE normalized TEXT := pgmq._normalize_queue_name(queue_name); physical TEXT;
  BEGIN
    SELECT physical_name INTO physical FROM pgmq.meta WHERE pgmq.meta.queue_name = normalized;
    IF physical IS NULL THEN
      RAISE EXCEPTION 'queue "%" does not exist', normalized USING ERRCODE = '42P01';
    END IF;
    RETURN physical;
  END $fn$;

  CREATE OR REPLACE FUNCTION pgmq.create(queue_name TEXT)
  RETURNS VOID LANGUAGE plpgsql SECURITY DEFINER SET search_path = pgmq, pg_catalog, public AS $fn$
  DECLARE normalized TEXT := pgmq._normalize_queue_name(queue_name); physical TEXT := pgmq._physical_queue_name(queue_name);
  BEGIN
    INSERT INTO pgmq.meta (queue_name, physical_name) VALUES (normalized, physical) ON CONFLICT DO NOTHING;
    SELECT physical_name INTO physical FROM pgmq.meta WHERE pgmq.meta.queue_name = normalized;
    EXECUTE format('CREATE TABLE IF NOT EXISTS pgmq.%I (
      msg_id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
      read_ct INTEGER NOT NULL DEFAULT 0,
      enqueued_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      vt TIMESTAMPTZ NOT NULL DEFAULT now(),
      message JSONB)', 'q_' || physical);
    EXECUTE format('CREATE TABLE IF NOT EXISTS pgmq.%I (
      msg_id BIGINT PRIMARY KEY,
      read_ct INTEGER NOT NULL DEFAULT 0,
      enqueued_at TIMESTAMPTZ NOT NULL,
      archived_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      vt TIMESTAMPTZ,
      message JSONB)', 'a_' || physical);
  END $fn$;

  CREATE OR REPLACE FUNCTION pgmq.create_non_partitioned(queue_name TEXT)
  RETURNS VOID LANGUAGE sql SECURITY DEFINER SET search_path = pgmq, pg_catalog, public AS $fn$
    SELECT pgmq.create(queue_name);
  $fn$;

  CREATE OR REPLACE FUNCTION pgmq.create_unlogged(queue_name TEXT)
  RETURNS VOID LANGUAGE plpgsql SECURITY DEFINER SET search_path = pgmq, pg_catalog, public AS $fn$
  BEGIN
    PERFORM pgmq.create(queue_name);
    UPDATE pgmq.meta SET is_unlogged = true WHERE pgmq.meta.queue_name = pgmq._normalize_queue_name(queue_name);
  END $fn$;

  CREATE OR REPLACE FUNCTION pgmq.send(queue_name TEXT, msg JSONB, delay INTEGER DEFAULT 0)
  RETURNS BIGINT LANGUAGE plpgsql SECURITY DEFINER SET search_path = pgmq, pg_catalog, public AS $fn$
  DECLARE id BIGINT; physical TEXT := pgmq._resolve_queue(queue_name);
  BEGIN
    EXECUTE format('INSERT INTO pgmq.%I (vt, message) VALUES (now() + make_interval(secs => $1), $2) RETURNING msg_id', 'q_' || physical)
      INTO id USING delay, msg;
    RETURN id;
  END $fn$;

  CREATE OR REPLACE FUNCTION pgmq.send_batch(queue_name TEXT, msgs JSONB[], delay INTEGER DEFAULT 0)
  RETURNS SETOF BIGINT LANGUAGE plpgsql SECURITY DEFINER SET search_path = pgmq, pg_catalog, public AS $fn$
  DECLARE queue_message JSONB;
  BEGIN
    PERFORM pgmq._resolve_queue(queue_name);
    FOREACH queue_message IN ARRAY msgs LOOP
      RETURN NEXT pgmq.send(queue_name, queue_message, delay);
    END LOOP;
  END $fn$;

  CREATE OR REPLACE FUNCTION pgmq.read(queue_name TEXT, vt INTEGER, qty INTEGER)
  RETURNS SETOF pgmq.message_record LANGUAGE plpgsql SECURITY DEFINER SET search_path = pgmq, pg_catalog, public AS $fn$
  DECLARE physical TEXT := pgmq._resolve_queue(queue_name);
  BEGIN
    RETURN QUERY EXECUTE format($q$
      WITH cte AS (
        SELECT msg_id FROM pgmq.%I WHERE vt <= now() ORDER BY msg_id LIMIT $1 FOR UPDATE SKIP LOCKED
      )
      UPDATE pgmq.%I m SET vt = now() + make_interval(secs => $2), read_ct = read_ct + 1
      FROM cte WHERE m.msg_id = cte.msg_id
      RETURNING m.msg_id, m.read_ct, m.enqueued_at, m.vt, m.message
    $q$, 'q_' || physical, 'q_' || physical) USING qty, vt;
  END $fn$;

  CREATE OR REPLACE FUNCTION pgmq.read_with_poll(
    queue_name TEXT, vt INTEGER, qty INTEGER, max_poll_seconds INTEGER DEFAULT 5, poll_interval_ms INTEGER DEFAULT 100
  )
  RETURNS SETOF pgmq.message_record LANGUAGE plpgsql SECURITY DEFINER SET search_path = pgmq, pg_catalog, public AS $fn$
  DECLARE
    deadline TIMESTAMPTZ := clock_timestamp() + make_interval(secs => GREATEST(0, max_poll_seconds));
    got BOOLEAN := false;
    rec pgmq.message_record;
  BEGIN
    LOOP
      got := false;
      FOR rec IN SELECT * FROM pgmq.read(queue_name, vt, qty) LOOP
        got := true;
        RETURN NEXT rec;
      END LOOP;
      IF got OR clock_timestamp() >= deadline THEN
        RETURN;
      END IF;
      PERFORM pg_sleep(LEAST(1.0, GREATEST(0.01, poll_interval_ms / 1000.0)));
    END LOOP;
  END $fn$;

  CREATE OR REPLACE FUNCTION pgmq.pop(queue_name TEXT)
  RETURNS SETOF pgmq.message_record LANGUAGE plpgsql SECURITY DEFINER SET search_path = pgmq, pg_catalog, public AS $fn$
  DECLARE physical TEXT := pgmq._resolve_queue(queue_name);
  BEGIN
    RETURN QUERY EXECUTE format($q$
      WITH cte AS (SELECT msg_id FROM pgmq.%I WHERE vt <= now() ORDER BY msg_id LIMIT 1 FOR UPDATE SKIP LOCKED)
      DELETE FROM pgmq.%I m USING cte WHERE m.msg_id = cte.msg_id
      RETURNING m.msg_id, m.read_ct, m.enqueued_at, m.vt, m.message
    $q$, 'q_' || physical, 'q_' || physical);
  END $fn$;

  CREATE OR REPLACE FUNCTION pgmq.set_vt(queue_name TEXT, msg_id BIGINT, vt_offset INTEGER)
  RETURNS SETOF pgmq.message_record LANGUAGE plpgsql SECURITY DEFINER SET search_path = pgmq, pg_catalog, public AS $fn$
  DECLARE physical TEXT := pgmq._resolve_queue(queue_name);
  BEGIN
    RETURN QUERY EXECUTE format($q$
      UPDATE pgmq.%I m SET vt = now() + make_interval(secs => $1)
      WHERE m.msg_id = $2
      RETURNING m.msg_id, m.read_ct, m.enqueued_at, m.vt, m.message
    $q$, 'q_' || physical) USING vt_offset, msg_id;
  END $fn$;

  CREATE OR REPLACE FUNCTION pgmq.delete(queue_name TEXT, msg_id BIGINT)
  RETURNS BOOLEAN LANGUAGE plpgsql SECURITY DEFINER SET search_path = pgmq, pg_catalog, public AS $fn$
  DECLARE n INTEGER; physical TEXT := pgmq._resolve_queue(queue_name);
  BEGIN
    EXECUTE format('DELETE FROM pgmq.%I WHERE msg_id = $1', 'q_' || physical) USING msg_id;
    GET DIAGNOSTICS n = ROW_COUNT;
    RETURN n > 0;
  END $fn$;

  CREATE OR REPLACE FUNCTION pgmq.archive(queue_name TEXT, msg_id BIGINT)
  RETURNS BOOLEAN LANGUAGE plpgsql SECURITY DEFINER SET search_path = pgmq, pg_catalog, public AS $fn$
  DECLARE n INTEGER; physical TEXT := pgmq._resolve_queue(queue_name);
  BEGIN
    EXECUTE format($q$
      WITH del AS (DELETE FROM pgmq.%I WHERE msg_id = $1 RETURNING *)
      INSERT INTO pgmq.%I (msg_id, read_ct, enqueued_at, vt, message)
      SELECT msg_id, read_ct, enqueued_at, vt, message FROM del
    $q$, 'q_' || physical, 'a_' || physical) USING msg_id;
    GET DIAGNOSTICS n = ROW_COUNT;
    RETURN n > 0;
  END $fn$;

  CREATE OR REPLACE FUNCTION pgmq.drop_queue(queue_name TEXT)
  RETURNS BOOLEAN LANGUAGE plpgsql SECURITY DEFINER SET search_path = pgmq, pg_catalog, public AS $fn$
  DECLARE normalized TEXT := pgmq._normalize_queue_name(queue_name); physical TEXT;
  BEGIN
    SELECT physical_name INTO physical FROM pgmq.meta WHERE pgmq.meta.queue_name = normalized;
    IF physical IS NULL THEN RETURN false; END IF;
    EXECUTE format('DROP TABLE IF EXISTS pgmq.%I', 'q_' || physical);
    EXECUTE format('DROP TABLE IF EXISTS pgmq.%I', 'a_' || physical);
    DELETE FROM pgmq.meta WHERE pgmq.meta.queue_name = normalized;
    RETURN true;
  END $fn$;

  CREATE OR REPLACE FUNCTION pgmq.purge_queue(queue_name TEXT)
  RETURNS BIGINT LANGUAGE plpgsql SECURITY DEFINER SET search_path = pgmq, pg_catalog, public AS $fn$
  DECLARE n BIGINT; physical TEXT := pgmq._resolve_queue(queue_name);
  BEGIN
    EXECUTE format('DELETE FROM pgmq.%I', 'q_' || physical);
    GET DIAGNOSTICS n = ROW_COUNT;
    RETURN n;
  END $fn$;

  CREATE OR REPLACE FUNCTION pgmq.list_queues()
  RETURNS TABLE(queue_name TEXT, is_partitioned BOOLEAN, is_unlogged BOOLEAN, created_at TIMESTAMPTZ)
  LANGUAGE sql SECURITY DEFINER SET search_path = pgmq, pg_catalog, public AS $fn$
    SELECT queue_name, is_partitioned, is_unlogged, created_at FROM pgmq.meta ORDER BY created_at ASC;
  $fn$;

  CREATE OR REPLACE FUNCTION pgmq.metrics(queue_name TEXT)
  RETURNS SETOF pgmq.metrics_result
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pgmq, pg_catalog, public AS $fn$
  DECLARE
    normalized TEXT := pgmq._normalize_queue_name(queue_name);
    physical TEXT := pgmq._resolve_queue(queue_name);
    qlen BIGINT := 0;
    newest_age INTEGER;
    oldest_age INTEGER;
    alen BIGINT := 0;
  BEGIN
    EXECUTE format('SELECT count(*)::bigint, EXTRACT(EPOCH FROM (now() - max(enqueued_at)))::integer, EXTRACT(EPOCH FROM (now() - min(enqueued_at)))::integer FROM pgmq.%I', 'q_' || physical)
      INTO qlen, newest_age, oldest_age;
    EXECUTE format('SELECT count(*)::bigint FROM pgmq.%I', 'a_' || physical)
      INTO alen;
    RETURN QUERY SELECT normalized, COALESCE(qlen, 0), newest_age, oldest_age, COALESCE(qlen, 0) + COALESCE(alen, 0), now();
  END $fn$;

  CREATE OR REPLACE FUNCTION pgmq.metrics_all()
  RETURNS SETOF pgmq.metrics_result
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pgmq, pg_catalog, public AS $fn$
  DECLARE q TEXT;
  BEGIN
    FOR q IN SELECT m.queue_name FROM pgmq.meta m ORDER BY m.created_at ASC LOOP
      RETURN QUERY SELECT * FROM pgmq.metrics(q);
    END LOOP;
  END $fn$;

  REVOKE ALL ON ALL FUNCTIONS IN SCHEMA pgmq FROM PUBLIC, anon, authenticated;
  GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA pgmq TO service_role;
END
$pgmq_full_upgrade$;
"#;

/// Extensions atop `pgmq-public.sql`: `set_vt` (public) and `service_role` queue management RPCs.
const PGMQ_PUBLIC_EXT_SQL: &str = r#"
CREATE OR REPLACE FUNCTION pgmq_public.set_vt(queue_name text, message_id bigint, vt integer)
RETURNS TABLE (
  msg_id text, read_ct integer, enqueued_at timestamptz,
  last_read_at timestamptz, vt timestamptz, message jsonb, headers jsonb
)
LANGUAGE sql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT receipt.msg_id::text, receipt.read_ct, receipt.enqueued_at,
    (to_jsonb(receipt)->>'last_read_at')::timestamptz, receipt.vt,
    receipt.message, to_jsonb(receipt)->'headers'
  FROM pgmq.set_vt(
    pgmq_public.require_public_queue(queue_name),
    pgmq_public.require_message_id(message_id),
    pgmq_public.require_seconds(vt)
  ) AS receipt;
$$;

CREATE OR REPLACE FUNCTION pgmq_public.create_queue(queue_name text)
RETURNS boolean
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  PERFORM pgmq.create(pgmq_public.require_public_queue(queue_name));
  RETURN true;
END;
$$;

CREATE OR REPLACE FUNCTION pgmq_public.purge_queue(queue_name text)
RETURNS bigint
LANGUAGE sql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $$ SELECT pgmq.purge_queue(pgmq_public.require_public_queue(queue_name)); $$;

CREATE OR REPLACE FUNCTION pgmq_public.drop_queue(queue_name text)
RETURNS boolean
LANGUAGE sql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $$ SELECT pgmq.drop_queue(pgmq_public.require_public_queue(queue_name)); $$;

CREATE OR REPLACE FUNCTION pgmq_public.list_queues()
RETURNS TABLE(queue_name text, is_partitioned boolean, is_unlogged boolean, created_at timestamptz)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$ SELECT queue_name, is_partitioned, is_unlogged, created_at FROM pgmq.list_queues(); $$;

CREATE OR REPLACE FUNCTION pgmq_public.metrics(queue_name text)
RETURNS TABLE(
  queue_name text,
  queue_length bigint,
  newest_msg_age_sec integer,
  oldest_msg_age_sec integer,
  total_messages bigint,
  scrape_time timestamptz
)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$ SELECT * FROM pgmq.metrics(pgmq_public.require_public_queue(queue_name)); $$;

REVOKE ALL ON FUNCTION pgmq_public.set_vt(text, bigint, integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION pgmq_public.set_vt(text, bigint, integer) TO anon, authenticated, service_role;

REVOKE ALL ON FUNCTION pgmq_public.create_queue(text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION pgmq_public.purge_queue(text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION pgmq_public.drop_queue(text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION pgmq_public.list_queues() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION pgmq_public.metrics(text) FROM PUBLIC, anon, authenticated;

GRANT EXECUTE ON FUNCTION pgmq_public.create_queue(text) TO service_role;
GRANT EXECUTE ON FUNCTION pgmq_public.purge_queue(text) TO service_role;
GRANT EXECUTE ON FUNCTION pgmq_public.drop_queue(text) TO service_role;
GRANT EXECUTE ON FUNCTION pgmq_public.list_queues() TO service_role;
GRANT EXECUTE ON FUNCTION pgmq_public.metrics(text) TO service_role;

NOTIFY pgrst, 'reload schema';
"#;

/// Lightweight pure-SQL `pg_cron` compatibility schema executed by `BackgroundTaskEngine`.
const PG_CRON_COMPAT_SQL: &str = r#"
CREATE SCHEMA IF NOT EXISTS cron;
GRANT USAGE ON SCHEMA cron TO service_role;

CREATE TABLE IF NOT EXISTS cron.job (
  jobid BIGINT GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
  schedule TEXT NOT NULL,
  command TEXT NOT NULL,
  nodename TEXT NOT NULL DEFAULT 'localhost',
  nodeport INTEGER NOT NULL DEFAULT 5432,
  database TEXT NOT NULL DEFAULT current_database(),
  username TEXT NOT NULL DEFAULT current_user,
  active BOOLEAN NOT NULL DEFAULT true,
  jobname TEXT UNIQUE
);

CREATE TABLE IF NOT EXISTS cron.job_run_details (
  jobid BIGINT,
  runid BIGINT GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
  job_pid INTEGER,
  database TEXT,
  username TEXT,
  command TEXT,
  status TEXT,
  return_message TEXT,
  start_time TIMESTAMPTZ,
  end_time TIMESTAMPTZ
);

CREATE OR REPLACE FUNCTION cron.schedule(job_name TEXT, schedule TEXT, command TEXT)
RETURNS BIGINT LANGUAGE plpgsql SECURITY DEFINER AS $fn$
DECLARE jid BIGINT;
BEGIN
  INSERT INTO cron.job (jobname, schedule, command, active)
  VALUES (job_name, schedule, command, true)
  ON CONFLICT (jobname) DO UPDATE
    SET schedule = EXCLUDED.schedule,
        command = EXCLUDED.command,
        active = true
  RETURNING jobid INTO jid;
  RETURN jid;
END $fn$;

CREATE OR REPLACE FUNCTION cron.schedule(schedule TEXT, command TEXT)
RETURNS BIGINT LANGUAGE plpgsql SECURITY DEFINER AS $fn$
DECLARE jid BIGINT;
BEGIN
  INSERT INTO cron.job (schedule, command, active)
  VALUES (schedule, command, true)
  RETURNING jobid INTO jid;
  RETURN jid;
END $fn$;

CREATE OR REPLACE FUNCTION cron.unschedule(job_id BIGINT)
RETURNS BOOLEAN LANGUAGE plpgsql SECURITY DEFINER AS $fn$
DECLARE n INTEGER;
BEGIN
  DELETE FROM cron.job WHERE jobid = job_id;
  GET DIAGNOSTICS n = ROW_COUNT;
  RETURN n > 0;
END $fn$;

CREATE OR REPLACE FUNCTION cron.unschedule(job_name TEXT)
RETURNS BOOLEAN LANGUAGE plpgsql SECURITY DEFINER AS $fn$
DECLARE n INTEGER;
BEGIN
  DELETE FROM cron.job WHERE jobname = job_name;
  GET DIAGNOSTICS n = ROW_COUNT;
  RETURN n > 0;
END $fn$;

CREATE OR REPLACE FUNCTION cron.alter_job(
  job_id BIGINT,
  schedule TEXT DEFAULT NULL,
  command TEXT DEFAULT NULL,
  database TEXT DEFAULT NULL,
  username TEXT DEFAULT NULL,
  active BOOLEAN DEFAULT NULL
)
RETURNS VOID LANGUAGE plpgsql SECURITY DEFINER AS $fn$
BEGIN
  UPDATE cron.job j
  SET schedule = COALESCE(alter_job.schedule, j.schedule),
      command = COALESCE(alter_job.command, j.command),
      database = COALESCE(alter_job.database, j.database),
      username = COALESCE(alter_job.username, j.username),
      active = COALESCE(alter_job.active, j.active)
  WHERE j.jobid = alter_job.job_id;
END $fn$;

GRANT ALL ON ALL TABLES IN SCHEMA cron TO service_role;
GRANT ALL ON ALL SEQUENCES IN SCHEMA cron TO service_role;
GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA cron TO service_role;
"#;

fn fmt_pg_err(err: tokio_postgres::Error) -> String {
    if let Some(db) = err.as_db_error() {
        match db.detail() {
            Some(detail) => format!("{} ({detail})", db.message()),
            None => db.message().to_owned(),
        }
    } else {
        err.to_string()
    }
}

/// Applies full `pgmq` fallback, `pgmq_public`, `cron` compatibility, and optional mainline SQL modules.
pub async fn bootstrap_mainline_sql_modules(client: &Client) -> Result<(), String> {
    client
        .batch_execute(PGMQ_FULL_FALLBACK_SQL)
        .await
        .map_err(|e| format!("pgmq full fallback upgrade failed: {}", fmt_pg_err(e)))?;
    client
        .batch_execute(MAINLINE_PGMQ_PUBLIC_SQL)
        .await
        .map_err(|e| format!("pgmq_public bootstrap failed: {}", fmt_pg_err(e)))?;
    client
        .batch_execute(PGMQ_PUBLIC_EXT_SQL)
        .await
        .map_err(|e| format!("pgmq_public extensions bootstrap failed: {}", fmt_pg_err(e)))?;
    client
        .batch_execute(PG_CRON_COMPAT_SQL)
        .await
        .map_err(|e| format!("cron compatibility bootstrap failed: {}", fmt_pg_err(e)))?;

    for (name, sql) in [
        ("auth-jwt-helpers", MAINLINE_AUTH_JWT_HELPERS_SQL),
        ("postrust-request-context", MAINLINE_POSTRUST_CTX_SQL),
        ("storage-path-helpers", MAINLINE_STORAGE_HELPERS_SQL),
        ("commands-public", MAINLINE_COMMANDS_PUBLIC_SQL),
        ("artifacts-public", MAINLINE_ARTIFACTS_PUBLIC_SQL),
        ("search-public", MAINLINE_SEARCH_PUBLIC_SQL),
        ("workflows-public", MAINLINE_WORKFLOWS_PUBLIC_SQL),
    ] {
        if let Err(err) = client.batch_execute(sql).await {
            tracing::debug!(module = name, error = %err, "optional mainline SQL module skipped");
        }
    }
    Ok(())
}

//! Embedded Relocatable PostgreSQL 18/19 Unix-Domain-Socket supervisor, core schema
//! bootstrap (`auth`, `storage`, `realtime`, `supabase_realtime` logical WAL publication,
//! `public.project_tasks` async queue, and `pgmq` / `pgmq_public` SQL fallback),
//! SHA-256 immutable forward migration ledger, `complete` / `db check` RLS reconciliation,
//! and TypeScript `Database` schema generator (`gen types`).

use crate::embedded_runtime::sha256_hex;
use deadpool_postgres::{Config as PoolConfig, Pool, Runtime};
use percent_encoding::{utf8_percent_encode, NON_ALPHANUMERIC};
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::time::{Duration, Instant};
use tokio_postgres::NoTls;

#[cfg(unix)]
use std::os::unix::fs::PermissionsExt;

const TUNED_POSTGRES_CONF_BASE: &str = "\n\
# SupaCloud Standalone full-parity single-node PostgreSQL settings\n\
listen_addresses = ''\n\
shared_buffers = 32MB\n\
dynamic_shared_memory_type = posix\n\
max_connections = 96\n\
wal_level = logical\n\
max_wal_senders = 8\n\
max_replication_slots = 8\n\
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
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'pg_use_reserved_connections') THEN
    GRANT pg_use_reserved_connections TO supabase_auth_admin;
  END IF;
END $$;
GRANT USAGE ON SCHEMA public TO anon, authenticated, service_role;

CREATE SCHEMA IF NOT EXISTS extensions;
GRANT USAGE ON SCHEMA extensions TO anon, authenticated, service_role;
CREATE EXTENSION IF NOT EXISTS pgcrypto;
DO $vector_boot$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_available_extensions WHERE name = 'vector') THEN
    BEGIN
      CREATE EXTENSION IF NOT EXISTS vector;
    EXCEPTION WHEN OTHERS THEN
      NULL;
    END;
  END IF;
END $vector_boot$;

CREATE SCHEMA IF NOT EXISTS _supacloud;
CREATE TABLE IF NOT EXISTS _supacloud.schema_migrations (
  version TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  sha256 TEXT NOT NULL,
  applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE SCHEMA IF NOT EXISTS auth;
GRANT USAGE ON SCHEMA auth TO anon, authenticated, service_role, supabase_auth_admin;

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
    NULLIF(current_setting('request.jwt.claim.role', true), ''),
    NULLIF(current_setting('role', true), ''),
    'anon'
  )
$$;

CREATE OR REPLACE FUNCTION auth.uid() RETURNS uuid
LANGUAGE sql STABLE AS $$
  SELECT COALESCE(
    NULLIF(auth.jwt() ->> 'sub', ''),
    NULLIF(current_setting('request.jwt.claim.sub', true), '')
  )::uuid
$$;

CREATE TABLE IF NOT EXISTS auth.users (
  instance_id UUID NOT NULL DEFAULT '00000000-0000-0000-0000-000000000000'::uuid,
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  email TEXT UNIQUE,
  phone TEXT UNIQUE,
  encrypted_password TEXT NOT NULL DEFAULT '',
  email_confirmed_at TIMESTAMPTZ,
  phone_confirmed_at TIMESTAMPTZ,
  last_sign_in_at TIMESTAMPTZ,
  banned_until TIMESTAMPTZ,
  deleted_at TIMESTAMPTZ,
  is_sso_user BOOLEAN NOT NULL DEFAULT false,
  is_anonymous BOOLEAN NOT NULL DEFAULT false,
  raw_app_meta_data JSONB NOT NULL DEFAULT '{}'::jsonb,
  raw_user_meta_data JSONB NOT NULL DEFAULT '{}'::jsonb,
  role TEXT NOT NULL DEFAULT 'authenticated',
  aud TEXT NOT NULL DEFAULT 'authenticated',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
ALTER TABLE auth.users ADD COLUMN IF NOT EXISTS instance_id UUID NOT NULL DEFAULT '00000000-0000-0000-0000-000000000000'::uuid;
ALTER TABLE auth.users ADD COLUMN IF NOT EXISTS banned_until TIMESTAMPTZ;
ALTER TABLE auth.users ADD COLUMN IF NOT EXISTS deleted_at TIMESTAMPTZ;
ALTER TABLE auth.users ADD COLUMN IF NOT EXISTS is_sso_user BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE auth.users ADD COLUMN IF NOT EXISTS is_anonymous BOOLEAN NOT NULL DEFAULT false;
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

DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_publication WHERE pubname = 'supabase_realtime') THEN
    BEGIN
      CREATE PUBLICATION supabase_realtime FOR ALL TABLES;
    EXCEPTION WHEN OTHERS THEN
      NULL;
    END;
  END IF;
END $$;

CREATE TABLE IF NOT EXISTS public.project_tasks (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  project_ref TEXT NOT NULL DEFAULT 'local',
  task_type TEXT NOT NULL DEFAULT 'edge_function',
  function_slug TEXT NOT NULL,
  function_version TEXT NOT NULL DEFAULT '1',
  method TEXT NOT NULL DEFAULT 'POST',
  path TEXT NOT NULL DEFAULT '/',
  status TEXT NOT NULL DEFAULT 'pending',
  attempt INTEGER NOT NULL DEFAULT 0,
  max_attempts INTEGER NOT NULL DEFAULT 3,
  timeout_sec INTEGER NOT NULL DEFAULT 300,
  idempotency_key TEXT,
  trace_id TEXT,
  correlation_id TEXT,
  business_task_id TEXT,
  invoker_role TEXT NOT NULL DEFAULT 'anon',
  invoker_user_id TEXT,
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
  payload JSONB NOT NULL DEFAULT '{}'::jsonb,
  result JSONB,
  result_status INTEGER,
  last_error TEXT,
  error TEXT,
  leased_by TEXT,
  lease_until TIMESTAMPTZ,
  cancel_requested_at TIMESTAMPTZ,
  cancellation_reason TEXT,
  next_run_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  started_at TIMESTAMPTZ,
  completed_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
ALTER TABLE public.project_tasks ADD COLUMN IF NOT EXISTS trace_id TEXT;
ALTER TABLE public.project_tasks ADD COLUMN IF NOT EXISTS result JSONB;
ALTER TABLE public.project_tasks ADD COLUMN IF NOT EXISTS error TEXT;
ALTER TABLE public.project_tasks ADD COLUMN IF NOT EXISTS leased_by TEXT;
ALTER TABLE public.project_tasks ADD COLUMN IF NOT EXISTS lease_until TIMESTAMPTZ;
ALTER TABLE public.project_tasks ADD COLUMN IF NOT EXISTS cancel_requested_at TIMESTAMPTZ;
ALTER TABLE public.project_tasks ADD COLUMN IF NOT EXISTS cancellation_reason TEXT;
ALTER TABLE public.project_tasks ADD COLUMN IF NOT EXISTS preferred_region TEXT;
ALTER TABLE public.project_tasks ADD COLUMN IF NOT EXISTS claimed_by TEXT;
ALTER TABLE public.project_tasks ADD COLUMN IF NOT EXISTS claimed_region TEXT;
CREATE UNIQUE INDEX IF NOT EXISTS idx_project_tasks_idem
  ON public.project_tasks (project_ref, task_type, idempotency_key)
  WHERE idempotency_key IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_project_tasks_ready
  ON public.project_tasks (project_ref, status, next_run_at);
CREATE INDEX IF NOT EXISTS idx_project_tasks_region_ready
  ON public.project_tasks (task_type, preferred_region, next_run_at, created_at)
  WHERE status IN ('pending', 'retry_scheduled') AND cancel_requested_at IS NULL;
ALTER TABLE public.project_tasks ENABLE ROW LEVEL SECURITY;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.project_tasks TO service_role;

-- Self-contained pgmq schema fallback when the native pgmq C extension is not installed
DO $pgmq_boot$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_available_extensions WHERE name = 'pgmq') THEN
    BEGIN
      CREATE EXTENSION IF NOT EXISTS pgmq;
    EXCEPTION WHEN OTHERS THEN
      NULL;
    END;
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'pgmq') THEN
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

    IF to_regtype('pgmq.message_record') IS NULL THEN
      CREATE TYPE pgmq.message_record AS (
        msg_id BIGINT,
        read_ct INTEGER,
        enqueued_at TIMESTAMPTZ,
        vt TIMESTAMPTZ,
        message JSONB
      );
    END IF;

    IF to_regtype('pgmq.queue_record') IS NULL THEN
      CREATE TYPE pgmq.queue_record AS (
        queue_name TEXT,
        created_at TIMESTAMPTZ,
        is_partitioned BOOLEAN,
        is_unlogged BOOLEAN
      );
    END IF;

    IF to_regtype('pgmq.metrics_result') IS NULL THEN
      CREATE TYPE pgmq.metrics_result AS (
        queue_name TEXT,
        queue_length BIGINT,
        newest_msg_age_sec INTEGER,
        oldest_msg_age_sec INTEGER,
        total_messages BIGINT,
        scrape_time TIMESTAMPTZ
      );
    END IF;

    CREATE OR REPLACE FUNCTION pgmq.create(queue_name TEXT) RETURNS VOID
    LANGUAGE plpgsql SECURITY DEFINER AS $fn$
    DECLARE clean TEXT := lower(btrim(queue_name));
    BEGIN
      IF clean IS NULL OR clean !~ '^[a-z0-9][a-z0-9_-]{0,60}$' THEN
        RAISE EXCEPTION 'invalid pgmq queue name: %', queue_name USING ERRCODE = '22023';
      END IF;
      INSERT INTO pgmq.meta (queue_name, physical_name, is_partitioned, is_unlogged)
      VALUES (clean, clean, false, false)
      ON CONFLICT DO NOTHING;
      EXECUTE format('CREATE TABLE IF NOT EXISTS pgmq.%I (
        msg_id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
        read_ct INTEGER NOT NULL DEFAULT 0,
        enqueued_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        vt TIMESTAMPTZ NOT NULL DEFAULT now(),
        message JSONB)', 'q_' || clean);
      EXECUTE format('CREATE TABLE IF NOT EXISTS pgmq.%I (
        msg_id BIGINT PRIMARY KEY,
        read_ct INTEGER NOT NULL DEFAULT 0,
        enqueued_at TIMESTAMPTZ NOT NULL,
        archived_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        vt TIMESTAMPTZ,
        message JSONB)', 'a_' || clean);
    END $fn$;

    CREATE OR REPLACE FUNCTION pgmq.create_non_partitioned(queue_name TEXT) RETURNS VOID
    LANGUAGE plpgsql SECURITY DEFINER AS $fn$
    BEGIN
      PERFORM pgmq.create(queue_name);
    END $fn$;

    CREATE OR REPLACE FUNCTION pgmq.create_unlogged(queue_name TEXT) RETURNS VOID
    LANGUAGE plpgsql SECURITY DEFINER AS $fn$
    DECLARE clean TEXT := lower(btrim(queue_name));
    BEGIN
      IF clean IS NULL OR clean !~ '^[a-z0-9][a-z0-9_-]{0,60}$' THEN
        RAISE EXCEPTION 'invalid pgmq queue name: %', queue_name USING ERRCODE = '22023';
      END IF;
      INSERT INTO pgmq.meta (queue_name, physical_name, is_partitioned, is_unlogged)
      VALUES (clean, clean, false, true)
      ON CONFLICT DO NOTHING;
      EXECUTE format('CREATE UNLOGGED TABLE IF NOT EXISTS pgmq.%I (
        msg_id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
        read_ct INTEGER NOT NULL DEFAULT 0,
        enqueued_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        vt TIMESTAMPTZ NOT NULL DEFAULT now(),
        message JSONB)', 'q_' || clean);
      EXECUTE format('CREATE UNLOGGED TABLE IF NOT EXISTS pgmq.%I (
        msg_id BIGINT PRIMARY KEY,
        read_ct INTEGER NOT NULL DEFAULT 0,
        enqueued_at TIMESTAMPTZ NOT NULL,
        archived_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        vt TIMESTAMPTZ,
        message JSONB)', 'a_' || clean);
    END $fn$;

    CREATE OR REPLACE FUNCTION pgmq.send(queue_name TEXT, msg JSONB, delay INTEGER DEFAULT 0)
    RETURNS BIGINT LANGUAGE plpgsql SECURITY DEFINER AS $fn$
    DECLARE id BIGINT; clean TEXT := lower(btrim(queue_name));
    BEGIN
      EXECUTE format('INSERT INTO pgmq.%I (vt, message) VALUES (now() + make_interval(secs => $1), $2) RETURNING msg_id', 'q_' || clean)
        INTO id USING COALESCE(delay, 0), msg;
      RETURN id;
    END $fn$;

    CREATE OR REPLACE FUNCTION pgmq.send_batch(queue_name TEXT, msgs JSONB[], delay INTEGER DEFAULT 0)
    RETURNS SETOF BIGINT LANGUAGE plpgsql SECURITY DEFINER AS $fn$
    DECLARE clean TEXT := lower(btrim(queue_name));
    BEGIN
      IF msgs IS NULL OR cardinality(msgs) = 0 THEN
        RETURN;
      END IF;
      RETURN QUERY EXECUTE format($q$
        INSERT INTO pgmq.%I (vt, message)
        SELECT now() + make_interval(secs => $1), m.item
        FROM unnest($2) WITH ORDINALITY AS m(item, ord)
        ORDER BY m.ord
        RETURNING msg_id
      $q$, 'q_' || clean) USING COALESCE(delay, 0), msgs;
    END $fn$;

    CREATE OR REPLACE FUNCTION pgmq.read(queue_name TEXT, vt INTEGER, qty INTEGER)
    RETURNS SETOF pgmq.message_record LANGUAGE plpgsql SECURITY DEFINER AS $fn$
    DECLARE clean TEXT := lower(btrim(queue_name));
    BEGIN
      RETURN QUERY EXECUTE format($q$
        WITH cte AS (
          SELECT msg_id FROM pgmq.%I WHERE vt <= now() ORDER BY msg_id LIMIT $1 FOR UPDATE SKIP LOCKED
        )
        UPDATE pgmq.%I m SET vt = now() + make_interval(secs => $2), read_ct = read_ct + 1
        FROM cte WHERE m.msg_id = cte.msg_id
        RETURNING m.msg_id, m.read_ct, m.enqueued_at, m.vt, m.message
      $q$, 'q_' || clean, 'q_' || clean) USING qty, vt;
    END $fn$;

    CREATE OR REPLACE FUNCTION pgmq.pop(queue_name TEXT)
    RETURNS SETOF pgmq.message_record LANGUAGE plpgsql SECURITY DEFINER AS $fn$
    DECLARE clean TEXT := lower(btrim(queue_name));
    BEGIN
      RETURN QUERY EXECUTE format($q$
        WITH cte AS (
          SELECT msg_id FROM pgmq.%I WHERE vt <= now() ORDER BY msg_id LIMIT 1 FOR UPDATE SKIP LOCKED
        )
        DELETE FROM pgmq.%I m USING cte
        WHERE m.msg_id = cte.msg_id
        RETURNING m.msg_id, m.read_ct, m.enqueued_at, m.vt, m.message
      $q$, 'q_' || clean, 'q_' || clean);
    END $fn$;

    CREATE OR REPLACE FUNCTION pgmq.set_vt(queue_name TEXT, msg_id BIGINT, vt INTEGER)
    RETURNS SETOF pgmq.message_record LANGUAGE plpgsql SECURITY DEFINER AS $fn$
    DECLARE clean TEXT := lower(btrim(queue_name));
    BEGIN
      RETURN QUERY EXECUTE format($q$
        UPDATE pgmq.%I m
        SET vt = now() + make_interval(secs => $2)
        WHERE m.msg_id = $1
        RETURNING m.msg_id, m.read_ct, m.enqueued_at, m.vt, m.message
      $q$, 'q_' || clean) USING msg_id, vt;
    END $fn$;

    CREATE OR REPLACE FUNCTION pgmq.delete(queue_name TEXT, msg_id BIGINT)
    RETURNS BOOLEAN LANGUAGE plpgsql SECURITY DEFINER AS $fn$
    DECLARE n INTEGER; clean TEXT := lower(btrim(queue_name));
    BEGIN
      EXECUTE format('DELETE FROM pgmq.%I WHERE msg_id = $1', 'q_' || clean) USING msg_id;
      GET DIAGNOSTICS n = ROW_COUNT;
      RETURN n > 0;
    END $fn$;

    CREATE OR REPLACE FUNCTION pgmq.delete(queue_name TEXT, msg_ids BIGINT[])
    RETURNS SETOF BIGINT LANGUAGE plpgsql SECURITY DEFINER AS $fn$
    DECLARE clean TEXT := lower(btrim(queue_name));
    BEGIN
      RETURN QUERY EXECUTE format(
        'DELETE FROM pgmq.%I WHERE msg_id = ANY($1) RETURNING msg_id',
        'q_' || clean
      ) USING msg_ids;
    END $fn$;

    CREATE OR REPLACE FUNCTION pgmq.archive(queue_name TEXT, msg_id BIGINT)
    RETURNS BOOLEAN LANGUAGE plpgsql SECURITY DEFINER AS $fn$
    DECLARE n INTEGER; clean TEXT := lower(btrim(queue_name));
    BEGIN
      EXECUTE format($q$
        WITH del AS (DELETE FROM pgmq.%I WHERE msg_id = $1 RETURNING *)
        INSERT INTO pgmq.%I (msg_id, read_ct, enqueued_at, vt, message)
        SELECT msg_id, read_ct, enqueued_at, vt, message FROM del
      $q$, 'q_' || clean, 'a_' || clean) USING msg_id;
      GET DIAGNOSTICS n = ROW_COUNT;
      RETURN n > 0;
    END $fn$;

    CREATE OR REPLACE FUNCTION pgmq.archive(queue_name TEXT, msg_ids BIGINT[])
    RETURNS SETOF BIGINT LANGUAGE plpgsql SECURITY DEFINER AS $fn$
    DECLARE clean TEXT := lower(btrim(queue_name));
    BEGIN
      RETURN QUERY EXECUTE format($q$
        WITH del AS (DELETE FROM pgmq.%I WHERE msg_id = ANY($1) RETURNING *)
        INSERT INTO pgmq.%I (msg_id, read_ct, enqueued_at, vt, message)
        SELECT msg_id, read_ct, enqueued_at, vt, message FROM del
        RETURNING msg_id
      $q$, 'q_' || clean, 'a_' || clean) USING msg_ids;
    END $fn$;

    CREATE OR REPLACE FUNCTION pgmq.purge_queue(queue_name TEXT)
    RETURNS BIGINT LANGUAGE plpgsql SECURITY DEFINER AS $fn$
    DECLARE n BIGINT; clean TEXT := lower(btrim(queue_name));
    BEGIN
      EXECUTE format('DELETE FROM pgmq.%I', 'q_' || clean);
      GET DIAGNOSTICS n = ROW_COUNT;
      RETURN n;
    END $fn$;

    CREATE OR REPLACE FUNCTION pgmq.drop_queue(queue_name TEXT)
    RETURNS BOOLEAN LANGUAGE plpgsql SECURITY DEFINER AS $fn$
    DECLARE n INTEGER; clean TEXT := lower(btrim(queue_name));
    BEGIN
      IF clean IS NULL OR clean !~ '^[a-z0-9][a-z0-9_-]{0,60}$' THEN
        RETURN false;
      END IF;
      EXECUTE format('DROP TABLE IF EXISTS pgmq.%I', 'q_' || clean);
      EXECUTE format('DROP TABLE IF EXISTS pgmq.%I', 'a_' || clean);
      DELETE FROM pgmq.meta WHERE pgmq.meta.queue_name = clean;
      GET DIAGNOSTICS n = ROW_COUNT;
      RETURN n > 0;
    END $fn$;

    CREATE OR REPLACE FUNCTION pgmq.list_queues()
    RETURNS SETOF pgmq.queue_record LANGUAGE sql STABLE SECURITY DEFINER AS $fn$
      SELECT queue_name, created_at, is_partitioned, is_unlogged
      FROM pgmq.meta
      ORDER BY queue_name;
    $fn$;

    CREATE OR REPLACE FUNCTION pgmq.metrics(queue_name TEXT)
    RETURNS pgmq.metrics_result LANGUAGE plpgsql SECURITY DEFINER AS $fn$
    DECLARE
      clean TEXT := lower(btrim(queue_name));
      q_len BIGINT := 0;
      tot_len BIGINT := 0;
      newest_age INTEGER;
      oldest_age INTEGER;
      res pgmq.metrics_result;
    BEGIN
      IF NOT EXISTS (SELECT 1 FROM pgmq.meta m WHERE m.queue_name = clean) THEN
        RAISE EXCEPTION 'queue % does not exist', queue_name USING ERRCODE = '42P01';
      END IF;
      EXECUTE format($q$
        SELECT
          count(*)::bigint,
          EXTRACT(EPOCH FROM (now() - max(enqueued_at)))::integer,
          EXTRACT(EPOCH FROM (now() - min(enqueued_at)))::integer
        FROM pgmq.%I
      $q$, 'q_' || clean) INTO q_len, newest_age, oldest_age;
      EXECUTE format('SELECT (%L::bigint + count(*)::bigint) FROM pgmq.%I', q_len, 'a_' || clean)
        INTO tot_len;
      res := ROW(clean, q_len, newest_age, oldest_age, tot_len, now())::pgmq.metrics_result;
      RETURN res;
    END $fn$;

    CREATE OR REPLACE FUNCTION pgmq.metrics_all()
    RETURNS SETOF pgmq.metrics_result LANGUAGE plpgsql SECURITY DEFINER AS $fn$
    DECLARE rec RECORD;
    BEGIN
      FOR rec IN SELECT m.queue_name FROM pgmq.meta m ORDER BY m.queue_name LOOP
        RETURN NEXT pgmq.metrics(rec.queue_name);
      END LOOP;
    END $fn$;

    GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA pgmq TO service_role;
  END IF;
END
$pgmq_boot$;
"#;

pub const PGMQ_PUBLIC_BOOTSTRAP_SQL: &str =
    include_str!("../../meta-db/sql/sql-modules/pgmq-public.sql");

pub const PGMQ_STANDALONE_EXTENSIONS_SQL: &str = r#"
CREATE OR REPLACE FUNCTION pgmq_public.set_vt(queue_name text, message_id bigint, sleep_seconds integer DEFAULT 0)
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
    pgmq_public.require_seconds(sleep_seconds)
  ) AS receipt;
$$;
REVOKE ALL ON FUNCTION pgmq_public.set_vt(text, bigint, integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION pgmq_public.set_vt(text, bigint, integer) TO anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION pgmq_public.create_queue(queue_name text, unlogged boolean DEFAULT false)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE clean text := pgmq_public.require_public_queue(queue_name);
BEGIN
  IF COALESCE(unlogged, false) THEN
    PERFORM pgmq.create_unlogged(clean);
  ELSE
    PERFORM pgmq.create(clean);
  END IF;
  RETURN jsonb_build_object('queue_name', clean, 'is_unlogged', COALESCE(unlogged, false));
END;
$$;
REVOKE ALL ON FUNCTION pgmq_public.create_queue(text, boolean) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION pgmq_public.create_queue(text, boolean) TO service_role;

CREATE OR REPLACE FUNCTION pgmq_public.purge_queue(queue_name text)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  clean text := pgmq_public.require_public_queue(queue_name);
  purged_count bigint;
BEGIN
  purged_count := pgmq.purge_queue(clean);
  RETURN jsonb_build_object('queue_name', clean, 'purged', purged_count);
END;
$$;
REVOKE ALL ON FUNCTION pgmq_public.purge_queue(text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION pgmq_public.purge_queue(text) TO service_role;

CREATE OR REPLACE FUNCTION pgmq_public.drop_queue(queue_name text)
RETURNS boolean
LANGUAGE sql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $$ SELECT pgmq.drop_queue(pgmq_public.require_public_queue(queue_name)); $$;
REVOKE ALL ON FUNCTION pgmq_public.drop_queue(text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION pgmq_public.drop_queue(text) TO service_role;

CREATE OR REPLACE FUNCTION pgmq_public.list_queues()
RETURNS TABLE (queue_name text, created_at timestamptz, is_partitioned boolean, is_unlogged boolean)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$ SELECT q.queue_name, q.created_at, q.is_partitioned, q.is_unlogged FROM pgmq.list_queues() AS q; $$;
REVOKE ALL ON FUNCTION pgmq_public.list_queues() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION pgmq_public.list_queues() TO service_role;

CREATE OR REPLACE FUNCTION pgmq_public.metrics(queue_name text)
RETURNS pgmq.metrics_result
LANGUAGE sql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $$ SELECT * FROM pgmq.metrics(pgmq_public.require_public_queue(queue_name)); $$;
REVOKE ALL ON FUNCTION pgmq_public.metrics(text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION pgmq_public.metrics(text) TO service_role;
"#;

async fn execute_core_and_pgmq_bootstrap(client: &tokio_postgres::Client) -> Result<(), String> {
    client
        .batch_execute(CORE_BOOTSTRAP_SQL)
        .await
        .map_err(|e| format!("PostgreSQL core bootstrap failed: {e}"))?;
    client
        .batch_execute(PGMQ_PUBLIC_BOOTSTRAP_SQL)
        .await
        .map_err(|e| format!("PostgreSQL pgmq_public bootstrap failed: {e}"))?;
    client
        .batch_execute(PGMQ_STANDALONE_EXTENSIONS_SQL)
        .await
        .map_err(|e| format!("PostgreSQL pgmq_public standalone extensions bootstrap failed: {e}"))?;
    crate::sql_modules_parity::execute_mainline_sql_modules_bootstrap(client).await?;
    Ok(())
}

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
    #[serde(default)]
    pub unforced_tables: Vec<String>,
    #[serde(default)]
    pub force_rls_required: bool,
}

#[derive(Debug, Clone)]
pub struct ParsedPgEndpoint {
    pub host: String,
    pub port: u16,
    pub user: String,
    pub password: String,
    pub dbname: String,
}

pub struct ManagedPostgresHandle {
    pub dsn: String,
    pub sqlx_uri: String,
    pub tcp_host: String,
    pub tcp_port: u16,
    pub db_user: String,
    pub db_password: String,
    pub db_name: String,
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

/// Converts either a `postgres://` URI or a `tokio_postgres` key-value UDS DSN
/// (`host=/tmp/sc-pg-... user=postgres dbname=postgres`) into a URI accepted by
/// `sqlx` (`postrust`) and `pgx` (`gotrue`).
pub fn to_sqlx_compatible_uri(dsn: &str) -> String {
    let trimmed = dsn.trim();
    if trimmed.starts_with("postgres://") || trimmed.starts_with("postgresql://") {
        return trimmed.to_owned();
    }
    let ep = parse_pg_dsn_endpoint(trimmed);
    if ep.host.starts_with('/') {
        let encoded_host = utf8_percent_encode(&ep.host, NON_ALPHANUMERIC).to_string();
        format!(
            "postgresql://{}@localhost:{}/{}?host={encoded_host}",
            ep.user, ep.port, ep.dbname
        )
    } else if ep.password.is_empty() {
        format!(
            "postgresql://{}@{}:{}/{}",
            ep.user, ep.host, ep.port, ep.dbname
        )
    } else {
        let enc_pw = utf8_percent_encode(&ep.password, NON_ALPHANUMERIC).to_string();
        format!(
            "postgresql://{}:{enc_pw}@{}:{}/{}",
            ep.user, ep.host, ep.port, ep.dbname
        )
    }
}

/// Parses a `postgres://` URI or key-value DSN into structured connection fields
/// for `supacloud-realtime-gateway` `TenantConfig` registration.
pub fn parse_pg_dsn_endpoint(dsn: &str) -> ParsedPgEndpoint {
    let trimmed = dsn.trim();
    if trimmed.starts_with("postgres://") || trimmed.starts_with("postgresql://") {
        if let Ok(parsed) = url::Url::parse(trimmed) {
            let mut host = parsed.host_str().unwrap_or("127.0.0.1").to_owned();
            for (k, v) in parsed.query_pairs() {
                if k == "host" && !v.is_empty() {
                    host = v.into_owned();
                }
            }
            let port = parsed.port().unwrap_or(5432);
            let user = if parsed.username().is_empty() {
                "postgres".to_owned()
            } else {
                parsed.username().to_owned()
            };
            let password = parsed.password().unwrap_or("").to_owned();
            let dbname = parsed.path().trim_start_matches('/').to_owned();
            return ParsedPgEndpoint {
                host,
                port,
                user,
                password,
                dbname: if dbname.is_empty() {
                    "postgres".to_owned()
                } else {
                    dbname
                },
            };
        }
    }

    let mut host = "127.0.0.1".to_owned();
    let mut port = 5432u16;
    let mut user = "postgres".to_owned();
    let mut password = String::new();
    let mut dbname = "postgres".to_owned();
    for tok in trimmed.split_whitespace() {
        if let Some((k, v)) = tok.split_once('=') {
            match k.trim() {
                "host" => host = v.trim().to_owned(),
                "port" => port = v.trim().parse().unwrap_or(5432),
                "user" => user = v.trim().to_owned(),
                "password" => password = v.trim().to_owned(),
                "dbname" => dbname = v.trim().to_owned(),
                _ => {}
            }
        }
    }
    ParsedPgEndpoint {
        host,
        port,
        user,
        password,
        dbname,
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
        PathBuf::from("/usr/lib/postgresql/16"),
        PathBuf::from("/usr/lib/postgresql/15"),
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

/// Locates the directory containing `postgres.bki` under `pg_install/share` so a
/// relocated `SCR1`-extracted PostgreSQL installation runs `initdb -L <bki_dir>`
/// cleanly regardless of its original compile-time `--prefix`.
fn find_relocated_bki_share_dir(pg_install: &Path) -> Option<PathBuf> {
    let share = pg_install.join("share");
    if !share.is_dir() {
        return None;
    }
    if share.join("postgres.bki").is_file() {
        return Some(share);
    }
    if let Ok(entries) = fs::read_dir(&share) {
        for entry in entries.flatten() {
            let sub = entry.path();
            if sub.is_dir() && sub.join("postgres.bki").is_file() {
                return Some(sub);
            }
        }
    }
    None
}

fn collect_relocated_lib_dirs(pg_install: &Path) -> Vec<PathBuf> {
    let mut dirs = Vec::new();
    let lib = pg_install.join("lib");
    if lib.is_dir() {
        dirs.push(lib.clone());
        for sub_name in [
            "postgresql",
            "postgresql@18",
            "postgresql@19",
            "x86_64-linux-gnu",
            "aarch64-linux-gnu",
        ] {
            let sub = lib.join(sub_name);
            if sub.is_dir() {
                dirs.push(sub);
            }
        }
    }
    dirs
}

fn ensure_relocated_pkglibdir_layout(pg_install: &Path) {
    #[cfg(unix)]
    {
        let lib_dir = pg_install.join("lib");
        let sub_pg = lib_dir.join("postgresql");
        if lib_dir.is_dir() && !sub_pg.exists() {
            let _ = std::os::unix::fs::symlink(".", &sub_pg);
        }
    }
}

fn apply_relocated_pg_env(cmd: &mut Command, pg_install: &Path) {
    let lib_dirs = collect_relocated_lib_dirs(pg_install);
    if lib_dirs.is_empty() {
        return;
    }
    let joined = lib_dirs
        .iter()
        .map(|p| p.display().to_string())
        .collect::<Vec<_>>()
        .join(":");
    for var in ["LD_LIBRARY_PATH", "DYLD_FALLBACK_LIBRARY_PATH"] {
        let merged = match std::env::var(var) {
            Ok(existing) if !existing.trim().is_empty() => format!("{joined}:{existing}"),
            _ => joined.clone(),
        };
        cmd.env(var, merged);
    }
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
            .map_err(|e| format!("invalid PostgreSQL URL: {e}"))?;
        let client = pool
            .get()
            .await
            .map_err(|e| format!("failed to connect to PostgreSQL ({dsn}): {e}"))?;
        execute_core_and_pgmq_bootstrap(&client).await?;
        let ep = parse_pg_dsn_endpoint(dsn);
        return Ok(ManagedPostgresHandle {
            dsn: dsn.to_owned(),
            sqlx_uri: to_sqlx_compatible_uri(dsn),
            tcp_host: if ep.host.starts_with('/') {
                "127.0.0.1".to_owned()
            } else {
                ep.host
            },
            tcp_port: ep.port,
            db_user: ep.user,
            db_password: ep.password,
            db_name: ep.dbname,
            pool,
            is_embedded: false,
            child: None,
            socket_dir: None,
        });
    }

    let pg_install = discover_postgres_install_dir(embedded_pg_dir, explicit_pg_dir, cache_dir)
        .ok_or_else(|| {
            "No embedded or local PostgreSQL installation found (provide --db-url, --postgres-dir, install postgresql@18, or use a full-parity single-file build packed with --postgres-dir)".to_owned()
        })?;
    let initdb_bin = pg_install.join("bin").join("initdb");
    let postgres_bin = pg_install.join("bin").join("postgres");
    let relocated_bki_dir = find_relocated_bki_share_dir(&pg_install);

    if !data_dir.join("PG_VERSION").is_file() {
        fs::create_dir_all(data_dir).map_err(|e| e.to_string())?;
        #[cfg(unix)]
        {
            let _ = fs::set_permissions(data_dir, fs::Permissions::from_mode(0o700));
        }
        let mut init_cmd = Command::new(&initdb_bin);
        apply_relocated_pg_env(&mut init_cmd, &pg_install);
        ensure_relocated_pkglibdir_layout(&pg_install);
        if let Some(ref bki_dir) = relocated_bki_dir {
            init_cmd.arg("-L").arg(bki_dir);
        }
        let out = init_cmd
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
        let major_ver: u32 = fs::read_to_string(data_dir.join("PG_VERSION"))
            .ok()
            .and_then(|s| s.trim().split('.').next()?.parse().ok())
            .unwrap_or(18);
        let reserved_line = if major_ver >= 16 {
            "reserved_connections = 8\n"
        } else {
            ""
        };
        let conf_path = data_dir.join("postgresql.conf");
        let existing_conf = fs::read_to_string(&conf_path).unwrap_or_default();
        fs::write(
            &conf_path,
            format!("{existing_conf}{TUNED_POSTGRES_CONF_BASE}{reserved_line}"),
        )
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
    let tcp_port = std::net::TcpListener::bind("127.0.0.1:0")
        .ok()
        .and_then(|l| l.local_addr().ok())
        .map(|a| a.port())
        .ok_or_else(|| "failed to allocate ephemeral loopback port for embedded PostgreSQL".to_owned())?;

    let mut pg_cmd = Command::new(&postgres_bin);
    apply_relocated_pg_env(&mut pg_cmd, &pg_install);
    pg_cmd
        .arg("-D")
        .arg(data_dir)
        .arg("-k")
        .arg(&socket_dir)
        .arg("-p")
        .arg(tcp_port.to_string())
        .args([
            "-c",
            "listen_addresses=127.0.0.1",
            "-c",
            "timezone=UTC",
            "-c",
            "wal_level=logical",
            "-c",
            "max_wal_senders=8",
            "-c",
            "max_replication_slots=8",
        ]);
    let lib_dirs = collect_relocated_lib_dirs(&pg_install);
    if !lib_dirs.is_empty() {
        let dyn_path = format!(
            "{}:$libdir",
            lib_dirs
                .iter()
                .map(|p| p.display().to_string())
                .collect::<Vec<_>>()
                .join(":")
        );
        pg_cmd
            .arg("-c")
            .arg(format!("dynamic_library_path={dyn_path}"));
    }

    let pg_log_path = data_dir.join("postgres.log");
    let stderr_cfg = fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(&pg_log_path)
        .map(Stdio::from)
        .unwrap_or_else(|_| Stdio::null());
    let mut child = pg_cmd
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(stderr_cfg)
        .spawn()
        .map_err(|e| format!("failed to spawn embedded postgres: {e}"))?;

    let dsn = format!(
        "host={} port={tcp_port} user=postgres dbname=postgres",
        socket_dir.display()
    );
    let sqlx_uri = to_sqlx_compatible_uri(&dsn);
    let mut cfg = PoolConfig::new();
    cfg.url = Some(dsn.clone());
    let pool = cfg
        .create_pool(Some(Runtime::Tokio1), NoTls)
        .map_err(|e| format!("failed to build UDS pool: {e}"))?;

    let deadline = Instant::now() + Duration::from_secs(20);
    loop {
        if let Ok(Some(status)) = child.try_wait() {
            let _ = fs::remove_dir_all(&socket_dir);
            let log_tail = fs::read_to_string(&pg_log_path)
                .ok()
                .map(|s| {
                    let lines: Vec<&str> = s.lines().rev().take(6).collect();
                    lines.into_iter().rev().collect::<Vec<_>>().join(" | ")
                })
                .unwrap_or_default();
            return Err(format!(
                "embedded postgres exited early with status {status}: {log_tail}"
            ));
        }
        if let Ok(client) = pool.get().await {
            if client.simple_query("SELECT 1").await.is_ok() {
                execute_core_and_pgmq_bootstrap(&client).await?;
                return Ok(ManagedPostgresHandle {
                    dsn,
                    sqlx_uri,
                    tcp_host: "127.0.0.1".to_owned(),
                    tcp_port,
                    db_user: "postgres".to_owned(),
                    db_password: String::new(),
                    db_name: "postgres".to_owned(),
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
    check_rls_completion_with_options(pool, module_file, false).await
}

pub async fn check_rls_completion_with_options(
    pool: &Pool,
    module_file: Option<&Path>,
    require_force_rls: bool,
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
                unforced_tables: Vec::new(),
                force_rls_required: require_force_rls,
            });
        }
    }

    let client = pool.get().await.map_err(|e| e.to_string())?;
    let rows = client
        .query(
            "SELECT n.nspname, c.relname, c.relrowsecurity, c.relforcerowsecurity
             FROM pg_class c
             JOIN pg_namespace n ON n.oid = c.relnamespace
             WHERE c.relkind IN ('r', 'p')
               AND n.nspname = 'public'
               AND c.relname NOT LIKE 'schema_migrations%'
               AND c.relname <> 'project_tasks'
             ORDER BY c.relname",
            &[],
        )
        .await
        .map_err(|e| e.to_string())?;

    let mut checked = Vec::new();
    let mut unguarded = Vec::new();
    let mut unforced = Vec::new();
    for r in rows {
        let schema: String = r.get(0);
        let name: String = r.get(1);
        let rls_on: bool = r.get(2);
        let force_on: bool = r.get(3);
        let fq = format!("{schema}.{name}");
        checked.push(fq.clone());
        if !rls_on {
            unguarded.push(fq.clone());
        }
        if !force_on {
            unforced.push(fq);
        }
    }

    let done = unguarded.is_empty() && (!require_force_rls || unforced.is_empty());
    Ok(RlsCompletionReport {
        ok: done,
        done,
        skipped_is_done: false,
        rls_checks: if done { "passed" } else { "failed" }.to_owned(),
        checked_tables: checked,
        unguarded_tables: unguarded,
        unforced_tables: unforced,
        force_rls_required: require_force_rls,
    })
}

/// Introspects PostgreSQL schemas (`public` by default) to emit Supabase-compatible
/// TypeScript `Database` definitions (`supacloud-standalone gen types`).
pub async fn generate_typescript_database_types(
    pool: &Pool,
    schemas: &[String],
) -> Result<String, String> {
    let client = pool.get().await.map_err(|e| e.to_string())?;

    // 1. Introspect Enums per schema
    let enum_rows = client
        .query(
            "SELECT n.nspname, t.typname, e.enumlabel
             FROM pg_type t
             JOIN pg_namespace n ON n.oid = t.typnamespace
             JOIN pg_enum e ON e.enumtypid = t.oid
             WHERE n.nspname = ANY($1)
             ORDER BY n.nspname, t.typname, e.enumsortorder",
            &[&schemas],
        )
        .await
        .map_err(|e| e.to_string())?;
    let mut enums_by_schema: BTreeMap<String, BTreeMap<String, Vec<String>>> = BTreeMap::new();
    for s in schemas {
        enums_by_schema.entry(s.clone()).or_default();
    }
    for r in enum_rows {
        let schema: String = r.get(0);
        let typname: String = r.get(1);
        let label: String = r.get(2);
        enums_by_schema
            .entry(schema)
            .or_default()
            .entry(typname)
            .or_default()
            .push(label);
    }

    // 2. Introspect relation kinds ('r'/'p' = Tables, 'v'/'m' = Views + Materialized Views)
    let rel_rows = client
        .query(
            "SELECT n.nspname, c.relname, c.relkind::text
             FROM pg_class c
             JOIN pg_namespace n ON n.oid = c.relnamespace
             WHERE n.nspname = ANY($1)
               AND c.relkind IN ('r', 'p', 'v', 'm')
               AND c.relname NOT LIKE 'schema_migrations%'
             ORDER BY n.nspname, c.relname",
            &[&schemas],
        )
        .await
        .map_err(|e| e.to_string())?;
    let mut view_rels: BTreeMap<(String, String), bool> = BTreeMap::new();
    for r in rel_rows {
        let schema: String = r.get(0);
        let relname: String = r.get(1);
        let relkind: String = r.get(2);
        if relkind == "v" || relkind == "m" {
            view_rels.insert((schema, relname), true);
        }
    }

    // 3. Introspect columns via pg_attribute so materialized views ('m') are included too
    let col_rows = client
        .query(
            "SELECT n.nspname AS table_schema,
                    c.relname AS table_name,
                    a.attname AS column_name,
                    tn.nspname AS udt_schema,
                    t.typname AS udt_name,
                    NOT a.attnotnull AS is_nullable,
                    (a.atthasdef OR a.attidentity <> '' OR a.attgenerated <> '') AS has_default
             FROM pg_class c
             JOIN pg_namespace n ON n.oid = c.relnamespace
             JOIN pg_attribute a ON a.attrelid = c.oid
             JOIN pg_type t ON t.oid = a.atttypid
             JOIN pg_namespace tn ON tn.oid = t.typnamespace
             WHERE n.nspname = ANY($1)
               AND c.relkind IN ('r', 'p', 'v', 'm')
               AND c.relname NOT LIKE 'schema_migrations%'
               AND a.attnum > 0
               AND NOT a.attisdropped
             ORDER BY n.nspname, c.relname, a.attnum",
            &[&schemas],
        )
        .await
        .map_err(|e| e.to_string())?;

    type TsColumnSpec = (String, String, String, bool, bool);
    let mut tables_by_schema: BTreeMap<String, BTreeMap<String, Vec<TsColumnSpec>>> =
        BTreeMap::new();
    let mut views_by_schema: BTreeMap<String, BTreeMap<String, Vec<TsColumnSpec>>> =
        BTreeMap::new();
    for s in schemas {
        tables_by_schema.entry(s.clone()).or_default();
        views_by_schema.entry(s.clone()).or_default();
    }
    for r in col_rows {
        let schema: String = r.get(0);
        let rel: String = r.get(1);
        let col: String = r.get(2);
        let udt_schema: String = r.get(3);
        let udt: String = r.get(4);
        let is_nullable: bool = r.get(5);
        let has_default: bool = r.get(6);
        let row_ts_ty = pg_udt_to_ts_with_enums(&udt_schema, &udt, &enums_by_schema, false);
        let write_ts_ty = pg_udt_to_ts_with_enums(&udt_schema, &udt, &enums_by_schema, true);
        let is_view = view_rels.contains_key(&(schema.clone(), rel.clone()));
        let target = if is_view {
            &mut views_by_schema
        } else {
            &mut tables_by_schema
        };
        target
            .entry(schema)
            .or_default()
            .entry(rel)
            .or_default()
            .push((col, row_ts_ty, write_ts_ty, is_nullable, has_default));
    }

    // 4. Introspect user-defined SQL/PLpgSQL RPC functions (excluding extension-owned & trigger funcs)
    let fn_rows = client
        .query(
            "SELECT n.nspname,
                    p.proname,
                    COALESCE(p.proargnames, ARRAY[]::text[]),
                    COALESCE(ARRAY(
                        SELECT format_type(oid_elem, NULL)
                        FROM unnest(p.proargtypes) AS oid_elem
                    ), ARRAY[]::text[]),
                    p.pronargdefaults,
                    rn.nspname AS ret_schema,
                    rt.typname AS ret_udt,
                    p.proretset
             FROM pg_proc p
             JOIN pg_namespace n ON n.oid = p.pronamespace
             JOIN pg_type rt ON rt.oid = p.prorettype
             JOIN pg_namespace rn ON rn.oid = rt.typnamespace
             WHERE n.nspname = ANY($1)
               AND p.prokind = 'f'
               AND rt.typname NOT IN ('trigger', 'event_trigger', 'internal', 'language_handler')
               AND NOT EXISTS (
                   SELECT 1 FROM pg_depend d
                   WHERE d.classid = 'pg_proc'::regclass
                     AND d.objid = p.oid
                     AND d.deptype = 'e'
               )
             ORDER BY n.nspname, p.proname, p.oid",
            &[&schemas],
        )
        .await
        .map_err(|e| e.to_string())?;

    type TsFnSpec = (Vec<(String, String, bool)>, String);
    let mut fns_by_schema: BTreeMap<String, BTreeMap<String, TsFnSpec>> = BTreeMap::new();
    for s in schemas {
        fns_by_schema.entry(s.clone()).or_default();
    }
    for r in fn_rows {
        let schema: String = r.get(0);
        let proname: String = r.get(1);
        let arg_names: Vec<String> = r.get(2);
        let arg_types: Vec<String> = r.get(3);
        let n_defaults: i16 = r.get(4);
        let ret_schema: String = r.get(5);
        let ret_udt: String = r.get(6);
        let ret_set: bool = r.get(7);

        let total_args = arg_types.len();
        let default_start = total_args.saturating_sub(n_defaults.max(0) as usize);
        let mut args_spec = Vec::with_capacity(total_args);
        for (idx, fmt_ty) in arg_types.iter().enumerate() {
            let name = arg_names
                .get(idx)
                .filter(|s| !s.is_empty())
                .cloned()
                .unwrap_or_else(|| format!("arg_{idx}"));
            let ts_arg = pg_formatted_type_to_ts(fmt_ty, &schema, &enums_by_schema);
            args_spec.push((name, ts_arg, idx >= default_start));
        }
        let mut ret_ts = if ret_udt == "void" {
            "undefined".to_owned()
        } else if ret_udt == "record" {
            "Record<string, unknown>".to_owned()
        } else {
            pg_udt_to_ts_with_enums(&ret_schema, &ret_udt, &enums_by_schema, false)
        };
        if ret_set && ret_udt != "void" {
            ret_ts = format!("({ret_ts})[]");
        }
        fns_by_schema
            .entry(schema)
            .or_default()
            .entry(proname)
            .or_insert((args_spec, ret_ts));
    }

    let mut out = String::from(
        "export type Json = string | number | boolean | null | { [key: string]: Json | undefined } | Json[];\n\nexport interface Database {\n",
    );
    for schema in schemas {
        let s_key = ts_prop_key(schema);
        out.push_str(&format!("  {s_key}: {{\n"));

        // Tables
        let empty_tables = BTreeMap::new();
        let tables = tables_by_schema.get(schema).unwrap_or(&empty_tables);
        if tables.is_empty() {
            out.push_str("    Tables: Record<string, never>;\n");
        } else {
            out.push_str("    Tables: {\n");
            for (table, cols) in tables {
                let t_key = ts_prop_key(table);
                out.push_str(&format!("      {t_key}: {{\n        Row: {{\n"));
                for (c, row_ts_ty, _, nullable, _) in cols {
                    let c_key = ts_prop_key(c);
                    let null_union = if *nullable { " | null" } else { "" };
                    out.push_str(&format!("          {c_key}: {row_ts_ty}{null_union};\n"));
                }
                out.push_str("        };\n        Insert: {\n");
                for (c, _, write_ts_ty, nullable, has_def) in cols {
                    let c_key = ts_prop_key(c);
                    let opt = if *nullable || *has_def { "?" } else { "" };
                    let null_union = if *nullable { " | null" } else { "" };
                    out.push_str(&format!(
                        "          {c_key}{opt}: {write_ts_ty}{null_union};\n"
                    ));
                }
                out.push_str("        };\n        Update: {\n");
                for (c, _, write_ts_ty, nullable, _) in cols {
                    let c_key = ts_prop_key(c);
                    let null_union = if *nullable { " | null" } else { "" };
                    out.push_str(&format!("          {c_key}?: {write_ts_ty}{null_union};\n"));
                }
                out.push_str("        };\n      };\n");
            }
            out.push_str("    };\n");
        }

        // Views
        let empty_views = BTreeMap::new();
        let views = views_by_schema.get(schema).unwrap_or(&empty_views);
        if views.is_empty() {
            out.push_str("    Views: Record<string, never>;\n");
        } else {
            out.push_str("    Views: {\n");
            for (view, cols) in views {
                let v_key = ts_prop_key(view);
                out.push_str(&format!("      {v_key}: {{\n        Row: {{\n"));
                for (c, row_ts_ty, _, nullable, _) in cols {
                    let c_key = ts_prop_key(c);
                    let null_union = if *nullable { " | null" } else { "" };
                    out.push_str(&format!("          {c_key}: {row_ts_ty}{null_union};\n"));
                }
                out.push_str("        };\n      };\n");
            }
            out.push_str("    };\n");
        }

        // Functions
        let empty_fns = BTreeMap::new();
        let fns = fns_by_schema.get(schema).unwrap_or(&empty_fns);
        if fns.is_empty() {
            out.push_str("    Functions: Record<string, never>;\n");
        } else {
            out.push_str("    Functions: {\n");
            for (fn_name, (args_spec, ret_ts)) in fns {
                let f_key = ts_prop_key(fn_name);
                out.push_str(&format!("      {f_key}: {{\n"));
                if args_spec.is_empty() {
                    out.push_str("        Args: Record<PropertyKey, never>;\n");
                } else {
                    out.push_str("        Args: {\n");
                    for (arg_name, arg_ts, has_def) in args_spec {
                        let a_key = ts_prop_key(arg_name);
                        let opt = if *has_def { "?" } else { "" };
                        out.push_str(&format!("          {a_key}{opt}: {arg_ts};\n"));
                    }
                    out.push_str("        };\n");
                }
                out.push_str(&format!("        Returns: {ret_ts};\n      }};\n"));
            }
            out.push_str("    };\n");
        }

        // Enums
        let empty_enums = BTreeMap::new();
        let schema_enums = enums_by_schema.get(schema).unwrap_or(&empty_enums);
        if schema_enums.is_empty() {
            out.push_str("    Enums: Record<string, never>;\n");
        } else {
            out.push_str("    Enums: {\n");
            for (enum_name, labels) in schema_enums {
                let e_key = ts_prop_key(enum_name);
                let union_str = if labels.is_empty() {
                    "never".to_owned()
                } else {
                    labels
                        .iter()
                        .map(|l| serde_json::to_string(l).unwrap_or_else(|_| format!("\"{l}\"")))
                        .collect::<Vec<_>>()
                        .join(" | ")
                };
                out.push_str(&format!("      {e_key}: {union_str};\n"));
            }
            out.push_str("    };\n");
        }

        out.push_str("  };\n");
    }
    out.push_str("}\n");
    Ok(out)
}

fn ts_prop_key(name: &str) -> String {
    let valid_ident = !name.is_empty()
        && name.chars().enumerate().all(|(idx, ch)| {
            if idx == 0 {
                ch.is_ascii_alphabetic() || ch == '_' || ch == '$'
            } else {
                ch.is_ascii_alphanumeric() || ch == '_' || ch == '$'
            }
        });
    if valid_ident {
        name.to_owned()
    } else {
        serde_json::to_string(name).unwrap_or_else(|_| format!("\"{name}\""))
    }
}

fn pg_udt_to_ts_with_enums(
    udt_schema: &str,
    udt: &str,
    enums_by_schema: &BTreeMap<String, BTreeMap<String, Vec<String>>>,
    allow_vector_array_input: bool,
) -> String {
    if let Some(elem) = udt.strip_prefix('_') {
        return format!(
            "({})[]",
            pg_udt_to_ts_with_enums(udt_schema, elem, enums_by_schema, allow_vector_array_input)
        );
    }
    if enums_by_schema
        .get(udt_schema)
        .is_some_and(|m| m.contains_key(udt))
    {
        let s_lit =
            serde_json::to_string(udt_schema).unwrap_or_else(|_| format!("\"{udt_schema}\""));
        let e_lit = serde_json::to_string(udt).unwrap_or_else(|_| format!("\"{udt}\""));
        return format!("Database[{s_lit}][\"Enums\"][{e_lit}]");
    }
    pg_udt_to_ts_for_mode(udt, allow_vector_array_input)
}

fn pg_formatted_type_to_ts(
    formatted: &str,
    default_schema: &str,
    enums_by_schema: &BTreeMap<String, BTreeMap<String, Vec<String>>>,
) -> String {
    let trimmed = formatted.trim();
    if let Some(elem) = trimmed.strip_suffix("[]") {
        return format!(
            "({})[]",
            pg_formatted_type_to_ts(elem, default_schema, enums_by_schema)
        );
    }
    let lower = trimmed.to_ascii_lowercase();
    match lower.as_str() {
        "smallint" | "integer" | "bigint" | "real" | "double precision" | "numeric" | "oid" => {
            "number".to_owned()
        }
        "boolean" => "boolean".to_owned(),
        "json" | "jsonb" => "Json".to_owned(),
        "text" | "character varying" | "character" | "uuid" | "date" | "bytea" => {
            "string".to_owned()
        }
        _ if lower.starts_with("timestamp")
            || lower.starts_with("time ")
            || lower.starts_with("numeric(")
            || lower.starts_with("character varying(")
            || lower.starts_with("character(") =>
        {
            if lower.starts_with("numeric(") {
                "number".to_owned()
            } else {
                "string".to_owned()
            }
        }
        _ => {
            let (sch, typ_raw) = match trimmed.rsplit_once('.') {
                Some((s, t)) => (s.trim_matches('"'), t.trim_matches('"')),
                None => (default_schema, trimmed.trim_matches('"')),
            };
            let typ_base = typ_raw
                .split('(')
                .next()
                .unwrap_or(typ_raw)
                .trim()
                .trim_matches('"');
            let typ_lower = typ_base.to_ascii_lowercase();
            if matches!(typ_lower.as_str(), "vector" | "halfvec") {
                return "number[] | string".to_owned();
            }
            if typ_lower == "sparsevec" {
                return "string".to_owned();
            }
            if enums_by_schema
                .get(sch)
                .is_some_and(|m| m.contains_key(typ_base))
            {
                let s_lit = serde_json::to_string(sch).unwrap_or_else(|_| format!("\"{sch}\""));
                let e_lit =
                    serde_json::to_string(typ_base).unwrap_or_else(|_| format!("\"{typ_base}\""));
                format!("Database[{s_lit}][\"Enums\"][{e_lit}]")
            } else {
                "string".to_owned()
            }
        }
    }
}

fn pg_udt_to_ts_for_mode(udt: &str, allow_vector_array_input: bool) -> String {
    if let Some(elem) = udt.strip_prefix('_') {
        return format!(
            "({})[]",
            pg_udt_to_ts_for_mode(elem, allow_vector_array_input)
        );
    }
    match udt {
        "int2" | "int4" | "int8" | "float4" | "float8" | "numeric" | "oid" => "number".to_owned(),
        "bool" => "boolean".to_owned(),
        "json" | "jsonb" => "Json".to_owned(),
        "vector" | "halfvec" if allow_vector_array_input => "number[] | string".to_owned(),
        "vector" | "halfvec" | "sparsevec" => "string".to_owned(),
        _ => "string".to_owned(),
    }
}

#[cfg(test)]
fn pg_udt_to_ts(udt: &str) -> String {
    pg_udt_to_ts_for_mode(udt, false)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn converts_uds_and_tcp_dsns_to_sqlx_uris_and_endpoints() {
        let uds = "host=/tmp/sc-pg-abc123 user=postgres dbname=postgres";
        let uri = to_sqlx_compatible_uri(uds);
        assert!(uri.starts_with("postgresql://postgres@localhost:5432/postgres?host="));
        assert!(uri.contains("%2Ftmp%2Fsc"));

        let ep = parse_pg_dsn_endpoint(uds);
        assert_eq!(ep.host, "/tmp/sc-pg-abc123");
        assert_eq!(ep.user, "postgres");
        assert_eq!(ep.dbname, "postgres");
    }

    #[test]
    fn maps_pgvector_types_separately_for_row_outputs_and_write_or_rpc_inputs() {
        let enums = BTreeMap::new();
        assert_eq!(pg_udt_to_ts("vector"), "string");
        assert_eq!(pg_udt_to_ts_for_mode("vector", false), "string");
        assert_eq!(pg_udt_to_ts_for_mode("vector", true), "number[] | string");
        assert_eq!(pg_udt_to_ts_for_mode("halfvec", false), "string");
        assert_eq!(pg_udt_to_ts_for_mode("halfvec", true), "number[] | string");
        assert_eq!(pg_udt_to_ts_for_mode("sparsevec", true), "string");
        assert_eq!(pg_udt_to_ts_for_mode("_vector", false), "(string)[]");
        assert_eq!(
            pg_udt_to_ts_for_mode("_vector", true),
            "(number[] | string)[]"
        );
        assert_eq!(
            pg_formatted_type_to_ts("vector(1536)", "public", &enums),
            "number[] | string"
        );
        assert_eq!(
            pg_formatted_type_to_ts("extensions.vector(384)", "public", &enums),
            "number[] | string"
        );
        assert_eq!(
            pg_formatted_type_to_ts("\"extensions\".\"halfvec(768)\"", "public", &enums),
            "number[] | string"
        );
        assert_eq!(
            pg_formatted_type_to_ts("sparsevec(1024)", "public", &enums),
            "string"
        );
        assert_eq!(
            pg_formatted_type_to_ts("vector[]", "public", &enums),
            "(number[] | string)[]"
        );
    }

    #[test]
    fn bootstrap_sql_enables_pgvector_when_available() {
        assert!(CORE_BOOTSTRAP_SQL.contains("pg_available_extensions WHERE name = 'vector'"));
        assert!(CORE_BOOTSTRAP_SQL.contains("CREATE EXTENSION IF NOT EXISTS vector;"));
    }
}

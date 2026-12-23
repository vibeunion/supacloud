/**
 * Self-contained PostgreSQL SQL fallback for `pgmq` and `pgmq_public` used by
 * unit and integration tests when running against embedded PGlite or a native
 * PostgreSQL cluster without the `pgmq` C extension installed.
 */

export const PGMQ_CORE_SQL = `
create schema if not exists pgmq;
revoke all on schema pgmq from public, anon, authenticated;
grant usage on schema pgmq to service_role;

create table if not exists pgmq.meta (
  queue_name text primary key,
  physical_name text not null unique,
  is_partitioned boolean not null default false,
  is_unlogged boolean not null default false,
  created_at timestamptz not null default now()
);

do $$ begin
  if not exists (select 1 from pg_type t join pg_namespace n on n.oid = t.typnamespace
                 where t.typname = 'message_record' and n.nspname = 'pgmq') then
    create type pgmq.message_record as (
      msg_id bigint, read_ct integer, enqueued_at timestamptz, vt timestamptz, message jsonb
    );
  end if;
end $$;

create or replace function pgmq._normalize_queue_name(queue_name text)
returns text language plpgsql immutable set search_path = pgmq, pg_catalog, public as $pgmq$
declare normalized text := btrim(queue_name);
begin
  if normalized is null or normalized !~ '^[a-z0-9][a-z0-9_-]{0,127}$' then
    raise exception 'invalid queue name: must match ^[a-z0-9][a-z0-9_-]{0,127}$'
      using errcode = '22023';
  end if;
  return normalized;
end $pgmq$;

create or replace function pgmq._physical_queue_name(queue_name text)
returns text language sql immutable set search_path = pgmq, pg_catalog, public as $pgmq$
  select case when length(normalized) <= 61 then normalized
    else left(normalized, 28) || '_' || md5(normalized) end
  from (select pgmq._normalize_queue_name(queue_name) as normalized) names;
$pgmq$;

create or replace function pgmq._resolve_queue(queue_name text)
returns text language plpgsql stable security definer set search_path = pgmq, pg_catalog, public as $pgmq$
declare normalized text := pgmq._normalize_queue_name(queue_name); physical text;
begin
  select physical_name into physical from pgmq.meta where pgmq.meta.queue_name = normalized;
  if physical is null then
    raise exception 'queue "%" does not exist', normalized using errcode = '42P01';
  end if;
  return physical;
end $pgmq$;

create or replace function pgmq.create(queue_name text) returns void language plpgsql security definer set search_path = pgmq, pg_catalog, public as $pgmq$
declare normalized text := pgmq._normalize_queue_name(queue_name); physical text := pgmq._physical_queue_name(queue_name);
begin
  insert into pgmq.meta (queue_name, physical_name) values (normalized, physical)
  on conflict do nothing;
  select physical_name into physical from pgmq.meta where pgmq.meta.queue_name = normalized;
  execute format('create table if not exists pgmq.%I (
    msg_id bigint generated always as identity primary key,
    read_ct integer not null default 0,
    enqueued_at timestamptz not null default now(),
    vt timestamptz not null default now(),
    message jsonb)', 'q_' || physical);
  execute format('create table if not exists pgmq.%I (
    msg_id bigint primary key, read_ct integer not null default 0,
    enqueued_at timestamptz not null, archived_at timestamptz not null default now(),
    vt timestamptz, message jsonb)', 'a_' || physical);
end $pgmq$;

create or replace function pgmq.send(queue_name text, msg jsonb, delay integer default 0)
returns bigint language plpgsql security definer set search_path = pgmq, pg_catalog, public as $pgmq$
declare id bigint; physical text := pgmq._resolve_queue(queue_name);
begin
  execute format('insert into pgmq.%I (vt, message) values (now() + make_interval(secs => $1), $2) returning msg_id', 'q_' || physical)
    into id using delay, msg;
  return id;
end $pgmq$;

create or replace function pgmq.send_batch(queue_name text, msgs jsonb[], delay integer default 0)
returns setof bigint language plpgsql security definer set search_path = pgmq, pg_catalog, public as $pgmq$
declare queue_message jsonb;
begin
  perform pgmq._resolve_queue(queue_name);
  foreach queue_message in array msgs loop
    return next pgmq.send(queue_name, queue_message, delay);
  end loop;
end $pgmq$;

create or replace function pgmq.read(queue_name text, vt integer, qty integer)
returns setof pgmq.message_record language plpgsql security definer set search_path = pgmq, pg_catalog, public as $pgmq$
declare physical text := pgmq._resolve_queue(queue_name);
begin
  return query execute format($fmt$
    with cte as (
      select msg_id from pgmq.%I where vt <= now() order by msg_id limit $1 for update skip locked
    )
    update pgmq.%I m set vt = now() + make_interval(secs => $2), read_ct = read_ct + 1
    from cte where m.msg_id = cte.msg_id
    returning m.msg_id, m.read_ct, m.enqueued_at, m.vt, m.message
  $fmt$, 'q_' || physical, 'q_' || physical) using qty, vt;
end $pgmq$;

create or replace function pgmq.pop(queue_name text)
returns setof pgmq.message_record language plpgsql security definer set search_path = pgmq, pg_catalog, public as $pgmq$
declare physical text := pgmq._resolve_queue(queue_name);
begin
  return query execute format($fmt$
    with cte as (select msg_id from pgmq.%I where vt <= now() order by msg_id limit 1 for update skip locked)
    delete from pgmq.%I m using cte where m.msg_id = cte.msg_id
    returning m.msg_id, m.read_ct, m.enqueued_at, m.vt, m.message
  $fmt$, 'q_' || physical, 'q_' || physical);
end $pgmq$;

create or replace function pgmq.set_vt(queue_name text, msg_id bigint, vt_offset integer)
returns setof pgmq.message_record language plpgsql security definer set search_path = pgmq, pg_catalog, public as $pgmq$
declare physical text := pgmq._resolve_queue(queue_name);
begin
  return query execute format($fmt$
    update pgmq.%I m set vt = now() + make_interval(secs => $1)
    where m.msg_id = $2
    returning m.msg_id, m.read_ct, m.enqueued_at, m.vt, m.message
  $fmt$, 'q_' || physical) using vt_offset, msg_id;
end $pgmq$;

create or replace function pgmq.delete(queue_name text, msg_id bigint)
returns boolean language plpgsql security definer set search_path = pgmq, pg_catalog, public as $pgmq$
declare n integer; physical text := pgmq._resolve_queue(queue_name);
begin
  execute format('delete from pgmq.%I where msg_id = $1', 'q_' || physical) using msg_id;
  get diagnostics n = row_count;
  return n > 0;
end $pgmq$;

create or replace function pgmq.archive(queue_name text, msg_id bigint)
returns boolean language plpgsql security definer set search_path = pgmq, pg_catalog, public as $pgmq$
declare n integer; physical text := pgmq._resolve_queue(queue_name);
begin
  execute format($fmt$
    with del as (delete from pgmq.%I where msg_id = $1 returning *)
    insert into pgmq.%I (msg_id, read_ct, enqueued_at, vt, message)
    select msg_id, read_ct, enqueued_at, vt, message from del
  $fmt$, 'q_' || physical, 'a_' || physical) using msg_id;
  get diagnostics n = row_count;
  return n > 0;
end $pgmq$;

create or replace function pgmq.drop_queue(queue_name text) returns boolean language plpgsql security definer set search_path = pgmq, pg_catalog, public as $pgmq$
declare normalized text := pgmq._normalize_queue_name(queue_name); physical text;
begin
  select physical_name into physical from pgmq.meta where pgmq.meta.queue_name = normalized;
  if physical is null then return false; end if;
  execute format('drop table if exists pgmq.%I', 'q_' || physical);
  execute format('drop table if exists pgmq.%I', 'a_' || physical);
  delete from pgmq.meta where pgmq.meta.queue_name = normalized;
  return true;
end $pgmq$;

create or replace function pgmq.purge_queue(queue_name text) returns bigint language plpgsql security definer set search_path = pgmq, pg_catalog, public as $pgmq$
declare n bigint; physical text := pgmq._resolve_queue(queue_name);
begin
  execute format('delete from pgmq.%I', 'q_' || physical);
  get diagnostics n = row_count;
  return n;
end $pgmq$;

create or replace function pgmq.list_queues()
returns table(queue_name text, is_partitioned boolean, is_unlogged boolean, created_at timestamptz)
language sql security definer set search_path = pgmq, pg_catalog, public as $pgmq$
  select queue_name, is_partitioned, is_unlogged, created_at from pgmq.meta;
$pgmq$;

revoke all on all functions in schema pgmq from public, anon, authenticated;
grant execute on all functions in schema pgmq to service_role;
`;

export const PGMQ_PUBLIC_SQL = `
DO $pgmq_extension$
BEGIN
  IF to_regprocedure('pgmq.send(text,jsonb,integer)') IS NULL THEN
    EXECUTE 'CREATE EXTENSION IF NOT EXISTS pgmq';
  END IF;
END
$pgmq_extension$;

CREATE SCHEMA IF NOT EXISTS pgmq_public;
GRANT USAGE ON SCHEMA pgmq_public TO anon, authenticated, service_role;
CREATE SCHEMA IF NOT EXISTS supacloud_queue;
CREATE TABLE IF NOT EXISTS supacloud_queue.job_keys (
  queue_name text NOT NULL,
  job_key text NOT NULL,
  msg_id bigint NOT NULL,
  message jsonb NOT NULL,
  sleep_seconds integer NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (queue_name, job_key)
);
REVOKE ALL ON SCHEMA supacloud_queue FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON TABLE supacloud_queue.job_keys FROM PUBLIC, anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION pgmq_public.require_public_queue(queue_name text)
RETURNS text LANGUAGE plpgsql IMMUTABLE SET search_path = '' AS $$
DECLARE
  normalized_queue_name text := lower(btrim(queue_name));
BEGIN
  IF left(normalized_queue_name, char_length('supacloud_internal_')) = 'supacloud_internal_' THEN
    RAISE EXCEPTION 'SUPACLOUD_QUEUE_NAME_RESERVED' USING ERRCODE = '42501';
  END IF;
  IF queue_name IS NULL OR queue_name !~ '^[a-z0-9][a-z0-9_-]{0,127}$' THEN
    RAISE EXCEPTION 'SUPACLOUD_QUEUE_NAME_INVALID' USING ERRCODE = '22023';
  END IF;
  RETURN queue_name;
END;
$$;

CREATE OR REPLACE FUNCTION pgmq_public.require_seconds(value integer)
RETURNS integer LANGUAGE plpgsql IMMUTABLE SET search_path = '' AS $$
BEGIN
  IF value IS NULL OR value < 0 THEN
    RAISE EXCEPTION 'SUPACLOUD_QUEUE_SECONDS_INVALID' USING ERRCODE = '22023';
  END IF;
  RETURN value;
END;
$$;

CREATE OR REPLACE FUNCTION pgmq_public.require_read_count(value integer)
RETURNS integer LANGUAGE plpgsql IMMUTABLE SET search_path = '' AS $$
BEGIN
  IF value IS NULL OR value < 1 OR value > 10000 THEN
    RAISE EXCEPTION 'SUPACLOUD_QUEUE_COUNT_INVALID' USING ERRCODE = '22023';
  END IF;
  RETURN value;
END;
$$;

CREATE OR REPLACE FUNCTION pgmq_public.require_message_id(value bigint)
RETURNS bigint LANGUAGE plpgsql IMMUTABLE SET search_path = '' AS $$
BEGIN
  IF value IS NULL OR value < 1 THEN
    RAISE EXCEPTION 'SUPACLOUD_QUEUE_MESSAGE_ID_INVALID' USING ERRCODE = '22023';
  END IF;
  RETURN value;
END;
$$;

CREATE OR REPLACE FUNCTION pgmq_public.send(queue_name text, message jsonb, sleep_seconds integer DEFAULT 0)
RETURNS SETOF text LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path = ''
AS $$ SELECT receipt.msg_id::text FROM pgmq.send(pgmq_public.require_public_queue(queue_name), message, pgmq_public.require_seconds(sleep_seconds)) AS receipt(msg_id); $$;

CREATE OR REPLACE FUNCTION pgmq_public.send_batch(queue_name text, messages jsonb[], sleep_seconds integer DEFAULT 0)
RETURNS SETOF text LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path = ''
AS $$ SELECT receipt.msg_id::text FROM pgmq.send_batch(pgmq_public.require_public_queue(queue_name), messages, pgmq_public.require_seconds(sleep_seconds)) AS receipt(msg_id); $$;

CREATE OR REPLACE FUNCTION pgmq_public.send_idempotent(
  queue_name text, message jsonb, p_job_key text, sleep_seconds integer DEFAULT 0
)
RETURNS TABLE (msg_id text, created boolean) LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  normalized_queue text := pgmq_public.require_public_queue(queue_name);
  captured_delay integer := pgmq_public.require_seconds(sleep_seconds);
  inserted boolean;
  sent_id bigint;
  existing_id bigint;
  existing_message jsonb;
  existing_delay integer;
BEGIN
  IF p_job_key IS NULL OR p_job_key !~ '^[A-Za-z0-9_.:@/-]{1,200}$' THEN
    RAISE EXCEPTION 'SUPACLOUD_QUEUE_JOB_KEY_INVALID' USING ERRCODE = '22023';
  END IF;
  INSERT INTO supacloud_queue.job_keys(queue_name, job_key, msg_id, message, sleep_seconds)
  VALUES (normalized_queue, p_job_key, 0, message, captured_delay)
  ON CONFLICT ON CONSTRAINT job_keys_pkey DO NOTHING;
  inserted := FOUND;
  IF NOT inserted THEN
    SELECT keys.msg_id, keys.message, keys.sleep_seconds
      INTO existing_id, existing_message, existing_delay
    FROM supacloud_queue.job_keys AS keys
    WHERE keys.queue_name = normalized_queue AND keys.job_key = p_job_key;
    IF existing_message IS DISTINCT FROM message OR existing_delay IS DISTINCT FROM captured_delay THEN
      RAISE EXCEPTION 'SUPACLOUD_QUEUE_JOB_KEY_CONFLICT' USING ERRCODE = '22023';
    END IF;
    RETURN QUERY SELECT existing_id::text, false;
    RETURN;
  END IF;
  SELECT receipt.msg_id INTO STRICT sent_id
  FROM pgmq.send(normalized_queue, message, captured_delay) AS receipt(msg_id);
  UPDATE supacloud_queue.job_keys AS keys SET msg_id = sent_id
  WHERE keys.queue_name = normalized_queue AND keys.job_key = p_job_key;
  RETURN QUERY SELECT sent_id::text, true;
END;
$$;

CREATE OR REPLACE FUNCTION pgmq_public.read(queue_name text, sleep_seconds integer, n integer)
RETURNS TABLE (
  msg_id text, read_ct integer, enqueued_at timestamptz,
  last_read_at timestamptz, vt timestamptz, message jsonb, headers jsonb
) LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path = '' AS $$
  SELECT receipt.msg_id::text, receipt.read_ct, receipt.enqueued_at,
    (to_jsonb(receipt)->>'last_read_at')::timestamptz, receipt.vt,
    receipt.message, to_jsonb(receipt)->'headers'
  FROM pgmq.read(pgmq_public.require_public_queue(queue_name),
    pgmq_public.require_seconds(sleep_seconds), pgmq_public.require_read_count(n)) AS receipt;
$$;

CREATE OR REPLACE FUNCTION pgmq_public.pop(queue_name text)
RETURNS TABLE (
  msg_id text, read_ct integer, enqueued_at timestamptz,
  last_read_at timestamptz, vt timestamptz, message jsonb, headers jsonb
) LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path = '' AS $$
  SELECT receipt.msg_id::text, receipt.read_ct, receipt.enqueued_at,
    (to_jsonb(receipt)->>'last_read_at')::timestamptz, receipt.vt,
    receipt.message, to_jsonb(receipt)->'headers'
  FROM pgmq.pop(pgmq_public.require_public_queue(queue_name)) AS receipt;
$$;

CREATE OR REPLACE FUNCTION pgmq_public.archive(queue_name text, message_id bigint)
RETURNS boolean LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path = ''
AS $$ SELECT pgmq.archive(pgmq_public.require_public_queue(queue_name), pgmq_public.require_message_id(message_id)); $$;

CREATE OR REPLACE FUNCTION pgmq_public."delete"(queue_name text, message_id bigint)
RETURNS boolean LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path = ''
AS $$ SELECT pgmq.delete(pgmq_public.require_public_queue(queue_name), pgmq_public.require_message_id(message_id)); $$;

REVOKE ALL ON ALL FUNCTIONS IN SCHEMA pgmq_public FROM PUBLIC;
GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA pgmq_public TO anon, authenticated, service_role;
`;

export const PGMQ_SQL = `${PGMQ_CORE_SQL}\n${PGMQ_PUBLIC_SQL}`;

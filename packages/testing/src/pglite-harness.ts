/**
 * Lightweight single-version PG18 PGlite SQL & RLS unit-test micro-harness.
 *
 * Replaces the retired 40,000-line `@supacloud/lite` WASM runtime for fast,
 * zero-daemon TypeScript unit tests (ReBAC conformance, ZModel DDL/RLS diff,
 * single-RTT CTE ledger, and BunPostgresDialect verification).
 */
import { PGMQ_PUBLIC_SQL, PGMQ_SQL } from "./pgmq-sql";

export interface PgliteQueryResults<T = Record<string, unknown>> {
  readonly rows: T[];
  readonly affectedRows?: number;
}

export interface PgliteTestTx {
  query<T = Record<string, unknown>>(
    sql: string,
    params?: readonly unknown[],
  ): Promise<PgliteQueryResults<T>>;
  exec(sql: string): Promise<void>;
}

export interface PgliteTestEngine {
  query<T = Record<string, unknown>>(
    sql: string,
    params?: readonly unknown[],
  ): Promise<PgliteQueryResults<T>>;
  exec(sql: string): Promise<void>;
  transaction<T>(fn: (tx: PgliteTestTx) => Promise<T>): Promise<T>;
  close(): Promise<void>;
}

export interface PgliteRequestContext {
  readonly role: string;
  readonly claims?: Readonly<Record<string, unknown>>;
}

export type PgliteScopedQuerier = <T = Record<string, unknown>>(
  sql: string,
  params?: readonly unknown[],
) => Promise<PgliteQueryResults<T>>;

export interface PgliteMigrationFile {
  readonly name: string;
  readonly sql: string;
}

const INITIALIZE_UTC_SQL = `
ALTER DATABASE postgres SET timezone TO 'UTC';
SET TIME ZONE 'UTC';
`;

export const PGLITE_TEST_BOOTSTRAP_SQL = `
create schema if not exists extensions;
do $$
declare ext text;
begin
  foreach ext in array array[
    'uuid-ossp','pgcrypto','citext','pg_trgm','ltree','hstore','fuzzystrmatch','vector'
  ] loop
    begin
      execute format('create extension if not exists %I with schema extensions', ext);
    exception when others then
      null;
    end;
  end loop;
end $$;

create schema if not exists pgmq;
do $$
begin
  begin
    create extension if not exists pgmq with schema pgmq;
  exception when others then
    null;
  end;
end $$;

do $$
begin
  if not exists (
    select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace
    where p.proname = 'uuid_generate_v4' and n.nspname in ('public', 'extensions')
  ) then
    create function extensions.uuid_generate_v4() returns uuid
      language sql volatile as 'select gen_random_uuid()';
  end if;
  if not exists (
    select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace
    where n.nspname = 'extensions' and p.proname = 'moddatetime'
  ) then
    execute $fn$
      create function extensions.moddatetime() returns trigger language plpgsql as $mod$
      begin
        if TG_NARGS >= 1 then
          NEW := jsonb_populate_record(NEW, jsonb_build_object(TG_ARGV[0], now()));
        end if;
        return NEW;
      end
      $mod$
    $fn$;
  end if;
end $$;

do $$
begin
  execute 'alter database ' || quote_ident(current_database()) ||
          ' set search_path to "$user", public, extensions';
exception when others then
  null;
end $$;
set search_path to "$user", public, extensions;

do $$
begin
  if not exists (select from pg_roles where rolname = 'anon') then
    create role anon nologin noinherit;
  end if;
  if not exists (select from pg_roles where rolname = 'authenticated') then
    create role authenticated nologin noinherit;
  end if;
  if not exists (select from pg_roles where rolname = 'service_role') then
    create role service_role nologin noinherit bypassrls;
  end if;
end $$;

grant usage on schema extensions to anon, authenticated, service_role;
alter role anon set search_path to "$user", public, extensions;
alter role authenticated set search_path to "$user", public, extensions;
alter role service_role set search_path to "$user", public, extensions;

do $$
begin
  if to_regclass('supabase_migrations.schema_migrations') is null then
    grant usage on schema public to anon, authenticated, service_role;
    alter default privileges in schema public
      grant all on tables to anon, authenticated, service_role;
    alter default privileges in schema public
      grant all on sequences to anon, authenticated, service_role;
  end if;
end $$;

create schema if not exists auth;
create table if not exists auth.users (
  instance_id uuid default '00000000-0000-0000-0000-000000000000',
  id uuid primary key default gen_random_uuid(),
  aud text default 'authenticated',
  role text default 'authenticated',
  email text unique,
  encrypted_password text,
  email_confirmed_at timestamptz,
  raw_app_meta_data jsonb default '{}'::jsonb,
  raw_user_meta_data jsonb default '{}'::jsonb,
  is_super_admin boolean default false,
  created_at timestamptz default now(),
  updated_at timestamptz default now(),
  phone text unique,
  is_anonymous boolean default false
);
grant usage on schema auth to anon, authenticated, service_role;

create or replace function auth.jwt() returns jsonb
language sql stable as $$
  select coalesce(
    nullif(current_setting('request.jwt.claims', true), ''),
    '{}'
  )::jsonb
$$;

create or replace function auth.uid() returns uuid
language sql stable as $$
  select nullif(auth.jwt() ->> 'sub', '')::uuid
$$;

create or replace function auth.role() returns text
language sql stable as $$
  select coalesce(auth.jwt() ->> 'role', 'anon')
$$;

create or replace function auth.email() returns text
language sql stable as $$
  select auth.jwt() ->> 'email'
$$;

grant execute on function auth.jwt(), auth.uid(), auth.role(), auth.email()
  to anon, authenticated, service_role;

create schema if not exists storage;
create table if not exists storage.buckets (
  id text primary key,
  name text not null unique,
  owner uuid,
  owner_id text,
  public boolean default false,
  file_size_limit bigint,
  allowed_mime_types text[],
  created_at timestamptz default now(),
  updated_at timestamptz default now()
);
create table if not exists storage.objects (
  id uuid primary key default gen_random_uuid(),
  bucket_id text not null,
  name text not null,
  owner uuid,
  owner_id text,
  version text,
  metadata jsonb default '{}'::jsonb,
  created_at timestamptz default now(),
  updated_at timestamptz default now(),
  last_accessed_at timestamptz default now(),
  unique (bucket_id, name)
);
grant usage on schema storage to anon, authenticated, service_role;
grant select on storage.buckets to anon, authenticated, service_role;
grant all on storage.buckets to service_role;
grant all on storage.objects to anon, authenticated, service_role;

create or replace function storage.foldername(name text) returns text[]
language sql immutable as $$
  select (string_to_array(name, '/'))[1 : array_length(string_to_array(name, '/'), 1) - 1]
$$;
create or replace function storage.filename(name text) returns text
language sql immutable as $$
  select (string_to_array(name, '/'))[array_length(string_to_array(name, '/'), 1)]
$$;
create or replace function storage.extension(name text) returns text
language sql immutable as $$
  select reverse(split_part(reverse(storage.filename(name)), '.', 1))
$$;
alter table storage.objects enable row level security;

create schema if not exists supabase_migrations;
create table if not exists supabase_migrations.schema_migrations (
  version text primary key,
  name text,
  statements text[],
  applied_at timestamptz default now()
);
create table if not exists supabase_migrations.seed_files (
  path text primary key,
  hash text,
  applied_at timestamptz default now()
);

create schema if not exists realtime;
create table if not exists realtime.messages (
  id uuid not null default gen_random_uuid(),
  topic text not null,
  extension text not null,
  event text,
  payload jsonb,
  private boolean default false,
  inserted_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  primary key (id)
);
alter table realtime.messages enable row level security;
grant usage on schema realtime to anon, authenticated, service_role;
grant all on realtime.messages to anon, authenticated, service_role;

create table if not exists realtime.crdt_snapshots (
  topic text primary key,
  snapshot bytea not null,
  byte_length integer not null default 0,
  revision bigint not null default 1,
  inserted_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
alter table realtime.crdt_snapshots enable row level security;
revoke all on realtime.crdt_snapshots from public, anon, authenticated;
grant all on realtime.crdt_snapshots to service_role;

create or replace function realtime.topic() returns text
  language sql stable as $$ select nullif(current_setting('realtime.topic', true), '') $$;
create or replace function realtime.send(payload jsonb, event text, topic text, private boolean default true)
  returns void language plpgsql security definer as $$
begin
  perform pg_notify(
    'supacloud_realtime_broadcast',
    json_build_object('topic', topic, 'event', event, 'payload', payload, 'private', private)::text
  );
exception when others then
  null;
end $$;
grant execute on function realtime.topic() to anon, authenticated, service_role;
grant execute on function realtime.send(jsonb, text, text, boolean) to anon, authenticated, service_role;

do $$
begin
  if not exists (select 1 from pg_publication where pubname = 'supabase_realtime') then
    create publication supabase_realtime;
  end if;
exception when others then
  null;
end $$;
`;

/**
 * Create a single-version PG18 PGlite WASM engine for unit tests.
 */
export async function createPgliteTestEngine(dataDir?: string): Promise<PgliteTestEngine> {
  const { PGlite } = await import("@electric-sql/pglite");
  const [
    uuid_ossp,
    pgcrypto,
    citext,
    pg_trgm,
    ltree,
    hstore,
    fuzzystrmatch,
    pgmqExt,
    vectorExt,
  ] = await Promise.all([
    import("@electric-sql/pglite/contrib/uuid_ossp").then((m) => m.uuid_ossp),
    import("@electric-sql/pglite/contrib/pgcrypto").then((m) => m.pgcrypto),
    import("@electric-sql/pglite/contrib/citext").then((m) => m.citext),
    import("@electric-sql/pglite/contrib/pg_trgm").then((m) => m.pg_trgm),
    import("@electric-sql/pglite/contrib/ltree").then((m) => m.ltree),
    import("@electric-sql/pglite/contrib/hstore").then((m) => m.hstore),
    import("@electric-sql/pglite/contrib/fuzzystrmatch").then((m) => m.fuzzystrmatch),
    import("@electric-sql/pglite-pgmq")
      .then((m) => m.pgmq)
      .catch(() => undefined),
    import("@electric-sql/pglite-pgvector")
      .then((m) => m.vector)
      .catch(() => undefined),
  ]);

  const extensions: Record<string, NonNullable<typeof uuid_ossp>> = {
    uuid_ossp,
    pgcrypto,
    citext,
    pg_trgm,
    ltree,
    hstore,
    fuzzystrmatch,
    ...(pgmqExt ? { pgmq: pgmqExt } : {}),
    ...(vectorExt ? { vector: vectorExt } : {}),
  };

  const normalizedDir = !dataDir || dataDir === "memory://" ? undefined : dataDir;
  if (normalizedDir) {
    const fsSpec = "node:fs/promises";
    const { mkdir } = (await import(fsSpec)) as {
      mkdir(path: string, options?: { recursive?: boolean }): Promise<string | undefined>;
    };
    await mkdir(normalizedDir, { recursive: true });
  }
  const pg = new PGlite({
    ...(normalizedDir ? { dataDir: normalizedDir } : {}),
    extensions,
  });
  await pg.waitReady;
  await pg.exec(INITIALIZE_UTC_SQL);

  let closed = false;
  return {
    async query<T = Record<string, unknown>>(
      sql: string,
      params?: readonly unknown[],
    ): Promise<PgliteQueryResults<T>> {
      const res = await pg.query<T>(sql, params ? [...params] : undefined);
      return {
        rows: res.rows,
        ...(res.affectedRows === undefined ? {} : { affectedRows: res.affectedRows }),
      };
    },
    async exec(sql: string): Promise<void> {
      await pg.exec(sql);
    },
    async transaction<T>(fn: (tx: PgliteTestTx) => Promise<T>): Promise<T> {
      return (await pg.transaction(async (tx) =>
        fn({
          async query<R = Record<string, unknown>>(
            sql: string,
            params?: readonly unknown[],
          ): Promise<PgliteQueryResults<R>> {
            const res = await tx.query<R>(sql, params ? [...params] : undefined);
            return {
              rows: res.rows,
              ...(res.affectedRows === undefined ? {} : { affectedRows: res.affectedRows }),
            };
          },
          async exec(sql: string): Promise<void> {
            await tx.exec(sql);
          },
        }),
      )) as T;
    },
    async close(): Promise<void> {
      if (closed) return;
      closed = true;
      await pg.close();
    },
  };
}

/**
 * Supabase-compatible test database harness backed by single-version PG18 PGlite,
 * providing transactional `SET LOCAL role` + `request.jwt.claims` RLS scoping.
 */
export class PgliteTestDatabase {
  private constructor(public readonly engine: PgliteTestEngine) {}

  static async create(dataDir?: string): Promise<PgliteTestDatabase> {
    const engine = await createPgliteTestEngine(dataDir);
    try {
      await engine.exec(PGLITE_TEST_BOOTSTRAP_SQL);
      const pgmqCheck = await engine.query<{ extname: string }>(
        `SELECT extname FROM pg_extension WHERE extname = 'pgmq' LIMIT 1`,
      );
      await engine.exec(pgmqCheck.rows.length > 0 ? PGMQ_PUBLIC_SQL : PGMQ_SQL);
      return new PgliteTestDatabase(engine);
    } catch (error) {
      await engine.close().catch(() => {});
      throw error;
    }
  }

  async exec(sql: string): Promise<void> {
    await this.engine.exec(sql);
  }

  query<T = Record<string, unknown>>(
    sql: string,
    params?: readonly unknown[],
  ): Promise<PgliteQueryResults<T>> {
    return this.engine.query<T>(sql, params);
  }

  transaction<T>(fn: (q: PgliteScopedQuerier) => Promise<T>): Promise<T> {
    return this.engine.transaction((tx) => fn((sql, params) => tx.query(sql, params)));
  }

  async withContext<T>(
    ctx: PgliteRequestContext,
    fn: (q: PgliteScopedQuerier) => Promise<T>,
  ): Promise<T> {
    return this.engine.transaction(async (tx) => {
      const sub = typeof ctx.claims?.["sub"] === "string" ? ctx.claims["sub"] : "";
      const email = typeof ctx.claims?.["email"] === "string" ? ctx.claims["email"] : "";
      const roleClaim =
        typeof ctx.claims?.["role"] === "string" && ctx.claims["role"]
          ? ctx.claims["role"]
          : ctx.role;
      await tx.query(
        `SELECT set_config('role', $1, true),
                set_config('request.jwt.claims', $2, true),
                set_config('request.jwt.claim.role', $3, true),
                set_config('request.jwt.claim.sub', $4, true),
                set_config('request.jwt.claim.email', $5, true)`,
        [ctx.role, ctx.claims ? JSON.stringify(ctx.claims) : "", roleClaim, sub, email],
      );
      return fn((sql, params) => tx.query(sql, params));
    });
  }

  async runMigrations(
    migrations: readonly PgliteMigrationFile[],
    seedSql?: string,
  ): Promise<string[]> {
    const sorted = [...migrations].sort((a, b) =>
      a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
    );
    const history = await this.engine.query<{ version: string }>(
      `SELECT version FROM supabase_migrations.schema_migrations`,
    );
    const recorded = new Set(history.rows.map((r) => r.version));
    const applied: string[] = [];
    for (const migration of sorted) {
      const version = /^(\d+)/.exec(migration.name)?.[1] ?? migration.name;
      if (recorded.has(version)) continue;
      await this.engine.transaction(async (tx) => {
        await tx.exec(`SET search_path TO "$user", public, extensions`);
        await tx.exec(migration.sql);
        await tx.query(
          `INSERT INTO supabase_migrations.schema_migrations (version, name, statements) VALUES ($1, $2, $3)`,
          [version, migration.name, [migration.sql]],
        );
      });
      applied.push(migration.name);
    }
    if (seedSql && seedSql.trim().length > 0) {
      await this.engine.transaction(async (tx) => {
        await tx.exec(`SET search_path TO "$user", public, extensions`);
        await tx.exec(seedSql);
      });
      applied.push("seed.sql");
    }
    if (applied.length > 0) {
      await this.engine.exec(`SET search_path TO "$user", public, extensions`);
    }
    return applied;
  }

  async close(): Promise<void> {
    await this.engine.close();
  }
}

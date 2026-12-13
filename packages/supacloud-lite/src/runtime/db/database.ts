/**
 * The Database facade over a DbEngine: bootstraps a fresh database into a
 * Supabase-shaped project, applies migrations/seeds the way the Supabase CLI
 * does, introspects schema/functions (with caching), and drives the realtime
 * CDC pipeline. Everything above the engine (REST, auth, storage, realtime)
 * goes through this class.
 */
import { BOOTSTRAP_SQL, MINIMAL_BOOTSTRAP_SQL } from './bootstrap.js'
import { PGMQ_PUBLIC_SQL, PGMQ_SQL, WORKFLOWS_SQL, CRON_SQL, NET_SQL, EXT_COMPAT_SQL, VAULT_SQL } from './emulated.js'
import { rewriteMigrationSql } from './sql-compat.js'

// SupaCloud Lite's default session search_path (matches bootstrap + Supabase's, with
// the extensions schema on the path). Reset to this before each migration so a
// migration's own `SET search_path` can't leak across our single connection.
const DEFAULT_SEARCH_PATH_SQL = `set search_path to "$user", public, extensions`
import { createPgliteEngine } from './pglite-engine.js'
import type { DbEngine, EngineResults, EngineTx, EngineUnsubscribe } from './engine.js'
import { Mutex } from './engine.js'
import { isRecord } from '../validation.js'
import type { MigrationFile, RequestContext } from '../types.js'

/** One column of an introspected table. */
export interface ColumnInfo {
  name: string
  /** underlying pg type name (pg_type.typname / information_schema.udt_name). */
  udtName: string
  isNullable: boolean
  hasDefault: boolean
  isPrimaryKey: boolean
}

/** A foreign-key constraint, with source and target columns paired by position. */
export interface ForeignKey {
  constraintName: string
  srcSchema: string
  srcTable: string
  srcColumns: string[]
  tgtSchema: string
  tgtTable: string
  tgtColumns: string[]
}

/** An introspected table: its columns and primary-key column names. */
export interface TableInfo {
  schema: string
  name: string
  columns: ColumnInfo[]
  primaryKey: string[]
  /**
   * Column-sets with a uniqueness guarantee (each PRIMARY KEY / UNIQUE
   * constraint, columns in definition order). Used to decide embed cardinality:
   * a foreign key whose columns are a unique key on the referencing side is a
   * one-to-one relationship (Postrust serializes it as an object, not array).
   */
  uniqueKeys: string[][]
}

/** One argument of a database function. */
export interface FunctionArg {
  name: string
  type: string
}

/** An introspected database function (used to route RPC calls). */
export interface FunctionInfo {
  schema: string
  name: string
  returnsSet: boolean
  /** Explicit RETURNS TABLE outputs, including a single base/domain/enum column. */
  returnsTable: boolean
  returnType: string
  /** pg_type.typtype: b=base, c=composite, p=pseudo, d=domain, e=enum */
  returnTypType: string
  /** pg_proc.provolatile: v=volatile, s=stable, i=immutable. Volatile calls may run DDL. */
  volatility: string
  /** Leading input arguments without a PostgreSQL default. */
  requiredArgCount: number
  args: FunctionArg[]
}

/** Introspected shape of one schema: tables keyed by name, plus its foreign keys. */
export interface SchemaInfo {
  tables: Map<string, TableInfo>
  foreignKeys: ForeignKey[]
}

type LoadingEntry<T> = { promise: Promise<T>; token: symbol }

/** A function that runs a parameterized query, e.g. one bound to a transaction. */
export interface Querier {
  <T = unknown>(sql: string, params?: unknown[]): Promise<EngineResults<T>>
}

/**
 * A change-data-capture event for one row, shaped like Supabase Realtime's
 * `postgres_changes` payload. Emitted by the SQL trigger on the real engines
 * and synthesized in JS on pg-mem (see {@link Database.emitCdc}).
 */
export interface CdcEvent {
  schema: string
  table: string
  type: 'INSERT' | 'UPDATE' | 'DELETE'
  commit_timestamp: string
  /** post-image; null on DELETE (and on a payload that was too large). */
  record: Record<string, unknown> | null
  /** pre-image; null on INSERT (and on a payload that was too large). */
  old_record: Record<string, unknown> | null
  /** set when the row was dropped from the payload, e.g. 'Payload too large'. */
  errors?: string[]
}

/**
 * The database facade: wraps a {@link DbEngine} with bootstrap, migration
 * application, schema introspection (cached), and the realtime CDC pipeline.
 */
export class Database {
  private migrationMutex = new Mutex()
  private schemaCache = new Map<string, SchemaInfo>()
  private schemaLoading = new Map<string, LoadingEntry<SchemaInfo>>()
  private fnCache = new Map<string, FunctionInfo[]>()
  private fnLoading = new Map<string, LoadingEntry<FunctionInfo[]>>()
  private rlsLoading = new Map<string, LoadingEntry<Set<string>>>()
  private schemaCacheGeneration = 0
  private cdcListeners = new Set<(e: CdcEvent) => void>()
  private cdcStarting: Promise<void> | null = null
  private cdcStopping: Promise<void> | null = null
  private cdcUnsubscribe: EngineUnsubscribe | null = null

  private constructor(public engine: DbEngine, private strict = false) {}

  /**
   * Attach to an already-bootstrapped database without running the Lite
   * bootstrap. Use this for a managed project, where schema, roles and
   * extensions are owned by the project's own provisioning and migrations.
   */
  static attach(engine: DbEngine, opts?: { strict?: boolean }): Database {
    return new Database(engine, opts?.strict)
  }

  /** Create a Database on PGlite (default) or any custom DbEngine. */
  static async create(dataDirOrEngine?: string | DbEngine, opts?: { vaultKey?: string; strict?: boolean }): Promise<Database> {
    const engine =
      dataDirOrEngine && typeof dataDirOrEngine === 'object'
        ? dataDirOrEngine
        : await createPgliteEngine(dataDirOrEngine)
    try {
      if (engine.minimalBootstrap) {
        await engine.exec(MINIMAL_BOOTSTRAP_SQL)
      } else {
        await engine.exec(BOOTSTRAP_SQL)
        const pgmqExtension = await engine.query<{ extname: string }>(
          `select extname from pg_extension where extname = 'pgmq' limit 1`
        )
        await engine.exec(pgmqExtension.rows.length > 0 ? PGMQ_PUBLIC_SQL : PGMQ_SQL)
        await engine.exec(WORKFLOWS_SQL)
        await engine.exec(CRON_SQL)
        await engine.exec(NET_SQL)
        await engine.exec(EXT_COMPAT_SQL)
        await engine.exec(VAULT_SQL)
        if (opts?.vaultKey) {
          await engine.query(`select set_config('app.settings.vault_key', $1, false)`, [opts.vaultKey])
        }
      }
      return new Database(engine, opts?.strict)
    } catch (error) {
      try {
        await engine.close()
      } catch (cleanupError) {
        throw new AggregateError([error, cleanupError], 'database bootstrap and cleanup failed')
      }
      throw error
    }
  }

  /** Superuser query - used by auth/storage internals and introspection. */
  query<T = unknown>(sql: string, params?: unknown[]): Promise<EngineResults<T>> {
    return this.engine.query<T>(sql, params)
  }

  /** Run one or more SQL statements with no params (superuser). */
  exec(sql: string): Promise<unknown> {
    return this.engine.exec(sql)
  }

  /** Expose only the bound querier so a caller cannot accidentally escape the transaction. */
  transaction<T>(fn: (q: Querier) => Promise<T>): Promise<T> {
    return this.engine.transaction((tx) => fn((sql, params) => tx.query(sql, params)))
  }

  /**
   * Run `fn` inside a transaction with the request's Postgres role and JWT
   * claims applied via SET LOCAL - this is what makes RLS behave exactly
   * like hosted Supabase.
   */
  async withContext<T>(ctx: RequestContext, fn: (q: Querier) => Promise<T>): Promise<T> {
    return this.engine.transaction(async (tx: EngineTx) => {
      const sub = typeof ctx.claims?.['sub'] === 'string' ? ctx.claims['sub'] : ''
      const email = typeof ctx.claims?.['email'] === 'string' ? ctx.claims['email'] : ''
      const roleClaim = typeof ctx.claims?.['role'] === 'string' && ctx.claims['role']
        ? ctx.claims['role']
        : ctx.role
      await tx.query(
        `select set_config('role', $1, true),
                set_config('request.jwt.claims', $2, true),
                set_config('request.jwt.claim.role', $3, true),
                set_config('request.jwt.claim.sub', $4, true),
                set_config('request.jwt.claim.email', $5, true)`,
        [ctx.role, ctx.claims ? JSON.stringify(ctx.claims) : '', roleClaim, sub, email]
      )
      return fn((sql, params) => tx.query(sql, params))
    })
  }

  // ── Migrations (Supabase CLI conventions) ────────────────────────────

  /**
   * Apply any not-yet-recorded migrations (in lexicographic version order) and
   * an optional seed, each in its own transaction, then invalidate the schema
   * cache. Returns the names of what was applied this run.
   *
   * @throws whatever a migration throws, except on the pg-mem engine where an
   *   unsupported migration is skipped with a warning instead of aborting.
   */
  async runMigrations(migrations: MigrationFile[], seedSql?: string): Promise<string[]> {
    return this.migrationMutex.run(() => this.applyMigrations(migrations, seedSql))
  }

  private async applyMigrations(migrations: MigrationFile[], seedSql?: string): Promise<string[]> {
    const applied: string[] = []
    // Plain code-unit comparison (not localeCompare, which is locale-dependent
    // and can reorder `_`/digits) so migrations apply in the same order on every
    // machine, matching the Supabase CLI's lexicographic version ordering.
    const sorted = [...migrations].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
    // Validate the entire history before executing any new migration.
    const versions = new Set<string>()
    const history = await this.engine.query<unknown>(
      'select version, statements from supabase_migrations.schema_migrations'
    )
    const recorded = new Map<string, string[] | null>()
    for (const row of history.rows) {
      if (!isRecord(row) || typeof row['version'] !== 'string') throw new Error('invalid migration history record')
      const statements: unknown = row['statements']
      if (statements !== null && (!Array.isArray(statements) || !statements.every((sql: unknown) => typeof sql === 'string'))) {
        throw new Error(`invalid migration history SQL: ${row['version']}`)
      }
      recorded.set(row['version'], statements)
    }
    for (const migration of sorted) {
      const version = migration.name.match(/^(\d+)/)?.[1] ?? migration.name
      if (versions.has(version)) throw new Error(`duplicate migration version: ${version}`)
      versions.add(version)
    }
    for (const migration of sorted) {
      const version = migration.name.match(/^(\d+)/)?.[1] ?? migration.name
      if (recorded.has(version)) {
        const statements = recorded.get(version)
        if (!statements?.length) throw new Error(`migration history has no verifiable SQL: ${version}`)
        if (statements.join('\n') !== migration.sql) {
          throw new Error(`applied migration content mismatch: ${version}; add a forward migration instead`)
        }
      }
    }
    for (const m of sorted) {
      const version = m.name.match(/^(\d+)/)?.[1] ?? m.name
      if (recorded.has(version)) continue
      const applyMigration = () =>
        this.engine.transaction(async (tx) => {
          // The Supabase CLI applies each migration on a fresh connection, so a
          // top-level `SET search_path TO ''` in one file never leaks to the next.
          // SupaCloud Lite runs every migration on one connection, so reset to the
          // default first - otherwise a hardened migration's search_path change
          // breaks unqualified calls (e.g. gen_random_bytes) in later files.
          await tx.exec(DEFAULT_SEARCH_PATH_SQL)
          await tx.exec(rewriteMigrationSql(m.sql, this.strict))
          await tx.query(
            `insert into supabase_migrations.schema_migrations (version, name, statements)
             values ($1, $2, $3)`,
            [version, m.name, [m.sql]]
          )
        })
      try {
        await applyMigration()
        applied.push(m.name)
      } catch (e) {
        // The pgmem preview engine is a Postgres subset; a migration may use a
        // feature it doesn't implement. Skip it (with a warning) rather than
        // aborting startup, so the rest of the schema still comes up for local dev.
        if (this.engine.minimalBootstrap) {
          console.warn(
            `  [pgmem] skipped migration ${m.name}: ${(e as Error)?.message?.split('\n')[0] ?? e}`
          )
          continue
        }
        throw e
      }
    }
    if (seedSql) {
      const hash = await sha256Hex(seedSql)
      const seen = await this.engine.query(
        `select 1 from supabase_migrations.seed_files where path = 'supabase/seed.sql' and hash = $1`,
        [hash]
      )
      if (seen.rows.length === 0) {
        await this.engine.transaction(async (tx) => {
          await tx.exec(DEFAULT_SEARCH_PATH_SQL)
          await tx.exec(rewriteMigrationSql(seedSql, this.strict))
          await tx.query(
            `insert into supabase_migrations.seed_files (path, hash) values ('supabase/seed.sql', $1)
             on conflict (path) do update set hash = excluded.hash, applied_at = now()`,
            [hash]
          )
        })
        applied.push('seed.sql')
      }
    }
    if (applied.length > 0) {
      // a migration/seed may have left the session search_path at '' - restore
      // the default so runtime queries resolve extension functions unqualified
      await this.engine.exec(DEFAULT_SEARCH_PATH_SQL)
      this.invalidateSchemaCache()
    }
    return applied
  }

  /** Every migration recorded as applied, oldest version first. */
  async listAppliedMigrations(): Promise<{ version: string; name: string | null }[]> {
    const res = await this.engine.query<{ version: string; name: string | null }>(
      `select version, name from supabase_migrations.schema_migrations order by version`
    )
    return res.rows
  }

  // ── Introspection ────────────────────────────────────────────────────

  /** Drop all cached introspection; call after any DDL changes the schema. */
  invalidateSchemaCache(): void {
    this.schemaCacheGeneration++
    this.schemaCache.clear()
    this.schemaLoading.clear()
    this.fnCache.clear()
    this.fnLoading.clear()
    this.rlsCache.clear()
    this.rlsLoading.clear()
  }

  private rlsCache = new Map<string, Set<string>>()

  /** Names of tables in `schema` that have row-level security enabled. */
  async getRlsTables(schema: string): Promise<Set<string>> {
    const cached = this.rlsCache.get(schema)
    if (cached) return cached
    const loading = this.rlsLoading.get(schema)
    if (loading) return await loading.promise
    const generation = this.schemaCacheGeneration
    const token = Symbol()
    const pending = this.loadRlsTables(schema)
    this.rlsLoading.set(schema, { promise: pending, token })
    try {
      const tables = await pending
      if (this.schemaCacheGeneration === generation) this.rlsCache.set(schema, tables)
      return tables
    } finally {
      if (this.rlsLoading.get(schema)?.token === token) this.rlsLoading.delete(schema)
    }
  }

  private async loadRlsTables(schema: string): Promise<Set<string>> {
    const res = await this.engine.query<{ relname: string }>(
      `select c.relname from pg_class c
       join pg_namespace n on n.oid = c.relnamespace
       where n.nspname = $1 and c.relrowsecurity = true`,
      [schema]
    )
    return new Set(res.rows.map((r) => r.relname))
  }

  /** Introspect a schema's tables, columns, PKs, and FKs. Cached per schema. */
  async getSchemaInfo(schema: string): Promise<SchemaInfo> {
    const cached = this.schemaCache.get(schema)
    if (cached) return cached
    const loading = this.schemaLoading.get(schema)
    if (loading) return await loading.promise
    const generation = this.schemaCacheGeneration
    const token = Symbol()
    const pending = this.loadSchemaInfo(schema)
    this.schemaLoading.set(schema, { promise: pending, token })
    try {
      const info = await pending
      if (this.schemaCacheGeneration === generation) this.schemaCache.set(schema, info)
      return info
    } finally {
      if (this.schemaLoading.get(schema)?.token === token) this.schemaLoading.delete(schema)
    }
  }

  private async loadSchemaInfo(schema: string): Promise<SchemaInfo> {
    const cols = await this.engine.query<{
      table_name: string
      column_name: string
      udt_name: string
      is_nullable: string
      has_default: boolean
    }>(
      `select table_name, column_name, udt_name, is_nullable,
              column_default is not null as has_default
       from information_schema.columns
       where table_schema = $1
       order by ordinal_position`,
      [schema]
    )

    const pks = await this.engine.query<{ table_name: string; column_name: string }>(
      `select kcu.table_name, kcu.column_name
       from information_schema.table_constraints tc
       join information_schema.key_column_usage kcu
         on kcu.constraint_name = tc.constraint_name
        and kcu.constraint_schema = tc.constraint_schema
       where tc.constraint_type = 'PRIMARY KEY' and tc.table_schema = $1`,
      [schema]
    )

    // PRIMARY KEY + UNIQUE constraints, grouped per constraint (in column order)
    // so embed cardinality can tell one-to-one from one-to-many.
    const uniq = await this.engine.query<{
      table_name: string
      constraint_name: string
      column_name: string
      ordinal: number
    }>(
      `select kcu.table_name, kcu.constraint_name, kcu.column_name, kcu.ordinal_position as ordinal
       from information_schema.table_constraints tc
       join information_schema.key_column_usage kcu
         on kcu.constraint_name = tc.constraint_name
        and kcu.constraint_schema = tc.constraint_schema
       where tc.constraint_type in ('PRIMARY KEY', 'UNIQUE') and tc.table_schema = $1
       order by kcu.constraint_name, kcu.ordinal_position`,
      [schema]
    )
    // table -> constraint -> ordered column list
    const uniqByTable = new Map<string, Map<string, string[]>>()
    for (const u of uniq.rows) {
      let byConstraint = uniqByTable.get(u.table_name)
      if (!byConstraint) {
        byConstraint = new Map()
        uniqByTable.set(u.table_name, byConstraint)
      }
      let columns = byConstraint.get(u.constraint_name)
      if (!columns) {
        columns = []
        byConstraint.set(u.constraint_name, columns)
      }
      columns.push(u.column_name)
    }

    const fks = await this.engine.query<{
      constraint_name: string
      src_schema: string
      src_table: string
      src_column: string
      tgt_schema: string
      tgt_table: string
      tgt_column: string
      ordinal: number
    }>(
      `select
         tc.constraint_name,
         tc.table_schema as src_schema, tc.table_name as src_table,
         kcu.column_name as src_column,
         ccu.table_schema as tgt_schema, ccu.table_name as tgt_table,
         ccu.column_name as tgt_column,
         kcu.ordinal_position as ordinal
       from information_schema.table_constraints tc
       join information_schema.key_column_usage kcu
         on kcu.constraint_name = tc.constraint_name
        and kcu.constraint_schema = tc.constraint_schema
       join information_schema.constraint_column_usage ccu
         on ccu.constraint_name = tc.constraint_name
        and ccu.constraint_schema = tc.constraint_schema
       where tc.constraint_type = 'FOREIGN KEY'
         and (tc.table_schema = $1 or ccu.table_schema = $1)
       order by tc.constraint_name, kcu.ordinal_position`,
      [schema]
    )

    const pkSet = new Map<string, Set<string>>()
    for (const pk of pks.rows) {
      let columns = pkSet.get(pk.table_name)
      if (!columns) {
        columns = new Set()
        pkSet.set(pk.table_name, columns)
      }
      columns.add(pk.column_name)
    }

    const tables = new Map<string, TableInfo>()
    for (const c of cols.rows) {
      let table = tables.get(c.table_name)
      if (!table) {
        table = {
          schema,
          name: c.table_name,
          columns: [],
          primaryKey: [...(pkSet.get(c.table_name) ?? [])],
          uniqueKeys: [...(uniqByTable.get(c.table_name)?.values() ?? [])],
        }
        tables.set(c.table_name, table)
      }
      table.columns.push({
        name: c.column_name,
        udtName: c.udt_name,
        isNullable: c.is_nullable === 'YES',
        hasDefault: c.has_default,
        isPrimaryKey: pkSet.get(c.table_name)?.has(c.column_name) ?? false,
      })
    }

    const fkMap = new Map<string, ForeignKey>()
    for (const fk of fks.rows) {
      let entry = fkMap.get(fk.constraint_name)
      if (!entry) {
        entry = {
          constraintName: fk.constraint_name,
          srcSchema: fk.src_schema,
          srcTable: fk.src_table,
          srcColumns: [],
          tgtSchema: fk.tgt_schema,
          tgtTable: fk.tgt_table,
          tgtColumns: [],
        }
        fkMap.set(fk.constraint_name, entry)
      }
      if (!entry.srcColumns.includes(fk.src_column)) entry.srcColumns.push(fk.src_column)
      if (!entry.tgtColumns.includes(fk.tgt_column)) entry.tgtColumns.push(fk.tgt_column)
    }

    const info: SchemaInfo = { tables, foreignKeys: [...fkMap.values()] }
    return info
  }

  /**
   * Relations in `schema` the given role may `SELECT`.
   *
   * Used by the OpenAPI root document: Postrust advertises what the caller's
   * role can reach, not what merely exists, so an `anon` key must not learn the
   * shape of tables it cannot read. The role arrives validated and is bound,
   * never interpolated.
   *
   * The `CASE` guard matters: `has_table_privilege` raises `role does not
   * exist`, so an unknown role would turn the root document into a 500. `CASE`
   * is evaluated lazily, so the function is never called for a missing role and
   * the result fails closed to an empty set.
   */
  async listAccessibleRelations(schema: string, role: string): Promise<Set<string>> {
    const res = await this.engine.query<{ name: string }>(
      `select c.relname as name
       from pg_class c
       join pg_namespace n on n.oid = c.relnamespace
       where n.nspname = $1
         and c.relkind in ('r', 'v', 'm', 'p', 'f')
         and case when exists (select 1 from pg_roles r where r.rolname = $2)
                  then has_table_privilege($2, c.oid, 'SELECT')
                  else false end`,
      [schema, role]
    )
    return new Set(res.rows.map((row) => row.name))
  }

  /**
   * Every function in a schema, with overloads kept distinct.
   *
   * With a `role`, only overloads that role may `EXECUTE` are returned, and the
   * filter is applied per `pg_proc` row. Filtering by function *name* would keep
   * an executable overload and leak the argument shape of a sibling the caller
   * cannot call. The role guard mirrors {@link listAccessibleRelations}.
   */
  async listFunctions(schema: string, options: { role?: string } = {}): Promise<FunctionInfo[]> {
    const role = options.role
    const privilege = role === undefined
      ? ''
      : `
         and case when exists (select 1 from pg_roles r where r.rolname = $2)
                  then has_function_privilege($2, p.oid, 'EXECUTE')
                  else false end`
    const res = await this.engine.query<{
      name: string
      returns_set: boolean
      returns_table: boolean
      return_type: string
      return_typtype: string
      volatility: string
      required_arg_count: number
      input_args: FunctionArg[]
    }>(
      `select p.proname as name, p.proretset as returns_set,
              coalesce('t' = any(p.proargmodes), false) as returns_table,
              t.typname as return_type, t.typtype as return_typtype,
              p.provolatile as volatility,
              p.pronargs - p.pronargdefaults as required_arg_count,
              coalesce((
                select json_agg(json_build_object(
                  'name', coalesce(a.name, ''),
                  'type', format_type(a.type, null)
                ) order by a.ordinal)
                from unnest(coalesce(p.proallargtypes, p.proargtypes::oid[]),
                            p.proargnames, p.proargmodes)
                  with ordinality as a(type, name, mode, ordinal)
                where a.mode is null or a.mode in ('i', 'b', 'v')
              ), '[]'::json) as input_args
       from pg_proc p
       join pg_namespace n on n.oid = p.pronamespace
       join pg_type t on t.oid = p.prorettype
       where n.nspname = $1${privilege}
       order by p.proname, p.oid`,
      role === undefined ? [schema] : [schema, role]
    )
    return res.rows.map((r) => ({
      schema,
      name: r.name,
      returnsSet: r.returns_set,
      returnsTable: r.returns_table,
      returnType: r.return_type,
      returnTypType: r.return_typtype,
      volatility: r.volatility,
      requiredArgCount: r.required_arg_count,
      args: r.input_args,
    }))
  }

  /**
   * All overloads of a function by schema + name (cached). Multiple rows mean
   * the name is overloaded on argument types.
   */
  async getFunctions(schema: string, name: string): Promise<FunctionInfo[]> {
    const key = `${schema}.${name}`
    const cached = this.fnCache.get(key)
    if (cached) return cached
    const loading = this.fnLoading.get(key)
    if (loading) return await loading.promise
    const generation = this.schemaCacheGeneration
    const token = Symbol()
    const pending = this.loadFunctions(schema, name)
    this.fnLoading.set(key, { promise: pending, token })
    try {
      const functions = await pending
      if (this.schemaCacheGeneration === generation) this.fnCache.set(key, functions)
      return functions
    } finally {
      if (this.fnLoading.get(key)?.token === token) this.fnLoading.delete(key)
    }
  }

  private async loadFunctions(schema: string, name: string): Promise<FunctionInfo[]> {
    const res = await this.engine.query<{
      name: string
      returns_set: boolean
      returns_table: boolean
      return_type: string
      return_typtype: string
      volatility: string
      required_arg_count: number
      input_args: FunctionArg[]
    }>(
      `select p.proname as name, p.proretset as returns_set,
              coalesce('t' = any(p.proargmodes), false) as returns_table,
              t.typname as return_type, t.typtype as return_typtype,
              p.provolatile as volatility,
              p.pronargs - p.pronargdefaults as required_arg_count,
              coalesce((
                select json_agg(json_build_object(
                  'name', coalesce(a.name, ''),
                  'type', format_type(a.type, null)
                ) order by a.ordinal)
                from unnest(coalesce(p.proallargtypes, p.proargtypes::oid[]),
                            p.proargnames, p.proargmodes)
                  with ordinality as a(type, name, mode, ordinal)
                where a.mode is null or a.mode in ('i', 'b', 'v')
              ), '[]'::json) as input_args
       from pg_proc p
       join pg_namespace n on n.oid = p.pronamespace
       join pg_type t on t.oid = p.prorettype
       where n.nspname = $1 and p.proname = $2`,
      [schema, name]
    )
    const fns = res.rows.map((r) => ({
      schema,
      name: r.name,
      returnsSet: r.returns_set,
      returnsTable: r.returns_table,
      returnType: r.return_type,
      returnTypType: r.return_typtype,
      volatility: r.volatility,
      requiredArgCount: r.required_arg_count,
      args: r.input_args,
    }))
    return fns
  }

  // ── Realtime CDC ─────────────────────────────────────────────────────

  /** Idempotently attach the CDC notify trigger to a table (real engines only). */
  async ensureCdcTrigger(schema: string, table: string): Promise<void> {
    const s = quoteIdent(schema)
    const t = quoteIdent(table)
    await this.engine.exec(`
      do $$ begin
        if not exists (
          select from pg_trigger tg
          join pg_class c on c.oid = tg.tgrelid
          join pg_namespace n on n.oid = c.relnamespace
          where tg.tgname = 'supacloud_lite_cdc'
            and n.nspname = ${quoteLiteral(schema)}
            and c.relname = ${quoteLiteral(table)}
        ) then
          create trigger supacloud_lite_cdc
            after insert or update or delete on ${s}.${t}
            for each row execute function supacloud_lite.cdc_notify();
        end if;
      end $$;
    `)
  }

  /**
   * Register a CDC listener; the first call starts the single LISTEN on the
   * shared `supacloud_lite_cdc` channel. Returns an unsubscribe fn.
   */
  async onCdcEvent(cb: (e: CdcEvent) => void): Promise<() => Promise<void>> {
    this.cdcListeners.add(cb)
    try {
      await this.startCdcListener()
    } catch (error) {
      this.cdcListeners.delete(cb)
      throw error
    }
    return async () => {
      if (!this.cdcListeners.delete(cb) || this.cdcListeners.size > 0) return
      await this.stopCdcListener()
    }
  }

  private async startCdcListener(): Promise<void> {
    if (this.cdcStopping) await this.cdcStopping
    if (this.cdcUnsubscribe) return
    const starting = this.cdcStarting ?? this.attachCdcListener()
    this.cdcStarting = starting
    try {
      await starting
    } finally {
      if (this.cdcStarting === starting) this.cdcStarting = null
    }
  }

  private async attachCdcListener(): Promise<void> {
    this.cdcUnsubscribe = await this.engine.listen('supacloud_lite_cdc', (payload) => {
      try {
        const event = JSON.parse(payload) as CdcEvent
        for (const listener of this.cdcListeners) listener(event)
      } catch {
        // malformed payload - drop
      }
    })
  }

  private async stopCdcListener(): Promise<void> {
    const unsubscribe = this.cdcUnsubscribe
    if (!unsubscribe) return
    this.cdcUnsubscribe = null
    const stopping = Promise.resolve().then(unsubscribe)
    this.cdcStopping = stopping
    try {
      await stopping
    } finally {
      if (this.cdcStopping === stopping) this.cdcStopping = null
    }
  }

  /**
   * True when the engine can't run the trigger + `pg_notify` CDC pipeline
   * (pg-mem has no triggers/LISTEN/NOTIFY). For those engines the REST layer
   * synthesizes change events in JS via {@link emitCdc}, since every write goes
   * through it in-process.
   */
  get jsCdc(): boolean {
    return !!this.engine.minimalBootstrap
  }

  /**
   * Feed synthetic CDC events into the same listener set the trigger path uses,
   * so realtime `postgres_changes` and database webhooks fire on engines without
   * triggers/NOTIFY (pg-mem). Called by the REST handler after a committed
   * mutation, one event per affected row.
   *
   * NOTE: these engines have no RLS, so events are delivered unfiltered - the
   * per-subscriber row check in the realtime layer is a no-op here.
   */
  emitCdc(
    meta: { schema: string; table: string; type: CdcEvent['type'] },
    rows: Record<string, unknown>[]
  ): void {
    if (this.cdcListeners.size === 0 || rows.length === 0) return
    const commit_timestamp = new Date().toISOString()
    for (const row of rows) {
      const record = meta.type === 'DELETE' ? null : row
      const old_record = meta.type === 'DELETE' ? row : null
      let event: CdcEvent = { ...meta, commit_timestamp, record, old_record }
      // mirror the trigger's ~8kB pg_notify payload cap
      if (JSON.stringify(record ?? old_record ?? {}).length > 7500) {
        event = { ...event, record: null, old_record: null, errors: ['Payload too large'] }
      }
      for (const listener of this.cdcListeners) listener(event)
    }
  }

  /** Close the underlying engine and its connection. */
  async close(): Promise<void> {
    await this.engine.close()
  }
}

/** Parse pg_get_function_identity_arguments output: "a integer, b text[]". */
export function parseIdentityArgs(identity: string): FunctionArg[] {
  if (!identity.trim()) return []
  const parts: string[] = []
  let depth: number = 0
  let current: string = ''
  for (const ch of identity) {
    if (ch === '(') depth++
    if (ch === ')') depth--
    if (ch === ',' && depth === 0) {
      parts.push(current)
      current = ''
    } else {
      current += ch
    }
  }
  if (current.trim()) parts.push(current)
  return parts.map((part) => {
    const tokens = part.trim().split(/\s+/)
    while (tokens.length > 1 && ['IN', 'OUT', 'INOUT', 'VARIADIC'].includes(tokens[0] ?? '')) {
      tokens.shift()
    }
    const first = tokens[0]
    if (first === undefined || first === '') throw new Error('invalid function identity argument')
    if (tokens.length === 1) return { name: '', type: first }
    const name = first.replace(/^"|"$/g, '')
    return { name, type: tokens.slice(1).join(' ') }
  })
}

/**
 * Double-quote an identifier for safe interpolation into SQL.
 * @throws if the name contains a NUL, which Postgres identifiers can't hold.
 */
export function quoteIdent(name: string): string {
  if (name.includes('\0')) throw new Error('invalid identifier')
  return `"${name.replaceAll('"', '""')}"`
}

/** Single-quote a string literal for safe interpolation into SQL. */
export function quoteLiteral(value: string): string {
  return `'${value.replaceAll("'", "''")}'`
}

async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text))
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('')
}

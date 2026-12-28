# ZenStack v3 ZModel & Bun SQL Adapter Architecture

[English](zenstack-upgrade.md) | [简体中文](zenstack-upgrade.zh-CN.md)

Status: Production mainline architecture (`@supacloud/db` + `@supacloud/db-zenstack` + `@supacloud/model-tooling`).

For day-to-day workflows, see the [Application Framework & Native Host Guide](../application-framework.md) and [Database Governance, ZModel RLS & Environment Promotion](../database-governance.md).

## 1. Package Boundaries & Separation of Concerns

Model-driven applications treat `zenstack/schema.zmodel` as the single source of truth for relational schemas, row-level policies, and full-stack metadata (`@pii`, `@ui`, `supacloud:transitions`, `supacloud:approval`, `supacloud:outbox`, `supacloud:hybridSearch`):

| Layer | Package Owner | Owns | Explicitly Forbidden |
| --- | --- | --- | --- |
| Runtime DB Contracts & Driver | `@supacloud/db` (`/bun`, `/model-contract`) | `createBunSqlHost` pool lifecycle, Kysely PostgreSQL dialect bridge, durable `@Command` receipt/audit table schemas, and zero-`eval` portable bundling | Depending on ZenStack or eagerly importing native/WASM `libpg-query` from runtime entrypoints |
| Offline SQL & Catalog Governance | `@supacloud/db` (governance subpaths) & `crates/db-governance` | Lazy on-demand `libpg-query` loading, canonical RLS predicate equivalence proofs (`reconcilePolicyRls`), and `.supacloud/db-governance.lock.json` verification | Entering production Edge Function runtime closures |
| ZModel / Policy Runtime Adapter | `@supacloud/db-zenstack` | `createZenStackDatabase`, identity-bound read facade `models`, and transactional write facade `session.transaction` | Exposing raw unguarded ORM clients or entering the Rust control-plane dependency tree |
| Build-Time Model Compilation & Introspection | `@supacloud/model-tooling` | `supacloud-model generate / check / pull`, `ZModelIR` extraction, and `.zmodel` language-service tooling | Shipping outside `devDependencies` into production runtime images |

## 2. Trusted Host Binding & Five Transactional Primitives

Inside a trusted composition root (default `src/host`, guarded by the `trustedHosts` allowlist in `database.sources.json`), `createZenStackDatabase(schema, pool, {})` binds a verified request/job identity via `forIdentity(identity)` and returns read-only `models` plus `commandStore`. Feature modules under `src/features/**` are blocked from importing raw host pools or bypassing policy enforcement and import only `@supacloud/db/model-contract` interfaces.

Within the `@Command` transaction lifecycle, `session.transaction` exposes exactly five governed primitives and invalidates itself immediately upon commit or rollback:

1. **`db`**: Identity-bound model read/write delegate (closure-isolated so callers cannot extract an unguarded client or disable policies).
2. **`lock(keys)`**: Acquires transaction-scoped advisory locks (`pg_advisory_xact_lock`) on deduplicated, sorted business keys (1–16 non-empty keys, `<= 200` chars each) on the pinned connection, releasing automatically at transaction end and preventing lock-order deadlocks.
3. **`readFunction(name, args)`**: Invokes a schema-qualified read-only SQL function after verifying in `pg_proc` that the function exists uniquely with `provolatile IN ('s', 'i')` (rejecting `VOLATILE` functions and system schemas), executing with bound parameters on the active transaction connection.
4. **`readFunctionByRow(name, row)`**: Verifies a single-column primary key and composite row-type signature, fetches the target row under the active transaction and RLS context, and passes it to a `STABLE`/`IMMUTABLE` row-projection function (failing closed on zero or multiple rows).
5. **`callFunction(name, args, options)`**: Governed write-path SQL bridge requiring `SECURITY DEFINER`, an explicit `$user`-free `search_path`, `EXECUTE` privilege for the current role, and an allowlisted schema—committing or rolling back atomically alongside model writes, receipts, and audit rows.

When mounting generic read-only admin resources on `@supacloud/host`, applications expose only explicit TypeBox-validated `GET`/`HEAD` endpoints over the identity-bound `models` facade—never auto-generated CRUD write routes.

## 3. Standard Model Evolution & Migration Delivery Flow

1. Edit `zenstack/schema.zmodel` with explicit `@@allow` / `@@deny` policies and domain annotations.
2. Regenerate and verify model and database source contracts (committing `.zmodel`, `zenstack/generated/`, `generated/`, and `db/` artifacts together):

   ```sh
   bun run db:generate
   bun run db:check
   ```

3. For existing databases without a ZModel baseline, introspect safely through the control plane (without exposing `DATABASE_URL` or public DB ports to developer machines), review and author policies, then promote into `zenstack/schema.zmodel`:

   ```sh
   bun run db:pull -- --candidate output/database-audit/baseline.zmodel
   bun run db:plan
   bun run db:apply -- --approved_digest <reviewed-digest>
   ```

4. All schema and RLS policy changes converge into reviewed forward-only SQL migrations planned and applied through the single platform migration ledger; never run `prisma migrate`, `zenstack db push`, or mutate already-applied migration files.

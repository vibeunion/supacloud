# Database Governance, ZModel RLS & Environment Promotion

[English](database-governance.md) | [简体中文](database-governance.zh-CN.md)

SupaCloud governs PostgreSQL Row-Level Security (`ENABLE` + `FORCE ROW LEVEL SECURITY`), role/column grants, RPC catalogs, operation ownership, and forward SQL migrations as statically verified build artifacts rather than ad-hoc runtime scripts.

For the underlying architectural decisions, see [architecture/database-contract.md](architecture/database-contract.md) and [architecture/zenstack-upgrade.md](architecture/zenstack-upgrade.md).

## 1. `@supacloud/db` Subpath Architecture (Runtime vs. Governance Split)

`@supacloud/db` separates zero-eval production runtime primitives from offline SQL AST governance so backend and Edge Function bundles remain compact and portable across Bun, Vite, and esbuild without bundling native/WASM SQL parsers:

| Subpath Export | Plane | Contents & Dependency Boundary |
| --- | --- | --- |
| `@supacloud/db` / `./runtime` / `./bun` / `./bun-dialect` | Production Runtime | `createBunSqlHost` bounded pool lifecycle, URL boundary validation, Kysely PostgreSQL dialect over Bun SQL, and `supacloud_commands.execution_receipts` / `execution_audit` persistence. Zero ZenStack dependency; zero `libpg-query` load |
| `@supacloud/db/model-contract` | Domain Type Boundary | Backend-neutral identity-bound read (`ModelReadClient`) and transaction (`session.transaction`) ports consumed by feature modules |
| `@supacloud/db/governance` / `./sql-analysis` / `./source-contracts` | Offline Build & CI | Lazily loads `libpg-query` for SQL AST parsing, `normalizePgPolicyExpr` RLS equivalence proofs, FK index checks, RPC catalog checks, and `.supacloud/db-governance.lock.json` verification |
| `@supacloud/db-zenstack` (`./zenstack` / `./model` re-exports) | Trusted Host Adapter | `createZenStackDatabase` binding compiled `ZModelIR` (`zenstack/schema.zmodel`) to `createBunSqlHost` inside reviewed `trustedHosts` (`src/host`) |

## 2. Authoring Declarative `db/modules.ts` & ZModel RLS

1. **Declare Models & Multi-Role Policies in `zenstack/schema.zmodel`**:
   - Row-level `@@allow` / `@@deny` rules compile into multi-role (`anon`, `authenticated`) PostgreSQL RLS policies using `(SELECT auth.uid())` InitPlan wrapping plus **`FORCE ROW LEVEL SECURITY`**.
   - Static field-level `@deny("read" | "update", true)` compiles into column-scoped `REVOKE SELECT/UPDATE ("col")` statements.
   - Complex custom SQL predicates opt into `@@meta("supacloud:rls", "sql")` and keep AST-diffed policies in `db/policies/<table>.sql`.

2. **Declare Table Ownership & RPC Boundaries in `db/modules.ts`**:

```ts
import { defineDatabaseModule } from "@supacloud/db/governance";

export const ordersDbModule = defineDatabaseModule({
  name: "orders",
  tables: ["public.orders", "public.order_items"],
  forceRls: true,
  operationOwnership: {
    "public.orders": {
      select: "postrust-data-api",
      insert: "durable-command",
      update: "durable-command",
      delete: "durable-command",
    },
  },
  functions: ["public.match_orders_hybrid"],
});
```

3. **Enable Compiler Governance in `supacloud.config.ts`**:

```ts
export default defineSupacloudConfig({
  governance: "enterprise",
  databaseGovernance: {
    mode: "check",
    ownership: "enforce",
  },
});
```

4. **Generate & Lock Contracts (`.supacloud/db-governance.lock.json`)**:

```bash
bun run db:generate
bun run db:check
```

## 3. CLI Inspection, Catalog Reconcile & Environment Promotion

Use `supacloud db` for bounded AI context, static SQL linting, live catalog verification, and digest-pinned forward migration promotion (`Local -> Staging -> Production`):

```bash
# Bounded AI schema/RPC context & offline SQL lint
supacloud db context --root . --module_file db/modules.ts --module orders
supacloud db lint --root . --module_file db/modules.ts
supacloud db explain --target public.orders --module_file db/modules.ts

# Reconcile declared RLS, FORCE RLS, and role grants against local Standalone
supacloud db module_check --lite --project_dir .
supacloud db role_check --schema public

# Remote migration dry-run plan and approved-digest execution (zero exposed DATABASE_URL)
supacloud --env staging db plan --dir supabase/migrations
supacloud --env staging db apply --dir supabase/migrations --approved_digest <sha256-digest>
```

### Forward-Only & Expand-Migrate-Contract Rules

- Never edit an already-applied file in `supabase/migrations/`, never mutate `supabase_migrations.schema_migrations` via raw SQL, and never run `prisma migrate` or `zenstack db push`.
- Destructive DDL (`DROP TABLE`, `DROP COLUMN`, narrowing `ALTER COLUMN TYPE`) is flagged by `supacloud-opsd`'s dollar-quote-aware SQL lexer and blocked with `409 DESTRUCTIVE_MIGRATION_REQUIRES_APPROVAL` unless explicitly approved after completing an Expand-Migrate-Contract rollout.

## 4. Compile-Time Composite Index Verification (`SC4255`) & PGlite / PostgreSQL `EXPLAIN` Plan Gate

Beyond table-level RLS and foreign-key lints (`SC4101`, `SC4234`, `SC4235`), `@supacloud/compiler` and `@supacloud/db` enforce a two-tier compile-time query performance gate across `.linq`, `.read.sql`, and inline `SELECT` SQL:

### 4.1 Static B-Tree Leftmost-Prefix (`E-S-R` / `E-G-S`) Verification & One-Command QuickFix

The compiler extracts per-table equality predicates, `GROUP BY` keys, `ORDER BY` columns and directions (`ASC`/`DESC`), and range / keyset-cursor predicates from both Rust Oxc `.linq` IR and parsed PostgreSQL SQL ASTs, verifying them against `@id`, `@@unique`, and `@@index` declarations in `zenstack/schema.zmodel`:

1. **Leftmost-Prefix Coverage**: Composite index leading columns must cover equality predicates (in any permutation), followed by `GROUP BY` keys, followed by `ORDER BY` columns or the leading range predicate (`Equality -> GroupBy -> Sort / Range`);
2. **Directional & Keyset Cursor Alignment**: Multi-column `ORDER BY` clauses and `afterCursor` / `beforeCursor` keyset pagination require matching index sort directions (all-`ASC` or all-`DESC` queries share bidirectional B-tree scans, whereas mixed `ASC, DESC` cursors require an explicit direction-matched composite index to avoid an incremental sort).

When a required composite index is missing, the compiler emits **`SC4255` (`unindexed-query-predicate`)** carrying a semantic `add_zmodel_composite_index` repair payload that atomically updates the owning `model` block in `schema.zmodel`:

```bash
# Preview and atomically write the recommended @@index([...]) into schema.zmodel
bunx supacloud-compiler fix ./fix.json --dry-run
bunx supacloud-compiler fix ./fix.json --write
```

### 4.2 Embedded PGlite / PostgreSQL `EXPLAIN (FORMAT JSON)` Plan Verification

Static prefix matching cannot catch planner fallbacks caused by non-sargable expressions or join-cardinality skew. When `sql-prepare-verify` is bound to `createPgQueryExplainExecutor` (backed by an embedded zero-dependency `PGlite` instance or a development PostgreSQL connection), the compiler:

1. Runs real `PREPARE` parameter/column type verification (`SC6009`–`SC6011`) and executes `EXPLAIN (FORMAT JSON, GENERIC_PLAN)` (automatically falling back to `EXPLAIN (FORMAT JSON)` when needed) on the same session;
2. Walks the physical plan tree and emits **`SC4255`** diagnostics—with exact filter expressions, sort keys, and `@@index(...)` suggestions—whenever a high-cardinality table (`estimatedTableRowsThreshold`, default `1,000` rows) degrades into an unindexed **`Seq Scan`** or external **`Sort`**;
3. Caches verified statement fingerprints and `EXPLAIN` findings by `(schemaHash, sqlHash, mode)` in `.supacloud/sql-prepare-cache.json` so unchanged queries incur zero re-planning overhead on incremental builds.

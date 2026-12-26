# @supacloud/db-zenstack

ZenStack v3 ZModel (`ZModelIR`) and Kysely PostgreSQL runtime adapter implementing the SupaCloud [Database Contract](../../docs/architecture/database-contract.md) over native `Bun.sql` (`@supacloud/db`).

See [ZenStack v3 ZModel & Bun SQL Adapter](../../docs/architecture/zenstack-upgrade.md) and [Database Governance](../../docs/database-governance.md) for full schema, policy, and migration workflows.

## Subpath Exports

| Import Path | Responsibility |
| --- | --- |
| `@supacloud/db-zenstack` | `createZenStackDatabase`, `createPostgresModelDatabase`, `BunPostgresDialect`, `BUN_POSTGRES_DIALECT_CAPABILITIES`, `ZENSTACK_SESSION_SQL`, and `BunSqlCursorStreamingUnsupportedError` |
| `@supacloud/db-zenstack/model` | Identity-bound read/write model contract types (`ModelClient`, `ModelReadClient`, `ModelCommandTransaction`) |
| `@supacloud/db-zenstack/cli` | Offline ZModel compilation, `ZModelIR` emission, declarative `FORCE ROW LEVEL SECURITY` SQL projection, and `.supacloud/db-governance.lock.json` verification |

## Architectural Boundaries

1. **Strict Isolation from Control Plane**: ZenStack and Kysely live exclusively in `@supacloud/db-zenstack` (enforced by `scripts/check_workspace_boundaries.ts`). Catalog reconciliation, RLS linters, and `crates/*` control-plane services never depend on ZenStack.
2. **Identity-Bound Read & Durable Command Write Facades**:
   - Server-side model reads call `db.forIdentity(verifiedActor)` to obtain a read-only `ModelReadClient` with single-RTT transaction-local GUC binding (`ZENSTACK_SESSION_SQL.setSessionContext` batches `statement_timeout` + `request.jwt.claims`).
   - Model mutations execute strictly inside a durable `@Command` transaction (`transaction.db`), committing business row changes, idempotency receipt, and audit trail atomically on one PostgreSQL connection.
3. **Verified SQL Function Bridges**: Supports `lock(keys)` (`pg_advisory_xact_lock` sorted key locking), `readFunction(name, args)` (`pg_proc` `STABLE`/`IMMUTABLE` check), `readFunctionByRow(name, row)`, and `callFunction(name, args, options)` (`SECURITY DEFINER` + safe `search_path` check).
4. **Explicit Streaming Boundary**: Native `Bun.sql` buffers result sets per query; cursor streaming throws `BunSqlCursorStreamingUnsupportedError` (`BUN_SQL_CURSOR_STREAMING_UNSUPPORTED`) rather than emulating unbounded memory cursors.

## Verification

```bash
cd packages/db-zenstack
# Optional: point SUPACLOUD_STARTER_POSTGRES_BIN to local PostgreSQL 18/19 binaries for live DB atomicity tests
bun test src/zenstack-upgrade.test.ts
```

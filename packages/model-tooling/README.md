# @supacloud/model-tooling

Development-only ZModel adoption, schema introspection candidate generator, and database source-contract CLI (`supacloud-model`) for SupaCloud model-backed applications.

See [Database Governance](../../docs/database-governance.md) and [ZenStack v3 ZModel & Bun SQL Adapter](../../docs/architecture/zenstack-upgrade.md).

## Design & Security Boundaries

- **Development & CI Only**: Provides the `supacloud-model` binary invoked by `bun run db:generate`, `bun run db:check`, and `bun run db:pull` in `--template command` and `--template model-command` projects. It is never bundled into production application hosts or Edge Functions.
- **No Direct Production DB Driver**: Remote migration planning (`db plan`) and reviewed execution (`db apply --approved_digest`) stay mediated by `supacloud-platformd` / `supacloud-opsd` without exposing public PostgreSQL ports or reading `DATABASE_URL` in project CLIs. Production application hosts use `@supacloud/db-zenstack` over `Bun.sql`.
- **Append-Only Ledger Discipline**:
  - `db:generate` emits deterministic TypeScript contracts (`zenstack/generated/`) and database source contracts (`db/contracts/`) from `zenstack/schema.zmodel` and `db/modules.ts`.
  - `db:check` runs read-only drift verification across committed `.zmodel`, `zenstack/generated/`, and `db/contracts/`, failing closed in CI on stale artifacts.
  - `db:pull` emits an uncommitted `.zmodel` candidate for brownfield schema comparison only; it never overwrites maintained policies or infers business authorization rules.

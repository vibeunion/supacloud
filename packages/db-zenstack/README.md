# @supacloud/db-zenstack

ZenStack v3 ZModel (`ZModelIR`) and Kysely PostgreSQL runtime adapter implementing the SupaCloud [Database Contract](../../docs/architecture/database-contract.md) over Bun SQL (`@supacloud/db`).

See [ZenStack v3 ZModel & Bun SQL Adapter](../../docs/architecture/zenstack-upgrade.md) and [Database Governance](../../docs/database-governance.md) for usage and security boundaries.

## Ownership Boundaries

- **`createZenStackDatabase(schema, pool, {})`**: Instantiated exclusively in reviewed `trustedHosts` (default `src/host`). Calling `forIdentity(identity)` returns read-only identity-bound `models` and `commandStore`.
- **Five Transaction Primitives**: Inside a durable `@Command`, `session.transaction` exposes only `db`, `lock(keys)`, `readFunction(name, args)`, `readFunctionByRow(name, row)`, and `callFunction(name, args, options)` on a single reserved PostgreSQL connection.
- **Clean Runtime Split**: `@supacloud/db` contains zero ZenStack dependency and keeps `libpg-query` lazy-loaded strictly in offline governance paths; install `@supacloud/model-tooling` in `devDependencies` for `supacloud-model generate / check / pull`.

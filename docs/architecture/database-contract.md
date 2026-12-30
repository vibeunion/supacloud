# PostgreSQL Database Contract & Two-Ledger Boundary

[English](database-contract.md) | [简体中文](database-contract.zh-CN.md)

- Status: Accepted
- Updated: 2026-12-28
- Scope: SupaCloud data-access lanes, ZModel-to-RLS projection, durable `@Command` execution, and governed RPC convergence

## 1. Two Physically Separated Command Ledgers

The control-plane tenant provisioning ledger and the application-level durable `@Command` ledger live in separate databases and subsystems and must never share tables or write pipelines:

| Ledger Tables | Code Owner | Responsibility Boundary |
| --- | --- | --- |
| `supacloud_commands.receipts` | `crates/meta-db` (control-plane metadata DB) | Platform-level tenant bootstrap and lifecycle workflow receipts referencing `supacloud_workflows.runs` |
| `supacloud_commands.execution_receipts` & `execution_audit` | `packages/db/src/command-schema.ts` (tenant project DB) | Application-level `@Command` durable idempotency receipts and business audit entries committed atomically inside the same transaction as `transaction.db` domain mutations |

## 2. Model-Agnostic PostgreSQL Database Contract

The enduring contract exposed to business applications is the **PostgreSQL Database Contract**—not a proprietary ORM client. The Database Contract encompasses:

- Relational schemas, constraints, and the single forward-only SQL migration ledger;
- Row-Level Security policies (`ENABLE` + `FORCE ROW LEVEL SECURITY`), roles, and column-level `GRANT` / `REVOKE` privileges;
- Postrust REST and read-only GraphQL exposure surfaces plus the governed SQL function registry/catalog;
- Identity-bound read facades and single-connection transactional write facades (`@supacloud/db/model-contract`) consumed by `@Command` and server queries.

The active model and policy adapter lives in `@supacloud/db-zenstack` (built on ZenStack v3 ZModel + Kysely + Bun SQL), while `@supacloud/db` remains zero-ZenStack and splits lightweight runtime entrypoints (`@supacloud/db`, `/bun`, `/model-contract`) from offline SQL governance entrypoints (lazily loading `libpg-query`), guaranteeing zero-`eval` portability across bundlers. Swapping a model adapter replaces only the TypeScript facade atop the same PostgreSQL Database Contract and forward migration ledger—never introducing a second write database, a second migration runner, or a parallel identity store.

## 3. Deterministic ZModel-to-PostgreSQL RLS Projection

Runtime ORM policy filters protect only calls routed through the model adapter and cannot substitute for PostgreSQL privileges and RLS. `@supacloud/compiler` and `supacloud-db` project `zenstack/schema.zmodel` declarations deterministically into PostgreSQL SQL statements and reconcile them bidirectionally in offline `check` and live catalog audits (`reconcilePolicyRls`):

- Row-level `@@allow` / `@@deny` rules project into multi-role (`anon`, `authenticated`) InitPlan-optimized PostgreSQL RLS policies with `FORCE ROW LEVEL SECURITY`;
- Same-schema relation predicates with explicit `@relation(fields: [...], references: [...])` project into qualified `EXISTS (SELECT 1 FROM ...)` subqueries (implicit or many-to-many relations fail closed);
- Static unconditional field-level `@deny("read"|"update", true)` rules project into column-level `REVOKE SELECT/UPDATE ("col")` statements;
- Any missing or drifted policy in the SQL migration ledger fails `supacloud-db check` and `supacloud-compiler database-contracts --check`. Only hand-authored SQL tables explicitly marked `policyRls: "deferred"` opt out of automatic row-level projection.

## 4. Four Data-Access Lanes & Operation Ownership

| Access Lane | Target Workload | Security & Governance Contract |
| --- | --- | --- |
| `model-command` | Stateful business writes, state-machine transitions, 4-state idempotency, audit logging, and multi-table transactions on the compiler lane | Executed exclusively through the `@Command` durable runner using `transaction.db` on a single pinned connection |
| `postrust-read` (`postrust-data-api`) | Standard queries, low-risk table CRUD, and direct `@supabase/supabase-js` client access | Enforced by least-privilege DB roles, column-level ACLs, and PostgreSQL `FORCE ROW LEVEL SECURITY` |
| `governed-sql` (`governed-sql-rpc`) | Complex multi-table projections, hybrid vector search (RRF), or atomic SQL functions | Declared in `db/modules.ts` and reconciled against the RPC registry/catalog with explicit role grants and return schemas; raw string SQL interpolation is blocked (`SC6007`/`SC6008`) |
| `legacy-rpc` | Transitional stored procedures retained during legacy project migration | Must declare an explicit retirement boundary (converging onto `registry`/`catalog` per retired `SC9008`); new functions cannot enter unowned `legacy-rpc` |

In `db/modules.ts`, `operationOwnership` assigns a single authoritative lane to each `schema.table + operation` pair; conflicting ownership fails compilation immediately. Under `databaseGovernance.ownership: "enforce"` (enabled by default in the `enterprise` governance tier), every mutating table operation must declare explicit lane ownership. See [Database Governance, ZModel RLS & Environment Promotion](../database-governance.md).

# ADR: GraphQL Read-Only Surface Policy & Mutation Boundary

[English](graphql-mutation-boundary.md) | [简体中文](graphql-mutation-boundary.zh-CN.md)

- **Status**: Accepted
- **Owners**: `@supacloud/compiler`, `crates/data-gateway`, `crates/control-bff`, `@supacloud/commands`

## Decision

SupaCloud's public `/graphql/v1` endpoint across both the Full Platform (Postrust Hasura GraphQL dialect) and SupaCloud Standalone (`crates/standalone`) is **read-only by default** (`GRAPHQL_SURFACE_POLICY.readOnly = true`):

1. **Queries**: `/graphql/v1` serves relationship-aware Hasura read queries, aggregates (`_aggregate`), and Relay connections (`_connection`) under PostgreSQL `GRANT`, RLS policies, and request governance budgets (`maxDepth`, `maxFields`, `maxComplexity`, `maxPageSize`).
2. **Subscriptions**: Real-time invalidations (`table_invalidated` Broadcast ticks paired with `x-supacloud-min-lsn` read-only GraphQL/REST refetch), Shapes, presence, and broadcasts run exclusively over `/realtime/v1/*`. Both `data-gateway` and `standalone` block `Upgrade: websocket` requests on `/graphql/v1*` with HTTP `400` (`GRAPHQL_SUBSCRIPTION_USE_REALTIME`).
3. **Mutations**: Application writes belong to:
   - **`@supacloud/commands`** (the compiler application lane) for transactional domain mutations with idempotency receipts (`supacloud_commands.execution_receipts`) and audit trails (`supacloud_commands.execution_audit`);
   - **Postrust `/rest/v1`** (and `@supabase/supabase-js`) for standard role-scoped CRUD protected by PostgreSQL RLS.

When GraphQL governance is active (`config.graphql_governance.enabled = true`), HTTP `POST /graphql/v1` mutation documents are rejected at the data gateway with HTTP `400` and error code `GRAPHQL_MUTATION_DISABLED` before reaching Postrust. HTTP `GET`/`HEAD` mutations fail with `GRAPHQL_GET_MUTATION_DENIED`.

## Why Default Auto-Generated GraphQL Mutations Are Disabled

- **Single Durable Write Ledger**: Exposing auto-generated GraphQL table mutations would create an unreceipted write channel bypassing `@Command` authorization, optimistic concurrency, transactional outbox hooks, and audit trails.
- **Explicit Domain Invariants**: State transitions, idempotency replay checks, and multi-table invariants belong in governed `@Command` handlers or reviewed SQL RPCs rather than generic CRUD GraphQL mutations.

## Governed Opt-In Exception

For migrations or legacy GraphQL consumers requiring bounded GraphQL mutations:

- An administrator must explicitly enable both `graphql_governance.enabled = true` and `graphql_governance.allowMutations = true`.
- Enabling `allowMutations: true` requires either `persistedOnly: true` or a non-empty `operations` allowlist; otherwise requests fail closed with `GRAPHQL_MUTATION_GOVERNANCE_REQUIRED`.
- Opted-in operations remain strictly governed by PostgreSQL `GRANT` and RLS for the verified JWT role (`anon`, `authenticated`, `service_role`).

# ADR: GraphQL Read-Only Surface Policy & Mutation Boundary

- **Status**: Accepted
- **Owners**: `@supacloud/compiler`, `@supacloud/management-api`, `@supacloud/commands`

## Decision

SupaCloud's public `/graphql/v1` endpoint (both Hosted Postrust Hasura dialect and `supacloud-lite`) is **read-only by default** (`GRAPHQL_SURFACE_POLICY.readOnly = true`):

1. **Queries**: `/graphql/v1` serves relationship-aware Hasura read queries, aggregates (`_aggregate`), and Relay connections (`_connection`) under PostgreSQL `GRANT`, RLS policies, and request governance budgets (`maxDepth`, `maxFields`, `maxComplexity`, `maxPageSize`).
2. **Subscriptions**: Real-time changefeeds and broadcasts remain exclusively on `/realtime/v1/websocket` (`GRAPHQL_SUBSCRIPTION_USE_REALTIME`).
3. **Mutations**: Application writes belong to:
   - **`@supacloud/commands`** (the compiler application lane) for transactional domain mutations with idempotency receipts (`supacloud_commands.execution_receipts`) and audit trails (`supacloud_commands.execution_audit`);
   - **Postrust `/rest/v1`** (and `@supabase/supabase-js`) for standard role-scoped CRUD protected by PostgreSQL RLS.

When GraphQL governance is enabled on a project (`config.graphql_governance.enabled = true`), HTTP `POST /graphql/v1` mutation documents are rejected at the gateway with HTTP `400` and error code `GRAPHQL_MUTATION_DISABLED` before reaching Postrust. HTTP `GET`/`HEAD` mutations continue to fail with `GRAPHQL_GET_MUTATION_DENIED`.

## Why Not Default Hasura-Style GraphQL Mutations

- **Single Write Ledger**: Allowing arbitrary auto-generated GraphQL mutations over ZModel/PG tables would introduce an unreceipted third write path competing with Durable Commands and bypassing Command authorization/audit hooks.
- **Role/Column Safety**: Write boundaries require business invariants (state transitions, idempotency keys, outbox/PGMQ enqueueing inside the same transaction) that belong in explicit Command handlers rather than raw GraphQL CRUD.

## Governed Opt-In Exception

For migrations or legacy GraphQL clients that explicitly require controlled GraphQL mutations:

- The project administrator must set `graphql_governance.enabled = true` **and** `graphql_governance.allowMutations = true`.
- To prevent unbudgeted write exposure, `allowMutations: true` additionally requires either `persistedOnly: true` or a non-empty `operations` allowlist; otherwise the gateway rejects with `GRAPHQL_MUTATION_GOVERNANCE_REQUIRED`.
- All opted-in executions still run strictly under PostgreSQL `GRANT` and RLS for the verified GoTrue JWT role (`anon`, `authenticated`, `service_role`).

# ZenStack data catalog

The compiler and ZenStack own one data catalog. REST and GraphQL are two
surfaces of that catalog. They share PostgreSQL `GRANT`, row level security,
and the GoTrue JWT. Hosted `/graphql/v1` is Postrust Hasura, and `database-contracts`
can optionally emit PostgREST `rest-types.ts`, role-scoped `catalog.graphql` SDL,
`grants.sql`, and verify TS `modelSchema` equivalence directly from the catalog.
By product policy (`GRAPHQL_SURFACE_POLICY`), `/graphql/v1` stays a read-only
query surface: application writes use `@supacloud/commands` or Postrust REST,
and live subscriptions stay on `/realtime/v1/websocket`. See
[GraphQL mutation boundary ADR](architecture/graphql-mutation-boundary.md).

## Ownership

| Piece | Owner | What it is not |
| --- | --- | --- |
| Schema the model edits | ZenStack ZModel, through `@supacloud/db-zenstack` | A second policy engine, ledger, or connection router |
| REST execution | `postrust` or `lite` | The schema owner |
| Public GraphQL | Postrust Hasura at `/graphql/v1` | A generated SDL file. Lite reads use the same dialect and record `lite-graphql-read-limits`. |
| Enforcement | PostgreSQL `GRANT` and RLS for `anon`, `authenticated`, and `service_role` | A rename of those roles, or of `supabase_auth_admin` / `supabase_admin` |
| Identity | Verified GoTrue JWT, then the token role inside the transaction | A second auth store |
| Isolation | One database per project | A schema-per-tenant router |

The request order stays:

```text
verified GoTrue JWT
  -> role in {anon, authenticated, service_role}
  -> PostgreSQL GRANT + RLS
```

ZenStack row policy is the model adapter. It does not replace `GRANT` or RLS.
The command ledger and the tenant bootstrap ledger stay separate. Management
API, GoTrue, and the Realtime gateway are outside this catalog.

## Public GraphQL entry

These values are fixed by `PUBLIC_GRAPHQL_CONTRACT` in
`@supacloud/compiler`. The catalog cannot select another path or dialect.

| | |
| --- | --- |
| Project path | `/graphql/v1` |
| Upstream rewrite | `/v1/graphql` |
| `Accept-Profile` | not set |
| `Content-Profile` | not set |
| Dialect | `postrust-hasura` |
| Compiler client and `graphql-schema` export | the same `/graphql/v1` path |

`/internal/postrust/graphql` is not a catalog output and is not the public
GraphQL API. A configuration that sets a GraphQL dialect, a public path, a
role list, or a Hasura owner on `catalog` is rejected. The dialect is fixed;
the catalog does not select it.

## What the compiler writes

`supacloud-compiler database-contracts` accepts an optional `catalog` object:

```json
{
  "rootDir": ".",
  "outDir": "generated",
  "role": "authenticated",
  "catalog": {
    "schema": "zenstack/schema.zmodel",
    "restExecution": "postrust"
  },
  "migrations": ["migrations/001.sql"]
}
```

`schema` is one self-contained `.zmodel` file inside `rootDir`. Imports are
not expanded. A `datasource` block, when present, must set provider
`postgresql`. `restExecution` names the PostgREST-compatible REST process.
`servesPublicRest` is true only for `postrust`; `lite` stays false in this
catalog version. That flag is not the hosted REST deployment
record: public `/rest/v1` already runs pinned Postrust. Recording `postrust`
does not store the SDK parity run. The command
writes `data-catalog.json`
next to the existing database contract and hashes the ZModel into
`database.manifest.json`. `--check` fails when that file or the manifest
drifts, and it does not write.

The document inventories models, mapped tables, columns, enums, and the
`@@auth()` claim names. `schemaHash` is the SHA-256 of the ZModel source.
Both surfaces point at `schemaOwner: "zenstack"` and at that hash.
`generatedFromCatalog` is `false` for REST types and for GraphQL SDL.

If `modelPolicy` is set, it must be the same ZModel. The existing `rls.sql`
emission and migration-ledger check still apply and still fail closed. The
catalog does not replace that check.

`policyRls.status` is the result of the existing row-policy projection for the
`authenticated` role:

| Status | `reading` | Meaning |
| --- | --- | --- |
| `projected` | `row-policies-emitted` | At least one statement was emitted. `hash` is the SHA-256 of that SQL. `authorization.emittedRowPolicy` is true. `reason` is null. |
| `no-row-policy` | `no-row-policy-declared` | The projection ran and the ZModel declared no row policy. `hash` is the SHA-256 of that empty projection and is never null. `emittedRowPolicy` is false. |
| `not-projected` | `projection-incomplete` | A row predicate is outside the current projection, such as a relation predicate. The models stay in the inventory. `hash` is null, `reason` is required, and `emittedRowPolicy` is false. |

A null `hash` is valid only together with `reading: "projection-incomplete"` and a `reason`. It does not mean the schema needs no policy. The empty case keeps a hash and uses `no-row-policy-declared`. A document that pairs a null hash with `no-row-policy`, or a hash with `not-projected`, is rejected.

`authorization.emittedGrant` is always false.

## Residual gaps

These gaps are standing limits of catalog version 1. They are recorded on
every document so a missing key cannot be read as completed work.

| Gap | Default (`v1` compat) | Opt-in / Current Implementation Status |
| --- | --- | --- |
| `rest-types-not-generated-from-catalog` | Cleared when `catalog.emitRestTypes: true` | `generateRestTypesFromCatalog` emits `rest-types.ts` (`Database` interface) directly from `data-catalog.json` when enabled. |
| `graphql-sdl-not-generated-from-catalog` | Cleared when `catalog.emitGraphqlSdl: true` | `generateGraphqlSdlFromCatalog` emits role-scoped Postrust Hasura `catalog.graphql` SDL (`_aggregate`, `_connection`, relationship `bool_exp`). |
| `grants-not-emitted-from-catalog` | Cleared when `catalog.emitGrants: true` | `emitCatalogGrants` emits column-aware `GRANT` / `REVOKE` + RLS statements into `grants.sql` via `emitPolicyRls(..., { grants: true })`. |
| `graphql-db-pre-request-not-applied` | Cleared when `catalog.dbPreRequestVerified: true` | `supacloud-lite` executes `public.set_request_context()` when that function exists and its SQL session sets singular `request.jwt.claim.*`. Hosted Postrust GraphQL v3.5.0 does not run `db-pre-request` and only publishes `request.jwt.claims` plus `request.jwt.claims.<name>`. Shared policies must read `request.jwt.claims`. |
| `lite-graphql-read-limits` | Retained explicitly | Lite `/graphql/v1` now serves relationship `where` filters (`EXISTS`), `<table>_aggregate`, Relay `<table>_connection`, and `db-pre-request`. GraphQL mutations/subscriptions remain unimplemented by design (`GRAPHQL_SURFACE_POLICY`), and `pg_graphql` `*Collection` documents remain rejected. |
| `generated-typescript-model-not-proven-equal-to-zmodel` | Cleared when `catalog.verifyModelEquivalence: true` | `verifyGeneratedModelMatchesZModel` inspects the generated TS `modelSchema` AST and fails closed with `model-schema-mismatch` on model/field/enum drift. |

Also implemented in `@supacloud/db` and `@supacloud/compiler`:
- Explicit to-one `@relation(fields, references)` and 1-to-many `items?[...]` / `items![...]` collection predicate projection into deterministic `EXISTS` / `NOT EXISTS` subqueries (implicit or ambiguous inverse relations still fail closed);
- Scalar and enum `in [...]` list membership predicates (reconciled against PostgreSQL `= ANY (ARRAY[...])` `pg_get_expr` output) and `(SELECT (auth.jwt() ->> '...'))` InitPlan subquery hoisting;
- Multi-role `anon` + `authenticated` projection via NNF + Kleene 3-valued specialization (`includeAnonPolicies` / `roles: ["anon", "authenticated"]`);
- Per-table composite declarative SQL policies via `@@meta("supacloud:rls", "sql")` + `db/policies/<table>.sql` and `libpg-query` PostgreSQL 18 AST incremental RLS migration diffing (`diffPolicyRlsMigrationsAst`, `supacloud-db emit-rls`, and `supacloud app schema-diff`);
- Unconditional field-level `@deny("read"|"update", true)` projection into column `REVOKE SELECT/UPDATE (...)` statements;
- Optional `forceRls` / `grants` emission, active `SC4101` (`lintRlsIndexes`) compile-time `USING` predicate index checks, and command-host transaction-local `request.jwt.claims` binding;
- Online `reconcilePolicyRls` proof comparing `pg_get_expr` catalog expressions against emitted predicates.

Still requires real host runtime verification (not locally proven on macOS without PostgreSQL/Postrust binaries):

- executing `SUPACLOUD_TEST_POSTRUST_GRAPHQL=1 POSTRUST_BIN=... POSTGRES_BIN=... bun test packages/supacloud-lite/test/graphql-postrust-compare.local.test.ts` on a Linux host with PostgreSQL 18 + Postrust to prove live row parity for policies that read `request.jwt.claims`, including relationship filters and aggregates. That job does not prove hosted GraphQL runs `db-pre-request`.
- npm publish, image retag, or production deployment.

Ordinary reads stay on the PostgREST-compatible REST surface the project
already uses. Compiler-lane business writes stay on durable Command.

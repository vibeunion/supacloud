# Lite Runtime Compatibility

## Lite ↔ Full SupaCloud contract

SupaCloud Full and SupaCloud Lite share one **project contract**. A project
developed against Lite should move to Full without changing its application
code, `supabase/` migrations, REST/RPC calls, Storage calls, Realtime
subscriptions, or Edge Function entrypoints. The implementation may differ:
Lite is a single-process PGlite/native-PostgreSQL runtime, while Full is the
online multi-project platform with separate managed services.

This contract is about the **project data plane**, not the platform control
plane:

| Surface | Lite | Full | Portability rule |
| --- | --- | --- | --- |
| Database, migrations, seed and RLS | Single project | Managed PostgreSQL project | Same SQL and project schema are the source of truth |
| REST/PostgREST and RPC | In-process compatibility handlers | Production PostgREST/project gateway | Same HTTP, SQL, error and header contract |
| Storage | Local/S3-compatible Lite driver | Full platform storage binding | Same `supabase.storage` contract; migrate objects/config separately |
| Realtime | Lite-compatible runtime | Full Realtime service | Same client channel and authorization contract |
| Edge Functions | In-process Bun runtime | Full Edge Runtime | Same function entrypoint, environment contract and invocation semantics |
| Queues/workflows | Lite-compatible local runtime | Full queue/worker services | Same application-facing enqueue/receipt contract |
| GraphQL | Bounded Postrust Hasura read contract | Full GraphQL service | Use only the documented shared read contract |
| Auth / GoTrue | **Known exception**: local Auth implementation, not full GoTrue | GoTrue / Full Auth services | Auth users, sessions and provider configuration require an explicit migration |
| Web Console / Supabase Studio | **Not provided** | Full platform control plane | Use Full Web Console after deployment; do not make it an application dependency |
| Management API, multi-project routing and operator UI | **Not provided** | Full platform capability | Platform operations are deployment-specific, not Lite project code |

The Lite doctor report exposes these intentional control-plane boundaries as
`control_plane.web_console`, `control_plane.management_api` and
`control_plane.supabase_studio` with value `unsupported`. This is a truthful
capability signal, not a failed compatibility check.

### Migration boundary

The supported migration path is:

1. Copy the project source and `supabase/` directory unchanged.
2. Apply the same reviewed migrations and seed to a new Full project.
3. Migrate Storage objects and Auth state using the Full platform's supported
   import procedures.
4. Change only deployment configuration (API URL, keys, service bindings).

Do not copy Lite's `.supacloud-lite/` directory into Full. It contains
single-process state, local secrets and a Lite-specific storage layout.
Do not treat local Auth rows or Lite-issued sessions as GoTrue-compatible
credentials. The application-level Auth contract is intentionally the one
exception that requires an explicit migration step.

```gherkin
Scenario: A Lite project moves to Full without application-code changes
  Given a project uses only the shared database, REST/RPC, Storage, Realtime,
    Functions, queues and documented GraphQL contracts
  And its migrations are valid for the Full PostgreSQL target
  When the same source tree and supabase directory are deployed to Full
  Then application requests use the same routes, payloads, status semantics
    and database authorization rules
  And only deployment configuration and the documented Auth migration change
  And the absence of a Lite Web Console does not affect the application
```

The goal is to run the same application contracts on a single-project backend,
not to duplicate the Management API. Lite, including its PGlite engine, is a
separate single-project engine and may drift from PostgreSQL. It is not the
`fast` in-memory demo and does not share Command semantics with that demo.
Integration acceptance stays on real PostgreSQL. Local Auth remains the default.
External identity and stricter runtime behavior are explicit opt-ins.

## Acceptance

```gherkin
Scenario: Migration identity survives an upgrade
  Given flat SQL files or timestamp folders containing migration.sql
  When Lite loads and applies reviewed target-bound migrations
  Then duplicate versions and changed applied SQL fail before pending SQL executes
  And binding values and project targets are validated by @supacloud/db

Scenario: GraphQL reads use the hosted Hasura shape
  Given an open Lite database and tables the caller can read
  When a caller sends a Hasura read to /graphql/v1
  Then execution uses that caller's database role and verified claims
  And where, order_by, limit, and foreign-key fields follow PostgreSQL GRANT and RLS
  And mutations, aggregates, subscriptions, and Relay documents are rejected

Scenario: External identity cannot grant local privilege
  Given a SupAuth context verifier and an explicit local subject mapping
  When a valid external identity accesses Lite
  Then only authenticated local claims are created from trusted access decisions
  And wrong issuers, audiences, applications and unmapped users are denied
  And local login sessions do not become external identities

Scenario: Strict function defaults
  Given strict runtime mode
  When a function omits limits or background capability
  Then production-aligned limits apply and background work is denied
  And invalid declarations and broken functions prevent startup
  And development mode preserves its existing defaults

Scenario: PostgREST count strategies and rollback preference
  Given a table or view GET/HEAD request with Prefer: count=planned or count=estimated
  Then Content-Range contains a query-plan estimate under the caller's role and JWT claims
  And filters, RLS, inner embeds, views, and GROUP BY shape the estimated row set
  And relation-wide reltuples statistics are not returned directly
  And estimated uses the planner, not PostgREST's threshold-based exact count fallback
  And count=exact still computes the exact count
  Given a successful mutation with Prefer: tx=rollback
  Then the response reflects the would-be write
  And the transaction is rolled back without CDC or webhook side effects

Scenario: Storage status and metrics expose only owned metadata
  Given a running Lite Storage service
  When a probe reads GET /storage/v1/status
  Then it receives the service version without a project API key
  When an operator reads GET /storage/v1/metrics with service_role
  Then it receives bounded Prometheus metadata counts
  And non-service callers are denied

Scenario: Edge Functions receive the same project routing environment
  Given a project with a function that uses Supabase-compatible internal routing
  When Lite invokes that function
  Then it receives the local project ref and X-Project-Ref values
  And it receives SUPACLOUD_RUNTIME_MODE=lite
  And it receives internal Auth, REST and Supabase URLs for the running Lite port
  And function .env values cannot redirect the host-owned base client


Scenario: S3-compatible clients reach Lite Storage without hand-provisioned secrets
  Given a Lite project started with --s3-endpoint
  Then the startup banner shows the /storage/v1/s3 endpoint and one-process credentials
  And SigV4 ListBuckets, PutObject, GetObject, ListObjectsV2, CopyObject and DeleteObject succeed
  And the same endpoint is reachable when credentials come from
      --s3-endpoint-access-key-id plus --s3-endpoint-secret-access-key-stdin
      or SUPACLOUD_LITE_S3_ENDPOINT_*
  And doctor --json reports s3_endpoint status, region and bucket scope without the secret key


Scenario: Server-side Realtime broadcast is bounded and authorized
  Given a subscriber joined to a public or private Realtime topic
  When an authenticated server sends POST /realtime/v1/api/broadcast
  Then public messages are delivered without persistence
  And private messages require the caller's realtime.messages INSERT policy
  And the whole batch is rejected before delivery when any topic is unauthorized


Scenario: Diagnose and measure without changing project state
  Given an uninitialized project or an existing project
  When capability doctor runs
  Then it distinguishes unverified extension support from verified availability
  And it does not initialize or migrate the project
  And a synthetic benchmark reports startup, memory, REST, RPC and function latency
```

## Configuration

The following keys live in `supabase/config.toml`. The mode can also be selected
with `--runtime-mode strict` or `SUPACLOUD_LITE_RUNTIME_MODE=strict`.

```toml
[lite]
runtime_mode = "strict"

[lite.graphql]
enabled = true
max_request_body_bytes = 1048576
statement_timeout_ms = 30000

[lite.identity]
module = "lite.identity.ts"

[lite.migration_bindings]
manifest = "supabase/migration-bindings.json"
environment = "local"
project_ref = "local"
```

All sections are optional. GraphQL reads do not require `pg_graphql`. An omitted
GraphQL setting enables the Hasura read route once a database is open;
`enabled = false` disables the route.
Maintenance commands can still initialize the database and apply the extension
migration before the application is started.

`supacloud-lite doctor --json` reports `identity.local_auth` separately from
the identity verifier. Its status is `enabled` for the default local Auth,
`disabled` with reason `AUTH_DISABLED` for `[auth] enabled = false`, or
`disabled` with reason `EXTERNAL_IDENTITY_CONFIGURED` when an identity module
is selected (including `--identity-module`). External identity takes precedence:
it disables local login regardless of the Auth toggle.

This report is explicitly `configuration-only`. Doctor does not import the
identity module, expose its path or secrets, probe a running HTTP listener, or
prove that an application's proxy forwards `/auth/v1`. An enabled status is
not a successful login check. Password login, session refresh and authenticated
application access still need an end-to-end check with the intended client.

For embedded callers, `startRuntimeServices: false` only disables background
services; configured identity verification and required GraphQL checks still
apply to `backend.fetch`. Database-only maintenance explicitly selects
`includeIdentity: false` and `graphql: { enabled: false }`.

### Hasura reads

Lite does not embed Postrust and does not call `pg_graphql` or
`graphql.resolve` for `/graphql/v1`. The route executes Hasura-shaped reads
(`query_root`, `where`, `order_by`, `limit`, and foreign-key field names) as
SQL in the caller's transaction, so PostgreSQL `GRANT` and RLS apply. A hosted
read document of that shape is a Lite document. Mutations, aggregates,
subscriptions, relationship filters, and Relay `*Collection` documents are
rejected. `db-pre-request` does not run. Those limits are
`LITE_GRAPHQL_CONTRACT`.

`/graphql/v1` accepts POST JSON, applies the caller's role and verified JWT
claims in one transaction, and reflects tables the role can read. Request-body
limits apply to streamed bodies too. Transport and database failures use
sanitized errors. GET and batched request arrays are not supported. Generated
query clients and schema snapshot export use POST. Enabling the HTTP route
does not enable introspection in production.

PGlite serves this route without a native GraphQL extension. An operator
PostgreSQL is still required for extensions Lite does not bundle, including
`pg_cron`. Creating `pg_graphql` remains an application migration and is not
how this route executes.

Changing the PostgreSQL major version of an existing data directory is rejected.
Use a logical migration with separately validated binaries/extensions; do not
swap PostgreSQL installations in place as a database upgrade.

The default native download is Theseus PostgreSQL `18.6.1` (PostgreSQL 18.6
with the packaging revision that bundles transitive runtime libraries). New
native databases and default snapshot restores use major 18. For an existing
major 17 database or physical snapshot, keep selecting its PostgreSQL 17
installation with `--postgres-dir` until a logical migration to a new major 18
database is complete. PostgreSQL 17 data directories and physical snapshots
cannot be opened directly by the new default. See the
[PostgreSQL 17 to 18 migration runbook (中文)](./lite-postgres17-to18-migration.md)
for backup, logical export/restore, cutover checks and rollback boundaries.

### Migration Compatibility

Both `supabase/migrations/123_name.sql` and
`supabase/migrations/123_name/migration.sql` use version `123`. Duplicate
versions, symlinked migration files and missing folder SQL are rejected.
All supplied applied SQL is compared with the ledger before any pending
migration is executed. A mismatch requires a new forward migration, not an
edit to the applied file. Historical entries without recorded SQL cannot be
automatically verified and are rejected; restore authoritative history rather
than accepting an arbitrary new checksum.

Target bindings reuse `@supacloud/db`'s reviewed manifest, source checksum,
parameter type, occurrence and target validation. Values come from environment
variables declared in that manifest. Nothing guesses a production target.
`migrate --json` and `status --json` return applied versions and a hash-only
binding attestation, without rendered SQL or binding values.

Development mode retains legacy SQL compatibility rewrites except that
`pg_graphql` extension errors are never swallowed. Strict mode preserves
migration SQL, so unavailable extensions and transaction-incompatible
`CONCURRENTLY` statements fail explicitly.

Restart and maintenance preserve application table, sequence, schema and
default ACLs. Default public-schema grants are only initialized on first boot.
Older installations can retain overly broad historical grants; this change
does not guess which existing grants were intended or revoke them in bulk.
Audit and tighten them with explicit application migrations.

### SupAuth Bridge

External identity reuses the application's shared SupAuth verifier. Install
`@supacloud/elysia` in the consuming application, not as a Lite runtime
dependency. A trusted local identity module can export:

```ts
import { createSupAuthRequestContext } from '@supacloud/elysia'
import { createSupAuthLiteIdentity } from '@supacloud/lite'
import { resolveApplicationAccess, lookupLocalUserId } from './src/identity-access'

const projectId = process.env.APP_PROJECT_ID!
export default createSupAuthLiteIdentity({
  projectId,
  context: createSupAuthRequestContext({
    issuer: process.env.SUPAUTH_ISSUER!,
    audience: process.env.SUPAUTH_AUDIENCE!,
    clientId: process.env.SUPAUTH_CLIENT_ID!,
    jwksUrl: process.env.SUPAUTH_JWKS_URL!,
    projectId,
    resolveAccess: resolveApplicationAccess,
  }),
  resolveLocalSubject: lookupLocalUserId,
})
```

The two imported access functions are application-owned trusted lookups, not
request-header parsing. `lookupLocalUserId` maps the verified issuer/subject to
a local UUID, or returns null. Lite never auto-creates users or assigns
membership. The shared verifier pins HTTPS endpoints, asymmetric algorithms,
issuer, audience and OAuth application, then resolves current application
access. Missing membership or subject mapping returns 403; verification
outages return 503. No HTTP or symmetric fallback is added.

The bridge creates only `authenticated` SQL claims, taking `tenant_id`,
`project_id` and permissions from the trusted access decision, never arbitrary
token or forwarded-header claims. REST, RPC, GraphQL, protected Functions and
Storage share this verification. Realtime uses the same verifier on joins and
token refresh, drops channels after failed refresh, and expires external-token
subscriptions. Changing permissions should invalidate/refresh active client
subscriptions; this is not an instantaneous server-pushed revocation service.

External mode disables `/auth/v1` local login and rejects locally issued user
tokens. Canonical local anon and service-role API keys retain their existing
roles; service-role credentials remain server-only. A public function explicitly
configured with `verify_jwt = false` still owns its own authentication. An
application using `createSupAuthApp` can verify its bearer itself, but that does
not grant direct Data API access without the Lite bridge.

### Function environment parity

Lite injects the host-owned routing values that full SupaCloud exposes to Edge
Functions:

| Variable | Lite value |
| --- | --- |
| `SUPACLOUD_PROJECT_REF` / `X_PROJECT_REF` | `local` |
| `SUPACLOUD_INTERNAL_SUPABASE_URL` | `http://127.0.0.1:<port>` |
| `SUPACLOUD_INTERNAL_AUTH_URL` | `<internal-supabase-url>/auth/v1` |
| `SUPACLOUD_INTERNAL_REST_URL` | `<internal-supabase-url>/rest/v1` |

These values are owned by the Lite host. A function's `.env` can add declared
secrets, but cannot redirect `SUPABASE_URL`, `SUPABASE_ANON_KEY`, or
`SUPABASE_SERVICE_ROLE_KEY`. `SUPABASE_URL` remains the public API URL; the
internal variables are for server-side adapters that must avoid leaving the
local process or test tenant. Treat `SUPACLOUD_INTERNAL_REST_URL` as a complete
URL and do not append `/rest/v1` a second time.

### Strict Functions

Strict mode defaults to a 900-second invocation limit, 30 MiB request and
response limits, and a 300-second background waiting limit. Declared limits may
be lower but not exceed these caps. Background work requires explicit
`background = true`. Malformed declarations, missing declared functions and
failed imports prevent startup. Explicit secret/outbound-host allowlists retain
their existing meaning. `max_heap_bytes` is not given a default and is not
one of those enforced caps.

These are compatibility checks for trusted in-process application code, not
worker isolation. A blocked event loop cannot be preempted; module-level
side effects, direct process APIs and detached tasks are not sandboxed.
Production worker termination and atomic multi-function release manifests are
not reproduced. `doctor` reports project release manifests as unsupported.

`max_heap_bytes` uses the Edge Runtime declaration range, 1 byte through
512 MiB. An omitted value stays omitted. Strict mode rejects zero, fractional,
or larger values before the function starts. Lite keeps a valid declared
number on the loaded function and does not sample `bun:jsc` or retire the
process: there is no Worker isolate for that budget. The host-level
`EDGE_WORKER_HEAP_BUDGET_BYTES` default is an Edge Runtime pool setting and
is not applied here.

## Verification

```sh
cd packages/supacloud-lite
bun run typecheck
bun test
# Opt-in real native backend matrix:
bun run test:native
# Build the repository's isolated PostgreSQL + pg_graphql fixture first:
docker build -t supacloud-graphql-test:pg18 ../../docker/graphql-test
bun run test:graphql
# Synthetic in-process baseline, no business data:
bun run benchmark
bun run benchmark --native
```

The GraphQL test uses Lite's real native wire implementation against an isolated
PostgreSQL container, checking extension ownership/version, role-scoped
introspection, nested RLS, mutation denial and concurrent caller isolation.
Catalog records, resolver envelopes and dynamically loaded identity claims are
validated before use; malformed values fail closed. Boundary tests use unknown
values and observable behavior instead of unchecked casts into private state.
The starter test generates the current application starter, compiles it with
the declared compiler development dependency, and loads
its real Elysia function through Lite's bundler, and checks HTTP contracts,
authorization, idempotent replay and native validated JSON responses. Its
in-memory governance fixture is test-only, not production SQL acceptance.

The benchmark reports startup and warm REST/RPC/function latency percentiles for
1,000 synthetic rows. RSS is for the Bun process only; native PostgreSQL child
memory is not included. Cold downloads, network transport, sustained
concurrency and production-scale workloads require separate measurement.
No universal speedup, memory saving or production SLA is claimed.

Type checks include the package's source, scripts and tests under `strict`,
`noImplicitOverride` and `noFallthroughCasesInSwitch`. This compatibility change
does not claim repository-wide type-safety migration: existing unchecked-index,
exact-optional-property and dependency-declaration checking gaps remain separate
work. No compiler diagnostics are disabled to pass the package gates.

`doctor --json` never creates project state or applies migrations. An existing,
stopped database can be inspected; running databases retain exclusive ownership
and must be stopped first. An uninitialized database reports GraphQL as
`unverified`, not `supported`. Required-but-unverified/missing GraphQL exits
nonzero. Identity module configuration is reported without executing the module
or pretending its external service has been authenticated.

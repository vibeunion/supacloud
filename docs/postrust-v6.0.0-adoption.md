# Postrust v6.0.0 Runtime Pin, Patch Disposition & Lifecycle

[English](postrust-v6.0.0-adoption.md) | [简体中文](postrust-v6.0.0-adoption.zh-CN.md)

SupaCloud serves per-project PostgREST-compatible REST (`/rest/v1`) and read-only Hasura-dialect GraphQL (`/graphql/v1`) using a source-built, deterministic **Postrust `v6.0.0`** binary (`scripts/lib/postrust_pin.sh`, `scripts/build_supacloud_postrust.sh`, and `scripts/build_postrust_temporary_fixes.sh`). Upstream prebuilt container images (`docker.io/postrust/postrust:v6.0.0`) are refused as unpatched and are never used as production inputs.

## 1. Audited Patch Set & Upstream Convergence (`docs/patches/`)

Upgrading from `v5.1.0` to `v6.0.0` keeps **one** unified SupaCloud patch applied across both source builds (`POSTRUST_VERSION=v6.0.0`) and temporary layer artifacts (`v6.0.0+supacloud.2`); all earlier compatibility patches remain retired into upstream Postrust (`v4.0.0`–`v6.0.0`):

| Patch File | `v6.0.0` Status | Disposition & Technical Rationale |
| --- | --- | --- |
| `docs/patches/postrust-v6.0.0-graphql-type-names.patch` | **Active (Required)** | Carries both upstream `postrust/postrust#135` (signal-only realtime subscription `NOTIFY` payloads: `operation`/`table`/`schema`, avoiding PostgreSQL's 8000-byte `payload string too long` write failure for wide rows) and multi-schema PostgreSQL composite/domain/custom GraphQL scalar type-name sanitization (`graphql_type_name` + `pg_type__` collision guard) so non-default schemas (e.g. `app.fa_cases`, `public.users`) never break `async-graphql` schema construction or shadow table object types. Scalar descriptions remain independent of field visit order: only sanitized spellings keep the original PostgreSQL type, and array spellings (`_uuid`/`uuid[]`) fold to their leaf type (`uuid`) |
| `docs/patches/postrust-v5.1.0-graphql-type-names.patch` | **Retired (Replaced)** | Previous baseline patch retained as a rollback artifact; source builds and pins now target the superset in the `v6.0.0` patch |
| `docs/patches/postrust-v3.5.0-null-rpc-plus-query.patch` | **Retired (Upstreamed)** | JSON `null` RPC argument preservation (`SqlParam::Null`) and `+` URL query-string decoding parity with `@supabase/postgrest-js` merged upstream in `v4.0.0+` |
| `docs/patches/postrust-v3.5.0-sqlx-0.9.1.patch` | **Retired (Upstreamed)** | Upstream `v6.0.0` `Cargo.lock` natively pins `sqlx` `0.9.1` across all workspace crates |
| `docs/patches/postrust-v3.5.0-temporary-fixes.patch` | **Retired (Consolidated)** | Both `build_supacloud_postrust.sh` and `build_postrust_temporary_fixes.sh` now apply `postrust-v6.0.0-graphql-type-names.patch` uniformly |

## 2. Runtime Compatibility & OpenAPI Root Gate (`PGRST_OPENAPI_ROOT`)

Starting in Postrust `5.0.0+`, `PGRST_OPENAPI_ROOT` defaults to `false` even when `PGRST_COMPAT_MODE=true` is enabled (returning a minimal server banner on `GET /` instead of the Swagger 2.0 OpenAPI schema).

- **Internal Loopback Enablement**: `scripts/lib/postrust_launcher.sh` (unless `openapi-mode = "disabled"` or `openapi-root` is explicitly overridden), `crates/standalone/src/rest_plane.rs`, and Compose/Quadlet manifests export `PGRST_OPENAPI_ROOT=true` alongside `PGRST_COMPAT_MODE=true` so `supacloud-opsd` Release Saga OpenAPI convergence checks, Studio Table Editor / API Docs, and `service_role` schema introspection continue to receive full Swagger 2.0 `paths` and `definitions`.
- **Public Perimeter Fail-Closed Guard**: External `anon` and `authenticated` requests to `/rest/v1` or `/rest/v1/` remain blocked with `403 OPENAPI_SCHEMA_FORBIDDEN` (`should_reject_anon_openapi_root` in `crates/dataplane-core/src/postrust_guard.rs`, `supacloud-data-gateway`, `supacloud-edge-gateway`, and `supacloud-standalone`).

## 3. Per-Project Isolation & Three-Tier Schema Reload Gate

Each project runs its own `supacloud-postrust@<ref>.service` systemd unit on a deterministic localhost port (`>= 3100`):

- Connects exclusively to `supa_<ref>` as `authenticator_<ref>` (guarded by Pigsty HBA `db: samerole` pairing) and executes `SET LOCAL ROLE` into `anon`, `authenticated`, or `service_role` after verifying the project JWT (or SupAuth owner JWKS).
- Desired component state (`active` vs. `paused`) is persisted per project and reconciled independently of FerrisKey Auth realms so REST maintenance or schema reloads never drop active Auth sessions.
- **Direct PostgreSQL URI for realtime subscriptions**: Postrust GraphQL subscriptions use `LISTEN/NOTIFY` on a session-bound connection; transaction pooling (`PG_PORT=6432`) silently delays notifications until refresh. SupaCloud therefore renders `db-direct-uri` / `PGRST_DB_DIRECT_URI` using `PG_DIRECT_HOST` / `PG_DIRECT_PORT` (defaults: `PG_HOST` / `5432`) whenever it differs from the pooler DSN.
- During every `supacloud-opsd` Release Saga (`postrust_schema_synced` stage), new Edge Functions or Pages releases are blocked from activating until Postrust converges across three escalating tiers:
  1. **Tier 1 (`NOTIFY`)**: Emits `SELECT pg_notify('pgrst', 'reload schema')` and polls the Postrust OpenAPI root for the expected table/RPC schema fingerprint.
  2. **Tier 2 (`SIGUSR1`)**: Verifies `/proc/<pid>/stat` process `starttime` ticks against `<ref>_postrust.current` and delivers `SIGUSR1` when `NOTIFY` listeners lag.
  3. **Tier 3 (Controlled Unit Restart)**: Restarts `supacloud-postrust@<ref>.service` and confirms `/ready` + OpenAPI convergence before advancing CAS release pointers.

## 4. Postrust 6.0 REST Compatibility Notes

Postrust `6.0.0` is a major HTTP API release: some REST requests that were previously answered are now refused or written differently to match PostgREST.

- **Writes require a supported body media type**: `text/plain`, `text/xml`, and `application/octet-stream` bodies return `400 PGRST102`; clients must send `application/json`. In compatibility mode an unknown `Content-Type` is also `400 PGRST102` on writes and function `POST`s.
- **`GET /rpc/<fn>` arguments**: a JSON body no longer supplies function arguments; pass them in the query string.
- **Functions returning plain values** (`RETURNS int`, `SETOF text`, etc.) are read like a one-column table named after the function: `select`, filters, and `order` must use that name, `limit`/`offset`/`Range` apply, and `PGRST_DB_MAX_ROWS` caps rows.
- **Compatibility-mode JSON formatting** now uses PostgreSQL's own JSON output: `select` column order, PostgreSQL whitespace, numeric/time formatting, `timestamptz` in the session time zone, and numeric `NaN`/infinity as text. Duplicate `select`, `columns`, or `on_conflict` parameters use the first value.
- **Quoted names and function settings** are honored in `order`, JSON paths, filters, `or`/`and`, and function-local `statement_timeout` / `SET` settings apply to REST calls.

Read-only GraphQL query budgets and mutation blocking (`GRAPHQL_MUTATION_DISABLED`) are specified in [architecture/graphql-mutation-boundary.md](architecture/graphql-mutation-boundary.md).

# Postrust v3.5.0 Runtime Pin, Patch Set & Lifecycle

[English](postrust-v3.5.0-adoption.md) | [简体中文](postrust-v3.5.0-adoption.zh-CN.md)

SupaCloud serves per-project PostgREST-compatible REST (`/rest/v1`) and read-only Hasura-dialect GraphQL (`/graphql/v1`) using a source-built, deterministic **Postrust `v3.5.0`** binary (`scripts/lib/postrust_pin.sh` and `scripts/build_supacloud_postrust.sh`). Upstream prebuilt container images are not used as production inputs.

## 1. Reviewed Patch Set (`docs/patches/`)

`scripts/build_supacloud_postrust.sh` and `docker/self-host/postrust/Dockerfile` apply SupaCloud's audited patch set on top of upstream `v3.5.0`:

| Patch File | Purpose |
| --- | --- |
| `docs/patches/postrust-v3.5.0-null-rpc-plus-query.patch` | Preserves JSON `null` RPC argument semantics and `+` URL query decoding parity with `@supabase/postgrest-js` |
| `docs/patches/postrust-v3.5.0-graphql-type-names.patch` | Stabilizes generated GraphQL type names across multi-schema tenant catalogs |
| `docs/patches/postrust-v3.5.0-sqlx-0.9.1.patch` | Aligns connection pool lifecycle and idle bounds with `sqlx 0.9.1` so multi-tenant hosts do not exhaust PostgreSQL `max_connections` |
| `docs/patches/postrust-v3.5.0-temporary-fixes.patch` | Consolidated temporary layer validated by `.github/workflows/postrust-temporary-fixes.yml` |

## 2. Per-Project Isolation & Component Lifecycle

Each project runs its own `supacloud-postrust@<ref>.service` systemd unit on a deterministic localhost port (`>= 3100`):

- Connects exclusively to `supa_<ref>` as `authenticator_<ref>` (guarded by Pigsty HBA `db: samerole` pairing) and executes `SET LOCAL ROLE` into `anon`, `authenticated`, or `service_role` after verifying the project JWT (or SupAuth owner JWKS).
- Desired component state (`active` vs. `paused`) is persisted per project and reconciled independently of GoTrue so REST maintenance or schema reloads never drop active Auth sessions.
- `supacloud-opsd` (`postrust_watchdog`) monitors unit health and generation markers (`<ref>_postrust.current` via `crates/fs-authority`).

## 3. Three-Tier Schema Reload Gate

During every `supacloud-opsd` Release Saga (`postrust_schema_synced` stage), new Edge Functions or Pages releases are blocked from activating until Postrust reflects newly applied SQL migrations:

1. **Tier 1 (`NOTIFY`)**: Emits `SELECT pg_notify('pgrst', 'reload schema')` and polls the Postrust OpenAPI root for the expected table/RPC schema fingerprint.
2. **Tier 2 (`SIGUSR1`)**: Verifies `/proc/<pid>/stat` process `starttime` ticks against `<ref>_postrust.current` and delivers `SIGUSR1` when `NOTIFY` listeners lag.
3. **Tier 3 (Controlled Unit Restart)**: Restarts `supacloud-postrust@<ref>.service` and confirms `/ready` + OpenAPI convergence before advancing CAS release pointers.

Read-only GraphQL query budgets and mutation blocking (`GRAPHQL_MUTATION_DISABLED`) are specified in [architecture/graphql-mutation-boundary.md](architecture/graphql-mutation-boundary.md).

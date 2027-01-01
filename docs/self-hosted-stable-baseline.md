# Self-Hosted Stable Baseline

[English](self-hosted-stable-baseline.md) | [简体中文](self-hosted-stable-baseline.zh-CN.md)

> Status: product boundary and acceptance contract
>
> Updated: 2027-01-01

This document defines the primary SupaCloud product boundary and its four release acceptance gates:

> **SupaCloud is a self-hosted multi-project application platform.**

Teams operate multiple isolated Supabase-compatible projects on their own infrastructure through a pure-Rust control and data plane (`platformd`, `opsd`, `data-gateway`, `worker-supervisor`), Web Console, operator CLI (`supacloud-admin`), project CLI (`supacloud`), atomic Release Saga delivery, VictoriaLogs/Prometheus observability, upgrade transactions, and disaster-recovery procedures.

The TypeScript application framework (`@supacloud/app`, `@supacloud/compiler`, `@supacloud/host`), ZModel/ZenStack governance, and AI Vibecoding tools are optional development layers. Standard `@supabase/supabase-js` applications run on the platform without adopting `@supacloud/app`.

## Product hierarchy

| Layer | Product role | Requirement for full-platform use |
| --- | --- | --- |
| Full Platform | Primary product: multi-project control plane, data gateway, runtime isolation, delivery, operations, upgrades, and recovery | Required for multi-project platform operations |
| Admin CLI, Web Console, and Project CLI | Standard operator and developer entrypoints | Required so hosts are operated without repository or SSH coupling |
| Application framework, compiler, SDK, and AI tools | Optional compile-time architecture governance, AOT codegen, and typed contracts | Not required |
| SupaCloud Standalone (`crates/standalone`) | Single-file single-project local-first runtime (Unix-socket PostgreSQL + embedded `SCR1` Bun worker) | Separate bounded product; not proof of Full Platform readiness |

## Primary supported profile

| Dimension | Baseline |
| --- | --- |
| Host | Linux with systemd |
| Primary OS acceptance target | Ubuntu 24.04 LTS |
| Primary architecture acceptance target | `amd64` |
| Database substrate | Pigsty `v4.7.0`, PostgreSQL 19 (`PG_VERSION=19`) |
| Edge gateway | SupaCloud-managed Pingap service (`crates/pingap-edge`) with safe `zstd`/`gzip` compression and static-asset cache headers |
| Control & data plane | Static musl Rust daemons (`supacloud-platformd`, `supacloud-opsd`, `supacloud-data-gateway`, `supacloud-worker-supervisor`), shared multi-realm FerrisKey `v0.10.x` (`:3333`, zero-password-reset migration from legacy GoTrue `v2.200.0`), per-tenant Postrust `v6.0.0`, pure-Rust `pgoutput` `realtime-gateway`, Rust `image-gateway`, Edge Runtime, Web Console, and VictoriaLogs |
| Storage | JuiceFS with PostgreSQL metadata by default, or an explicit per-project S3-compatible binding |
| Artifact mode | Published, SHA256-verified, provenance/Ed25519-attested release artifacts |
| HA claim | None for the single-host baseline |

Other Linux distributions, `arm64` hosts, Podman single-node (`podman`), and Standalone remain supported within their documented boundaries in [deployment-profiles.md](deployment-profiles.md), and require separate evidence rather than inheriting primary Pigsty acceptance claims. Coordinated control-plane/Web Console/Edge Runtime upgrades require persisted `EDGE_RUNTIME_MODE=external`; Pingap and FerrisKey upgrade on independent surfaces.

## Support matrix

| Area | Status | Boundary and evidence |
| --- | --- | --- |
| Native single-host Full Platform | Stable baseline target | Ubuntu 24.04 LTS, `amd64`, systemd, Pigsty `v4.7.0` / PostgreSQL 19, Pingap, Rust control/data plane, and verified release artifacts; Gates 2–4 require dated real-host records |
| SupaCloud Standalone (`crates/standalone`) | Separate bounded product | Single-project single-binary runtime with Unix-socket PostgreSQL and `SCR1` worker; not evidence for multi-project Full Platform acceptance |
| Podman single-node and other OS/`arm64` paths | Deployment-specific / separate acceptance | Governed by [deployment-profiles.md](deployment-profiles.md) and [podman-cluster-migration.md](podman-cluster-migration.md) |
| Offline air-gap bundles | Supported delivery mode | Ed25519-signed `linux-amd64` / `linux-arm64` `.run` and `.tar.xz` bundles; see [offline-airgap-delivery.md](offline-airgap-delivery.md) |
| External project-scoped S3 storage | Deployment-specific / separate acceptance | Explicit per-project S3 binding with zero fallback to global storage; see [image-service-imgproxy-compatibility.md](image-service-imgproxy-compatibility.md) |
| Zero-control-plane data-plane serving | Independent systemd cgroups | `supacloud-data-gateway` (`:9112`), `supacloud-worker-supervisor` (`:9114`), Postrust, and FerrisKey (`:3333`) serve active signed tenant snapshots without `PartOf=supacloud.service`; not a multi-host HA claim |
| HA, multi-node scheduling, and multi-region failover | Out of scope for single-host baseline | Requires dedicated Patroni/cluster failover, capacity, and recovery drills |
| Application framework, compiler, SDK, and AI tools | Optional development layer | Accelerates typed feature delivery; never required to provision or operate projects |

## Platform boundaries

### Control plane (`platformd` & `opsd`)

`supacloud-platformd` (`control-bff`, `studio-host`, `meta-db`) and `supacloud-opsd` (`:9110`) own project identity, encrypted credentials, collaborator RBAC, Pingap route reconciliation, Unified Release Saga orchestration (`supacloud.release-control.v2`), backup inventories, and diagnostics.

Every mutating operation follows six steps:

1. Verify authorization and preconditions.
2. Persist operation intent with a monotonic fencing lease (`project_mutations`).
3. Execute idempotent or forward-recoverable steps only.
4. Read back authoritative resource state (including the 3-tier Postrust schema reload gate).
5. Reconcile unknown or interrupted observations against the original mutation ID before admitting new mutations.
6. Record succeeded, auto-CAS-rolled-back, or operator-action-required outcomes.

### Data plane (`data-gateway`, `worker-supervisor`, Postrust, FerrisKey, Realtime)

Pingap routes authenticated REST and read-only GraphQL directly to per-tenant Postrust (`:310x`), Auth (`/auth/v1/*` & `/realms/{ref}/*`) to shared multi-realm FerrisKey (`:3333`) and `auth-broker`, Realtime WebSockets to pure-Rust `pgoutput` `supacloud-realtime-gateway` (`:4000`), and `/functions/v1*` plus `/storage/v1*` directly to `supacloud-data-gateway` (`127.0.0.1:9112`). `data-gateway` verifies JWTs and opaque `sb_*` keys from signed tenant snapshots, serves the private `pgredis` L1 + `LISTEN/NOTIFY` cache/rate-limit plane, enforces distributed locks and 4-state idempotency barriers, and dispatches synchronous worker traffic and PGMQ background admissions without traversing the control-plane HTTP listener.

### Delivery optimization boundary

Pingap enables negotiated `zstd`/`gzip` encoding where route contracts allow it and serves static Pages releases directly from `file_server` using precompressed `br`/`zstd`/`gzip` assets, optional `.avif`/`.webp` sidecars (`Vary: Accept`), and kernel page cache without a gateway disk-cache plugin. HTML (`no-cache`), missing `404` assets (`no-cache`), release pointers (`no-store`), and authenticated APIs remain revalidated or uncached.

## Release vocabulary

| Term | Meaning |
| --- | --- |
| Platform release | A verified tuple of `platformd`, `opsd`, `data-gateway`, `worker-supervisor`, Web Console, Edge Runtime, configuration contracts, and pinned component versions |
| Project application release | An immutable project bundle (Edge Functions, Pages archive, schedules, and forward migration inventory) orchestrated by `opsd` |
| Infrastructure upgrade | An independent Pigsty, PostgreSQL, Pingap, FerrisKey, Realtime, storage, or OS transition with its own rollback rules |
| Restore receipt | Dated evidence that an independent snapshot was restored and verified across DB, objects, secrets, routes, functions, and cross-tenant isolation, with measured RPO/RTO |

## Four acceptance gates

1. **Gate 1 — Product and support boundary**: Published root README and documentation index clearly distinguish Full Platform, Standalone, and optional application engineering, with explicit OS/arch/Pigsty pins and HA limits.
2. **Gate 2 — Clean installation and two-project isolation**: Fresh Ubuntu 24.04 `amd64` host running published artifacts hosts both a plain `@supabase/supabase-js` project and an `@supacloud/app` project, proving strict cross-tenant DB/Auth/REST/Storage/Functions denial, immutable release read-back, and clean reboot convergence.
3. **Gate 3 — Stateful platform upgrade**: Upgrade from the previous release with live tenant state, recording source/target manifests, artifact digests, migration checks, component health read-back, observation-timeout handling, and rollback targets.
4. **Gate 4 — Independent full-project recovery**: Restore from an off-host snapshot into a clean environment and verify DB state, objects, encrypted secrets, Auth boundaries, active routes, functions, queues, cross-project isolation, and measured RPO/RTO.

## Evidence states

| State | Meaning |
| --- | --- |
| Implemented | Source code or documentation exists in the repository |
| Locally verified | Deterministic unit, fixture, or single-machine integration test passed |
| Release verified | Published GitHub Release / npm artifact, checksum, and provenance verified |
| Deployed | Named host installed the verified artifact and passed health read-back |
| Accepted online | Authenticated representative multi-tenant workload passed on the target host |
| Incomplete | Required evidence is missing, interrupted, or unmeasured |

## Security isolation and package boundary checklist

Merging a pull request is not a production deploy (合码≠上线). `docker/self-host` boots a single-tenant evaluation stack and never substitutes for Gate 2 multi-project Pigsty + multi-realm FerrisKey verification.

| Gate | Pass condition |
| --- | --- |
| Tenant secrets | `db_password`, `jwt_secret`, `anon_key`, `service_role_key`, and `s3_secret_key` are stored only in AES-256-GCM `*_encrypted` columns (`enc:v2:` HKDF-SHA256 + AAD; legacy `enc:v1:` auto-rewrapped during `init-db`). Lookups use key hashes (`anon_key_hash`, `service_role_key_hash`, `secret_key_hash`). Startup migrates any residual plaintext, verifies decrypt round-trip, and clears plaintext columns. |
| CONNECT | Provisioned project and branch databases `REVOKE CONNECT` from `PUBLIC` and `supabase_realtime_admin`. `role_<ref>` and `authenticator_<ref>` receive `CONNECT` only on `supa_<ref>`. |
| HBA pairing | Pigsty `pg_hba.conf` admits loopback `authenticator_<ref>` and `role_<ref>` on `127.0.0.1/32` only when they belong to the `NOLOGIN` role named identically to the database (`db: samerole`), followed by an explicit reject rule for unpaired logins. |
| Cluster LOGIN audit | `supabase_auth_admin` (Auth projection/migration compatibility) and `supabase_admin` (`pgoutput` Realtime CDC) retain cluster-wide names required upstream. `GET /v1/system/cluster-login-audit` reports active sessions without exposing passwords or SQL text. A leaked cluster password still opens tenant databases as those roles; audit is not isolation. |
| Default app init | Bare `supacloud app init` is template `minimal`. It installs `@supacloud/app`, `@supacloud/compiler`, `@supacloud/host`, and Effect. The data-plane client remains `@supabase/supabase-js`. `--template client` is the supabase-js-only scaffold. `command`, `model-command`, `fullstack`, and `enterprise-vibecoding` remain explicit recipes. |
| ZenStack & DB split | ZenStack and Kysely live in `@supacloud/db-zenstack`. `@supacloud/db` splits zero-eval runtime primitives from offline governance (lazy `libpg-query`) and does not depend on ZenStack; the Rust control plane never imports ZenStack. |
| Angular boundary | The optional Angular `inject()` adapter and `HttpClient` live exclusively in `@supacloud/app/runtime`. `@supacloud/app`, `@supacloud/app/core`, `@supacloud/app/http`, and `@supacloud/app/pending-work` remain Angular-free. |
| Compose vs Pigsty | A `docker/self-host` boot is never recorded as a Gate 2 two-project Pigsty pass. |
| Realtime share | The Realtime engine on `:4000` is the pure-Rust `pgoutput` `supacloud-realtime-gateway` (legacy Elixir `container` rollback and `wal2json` are retired). Production traffic share remains `uncounted` until measured on a named host below. |
| Gates 2–4 and HA | Claimed only from dated passes on named real hosts, never from repository merges alone. |

### Re-applying Pigsty HBA pairing

Pigsty regenerates `/pg/data/pg_hba.conf` from `pg_hba_rules`. Always ensure `samerole` NOLOGIN role memberships exist (`WITH INHERIT FALSE, SET FALSE`) before re-applying the reject rules so active tenants are not locked out:

```bash
cd /path/to/supacloud
PIGSTY_PATH="${PIGSTY_PATH:-$HOME/pigsty}" bash -c 'source ./install.sh && ensure_pigsty_tenant_hba_rule'
```

### Realtime `:4000` production traffic measurement

| Measurement | Value | Host | Date | Method |
| --- | --- | --- | --- | --- |
| Realtime `:4000` share of production WebSocket traffic | uncounted | | | |

## Pre-release Rust parity & transport verification gates

Before cutting a platform release, run the local Rust control/data-plane contract tests, production surface freeze gate (`docs/production-readiness-matrix.json`), 7-stage chaos fault drill, and multi-window soak check:

- `cargo test --manifest-path crates/Cargo.toml -p supacloud-meta-db -p supacloud-studio-host -p supacloud-control-bff -p supacloud-data-gateway -p supacloud-opsd -p supacloud-repo-doctor`
- `cargo run --manifest-path crates/Cargo.toml -p supacloud-repo-doctor --locked -- production-readiness --root .`
- `supacloud-doctor soak --url https://<host>/health --metrics-url https://<host>/metrics --duration-secs 259200 --window-secs 60`
- `supacloud-platformd rust-ops-fault-drill` (7 verified stages including mid-saga crash fencing recovery, fail-closed tenant isolation, and noisy-neighbor GCRA fairness)
- `supacloud-platformd production-gate-runner <gate2|gate3|gate4|realtime-traffic>` (emits `supacloud.production-gate-receipt.v1`; loopback/synthetic endpoints are honestly graded `locally_verified`, never `accepted_online`)

Passing in-process Cargo, Bun, and loopback runner checks is pre-release verification only, not multi-tenant production host acceptance.

## Implementation references

- [Platform installation and operations](platform-operations.md)
- [Multi-tenant control and data plane architecture](architecture-multi-tenant.md)
- [Rust autonomous operations and Release Saga](rust-ops-cutover.md)
- [PostgreSQL 19 and Pigsty v4.7 upgrade runbook](postgres-major-upgrade.md)
- [Unified CLI and MCP reference](cli-guide.md)

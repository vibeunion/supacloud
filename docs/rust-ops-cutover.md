# Rust Autonomous Operations & Data-Plane Cutover (`supacloud.release-control.v2`)

This document specifies the Rust service architecture implementing Wrangler-grade developer experience, unified Release Saga orchestration, Postrust schema reload gating, automatic CAS rollback, zero-Management-API data-plane execution, GitHub Actions dual-architecture binary compilation, and the planned-downtime migration runbook.

## 1. Crate & Service Topology

| Crate / Package | Artifact / Port | Responsibility |
| --- | --- | --- |
| `crates/contracts` (`supacloud-contracts`) | Library + `contracts/wire.schema.json` | Canonical `supacloud.release-control.v2`, `supacloud.project-release-apply.v1`, `supacloud.project-release-checkpoint.v1`, `supacloud.data-plane-snapshot.v1`, 64 KiB public payload & 26-key redaction validator, quote/dollar-quote-aware SQL rollback safety lexer, HMAC-SHA256 snapshot signing |
| `crates/fs-authority` (`supacloud-fs-authority`) | Library | `O_NOFOLLOW \| O_CLOEXEC` inode-race-verified reads, temp-inode + `fsync` + atomic `rename` + parent-dir `fsync` writes, CAS stores for `.project-release.json`, `active-release.json`, `<ref>_postrust.current`, and `data-plane-snapshot.json` |
| `crates/opsd` (`supacloud-opsd`) | `127.0.0.1:9110` (`supacloud-opsd.service`) | Unified Release Saga state machine, `project_mutations` fencing lease store, 3-tier Postrust Schema Reload Gate, Canary SLO gate, reverse-topological Auto-CAS Rollback, artifact generation GC, and Planned-Downtime Cutover CLI/API |
| `crates/data-gateway` (`supacloud-data-gateway`) | `127.0.0.1:9112` (`supacloud-data-gateway.service`) | Lock-free signed snapshot tenant registry, constant-time `sb_*` opaque API key & JWT auth, direct `backgroundRoutes` PGMQ admission (`202 Accepted`), consolidated `pgredis-runtime` (zero-copy `Bytes` L1 cache + `LISTEN/NOTIFY` pause-on-disconnect coherency + `SERIALIZABLE` `getset` + 4 rate-limiters + counters on `/internal/v1/{cache,ratelimit,admin/*}`), Distributed Locks & 4-state Idempotency Barriers (`/v1/projects/:ref/{locks/*,idempotency/*}` with monotonic `fencing_token`), real-time SSE `/v1/projects/:ref/tail`, SSH-free `dev --remote` session routing, and Storage 1 GiB quota proxy |
| `crates/worker-supervisor` (`supacloud-worker-supervisor`) | `127.0.0.1:9114` (`supacloud-worker-supervisor.service`) | Worker lifecycle (`Loading -> Initializing -> Ready -> Draining -> Destroying -> Closed \| Quarantined`), fair-share concurrency backpressure (`429`), `compat_epoch` admission, `SIGKILL` Quarantine, plus consolidated Async Background Function Worker (`project_tasks` `edge_function` + `LISTEN/NOTIFY` + `enc:v1:`/`enc:v2:` AES-256-GCM decryption + `project_task_attempts` + `background_task_mirrors`), Scheduled Cron/One-Shot Dispatcher (`scheduled_jobs` + `scheduled_function_runs`), and Outbound Webhook Dispatcher (`webhook_outbox` + `webhook_deliveries` + `v1=` HMAC-SHA256 + SSRF guard) |
| `@supacloud/delivery` (`release-saga-contract.ts`) | Shared TS library | Byte-identical TypeScript validators, SQL rollback safety classifier, and HMAC-SHA256 snapshot signer tested against `crates/contracts/contracts/wire.schema.json` |
| `@supacloud/management-api` (`project-releases.ts`, `rust-opsd.service.ts`, `rust-opsd.service.ts`) | `:8080` Studio/CLI BFF + Pingap reconciler | Collaborator RBAC (`operations.read` / `operations.manage`), `SUPACLOUD_CUTOVER_QUIESCED=1` downtime fence, automatic `reconcileTenantsFromDatabase` + `reloadPostrustSchema` lifecycle hooks, and single-track default Pingap routing (`SUPACLOUD_DATA_GATEWAY_ENGINE=rust`) directing `/functions/v1*` and `/storage/v1*` to `127.0.0.1:9112` with zero direct Pingap -> `:9005` failover |

All three Rust daemons run in independent systemd cgroups without `PartOf=supacloud.service` or `BindsTo=supacloud.service`, and ports `9110`, `9112`, `9114` are reserved in `RESERVED_PLATFORM_PORTS`.

## 2. GitHub Actions Compilation & Delivery Pipeline (Zero Host Cargo)

Target production servers never install `rustc` or `cargo`. All Rust binaries (`supacloud-opsd`, `supacloud-data-gateway`, `supacloud-worker-supervisor`) are compiled and attested exclusively in GitHub Actions across four workflows:

1. **`.github/workflows/rust.yml`**: PR gate enforcing `cargo metadata --locked`, `cargo fmt --all --check`, `cargo clippy --all-targets --locked -- -D warnings`, `cargo test --locked`, and `cargo build --release --locked` across all 10 Rust crates.
2. **`.github/workflows/release-please.yml`**: Cross-compiles `supacloud-{opsd,data-gateway,worker-supervisor}-linux-{amd64,arm64}`, verifies strict allowlist membership in `packages/management-api/src/release-manifest.ts` (`SUPACLOUD-RELEASE.json` + `SHA256SUMS`), attaches SLSA build provenance (`actions/attest-build-provenance@v4`), and publishes to GitHub Releases.
3. **`.github/workflows/rust-ops-release.yml`**: PR & CI dual-arch (`amd64` + `arm64`) build and zero-Rust preflight smoke workflow (`PATH=/usr/bin:/bin`), while official release publishing is unified single-track into `release-please.yml` (`management-api-v*`) and `offline-bundle-release.yml`.
4. **`.github/workflows/offline-bundle-release.yml` & `install.sh`**: Packages `core/bin/supacloud-{opsd,data-gateway,worker-supervisor}` into Ed25519-signed `.run` / `.tar.xz` installers and executes `supacloud-opsd cutover migrate` automatically during `install.sh` and `supacloudctl.sh` activation.

## 3. Unified Release Saga State Machine & Auto-CAS Rollback

1. **`preflight_fenced`**: Acquires `project_mutations` fencing lease (`fencing_epoch`), verifies cross-resource mutex, snapshots `BeforeReadBackSnapshot`, and classifies staged SQL batches via `classify_migration_rollback_safety`. Destructive DDL without `allowDestructiveMigrations=true` fails closed with `409 DESTRUCTIVE_MIGRATION_REQUIRES_APPROVAL`.
2. **`resources_reconciled` -> `migrations_applied`**: Idempotently converges declared runtime bindings and applies Expand-compatible or explicitly approved migrations.
3. **`postrust_schema_synced` (3-Tier Postrust Schema Reload Gate)**:
   - **Tier 1**: Sends `SELECT pg_notify('pgrst', 'reload schema')` and polls Postrust OpenAPI root until expected schema fingerprints appear.
   - **Tier 2**: Reads `<ref>_postrust.current`, verifies `/proc/<pid>/stat` process `starttime` ticks against recorded generation, and sends `SIGUSR1`.
   - **Tier 3**: Restarts `supacloud-postrust@<ref>.service` and verifies `/ready` + OpenAPI schema convergence before code activation.
4. **`candidates_preheated` -> `functions_activated` -> `frontend_activated` -> `schedules_converged` -> `canary_verifying` -> `reconciled`**: Preheats candidate worker bundles and advances CAS authority pointers in topological order, followed by smoke probes and 5xx SLO window verification.
5. **Reverse-Topological Auto-CAS Rollback (`Schedules -> Frontend -> Functions`)**:
   - Triggered automatically on post-activation failure or Canary SLO breach whenever `autoRollbackEligible == true` (retaining additive Expand migrations in `retainedExpandMigrations`).
   - Every rollback CAS compares against `afterSnapshot`. If a newer hotfix already superseded a pointer, rollback halts with `STALE_AUTHORITY_SUPERSEDED` rather than clobbering newer state (`crates/opsd/tests/fault_injection_drill.rs`).

## 4. Planned-Downtime Migration Runbook (`停机迁移`)

Repository merge does not mutate live hosts (`合码≠上线`). Execute the cutover during a scheduled maintenance window using prebuilt GitHub Actions artifacts:

For projects carrying legacy `anon` or `service_role` JWTs, follow the
[project API key migration checks](project-api-key-migration.md) before and
after the switch. The sample historical tags below do not include this fix.

```bash
# Option A: Preview 6-step cutover plan against a GitHub Release tag (read-only)
bash scripts/cutover_rust_ops.sh --dry-run --release-tag management-api-v0.166.0

# Option B: Execute planned-downtime cutover downloading & SHA256-verifying GitHub Release binaries
sudo bash scripts/cutover_rust_ops.sh --apply --release-tag management-api-v0.166.0

# Option C: Air-gapped host cutover from extracted supacloud-rust-ops-linux-<arch>.tar.zst or offline bundle
sudo bash scripts/cutover_rust_ops.sh --apply --assets-dir /opt/supacloud/rust-ops/bin

# Emergency rollback to legacy Bun proxy path (sets SUPACLOUD_DATA_GATEWAY_ENGINE=legacy-bun & stops Rust units):
sudo bash scripts/cutover_rust_ops.sh --rollback
```

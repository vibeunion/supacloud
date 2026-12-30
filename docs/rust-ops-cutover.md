# Rust Autonomous Operations & Data-Plane Cutover (`supacloud.release-control.v2`)

[English](rust-ops-cutover.md) | [简体中文](rust-ops-cutover.zh-CN.md)

This specification defines the pure-Rust operational daemons, unified Release Saga state machine, 3-Tier Postrust Schema Reload Gate, reverse-topological Auto-CAS Rollback, static musl CI delivery pipeline, and planned-downtime host cutover runbook.

## 1. Rust Daemon & Crate Topology

| Crate / Binary | Listener / Unit | Responsibility |
| --- | --- | --- |
| `crates/contracts` (`supacloud-contracts`) | Shared library + `contracts/wire.schema.json` | Canonical `supacloud.release-control.v2`, `supacloud.project-release-apply.v1`, `supacloud.project-release-checkpoint.v1`, `supacloud.data-plane-snapshot.v1`, 64 KiB payload & 26-key redaction validator, dollar-quote-aware SQL rollback safety lexer, HMAC-SHA256 snapshot signing |
| `crates/fs-authority` (`supacloud-fs-authority`) | Shared library (`cap-std` + `rustix`) | `O_NOFOLLOW \| O_CLOEXEC` inode-verified reads, temp-inode + `fsync` + atomic `rename` + parent-dir `fsync` writes, CAS pointer stores for `.project-release.json`, `active-release.json`, `<ref>_postrust.current`, and `data-plane-snapshot.json` |
| `crates/platformd` (`supacloud-platformd`) | `:8080` / `:9090` (`supacloud.service`) | `#![forbid(unsafe_code)]` multicall platform control-plane BFF (`control-bff` + `studio-host` + `meta-db`), collaborator RBAC (`operations.read` / `operations.manage`), `SUPACLOUD_CUTOVER_QUIESCED=1` downtime fence, Pingap single-track routing (`SUPACLOUD_DATA_GATEWAY_ENGINE=rust`), and host `ops-tooling` subcommands |
| `crates/opsd` (`supacloud-opsd`) | `127.0.0.1:9110` (`supacloud-opsd.service`) | Unified Release Saga state machine, `project_mutations` fencing lease store, 3-Tier Postrust Schema Reload Gate, Canary SLO gate, reverse-topological Auto-CAS Rollback, scheduled platform backups, bounded function-version retention GC, and `postrust_watchdog` |
| `crates/data-gateway` (`supacloud-data-gateway`) | `127.0.0.1:9112` (`supacloud-data-gateway.service`) | Lock-free signed snapshot tenant registry, constant-time `sb_*` & JWT verification, direct `backgroundRoutes` PGMQ admission (`202 Accepted`), consolidated `pgredis` L1 cache + `LISTEN/NOTIFY` coherency + 4 rate-limiters (`/internal/v1/{cache,ratelimit,admin/*}`), Distributed Locks & 4-state Idempotency Barriers (`/v1/projects/:ref/{locks/*,idempotency/*}`), real-time SSE `/v1/projects/:ref/tail`, SSH-free `dev --remote` routing, and Storage / TUS / vector data plane |
| `crates/worker-supervisor` (`supacloud-worker-supervisor`) | `127.0.0.1:9114` (`supacloud-worker-supervisor.service`) | Worker lifecycle (`Loading -> Initializing -> Ready -> Draining -> Destroying -> Closed \| Quarantined`), fair-share concurrency backpressure (`429`), `compat_epoch` admission, `SIGKILL` quarantine, Async Background Function Worker (`project_tasks` + AES-256-GCM payload decryption + DLQ), Scheduled Cron/One-Shot Dispatcher (`scheduled_jobs`), and Outbound Webhook Dispatcher (`webhook_outbox` + `v1=` HMAC-SHA256 + SSRF guard) |
| `@supacloud/delivery` | Shared TypeScript package | Byte-identical TypeScript validators, SQL rollback safety classifier, and HMAC-SHA256 snapshot signer verified against `crates/contracts/contracts/wire.schema.json` |

`supacloud-opsd`, `supacloud-data-gateway`, and `supacloud-worker-supervisor` run in independent systemd cgroups without `PartOf=supacloud.service` or `BindsTo=supacloud.service`. Ports `9110`, `9112`, and `9114` are reserved in `RESERVED_PLATFORM_PORTS`.

## 2. Static Musl CI Compilation & Delivery (Zero Host Toolchain)

Production hosts never install `rustc` or `cargo`. All Linux release binaries are built in GitHub Actions as static musl executables (configured with `mimalloc` and a 2 MiB default thread stack) and verified before installation:

1. **`.github/workflows/rust.yml`**: Enforces `cargo metadata --locked`, `cargo fmt --all --check`, `cargo clippy --all-targets --locked -- -D warnings`, and `cargo test --locked` across the 29-crate workspace.
2. **`.github/workflows/release-please.yml` & `.github/workflows/rust-ops-release.yml`**: Cross-compiles `linux-amd64` and `linux-arm64` binaries (`supacloud-platformd`, `supacloud-opsd`, `supacloud-data-gateway`, `supacloud-worker-supervisor`, `supacloud-realtime-gateway`, `supacloud-image-gateway` with pure-Rust `candle` safetensors), verifies `SUPACLOUD-RELEASE.json` allowlists and `SHA256SUMS`, and attaches SLSA build provenance (`actions/attest-build-provenance@v4`).
3. **`.github/workflows/offline-bundle-release.yml` & `install.sh`**: Packages all core binaries into Ed25519-signed `.run` / `.tar.xz` offline installers and runs `supacloud-opsd cutover migrate` during host activation.

## 3. Unified Release Saga State Machine & Auto-CAS Rollback

1. **`preflight_fenced`**: Acquires a monotonic `project_mutations` fencing lease (`fencing_epoch`), snapshots `BeforeReadBackSnapshot`, and classifies staged SQL batches via `classify_migration_rollback_safety`. Destructive DDL without `allowDestructiveMigrations=true` fails closed with `409 DESTRUCTIVE_MIGRATION_REQUIRES_APPROVAL`.
2. **`resources_reconciled` -> `migrations_applied`**: Converges declared runtime bindings and applies Expand-compatible or explicitly approved forward SQL migrations.
3. **`postrust_schema_synced` (3-Tier Postrust Schema Reload Gate)**:
   - **Tier 1**: Emits `SELECT pg_notify('pgrst', 'reload schema')` and polls the Postrust OpenAPI root until expected schema fingerprints appear.
   - **Tier 2**: Reads `<ref>_postrust.current`, verifies `/proc/<pid>/stat` `starttime` ticks against the recorded process generation, and sends `SIGUSR1`.
   - **Tier 3**: Restarts `supacloud-postrust@<ref>.service` and confirms `/ready` plus OpenAPI schema convergence before activating application code.
4. **`candidates_preheated` -> `functions_activated` -> `frontend_activated` -> `schedules_converged` -> `canary_verifying` -> `reconciled`**:
   - Preheats candidate Edge Function bundles, advances CAS authority pointers in topological order, and evaluates smoke probes plus the Canary 5xx SLO window.
   - For managed Application targets configured with a non-default `delivery_tier` (`native-aot`, or `auto` resolved by `control-bff` for verified `pureAotCompatible` targets with `bundle/index.aot.ts` on Bun >= `1.5.0`), `supacloud-opsd` (`crates/opsd/src/stage2_derivation.rs`) pre-verifies the typed `.aot.ts` SHA-256 digest and zero-eval invariants, runs pinned Bun inside a scrubbed temporary sandbox (`--no-env-file`, no tenant secrets or network), and stores derived shared-runtime `.aot` artifacts in the content-addressed host cache `/var/supacloud/application-derived-cache` before atomic unit activation (see [Tiered AOT Governance](architecture/tiered-aot-governance.md)).
5. **Reverse-Topological Auto-CAS Rollback (`Schedules -> Frontend -> Functions`)**:
   - Triggered automatically on post-activation probe failure or Canary SLO breach whenever `autoRollbackEligible == true` (retaining additive Expand migrations in `retainedExpandMigrations`).
   - Compares every CAS pointer against `afterSnapshot`; if a newer hotfix already superseded a pointer, rollback halts cleanly with `STALE_AUTHORITY_SUPERSEDED` rather than overwriting newer state.

## 4. Planned-Downtime Host Cutover Runbook

Repository merges never mutate live servers (`合码≠上线`). Execute host cutovers during a scheduled maintenance window using verified release artifacts:

```bash
# Option A: Preview the 6-step cutover plan against a published release tag (read-only)
bash scripts/cutover_rust_ops.sh --dry-run --release-tag <published-release-tag>

# Option B: Execute planned-downtime cutover with SHA256-verified GitHub Release binaries
sudo bash scripts/cutover_rust_ops.sh --apply --release-tag <published-release-tag>

# Option C: Air-gapped host cutover from extracted offline bundle binaries
sudo bash scripts/cutover_rust_ops.sh --apply --assets-dir /opt/supacloud/rust-ops/bin

# Emergency rollback to a previous prebuilt Rust release tag if required during cutover validation
sudo bash scripts/cutover_rust_ops.sh --apply --release-tag <previous-rust-release-tag>
```

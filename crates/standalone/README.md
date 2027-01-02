# supacloud-standalone (`crates/standalone`)

Thin-shell single-file pure-Rust single-project SupaCloud runtime (`supacloud-standalone` / `supacloud lite`) converging directly onto mainline SupaCloud Rust crates over embedded PostgreSQL 18/19: Postrust v6 (`v6.0.0+supacloud.1`) REST + Hasura-dialect GraphQL, Zero-Fork FerrisKey `v0.10.2` Multi-Realm OIDC 2.1 (`/realms/{realm}/*` + `supacloud-auth-broker` + `supacloud-data-gateway::sdk_proxy` `/auth/v1/*`, zero GoTrue, zero mock OIDC simulator), all 9 canonical mainline tenant SQL modules + live `pg_cron`, embedded mainline `supacloud-data-gateway` (`storage_engine` Object Storage RLS, TUS 1.0.0 Resumable Uploads, Signed URLs, `pgvector` ANN Vector Buckets, Distributed Fencing Locks, Idempotency state machine, `pgredis` KV & GCRA rate-limiting, AWS S3 SigV4 storage, and `mqtt_ingress_core` durable PostgreSQL MQTT credentials & batch-and-bisect `pgmq_public` ingestion), embedded mainline `supacloud-worker-supervisor` (Epoch 2 `WorkerPoolSupervisor`, Hotpath Bounded Admission, Timezone Cron, Async Task Backoff/Aborts, and live PostgreSQL Transactional Outbox Relay `supacloud_outbox_events -> pgmq_public.send_idempotent`), `supacloud-ai-gateway`, `supacloud-image-core` (`AVIF` / `moxcms` ICC / C2PA / pure-Rust `hayro` PDF rasterization), Native Rust Realtime, Two-Mode `PublishAot` (`js-bundle` + `native-aot`) `--app-bundle` hosting, `/_studio`, and embedded `SCR1` BunJS Edge Worker.

## Responsibilities & Invariants

- Runs PostgreSQL over a private `0700` Unix Domain Socket + loopback TCP port (`pg_engine.rs`) with project state stored under `.supacloud/`, bootstrapping all 9 canonical mainline SQL modules (`pgmq-public`, `auth-jwt-helpers`, `postrust-request-context`, `storage-path-helpers`, `workflows-public`, `commands-public`, `artifacts-public`, `search-public`, `realtime-auto-attach-trigger`) plus live `pg_cron` (`cron.schedule` -> `croner`), requiring zero Docker, Pigsty, or system `bun` installation on the host.
- Routes 100% of `/rest/v1/*` and `/graphql/v1` directly through mainline `supacloud_data_gateway::sdk_proxy` to the managed `postrust` (`v6.0.0+supacloud.1`) sidecar, and converges 100% of `/auth/v1/*` and `/realms/*` onto genuine Zero-Fork `ferriskey-api` (`v0.10.2`, auto-migrating all 135 SQL migrations into isolated `supacloud_iam` and provisioning the project realm, Aegis RLS mappers, Abyss internal OIDC broker, and signed webhook) + `supacloud_auth_broker` + `supacloud_data_gateway::{sdk_proxy, auth_admin}`; auto-hydrates and caches OS/arch `.tar.gz` / binary sidecars (`postrust v6.0.0+supacloud.1` & `ferriskey v0.10.2`) into `~/.cache/supacloud/standalone/sidecars/` with executable magic & SHA-256 verification (`sidecar_hydration.rs`).
- Converges Storage, Worker Supervisor, and MQTT onto mainline crates with zero parallel duplication: `storage_engine` + `storage_compat` + `vector` serve `/storage/v1/*`, `/v1/storage/vector/*`, and `/v1/projects/{project_ref}/storage/*` directly over `TenantPostgresBackend::from_pool` (`raw_pg_pool`) with an in-process `supacloud-image-core` hook and unified `supacloud-{project_ref}/{bucket}/{key}` S3 SigV4 physical layout; `supacloud-worker-supervisor` powers `/v1/outbox/*`, `/v1/admission/*`, `/internal/runtime-compat`, and live `public.supacloud_outbox_events` Transactional Outbox Relay; `supacloud_data_gateway::mqtt_ingress_core` backs the thin in-process MQTT 5.0 TCP frame broker (`--mqtt` / `--mqtt-port`).
- Verifies symmetric `HS256` tokens / `sb_*` opaque keys and asymmetric `ES256` / `RS256` / `EdDSA` FerrisKey OIDC tokens across REST, GraphQL, Auth, Storage, Vector Buckets, S3 SigV4, DataGateway, Worker-Supervisor, Realtime, Edge Functions, and `--app-bundle`, returning `410 UPGRADE_TO_OIDC_PKCE` on retired GoTrue password/signup endpoints and enforcing causal read consistency (`x-supacloud-min-lsn` / `x-supacloud-lsn`).

## Crate Metadata

- **Cargo Package**: `supacloud-standalone`
- **Targets**: Library (`supacloud_standalone`) + Binary (`supacloud-standalone`)
- **Internal Workspace Dependencies**: `supacloud-ai-gateway`, `supacloud-app-compiler`, `supacloud-auth-broker`, `supacloud-contracts`, `supacloud-data-gateway`, `supacloud-dataplane-core`, `supacloud-fs-authority`, `supacloud-image-core`, `supacloud-realtime-gateway`, `supacloud-runtime-core`, `supacloud-worker-supervisor`
- **Source Modules**: `src/app_bundle.rs`, `src/auth_broker_host.rs`, `src/bg_tasks.rs`, `src/cli.rs`, `src/data_gateway_host.rs`, `src/embedded_runtime.rs`, `src/gotrue_host.rs`, `src/image_transform.rs`, `src/lib.rs`, `src/main.rs`, `src/mqtt_host.rs`, `src/pg_engine.rs`, `src/project_state.rs`, `src/rest_plane.rs`, `src/router.rs`, `src/sidecar_hydration.rs`, `src/sql_modules_parity.rs`, `src/storage_local.rs`, `src/worker_host.rs`

## Focused Verification

```bash
cargo clippy --manifest-path crates/Cargo.toml -p supacloud-standalone --all-targets --locked -- -D warnings
cargo test --manifest-path crates/Cargo.toml -p supacloud-standalone --locked
```

## Related Specifications

[README Standalone Quickstart](../../README.md#supacloud-lite) · [Vibecoding Golden Paths](../../docs/vibecoding-golden-paths.md) · [Rust Workspace Inventory](../README.md)

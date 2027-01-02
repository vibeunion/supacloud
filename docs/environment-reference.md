# Environment Variables, Runtime Paths & Port Reference

[English](environment-reference.md) | [简体中文](environment-reference.zh-CN.md)

This reference catalogs the authoritative configuration files, reserved daemon ports, filesystem state paths, and environment variables across SupaCloud's installation scripts (`setup.sh` / `install.sh` / `switch.sh`), pure-Rust control and data plane (`crates/*`), single-file Standalone runtime (`crates/standalone`), and TypeScript developer/compiler stack (`packages/*`).

For baseline installer templates, see tracked [config.env](../config.env) and [supacloud.yml.example](supacloud.yml.example).

## 1. Host Configuration Files & Filesystem Layout

| Path | Mode & Owner | Purpose & Mutability Rules |
| --- | --- | --- |
| `config.env` (repo) -> `/etc/supabase/install.env` | `0600` `root:root` | Day-0 installer inputs (domains, deployment profile, Pigsty/PG version, storage backend, VictoriaLogs, pgBackRest). Never overwrite with `management-api.env` |
| `/etc/supabase/management-api.env` | `0600` `root:root` | Immutable control-plane bootstrap trust anchors (`DATABASE_URL`, `MASTER_TOKEN`, `SECRETS_ENCRYPTION_KEY`, `SUPAOAUTH_BFF_SIGNING_SECRET`, `SUPACLOUD_KMS_*`). Never mutable via HTTP `/v1/platform/settings`; runtime secrets enforce `enc:v2:` HKDF-SHA256 + table/column/row AAD exclusively (`enc:v1:` is auto-rewrapped during `init-db`) |
| `/opt/supacloud/bun/<version>/bun` | `0755` `root:root` | Pinned host Bun compiler binary locked by root `supacloud-opsd` for hermetic Stage-2 Native AOT derivation |
| `/var/supacloud/application-derived-cache` | `0700` `root:root` (`0400` entries) | Content-addressed `STAGE2_CACHE_SCHEMA_V2` store for Stage-2 shared-runtime `.aot` artifacts (60s compile timeout, 256 MiB ceiling; pruned automatically by `platform gc_apply`) |
| `/var/lib/supacloud/backups/platform` | `0700` `root:root` | Rolling `supacloud-opsd` control-plane `pg_dump`, active Function bundle, and tenant configuration backups |
| `/var/lib/supacloud/victorialogs` | Service user | VictoriaLogs persistent log storage directory (default `7d` retention; legacy Logflare is never installed) |
| `<project>/.env.supacloud.<env>` & `.supacloud/` | `0700` local user | Explicit named CLI environment profiles (bare `.env` is never implicitly auto-loaded; migrate via `supacloud env migrate --include_dotenv`) and local Standalone state (`ai-digest.md`, `db-governance.lock.json`) |

## 2. Reserved Platform Ports & systemd Units

Ports `9110`, `9112`, and `9114` are hard-reserved in `RESERVED_PLATFORM_PORTS`, and `supacloud-opsd`, `supacloud-data-gateway`, and `supacloud-worker-supervisor` run in independent systemd cgroups (`PartOf` / `BindsTo` decoupled from `supacloud.service`):

| Port / Range | Daemon / Unit | Protocol & Responsibility |
| --- | --- | --- |
| `:80` / `:443` (+ Admin `:2019`) | `supacloud-edge-gateway` (`crates/pingap-edge`) | Public HTTP/TLS ingress, On-Demand TLS, per-project rate limits, `zstd`/`gzip`, and Pages `file_server` (propagates canonical `x-supacloud-project-ref`; strips forged `x-project-ref`) |
| `:8080` / `:9090` | `supacloud.service` (`supacloud-platformd`) | Control-plane BFF (`control-bff`, up to `600 MiB` multi-file function bundle deploy), Web Console (`studio-host`), collaborator RBAC, and Streamable HTTP Ops MCP |
| `127.0.0.1:9110` | `supacloud-opsd.service` (`crates/opsd`) | Unified Release Saga v2, `project_mutations` fencing leases, Stage-2 `.aot` derivation, 3-Tier Postrust reload, Auto-CAS rollback, and backups |
| `127.0.0.1:9112` | `supacloud-data-gateway.service` (`crates/data-gateway`) | `/functions/v1*`, `/storage/v1*`, `/ai/v1*`, `pgredis` cache & rate-limiters, distributed locks, 4-state idempotency barriers, SSE tail, and `dev-sessions` |
| `127.0.0.1:9114` | `supacloud-worker-supervisor.service` (`crates/worker-supervisor`) | Worker lifecycle/quarantine, `compat_epoch >= 2` enforcement, async `project_tasks` + DLQ, cron/one-shot schedules, and `v1=` HMAC-SHA256 Webhook Outbox |
| `127.0.0.1:9005` | `supacloud-edge-runtime.service` (`@supacloud/edge-runtime`) | External Bun Worker Thread Pool executing `/proc/self/fd`-attested zero-eval Edge Function bundles (`EDGE_RUNTIME_MODE=external`) |
| `:4000` | `supacloud-realtime-gateway` (`crates/realtime-gateway`) | Pure-Rust Realtime WebSocket server (native `pgoutput` `CopyBoth` streaming, `table_invalidated` Broadcast, Local-First Shapes, CRDT, Presence, `realtime.messages` RLS) |
| `:9012` & `6600-6699` | `supacloud-jit-gateway` (`crates/jit-gateway`) | Control listener (`:9012`) and CIDR-allowlisted ephemeral TCP PostgreSQL proxy range (`6600-6699`) |
| `:310x` / `:3333` | `supacloud-postrust@<ref>` / `supacloud-ferriskey` | Per-project isolated Postrust `v6.0.0` REST/GraphQL (`:310x`) and shared Zero-Fork multi-realm FerrisKey `v0.10.x` OIDC authority (`:3333`) |

## 3. Bootstrap, Installation & Upgrade Variables (`setup.sh`, `install.sh`, `crates/installer`, `crates/ops-tooling`)

| Variable | Default / Values | Description |
| --- | --- | --- |
| `SUPACLOUD_DEPLOYMENT_PROFILE` | `podman` (fresh default) \| `pigsty` \| `solo` \| `external` | Selects host deployment topology; `external` requires explicit `SUPACLOUD_DATABASE_URL` |
| `SUPACLOUD_DATABASE_URL` | Unset | Explicit PostgreSQL endpoint when `SUPACLOUD_DEPLOYMENT_PROFILE=external` |
| `SUPACLOUD_SETUP_ARTIFACT_MODE` | `release` \| `local` | `release` enforces SHA-256 + Sigstore/Ed25519 provenance; `local` uses precompiled local workspace binaries on dev hosts |
| `SUPACLOUD_GITHUB_PROXY` | Direct GitHub | Fallback mirror/proxy for Release asset downloads only (never bypasses SHA-256 or provenance verification) |
| `SUPACLOUD_ATTESTATION_TRUSTED_ROOT` / `SUPACLOUD_ATTESTATION_SIGNER_WORKFLOW` | Official Sigstore root & workflow | Custom Sigstore trust bundle and workflow identity override for enterprise release verification |
| `SUPACLOUD_ALLOW_UNVERIFIED_RELEASE` | `false` | Break-glass test override only; keep disabled (`false`) in all staging and production environments |
| `INTERNAL_IP` / `SUPABASE_PUBLIC_DOMAIN` / `SUPABASE_STUDIO_DOMAIN` | Auto / `api.<ip>.nip.io` / `studio.<base>` | Host private IP, global API ingress domain, and Web Console domain |
| `PG_VERSION` / `PIGSTY_VERSION` | `19` / `v4.7.0` | Pinned PostgreSQL major version (`15`–`19`) and Pigsty baseline release |
| `S3_STORAGE_TYPE` / `JUICEFS_BACKEND` / `STORAGE_MAX_SIZE_MB` | `juicefs` / `postgres` / `1024` | Platform default object-storage driver and per-object upload size ceiling (`1024` MiB = `1 GiB`) |
| `SUPACLOUD_POSTGRES_MAJOR_UPGRADE_PROVIDER_EXECUTOR` / `..._EVIDENCE_FILE` | Empty (blocked by default) | Deployment-specific major-upgrade executor and measured evidence receipt required before destructive PG major upgrades |

## 4. Control Plane, Autonomous Ops & Stage-2 AOT Variables (`platformd`, `control-bff`, `opsd`)

| Variable | Default / Values | Description |
| --- | --- | --- |
| `DATABASE_URL` / `MASTER_TOKEN` / `SECRETS_ENCRYPTION_KEY` | Generated (`0600` `management-api.env`) | Control-plane metadata DB URL, root operator token, and `enc:v2:` HKDF-SHA256 master encryption key |
| `SUPACLOUD_API_BIND` / `SUPACLOUD_API_HOST` / `SUPACLOUD_API_PORT` / `SUPACLOUD_API_EXTERNAL_URL` | `:8080` / `:9090` | `studio-host` / `control-bff` listener bind address, port, and public base URL |
| `SUPACLOUD_BASE_DOMAIN` | Derived from `SUPABASE_PUBLIC_DOMAIN` | Root domain used to derive per-project API/Pages hostnames |
| `SUPACLOUD_AUTH_RUNTIME_MODE` / `SUPACLOUD_AUTH_RUNTIME_OWNER_REF` / `SUPACLOUD_AUTH_ISSUER` | `local` \| `shared` (SupAuth) | Selects per-project FerrisKey OIDC realm (`local`, `/realms/{ref}`) or shared asymmetric ES256/RS256 JWKS identity authority (`SupAuth`) |
| `SUPACLOUD_APPLICATION_RUNTIME_PORT_RANGE` | Internal loopback range | Local port allocation range assigned by `control-bff` to managed compiled application units |
| `SUPACLOUD_BUN_EXECUTABLE` / `SUPACLOUD_ALLOW_STAGE2_BUN_OVERRIDE` | `/opt/supacloud/bun/<ver>/bun` / `false` | Stage-2 Bun binary override permitted only for non-root local test harnesses |
| `SUPACLOUD_AUTOBACKUP_ENABLED` / `SUPACLOUD_AUTOBACKUP_DIR` / `SUPACLOUD_AUTOBACKUP_INTERVAL_SECS` | `true` / `/var/lib/supacloud/backups/platform` / `21600` | `supacloud-opsd` scheduled backup toggle, output directory, and cadence (every 6 hours) |
| `SUPACLOUD_AUTOBACKUP_KEEP_RECENT` / `..._HOURLY_HOURS` / `..._DAILY_DAYS` / `..._WEEKLY_WEEKS` / `..._MONTHLY_MONTHS` | `4` / `48` / `14` / `8` / `6` | Multi-tier rolling backup retention watermarks enforced by `opsd` |
| `SUPACLOUD_PGBACKREST_CONFIG` / `SUPACLOUD_PGBACKREST_STANZA` / `SUPACLOUD_PITR_ENABLED` | `/etc/supabase/pgbackrest.conf` / `db-main` / `false` | Physical `pgBackRest` stanza integration and Point-In-Time Recovery gate |
| `SUPACLOUD_ALERT_WEBHOOK_URL` / `SUPACLOUD_METRICS_TOKEN` | Empty | Outbound alert webhook for `opsd` health/watchdog alerts and optional Bearer token guarding `/metrics` scrape endpoints |
| `SUPACLOUD_CUTOVER_QUIESCED` | `0` \| `1` | Maintenance-window write fence rejecting control-plane mutations during planned host cutovers |

## 5. Data Plane, Edge Runtime, Media & Observability Variables

| Variable | Default / Values | Description |
| --- | --- | --- |
| `DATA_GATEWAY_PORT` | `9112` | Loopback listener port for `supacloud-data-gateway` (Functions, Storage, AI, `pgredis`, Locks, SSE) |
| `SUPACLOUD_RATE_LIMIT_{PASSWORD,SIGNUP,REFRESH,API}_PER_MINUTE` | `10` / `5` / `120` / `100` | Default Pingap per-project, per-category, direct-socket-IP rate limits |
| `EDGE_RUNTIME_MODE` / `EDGE_RUNTIME_MIN_COMPAT_EPOCH` / `SUPACLOUD_EDGE_FUNCTION_VERSION_RETENTION` | `external` / `2` (clamped `>= 2`) / `20` | External systemd supervision mode, compatibility epoch floor (Epoch 1 retired), and per-function retained bundle count |
| `SUPACLOUD_EDGE_TRUSTED_EGRESS_ORIGINS` | Empty | Comma-separated host-only trusted outbound origins allowed to bypass Edge Function private-CIDR SSRF blocks |
| `SUPACLOUD_EDGE_TLS_CA_FILE` / `SUPACLOUD_EDGE_TLS_CA` / `SUPACLOUD_EDGE_TLS_INSECURE_SKIP_VERIFY` | Empty / Empty / `false` | Custom PEM CA bundle path or inline certificate for outbound `fetch()` inside Edge Workers (`INSECURE_SKIP_VERIFY` is last-resort only) |
| `SUPACLOUD_REALTIME_ENGINE` / `REALTIME_PORT` | `rust` / `4000` | Pure-Rust `pgoutput` Realtime engine (`container` Elixir rollback is retired; zero `LISTEN/NOTIFY` fallback) |
| `PG_HOST` / `PG_PORT` / `PG_DIRECT_HOST` / `PG_DIRECT_PORT` | `localhost` / `6432` / `$PG_HOST` / `5432` | Tenant PostgreSQL pooler and direct endpoints; Postrust renders `PGRST_DB_DIRECT_URI` from the direct endpoint for `LISTEN/NOTIFY` subscriptions when it differs from the pooler DSN |
| `SUPACLOUD_ASYNC_SCHEDULER_ENGINE` | `rust` | `supacloud-worker-supervisor` cron/one-shot and async `project_tasks` execution engine |
| `IMGPROXY_KEY` / `IMGPROXY_SALT` / `IMGPROXY_ALLOWED_SOURCES` / `SUPACLOUD_IMAGE_WATERMARK_ALLOWED_ORIGINS` | Empty (strict allowlist) | `supacloud-image-gateway` HMAC URL signing secrets, source origin wildcards, and remote watermark origin allowlist |
| `JIT_DATABASE_GATEWAY_PUBLIC_HOST` / `..._PORT_RANGE` / `..._CONTROL_PORT` | `INTERNAL_IP` / `6600-6699` / `9012` | `supacloud-jit-gateway` external hostname, ephemeral CIDR-guarded TCP port pool, and control port |
| `SUPACLOUD_LOGS_ENABLED` / `VICTORIALOGS_VERSION` / `VICTORIALOGS_DATA_DIR` / `VICTORIALOGS_RETENTION` | `true` / `v1.52.0` / `/var/lib/supacloud/victorialogs` / `7d` | Independent VictoriaLogs ingestion and retention settings |

## 6. Standalone, Rust-by-Default CLIs, Compiler & Application Runtime Variables

| Variable | Component | Description |
| --- | --- | --- |
| `SUPACLOUD_API_URL` / `SUPABASE_URL` | `supacloud` CLI & SDKs | Project API / Management endpoint URL |
| `SUPACLOUD_API_TOKEN` / `SUPACLOUD_ACCESS_TOKEN` / `SUPABASE_SERVICE_ROLE_KEY` | `supacloud` CLI | Project or collaborator bearer credential (never commit or bundle into browser assets) |
| `SUPACLOUD_FORCE_LEGACY` / `SUPACLOUD_PREFER_NATIVE_{CLI,ADMIN,UMBRELLA}` | `supacloud`, `supacloud-admin`, `supacloudctl` | Pure-Rust CLIs run by default (`true`); set `SUPACLOUD_FORCE_LEGACY=true` (or `PREFER_NATIVE_*=false`) to force the legacy TypeScript CLI path |
| `SUPACLOUD_READ_ONLY` / `SUPACLOUD_ADMIN_HOME` / `SUPACLOUD_ADMIN_NATIVE_BIN` | `supacloud-admin` | Read-only operator safety lock, local operator profile store directory, and optional native binary override |
| `SUPACLOUD_AUTH_MODE` / `SUPACLOUD_AUTH_UPSTREAM_URL` | `supacloud-standalone` | Selects in-process loopback OAuth 2.1/OIDC `dev_auth` or upstream FerrisKey/SupAuth delegation in Standalone |
| `SUPACLOUD_STARTER_POSTGRES_BIN` | `crates/standalone` & integration tests | Explicit path to PostgreSQL `bin/` directory (`initdb`, `postgres`) on developer workstations |
| `SUPACLOUD_OFFLINE` | `supacloud-compiler` (`1` / `true`) | Downgrades `databaseGovernance.mode: "enforce"` to hermetic offline SQL/contract verification (`check --offline`) |
| `SUPACLOUD_ASPECT_LOG` | `@supacloud/app` | Enables structured diagnostic logging of static aspect pipeline invocations during local development/testing |
| `SUPACLOUD_AUTO_UPDATE` | `supacloud` (`supacloudctl`) | Controls automatic CLI version update checks (`false` / `0` disables checks in CI) |
| `DATABASE_URL` or `DATABASE_SOCKET_PATH` + `DATABASE_NAME` + `DATABASE_USER` (`DATABASE_PREPARE`) | `@supacloud/db/bun` (`createBunSqlHost`) | Target application runtime PostgreSQL connection inputs (`DATABASE_PREPARE=false` for PgBouncer transaction pooling) |
| `HOST` / `PORT` / `SHUTDOWN_TIMEOUT_MS` | `@supacloud/host` & compiled delivery entries | HTTP listener bind host (`127.0.0.1`), port (`3000`, or `0` ephemeral), and graceful drain deadline (`10000` ms default, `1`–`300000` ms) |

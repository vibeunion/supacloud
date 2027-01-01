# Platform Installation and Operations

[English](platform-operations.md) | [简体中文](platform-operations.zh-CN.md) · [Project overview](../README.md)

This manual covers Day-0 installation and Day-2 operations for the primary Full Platform product. Review the [Self-Hosted Stable Baseline](self-hosted-stable-baseline.md) first for the supported profile, acceptance gates, and evidence states. For single-file single-project use, see [SupaCloud Standalone](../README.md#supacloud-lite).

## Primary supported profile

The primary platform baseline is Linux with systemd on Ubuntu 24.04 LTS (`amd64`), running Pigsty `v4.7.0` / PostgreSQL 19, SupaCloud-managed Pingap (`crates/pingap-edge`), the pure-Rust control and data plane (`supacloud-platformd`, `supacloud-opsd`, `supacloud-data-gateway`, `supacloud-worker-supervisor`), shared multi-realm FerrisKey `v0.10.x` (`:3333`), per-tenant Postrust `v6.0.0`, Edge Runtime, Web Console, and VictoriaLogs from published, checksum- and provenance-verified artifacts.

This single-host baseline does not claim multi-node high availability. Gates 2–4 and HA require dated passes on a real host; repository merges do not establish production acceptance (`合码≠上线`). `docker/self-host` runs a single-tenant evaluation stack and never substitutes for multi-project Pigsty + multi-realm FerrisKey verification.

## Before installation

Review host prerequisites in [setup.sh](../setup.sh) and [install.sh](../install.sh). Size CPU, RAM, and NVMe/SSD storage for your tenant count, WAL retention, and VictoriaLogs volume. Prepare DNS wildcard/project records, ACME TLS reachability (or internal certificates), operator credentials, and an off-host backup target.

Tracked [config.env](../config.env) supplies baseline defaults; see the [Environment & Runtime Configuration Reference](environment-reference.md) for all daemon, Stage-2 AOT, gateway, and CLI variables. Persisted installer inputs live in `/etc/supabase/install.env`, while control-plane bootstrap trust anchors live separately in `0600` `/etc/supabase/management-api.env`; never overwrite one file with the other.

## Verified installation

Inspect the installer before running it as root, and fetch the bootstrap script directly from the official repository:

```bash
curl -fsSL https://raw.githubusercontent.com/vibeunion/supacloud/main/setup.sh | sudo bash
```

If GitHub Release asset downloads require an enterprise mirror or proxy, pass an explicit fallback proxy variable without wrapping the root bootstrap URL itself:

```bash
curl -fsSL https://raw.githubusercontent.com/vibeunion/supacloud/main/setup.sh \
  | sudo env SUPACLOUD_GITHUB_PROXY=https://your-trusted-proxy.example bash
```

Every network release artifact must pass SHA256 and SLSA/Ed25519 provenance verification; a download proxy never replaces signature checks. For zero-egress hosts, use the signed offline bundle workflow in [offline-airgap-delivery.md](offline-airgap-delivery.md).

### Source and development installation

A raw Git checkout contains no prebuilt release binaries. Before opting into local artifact mode, compile the Rust platform workspace (`crates/`), Edge Gateway (`scripts/build_supacloud_edge_gateway.sh`), Edge Runtime, and Web Console, and confirm their focused checks pass:

```bash
sudo env SUPACLOUD_SETUP_ARTIFACT_MODE=local \
  bash install.sh --ip 203.0.113.10 --domain api.example.com --s3 juicefs
```

The IP and domain above are placeholders. Production servers must run verified release artifacts rather than ad-hoc source checkouts.

## CLI connections

The project CLI (`supacloud`) binds via `SUPABASE_URL` or `SUPACLOUD_API_URL` together with `SUPABASE_SERVICE_ROLE_KEY` or `SUPACLOUD_API_TOKEN`, resolving explicit `--env <name>` (`.env.supacloud.<name>`), `supacloud.json`, or stored `auth_store` credentials (bare workspace `.env` files are not auto-loaded). Never commit tokens or embed service-role keys in browser code.

```bash
supacloud status
supacloud project get
supacloud project logs --log_type database
```

The npm entrypoint runs on Node.js by default. To invoke explicitly through Bun:

```bash
bunx --bun --package @supacloud/cli supacloud status
```

AI coding agents can preview and install the bundled SupaCloud CLI/Vibecoding Skill:

```bash
supacloud ai install_skill --dry_run
supacloud ai install_skill                  # Codex default
supacloud ai install_skill --target claude  # or agents/project
```

Configure operator credentials as documented in the [CLI guide](cli-guide.md), then use `supacloud-admin` for platform and host operations:

```bash
npx @supacloud/admin status
npx @supacloud/admin ssh ping
```

`supacloud` is strictly project-scoped; host upgrades, platform settings, backups, SSH diagnostics, and tenant lifecycle belong to `supacloud-admin`. `supacloudctl` is an optional local dispatcher across both CLIs.

## Four-plane operational boundaries

Day-2 delivery, runtime governance, autonomous self-healing, and out-of-band disaster recovery are partitioned across four planes so routine changes never require host SSH:

| Operational scenario | Owning plane | Standard entry & mechanism | Requires SSH |
| :--- | :--- | :--- | :--- |
| Application code, Functions, schedules, migrations, Pages releases | **Project Key** | `supacloud ship preflight/deploy`, `supacloud deploy` (via `supacloud-opsd` Release Saga) | No |
| Project secrets, OAuth 2.1 clients, storage buckets, project S3 bindings | **Project / Admin Key** | `supacloud secrets`, `auth oauth-clients`, `storage config_*` | No |
| Tenant bootstrap, project Pingap rate-limit tiers, CIDR allowlists, custom domains | **Admin Key** | `supacloud-admin project bootstrap`, `gateway config/upsert_route`, `platform update_network` | No |
| Global API rate limits, default log levels, CORS, retention watermarks | **Admin Key** | `supacloud-admin platform set_settings / effective_settings` (encrypted at rest, hot-applied) | No |
| Shared runtime restarts (`edge_runtime`, Pingap, data-plane units) and unit logs | **Admin Key + Self-Healing** | `supacloud-admin platform service_control`, `platform logs` | No |
| PostgreSQL physical/logical backups, verified logical restore, Patroni switchover & reload | **Auto-Ops + Admin Key** | `supacloud-admin platform create_backup / db_switchover / db_reload` | No |
| Routine published platform upgrades and transaction status polling | **Admin Key + Upgrade Broker** | `supacloud-admin platform upgrade_trigger / upgrade_inspect` (isolated transient systemd unit) | No (SSH break-glass only) |
| On-demand TLS renewal, release-generation & task-log disk watermark GC, crash recovery | **Autonomous Operations** | Pingap On-Demand TLS, 30-day Lego renewal sweep, `opsd` automatic backup & retention GC (`platform gc_plan/gc_apply`) | No |
| Day-0 bare-host bootstrap, root trust anchors (`DATABASE_URL`, `MASTER_TOKEN`, KMS keys), dead-control-plane or meta-DB PITR | **Break-Glass SSH** | `cloud-init` / `supacloud-admin ssh install`, local `0600` `/etc/supabase/management-api.env`, out-of-band `pgBackRest` PITR | **Yes** |

`/etc/supabase/management-api.env` holds immutable bootstrap trust anchors (`DATABASE_URL`, `MASTER_TOKEN`, `SECRETS_ENCRYPTION_KEY`, `SUPAOAUTH_BFF_SIGNING_SECRET`, `SUPACLOUD_KMS_*`), which cannot be mutated over HTTP `/v1/platform/settings` to prevent control-plane lockout. Dynamic operational settings are managed via Admin Key:

```bash
npx @supacloud/admin platform effective_settings
npx @supacloud/admin platform set_settings \
  --setting_key management_api_write_rate_limit_max \
  --setting_value 240
npx @supacloud/admin platform logs --unit edge_runtime --limit 100
npx @supacloud/admin platform service_control --service edge_runtime --service_action restart
npx @supacloud/admin platform gc_plan
```

## Production upgrades

Select exact **published** platform (`management-api-v*` / `platformd`) and Edge Runtime release versions after reviewing [PostgreSQL 19 & Pigsty upgrade checks](postgres-major-upgrade.md) and [compatibility policy](compatibility-and-deprecation-policy.md):

```bash
: "${MANAGEMENT_VERSION:?Choose an exact published Management version}"
: "${EDGE_RUNTIME_VERSION:?Choose an exact published Edge Runtime version}"
npx @supacloud/admin ssh upgrade \
  --version "$MANAGEMENT_VERSION" \
  --edge_runtime_version "$EDGE_RUNTIME_VERSION" \
  --artifact_transport local \
  --github_proxy direct
```

With `--artifact_transport local`, the Admin workstation downloads the exact release, verifies `SUPACLOUD-RELEASE.json`, SHA256 digests, file sizes, commit SHA, and architecture, and uploads an atomic SFTP staging tree. The server re-verifies digests offline as root and executes the upgrade transaction using the **target** `supacloud-platformd` binary inside an isolated transient systemd unit. Coordinated control-plane/Web Console/Edge Runtime upgrades require persisted `EDGE_RUNTIME_MODE=external`; Pingap and FerrisKey remain independent upgrade surfaces.

To upgrade only the control plane and Web Console using remote release fetching on hosts with verified egress, omit `--edge_runtime_version`:

```bash
: "${MANAGEMENT_VERSION:?Choose an exact published Management version}"
npx @supacloud/admin ssh upgrade \
  --version "$MANAGEMENT_VERSION" \
  --artifact_transport remote
```

### Observation, timeouts, and rollback

All upgrade paths share a non-blocking host-wide lock and publish atomic stage receipts. `supacloud-admin` polls through short SSH/API calls for up to 30 minutes. **An observation timeout never kills the transient systemd unit and is not proof of failure.** Always inspect the reported unit, stage, status file, and journal logs before retrying or cleaning staging directories. Binary rollback restores executables and Web Console assets without reversing applied SQL migrations.

## Data-plane routing, backups, and observability

- **Stage-2 application binary derivation cache**: When an application configures `delivery_tier` (`native-aot`, or `auto` promoted for verified `pureAotCompatible` bundles with `bundle/index.aot.ts` on Bun >= `1.5.0`), `supacloud-opsd` derives shared-runtime `.aot` artifacts (`--compile --aot --no-compile-runtime`, launched via `bun --aot-program-file`) inside a scrubbed `env_clear()` temporary sandbox using `/opt/supacloud/bun/<version>/bun` (60s timeout, 256 MiB ceiling) and caches `0400` artifacts under `/var/supacloud/application-derived-cache`, automatically pruning unreferenced generations during `platform gc_apply` (see [tiered-aot-governance.md](architecture/tiered-aot-governance.md)).
- **Single-track Rust data plane**: Pingap routes REST/GraphQL to per-tenant Postrust (`:310x`), Auth to shared multi-realm FerrisKey (`:3333`) and `auth-broker`, Realtime WebSockets to pure-Rust `pgoutput` `supacloud-realtime-gateway` (`:4000`, see [edge-runtime-guide.md](edge-runtime-guide.md#realtime-gateway-model)), and `/functions/v1*` plus `/storage/v1*` directly to `supacloud-data-gateway` (`127.0.0.1:9112`), backed by `supacloud-worker-supervisor` (`127.0.0.1:9114`).
- **Private cache & queues**: Consolidated `pgredis` cache/rate-limit endpoints run inside `supacloud-data-gateway` ([pgredis-runtime.md](pgredis-runtime.md)); workers receive request-scoped capabilities rather than database credentials, and PGMQ remains the sole platform queue.
- **Storage & project S3**: Bound projects route strictly to their dedicated S3 backend with zero fallback on error ([image-service-imgproxy-compatibility.md](image-service-imgproxy-compatibility.md)).
- **Backups, PITR & SLOs**: Combine `supacloud-opsd` scheduled platform backups with Pigsty `pgBackRest` physical inventory verification and off-host restore drills. Configure VictoriaLogs, Prometheus scrape targets, and SLO alert runbooks via [observability.md](observability.md) and [request-task-tracing.md](request-task-tracing.md).

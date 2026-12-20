# Platform installation and operations

[English](platform-operations.md) | [简体中文](platform-operations.zh-CN.md) · [Project overview](../README.md)

This guide covers the primary Full Platform product. Read the
[Self-Hosted Stable Baseline](self-hosted-stable-baseline.md) first for the
supported profile, acceptance gates, and evidence states. For Lite's
single-process state, upgrades and snapshots, use the
[Lite guide](../packages/supacloud-lite/README.md).

## Primary supported profile

The first stable platform baseline is Linux with systemd, using the native
Pigsty `v4.7.0` / PostgreSQL 19 path, SupaCloud-managed Pingap, and published
verified artifacts. The primary acceptance target is Ubuntu 24.04 LTS on
`amd64`; other installer paths and `arm64` require separate evidence.

This single-host profile does not claim high availability. Gates 2–4 and HA
are not production-passed until a dated pass on a real host is recorded.
Merging a pull request is not that pass (合码≠上线). Compose, Lite, and other
operating systems remain bounded compatibility paths, not equivalent proof of
the primary platform release. `docker/self-host` runs one GoTrue and one
PostgREST; that boot is not evidence of multi-project Pigsty behavior.

## Before installation

Review supported host/component prerequisites in [setup.sh](../setup.sh) and [install.sh](../install.sh). Size CPU, memory and disk for project count and workload; the minimum installation footprint is not a production capacity guarantee. Prepare DNS, TLS reachability, trusted operator access and a recovery plan.

Tracked [config.env](../config.env) contains defaults. Installation inputs persist in `/etc/supabase/install.env`; Management API runtime settings live separately in `/etc/supabase/management-api.env`. Do not overwrite one with the other. See the [deployment guide](deploy-guide.md) for configuration and release trust boundaries.

## Verified installation

Read the installer before executing it as root. Fetch the bootstrap directly from the official repository:

```bash
curl -fsSL https://raw.githubusercontent.com/vibeunion/supacloud/main/setup.sh | sudo bash
```

An operator may explicitly configure a trusted fallback for subsequent GitHub Release/API downloads:

```bash
curl -fsSL https://raw.githubusercontent.com/vibeunion/supacloud/main/setup.sh \
  | sudo env SUPACLOUD_GITHUB_PROXY=https://your-trusted-proxy.example bash
```

Do not wrap the root bootstrap URL in a third-party proxy. Network release artifacts require SHA256 and build-provenance verification; a proxy does not replace verification. Offline verification uses the reviewed, pinned Sigstore trusted root rather than live TUF egress. Do not disable verification for a normal installation.

### Source/development installation

A source checkout contains no release artifacts. Build Management API, Edge Runtime, Rust Data Gateway, Edge Gateway, and Web Console before opting into local artifact mode. Follow the package scripts and dependency installation order in [Management API CI](../.github/workflows/management-api.yml); building only Management API is insufficient. The [Edge Gateway build script](../scripts/build_supacloud_edge_gateway.sh) records toolchain pins.

Only after all required local outputs exist and pass their checks, run from the repository root:

```bash
sudo env SUPACLOUD_SETUP_ARTIFACT_MODE=local \
  bash install.sh --ip 203.0.113.10 --domain api.example.com --s3 juicefs
```

The IP and domain are placeholders. Production hosts should normally use verified releases, not a partial checkout or an unverified local build. This documentation change does not establish a new source-build acceptance result.

## CLI connections

The project CLI uses `SUPABASE_URL` or `SUPACLOUD_API_URL`, and `SUPABASE_SERVICE_ROLE_KEY` or `SUPACLOUD_API_TOKEN`. It can auto-link from the current workspace `.env`. Keep credentials out of source control and browser bundles. Generated application environment wrappers have a separate selection contract; see the [starter guide](application-starter.md).

```bash
supacloud status
supacloud project get
supacloud project logs --log_type database
```

The npm entry defaults to Node.js. To explicitly use Bun, including from Windows terminals:

```bash
bunx --bun --package @supacloud/cli supacloud status
```

AI agents can inspect and install the CLI's application and migration Skill:

```bash
supacloud ai install_skill --dry_run
supacloud ai install_skill                  # Codex default
supacloud ai install_skill --target claude  # or agents/project
```

Configure the operator connection in the [CLI guide](cli-guide.md), then use Admin for host/platform operations:

```bash
npx @supacloud/admin status
npx @supacloud/admin ssh ping
```

`supacloud` is the developer project CLI. Installation, upgrades, SSH
diagnostics and platform project lifecycle belong to `supacloud-admin`.
`supacloudctl` is an optional local dispatcher. The compiled server binary at
`/usr/local/bin/supacloud` is a separate managed-host installation.

## Four-plane operational boundaries

Day-2 delivery, platform governance, autonomous maintenance, and out-of-band break-glass recovery are separated into four planes so routine operations do not require host SSH access:

| Operational scenario | Owning plane | Standard entry & mechanism | Requires SSH |
| :--- | :--- | :--- | :--- |
| Application code, Functions, schedules, migrations, Web releases | **Project Key** | `supacloud ship preflight/deploy`, `supacloud deploy` | No |
| Project secrets, OAuth clients, declarative storage buckets, project S3 cutover | **Project / Admin Key** | `supacloud secrets`, `auth oauth-clients`, `storage config_*` | No |
| Tenant bootstrap, project gateway rate-limit tiers, CIDR allowlists, custom routes | **Admin Key** | `supacloud-admin project bootstrap`, `gateway config/upsert_route`, `platform update_network` | No |
| Global API read/write rate limits, default log level, CORS, auto-GC retention thresholds | **Admin Key** | `supacloud-admin platform set_settings / effective_settings` (encrypted at rest, hot-reloaded) | No |
| Shared runtime service restarts (Edge Runtime, Pingap, Storage) and system component logs | **Admin Key + Self-Healing** | `supacloud-admin platform service_control`, `platform logs` | No |
| PostgreSQL physical/logical backups, verified logical restore, Patroni switchover & reload | **Auto-Ops + Admin Key** | `supacloud-admin platform create_backup / db_switchover / db_reload` | No |
| Routine published platform upgrades and status polling | **Admin Key + Host Broker** | `supacloud-admin platform upgrade_trigger / upgrade_inspect` (isolated transient systemd unit) | No (SSH break-glass only) |
| TLS issuance/renewal, rollback-snapshot & run-record disk watermark GC, crash recovery | **Automated Operations** | Pingap On-Demand TLS, 30-day Lego auto-renewal sweep, periodic & low-disk watermark GC (`platform gc_plan/gc_apply`) | No |
| Day-0 bare-host bootstrap, root trust anchors (`DATABASE_URL`, `MASTER_TOKEN`, KMS keys), dead-control-plane or corrupted-meta-DB disaster PITR | **Break-Glass SSH** | `cloud-init` / `supacloud-admin ssh install`, local `0600` `/etc/supabase/management-api.env`, out-of-band `pgBackRest` PITR | **Yes** |

`/etc/supabase/management-api.env` is reserved for bootstrap root trust anchors (`DATABASE_URL`, `MASTER_TOKEN`, `SECRETS_ENCRYPTION_KEY`, `SUPAOAUTH_BFF_SIGNING_SECRET`, `SUPACLOUD_KMS_*`), which are rejected over HTTP `/v1/platform/settings` to prevent control-plane lockout. Dynamic runtime knobs are managed over HTTP with Admin Key:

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

Choose exact **published** Management and Edge Runtime versions after reviewing [component upgrade notes](platform-component-upgrade-notes.md), migrations and recovery requirements. Repository package versions alone are not publication evidence. These shell variables are operator-selected inputs, not new platform configuration keys:

```bash
: "${MANAGEMENT_VERSION:?Choose an exact published Management version}"
: "${EDGE_RUNTIME_VERSION:?Choose an exact published Edge Runtime version}"
npx @supacloud/admin ssh upgrade \
  --version "$MANAGEMENT_VERSION" \
  --edge_runtime_version "$EDGE_RUNTIME_VERSION" \
  --artifact_transport local \
  --github_proxy direct
```

Local transport downloads exact releases on the Admin host, verifies the manifest, SHA256, size, source commit and architecture, then uploads an atomic SFTP staging tree. After establishing root ownership, the server re-verifies offline and runs the **target** Management binary for the transaction. Local transport accepts `direct` or `none`; the server needs neither GitHub/TUF egress nor a permanent verifier. A compatible installed `gh` is reused; otherwise a pinned temporary verifier stays inside the removable staging tree.

The coordinated Management/Web Console/Edge Runtime transaction requires persisted `EDGE_RUNTIME_MODE=external`. Embedded mode is rejected before coordinated activation changes artifacts or services. The Edge executable path, port, mode and enabled state are preserved. **Pingap and GoTrue are outside this transaction and are not replaced.**

Remote transport also uses the target Management binary. Local, remote and direct-server upgrades share a nonblocking host-wide lock. To intentionally upgrade only Management and Web Console, use remote transport and omit `--edge_runtime_version`:

```bash
: "${MANAGEMENT_VERSION:?Choose an exact published Management version}"
npx @supacloud/admin ssh upgrade \
  --version "$MANAGEMENT_VERSION" \
  --artifact_transport remote
```

### Observation and rollback

The server transaction runs in a uniquely named transient systemd unit and publishes protected atomic status. Admin observes it through short SSH calls for up to 30 minutes. **An observation timeout does not stop the transaction and is not proof of failure.** Inspect the reported unit, stage, status, log and upload-drop paths before retrying. Do not remove staging or start a conflicting upgrade while activation may still be running.

Production servers do not need to `git pull` application source. Do not trust an old installed binary to implement a new activation contract. An artifact rollback does not undo database migrations or business side effects; follow the component recovery procedure and verify the resulting state.

## Delivery and runtime boundaries

Frontend releases use immutable archive hashes and activation compare-and-swap values. Function mutations require the observed active version; positive versions permit immutable source backup, while `0` is only the legacy active-version token. Reconcile stale mutations instead of blindly replaying them. Full commands, receipts and rollback constraints remain in the [CLI](cli-guide.md), [frontend](frontend-hosting.md) and [Edge Runtime](edge-runtime-guide.md) guides.

Embedded Edge Runtime is managed by `supacloud.service`; external mode uses `supacloud-edge-runtime.service`. Do not run both at once. Public `/functions/v1/*` and `/realtime/v1/websocket` traffic enters Management API, not worker/Realtime internals directly. The Realtime socket is proxied to the Rust gateway (Elixir only when `SUPACLOUD_REALTIME_ENGINE=container`) and does not fail over to Bun LISTEN/NOTIFY. See [background functions](background-functions.md) and the [Realtime public contract](edge-runtime-guide.md#realtime-gateway-model).

Pingap routing is published as validated JSON through its Admin API, not by hand-editing a production pingap.toml. See [gateway ownership and recovery](gateway-customization.md). [pgredis-runtime](pgredis-runtime.md) is a private data plane: browsers do not call its internal port and workers do not receive PostgreSQL credentials. PGMQ remains the platform queue.

Authenticated REST and Auth do not enter the Management API. Functions and
Storage try it first and fail over when the connection is refused. Realtime
still enters it. The declared single-node contract and the local drill are in
[control-plane brief outage](control-plane-outage.md). This is not HA.

## Storage, recovery and observability

[Project-scoped S3](project-scoped-s3.md) is separate from switching the instance default. Approve origins, use least-privilege credentials and verify the actual provider. A configured backend failure never triggers fallback. Existing platform objects require adoption during a quiesced window; do not remove bindings or deploy pre-feature code to repair a connection.

[Backup operations](pigsty-backup-operations.md) cover inventory verification, PITR planning and recovery drills. The [AI Operations MCP](mcp-ai-operations.md) is plan-only for writes: a restoration plan is not an executed restore. [Observability](observability.en.md) covers VictoriaLogs, the in-process collector, metrics, tracing and Grafana. Tests, plans and green endpoints do not replace workload-specific restore drills.

The [documentation index](README.md) retains detailed APIs, OAuth/OIDC, migrations, tasks, scaling and troubleshooting. Use current topic guides rather than copying the old root README's example release versions or historical feature counts.

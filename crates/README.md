# SupaCloud Rust Workspace (`crates/*`)

This workspace implements SupaCloud's pure-Rust control plane, autonomous Release Saga daemon, high-throughput data gateway, worker supervisor, Pingap edge gateway, Realtime CDC gateway, media/PDF services, CLIs, and single-file Standalone runtime.

All production crates enforce `#![forbid(unsafe_code)]` (except isolated optional dynamic FFI adapters such as `pdfium`), compile on Linux release targets as **static musl executables** using `mimalloc` and a 2 MiB default thread stack, and require zero `rustc` or `cargo` toolchain on production servers.

## 1. Crate Inventory (30 Crates)

### Control Plane, Multicall Host & Autonomous Operations
| Crate | Binary / Library | Role |
| --- | --- | --- |
| `crates/platformd` | `supacloud-platformd` (`supacloud`) | Multicall platform binary dispatching `role-api`, `role-opsd`, `role-dataplane`, `role-edge`, `role-standalone`, `role-clis`, and `role-ops-tooling` personalities |
| `crates/control-bff` | Library (`supacloud_control_bff`) | Multi-tenant project lifecycle, collaborator RBAC, Zero-Fork FerrisKey `v0.10.x` multi-realm OIDC & HMAC webhook projection sync, zero-middleware `PeerMesh` + PG 19 CAS cluster coordination, Auth/Functions/Storage/AI BFF routes, and Pingap route reconciliation |
| `crates/studio-host` | Library (`supacloud_studio_host`) | Web Console static/SPA host, OpenAPI surface, and control-plane HTTP listener (`:8080` / `:9090`) |
| `crates/meta-db` | Library (`supacloud_meta_db`) | Control-plane metadata schema migrations, `supacloud_commands.receipts` bootstrap ledger, and AES-256-GCM encrypted tenant secret store |
| `crates/auth-broker` | Library (`supacloud_auth_broker`) | Collaborator session tokens, capability allowlists, Abyss OIDC federation bridge (WeChat/Alipay/DingTalk/WeCom/Feishu), native WeChat Mini-Program & Tencent Cloud SMS OTP via RFC 8693 Token Exchange, and constant-time key verification |
| `crates/opsd` | `supacloud-opsd` (`:9110`) | Unified Release Saga v2 (`supacloud.release-control.v2`), `project_mutations` fencing leases, 3-Tier Postrust Schema Reload Gate, reverse-topological Auto-CAS Rollback, scheduled backups, and `postrust_watchdog` |
| `crates/ops-tooling` | Library (`supacloud_ops_tooling`) | `supacloudctl`, `pg-major-upgrade`, Ed25519/Sigstore offline bundle build & verify, `patch-pigsty-hba`, `backup-acceptance`, `doctor` / `health`, and host upgrade locks |
| `crates/installer` | Library (`supacloud_installer`) | Host installation, systemd unit generation, and configuration switchers |
| `crates/repo-doctor` | `supacloud-repo-doctor` | Repository boundary, parity, release-manifest, and workspace invariant gates |

### High-Throughput Data Plane, Gateways & Supervisors
| Crate | Binary / Library | Role |
| --- | --- | --- |
| `crates/data-gateway` | `supacloud-data-gateway` (`:9112`) | Lock-free signed snapshot tenant router (`arc-swap`), headerless custom-domain & asymmetric JWKS / `sb_*` auth, causal `x-supacloud-min-lsn` read-replica routing, `pgredis` L1 + `LISTEN/NOTIFY` `{hashTag}` cache & rate-limiters, pure-Rust `RMQTT 5.0` -> sharded PGMQ IoT bridge, locks & 4-state idempotency barriers, Storage/TUS/vectors, SSE tail, and remote `dev-sessions` |
| `crates/dataplane-core` | Library (`supacloud_dataplane_core`) | Shared storage engine, tenant pool routing, and protocol primitives reused across `data-gateway` and `standalone` |
| `crates/worker-supervisor` | `supacloud-worker-supervisor` (`:9114`) | Edge Worker pool state machine, fair-share `429` backpressure, `compat_epoch` admission, `SIGKILL` quarantine, Async Background Functions + DLQ, Cron/One-Shot scheduler, and `v1=` HMAC-SHA256 Webhook Outbox dispatcher |
| `crates/edge-supervisor` | Library (`supacloud_edge_supervisor`) | Local/external Bun Edge Runtime process supervision and health probes |
| `crates/pingap-edge` | `supacloud-edge-gateway` | Managed Pingap HTTP/TLS ingress gateway with Admin API JSON config, distributed ACME/TLS & static CAS sync, headerless custom-domain routing, per-project rate limits, `zstd`/`gzip`, and Pages `file_server` |
| `crates/ai-gateway` | Library (`supacloud_ai_gateway`) | Multi-provider LLM & embedding data plane (OpenAI Chat/Responses, Anthropic Messages, Gemini) with Virtual Keys, weighted pools, circuit breakers, TPM reconciliation, SSE usage tap, and governance hooks |
| `crates/jit-gateway` | `supacloud-jit-gateway` | Ephemeral CIDR-allowlisted Just-In-Time PostgreSQL proxy bindings with TTL auto-revocation and wake-on-connect |
| `crates/realtime-gateway` & `realtime-core` | `supacloud-realtime-gateway` (`:4000`) | Pure-Rust Realtime WebSocket server, native PostgreSQL `pgoutput` v1 `CopyBoth` CDC consumer (zero `wal2json`, sub-100ms `PeerMesh` WAL slot handoff), row-free `table_invalidated` ticks, Local-First `Shapes`, `yrs` CRDT, asymmetric FerrisKey JWKS & `realtime.messages` RLS authorization, Broadcast, and Presence |

### Media, Document Helpers, CLIs & Shared Primitives
| Crate | Binary / Library | Role |
| --- | --- | --- |
| `crates/image-gateway` & `image-core` | `supacloud-image-gateway` | imgproxy-compatible raster/ICC (`moxcms`)/C2PA/HDR/PDF (`hayro` pure-Rust default, optional `pdfium`) media service with opt-in pure-Rust `candle` `.safetensors` vision (`YOLOv8`, `ResNet`, `ConvNeXt`) |
| `crates/pdf-helper` | `supacloud-pdf-helper` | Isolated PDF metadata and bounded page rasterization helper |
| `crates/office-converter` | `supacloud-office-converter` | Sandboxed Office / OpenXML document preview and conversion service |
| `crates/standalone` | `supacloud-standalone` | Self-contained single-file single-project runtime (private `0700` Unix-socket PostgreSQL + loopback OAuth 2.1 / OIDC PKCE S256 & ES256 `id_token` `dev_auth` + Rust Realtime + `/_studio` + embedded `SCR1` Bun worker) |
| `crates/cli`, `admin-cli`, `db-governance` | Native CLI engines | Rust CLI implementations for project operations, operator administration, SQL impact analysis, and database governance |
| `crates/app-compiler` | `supacloud-app-compiler` | Multi-threaded Oxc AST data-plane engine (`rayon` + persistent NDJSON `worker`) for `@supacloud/compiler`: 8 parallel syntax governance passes (`SC4108`, `SC4230`/`SC4236`, `SC4249`, `SC4253`, `SC4254`, unified zero-eval/zero-Elysia verifiers) plus `.linq` (`groupBy`/`having`/aggregates/`distinct`/keyset cursors) and `.logdef` (`[LoggerMessage]` + `Symbol.dispose`) lowering |
| `crates/contracts`, `fs-authority`, `runtime-core` | Foundation libraries | Canonical wire schemas (`wire.schema.json`), `cap-std` / `rustix` `O_NOFOLLOW` atomic CAS filesystem stores, and structured tracing/runtime setup |

## 2. Verification & Build Commands

Run focused crate checks from the repository root (avoid full unfiltered builds during small local edits):

```bash
cargo metadata --manifest-path crates/Cargo.toml --locked --no-deps
cargo clippy --manifest-path crates/Cargo.toml -p supacloud-data-gateway -p supacloud-opsd --all-targets --locked -- -D warnings
cargo test --manifest-path crates/Cargo.toml -p supacloud-contracts -p supacloud-data-gateway -p supacloud-opsd --locked
```

See [docs/architecture-multi-tenant.md](../docs/architecture-multi-tenant.md) and [docs/rust-ops-cutover.md](../docs/rust-ops-cutover.md) for deployment and Release Saga specifications.

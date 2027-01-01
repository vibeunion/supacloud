# SupaCloud Project Introduction

[English](project-introduction.md) | [简体中文](project-introduction.zh-CN.md)

This overview reflects the current architecture across all 30 pure-Rust crates (`crates/*`) and 22 TypeScript workspace packages (`packages/*`). Published release artifacts and production host acceptance claims remain governed by `.release-please-manifest.json`, GitHub Releases, and dated Gate 2–4 host verification receipts.

## 1. Product Positioning

SupaCloud is a **self-hosted multi-project application platform** for provisioning, isolating, releasing, observing, and recovering many Supabase-compatible projects on your own Linux servers or private clouds.

Whereas upstream self-hosted Supabase focuses on booting a single Compose project, SupaCloud closes the full multi-tenant platform engineering loop:

- Every project gets its own PostgreSQL 19 database (`supa_<ref>`), dedicated database roles, isolated Postrust and GoTrue processes, `enc:v2:` HKDF-SHA256 + AAD cryptographic secret envelopes, and Pingap edge routes;
- Pure-Rust control and data planes (`platformd`, `opsd`, `data-gateway`, `worker-supervisor`) separate tenant lifecycle orchestration, atomic Release Sagas, zero-control-plane data routing, and background execution supervision into independent systemd cgroups;
- Web Console (Svelte 5 + `@svadmin/*`) and Rust-by-default developer/operator CLIs (`supacloud`, `supacloud-admin`, `supacloudctl`) cover everyday delivery and four-plane SSH-free Day-2 operations;
- An optional compile-time application engineering stack (`crates/app-compiler` + `@supacloud/app` + `@supacloud/compiler` + `@supacloud/host` + ZModel) shifts architecture boundaries, static DI, Metalama-style compile-time Fabrics, `.linq`/`.logdef` language extensions, 260 `SCxxxx` diagnostics (including `SC4255` B-tree index & `EXPLAIN` gates), and `FORCE ROW LEVEL SECURITY` catalog reconciliation into build time;
- An independent pure-Rust single-file runtime (`supacloud-standalone`) embeds private Unix-socket PostgreSQL, Rust Realtime, `/_studio`, and an `SCR1` Bun Worker inside a single portable executable for local development, per-worktree CI, and compact single-project edge hosts.

## 2. Complementary Product Layers

These surfaces serve distinct operational boundaries rather than interchangeable editions:

| Layer | Scope & Responsibility | Required to Operate Full Platform? |
| --- | --- | --- |
| **Full Platform** | Primary product: multi-project control plane, data gateway, Pingap edge routing, Release Sagas, observability, upgrades, and PITR recovery | Required |
| **Web Console / `supacloud` / `supacloud-admin`** | Standard human and automation entrypoints without SSH into platform hosts or platform repository checkout | Required |
| **Application Engineering Stack (`@supacloud/app` / `compiler` / `host` / `db*`)** | Optional TypeScript + ZModel compile-time governance emitting zero-reflection static AOT code and typed clients | Optional (standard `@supabase/supabase-js` apps run directly on the platform) |
| **SupaCloud Standalone (`crates/standalone`)** | Independent pure-Rust single-file single-project runtime | Separate product; not Gate 2–4 multi-project platform evidence |

## 3. Architecture & Process Topology

```text
┌────────────────────────────────────────────────────────────────────────────┐
│                        Operator & Developer Entrypoints                    │
│    Web Console (SvelteKit 5)     supacloud     supacloud-admin     MCP     │
└─────────────────────────────────────┬──────────────────────────────────────┘
                                      │ HTTPS / Admin Key / Project Key
┌─────────────────────────────────────▼──────────────────────────────────────┐
│                 Pure-Rust Control & Autonomous Ops Plane (crates/*)        │
│  supacloud-platformd (control-bff + studio-host + meta-db, :8080/:9090)    │
│    ├─ Tenant lifecycle, enc:v2: secret vault, org RBAC, Pingap route sync  │
│  supacloud-opsd (:9110, dedicated cgroup)                                  │
│    ├─ Release Saga v2, 3-Tier Postrust Schema Reload Gate, Auto-CAS Rollback│
│    └─ Stage-2 binary derivation, scheduled backups, bounded artifact GC    │
└──────────────┬──────────────────────────────────────────┬──────────────────┘
               │ Admin API JSON publish                    │ Signed snapshots / schedules
┌──────────────▼────────────────────┐      ┌──────────────▼──────────────────┐
│   Pingap Edge Gateway (:80/:443)  │      │ supacloud-worker-supervisor     │
│   (`crates/pingap-edge`)          │      │ (:9114, dedicated cgroup)       │
│   ├─ ACME TLS / Gzip / Zstd       │      │ ├─ Worker lifecycle & quarantine│
│   ├─ Per-project rate/CORS/headers│      │ ├─ Async background & DLQ       │
│   └─ Pages precompressed sidecars │      │ ├─ Cron / One-Shot scheduler    │
└────┬─────────┬────────────────────┘      │ └─ Signed Webhook Outbox        │
     │         │                           └──────────────┬──────────────────┘
     │         │ /functions/v1*, /storage/v1*, /internal  │
     │         ▼                                          ▼
     │  ┌────────────────────────────────────┐   ┌───────────────────────────┐
     │  │ supacloud-data-gateway (:9112)     │   │ Edge Runtime (:9005)      │
     │  │ ├─ Lock-free tenant snapshots & JWT│   │ (`packages/edge-runtime`) │
     │  │ ├─ pgredis L1 + NOTIFY cache/limits│   │ ├─ Bun Worker Thread Pool │
     │  │ ├─ Distributed locks & idempotency │   │ └─ /proc/self/fd attested │
     │  │ └─ Storage / TUS / Vector / Media  │   └───────────────────────────┘
     │  └──────┬─────────────────────────────┘
     ▼         ▼
┌─────────────────────┐  ┌─────────────────────────┐  ┌──────────────────────┐
│ Postrust (:310x)    │  │ GoTrue v2.200 (:410x)   │  │ Rust Specialized Svc │
│ Per-project process │  │ Local or SupAuth JWKS   │  │ ├─ realtime-gateway  │
│ REST + RO GraphQL   │  │ OAuth 2.1 / China OAuth │  │ ├─ image-gateway     │
└──────────┬──────────┘  └────────────┬────────────┘  │ └─ jit / ai-gateway  │
           ▼                          ▼               └──────────┬───────────┘
┌────────────────────────────────────────────────────────────────▼───────────┐
│               PostgreSQL 19 Substrate (Pigsty v4.7.0 Baseline)             │
│     Per-project DB supa_<ref> · HBA samerole pairing · RLS · RPC · PGMQ    │
└────────────────────────────────────────────────────────────────────────────┘
```

### 3.1 Pure-Rust Control & Data Planes (`crates/*` — 29 Crates)

The `crates/` workspace compiles with `#![forbid(unsafe_code)]` into static Linux `musl` binaries (`mimalloc` global allocator, 2 MiB thread stack); production hosts never install `rustc` or `cargo`:

| Group | Core Crates | Responsibility Boundary |
| --- | --- | --- |
| Unified Host & Control Plane | `platformd`, `control-bff`, `studio-host`, `meta-db`, `auth-broker` | Multicall platform binary, project/org RBAC BFF (`600 MiB` multi-file function bundle cap), Web Console static host, metadata DB migrations, and `enc:v2:` HKDF-SHA256 + AAD secret encryption |
| Autonomous Release & Ops | `opsd`, `ops-tooling`, `installer`, `repo-doctor` | `127.0.0.1:9110` Release Saga v2 state machine, Stage-2 node-local binary derivation, 3-Tier Postrust Schema Reload Gate, reverse-topological Auto-CAS Rollback, host upgrade locks, Sigstore/Ed25519 verification, and pgBackRest drills |
| High-Throughput Data Gateway | `data-gateway`, `dataplane-core`, `fs-authority` | `127.0.0.1:9112` lock-free signed tenant snapshots, constant-time `sb_*` / JWT verification, canonical `x-supacloud-project-ref`, consolidated `pgredis` zero-copy L1 cache and 4 rate limiters, Storage / TUS / Vector buckets, and `O_NOFOLLOW` atomic filesystem authority |
| Execution & Edge Gateways | `worker-supervisor`, `edge-supervisor`, `pingap-edge`, `jit-gateway`, `ai-gateway` | `127.0.0.1:9114` worker pool supervision & quarantine (`compat_epoch >= 2`), async background jobs, Cron schedules, Webhook Outbox, managed Pingap gateway, ephemeral JIT DB proxy, and AI gateway |
| Realtime & Media Services | `realtime-gateway`, `realtime-core`, `image-gateway`, `image-core`, `pdf-helper`, `office-converter` | Default `:4000` Rust logical-replication CDC & WebSocket Realtime gateway, imgproxy-compatible transforms, pure-Rust `candle` safetensors vision inference (zero ONNX Runtime / glibc coupling), and optional `pdfium` / Office conversion |
| Native CLIs & Standalone | `cli`, `admin-cli`, `db-governance`, `standalone`, `contracts`, `runtime-core` | Rust-by-default `supacloud`, `supacloud-admin`, and `supacloudctl` CLIs (bridging `app *` to project-local `@supacloud/compiler`), SQL impact & DB governance CLI, single-binary `supacloud-standalone`, and cross-language wire contracts |

### 3.2 TypeScript Application Stack, Console & Runtime (`packages/*` — 22 Packages)

| Group | Core Packages | Responsibility Boundary |
| --- | --- | --- |
| Application Declarations & Static Compiler | `@supacloud/app`, `@supacloud/compiler`, `@supacloud/host`, `@supacloud/delivery`, `@supacloud/testing` | Module/Controller/Command/Job decorators, `production: true` startup gate, cancellation guards, and static aspect primitives; compatible & Native AOT codegen (`bundle/index.aot.ts` sidecar enforcement), `doctor --production`, Metalama 8-tier Fabric cascade, mechanized falsification & semantic diff, and LSP; zero-Elysia `Bun.serve` host (`@supacloud/host`); `DeliveryObject` & Stage-2 `delivery_tier` contracts |
| Database Governance & Durable Workflows | `@supacloud/db`, `@supacloud/db-zenstack`, `@supacloud/model-tooling`, `@supacloud/commands`, `@supacloud/contracts`, `@supacloud/approval`, `@supacloud/worker` | Zero-eval runtime DB primitives split from lazy `libpg-query` offline governance; ZenStack v3 ZModelIR, schema-bound `($N::text)::jsonb` parameter normalization, & `FORCE ROW LEVEL SECURITY` compilation; 4-state durable transactional Commands & audit ledger; Maker-Checker approval state machines and PGMQ workers |
| Edge Runtime, Console & Client SDKs | `@supacloud/edge-runtime`, `@supacloud/function-adapter`, `@supacloud/web-console`, `@supacloud/cli`, `@supacloud/admin`, `supacloud`, `@supacloud/supacloud-js`, `@supacloud/query`, `@supacloud/app-svelte`, `vscode-extension` | Bun Worker Thread Pool runtime; Svelte 5 + Tailwind CSS v4 + `@svadmin/*` Web Console; native-first CLI npm launchers (with built-in zero-eval `zod`/`function-bind` bundling, unified zero-downtime deploy Saga, CAS platform cutover, MCP & AI Skill); platform client SDK, TanStack Query tag/Realtime invalidation, and VS Code extension |

## 4. Core Architectural Mechanisms

### 4.1 Hard Per-Tenant Isolation & Dual Authentication Modes

Every project provisions a dedicated database `supa_<ref>`, login role `role_<ref>`, and Postrust role `authenticator_<ref>` with `CONNECT` revoked from `PUBLIC` and `supabase_realtime_admin`. On Pigsty PostgreSQL 19, `ensure_pigsty_tenant_hba_rule` creates a matching `NOLOGIN` database-named role and enforces `db: samerole` loopback pairing so `authenticator_A` cannot authenticate against `supa_B`.

Authentication supports two explicit modes:

- **Local Mode (default)**: Dedicated `supacloud-gotrue@<ref>.service` (`GoTrue v2.200.0`, ports `>= 4100`) and `supacloud-postrust@<ref>.service` (`Postrust v6.0.0`, ports `>= 3100`) per project, backed by `enc:v2:` encrypted secrets and asymmetric ES256 `JWT_KEYS`.
- **SupAuth Shared Authority Mode**: Delegates identity issuance to one owner project enforcing asymmetric ES256/RS256 signing; subordinate projects skip local GoTrue, verify tokens via public JWKS, and keep full local ownership of domain tables, memberships, and PostgreSQL RLS.

### 4.2 Unified Release Saga & Reverse-Topological Auto-Rollback

`supacloud-opsd` coordinates database migrations, Postrust schema reload, Edge Functions, Pages, and Cron schedules inside one `project_mutations` fencing-leased Release Saga:

1. Lexically scans pending SQL batches and fails closed with `409 DESTRUCTIVE_MIGRATION_REQUIRES_APPROVAL` unless destructive DDL is explicitly approved;
2. Applies migrations and enforces the 3-Tier Postrust Schema Reload Gate (`NOTIFY pgrst` OpenAPI fingerprint poll → `/proc/<pid>/stat` starttime-checked `SIGUSR1` → controlled unit restart + `/ready`);
3. Preheats candidate function bundles, advances CAS pointers in topological order (`Functions -> Frontend -> Schedules`), and monitors post-activation smoke and Canary 5xx SLO probes;
4. Automatically rolls CAS pointers back in reverse-topological order (`Schedules -> Frontend -> Functions`) on eligible post-activation breaches, halting safely with `STALE_AUTHORITY_SUPERSEDED` if a newer hotfix has already advanced the pointer.

### 4.3 Three-Tier Progressive AOT Codegen & Compile-Time Fabrics

To power both Bun Standalone bytecode (`--compile --bytecode --trim`) and Native AOT (`--compile --aot --trim`, requiring the verified `bundle/index.aot.ts` sidecar and supporting `--pgo-auto`), `@supacloud/compiler` enforces `verifyZeroEval` across all emitted bundles (`eval`, `new Function`, `node:vm`, dynamic `import()`, and runtime `Proxy` are forbidden):

- Data hot paths (TypeBox route decoding/coercion, single-pass JSON response serializers, static constructor DI factories, positional direct invokers, PII trie redactors, compile-time field contracts, and static SQL row mappers) expand into monomorphic static TypeScript;
- Cross-cutting governance compiles through an 8-tier Fabric cascade (`defaultAspects < project fabric < transitiveModuleFabric < moduleFabric < controllerFabric < inherited < @Controller < operation`), enforcing topological aspect ordering (`SC4034`, `SC4038`), attachment eligibility (`SC4035`), target contracts (`SC4036`), ReBAC v1.2 (`SC4040`–`SC4043`), and cache/storage/queue/media rules (`SC4044`–`SC4050`) without rewriting method-body ASTs or breaking `@Command` single-transaction receipts and `Object.is` return identity.

### 4.4 Single PostgreSQL Database Contract & Two-Ledger Separation

Application data access converges on one PostgreSQL Database Contract and one forward-only SQL migration ledger across four lanes: standard queries and simple CRUD via `@supabase/supabase-js` + Postrust REST + PostgreSQL RLS; stateful writes, idempotency, transactions, and audit on the compiler lane via `@Command` (`transaction.db`); catalog-reconciled projections via `governed-sql`; and transitional stored procedures via `legacy-rpc`.

Platform provisioning receipts (`supacloud_commands.receipts` in `crates/meta-db`) and application `@Command` durable ledgers (`supacloud_commands.execution_receipts` / `execution_audit` in `packages/db`) remain physically separate databases and schemas.

## 5. Deployment Shapes & Selection

| Deployment Shape | Target Scenario | Core Stack & Operational Boundary |
| --- | --- | --- |
| **Native systemd + Pigsty (Primary Baseline)** | Multi-project production on owned Linux hosts | Ubuntu 24.04 LTS `amd64`, Pigsty `v4.7.0` / PostgreSQL 19, pure-Rust planes, Pingap, VictoriaLogs; single-host baseline does not claim multi-host HA |
| **Podman Single-Node (Fresh-Host Default)** | Single-server self-hosting without Pigsty | Quadlet / systemd container units + local or external PostgreSQL 19; does not substitute for Gate 2 Pigsty isolation evidence |
| **Signed Air-Gap Offline Bundle** | Disconnected enterprise/government Linux networks | Ed25519-signed `linux-amd64` / `linux-arm64` `.run` and `.tar.xz` bundles with embedded static `unxz` and offline verification |
| **Docker Compose (`docker/self-host`)** | Containerized evaluation & single-tenant local integration | Single GoTrue and Postrust instance; not multi-project isolation evidence |
| **Standalone Single-File (`crates/standalone`)** | Local Vibecoding, per-worktree CI, compact single-project edge host | Single executable hosting private `0700` Unix-socket PostgreSQL, Rust Realtime, `/_studio`, and embedded `SCR1` Bun Worker |

## 6. Explicit Non-Goals & Operational Boundaries

- **Merged code is not a published release or live host**: Merging to `main` does not publish npm/GitHub Release artifacts or substitute for dated Gate 2–4 host verification receipts.
- **Artifact rollback does not reverse SQL DDL**: Rolling back CAS release pointers never undoes committed database schema mutations or external third-party side effects; backup manifest checks do not replace off-host restore drills.
- **Single-host baseline does not claim HA**: Automatic cross-node failover and multi-region disaster recovery require dedicated HA topology and dated fault-injection evidence.
- **Protocol compatibility is not SaaS cloning**: Compatibility covers documented and tested Supabase client protocols and CLI workflows—not hosted billing, multi-region cloud control planes, or Logflare analytics pipelines.

## 7. Core Manual Navigation

| Topic | Recommended Manuals |
| --- | --- |
| Baseline & Competitor Comparisons | [Self-Hosted Stable Baseline](./self-hosted-stable-baseline.md) · [SupaCloud vs Supabase & BaaS](./supacloud-vs-supabase.md) · [Framework Comparison (NestJS / AdonisJS / Elysia / Fastify)](./framework-comparison.md) |
| Multi-Tenant & Rust Ops Architecture | [Multi-Tenant Architecture](./architecture-multi-tenant.md) · [Rust Ops & Release Saga](./rust-ops-cutover.md) |
| Install, Upgrades, Env & Monitoring | [Deployment Profiles](./deployment-profiles.md) · [Offline Air-Gap Delivery](./offline-airgap-delivery.md) · [Platform Operations](./platform-operations.md) · [Environment Reference](./environment-reference.md) · [PostgreSQL 19 Upgrade](./postgres-major-upgrade.md) · [Observability](./observability.md) |
| App Engineering, AOP & Database | [Vibecoding Golden Paths](./vibecoding-golden-paths.md) · [Application Framework](./application-framework.md) · [Static AOP Spec](./architecture/static-aop.md) · [Tiered AOT Governance](./architecture/tiered-aot-governance.md) · [Metalama Alignment](./architecture/metalama-alignment.md) · [Database Governance](./database-governance.md) |
| Runtime, Security, Media & SDKs | [Unified CLI & MCP Guide](./cli-guide.md) · [Edge Runtime & Queues](./edge-runtime-guide.md) · [Frontend Hosting](./frontend-hosting.md) · [Auth & ReBAC v1.2](./authorization-boundary.md) · [Storage & Candle Media](./image-service-imgproxy-compatibility.md) · [@supacloud/js SDK](./supacloud-js.md) |

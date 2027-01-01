# SupaCloud

[English](README.md) | [简体中文](README.zh-CN.md) | [Español](README.es-ES.md)

**Build typed business applications with AI, then run isolated projects on infrastructure you control.**

SupaCloud combines a self-hosted multi-project Rust control and data plane (`30` pure-Rust crates) with
an optional compile-time application engineering layer (`22` TypeScript packages). The platform handles
per-project PostgreSQL 19 isolation (default `pgvector`), Zero-Fork multi-realm FerrisKey `v0.10.x` OIDC (`:3333`), pure-Rust `pgoutput` Realtime (`Shapes` + `yrs` CRDT + causal `x-supacloud-min-lsn` reads), zero-middleware `PeerMesh` + PG 19 CAS cluster coordination, `RMQTT 5.0` -> sharded PGMQ IoT ingestion, atomic Release Sagas, headerless custom-domain Pingap routing, observability, upgrades and recovery. The application layer pairs a multi-core Rust Oxc AST engine (`crates/app-compiler`) and TypeScript 7.1 `contentMapper` (`.zmodel`, `.linq`, `.logdef`, `.read.sql`, `.graphql`) to give developers
and AI agents deterministic zero-eval static AOT code generation (two-mode `publishAot: false | true`), Metalama 2027.0 8-tier Fabrics, 260 compiler diagnostics (`SC1xxx`–`SC8xxx`), compile-time `SC4255` B-tree index & `EXPLAIN` verification, offline `aspects --html` / SARIF 2.1.0 (`--sarif`) reports, 6 read-only compiler MCP tools, and changed-scope verification.

[Start vibecoding](#quick-start) · [Choose a runtime](#choose-your-boundary) · [Understand the architecture](#architecture) · [Read the docs](#documentation)

The English README is canonical. See the [translation policy](docs/translation-policy.md)
for synchronization rules and evidence boundaries.

![SupaCloud separates the multi-project Rust platform, optional static application engineering, and single-file Standalone runtime into clear operational boundaries.](docs/assets/readme/overview.en.svg)

<!-- section:goals -->
## What SupaCloud is for

SupaCloud is built for teams that want rapid AI-assisted iteration without
letting agents guess module boundaries, database policies or release steps on
every change, and without surrendering multi-project infrastructure ownership.

| Need | SupaCloud gives you |
| --- | --- |
| Ship features predictably | A conventional TypeScript + ZModel workspace, generators and a unified `supacloud app` CLI/MCP workflow. |
| Keep AI edits bounded | `.supacloud/ai-digest.md` (`< 4 KB`) and `app context` project only the relevant module graph, RLS matrix and contracts. |
| Catch violations at compile time | Two-layer static AOT codegen, Metalama-style compile-time Fabrics, `FORCE ROW LEVEL SECURITY` reconciliation and zero-eval verification. |
| Operate isolated projects | A pure-Rust control and data plane (`platformd`, `opsd`, `data-gateway`, `worker-supervisor`), Pingap gateway, Web Console and PITR workflows. |

Applications own domain rules, relationships and object-level authorization.
The platform owns tenant isolation (`supa_<ref>`), multi-realm Zero-Fork FerrisKey `v0.10.x` OIDC (`/realms/{project_ref}` with `/auth/v1/*` gateway compatibility, asymmetric ES256/RS256 JWKS, and HMAC-signed `supa_<ref>.auth.users` projections), cryptographic boundaries, immutable release activation and host operations. External SupAuth JWKS federation remains optionally supported for cross-application SSO.

<!-- section:choose -->
## Choose your boundary

These capabilities complement each other across distinct operational scopes; they are not interchangeable editions:

| What you are doing | Start here | What it owns |
| --- | --- | --- |
| Run a single-node server without Pigsty | [Deployment profiles](docs/deployment-profiles.md) | `podman` or `solo` profiles, Quadlet/systemd units, explicit external PostgreSQL binding and recovery limits. |
| Install on an air-gapped Linux host | [Offline air-gap delivery](docs/offline-airgap-delivery.md) | Ed25519-signed Linux `amd64`/`arm64` `.run` and `.tar.xz` bundles, bundled or external PostgreSQL, offline upgrades and rollback. |
| Operate multiple isolated projects on your servers | [Full platform operations](docs/platform-operations.md) | Pigsty `v4.7.0` / PostgreSQL 19, Rust control and data plane, Pingap gateway, Web Console and four-plane Day-2 operations. |
| Build a typed, modular business application | [Application framework](docs/application-framework.md) | Optional `@supacloud/app` + `@supacloud/compiler` + `@supacloud/host` + ZModel stack; local starters are not production deployments. |
| Run a local-first or small single-project backend | [SupaCloud Standalone](#supacloud-lite) | Pure-Rust single-file binary (`crates/standalone`) + private Unix-socket PostgreSQL + embedded `SCR1` Bun worker and `/_studio`. |

Choose the Full Platform when you need multi-project isolation, multi-realm
FerrisKey OIDC + per-tenant Postrust lifecycle, or shared operational governance. Choose Standalone
when a single self-contained process fits local development, CI worktrees or a
small single-project host.

<!-- section:start -->
## Quick start

### 1. Create an application for AI-assisted development

```bash
npm install -g @supacloud/cli
supacloud app init --root ./orders-api --name orders-api
cd orders-api
bun install
bun run check
```

The generated layout is straightforward: `src/application.ts`,
`src/app.module.ts`, `src/features/`, `src/shared/`, `generated/` and
`.supacloud/ai-digest.md`. Author business slices in `src/features/`; never
hand-edit `generated/**`.

### 2. Use the bounded local loop

```bash
supacloud app context --format json > context.json
supacloud app verify --changed --format json
supacloud app doctor --format json > doctor.json
supacloud app fix --from-doctor doctor.json --fix-index 0
```

`context` emits a redacted module graph for AI agents. `verify --changed`
runs git-scoped type, contract and colocated unit checks. `doctor` reports
stable `SCxxxx` diagnostics with SHA-256 previewable repair plans; `fix`
previews by default and never invents business permissions.

### 3. Run the application

```bash
bun run dev
```

This runs the local development workflow. Wire real identity verification,
PostgreSQL persistence, RLS policies and release acceptance before production
cutover.

### 4. Choose a runtime when you are ready

For a full self-hosted installation, review the [stable baseline](docs/self-hosted-stable-baseline.md)
and follow the [platform operations manual](docs/platform-operations.md):

```bash
curl -fsSL https://raw.githubusercontent.com/vibeunion/supacloud/main/setup.sh | sudo bash
```

Fetch the bootstrap directly from the official repository. An explicitly
configured proxy is used only as a fallback for subsequent Release/API
downloads, and every release artifact must pass SHA256 and provenance checks.

Fresh installs default to the Podman single-node profile unless Pigsty
(`v4.7.0`, PostgreSQL 19) or an external database is explicitly selected. See
[deployment profiles](docs/deployment-profiles.md) and the
[Podman single-node guide](podman/self-host/README.md).

For air-gapped Linux hosts, download the Ed25519-signed complete offline bundle
from [GitHub Releases](https://github.com/vibeunion/supacloud/releases)
(`offline-v<version>` for `linux-amd64` and `linux-arm64`, with `.sha256`
sidecars) and follow [offline air-gap delivery](docs/offline-airgap-delivery.md).

### Build an application

Use a published `@supacloud/cli` release and its matched framework tuple. See
the [application framework manual](docs/application-framework.md) for template
selection (`minimal`, `client`, `command`, `model-command`, `fullstack`, `enterprise-vibecoding`) and progressive
governance tiers (`starter`, `standard`, `enterprise`).

```bash
npm install -g @supacloud/cli
supacloud app init --root ./my-app --name my-app
cd my-app
bun install
bun run check
```

Default `app init` (`minimal`) scaffolds `@supacloud/app`,
`@supacloud/compiler`, `@supacloud/host` (zero-Elysia native `Bun.serve` host)
and Effect, with `@supabase/supabase-js` as the data-plane client. Use
`supacloud app init --template client` for a `supabase-js`-only directory.
Control-plane project provisioning never compiles or imports application code.

<a id="supacloud-lite"></a>
### Run SupaCloud Standalone (Single-File Edition)

Download a prebuilt single-file standalone binary (`supacloud-standalone-{linux,macos}-{amd64,arm64}` with `SHA256SUMS`) from [GitHub Releases](https://github.com/vibeunion/supacloud/releases) (`standalone-v<version>`), or build and run it from source in any project directory:

```bash
bun run scripts/build-standalone-single-file.ts --out dist/supacloud
./dist/supacloud start --project-dir .
```

In another terminal, from the same directory:

```bash
./dist/supacloud keys --project-dir .
```

Pass the anonymous key to `@supabase/supabase-js`; keep the service-role key
out of browser bundles. Default state lives in `.supacloud/`. Native PostgreSQL
runs over a private `0700` Unix Domain Socket (`listen_addresses=''`),
Realtime runs in-process in Rust with zero FFI, `/_studio` provides a local
inspection console, and TypeScript/JS Edge Functions execute inside the
embedded `SCR1` BunJS + `@supacloud/host` worker without requiring system `bun`.

<a id="human-entrypoints"></a>
### Use the right CLI

| Command | Owner and purpose |
| --- | --- |
| `supacloud` | Project developers: Vibecoding loop, database migrations, Edge Functions, storage, queues, logs and Pages releases. |
| `supacloud-admin` | Platform operators: bootstrap, upgrades, settings, backups, SSH break-glass diagnostics and tenant lifecycle. |
| `supacloudctl` | Optional local dispatcher across both CLIs; distinct from the managed-host `/usr/local/bin/supacloud` binary. |

Install both local CLIs together via `npm install -g supacloud` (which exposes
`supacloudctl`), or install `@supacloud/cli` and `@supacloud/admin`
individually. Connection precedence and MCP server modes are documented in the
[CLI guide](docs/cli-guide.md).

<!-- section:architecture -->
## Architecture

### From declarations to execution

![The application path moves from TypeScript declarations through static compilation to generated AOT contracts and the zero-Elysia native Bun.serve host (@supacloud/host), while business services remain application-owned.](docs/assets/readme/build-runtime.en.svg)

Ordinary data reads and low-risk CRUD use `@supabase/supabase-js` against
Postrust and PostgreSQL RLS. On the compiler application lane, `@supacloud/app`
declares modules, controllers, durable commands, jobs and static aspects;
`@supacloud/compiler` enforces 8-tier Metalama architecture fabrics across `260` active diagnostics (`SC1xxx`–`SC8xxx`) and
emits zero-eval monomorphic factories, TypeBox AOT decoders, single-pass JSON
serializers, static SQL row mappers and typed clients; `@supacloud/host` runs compiled modules directly
on native `Bun.serve` under a two-mode `.NET PublishAot` contract (`publishAot: false` default JSC FTL JIT `js-bundle` vs. `publishAot: true` strict 100% static `native-aot` over verified `bundle/index.aot.ts`, with hosted `"auto"` config-time promotion and optional local CLI `publishAot: "compatible"` / `explain-aot` migration diagnostics). Details live in
[static-aop.md](docs/architecture/static-aop.md),
[tiered-aot-governance.md](docs/architecture/tiered-aot-governance.md) and
[metalama-alignment.md](docs/architecture/metalama-alignment.md).

### From request to isolated project storage

![Authorized storage requests resolve a trusted projectRef before routing to one project-owned S3 binding, with no automatic fallback between backends.](docs/assets/readme/project-storage.en.svg)

`supacloud-data-gateway` resolves storage backends strictly after JWT or opaque
`sb_*` API-key verification and tenant RLS context binding. A bound project
routes all logical buckets to one dedicated S3-compatible endpoint, credential
set, physical bucket and root prefix. Any backend failure returns an explicit
error without falling back to shared platform storage. See the
[storage and media manual](docs/image-service-imgproxy-compatibility.md).

<!-- section:benchmarks -->
## Framework overhead benchmark

![Cloud CI benchmark comparing 9 frameworks on POST /echo with equivalent TypeBox or validator request contracts over 5 rotated rounds of 10,000 requests.](docs/assets/readme/framework-benchmark.en.svg)

<!-- benchmark-table:start -->
Cloud CI baseline (2027-01-01, commit `049372b06`, 4-vCPU AMD EPYC 9V45 96-Core Processor on `linux/x64`, 5 rotated rounds × 10,000 requests/scenario, Go keep-alive loadgen concurrency 64, warmup 1,000, 0 errors):

| Path | Runtime / artifact | `POST /echo` req/s (P95) | `GET /params/:id` req/s | `GET /json` req/s |
| --- | --- | ---: | ---: | ---: |
| **SupaCloud Native AOT Binary** | `Bun 1.5.0 (--compile --bytecode --trim, 87.18 MiB)` | 89,815 (1.73 ms) | 101,363 | 97,529 |
| **SupaCloud Native Host (Bun.serve)** | `Bun 1.5.0 (@supacloud/host)` | 87,744 (1.69 ms) | 99,196 | 96,215 |
| Hono 5 | `Bun 1.5.0 (hono 5.0.5)` | 82,270 (1.93 ms) | 88,340 | 89,666 |
| Elysia 2 Native | `Bun 1.5.0 (elysia 2.0.0-rc.9)` | 78,717 (1.85 ms) | 95,729 | 96,613 |
| Gin | `Go version binary (gin 1.11.0, 29.81 MiB)` | 74,958 (2.40 ms) | 78,586 | 82,302 |
| Fastify 5 | `Node 24.22.3 (fastify 5.12.8)` | 39,738 (3.07 ms) | 64,505 | 61,156 |
| NestJS 12 (Platform Node) | `Node 24.22.3 (@nestjs/platform-node 12.3.2)` | 30,813 (2.89 ms) | 47,000 | 47,558 |
| Express 5 | `Node 24.22.3 (express 5.3.0)` | 17,797 (5.68 ms) | 29,734 | 33,682 |
| NestJS 12 (Express) | `Node 24.22.3 (@nestjs/platform-express 12.3.2)` | 17,320 (4.94 ms) | 22,088 | 33,364 |
<!-- benchmark-table:end -->

Every adapter validates the same request contract and boundary probes before
timing; unvalidated raw transport is excluded. Figures are rendered from
[framework-comparison-latest.json](docs/benchmarks/framework-comparison-latest.json)
and refreshed automatically by CI after core framework releases. Reproduction
commands, dual load-driver (`go-loadgen` and `node-fetch`) methodology, and the live **Cloud PostgreSQL 18 + ES256 authentication benchmark (`db-auth`)**—where SupaCloud Stage-2 Native AOT sustains **16,248.1 median RPS** (P99 `8.078 ms`) on `GET /auth/me` vs. Elysia 2 (`14,802.8`), Gin (`14,288.0`), NestJS 12 (`9,659.1`), and Fastify 5 (`7,732.0`)—are
documented in [framework-performance-benchmark.md](docs/framework-performance-benchmark.md)
and [benchmarks/framework-comparison/README.md](benchmarks/framework-comparison/README.md).
Loopback figures above isolate HTTP framework overhead only.

### Competitor Comparison: Why SupaCloud

SupaCloud unifies two layers that teams normally assemble and secure separately—**multi-project self-hosted BaaS infrastructure** and a **compile-time governed TypeScript backend framework**:

#### 1. Self-Hosted Multi-Project Platform vs. BaaS Competitors

| Dimension | SupaCloud (Full Platform & Standalone) | Supabase (Cloud / Docker Self-Hosted) | Appwrite | PocketBase | Convex / Firebase |
| --- | --- | --- | --- | --- | --- |
| **Multi-Project Isolation & Density** | Per-project PG 19 `supa_<ref>`, dedicated roles, `samerole` HBA pairing, `enc:v2:` secrets, and lock-free Rust `data-gateway` on shared Linux hosts | Cloud SaaS, or 1 Docker Compose stack per self-hosted project (manual port duplication) | Shared MariaDB tables/schemas inside a multi-container PHP/Swoole stack | Single-project embedded SQLite file per Go binary | Proprietary multi-tenant cloud only (no full-featured self-hosted multi-tenant plane) |
| **Middleware Footprint & Cluster Plane** | **Zero external middleware** (`Rust + PostgreSQL 19 + Bun` only: embedded `PeerMesh` + PG 19 fenced leases/CAS cluster sync, pure-Rust `pgoutput` Realtime `Shapes` + `yrs` CRDT + causal `x-supacloud-min-lsn`, `pgredis` L1 + `LISTEN/NOTIFY` `{hashTag}`, sharded PGMQ + `RMQTT 5.0` IoT bridge, default `pgvector`) | Kong, GoTrue, PostgREST, Elixir Realtime, Vector, Supavisor, imgproxy (12+ containers) | MariaDB, Redis, Swoole workers, Traefik, ClamAV | Zero external middleware (single SQLite process; vertical write ceiling) | Closed managed cloud storage and proprietary query runtime |
| **Atomic Multi-Surface Releases** | `opsd` Release Saga v2 coordinates SQL DDL, 3-tier Postrust reload, Edge Functions, Pages, Cron, and distributed Pingap ACME/TLS + headerless custom-domain CAS sync with reverse-topological Auto-CAS rollback | Separate CLI deploys for DB migrations and Functions; external host required for Pages | Separate function/site deployments without transactional DB + schema rollback sagas | Manual binary/migration updates | Atomic cloud push tied to proprietary schema engine (no raw PostgreSQL ecosystem) |
| **Air-Gap, Single-Binary & Enterprise Auth** | Ed25519-signed Linux offline `.run` bundles + zero-Docker `SCR1` Standalone binary + Zero-Fork multi-realm FerrisKey `v0.10.x` OIDC (`:3333`, Passkey/TOTP/DCR/RFC 8693 & zero-password-reset GoTrue migration), Abyss OIDC bridge (WeChat/Alipay/DingTalk/WeCom/Feishu), Mini-Program & Tencent SMS OTP | Cloud requires internet; Docker self-hosted requires manual image mirroring and custom China auth proxies | Docker-dependent; no single-binary air-gap installer | Single Go binary, but SQLite-only without PG 19 `FORCE RLS` | Cloud-locked; no air-gapped on-premise delivery |

See [SupaCloud vs. Supabase & BaaS Competitors](docs/supacloud-vs-supabase.md) for protocol compatibility boundaries and selection guidance.

#### 2. Compile-Time Application Stack vs. TypeScript Backend Frameworks

| Dimension | SupaCloud (`app` + `compiler` + `host` + `db`) | NestJS 12 | AdonisJS v6 | Elysia 2 | Fastify 5 |
| --- | --- | --- | --- | --- | --- |
| **DI & Modular Architecture** | Build-time `ts.TypeChecker` zero-container monomorphic factories; compile-time cycle (`SC1001`), captive-scope (`SC1002`), slice-boundary (`SC1003`), `@Internal`/`@Closed` visibility (`SC4257`/`SC4258`), and `includeDerivedTypes` inheritance gates | Runtime `reflect-metadata` container; scope mismatches and wiring gaps often surface at boot/request time | Runtime IoC container (string/class bindings); no compile-time scope DAG proof | Chained `.decorate()` / `.derive()` context threading; no modular DI container | `avvio` plugin encapsulation and decorators; no modular DI container |
| **AOP, Zero-Eval & Native AOT** | 8-tier Metalama Fabrics, named `CachingProfile` (`L1+L2` + `{hashTag}`), static TypeBox `Code()`, `O(K)` serializers, two-mode `publishAot: false | true` (`js-bundle` / `native-aot`), offline `aspects --html` & SARIF 2.1.0, and 6 read-only compiler MCP tools (**100% zero-eval**) | Runtime Guards/Interceptors/Pipes + RxJS wrappers + `class-validator` reflection impede static AOT | Runtime middleware + VineJS validators on Node.js; no single-binary Native AOT pipeline | Runtime TypeBox `TypeCompiler` invokes `new Function`, failing closed in strict zero-eval / AOT sandboxes | `ajv` and `fast-json-stringify` invoke runtime `new Function` unless precompiled offline |
| **Domain Language Extensions** | Zero-disk TS 7.1 `contentMapper` + Rust Oxc direct imports for `.zmodel`, `.linq` (`groupBy`/`having`/keyset cursors), `.logdef` (`Symbol.dispose` + typed `Counter`/`Histogram` metrics `SC6025`), `.read.sql`, & `.graphql` | Standard `.ts` only; Prisma/GraphQL require disk-writing pre-build codegen steps | Standard `.ts` + Edge HTML templates | Standard `.ts` only (deep chained route generics slow `tsc` on large monoliths) | Standard `.ts` / `.js` only |
| **DB Security, Index & Command Gates** | ZModel -> PG 19 `FORCE RLS` (`SC4235` InitPlan), `SC4255` B-tree index QuickFix + embedded PGlite `EXPLAIN` `Seq Scan`/`Sort` gate, single-RTT `@Command` CTE ledger, & `Effect` error exhaustiveness | Delegated to external ORMs without compile-time RLS or B-tree index verification; ad-hoc idempotency | Lucid ActiveRecord runtime query builder without compile-time RLS or index proofs; Redis-backed queues | Userland ORM glue; no built-in durable command ledger or compile-time SQL plan gate | Userland DB/ORM plugins; HTTP transport layer only |

See [SupaCloud vs. NestJS, AdonisJS, Elysia, Fastify & .NET / Metalama](docs/framework-comparison.md) for the 10-dimension architecture analysis plus the 16-dimension 5-framework AOP capability matrix & side-by-side syntax comparison.

<!-- section:compatibility -->
## Guarantees and evidence

| Boundary | Read this as |
| --- | --- |
| Repository vs releases | Merging to `main` is neither package publication nor production deployment (`合码≠上线`). `docker/self-host` runs a single-tenant Compose evaluation stack and does not prove multi-project Pigsty + multi-realm FerrisKey isolation. Gates 2–4 and HA require dated passes on a real host; see the [stable baseline](docs/self-hosted-stable-baseline.md). |
| Pigsty & PostgreSQL baseline | Fresh installations pin Pigsty `v4.7.0` with PostgreSQL 19 (`PG_VERSION=19`). Follow the [PostgreSQL & Pigsty upgrade runbook](docs/postgres-major-upgrade.md) for in-place and major-version transitions. |
| Deprecation & compatibility | Version-gated compiler auto-retirements (`supacloud-compiler migrate --write` codemods for retired `SC9001`–`SC9009`), Edge Runtime compatibility epochs and zero-usage gateway switches follow the [compatibility and deprecation policy](docs/compatibility-and-deprecation-policy.md). |
| Generated contracts | Upgrade `@supacloud/compiler`, `@supacloud/app`, `@supacloud/host`, `@supacloud/db` and generated artifacts together, and verify zero drift via `supacloud-compiler check`. |
| Supabase clients and CLI | Compatibility covers documented and tested REST, Auth, Storage, Realtime, Functions and PGMQ workflows, not every Supabase Cloud commercial service. |
| Standalone | In-process Standalone OIDC `dev_auth` is designed for local development and single-project deployments; use the Full Platform when multi-realm FerrisKey OIDC, Abyss federation, and multi-project isolation are required. |
| Runtime guarantees | In-memory tests do not prove PostgreSQL transaction atomicity or external S3 behavior. Worker preheating and retries reduce latency and transient faults without guaranteeing zero cold starts. |

<!-- section:docs -->
## Documentation

| Area | Start with |
| --- | --- |
| Overview & positioning | [Project introduction](docs/project-introduction.md) · [Stable baseline](docs/self-hosted-stable-baseline.md) · [SupaCloud vs Supabase & BaaS](docs/supacloud-vs-supabase.md) · [Framework comparison](docs/framework-comparison.md) |
| Architecture & Rust plane | [Multi-tenant architecture](docs/architecture-multi-tenant.md) · [Rust ops & Release Saga](docs/rust-ops-cutover.md) · [Static AOP](docs/architecture/static-aop.md) · [Two-mode AOT](docs/architecture/tiered-aot-governance.md) · [Metalama Fabrics](docs/architecture/metalama-alignment.md) |
| Installation & operations | [Deployment profiles](docs/deployment-profiles.md) · [Offline air-gap delivery](docs/offline-airgap-delivery.md) · [Platform operations](docs/platform-operations.md) · [Environment reference](docs/environment-reference.md) · [PostgreSQL 19 upgrade](docs/postgres-major-upgrade.md) |
| Application & database | [Vibecoding golden paths](docs/vibecoding-golden-paths.md) · [Application framework](docs/application-framework.md) · [Database governance](docs/database-governance.md) · [Framework comparison](docs/framework-comparison.md) · [Diagnostic codes](docs/errors/README.md) |
| Runtime, delivery & SDKs | [CLI & MCP guide](docs/cli-guide.md) · [Edge Runtime & queues](docs/edge-runtime-guide.md) · [Frontend hosting](docs/frontend-hosting.md) · [Durable approvals](docs/approval-durable.md) · [@supacloud/js SDK](docs/supacloud-js.md) |
| Security, cache & media | [Auth & ReBAC v1.2](docs/authorization-boundary.md) · [Private cache plane](docs/pgredis-runtime.md) · [Storage & Candle media](docs/image-service-imgproxy-compatibility.md) · [Observability & SLOs](docs/observability.md) |

Browse the [complete documentation hub](docs/README.md) for the full manual set.

<!-- section:license -->
## Contributing and license

Read [CONTRIBUTING.md](CONTRIBUTING.md) before submitting changes. Keep the
three homepages, examples and generated diagrams synchronized; see
[README visual maintenance](docs/readme-visuals.md).

SupaCloud project-owned code is licensed under Apache License 2.0
(`Apache-2.0`). See [LICENSE](LICENSE) and [NOTICE](NOTICE). Third-party
components retain their own licenses.

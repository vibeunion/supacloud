# SupaCloud

[English](README.md) | [简体中文](README.zh-CN.md) | [Español](README.es-ES.md)

**Build typed business applications with AI, then run isolated projects on infrastructure you control.**

SupaCloud combines a self-hosted multi-project Rust control and data plane with
an optional compile-time application engineering layer. The platform handles
per-project PostgreSQL isolation, atomic Release Sagas, gateway routing,
observability, upgrades and recovery. The application layer gives developers
and AI agents a deterministic TypeScript + ZModel project structure, static AOT
code generation, 200+ compiler diagnostics and changed-scope verification.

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
The platform owns tenant isolation (`supa_<ref>`), cryptographic boundaries,
immutable release activation and host operations. SupAuth remains an optional
shared identity authority over asymmetric JWKS so applications do not rebuild
duplicate user directories.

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

Choose the Full Platform when you need multi-project isolation, per-tenant
GoTrue/Postrust lifecycle or shared operational governance. Choose Standalone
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
selection (`minimal`, `client`, `command`, `model-command`) and progressive
governance tiers (`starter`, `standard`, `enterprise`).

```bash
npm install -g @supacloud/cli
supacloud app init --root ./my-app --name my-app
cd my-app
bun install
bun run check
```

Default `app init` (`minimal`, aliased as `app`) scaffolds `@supacloud/app`,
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
`@supacloud/compiler` enforces architecture fabrics (`SC1xxx`–`SC9xxx`) and
emits zero-eval monomorphic factories, TypeBox AOT decoders, single-pass JSON
serializers, static SQL row mappers and typed clients; `@supacloud/host` runs compiled modules directly
on native `Bun.serve` with three-step `publishAot` governance (`false` -> `"compatible"` -> `true` / `aotProfile`: `"compatible"` | `"aot-compatible"` | `"strict"`) and Stage-2 delivery (`compatible` / `aot-compatible` / `native-aot`, or hosted `js-bundle` / `native-aot` / `auto`). Details live in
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
Cloud CI baseline (2026-12-31, commit `761a6e8e2`, 4-vCPU AMD EPYC 9V45 96-Core Processor on `linux/x64`, 5 rotated rounds × 10,000 requests/scenario, Go keep-alive loadgen concurrency 64, warmup 1,000, 0 errors):

| Path | Runtime / artifact | `POST /echo` req/s (P95) | `GET /params/:id` req/s | `GET /json` req/s |
| --- | --- | ---: | ---: | ---: |
| **SupaCloud Native AOT Binary** | `Bun 1.5.0 (--compile --bytecode --trim, 87.18 MiB)` | 83,643 (1.97 ms) | 96,957 | 98,349 |
| **SupaCloud Native Host (Bun.serve)** | `Bun 1.5.0 (@supacloud/host)` | 81,457 (2.04 ms) | 95,047 | 99,726 |
| Hono 5 | `Bun 1.5.0 (hono 5.0.5)` | 74,130 (1.76 ms) | 90,729 | 89,120 |
| Elysia 2 Native | `Bun 1.5.0 (elysia 2.0.0-rc.9)` | 74,099 (2.07 ms) | 88,253 | 95,347 |
| Gin | `Go version binary (gin 1.11.0, 29.81 MiB)` | 68,160 (2.69 ms) | 74,376 | 77,181 |
| Fastify 5 | `Node 24.22.3 (fastify 5.12.8)` | 38,338 (3.32 ms) | 61,560 | 57,924 |
| NestJS 12 (Platform Node) | `Node 24.22.3 (@nestjs/platform-node 12.3.2)` | 28,738 (3.29 ms) | 45,510 | 47,795 |
| Express 5 | `Node 24.22.3 (express 5.3.0)` | 18,299 (5.50 ms) | 29,951 | 34,251 |
| NestJS 12 (Express) | `Node 24.22.3 (@nestjs/platform-express 12.3.2)` | 17,265 (5.09 ms) | 21,623 | 32,414 |
<!-- benchmark-table:end -->

Every adapter validates the same request contract and boundary probes before
timing; unvalidated raw transport is excluded. Figures are rendered from
[framework-comparison-latest.json](docs/benchmarks/framework-comparison-latest.json)
and refreshed automatically by CI after core framework releases. Reproduction
commands and dual load-driver (`go-loadgen` and `node-fetch`) methodology are
documented in [framework-performance-benchmark.md](docs/framework-performance-benchmark.md)
and [benchmarks/framework-comparison/README.md](benchmarks/framework-comparison/README.md).
Results measure loopback HTTP framework overhead only, excluding database, TLS,
authentication and disk I/O.

<!-- section:compatibility -->
## Guarantees and evidence

| Boundary | Read this as |
| --- | --- |
| Repository vs releases | Merging to `main` is neither package publication nor production deployment (`合码≠上线`). `docker/self-host` runs a single GoTrue and Postrust container and does not prove multi-project Pigsty isolation. Gates 2–4 and HA require dated passes on a real host; see the [stable baseline](docs/self-hosted-stable-baseline.md). |
| Pigsty & PostgreSQL baseline | Fresh installations pin Pigsty `v4.7.0` with PostgreSQL 19 (`PG_VERSION=19`). Follow the [PostgreSQL & Pigsty upgrade runbook](docs/postgres-major-upgrade.md) for in-place and major-version transitions. |
| Deprecation & compatibility | Version-gated compiler auto-retirements (`supacloud-compiler migrate --write` codemods for retired `SC9001`–`SC9009`), Edge Runtime compatibility epochs and zero-usage gateway switches follow the [compatibility and deprecation policy](docs/compatibility-and-deprecation-policy.md). |
| Generated contracts | Upgrade `@supacloud/compiler`, `@supacloud/app`, `@supacloud/host`, `@supacloud/db` and generated artifacts together, and verify zero drift via `supacloud-compiler check`. |
| Supabase clients and CLI | Compatibility covers documented and tested REST, Auth, Storage, Realtime, Functions and PGMQ workflows, not every Supabase Cloud commercial service. |
| Standalone | In-process Standalone Auth is designed for local development and single-project deployments; use the Full Platform when an independent GoTrue runtime is required. |
| Runtime guarantees | In-memory tests do not prove PostgreSQL transaction atomicity or external S3 behavior. Worker preheating and retries reduce latency and transient faults without guaranteeing zero cold starts. |

<!-- section:docs -->
## Documentation

| Area | Start with |
| --- | --- |
| Overview & positioning | [Project introduction](docs/project-introduction.md) · [Stable baseline](docs/self-hosted-stable-baseline.md) · [SupaCloud vs Supabase](docs/supacloud-vs-supabase.md) |
| Architecture & Rust plane | [Multi-tenant architecture](docs/architecture-multi-tenant.md) · [Rust ops & Release Saga](docs/rust-ops-cutover.md) · [Static AOP](docs/architecture/static-aop.md) · [Metalama Fabrics](docs/architecture/metalama-alignment.md) |
| Installation & operations | [Deployment profiles](docs/deployment-profiles.md) · [Offline air-gap delivery](docs/offline-airgap-delivery.md) · [Platform operations](docs/platform-operations.md) · [Environment reference](docs/environment-reference.md) · [PostgreSQL 19 upgrade](docs/postgres-major-upgrade.md) |
| Application & database | [Vibecoding golden paths](docs/vibecoding-golden-paths.md) · [Application framework](docs/application-framework.md) · [Database governance](docs/database-governance.md) · [Diagnostic codes](docs/errors/README.md) |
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

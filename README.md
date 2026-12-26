# SupaCloud

[English](README.md) | [简体中文](README.zh-CN.md) | [Español](README.es-ES.md)

**Build typed business applications with AI, then run isolated projects on infrastructure you control.**

SupaCloud combines a self-hosted multi-project control plane with an optional
application engineering layer. The control plane handles project isolation,
delivery, observability, upgrades and recovery. The application layer gives an
AI agent a stable project shape, generators, compiler diagnostics and
changed-scope verification.

[Start vibecoding](#quick-start) · [Choose a runtime](#choose-your-boundary) · [Understand the architecture](#architecture) · [Read the docs](#documentation)

The English README is canonical. See the [translation policy](docs/translation-policy.md)
for synchronization rules and evidence boundaries.

![SupaCloud separates the multi-project platform, optional application engineering, and single-project Lite runtime into clear operational boundaries.](docs/assets/readme/overview.en.svg)

<!-- section:goals -->
## What SupaCloud is for

SupaCloud is for teams that want the speed of AI-assisted development without
letting an agent invent project structure, authorization boundaries or delivery
steps on every task.

| Need | SupaCloud gives you |
| --- | --- |
| Start a feature quickly | A conventional TypeScript project, generators and a single `supacloud app` entry point. |
| Keep AI work bounded | `app context` emits a redacted module graph and task pack; agents do not need to scan the whole repository. |
| Catch mistakes early | Static contracts, compiler diagnostics, runtime schemas and focused verification. |
| Operate real projects | A self-hosted control plane for isolated projects, delivery, logs, upgrades and recovery. |

The application owns business policy, relationships and object-level
authorization. The platform owns project isolation and infrastructure
integration. SupAuth remains an external identity-center dependency; SupaCloud
does not ask every application to rebuild a user system.

<!-- section:choose -->
## Choose your boundary

These are complementary boundaries, not interchangeable editions:

| What you are doing | Start here | What it owns |
| --- | --- | --- |
| Run a small single-node server without Pigsty | [Deployment profiles](docs/deployment-profiles.md) | `solo` or `podman` profiles, local providers, explicit external database binding and recovery boundaries. |
| Install on an air-gapped Linux host | [Offline air-gap delivery](docs/offline-airgap-delivery.md) | Signed complete core bundles for amd64/arm64, bundled or external PostgreSQL, offline upgrades and rollback. |
| Operate multiple projects on your own servers | [Full platform operations](docs/platform-operations.md) | Pigsty infrastructure, Management API, Web Console, project lifecycle and operator responsibilities. |
| Build a typed, modular business application | [Application starter](docs/application-starter.md) | Optional development layer; the demo does not supply production identity, persistence or deployment. |
| Run a local-first or small single-project backend | [SupaCloud Standalone](#supacloud-lite) | Pure-Rust single-file binary (`crates/standalone`) + Unix-socket PostgreSQL + embedded BunJS Edge worker; one project per process. |

Use the full platform when you need a shared control plane or an independent
GoTrue runtime. Use Lite when a single process is the right operational shape.
The optional application layer can target either boundary, but its generated
starter is not a production identity, database or deployment system by itself.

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

The generated layout is intentionally boring: `src/application.ts`,
`src/app.module.ts`, `src/features/`, `src/shared/` and `generated/`. Keep
business slices in `src/features/`; generated files are compiler output and
should not be edited by hand.

### 2. Use the bounded local loop

```bash
supacloud app context --format json > context.json
supacloud app verify --changed --format json
supacloud app doctor --format json > doctor.json
supacloud app fix --from-doctor doctor.json --fix-index 0
```

`context` gives an AI agent the relevant graph and allowed inputs.
`verify --changed` uses Git to select affected modules and colocated tests.
`doctor` produces stable diagnostics and a previewable repair plan; `fix`
defaults to preview and never guesses business permissions.

### 3. Run the application

```bash
bun run dev
```

This is a local development workflow, not proof of production readiness.
Connect real identity, database, authorization and delivery acceptance before
shipping.

### 4. Choose a runtime when you are ready

For a full self-hosted installation, review the [stable baseline](docs/self-hosted-stable-baseline.md)
and then use the [operations guide](docs/platform-operations.md):

```bash
curl -fsSL https://raw.githubusercontent.com/vibeunion/supacloud/main/setup.sh | sudo bash
```

The bootstrap comes directly from the official repository. An explicitly configured proxy is only a fallback for subsequent Release/API downloads. Network release artifacts require checksum and provenance verification.

Fresh installs default to the Podman single-node profile when Pigsty or an external
database is not explicitly selected. See the [deployment profiles](docs/deployment-profiles.md)
and [Podman single-node guide](podman/self-host/README.md) for Quadlet/systemd boundaries.

For air-gapped Linux hosts, download the signed complete offline bundle from
[GitHub Releases](https://github.com/vibeunion/supacloud/releases)
(`offline-v<version>` assets for `linux-amd64` and `linux-arm64`, with `.sha256`
checksums and the trusted public key) and follow the
[offline air-gap delivery guide](docs/offline-airgap-delivery.md). Each complete
bundle includes all 12 core components, the installer and `supacloudctl`.

### Build an application

Use a published CLI release containing `app init` and the framework versions it generates. The [starter guide](docs/application-starter.md) distinguishes local packed-package acceptance from npm publication.

```bash
npm install -g @supacloud/cli
supacloud app init --root ./my-app --name my-app
cd my-app
bun install
bun run check
```

This writes the forced compiler/Effect application stack (`@supacloud/app`, compiler, Elysia, Effect) with `@supabase/supabase-js` as the data-plane client. It is not a production deployment. For a client-only directory, use `supacloud app init --template client`. Replace demo adapters before integration; run business and database acceptance separately. Management API provision does not compile this project.

<a id="supacloud-lite"></a>
### Run SupaCloud Standalone (Single-File Edition)

Download a prebuilt single-file standalone binary (`supacloud-standalone-{linux,macos}-{amd64,arm64}` with `SHA256SUMS`) from [GitHub Releases](https://github.com/vibeunion/supacloud/releases) (`standalone-v<version>`), or build and run it from source in a project directory:

```bash
bun run scripts/build-standalone-single-file.ts --out dist/supacloud
./dist/supacloud start --project-dir .
```

In another terminal, from the same directory:

```bash
./dist/supacloud keys --project-dir .
```

Use the anonymous key with `@supabase/supabase-js`; never place the service-role key in browser code. Default state lives under `.supacloud/`. Native PostgreSQL runs over a private `0700` Unix Domain Socket (`listen_addresses=''`), Realtime runs in-process in Rust without FFI, and TypeScript/JS Edge Functions execute via the embedded `SCR1` BunJS + `@supacloud/host` worker with zero system `bun` required on target hosts.

<a id="human-entrypoints"></a>
### Use the right CLI

| Command | Owner and purpose |
| --- | --- |
| `supacloud` | Project users: development, database, functions, storage, logs and frontend workflows. |
| `supacloud-admin` | Operators: installation, upgrades, SSH diagnostics and platform-wide project lifecycle. |
| `supacloudctl` | Optional local dispatcher; not the server binary. |

`supacloud` is the project CLI on developer machines. The compiled server binary
at `/usr/local/bin/supacloud` is a separate managed-host installation. Install
both local CLIs behind one command with `npm install -g supacloud` (exposes
`supacloudctl`); see the [CLI guide](docs/cli-guide.md) and [operations guide](docs/platform-operations.md).

<!-- section:architecture -->
## Architecture

### From declarations to execution

![The application path moves from TypeScript declarations through static compilation to generated contracts and the native Bun.serve host (@supacloud/host), while business services remain application-owned.](docs/assets/readme/build-runtime.en.svg)

Project data access uses `@supabase/supabase-js`. The packages below are the forced application-engineering stack from default `app init` (`minimal`). Management API provision does not compile that stack or import it.

`@supacloud/app` declares the application model; `@supacloud/compiler` analyzes it and emits static AOT wiring, decoders, serializers, and contracts; `@supacloud/host` hosts compiled modules directly on native `Bun.serve` with **zero Elysia runtime dependency** (`@supacloud/elysia` remains available as an optional Elysia 2 compatibility adapter). Application metadata and business modules never import third-party HTTP framework types. Static AOP and the existing Angular-style DI contracts are frozen; do not add runtime pointcuts or new Angular APIs.

### From request to isolated project storage

![Authorized storage requests resolve a trusted projectRef before routing to one project-owned S3 binding, with no automatic fallback between backends.](docs/assets/readme/project-storage.en.svg)

The full platform resolves storage only after authorization. A bound project
uses one S3-compatible backend with its own endpoint, credentials, physical
bucket and root prefix. An invalid or failing binding is an error, not a
fallback to global storage. Existing objects require the documented adoption
procedure and a quiesced cutover window.

<!-- section:benchmarks -->
## Framework overhead benchmark

![Cloud CI benchmark comparing 9 frameworks on POST /echo with equivalent TypeBox or validator request contracts over 5 rotated rounds of 10,000 requests.](docs/assets/readme/framework-benchmark.en.svg)

<!-- benchmark-table:start -->
Cloud CI baseline (2026-12-22, commit `18803fd9f`, 4-vCPU AMD EPYC 9V45 96-Core Processor on `linux/x64`, 5 rotated rounds × 10,000 requests/scenario, Go keep-alive loadgen concurrency 64, warmup 1,000, 0 errors):

| Path | Runtime / artifact | `POST /echo` req/s (P95) | `GET /params/:id` req/s | `GET /json` req/s |
| --- | --- | ---: | ---: | ---: |
| **SupaCloud Native AOT Binary** | `Bun 1.5.0 (--compile --bytecode --trim, 86.48 MiB)` | 73,246 (2.00 ms) | 75,100 | 85,777 |
| Elysia 2 Native | `Bun 1.5.0 (elysia 2.0.0-rc.9)` | 70,953 (2.16 ms) | 80,191 | 81,428 |
| **SupaCloud Native Host (Bun.serve)** | `Bun 1.5.0 (@supacloud/host)` | 69,034 (2.16 ms) | 78,447 | 87,295 |
| Hono 4 | `Bun 1.5.0 (hono 4.13.18)` | 65,503 (2.04 ms) | 71,587 | 80,164 |
| Gin | `Go version binary (gin 1.11.0, 28.70 MiB)` | 59,355 (3.11 ms) | 66,805 | 68,787 |
| Fastify 5 | `Node 24.22.3 (fastify 5.12.8)` | 39,400 (2.56 ms) | 56,804 | 43,624 |
| NestJS 12 (Platform Node) | `Node 24.22.3 (@nestjs/platform-node 12.3.2)` | 26,858 (3.53 ms) | 35,209 | 58,011 |
| Express 5 | `Node 24.22.3 (express 5.3.0)` | 19,103 (4.82 ms) | 23,506 | 25,859 |
| NestJS 12 (Express) | `Node 24.22.3 (@nestjs/platform-express 12.3.2)` | 13,253 (6.99 ms) | 25,046 | 27,453 |
<!-- benchmark-table:end -->

Every path validates the same request contract and boundary probes before timing; bare unvalidated transport is excluded. Numbers come from [framework-comparison-latest.json](docs/benchmarks/framework-comparison-latest.json) and are refreshed automatically via a CI sync pull request after core framework releases. See the [benchmark harness guide](benchmarks/framework-comparison/README.md) for reproduction commands and dual load-driver (`go-loadgen` vs `node-fetch`) methodology. These figures measure relative loopback framework overhead only, excluding database, TLS, authentication and production I/O.

<!-- section:compatibility -->
## Guarantees and evidence

| Boundary | Read this as |
| --- | --- |
| Repository vs releases | A merged change on `main` is not proof that the corresponding package or binary has been published. Merging is not a production deploy. `docker/self-host` (one GoTrue, one Postrust) is not multi-project Pigsty evidence. Gates 2–4 and HA need a dated pass on a real host. See the [operator checklist](docs/self-hosted-stable-baseline.md). |
| Pigsty installation baseline | Installation defaults pin `v4.7.0` with PostgreSQL 19 (`PG_VERSION=19`). Follow the [current pin and upgrade checks](docs/upgrade-to-pigsty-4.7.md); historical migration identifiers are not the current version. |
| Elysia and schemas | The exact RC/version tuple lives in [compatibility.json](packages/elysia/compatibility.json). Actual results are dated in the [acceptance record](docs/framework-acceptance.md); the tuple alone is not an execution result. |
| Generated contracts | Upgrade compiler, TypeBox schemas, generated clients and runtime adapters together. Regenerate and run [contract migration checks](docs/route-contract-migration.md). |
| Supabase clients and CLI | Compatibility covers documented and tested protocols/workflows, not all Supabase Cloud features or every upstream version. |
| Lite | In-process Auth does not establish full GoTrue compatibility. Use the full platform when an independent GoTrue runtime is required. |
| Runtime guarantees | Memory tests do not prove PostgreSQL atomicity or real S3-provider behavior. Preheating and retries are mechanisms, not unconditional zero-latency or lossless-delivery guarantees. |

<!-- section:docs -->
## Documentation

| Area | Start with |
| --- | --- |
| Getting started | [Stable baseline](docs/self-hosted-stable-baseline.md) · [Deployment profiles](docs/deployment-profiles.md) · [Offline air-gap delivery](docs/offline-airgap-delivery.md) · [Installation and upgrades](docs/platform-operations.md) · [Application starter](docs/application-starter.md) · [Standalone](#supacloud-lite) |
| Application engineering | [Golden paths](docs/vibecoding-golden-paths.md) · [Framework](docs/application-framework.md) · [Engineering goals](docs/engineering-goals.md) |
| Platform and storage | [Multi-tenant architecture](docs/architecture-multi-tenant.md) · [Project-scoped S3](docs/project-scoped-s3.md) · [Gateway](docs/gateway-customization.md) |
| Delivery and execution | [CLI](docs/cli-guide.md) · [Frontend hosting](docs/frontend-hosting.md) · [Background functions](docs/background-functions.md) · [Edge runtime](docs/edge-runtime-guide.md) |
| Identity and access | [Authorization boundary](docs/authorization-boundary.md) · [Project OAuth/OIDC](docs/oauth-oidc-provider.md) |
| Operations | [Backups and PITR](docs/pigsty-backup-operations.md) · [Observability](docs/observability.en.md) · [Plan-only AI Operations MCP](docs/mcp-ai-operations.md) |
| Acceptance and maintenance | [Stable baseline](docs/self-hosted-stable-baseline.md) · [Framework acceptance](docs/framework-acceptance.md) · [Enterprise readiness](docs/enterprise-architecture-readiness.md) · [README visual sources](docs/readme-visuals.md) |

The [complete documentation index](docs/README.md) contains APIs, migrations,
architecture records and troubleshooting references.

<!-- section:license -->
## Contributing and license

Read [CONTRIBUTING.md](CONTRIBUTING.md) before submitting changes. Keep the
three homepages, examples and generated diagrams synchronized; see
[README visual maintenance](docs/readme-visuals.md).

SupaCloud project-owned code is licensed under Apache License 2.0
(`Apache-2.0`). See [LICENSE](LICENSE) and [NOTICE](NOTICE). Third-party
components retain their own licenses.

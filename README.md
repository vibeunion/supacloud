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
| Build a typed business application with AI | [Application starter](docs/application-starter.md) | `@supacloud/app`, compiler, Elysia adapter, generated contracts and the local development loop. |
| Run one local-first or small backend | [SupaCloud Lite](packages/supacloud-lite/README.md) | Bun + PGlite, one project per process, with its own storage and recovery boundary. |
| Operate many isolated projects | [Platform operations](docs/platform-operations.md) | Pigsty, Management API, Web Console, project lifecycle, delivery and operator recovery. |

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

For a single-project local or small deployment:

```bash
bun add @supacloud/lite
bunx supacloud-lite start
```

Use the anonymous key with `@supabase/supabase-js`; never put a service-role key
in browser code. Lite state lives under `.supacloud-lite/`. Read its
[compatibility and recovery limits](packages/supacloud-lite/README.md) before
using it as a persistent service.

<!-- section:architecture -->
## Architecture

### From declarations to execution

![The application path moves from TypeScript declarations through static compilation to generated contracts and an Elysia host, while business services remain application-owned.](docs/assets/readme/build-runtime.en.svg)

`@supacloud/app` describes modules, providers, commands and route contracts.
`@supacloud/compiler` analyzes that graph and emits plain factories and
contracts. `@supacloud/elysia` binds compiled modules to an HTTP host. The host
still installs Elysia; this layer does not claim arbitrary-framework support or
business correctness from compilation.

### From request to isolated project storage

![Authorized storage requests resolve a trusted projectRef before routing to one project-owned S3 binding, with no automatic fallback between backends.](docs/assets/readme/project-storage.en.svg)

The full platform resolves storage only after authorization. A bound project
uses one S3-compatible backend with its own endpoint, credentials, physical
bucket and root prefix. An invalid or failing binding is an error, not a
fallback to global storage. Existing objects require the documented adoption
procedure and a quiesced cutover window.

<!-- section:compatibility -->
## Guarantees and evidence

| Boundary | Read this as |
| --- | --- |
| Repository vs release | A merge to `main` does not prove that a package or binary was published. |
| TypeScript framework | The exact Elysia and schema tuple is in [compatibility.json](packages/elysia/compatibility.json); dated acceptance is in [framework acceptance](docs/framework-acceptance.md). |
| Generated contracts | Upgrade compiler, TypeBox schemas, generated clients and adapters together, then run [contract migration checks](docs/route-contract-migration.md). |
| Supabase compatibility | Supported protocols and workflows are documented and tested; this is not a claim of complete Supabase Cloud parity. |
| Runtime guarantees | Memory tests do not prove PostgreSQL atomicity or a real S3 provider. Retries and preheating are mechanisms, not exactly-once or zero-latency guarantees. |

Before treating the full platform as production infrastructure, read the
[self-hosted stable baseline](docs/self-hosted-stable-baseline.md). Before
letting an AI agent change an application, read the
[Vibecoding golden paths](docs/vibecoding-golden-paths.md).

<!-- section:docs -->
## Documentation

| Area | Start with |
| --- | --- |
| AI-assisted application work | [Golden paths](docs/vibecoding-golden-paths.md) · [Application starter](docs/application-starter.md) · [Framework guide](docs/application-framework.md) |
| Platform operations | [Stable baseline](docs/self-hosted-stable-baseline.md) · [Operations](docs/platform-operations.md) · [CLI guide](docs/cli-guide.md) |
| Runtime choices | [SupaCloud Lite](packages/supacloud-lite/README.md) · [Edge Runtime](docs/edge-runtime-guide.md) · [Background functions](docs/background-functions.md) |
| Data and delivery | [Database governance](docs/database-governance.md) · [Project-scoped S3](docs/project-scoped-s3.md) · [Frontend hosting](docs/frontend-hosting.md) |
| Reliability and recovery | [Observability](docs/observability.en.md) · [Backups and PITR](docs/pigsty-backup-operations.md) · [Release evidence](docs/release-evidence.md) |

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

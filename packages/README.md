# SupaCloud TypeScript Workspace (`packages/*`)

This workspace implements SupaCloud's optional compile-time application engineering stack, zero-Elysia native `Bun.serve` HTTP/Worker host, zero-eval database & ZModel governance layer, Rust-first developer and operator CLI launchers (with built-in MCP servers), client SDKs, Web Console, and VS Code / LSP editor integration.

All 22 packages enforce strict TypeScript (`strict: true`, `noUncheckedIndexedAccess`, zero explicit `any` or `@ts-ignore` enforced by `scripts/check_platform_source.ts`), directional dependency boundaries (`scripts/check_workspace_boundaries.ts`), and ESM/AOT package export contracts (`.github/scripts/esm-package-sdk.mjs`).

## 1. Package Inventory (22 Packages)

### Application Framework, Static Compiler & Native Host
| Package | npm Name / Binaries | `.aot.ts` Exports | Role |
| --- | --- | --- | --- |
| `packages/app` | `@supacloud/app` | 13 | Angular-free decorators (`@Module`, `@Injectable`, `@Controller`, `@Command`, `@Query`, `@Job`, `@Schedule`, `@InfraResource`), static AOP/Fabric primitives (`defineStaticAspect`, `defineModuleFabric`), and platform DI tokens |
| `packages/compiler` | `@supacloud/compiler` (`supacloud-compiler`, `supacloud-content-mapper`) | — | Paired with `crates/app-compiler` (Rust Oxc AST engine): TS 7.1 `contentMapper` (`.zmodel`, `.linq`, `.logdef`, `.read.sql`, `.graphql`), static DI/Fabric verifier, `260` `SC1xxx`–`SC8xxx` diagnostics (`SC4255` B-tree index QuickFix + PGlite/PG `EXPLAIN` gate), monomorphic TypeBox `Code()` / `O(K)` response AOT codegen, two-mode `publishAot` (`false | true`, plus optional `"compatible"` CLI lint) & Stage-2 `derive-binary`, offline `aspects --html` & SARIF 2.1.0, OpenAPI/GraphQL/polyglot SDK emitter, `migrate` codemods, and stdio LSP |
| `packages/host` | `@supacloud/host` | 3 | Zero-Elysia native `Bun.serve` HTTP and Worker host (`bun-native`), `t.*` static HTTP coercion schemas, `createHttpPolicySuite`, `commandGovernance`, `production: true` startup readiness verification, and zero-Fiber Effect fast paths |
| `packages/delivery` | `@supacloud/delivery` | — | Canonical TypeScript delivery manifests, Release Saga v2 wire contracts (`supacloud.release-control.v2`), `ReleaseTargetAotCapability`, compatibility epochs (`compat_epoch >= 2`), archive readers, and deployment evidence schemas |
| `packages/testing` | `@supacloud/testing` | — | `createTestModule` DI overrides, `testRequest`/`testJson` HTTP helpers, `runAspectTestScenario` AOP snapshot runner, PGlite/PG18+ harnesses, and RLS matrix assertion helpers |

### Database Governance, Durable Commands & Workers
| Package | npm Name / Binaries | `.aot.ts` Exports | Role |
| --- | --- | --- | --- |
| `packages/contracts` | `@supacloud/contracts` | 3 | Canonical Effect error envelopes, correlation headers, and foundational runtime type contracts |
| `packages/commands` | `@supacloud/commands` | 2 | Four-state durable transactional `@Command` execution state machine, idempotency receipts, and `Object.is` return-identity invariant |
| `packages/approval` | `@supacloud/approval` | — | Declarative Maker-Checker approval state machines (`supacloud:approval`) integrated with durable commands |
| `packages/db` | `@supacloud/db` (`supacloud-db`, `supacloud-sql-impact`) | — | Zero-eval runtime Bun SQL pool (`createBunSqlHost`) & Kysely dialect (`./bun`, `./runtime`) physically split from lazy `libpg-query` SQL AST & RLS equivalence governance (`./governance`) |
| `packages/db-zenstack` | `@supacloud/db-zenstack` | — | Trusted-host `ZModelIR` adapter (`createZenStackDatabase`) binding ZenStack v3 models to `createBunSqlHost` without leaking ORM dependencies into feature slices or control-plane code |
| `packages/model-tooling` | `@supacloud/model-tooling` (`supacloud-model`) | — | Development/CI-only `db:generate`, `db:check`, and `db:pull` CLI for ZModel and `db/modules.ts` source contracts |
| `packages/worker` | `@supacloud/worker` | — | Project PGMQ durable job consumer, schedule runner, and worker lifecycle bindings |

### Edge Runtime, CLIs, Web Console, Client SDKs & Editor Tooling
| Package | npm Name / Binaries | `.aot.ts` Exports | Role |
| --- | --- | --- | --- |
| `packages/edge-runtime` | `@supacloud/edge-runtime` | — | Bounded Bun Worker Thread Pool (`:9005`) executing zero-eval Edge Function bundles with `compat_epoch >= 2` & `/proc/self/fd` attestation |
| `packages/function-adapter` | `@supacloud/function-adapter` | — | Web Standard `Request`/`Response` and module-backed Edge Function host adapters |
| `packages/cli` | `@supacloud/cli` (`supacloud`) | — | Rust-by-default project developer & AI agent CLI launcher delegating `app *` & Edge bundling to project `@supacloud/compiler` |
| `packages/admin` | `@supacloud/admin` (`supacloud-admin`) | — | Rust-by-default platform operator CLI launcher for tenant bootstrap, Pingap gateway routes, encrypted hot settings, backups, upgrades, and break-glass SSH |
| `packages/supacloud` | `supacloud` (`supacloudctl`) | — | Unified Rust-by-default workstation CLI dispatcher forwarding `supacloudctl cli ...` and `supacloudctl admin ...` |
| `packages/supacloud-js` | `@supacloud/js` | — | Platform SDK over `@supabase/supabase-js` for async tasks (`/ws/tasks`), private cache/locks, signed PDF/media URLs, and OpenXML helpers |
| `packages/query` | `@supacloud/query` | — | TanStack Query v5 cache-tag & Realtime invalidation bindings for generated SupaCloud procedure clients |
| `packages/app-svelte` | `@supacloud/app-svelte` | — | Svelte 5 runes, reactive query/command stores, and SVAdmin zero-`any` data-provider adapters |
| `packages/web-console` | `web-console` | — | Self-hosted multi-project control-plane UI built on Svelte 5, Tailwind CSS v4, and `@svadmin/*` |
| `packages/vscode-extension` | `supacloud-vscode` | — | VS Code / Cursor / OpenVSX client wrapping `supacloud-compiler lsp` (live `SC` diagnostics, Fabric provenance hover/inlay hints, and `divorce` code actions) |

## 2. Why `@supacloud/*` vs. NestJS, AdonisJS, Elysia & Fastify

| Engineering Dimension | SupaCloud (`@supacloud/app` + `compiler` + `host` + `db`) | NestJS 12 / AdonisJS v6 | Elysia 2 / Fastify 5 |
| --- | --- | --- | --- |
| **DI & Cross-Cutting AOP** | Zero-container monomorphic factories & 8-tier Metalama Fabrics unrolled at build time (`SC1001`–`SC2015`, `SC4051`) | Runtime `reflect-metadata` / IoC lookups, dynamic Interceptor/Middleware chains | No modular DI container or architectural layer ratchets |
| **Validation & Zero-Eval Native AOT** | Static TypeBox `Code()` validators + `O(K)` single-pass trusted-JSON serializers; 100% zero-eval & Stage-2 Native AOT ready | Reflection (`class-validator`) or Node-bound VineJS without single-binary Native AOT | Runtime `new Function` in Elysia `TypeCompiler` and Fastify `ajv` / `fast-json-stringify` fails closed under strict zero-eval |
| **Domain Language Extensions** | Zero-disk TS 7.1 `contentMapper` + Rust Oxc direct imports for `.zmodel`, `.linq` (`groupBy`/`having`/keyset cursors), `.logdef`, `.read.sql`, & `.graphql` | Standard `.ts` only (external disk-writing CLI codegen required) | Standard `.ts` / `.js` only |
| **PostgreSQL RLS, Index & Command Gates** | ZModel -> PG 19 `FORCE RLS` (`SC4235`), `SC4255` B-tree index QuickFix + PGlite `EXPLAIN` plan gate, single-RTT `@Command` CTE ledgers | External or runtime ActiveRecord ORMs with zero compile-time RLS or B-tree index proofs | Userland DB glue; HTTP transport layer only |

See [SupaCloud vs. NestJS, AdonisJS, Elysia & Fastify](../docs/framework-comparison.md) for the complete 10-dimension comparison and Cloud CI PostgreSQL 18 + ES256 (`db-auth`) results.

## 3. Verification & Governance Gates

Run focused package tests and repository-wide boundary checks from the repository root (`bun@1.5.0`):

```bash
bun run check:boundaries
bun run check:strict-governance
bun run check:platform-source
bun run check:esm
bun scripts/check_diagnostic_docs.ts
```

See [docs/application-framework.md](../docs/application-framework.md), [docs/architecture/tiered-aot-governance.md](../docs/architecture/tiered-aot-governance.md), and [docs/cli-guide.md](../docs/cli-guide.md).

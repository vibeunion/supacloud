# SupaCloud TypeScript Workspace (`packages/*`)

This workspace implements SupaCloud's optional compile-time application engineering stack, zero-Elysia native `Bun.serve` HTTP/Worker host, zero-eval database & ZModel governance layer, Rust-first developer and operator CLI launchers (with built-in MCP servers), client SDKs, Web Console, and VS Code / LSP editor integration.

All 22 packages enforce strict TypeScript (`strict: true`, `noUncheckedIndexedAccess`, zero explicit `any` or `@ts-ignore` enforced by `scripts/check_platform_source.ts`), directional dependency boundaries (`scripts/check_workspace_boundaries.ts`), and ESM/AOT package export contracts (`.github/scripts/esm-package-sdk.mjs`).

## 1. Package Inventory (22 Packages)

### Application Framework, Static Compiler & Native Host
| Package | npm Name / Binaries | `.aot.ts` Exports | Role |
| --- | --- | --- | --- |
| `packages/app` | `@supacloud/app` | 13 | Angular-free decorators (`@Module`, `@Injectable`, `@Controller`, `@Command`, `@Query`, `@Job`, `@Schedule`, `@InfraResource`), static AOP/Fabric primitives (`defineStaticAspect`, `defineModuleFabric`), and platform DI tokens |
| `packages/compiler` | `@supacloud/compiler` (`supacloud-compiler`, `supacloud-content-mapper`) | — | Static AST dependency/Fabric verifier, `239` `SC1xxx`–`SC8xxx` diagnostics, monomorphic TypeBox/SQL AOT codegen, 3-step `publishAot` & Stage-1 `bundle/index.aot.ts` bundler, Stage-2 `derive-binary` (with `--pgo-auto`) & `explain-aot` analyzer, `doctor --production`, OpenAPI/GraphQL/polyglot SDK emitter, `migrate` codemods, and stdio LSP |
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

## 2. Verification & Governance Gates

Run focused package tests and repository-wide boundary checks from the repository root (`bun@1.5.0`):

```bash
bun run check:boundaries
bun run check:strict-governance
bun run check:platform-source
bun run check:esm
bun scripts/check_diagnostic_docs.ts
```

See [docs/application-framework.md](../docs/application-framework.md), [docs/architecture/tiered-aot-governance.md](../docs/architecture/tiered-aot-governance.md), and [docs/cli-guide.md](../docs/cli-guide.md).

# SupaCloud development rules

## Start here

- Feature workflow: [application-framework.md](docs/application-framework.md). Static DI/AOP: [static-aop.md](docs/architecture/static-aop.md). Metalama & AOT: [metalama-alignment.md](docs/architecture/metalama-alignment.md), [tiered-aot-governance.md](docs/architecture/tiered-aot-governance.md). ZenStack: [zenstack-upgrade.md](docs/architecture/zenstack-upgrade.md).
- Operator baseline: [self-hosted-stable-baseline.md](docs/self-hosted-stable-baseline.md), [environment-reference.md](docs/environment-reference.md). Merging ≠ deploy (合码≠上线); `docker/self-host` ≠ multi-project Pigsty; claim Gates 2–4 and HA only after a dated real-host pass.
- Check linked implementations before extending boundaries. Proposals do not drive provisioning, starters, or control-plane behavior.

## Scope and empirical verification

- Preserve unrelated dirty/untracked files in shared checkouts. Change only the requested feature, its contracts, generated artifacts, docs, and regression tests; no repo-wide refactors or formatting sweeps.
- Daily tasks run **one directly relevant test file** plus `git diff --check` and only focused checks required by changed contracts; never full suites, `test:standalone`, or `verify:standalone` by default.
- Doc-only edits verify source/link parity and `git diff --check` without prose-restating tests.
- Report local verification, push, merge, publication, migration, and deployment separately; compile/plan output is not runtime or deployment evidence.

## Mechanically enforced invariants

Extend the enforcing check instead of repeating these in prose:

| Invariant | Enforced by |
| --- | --- |
| No explicit `any` or `@ts-ignore` / `@ts-nocheck` | [check_platform_source.ts](scripts/check_platform_source.ts), `SC4233` |
| Strict TS, Effect `4.2.1`, and starter governance defaults | [check_strict_governance.ts](scripts/check_strict_governance.ts) |
| Two-mode `publishAot` (`false` | `true`, plus optional local CLI `"compatible"` / `explain-aot` migration lint), zero-eval bundles, `SC4108`, `SC4253`, `SC4254`, and AOT ratchets (`SC4230`/`SC4235`) | [zero-eval-bundle.ts](packages/compiler/src/zero-eval-bundle.ts), [aot-compat-lint.ts](packages/compiler/src/aot-compat-lint.ts), [tiered-aot-governance.md](docs/architecture/tiered-aot-governance.md) |
| Package/crate directions, feature isolation, `@Command` guards, client RLS/PII, Metalama Fabrics (`SC4010`–`SC4011`, `SC4034`–`SC4037`, `SC4230`) | [check_workspace_boundaries.ts](scripts/check_workspace_boundaries.ts), `SC40xx`–`SC43xx` |
| `@supacloud/app` subpaths (Angular-free root/`./core`/`./http`; runtime in `./runtime`) & 21 `.aot.ts` `"aot"` exports | [check_workspace_boundaries.ts](scripts/check_workspace_boundaries.ts), [esm-package-sdk.mjs](.github/scripts/esm-package-sdk.mjs) |
| ZenStack/Kysely isolated in `@supacloud/db-zenstack` (absent from catalog/RLS/control plane) | [check_workspace_boundaries.ts](scripts/check_workspace_boundaries.ts), [control-plane-dependencies.test.ts](packages/db/src/control-plane-dependencies.test.ts) |
| Separate ledgers: bootstrap `supacloud_commands.receipts` ([commands-public.sql](crates/meta-db/sql/sql-modules/commands-public.sql)) vs app `execution_receipts` / `execution_audit` ([command-schema.ts](packages/db/src/command-schema.ts)) | [check_workspace_boundaries.ts](scripts/check_workspace_boundaries.ts) |

## Architecture and operational judgment calls

- **Static DI & AOP freeze (Metalama-first):** Use Metalama as the primary compile-time reference for Fabrics, static weaving, eligibility, and ordering, with Micronaut (direct AOT factories), NestJS (Module/Provider/Controller), and Angular (constructor tokens, modifiers, `T | null` optional, lifecycle). Keep feature providers private unless exported; keep request/job providers in their owning feature. No runtime pointcuts, reflection containers, method-body rewriting, or new Angular surface (`@angular/core` stays a pack-time external).
- **Monomorphic codegen & Metalama Fabrics:** Native AOT (`--aot`) and FTL JIT (`--bytecode`) require monomorphic static TS codegen: TypeBox/HTTP validators and decoders (`route-schema-aot.ts`, `typebox-aot.ts`), single-pass JSON serializers (`response-serializer-aot.ts`), static SQL row mappers, DI factories (`generate.ts`), and PII path-trie redactors (`pii-codegen.ts`) without megamorphic interpreters or `delete obj.prop` (`SC4254`). AOP uses fixed `aspectPipeline` descriptors via `defineStaticAspect`, `defineBoundaryAdvice`, `defineStaticAspectFactory` (`SC4010`/`SC4011`), `defineInjectableAspect`, project `fabrics`, and `defineModuleFabric` (`SC4034`–`SC4037`, `SC4230`, `SC4253`, `SC4254`), tested with `runAspectTestScenario`.
- **Data lanes & single ledger:** Organize by feature (TypeBox contracts, ZModel schema/policies, plain TS domain rules). Command is the write boundary of the compiler lane only (identity-bound read facade for reads; durable Command `transaction.db` for writes). Postrust and `@supabase/supabase-js` serve ordinary reads and low-risk CRUD under PostgreSQL RLS (ZenStack policies do not protect Postrust/RPC). Keep one Database Contract and one append-only migration ledger; never rewrite applied migrations or add a second ORM/migrator.
- **Trusted hosts, aspects & Effect:** Narrow `trustedHosts` verify identity and bind DB/stores; never expose raw clients, identity setters, nested transactions, or policy controls. Ship sync model-command routes, trusted identity, and command adapters in one target ([DELIVERY.md](packages/compiler/DELIVERY.md#synchronous-application-profiles)). `defineOperationAspect` returns immutable continuation results without opening transactions, ledgers, or write retries. Effect owns execution composition/typed failures. Commit generated artifacts with sources; never weaken checks to compile.
- **Scaffolds & control plane:** Default `app init` (`minimal`) scaffolds `@supacloud/app/core`, `@supacloud/compiler`, `@supacloud/host` (`bun-native`), Effect, and `@supabase/supabase-js` without Angular; `client`, `command`, `model-command`, `fullstack`, and `enterprise-vibecoding` stay explicit templates. Control-plane provision never compiles apps or imports `@supacloud/app`; isolation stays one database per project (`supa_<ref>`) plus one FerrisKey OIDC realm (`/realms/{project_ref}`).
- **Realtime & cluster roles:** `wss://<project-api-host>/realtime/v1/websocket` proxies to Rust Realtime (`REALTIME_ADMIN_URL`, default `:4000`, pure-Rust `pgoutput` v1 `CopyBoth` streaming + `Shapes` + `yrs` CRDT; legacy `container` Elixir rollback and `wal2json` are retired; no LISTEN/NOTIFY failover; see [edge-runtime-guide.md](docs/edge-runtime-guide.md)). Never rename cluster LOGIN roles `supabase_auth_admin` / `supabase_admin` or rewrite Pigsty-owned `pg_hba.conf`; enforce tenant pairing via `ensure_pigsty_tenant_hba_rule` (`samerole` + reject) plus `CONNECT` grants.

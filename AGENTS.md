# SupaCloud development rules

## Start here

- Feature workflow: [feature-development.md](docs/feature-development.md). Static DI/AOP: [static-aop.md](docs/architecture/static-aop.md). ZenStack adoption: [zenstack-upgrade.md](docs/architecture/zenstack-upgrade.md).
- Operator baseline: [self-hosted-stable-baseline.md](docs/self-hosted-stable-baseline.md). Merging ≠ deploy (合码≠上线); `docker/self-host` ≠ multi-project Pigsty; claim Gates 2–4 and HA only after a dated real-host pass.
- Check linked implementations before extending boundaries. Proposals ([encore-alignment-roadmap.md](docs/encore-alignment-roadmap.md)) do not drive provisioning, starters, or control-plane behavior.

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
| AOT (`--aot`) / JSC FTL JIT (`--bytecode`) zero-eval static bundles | [zero-eval-bundle.ts](packages/compiler/src/zero-eval-bundle.ts) (`verifyZeroEval`) |
| Package/crate directions, feature isolation, `@Command` guards, client RLS/PII, Metalama Fabrics (`SC4010`–`SC4011`, `SC4034`–`SC4037`, `SC4230`) | [check_workspace_boundaries.ts](scripts/check_workspace_boundaries.ts), `SC40xx`–`SC43xx` |
| `@supacloud/app` subpaths (Angular-free root/`./core`/`./http`; runtime in `./runtime`; no `createApplication.injector`) | [check_workspace_boundaries.ts](scripts/check_workspace_boundaries.ts), [core-boundary.test.ts](packages/app/src/core-boundary.test.ts) |
| ZenStack/Kysely isolated in `@supacloud/db-zenstack` (absent from catalog/RLS/control plane) | [check_workspace_boundaries.ts](scripts/check_workspace_boundaries.ts), [control-plane-dependencies.test.ts](packages/db/src/control-plane-dependencies.test.ts) |
| Separate ledgers: bootstrap `supacloud_commands.receipts` ([commands-public.sql](crates/meta-db/sql/sql-modules/commands-public.sql)) vs app `execution_receipts` / `execution_audit` ([command-schema.ts](packages/db/src/command-schema.ts)) | [check_workspace_boundaries.ts](scripts/check_workspace_boundaries.ts) |

## Architecture and operational judgment calls

- **Static DI & AOP freeze:** Follow Micronaut (compile-time AOP/DI), NestJS (Module/Provider/Controller), and Angular (constructor tokens, parameter modifiers, `T | null` optional, lifecycle). Keep feature providers private unless exported; keep request/job providers in their owning feature and share ports across features. Do not add runtime pointcuts, reflection containers, arbitrary method-body rewriting, or new Angular surface (`@angular/core` stays a pack-time external).
- **Monomorphic codegen & Metalama Fabrics:** AOT and FTL JIT still require monomorphic static TS codegen: TypeBox/HTTP validators and decoders (`route-schema-aot.ts`), single-pass JSON serializers (`response-serializer-aot.ts`), static DI factories and positional invokers (`generate.ts`), PII path-trie redactors (`pii-codegen.ts`), and typed RPC/SQL contracts must emit static TS rather than megamorphic runtime interpreters. Cross-cutting AOP uses fixed `aspectPipeline` descriptors (never `*.woven.ts` method-body rewrites or proxies) via `defineStaticAspect`, `defineBoundaryAdvice`, `defineStaticAspectFactory` (static JSON literals only; `SC4010`/`SC4011`), `defineInjectableAspect`, project `fabrics` in `supacloud.config.ts`, and `@Module({ fabric: defineModuleFabric({ importers, verify, weave }) })` (`SC4034`–`SC4037`, `SC4230`), tested with `runAspectTestScenario` and `formatAspectTestSnapshot`.
- **Data lanes & single ledger:** Organize by feature (TypeBox contracts, ZModel schema/policies, plain TS domain rules). Command is the write boundary of the compiler lane only (identity-bound read facade for reads; durable Command `transaction.db` for writes; shared governed entry across HTTP, workers, CLI). Postrust and `@supabase/supabase-js` remain first-class for ordinary reads and low-risk CRUD under role contracts and PostgreSQL RLS (ZenStack policies do not protect Postrust/RPC). Keep one PostgreSQL Database Contract and one append-only migration ledger; never rewrite applied migrations or add a second ORM/migrator.
- **Trusted hosts, aspects & Effect:** Narrow `trustedHosts` verify identity and bind DB/stores; never expose raw clients, identity setters, nested transactions, or policy controls. Ship sync model-command routes, trusted identity, and command adapters in one target ([DELIVERY.md](packages/compiler/DELIVERY.md#synchronous-application-profiles)); existing Functions use request-scoped DB bindings instead of forwarding to a separate command service. Use `defineOperationAspect` returning immutable continuation results and preserving failures; aspects never open transactions, ledgers, or write retries. Effect owns execution composition/typed failures (interpreted in framework adapter). Commit generated artifacts with sources; never weaken checks to compile.
- **Scaffolds & control plane:** Default `app init` (`minimal`, alias `app`) scaffolds `@supacloud/app/core`, `@supacloud/compiler`, `@supacloud/host` (`@supacloud/elysia` compat), Effect, and `@supabase/supabase-js` without Angular; `client`, `command`, and `model-command` stay explicit templates. Control-plane provision never compiles apps, interprets Effect, or imports `@supacloud/app`; isolation stays one database per project (`supa_<ref>`).
- **Realtime & cluster roles:** `wss://<project-api-host>/realtime/v1/websocket` proxies to the Rust Realtime service (`REALTIME_ADMIN_URL`, default `:4000`; `SUPACLOUD_REALTIME_ENGINE=container` is explicit Elixir rollback only; upstream close closes client, no LISTEN/NOTIFY failover; see [edge-runtime-guide.md](docs/edge-runtime-guide.md)). Never rename or scope-reduce cluster LOGIN roles `supabase_auth_admin` / `supabase_admin` (GoTrue/Realtime requirement; cluster-login audit is not isolation) or rewrite Pigsty-owned `pg_hba.conf`; enforce tenant pairing via `ensure_pigsty_tenant_hba_rule` (`samerole` + reject) plus `CONNECT` grants.

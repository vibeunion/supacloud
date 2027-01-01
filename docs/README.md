# SupaCloud Documentation Hub

[English](./README.md) | [简体中文](./README.zh-CN.md)

Authoritative documentation for the SupaCloud self-hosted multi-project platform (`crates/*`), optional static application engineering stack (`packages/*`), and single-file Standalone runtime (`crates/standalone`). Every manual in `docs/` and `docs/architecture/` is available in both English (`*.md`) and Simplified Chinese (`*.zh-CN.md`).

## 1. Product Overview & Positioning

- [Project Introduction](./project-introduction.md) — End-to-end architecture overview across all 30 pure-Rust crates and 22 TypeScript packages, core workflows, deployment shapes, and explicit non-goals ([简体中文](./project-introduction.zh-CN.md))
- [Self-Hosted Stable Baseline](./self-hosted-stable-baseline.md) — Primary supported profile (Ubuntu 24.04 LTS `amd64`, Pigsty `v4.7.0` / PostgreSQL 19), four acceptance gates, evidence states, and security isolation checklist ([简体中文](./self-hosted-stable-baseline.zh-CN.md))
- [SupaCloud vs. Supabase & Mainstream BaaS Competitors](./supacloud-vs-supabase.md) — Operational, multi-tenant isolation, zero-middleware, release orchestration, and air-gap comparison across SupaCloud (Full Platform & Standalone), Supabase (Cloud & Self-Hosted), Appwrite, PocketBase, and Convex / Firebase ([简体中文](./supacloud-vs-supabase.zh-CN.md))
- [SupaCloud vs. NestJS, AdonisJS, Elysia & Fastify Architecture Comparison](./framework-comparison.md) — 10-dimension mechanism comparison across zero-container static DI, 8-tier Metalama Fabrics, zero-eval Native AOT, `.linq`/`.logdef` language extensions, `SC4255` B-tree index & `EXPLAIN` gates, and selection boundaries ([简体中文](./framework-comparison.zh-CN.md))
- [Supabase Zero-Downtime Migration & Native WeChat Upgrade Guide](./supabase-migration.md) — Two-phase migration runbook preserving `JWT_SECRET`, cross-`ref` legacy keys (`legacy_jwt_ref`), `auth.users` UUIDs, `/rest/v1/rpc/*`, and `1883` MQTT hardware in Phase 1, followed by dual-track cutover to pure-Rust `/auth/v1/wechat/*` and `sb_publishable_*` keys in Phase 2 ([简体中文](./supabase-migration.zh-CN.md))
- [Migrating Legacy PHP Users to SupaCloud Auth (FerrisKey OIDC)](./legacy-php-auth-migration.md) — Offline bcrypt user-export planner for FerrisKey OIDC: UUIDv5 legacy-ID mapping, `migrate-ferriskey` request / `ferris-ctl` CSV artifacts, reset-required classification, and BFF/OIDC boundary rules without a parallel PHP auth store ([简体中文](./legacy-php-auth-migration.zh-CN.md))

## 2. Platform Architecture & Compile-Time Specifications

- [Rust Workspace Reference (`crates/*`)](../crates/README.md) — Inventory of all 30 pure-Rust crates (including `crates/app-compiler` Oxc AST engine), `supacloud-platformd` multicall personalities, static musl build invariants, and focused Cargo test commands
- [TypeScript Workspace Reference (`packages/*`)](../packages/README.md) — Inventory of all 22 TypeScript packages, layer-dependency rules, retired package replacements, and package-level verification commands
- [Multi-Tenant Control & Data Plane Architecture](./architecture-multi-tenant.md) — `platformd` / `control-bff`, `opsd` (`:9110`), `data-gateway` (`:9112`), `worker-supervisor` (`:9114`), Rust AI & JIT Gateways, Pingap Edge Gateway Admin API, per-project Postrust (`:310x`) & GoTrue (`:410x`), `enc:v2:` secret envelopes, and `pg_hba.conf` `samerole` isolation ([简体中文](./architecture-multi-tenant.zh-CN.md))
- [Rust Autonomous Operations & Release Saga (`supacloud.release-control.v2`)](./rust-ops-cutover.md) — Unified Release Saga state machine, 3-Tier Postrust Schema Reload Gate, reverse-topological Auto-CAS Rollback, static musl CI delivery, and planned-downtime cutover runbook ([简体中文](./rust-ops-cutover.zh-CN.md))
- [Static DI, Two-Layer AOT Codegen & Boundary AOP](./architecture/static-aop.md) — Frozen runtime execution contract, Angular-style static constructor DI semantics, monomorphic AOT codegen rules, and single durable Command boundary ([简体中文](./architecture/static-aop.zh-CN.md))
- [Two-Mode AOT Governance & Stage-2 Binary Derivation](./architecture/tiered-aot-governance.md) — Compatible JSC bytecode plus type-preserving Native AOT (`bundle/index.aot.ts` required), `derive-binary --tier` (`compatible` | `aot-compatible` | `native-aot`, `--pgo-auto`), and `opsd` Stage-2 node-local derivation sandbox ([简体中文](./architecture/tiered-aot-governance.zh-CN.md))
- [Compile-Time Metalama Fabrics & Ceiling Governance](./architecture/metalama-alignment.md) — Project/Module/Transitive/Controller Fabrics, 8-tier specificity cascade, DI-backed built-in aspects, schema-grounded contracts, mechanized falsification, ADE preview/`divorce`, and the 5 hard architectural ceiling proofs ([简体中文](./architecture/metalama-alignment.zh-CN.md))
- [PostgreSQL Database Contract & Two-Ledger Boundary](./architecture/database-contract.md) — Backend-neutral Database Contract, four data-access lanes (`model-command`, `postrust-read`, `governed-sql`, `legacy-rpc`), and separation of platform vs. application command ledgers ([简体中文](./architecture/database-contract.zh-CN.md))
- [ZenStack v3 ZModel & Bun SQL Adapter](./architecture/zenstack-upgrade.md) — `@supacloud/db-zenstack` architecture, schema-bound `($N::text)::jsonb` parameter normalization, identity-bound read/transaction facades, `pg_proc`-verified SQL function bridges, and ZModel policy-to-RLS projection ([简体中文](./architecture/zenstack-upgrade.zh-CN.md))
- [Read-Only GraphQL Data Catalog Boundary](./architecture/graphql-mutation-boundary.md) — Read-only Postrust GraphQL surface policy (`GRAPHQL_SURFACE_POLICY`) and durable write routing ([简体中文](./architecture/graphql-mutation-boundary.zh-CN.md))

## 3. Installation, Deployment Profiles, Environment & Day-2 Operations

- [Deployment Profiles](./deployment-profiles.md) — Choosing among `pigsty` (multi-project production target), `podman` (single-node default), `solo`, `standalone` (`SCR1` single binary), and external cluster handoff ([简体中文](./deployment-profiles.zh-CN.md))
- [Podman Single-Node Boundary & Cluster Handoff](./podman-cluster-migration.md) — Quadlet/systemd operational scope and migration path to external PostgreSQL/S3 clusters ([简体中文](./podman-cluster-migration.zh-CN.md))
- [Offline Air-Gap Delivery](./offline-airgap-delivery.md) — Ed25519-signed Linux `amd64`/`arm64` `.run` and `.tar.xz` bundles, offline signature verification, air-gapped installation, upgrades, and rollback ([简体中文](./offline-airgap-delivery.zh-CN.md))
- [Platform Installation & Operations](./platform-operations.md) — Verified bootstrap, four-plane SSH-free Day-2 governance, transient-systemd upgrade transactions, backup/PITR operations, and recovery boundaries ([简体中文](./platform-operations.zh-CN.md))
- [Environment, Configuration Files & Runtime Flags Reference](./environment-reference.md) — Complete reference across `config.env` / `/etc/supabase/install.env`, Rust daemon flags, explicit `.env.supacloud.<name>` / `supacloud.json` resolution, per-project secrets (`enc:v2:`), and client `envSchema` ([简体中文](./environment-reference.zh-CN.md))
- [PostgreSQL 19 & Pigsty v4.7 Upgrade Runbook](./postgres-major-upgrade.md) — Pigsty `v4.7.0` / PostgreSQL 19 baseline pin, preflight checks, major-version `18 -> 19` upgrade drill, and rollback rules ([简体中文](./postgres-major-upgrade.zh-CN.md))
- [Postrust v6.0.0 Runtime Pin & Lifecycle](./postrust-v6.0.0-adoption.md) — Patched Postrust `v6.0.0` layer (`docs/patches/`), component pause/resume/reload lifecycle, OpenAPI schema convergence, and REST compatibility notes ([简体中文](./postrust-v6.0.0-adoption.zh-CN.md))
- [Observability, VictoriaLogs & Prometheus Metrics](./observability.md) — VictoriaLogs persistence, Prometheus scrape endpoints, SSE log tailing, and external log drains ([简体中文](./observability.zh-CN.md))
- [SLO Alert Runbooks & Request/Task Tracing](./request-task-tracing.md) — Incident triage runbooks for all 10 `supacloud-slo.rules.yml` alerts, emergency 3-command stop-bleeding procedures, and W3C correlation tracing ([简体中文](./request-task-tracing.zh-CN.md))
- [Configuration & Operations Directory Guides](./supacloud.yml.example) — Reference platform configuration, [Project Bootstrap Example](./project-bootstrap.yml.example), [Host Assets (`infra/`)](../infra/README.md), [Monitoring & systemd Templates (`infrastructure/`)](../infrastructure/README.md), [Build & Gate Scripts (`scripts/`)](../scripts/README.md), and [Companion Tools (`tools/`)](../tools/README.md)

## 4. CLI, Delivery, Runtime & Durable Workflows

- [Unified CLI & MCP Reference](./cli-guide.md) — Rust-by-default `supacloud`, `supacloud-admin`, and `supacloudctl`, `supacloud-standalone`, `supacloud-compiler` (33 subcommands), atomic `edge_functions deploy_manifest --atomic`, and local/remote MCP servers ([简体中文](./cli-guide.zh-CN.md))
- [Frontend Static & SSR Hosting (SupaCloud Pages)](./frontend-hosting.md) — Immutable archive digests, CAS activation, custom domains, Pingap `file_server` precompressed/sidecar delivery, `/_supacloud/runtime-config.json`, `supacloudVitePlugin`, and GitHub Webhook CI/CD ([简体中文](./frontend-hosting.zh-CN.md))
- [Edge Runtime, Background Functions, Schedules & Realtime](./edge-runtime-guide.md) — Bun Worker Thread Pool (`compat_epoch >= 2`), `/proc/self/fd` attested activations, `600 MiB` multi-file function bundles, `worker-supervisor` async tasks/DLQ, cron/one-shot schedules, PGMQ queues, outbound webhooks, and Rust Realtime gateway ([简体中文](./edge-runtime-guide.zh-CN.md))
- [Durable Commands, State Machines & Approval Workflows](./approval-durable.md) — `@supacloud/commands`, `@supacloud/approval`, ZModel `supacloud:transitions` / `supacloud:approval`, Maker-Checker workflows, and single execution-owner rules ([简体中文](./approval-durable.zh-CN.md) · [Outbox SQL Example](./examples/outbox/README.md))

## 5. Application Engineering, Vibecoding & Database Governance

- [Application Framework & Native Host Guide](./application-framework.md) — `crates/app-compiler` (Rust Oxc data-plane), `@supacloud/app`, `@supacloud/compiler` (TS 7.1 `contentMapper` `.linq`/`.logdef`), `@supacloud/host` (`Bun.serve`), `production: true` startup gate, Effect error contracts, 3-tier AOT profiles, and `@supacloud/testing` ([简体中文](./application-framework.zh-CN.md))
- [Vibecoding Golden Paths & Agent Workflow](./vibecoding-golden-paths.md) — `< 4 KB` `.supacloud/ai-digest.md`, `app context` / `verify --changed` / `doctor` / `fix` / `explain`, ZModel full-stack codegen, and per-worktree Standalone agent loops ([简体中文](./vibecoding-golden-paths.zh-CN.md))
- [Database Governance, ZModel RLS & Environment Promotion](./database-governance.md) — `@supacloud/db` runtime/governance split, declarative `db/modules.ts`, `FORCE ROW LEVEL SECURITY`, `SC4255` B-tree composite-index QuickFix & PGlite/PG `EXPLAIN` plan gate, and migration promotion ([简体中文](./database-governance.zh-CN.md))
- [Compatibility, Deprecation & Auto-Retirement Policy](./compatibility-and-deprecation-policy.md) — Layer-specific retirement rules, physically retired `SC9001`–`SC9009` shims and permanent `supacloud-compiler migrate --write` codemods, Edge Runtime `compat_epoch >= 2` window, `enc:v2:` secret migration, and zero-usage gateway switches ([简体中文](./compatibility-and-deprecation-policy.zh-CN.md))
- [Compiler Diagnostic Codes (`SC1xxx`–`SC8xxx`)](./errors/README.md) — Complete generated reference of all 240 active compiler, governance, database, and type-safety diagnostics with failing counterexamples and fixes

## 6. Security, Private Cache, Media & Client SDKs

- [Authentication, OAuth 2.1 / OIDC, China Auth & ReBAC v1.2](./authorization-boundary.md) — GoTrue `v2.200.0`, Local vs. SupAuth asymmetric JWKS shared auth, project OAuth 2.1/OIDC server, WeChat/Alipay/DingTalk & Tencent SMS, collaborator RBAC, and compile-time ReBAC v1.2 (`SC4040`–`SC4043`) ([简体中文](./authorization-boundary.zh-CN.md))
- [Private Cache & Rate-Limit Data Plane (`pgredis`)](./pgredis-runtime.md) — Consolidated `supacloud-data-gateway` zero-copy L1 cache, PostgreSQL `LISTEN/NOTIFY` coherency, 4 rate-limit algorithms, and capability-scoped worker/console access ([简体中文](./pgredis-runtime.zh-CN.md))
- [Storage, Project-Scoped S3 & Pure-Rust Candle Media Service](./image-service-imgproxy-compatibility.md) — Project-scoped S3 bindings, TUS resumable uploads, vector buckets, imgproxy URL protocol, pure-Rust `candle` safetensors vision models, and optional `pdfium` / Office document conversion ([简体中文](./image-service-imgproxy-compatibility.zh-CN.md))
- [Client & Frontend SDKs (`@supacloud/js`, `@supacloud/query`, `@supacloud/app-svelte`)](./supacloud-js.md) — Platform SDK over `@supabase/supabase-js`, generated typed procedure clients, TanStack Query tag & Realtime invalidation, Svelte 5 integration, and SVAdmin wiring ([简体中文](./supacloud-js.zh-CN.md))

## 7. Benchmarks & Documentation Maintenance

- [Framework Performance Benchmark Methodology](./framework-performance-benchmark.md) — Cloud CI 4-vCPU runner design, Hono 5 / Elysia 2 / Gin / Fastify / NestJS contract parity, and dual load-driver reproduction ([简体中文](./framework-performance-benchmark.zh-CN.md))
- [README Visuals & Diagram Maintenance](./readme-visuals.md) — Maintaining `docs/assets/readme/labels.json`, deterministic SVG generation, and `check-readme-docs.mjs` ([简体中文](./readme-visuals.zh-CN.md))
- [Translation Policy](./translation-policy.md) — Synchronization rules across English, Simplified Chinese, and Spanish entrypoints ([简体中文](./translation-policy.zh-CN.md))

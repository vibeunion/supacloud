# SupaCloud Documentation Hub

[English](./README.md) | [简体中文](./README.zh-CN.md)

Authoritative documentation for the SupaCloud self-hosted multi-project platform (`crates/*`), optional static application engineering stack (`packages/*`), and single-file Standalone runtime (`crates/standalone`).

## 1. Product Overview & Positioning

- [Project Introduction](./project-introduction.md) — End-to-end architecture overview across all 29 Rust crates and 22 TypeScript packages, core workflows, deployment shapes, and explicit non-goals
- [Self-Hosted Stable Baseline](./self-hosted-stable-baseline.md) — Primary supported profile (Ubuntu 24.04 LTS `amd64`, Pigsty `v4.7.0` / PostgreSQL 19), four acceptance gates, evidence states, and security isolation checklist ([简体中文](./self-hosted-stable-baseline.zh-CN.md))
- [SupaCloud vs Supabase](./supacloud-vs-supabase.md) — Capability and operational boundary comparison across SupaCloud Full Platform, SupaCloud Standalone, Supabase Cloud, and official self-hosted Supabase

## 2. Platform Architecture & Compile-Time Specifications

- [Rust Workspace Reference (`crates/*`)](../crates/README.md) — Inventory of all 29 pure-Rust crates, `supacloud-platformd` multicall personalities, static musl build invariants, and focused Cargo test commands
- [Multi-Tenant Control & Data Plane Architecture](./architecture-multi-tenant.md) — `platformd` / `control-bff`, `opsd` (`:9110`), `data-gateway` (`:9112`), `worker-supervisor` (`:9114`), Rust AI & JIT Gateways, Pingap Edge Gateway Admin API, per-project Postrust (`:310x`) & GoTrue (`:410x`), and `pg_hba.conf` `samerole` isolation
- [Rust Autonomous Operations & Release Saga (`supacloud.release-control.v2`)](./rust-ops-cutover.md) — Unified Release Saga state machine, 3-Tier Postrust Schema Reload Gate, reverse-topological Auto-CAS Rollback, static musl CI delivery, and planned-downtime cutover runbook
- [Static DI, Two-Layer AOT Codegen & Boundary AOP](./architecture/static-aop.md) — Frozen runtime execution contract, Angular-style static constructor DI semantics, monomorphic AOT codegen rules, and single durable Command boundary
- [Two-Mode AOT Governance & Stage-2 Binary Derivation](./architecture/tiered-aot-governance.md) — Compatible JSC bytecode plus type-preserving Native AOT (`bundle/index.aot.ts` required), `derive-binary --tier`, and `opsd` Stage-2 node-local derivation sandbox
- [Compile-Time Metalama Fabrics & Ceiling Governance](./architecture/metalama-alignment.md) — Project/Module/Transitive Fabrics, 7-tier specificity cascade, DI-backed built-in aspects, schema-grounded contracts, LSP preview/`divorce`, and the 5 hard architectural ceiling proofs
- [PostgreSQL Database Contract & Two-Ledger Boundary](./architecture/database-contract.md) — Backend-neutral Database Contract, four data-access lanes (`model-command`, `postrust-read`, `governed-sql`, `legacy-rpc`), and separation of platform vs. application command ledgers
- [ZenStack v3 ZModel & Bun SQL Adapter](./architecture/zenstack-upgrade.md) — `@supacloud/db-zenstack` architecture, identity-bound read/transaction facades, `pg_proc`-verified SQL function bridges, and ZModel policy-to-RLS projection
- [Read-Only GraphQL Data Catalog Boundary](./architecture/graphql-mutation-boundary.md) — Read-only Postrust GraphQL surface policy (`GRAPHQL_SURFACE_POLICY`) and durable write routing

## 3. Installation, Deployment Profiles & Day-2 Operations

- [Deployment Profiles](./deployment-profiles.md) — Choosing among `pigsty` (multi-project production target), `podman` (single-node default), `solo`, `standalone` (`SCR1` single binary), and external cluster handoff ([简体中文](./deployment-profiles.zh-CN.md))
- [Podman Single-Node Boundary & Cluster Handoff](./podman-cluster-migration.md) — Quadlet/systemd operational scope and migration path to external PostgreSQL/S3 clusters
- [Offline Air-Gap Delivery](./offline-airgap-delivery.md) — Ed25519-signed Linux `amd64`/`arm64` `.run` and `.tar.xz` bundles, offline signature verification, air-gapped installation, upgrades, and rollback ([简体中文](./offline-airgap-delivery.zh-CN.md))
- [Platform Installation & Operations](./platform-operations.md) — Verified bootstrap, four-plane SSH-free Day-2 governance, transient-systemd upgrade transactions, backup/PITR operations, and recovery boundaries ([简体中文](./platform-operations.zh-CN.md))
- [PostgreSQL 19 & Pigsty v4.7 Upgrade Runbook](./postgres-major-upgrade.md) — Pigsty `v4.7.0` / PostgreSQL 19 baseline pin, preflight checks, major-version `18 -> 19` upgrade drill, and rollback rules
- [Postrust v3.5.0 Runtime Pin & Lifecycle](./postrust-v3.5.0-adoption.md) — Patched Postrust `v3.5.0` layer (`docs/patches/`), component pause/resume/reload lifecycle, and OpenAPI schema convergence
- [Observability, VictoriaLogs & Prometheus Metrics](./observability.md) — VictoriaLogs persistence, Prometheus scrape endpoints, SSE log tailing, and external log drains
- [SLO Alert Runbooks & Request/Task Tracing](./request-task-tracing.md) — Incident triage runbooks for `supacloud-slo.rules.yml` alerts and W3C correlation tracing across HTTP, queues, and tasks
- [Configuration Examples](./supacloud.yml.example) — Reference platform configuration ([Project Bootstrap Example](./project-bootstrap.yml.example))

## 4. CLI, Delivery, Runtime & Durable Workflows

- [Unified CLI & MCP Reference](./cli-guide.md) — `@supacloud/cli` (`supacloud`), `@supacloud/admin` (`supacloud-admin`), `supacloudctl`, `supacloud-standalone`, atomic `edge_functions deploy_manifest --atomic`, and local/remote MCP servers
- [Frontend Static Hosting (SupaCloud Pages)](./frontend-hosting.md) — Immutable archive digests, CAS activation, custom domains, Pingap `file_server` precompressed/sidecar delivery optimization, and GitHub Webhook CI/CD
- [Edge Runtime, Background Functions, Schedules & Realtime](./edge-runtime-guide.md) — Bun Worker Thread Pool, `/proc/self/fd` attested activations, `worker-supervisor` async tasks/DLQ, cron/one-shot schedules, PGMQ queues, outbound webhooks, and Rust Realtime gateway
- [Release & Deployment Evidence](./release-evidence.md) — `supacloud.release-evidence.v1` build snapshots, live `supacloud.deployment-evidence.v1` observation (DB version, backups, recovery drills, rollback journals, preview smoke), Preview lifecycle, and unified Web Console view
- [Durable Commands, State Machines & Approval Workflows](./approval-durable.md) — `@supacloud/commands`, `@supacloud/approval`, ZModel `supacloud:transitions` / `supacloud:approval`, Maker-Checker workflows, and single execution-owner rules ([Outbox SQL Example](./examples/outbox/README.md))

## 5. Application Engineering, Vibecoding & Database Governance

- [Application Framework & Native Host Guide](./application-framework.md) — `@supacloud/app`, `@supacloud/compiler`, `@supacloud/host` (`Bun.serve`), Effect error contracts, `app init` templates (`minimal`, `client`, `command`, `model-command`), governance tiers, tiered AOT profiles, and `@supacloud/testing`
- [Vibecoding Golden Paths & Agent Workflow](./vibecoding-golden-paths.md) — `< 4 KB` `.supacloud/ai-digest.md`, `app context` / `verify --changed` / `doctor` / `fix` / `explain`, ZModel full-stack codegen, and per-worktree Standalone agent loops ([简体中文](./vibecoding-golden-paths.zh-CN.md))
- [Database Governance, ZModel RLS & Environment Promotion](./database-governance.md) — `@supacloud/db` runtime/governance split, declarative `db/modules.ts`, `.supacloud/db-governance.lock.json`, `FORCE ROW LEVEL SECURITY` catalog reconciliation, and local-to-production migration promotion
- [Compatibility, Deprecation & Auto-Retirement Policy](./compatibility-and-deprecation-policy.md) — Layer-specific retirement rules, physically retired `SC9001`–`SC9009` shims and permanent `supacloud-compiler migrate --write` codemods, Edge Runtime 2-epoch window, and zero-usage gateway switches
- [Compiler Diagnostic Codes (`SC1xxx`–`SC8xxx`)](./errors/README.md) — Complete generated reference of all 236 compiler, governance, database, and type-safety diagnostics with failing counterexamples and fixes

## 6. Security, Private Cache, Media & Client SDKs

- [Authentication, OAuth 2.1 / OIDC, China Auth & ReBAC v1.2](./authorization-boundary.md) — GoTrue `v2.200.0`, Local vs. SupAuth asymmetric JWKS shared auth, project OAuth 2.1/OIDC server, WeChat/Alipay/DingTalk & Tencent SMS, collaborator RBAC, and compile-time ReBAC v1.2 (`SC4040`–`SC4043`)
- [Private Cache & Rate-Limit Data Plane (`pgredis`)](./pgredis-runtime.md) — Consolidated `supacloud-data-gateway` zero-copy L1 cache, PostgreSQL `LISTEN/NOTIFY` coherency, 4 rate-limit algorithms, and capability-scoped worker/console access
- [Storage, Project-Scoped S3 & Pure-Rust Candle Media Service](./image-service-imgproxy-compatibility.zh-CN.md) — Project-scoped S3 bindings, TUS resumable uploads, vector buckets, imgproxy URL protocol, pure-Rust `candle` safetensors vision models, and optional `pdfium` / Office document conversion
- [Client & Frontend SDKs (`@supacloud/js`, `@supacloud/query`, `@supacloud/app-svelte`)](./supacloud-js.md) — Platform SDK over `@supabase/supabase-js`, generated typed procedure clients, TanStack Query tag & Realtime invalidation, Svelte 5 integration, and SVAdmin wiring

## 7. Benchmarks & Documentation Maintenance

- [Framework Performance Benchmark Methodology](./framework-performance-benchmark.zh-CN.md) — Cloud CI 4-vCPU runner design, Hono 5 / Elysia 2 / Gin / Fastify / NestJS contract parity, and dual load-driver reproduction
- [README Visuals & Diagram Maintenance](./readme-visuals.md) — Maintaining `docs/assets/readme/labels.json`, deterministic SVG generation, and `check-readme-docs.mjs`
- [Translation Policy](./translation-policy.md) — Synchronization rules across English, Simplified Chinese, and Spanish entrypoints

# SupaCloud vs. Supabase & Mainstream BaaS Competitors

[English](supacloud-vs-supabase.md) | [简体中文](supacloud-vs-supabase.zh-CN.md)

SupaCloud maintains **project-level protocol and developer-workflow compatibility** with `@supabase/supabase-js` while solving a different engineering problem: operating **many hard-isolated projects on self-hosted infrastructure with zero external middleware**, first-class atomic release orchestration, static Pages hosting, background execution, and optional compile-time application governance.

For a mechanism-level comparison of SupaCloud's application engineering stack against **NestJS, AdonisJS v6, Elysia, and Fastify**, see [SupaCloud vs. Mainstream TypeScript Backend Frameworks](framework-comparison.md).

## 1. Operational Model Comparison vs. Supabase (Cloud & Docker Self-Hosted)

| Capability | SupaCloud Full Platform | SupaCloud Standalone (`crates/standalone`) | Supabase Cloud | Official Supabase Self-Hosted (Docker) |
| --- | --- | --- | --- | --- |
| Primary operational unit | Many isolated projects (`supa_<ref>`) on your own Linux hosts | One self-contained single-binary project per process | Managed cloud projects | One project per Docker Compose stack |
| Control plane & Web Console | Built-in pure-Rust `platformd` + Svelte 5 Web Console + `supacloud-admin` | Built-in lightweight `/_studio` local console; no multi-tenant control plane | Proprietary hosted dashboard & Management API | Single-instance Studio; no multi-project lifecycle control plane |
| Tenant isolation | Per-project PostgreSQL 19 DB (default `pgvector`), roles, HBA `samerole` pairing, Postrust (`:310x`), Zero-Fork multi-realm FerrisKey OIDC (`/realms/{ref}`), encrypted secrets, and headerless custom-domain Pingap route | Private `0700` Unix-socket PostgreSQL (`listen_addresses=''`) per project directory | Managed multi-region cloud isolation | Operator must duplicate entire Compose stacks and ports manually |
| Data-plane gateway | Pure-Rust Pingap Edge Gateway + `supacloud-data-gateway` (`:9112`) with lock-free signed snapshots | Single-process Rust router over REST, Auth, Storage, Realtime, and `SCR1` worker | Managed Kong / Cloudflare edge | Kong / Vector Docker containers |
| Atomic multi-surface releases | `supacloud-opsd` Release Saga v2 across DB migrations, Postrust reload, Functions, Pages, and Schedules with Auto-CAS rollback | Instant local file reload / `supacloud dev` | Separate CLI pushes for DB and Edge Functions; no built-in Pages hosting | Manual Compose restarts and scriptable migrations |
| Static frontend hosting | Built-in SupaCloud Pages (CAS archive pointer, custom domains, precompressed/sidecar Pingap `file_server`, GitHub webhooks) | Local static serving during development | External host required (Vercel, Cloudflare Pages, Netlify) | External host required |
| Async tasks, IoT & caches | Consolidated Rust `worker-supervisor` (region-affine async tasks, DLQ, cron, webhook outbox), pure-Rust `RMQTT 5.0` -> sharded PGMQ IoT bridge, zero-middleware `PeerMesh` cluster sync, and `data-gateway` `pgredis` L1 + `LISTEN/NOTIFY` `{hashTag}` cache | In-process PGMQ / async task queue and `SCR1` Bun worker | `pg_cron`, `pg_net`, Supabase Queues, Edge Function background `waitUntil` | Requires manual extension wiring |
| Media & document processing | Pure-Rust `image-gateway` (`candle` safetensors vision models + imgproxy URLs) and optional `pdf-helper` / `office-converter` | Shared `dataplane-core` storage and image transformations | Hosted imgproxy image transformations | Optional separate imgproxy container |
| Air-gap & China enterprise readiness | Ed25519-signed Linux `amd64`/`arm64` offline `.run` bundles; Zero-Fork multi-realm FerrisKey `v0.10.x` OIDC (zero-password-reset GoTrue migration), Abyss federation bridge (WeChat/Alipay/DingTalk/WeCom/Feishu), Mini-Program & Tencent SMS OTP | Single portable binary without Docker or system `bun` | Cloud-only; global public internet required | Requires manual offline image mirroring and custom auth proxies |
| Optional compile-time app framework | `@supacloud/app` + `@supacloud/compiler` + `crates/app-compiler` + `@supacloud/host` + ZModel (`FORCE RLS`, `SC4255` index & `EXPLAIN` gates, & 260 `SCxxxx` diagnostics) | Same compiler/framework output runs locally in `SCR1` or `bun run dev` | Bring your own backend framework | Bring your own backend framework |

## 2. Broader BaaS Competitor Matrix (Appwrite, PocketBase, Convex / Firebase)

Beyond Supabase, teams evaluating integrated backend platforms frequently compare **Appwrite**, **PocketBase**, and **Convex / Firebase**:

| Dimension | SupaCloud | Appwrite | PocketBase | Convex / Firebase |
| --- | --- | --- | --- | --- |
| **Database Substrate & Ecosystem** | Native **PostgreSQL 19** (full relational SQL, window functions, `pgvector`, logical replication, and standard backup tooling) | MariaDB wrapped behind a document-collection abstraction (hiding raw relational SQL and kernel RLS) | Embedded single-file **SQLite** (fast reads, bounded by single-writer concurrency and vertical node ceiling) | Proprietary closed-cloud storage engine (no raw PostgreSQL compatibility or zero-rewrite SQL portability) |
| **Runtime & Middleware Footprint** | **Zero external middleware**: static musl Rust daemons + PostgreSQL 19 + Bun (no Redis, no Kong, no external broker) | Multi-container PHP/Swoole + MariaDB + Redis + Traefik + worker containers with higher baseline RAM | Single Go binary with zero external middleware (SupaCloud `Standalone` offers single-binary simplicity backed by real PostgreSQL) | Managed public cloud only; no self-hosted multi-tenant enterprise control plane |
| **Tenant & Row Isolation Enforcement** | Database-engine **`FORCE ROW LEVEL SECURITY`** + compile-time `SC4235` InitPlan wrapping & live catalog reconciliation | Application-layer collection/document ACL checks enforced in PHP gateway processes | Application-layer filter rules evaluated in Go (SQLite lacks native multi-role RLS) | Application-layer security rules or proprietary query sandbox |
| **Domain Logic & Slow-Query Protection** | Rust Oxc + TS 7.1 `contentMapper` lowers `.linq` / `.read.sql` / `@Command` ahead of time and blocks unindexed `Seq Scan` / external `Sort` at **compile time** (`SC4255` + PGlite `EXPLAIN`) | Loosely coupled function containers without cross-stack compile-time schema or SQL index verification | Go hooks or embedded JS VM without static modular DI or compile-time SQL plan gates | Convex offers typed TS functions, but binds queries to proprietary index APIs without relational SQL joins or aggregations |
| **Air-Gap Delivery & Regional Auth** | Ed25519-signed Linux `amd64`/`arm64` offline installers, built-in WeChat/Alipay/DingTalk/SMS auth, and shared SupAuth JWKS | Requires Docker image mirroring; regional enterprise auth requires custom adapters | Ideal for small single-project tools; lacks multi-project enterprise control plane and backup orchestration | Cannot run in air-gapped or sovereign on-premise networks |

## 3. Protocol Compatibility Boundaries

SupaCloud maintains tested compatibility with standard `@supabase/supabase-js` workflows:

- **REST & RPC**: Per-project Postrust `v6.0.0` (with SupaCloud's reviewed multi-schema GraphQL type-name sanitization patch in `docs/patches/`).
- **Read-Only GraphQL**: Postrust GraphQL exposed for typed query consumption (`GRAPHQL_SURFACE_POLICY`); mutations stay on Postrust REST, governed RPCs, or durable `@Command` endpoints.
- **Auth**: Shared Zero-Fork multi-realm FerrisKey `v0.10.x` (`:3333`, isolated `supacloud_iam` DB) isolating projects by `/realms/{project_ref}` (mapped seamlessly under `/auth/v1/*`, with zero-password-reset UUID-preserving GoTrue migration), providing Passkey/TOTP/DCR/RFC 8693, Abyss OIDC federation (WeChat/Alipay/DingTalk/WeCom/Feishu), Mini-Program, Tencent SMS OTP, and optional external SupAuth JWKS federation.
- **Storage**: Supabase-compatible bucket/object APIs, one-time atomic signed uploads, TUS resumable uploads, vector buckets, and optional per-project external S3 bindings (strictly fail-closed without global fallback).
- **Realtime**: Pure-Rust `supacloud-realtime-gateway` (`:4000`, native PostgreSQL `pgoutput` `CopyBoth` streaming with zero `wal2json` dependency, row-free `table_invalidated` Broadcast ticks + `x-supacloud-min-lsn` causal refetch, Local-First Shapes, `yrs` CRDT, private-channel RLS, broadcast, and presence; legacy Elixir `SUPACLOUD_REALTIME_ENGINE=container` rollback and `postgres_changes` are retired).
- **Edge Functions**: Bun Worker Thread Pool (`@supacloud/edge-runtime`) with `/proc/self/fd` inode-attested bundle activation, Web Standard `fetch` handlers, `@supacloud/host` native `Bun.serve` apps, and `globalThis.Deno` compatibility shims.

SupaCloud explicitly **does not** claim parity with proprietary Supabase Cloud commercial features such as hosted billing/organization marketplaces, global multi-region managed read replicas, Logflare/BigQuery analytics pipelines, or S3 Iceberg analytics buckets.

## 4. When to Choose Each Option

- Choose **Supabase Cloud / Convex / Firebase** when you want a fully managed public-cloud SaaS with vendor-operated infrastructure, global PoPs, no on-premise sovereignty constraint, and zero host/PostgreSQL administration.
- Choose **Official Supabase Self-Hosted or Appwrite** when you run a single small-to-medium project in Docker Compose and prefer upstream multi-container templates.
- Choose **PocketBase** when building a lightweight single-node utility or prototype whose write concurrency fits comfortably within an embedded SQLite file.
- Choose **SupaCloud Full Platform** when you need data sovereignty, air-gapped or private-cloud Linux deployment, zero-middleware multi-project PostgreSQL 19 isolation on shared hardware, unified Pages + Functions + DB Release Sagas, enterprise/regional OAuth integration, and compile-time architecture & query governance for teams and AI Vibecoding.
- Choose **SupaCloud Standalone** when you want PocketBase-grade zero-Docker single-binary ergonomics backed by a real PostgreSQL engine, full RLS parity, and seamless promotion to the multi-tenant production platform.

See [Self-Hosted Stable Baseline](./self-hosted-stable-baseline.md), [Multi-Tenant Architecture](./architecture-multi-tenant.md), and [Framework Architecture Comparison](./framework-comparison.md) for the exact operational and compile-time contracts.

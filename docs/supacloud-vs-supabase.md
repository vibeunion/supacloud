# SupaCloud vs Supabase

[English](supacloud-vs-supabase.md) | [简体中文](supacloud-vs-supabase.zh-CN.md)

SupaCloud targets **project-level protocol and developer-workflow compatibility** with `@supabase/supabase-js` while solving a different operational problem: running **many isolated projects on self-hosted infrastructure** with first-class release orchestration, static Pages hosting, background execution, and optional compile-time application governance.

## 1. Operational Model Comparison

| Capability | SupaCloud Full Platform | SupaCloud Standalone (`crates/standalone`) | Supabase Cloud | Official Supabase Self-Hosted (Docker) |
| --- | --- | --- | --- | --- |
| Primary operational unit | Many isolated projects (`supa_<ref>`) on your own Linux hosts | One self-contained single-binary project per process | Managed cloud projects | One project per Docker Compose stack |
| Control plane & Web Console | Built-in pure-Rust `platformd` + Svelte 5 Web Console + `supacloud-admin` | Built-in lightweight `/_studio` local console; no multi-tenant control plane | Proprietary hosted dashboard & Management API | Single-instance Studio; no multi-project lifecycle control plane |
| Tenant isolation | Per-project PostgreSQL 19 DB, roles, HBA `samerole` pairing, Postrust (`:310x`), GoTrue (`:410x`), encrypted secrets, and Pingap route | Private `0700` Unix-socket PostgreSQL (`listen_addresses=''`) per project directory | Managed multi-region cloud isolation | Operator must duplicate entire Compose stacks and ports manually |
| Data-plane gateway | Pure-Rust Pingap Edge Gateway + `supacloud-data-gateway` (`:9112`) with lock-free signed snapshots | Single-process Rust router over REST, Auth, Storage, Realtime, and `SCR1` worker | Managed Kong / Cloudflare edge | Kong / Vector Docker containers |
| Atomic multi-surface releases | `supacloud-opsd` Release Saga v2 across DB migrations, Postrust reload, Functions, Pages, and Schedules with Auto-CAS rollback | Instant local file reload / `supacloud dev` | Separate CLI pushes for DB and Edge Functions; no built-in Pages hosting | Manual Compose restarts and scriptable migrations |
| Static frontend hosting | Built-in SupaCloud Pages (CAS archive pointer, custom domains, precompressed/sidecar Pingap `file_server`, GitHub webhooks) | Local static serving during development | External host required (Vercel, Cloudflare Pages, Netlify) | External host required |
| Async tasks, schedules & caches | Consolidated Rust `worker-supervisor` (async tasks, DLQ, cron, webhook outbox), PGMQ, and `data-gateway` `pgredis` L1 + `LISTEN/NOTIFY` cache | In-process PGMQ / async task queue and `SCR1` Bun worker | `pg_cron`, `pg_net`, Supabase Queues, Edge Function background `waitUntil` | Requires manual extension wiring |
| Media & document processing | Pure-Rust `image-gateway` (`candle` safetensors vision models + imgproxy URLs) and optional `pdf-helper` / `office-converter` | Shared `dataplane-core` storage and image transformations | Hosted imgproxy image transformations | Optional separate imgproxy container |
| Air-gap & China enterprise readiness | Ed25519-signed Linux `amd64`/`arm64` offline `.run` bundles; built-in WeChat, Alipay, DingTalk OAuth, Tencent SMS, and SupAuth shared JWKS | Single portable binary without Docker or system `bun` | Cloud-only; global public internet required | Requires manual offline image mirroring and custom auth proxies |
| Optional compile-time app framework | `@supacloud/app` + `@supacloud/compiler` + `@supacloud/host` + ZModel (`FORCE ROW LEVEL SECURITY` reconciliation & 200+ `SCxxxx` diagnostics) | Same compiler/framework output runs locally in `SCR1` or `bun run dev` | Bring your own backend framework | Bring your own backend framework |

## 2. Protocol Compatibility Boundaries

SupaCloud maintains tested compatibility with standard `@supabase/supabase-js` workflows:

- **REST & RPC**: Per-project Postrust `v6.0.0` (with SupaCloud's reviewed multi-schema GraphQL type-name sanitization patch in `docs/patches/`).
- **Read-Only GraphQL**: Postrust GraphQL exposed for typed query consumption (`GRAPHQL_SURFACE_POLICY`); mutations stay on Postrust REST, governed RPCs, or durable `@Command` endpoints.
- **Auth**: GoTrue `v2.200.0` in Local mode or SupAuth shared asymmetric-JWKS authority mode, plus project-scoped OAuth 2.1 / OIDC and China OAuth/SMS extensions.
- **Storage**: Supabase-compatible bucket/object APIs, one-time atomic signed uploads, TUS resumable uploads, vector buckets, and optional per-project external S3 bindings (strictly fail-closed without global fallback).
- **Realtime**: Pure-Rust `supacloud-realtime-gateway` (`:4000`, native PostgreSQL `pgoutput` `CopyBoth` streaming with zero `wal2json` dependency, row-free `table_invalidated` Broadcast ticks + `x-supacloud-min-lsn` causal refetch, Local-First Shapes, `yrs` CRDT, private-channel RLS, broadcast, and presence; legacy Elixir `SUPACLOUD_REALTIME_ENGINE=container` rollback and `postgres_changes` are retired).
- **Edge Functions**: Bun Worker Thread Pool (`@supacloud/edge-runtime`) with `/proc/self/fd` inode-attested bundle activation, Web Standard `fetch` handlers, `@supacloud/host` native `Bun.serve` apps, and `globalThis.Deno` compatibility shims.

SupaCloud explicitly **does not** claim parity with proprietary Supabase Cloud commercial features such as hosted billing/organization marketplaces, global multi-region managed read replicas, Logflare/BigQuery analytics pipelines, or S3 Iceberg analytics buckets.

## 3. When to Choose Each Option

- Choose **Supabase Cloud** when you want a fully managed SaaS with vendor-operated infrastructure, global PoPs, and zero host/PostgreSQL administration.
- Choose **Official Supabase Self-Hosted** when you run a single project in Docker and want upstream container images with minimal custom control-plane surface.
- Choose **SupaCloud Full Platform** when you need data sovereignty, air-gapped or private-cloud Linux deployment, multi-project isolation on shared hardware, unified Pages + Functions + DB Release Sagas, China OAuth/enterprise identity integration, and VictoriaLogs/pgBackRest Day-2 operations.
- Choose **SupaCloud Standalone** when you want a zero-Docker single-file binary for local AI-assisted Vibecoding, per-worktree automated testing, or a compact single-project edge server.

See [Self-Hosted Stable Baseline](./self-hosted-stable-baseline.md) and [Multi-Tenant Architecture](./architecture-multi-tenant.md) for the exact operational contracts.

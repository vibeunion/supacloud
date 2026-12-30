# SupaCloud Multi-Tenant Control & Data Plane Architecture

[English](architecture-multi-tenant.md) | [简体中文](architecture-multi-tenant.zh-CN.md)

> Status: Implemented mainline architecture (`crates/*` + `packages/*`)
>
> Updated: 2026-12-25

SupaCloud isolates tenants across database, process, cryptographic secret, gateway routing, storage, and worker execution boundaries while separating the **Control & Autonomous Operations Plane** from the **High-Throughput Data Plane**.

## 1. System Topology & Reserved Port Map

```text
                    ┌──────────────────────────────────────┐
                    │   Pingap Edge Gateway (:80 / :443)   │
                    │        (`crates/pingap-edge`)        │
                    │  ACME TLS · Rate Limit · CORS · Gzip │
                    │  Pages file_server (br/zstd/sidecar) │
                    └──┬──────────┬──────────┬──────────┬──┘
       /rest/v1,       │ /auth/v1 │ /realtime│ /functions/v1*, /storage/v1*,
       /graphql/v1     │          │ /v1/ws   │ /ai/v1*, /v1/projects/:ref/*
                       ▼          ▼          ▼          ▼
             ┌──────────────┐ ┌────────┐ ┌────────┐ ┌─────────────────────────┐
             │  Postrust    │ │ GoTrue │ │  Rust  │ │ supacloud-data-gateway  │
             │  (:310x)     │ │ (:410x)│ │Realtime│ │ (:9112, independent     │
             │  per-tenant  │ │ local/ │ │Gateway │ │  systemd cgroup)        │
             └──────┬───────┘ │SupAuth │ │(:4000) │ │ ├─ Signed snapshot auth │
                    │         └───┬────┘ └───┬────┘ │ ├─ pgredis L1 + NOTIFY  │
                    │             │          │      │ ├─ Locks & idempotency  │
                    │             │          │      │ ├─ Storage / TUS / Vec  │
                    │             │          │      │ └─ Rust AI Gateway      │
                    │             │          │      └────┬───────────────┬────┘
                    │             │          │           │               │
                    │             │          │           │               ▼
                    │             │          │           │   ┌────────────────────────┐
                    │             │          │           │   │supacloud-worker-superv.│
                    │             │          │           │   │(:9114) + Edge Runtime  │
                    │             │          │           │   │(:9005) + Image/JIT GWs │
                    │             │          │           │   └───────────┬────────────┘
                    ▼             ▼          ▼           ▼               ▼
             ┌────────────────────────────────────────────────────────────────┐
             │          Pigsty v4.7.0 / PostgreSQL 19 Data Substrate          │
             │  Per-project DB `supa_<ref>` · `role_<ref>` · `authenticator_` │
             │  HBA `db: samerole` pairing · Tenant RLS · RPC · PGMQ queues   │
             └────────────────────────────────────────────────────────────────┘
                                             ▲
                                             │ Control, provisioning & Release Saga
             ┌───────────────────────────────┴────────────────────────────────┐
             │  supacloud-platformd (:8080/:9090, control-bff + studio-host)  │
             │  supacloud-opsd (:9110, Release Saga v2 + Auto-CAS Rollback)   │
             └────────────────────────────────────────────────────────────────┘
```

| Service / Unit | Default Listener | systemd cgroup & Ownership |
| --- | --- | --- |
| `supacloud-edge-gateway.service` (`crates/pingap-edge`) | `:80`, `:443`, Admin `:2019` (loopback) | Public TLS/HTTP ingress, rate limiting, CORS, `zstd`/`gzip`, and Pages `file_server` |
| `supacloud.service` (`crates/platformd`) | `:8080` / `:9090` | Control-plane BFF (`control-bff`), Web Console (`studio-host`), `meta-db`, Pingap route reconciler |
| `supacloud-opsd.service` (`crates/opsd`) | `127.0.0.1:9110` | Independent cgroup; Release Saga v2, 3-tier Postrust reload gate, Auto-CAS rollback, scheduled backups |
| `supacloud-data-gateway.service` (`crates/data-gateway`) | `127.0.0.1:9112` | Independent cgroup; signed tenant snapshot auth, Functions/Storage/AI ingress, `pgredis`, locks & idempotency |
| `supacloud-worker-supervisor.service` (`crates/worker-supervisor`) | `127.0.0.1:9114` | Independent cgroup; worker pool supervision, async tasks/DLQ, cron schedules, outbound webhooks |
| `supacloud-edge-runtime.service` (`packages/edge-runtime`) | `127.0.0.1:9005` | Bun Worker Thread Pool executing `/proc/self/fd` inode-attested JavaScript/TypeScript bundles |
| `supacloud-realtime-gateway.service` (`crates/realtime-gateway`) | `127.0.0.1:4000` | Pure-Rust logical replication CDC (`wal2json`), private-channel RLS, Broadcast, and Presence |
| `supacloud-image-gateway.service` (`crates/image-gateway`) | Loopback media port | Pure-Rust imgproxy raster/ICC/C2PA/HDR/PDF (`hayro`/`pdfium`) and optional `candle` `.safetensors` vision |
| `supacloud-jit-gateway.service` (`crates/jit-gateway`) | Ephemeral CIDR-guarded bindings | Just-In-Time temporary PostgreSQL access proxy with TTL auto-revocation and wake-on-connect |
| `supacloud-postrust@<ref>.service` | `127.0.0.1:3100+` | Per-project Postrust `v6.0.0` REST and read-only Hasura-dialect GraphQL |
| `supacloud-gotrue@<ref>.service` | `127.0.0.1:4100+` | Per-project GoTrue `v2.200.0` (omitted on dependents when SupAuth shared mode is active) |

## 2. Control Plane & Autonomous Operations (`platformd` & `opsd`)

- **`supacloud-platformd` (`crates/platformd`, `control-bff`, `studio-host`, `meta-db`, `auth-broker`)**: Unified `#![forbid(unsafe_code)]` control-plane BFF and Web Console host. Owns project CRUD, collaborator RBAC (`operations.read`, `operations.manage`, capability allowlists), AES-256-GCM secret storage (`enc:v2:` HKDF-SHA256 + AAD at runtime; legacy `enc:v1:` auto-rewrapped during `init-db`), dynamic `platform_settings`, Pingap route reconciliation, and HMAC-SHA256-signed `data-plane-snapshot.json` publication.
- **`supacloud-opsd` (`crates/opsd`, `127.0.0.1:9110`)**: Executes `supacloud.release-control.v2` Unified Release Sagas across SQL migrations, 3-tier Postrust schema reload verification, Edge Function preheating, Pages activation, Cron convergence, Canary SLO probes, reverse-topological Auto-CAS rollback, scheduled platform backups, and bounded function-version GC. See [rust-ops-cutover.md](rust-ops-cutover.md).
- **Web Console (`packages/web-console`)**: SvelteKit + Svelte 5 + Tailwind CSS v4 + `@svadmin/*` hybrid management console. Communicates exclusively through authenticated `platformd` APIs; browsers never receive raw tenant DB credentials or private localhost daemon tokens.

## 3. Pingap API-Driven Edge Gateway (`crates/pingap-edge`)

Pingap runs as a managed systemd service configured atomically via the Pingap Edge Gateway Admin API (never by hand-editing production `pingap.toml`):

- Publishes per-project hostnames, ACME/Lego on-demand TLS certificates, CORS headers, security response headers, and programmable per-project rate-limit tiers (`PUT /v1/projects/:ref/gateway/rate-limit`).
- Enables negotiated `zstd`/`gzip` compression on REST/GraphQL payloads (`>= 1 KiB`) while preserving streaming semantics on Auth, Storage uploads, Functions SSE/NDJSON, AI SSE token streams, and Realtime WebSockets.
- Serves static frontend releases directly from `file_server` backed by precompressed `br`/`zstd`/`gzip` assets, optional `.avif`/`.webp` sidecars (`Vary: Accept`), and kernel page cache, controlled per project via `disabled` | `public_versioned` | `public` `Cache-Control` policies.
- Applies dedicated `media_heavy` rate-limit caps (`20/s`, `300/m`, `5000/h`) on `/storage/v1/render/pdf/*` and `/storage/v1/render/video/*` when project rate limiting is active.

## 4. Per-Tenant Postrust, GoTrue & SupAuth Shared Mode

- **Postrust (`supacloud-postrust@<ref>.service`)**: Connects to `supa_<ref>` as `authenticator_<ref>` and switches into `anon`, `authenticated`, or `service_role` via `SET LOCAL ROLE`. Component desired state (`pause`, `resume`, `restart`, `status`) reconciles independently without disturbing GoTrue sessions.
- **Local Auth Mode (default)**: Each project runs an isolated GoTrue `v2.200.0` instance against `supa_<ref>.auth` with its own encrypted `JWT_SECRET`.
- **SupAuth Shared Mode (`SUPACLOUD_AUTH_RUNTIME_OWNER_REF=<owner-ref>`)**: One designated owner project manages users/providers/OAuth 2.1 clients and signs JWTs with asymmetric **ES256 or RS256** (HS256-only owners are rejected). Dependent projects route `/auth/v1` to the owner, block GoTrue mutations in Studio, verify tokens via public JWKS, and keep local `supa_<ref>` databases authoritative for business tables, memberships, and RLS.

## 5. Data Gateway, AI Gateway, JIT Access & Worker Supervisor

- **`supacloud-data-gateway` (`127.0.0.1:9112`)**:
  - Evaluates lock-free signed tenant snapshots (`arc-swap`), verifies JWTs and constant-time `sb_*` opaque API keys, and routes synchronous Edge Functions (`30 MiB` body cap) plus direct `202 Accepted` PGMQ background admissions.
  - Hosts the private `pgredis` L1 + `LISTEN/NOTIFY` cache and rate-limit plane ([pgredis-runtime.md](pgredis-runtime.md)).
  - Enforces distributed leases (`/v1/projects/:ref/locks/{acquire,renew,release}`) and 4-state idempotency barriers (`/v1/projects/:ref/idempotency/{begin,complete,fail}`) with monotonic `fencing_token`, SSE tailing (`/v1/projects/:ref/tail`), deployment-addressed Pages previews (`/frontend/v1/projects/:ref/deployments/:id/*`), and SSH-free remote dev sessions (`/v1/projects/:ref/dev-sessions`).
  - Serves Storage, atomic signed uploads, TUS resumable uploads, vector buckets, and zero-fallback project S3 bindings ([image-service-imgproxy-compatibility.md](image-service-imgproxy-compatibility.md)).
- **Built-In Rust AI Gateway (`crates/ai-gateway` mounted in `data-gateway`)**:
  - Exposes project-scoped (`/ai/v1/projects/:ref/{chat/completions,responses,messages,embeddings,models}`) and SHA-256 Virtual-Key (`/v1/{chat/completions,responses,messages,embeddings,models}`) endpoints.
  - Translates across OpenAI Chat/Responses, Anthropic Messages (tools, multimodal, thinking, prompt cache), and Gemini wire protocols with weighted key pools, failure-class circuit breakers, bidirectional TPM rate reconciliation, zero-buffering SSE usage taps, async shadow mirroring, and bounded `pre_request` / `post_response` governance hooks.
- **Just-In-Time Database Gateway (`crates/jit-gateway`)**:
  - Grants audited, time-bounded, CIDR-allowlisted (`AllowedNetworksInput`) temporary PostgreSQL proxy bindings with wake-on-connect (`wake_proxy`) and automatic TTL revocation so engineers never share static database passwords.
- **`supacloud-worker-supervisor` (`127.0.0.1:9114`)**:
  - Supervises Edge Worker pools (`Loading -> Initializing -> Ready -> Draining -> Destroying -> Closed | Quarantined`), `429` fair-share backpressure, compatibility epochs, Async Background Functions + DLQ, Scheduled Cron/One-Shot jobs, and `v1=` HMAC-SHA256 Webhook Outbox delivery ([edge-runtime-guide.md](edge-runtime-guide.md)).

## 6. PostgreSQL Isolation & Cluster Role Boundaries

- **Per-Tenant `CONNECT` & Pigsty HBA `samerole` Pairing**: Provisioning revokes `CONNECT` on `supa_<ref>` from `PUBLIC` and `supabase_realtime_admin`, grants non-inheriting membership in a `NOLOGIN` role named `supa_<ref>` to `authenticator_<ref>` and `role_<ref>`, and enforces `db: samerole` plus reject rules in `pg_hba.conf` (`ensure_pigsty_tenant_hba_rule`).
- **Cluster-Global `LOGIN` Audit**: Upstream GoTrue (`supabase_auth_admin`) and Realtime CDC (`supabase_admin`) require cluster-wide login names sharing one cluster password. `GET /v1/system/cluster-login-audit` audits active sessions while shell helpers strip `PGPASSWORD` / `POSTGRES_PASSWORD` and redact connection URIs.

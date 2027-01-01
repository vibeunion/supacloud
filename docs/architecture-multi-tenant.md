# SupaCloud Multi-Tenant Control & Data Plane Architecture

[English](architecture-multi-tenant.md) | [简体中文](architecture-multi-tenant.zh-CN.md)

> Status: Implemented mainline architecture (`crates/*` + `packages/*`)
>
> Updated: 2027-01-01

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
             ┌──────────────┐ ┌─────────┐ ┌────────┐ ┌─────────────────────────┐
             │  Postrust    │ │FerrisKey│ │  Rust  │ │ supacloud-data-gateway  │
             │  (:310x)     │ │ (:3333) │ │Realtime│ │ (:9112, independent     │
             │  per-tenant  │ │ multi-  │ │Gateway │ │  systemd cgroup)        │
             └──────┬───────┘ │ realm   │ │(:4000) │ │ ├─ Signed snapshot auth │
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
| `supacloud-realtime-gateway.service` (`crates/realtime-gateway`) | `127.0.0.1:4000` | Pure-Rust `pgoutput` v1 `CopyBoth` logical-replication CDC (zero `wal2json`), row-free `table_invalidated` ticks, Local-First `Shapes`, `yrs` CRDT, private-channel RLS, Broadcast, and Presence |
| `supacloud-ferriskey.service` | `127.0.0.1:3333` | Shared Zero-Fork multi-realm FerrisKey `v0.10.x` OIDC authority (isolated `supacloud_iam` DB, per-project `/realms/{project_ref}` with `/auth/v1/*` gateway mapping, retiring per-tenant GoTrue `:410x`) |
| `supacloud-image-gateway.service` (`crates/image-gateway`) | Loopback media port | Pure-Rust imgproxy raster/ICC/C2PA/HDR/PDF (`hayro`/`pdfium`) and optional `candle` `.safetensors` vision |
| `supacloud-jit-gateway.service` (`crates/jit-gateway`) | Ephemeral CIDR-guarded bindings | Just-In-Time temporary PostgreSQL access proxy with cross-node singleflight wake-on-connect and TTL auto-revocation |
| `supacloud-postrust@<ref>.service` | `127.0.0.1:3100+` | Per-project Postrust `v6.0.0` REST and read-only Hasura-dialect GraphQL |

## 2. Control Plane & Autonomous Operations (`platformd` & `opsd`)

- **`supacloud-platformd` (`crates/platformd`, `control-bff`, `studio-host`, `meta-db`, `auth-broker`)**: Unified `#![forbid(unsafe_code)]` control-plane BFF and Web Console host. Owns project CRUD, collaborator RBAC (`operations.read`, `operations.manage`, capability allowlists), AES-256-GCM secret storage (`enc:v2:` HKDF-SHA256 + AAD at runtime; legacy `enc:v1:` auto-rewrapped during `init-db`), dynamic `platform_settings`, Pingap route reconciliation, and HMAC-SHA256-signed `data-plane-snapshot.json` publication.
- **`supacloud-opsd` (`crates/opsd`, `127.0.0.1:9110`)**: Executes `supacloud.release-control.v2` Unified Release Sagas across SQL migrations, 3-tier Postrust schema reload verification, Edge Function preheating, Pages activation, Cron convergence, Canary SLO probes, reverse-topological Auto-CAS rollback, scheduled platform backups, and bounded function-version GC. See [rust-ops-cutover.md](rust-ops-cutover.md).
- **Web Console (`packages/web-console`)**: SvelteKit + Svelte 5 + Tailwind CSS v4 + `@svadmin/*` hybrid management console. Communicates exclusively through authenticated `platformd` APIs; browsers never receive raw tenant DB credentials or private localhost daemon tokens.

## 3. Pingap API-Driven Edge Gateway (`crates/pingap-edge`)

Pingap runs as a managed systemd service configured atomically via the Pingap Edge Gateway Admin API (never by hand-editing production `pingap.toml`):

- Publishes per-project headerless custom domains (routing Edge/Data/Auth/Realtime without requiring `x-supacloud-project-ref` headers), distributed CAS-synced ACME/Lego TLS certificates, CORS headers, security response headers, and programmable per-project rate-limit tiers (`PUT /v1/projects/:ref/gateway/rate-limit`).
- Enables negotiated `zstd`/`gzip` compression on REST/GraphQL payloads (`>= 1 KiB`) while preserving streaming semantics on Auth, Storage uploads, Functions SSE/NDJSON, AI SSE token streams, and Realtime WebSockets.
- Serves static frontend releases directly from `file_server` backed by precompressed `br`/`zstd`/`gzip` assets, optional `.avif`/`.webp` sidecars (`Vary: Accept`), and kernel page cache, controlled per project via `disabled` | `public_versioned` | `public` `Cache-Control` policies.
- Applies dedicated `media_heavy` rate-limit caps (`20/s`, `300/m`, `5000/h`) on `/storage/v1/render/pdf/*` and `/storage/v1/render/video/*` when project rate limiting is active.

## 4. Per-Tenant Postrust, Zero-Fork Multi-Realm FerrisKey OIDC & Optional SupAuth Federation

- **Postrust (`supacloud-postrust@<ref>.service`)**: Connects to `supa_<ref>` as `authenticator_<ref>` and switches into `anon`, `authenticated`, or `service_role` via `SET LOCAL ROLE`. Component desired state (`pause`, `resume`, `restart`, `status`) reconciles independently per project without disturbing active Auth sessions.
- **Zero-Fork Multi-Realm FerrisKey `v0.10.x` (Default Mainline Auth Plane)**: A single shared pure-Rust `supacloud-ferriskey.service` (`:3333`, backed by an isolated `supacloud_iam` database) isolates project end users by OIDC realm (`/realms/{project_ref}`, mapped seamlessly under `/auth/v1/*`), providing asymmetric **ES256/RS256** JWKS, PKCE `S256`, Dynamic Client Registration (DCR), WebAuthn/Passkey, TOTP MFA, and RFC 8693 Token Exchange. Tenant databases (`supa_<ref>`) retain `auth.uid()`, `auth.jwt()`, and read-only `auth.users` / `auth.identities` projections synced via HMAC-SHA256-signed webhooks, with zero-password-reset UUID-preserving migration from legacy GoTrue `$2a$/$2b$/$2y$` bcrypt hashes (see [authorization-boundary.md](authorization-boundary.md)).
- **Domestic Identity Bridge (`crates/auth-broker`) & Optional SupAuth Federation**: `auth-broker` provides the zero-fork Abyss OIDC federation bridge (WeChat Web/MP, Alipay, DingTalk, WeCom, Feishu) plus native WeChat Mini-Program and Tencent Cloud SMS OTP via RFC 8693; cross-application SSO can also federate against an external or designated owner asymmetric JWKS authority (`SupAuth`).

## 5. Data Gateway, AI Gateway, JIT Access & Worker Supervisor

- **`supacloud-data-gateway` (`127.0.0.1:9112`)**:
  - Evaluates lock-free signed tenant snapshots (`arc-swap`), resolves headerless custom domains, verifies asymmetric JWKS JWTs and constant-time `sb_*` opaque API keys, offloads causal read-replica queries honoring `x-supacloud-min-lsn`, routes synchronous Edge Functions (`30 MiB` body cap), and ingests both `202 Accepted` HTTP tasks and pure-Rust `RMQTT 5.0` IoT device streams directly into tenant-pinned sharded PGMQ queues.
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
- **Default `pgvector` & Cluster-Wide `LOGIN` Audit**: Newly provisioned tenant databases (`supa_<ref>`) enable `pgvector` by default when installed on PostgreSQL 19; compatibility role `supabase_auth_admin` and `pgoutput` logical-replication role `supabase_admin` retain fixed cluster login names, audited live via `GET /v1/system/cluster-login-audit` while all CLI/script entrypoints scrub `PGPASSWORD` / `POSTGRES_PASSWORD` and redact connection URIs.

## 7. Zero-Middleware Multi-Node Cluster (`PeerMesh` + PG 19 CAS), Causal Read Replicas & `RMQTT 5.0` IoT Bridge

When scaling beyond a single host, SupaCloud enforces **zero external coordination middleware** (no etcd, Consul, ZooKeeper, Redis, or external Kafka/RabbitMQ), coordinating nodes exclusively through embedded pure-Rust **`PeerMesh`** and **PostgreSQL 19 fenced leases / CAS tables**:

- **Fenced Singleton Leases & Sub-100ms `pgoutput` WAL Slot Handoff**: Cluster-wide schedulers, reconcilers, and `pgoutput` logical-replication consumers elect active owners via monotonic PostgreSQL 19 `fencing_token` leases, executing cooperative `PeerMesh` replication-slot handoffs in `< 100 ms` during rolling restarts with zero `wal2json` C-plugin coupling.
- **Causal LSN Read-Replica Offload (`x-supacloud-min-lsn`)**: `realtime-gateway` attaches the commit WAL LSN to payloadless `table_invalidated` invalidation ticks; when clients refetch REST/GraphQL with `x-supacloud-min-lsn`, gateways route reads to regional replicas only when replay LSN `>= min_lsn` (falling back to primary otherwise), eliminating stale read-after-write anomalies.
- **Region-Aware Sharded PGMQ, `RMQTT 5.0` Persistence & Cross-Node Gossip**: The pure-Rust `RMQTT 5.0` broker persists hardware MQTT streams with bounded backpressure directly into tenant-pinned federated sharded PG 19 PGMQ cells consumed by region-affine `worker-supervisor` pools, while `PeerMesh` synchronizes Pingap ACME/TLS & static Pages CAS pointers, gossips CRDT AI Gateway token usage counters, and coordinates singleflight JIT database proxy wakeups.

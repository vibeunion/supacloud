# SupaCloud 多租户控制与数据面架构

[English](architecture-multi-tenant.md) | [简体中文](architecture-multi-tenant.zh-CN.md)

> 状态：已落地主干架构（`crates/*` + `packages/*`）
>
> 更新时间：2026-12

SupaCloud 在数据库、进程、加密密钥、网关路由、对象存储与 Worker 执行六个维度严格隔离租户，同时将**控制与自治运维平面**同**高吞吐数据平面**彻底解耦。

## 1. 系统拓扑与保留端口映射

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

| 服务 / systemd 单元 | 默认监听地址 | systemd cgroup 与职责边界 |
| --- | --- | --- |
| `supacloud-edge-gateway.service`（`crates/pingap-edge`） | `:80`、`:443`、Admin `:2019`（本机回环） | 公网 TLS/HTTP 入口、分级限流、CORS、`zstd`/`gzip` 压缩与 Pages `file_server` |
| `supacloud.service`（`crates/platformd`） | `:8080` / `:9090` | 控制面 BFF（`control-bff`）、Web Console（`studio-host`）、`meta-db` 与 Pingap 路由对账 |
| `supacloud-opsd.service`（`crates/opsd`） | `127.0.0.1:9110` | 独立 cgroup；Release Saga v2、Postrust 三级重载门禁、Stage-2 `.aot` 派生、自动 CAS 回滚与定时备份 |
| `supacloud-data-gateway.service`（`crates/data-gateway`） | `127.0.0.1:9112` | 独立 cgroup；签名租户快照鉴权、Functions/Storage/AI 入口、`pgredis`、分布式锁与幂等屏障 |
| `supacloud-worker-supervisor.service`（`crates/worker-supervisor`） | `127.0.0.1:9114` | 独立 cgroup；Worker 池监管、后台异步任务与 DLQ、Cron 定时任务及外发 Webhook |
| `supacloud-edge-runtime.service`（`packages/edge-runtime`） | `127.0.0.1:9005` | 执行 `/proc/self/fd` inode 认证 JS/TS 产物的 Bun Worker 线程池 |
| `supacloud-realtime-gateway.service`（`crates/realtime-gateway`） | `127.0.0.1:4000` | 纯 Rust 逻辑复制 CDC（`wal2json`）、私有频道 RLS、Broadcast 与 Presence |
| `supacloud-image-gateway.service`（`crates/image-gateway`） | 本机媒体服务端口 | 纯 Rust imgproxy 光栅/ICC/C2PA/HDR/PDF（`hayro`/`pdfium`）与可选 `candle` `.safetensors` 视觉推理 |
| `supacloud-jit-gateway.service`（`crates/jit-gateway`） | 按 CIDR 受限的临时端口段 | Just-In-Time 临时 PostgreSQL 数据库代理（支持按需唤醒与 TTL 自动吊销） |
| `supacloud-postrust@<ref>.service` | `127.0.0.1:3100+` | 每项目独立 Postrust `v3.5.0` REST 与只读 Hasura 方言 GraphQL |
| `supacloud-gotrue@<ref>.service` | `127.0.0.1:4100+` | 每项目独立 GoTrue `v2.200.0`（开启 SupAuth 共享认证模式时从属项目不启动本地 GoTrue） |

## 2. 控制平面与自治运维（`platformd` 与 `opsd`）

- **`supacloud-platformd`（`crates/platformd`、`control-bff`、`studio-host`、`meta-db`、`auth-broker`）**：统一开启 `#![forbid(unsafe_code)]` 的控制面 BFF 与 Web Console 宿主，负责项目生命周期、协作者 RBAC（`operations.read`、`operations.manage` 与细粒度能力白名单）、AES-256-GCM 密文存储（运行期强制 `enc:v2:` HKDF-SHA256 + 表/列/行 AAD，`init-db` 自动重加密历史 `enc:v1:`）、动态 `platform_settings`、Pingap 路由收敛以及 HMAC-SHA256 签名的 `data-plane-snapshot.json` 发布。
- **`supacloud-opsd`（`crates/opsd`，`127.0.0.1:9110`）**：编排 `supacloud.release-control.v2` 统一 Release Saga，覆盖 SQL 迁移、Postrust 三级 Schema 重载核验、Stage-2 `.aot` 派生、云函数预热、Pages 原子激活、Cron 收敛、Canary SLO 探针、逆拓扑自动 CAS 回滚、定时平台备份与函数历史版本 GC。详见 [rust-ops-cutover.zh-CN.md](rust-ops-cutover.zh-CN.md)。
- **Web Console（`packages/web-console`）**：基于 SvelteKit + Svelte 5 + Tailwind CSS v4 + `@svadmin/*` 构建的管理控制台，仅通过鉴权后的 `platformd` API 通信，浏览器端绝不接触原始租户数据库凭据或本机守护进程令牌。

## 3. API 驱动的 Pingap 边缘网关（`crates/pingap-edge`）

Pingap 作为受管 systemd 服务运行，全部路由通过 Pingap Edge Gateway Admin API 原子下发（禁止手工编辑线上 `pingap.toml`）：

- 自动下发每项目域名、ACME/Lego 按需 TLS 证书、CORS 响应头、安全头以及可编程每项目分级限流（`PUT /v1/projects/:ref/gateway/rate-limit`）。
- 对 REST/GraphQL 负载（`>= 1 KiB`）启用协商 `zstd`/`gzip` 压缩，同时对 Auth、Storage 上传、云函数 SSE/NDJSON、AI SSE 流与 Realtime WebSocket 保持零缓冲流式透传。
- 直接通过基于内核页缓存的 `file_server` 托管静态前端发布包（自动命中预压缩 `br`/`zstd`/`gzip` 与 `.avif`/`.webp` sidecar，支持按项目配置 `disabled` | `public_versioned` | `public` 缓存策略）。
- 开启项目限流时，自动为 `/storage/v1/render/pdf/*` 与 `/storage/v1/render/video/*` 挂载独立 `media_heavy` 限流档位（`20/s`、`300/m`、`5000/h`）。

## 4. 每租户 Postrust、GoTrue 与 SupAuth 共享认证模式

- **Postrust（`supacloud-postrust@<ref>.service`）**：以 `authenticator_<ref>` 连接 `supa_<ref>` 并通过 `SET LOCAL ROLE` 切换至 `anon`、`authenticated` 或 `service_role`；组件状态（`pause`、`resume`、`restart`、`status`）独立对账，不影响 GoTrue 会话。
- **本地认证模式（默认）**：每个项目运行独立 GoTrue `v2.200.0` 实例，连接 `supa_<ref>.auth` 并使用各自加密保存的 `JWT_SECRET`。
- **SupAuth 共享认证模式（`SUPACLOUD_AUTH_RUNTIME_OWNER_REF=<owner-ref>`）**：由指定主项目统一管理用户、登录源与 OAuth 2.1 客户端，强制采用非对称 **ES256 或 RS256** 签发 JWT（拒绝仅开启 HS256 的主项目）；从属项目将 `/auth/v1` 路由至主项目，通过公开 JWKS 验签，在本地 `supa_<ref>` 库独立维护业务表、成员关系与 RLS。

## 5. 数据网关、AI 网关、JIT 临时访问与 Worker 监管器

- **`supacloud-data-gateway`（`127.0.0.1:9112`）**：
  - 基于无锁 `arc-swap` 签名租户快照校验 JWT 与恒定时间 `sb_*` API Key，转发同步云函数（`30 MiB` 请求体上限）并直接准入 `202 Accepted` PGMQ 异步后台任务。
  - 承载私有 `pgredis` L1 + `LISTEN/NOTIFY` 缓存与限流数据面（[pgredis-runtime.zh-CN.md](pgredis-runtime.zh-CN.md)）。
  - 提供单调 `fencing_token` 分布式租约锁（`/v1/projects/:ref/locks/*`）、四态幂等屏障（`/v1/projects/:ref/idempotency/*`）、SSE 实时日志流（`/v1/projects/:ref/tail`）、Pages 部署预览（`/frontend/v1/projects/:ref/deployments/:id/*`）与免 SSH 远程开发会话（`/v1/projects/:ref/dev-sessions`）。
  - 承载对象存储、一次性原子签名上传、TUS 断点续传、向量桶与零回退项目级外部 S3 绑定（[image-service-imgproxy-compatibility.zh-CN.md](image-service-imgproxy-compatibility.zh-CN.md)）。
- **内置纯 Rust AI 网关（`crates/ai-gateway`，挂载于 `data-gateway`）**：
  - 提供项目级（`/ai/v1/projects/:ref/*`）与 SHA-256 虚拟密钥（`/v1/{chat/completions,responses,messages,embeddings,models}`）端点。
  - 原生互转 OpenAI Chat/Responses、Anthropic Messages（含工具调用、多模态、Thinking 与 Prompt Cache）及 Gemini 协议，内置加权密钥池、按错误分类熔断器、双向 TPM 速率对账、零缓冲 SSE 用量旁路采集、异步流量镜像与有界 `pre_request`/`post_response` 治理钩子。
- **Just-In-Time 数据库临时访问网关（`crates/jit-gateway`）**：按 CIDR 白名单（`AllowedNetworksInput`）签发带审计、按需唤醒（`wake_proxy`）与 TTL 自动吊销的临时 PostgreSQL 代理端口，杜绝团队共享静态数据库密码。
- **`supacloud-worker-supervisor`（`127.0.0.1:9114`）**：监管 Edge Worker 线程池状态机、`429` 公平背压、`compat_epoch >= 2` 准入、后台异步函数 + DLQ、Cron/单次定时任务以及 `v1=` HMAC-SHA256 Webhook Outbox 投递（[edge-runtime-guide.zh-CN.md](edge-runtime-guide.zh-CN.md)）。

## 6. PostgreSQL 隔离与集群级角色边界

- **每租户 `CONNECT` 回收与 Pigsty HBA `samerole` 配对**：开通项目时自动从 `PUBLIC` 与 `supabase_realtime_admin` 回收 `supa_<ref>` 的 `CONNECT` 权限，仅向同名 `NOLOGIN` 组角色 `supa_<ref>` 关联 `authenticator_<ref>` 与 `role_<ref>`，并在 `pg_hba.conf` 中通过 `ensure_pigsty_tenant_hba_rule` 强制 `db: samerole` 配对与兜底拒绝规则。
- **集群级 `LOGIN` 审计**：上游 GoTrue（`supabase_auth_admin`）与 Realtime CDC（`supabase_admin`）要求保留集群级固定登录角色名；平台提供 `GET /v1/system/cluster-login-audit` 在线会话审计，同时在所有脚本入口剥离 `PGPASSWORD` / `POSTGRES_PASSWORD` 并脱敏连接串。

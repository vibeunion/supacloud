# SupaCloud 与 Supabase 对比

[English](supacloud-vs-supabase.md) | [简体中文](supacloud-vs-supabase.zh-CN.md)

SupaCloud 在**项目级客户端协议与开发工作流**上保持与 `@supabase/supabase-js` 的兼容，同时聚焦解决另一个工程命题：在**自有基础设施上高密度、强隔离地运营多个项目**，并原生内建原子发布编排、静态 Pages 托管、后台异步执行与可选的编译期应用治理。

## 1. 运行与运维模型对比

| 能力维度 | SupaCloud 完整平台 | SupaCloud 单文件版（`crates/standalone`） | Supabase Cloud | 官方 Supabase 自托管（Docker） |
| --- | --- | --- | --- | --- |
| 核心运维单元 | 自有 Linux 主机上并发托管多个强隔离项目（`supa_<ref>`） | 单进程单二进制承载一个自包含项目 | 云端托管项目 | 每套 Docker Compose 栈仅对应单个项目 |
| 控制面与 Web 控制台 | 内建纯 Rust `platformd` + Svelte 5 Web Console + `supacloud-admin` | 内建轻量 `/_studio` 本地控制台；无多租户控制面 | 闭源托管控制台与 Management API | 单实例 Studio；无多项目生命周期控制面 |
| 租户隔离边界 | 每项目独立 PostgreSQL 19 数据库、角色、HBA `samerole` 配对、Postrust（`:310x`）、GoTrue（`:410x`）、`enc:v2:` 加密密钥与 Pingap 路由 | 每项目目录独立 `0700` Unix Socket PostgreSQL（`listen_addresses=''`） | 云厂商托管多区域隔离 | 需人工复制整套 Compose 目录并手动错开端口 |
| 数据面网关 | 纯 Rust Pingap 边缘网关 + 无锁签名快照 `supacloud-data-gateway`（`:9112`） | 单进程 Rust 路由器统一承载 REST、Auth、Storage、Realtime 与 `SCR1` Worker | 托管 Kong / Cloudflare 边缘层 | Kong / Vector Docker 容器 |
| 跨面原子发布 | `supacloud-opsd` Release Saga v2 统一编排数据库迁移、Postrust 重载、函数、Pages 与定时任务，支持逆拓扑自动 CAS 回滚 | 本地文件即时热重载 / `supacloud dev` | 数据库迁移与 Edge Functions 分离推送；无内建 Pages 托管 | 需人工重启容器与编写迁移脚本 |
| 前端静态托管 | 内建 SupaCloud Pages（CAS 归档指针、自定义域名、Pingap `file_server` 预压缩与图像旁路、GitHub Webhook） | 开发期本地静态文件服务 | 需依赖外部托管（Vercel、Cloudflare Pages、Netlify） | 需自行额外部署静态托管服务 |
| 异步任务、定时与缓存 | 内聚纯 Rust `worker-supervisor`（异步任务、DLQ、Cron、Webhook Outbox）、PGMQ 与 `data-gateway` `pgredis` L1 + `LISTEN/NOTIFY` 缓存 | 进程内 PGMQ / 异步任务队列与 `SCR1` Bun Worker | `pg_cron`、`pg_net`、Supabase Queues、Edge Function `waitUntil` | 需手工拼装扩展与调度链路 |
| 媒体与文档处理 | 纯 Rust `image-gateway`（`candle` safetensors 视觉模型 + imgproxy URL）及可选 `pdf-helper` / `office-converter` | 共享 `dataplane-core` 存储与图像变换核心 | 托管 imgproxy 图像变换 | 可选独立 imgproxy 容器 |
| 内网离线与国内政企适配 | Ed25519 签名 Linux `amd64`/`arm64` 离线 `.run` 安装包；原生内建微信、支付宝、钉钉 OAuth、腾讯云短信与 SupAuth 共享 JWKS | 零 Docker、零系统 `bun` 依赖的单文件可执行程序 | 仅限公有云联网使用 | 需手工同步离线镜像并自建国内认证代理 |
| 可选编译期应用工程框架 | `@supacloud/app` + `@supacloud/compiler` + `@supacloud/host` + ZModel（`FORCE ROW LEVEL SECURITY` 对账与 239 项 `SCxxxx` 诊断） | 同一套编译产物可直接在 `SCR1` 或 `bun run dev` 中运行 | 需自行选型后端应用框架 | 需自行选型后端应用框架 |

## 2. 协议兼容范围与明确非目标

SupaCloud 对标准 `@supabase/supabase-js` 核心工作流保持实测兼容：

- **REST 与 RPC**：每项目独立运行经源码构建的 Postrust `v6.0.0`（含 `docs/patches/` 中经审计的多 Schema GraphQL 类型名消毒补丁；原 `null` RPC 参数、`+` 查询串解码与 `sqlx 0.9.1` 补丁已由上游原生合入）。
- **只读 GraphQL**：通过 Postrust GraphQL 暴露强类型只读查询面（`GRAPHQL_SURFACE_POLICY`）；写变更统一走 Postrust REST、受治理 RPC 或持久化 `@Command` 接口。
- **身份认证（Auth）**：GoTrue `v2.200.0` 支持 Local 独立认证模式与 SupAuth 非对称 JWKS 共享认证模式，并扩展项目级 OAuth 2.1 / OIDC 服务端及国内 OAuth/短信能力。
- **对象存储（Storage）**：兼容 Supabase 存储桶与对象接口、一次性原子签名上传、TUS 断点续传、向量桶以及项目级独立外部 S3 绑定（严格失败关闭，绝不静默回退全局存储）。
- **实时订阅（Realtime）**：纯 Rust `supacloud-realtime-gateway`（`:4000`，基于内置 PostgreSQL `pgoutput` `CopyBoth` 流式逻辑复制、零 `wal2json` 依赖，提供无行级数据的 `table_invalidated` 失效广播 + `x-supacloud-min-lsn` 因果回源、Local-First Shapes、`yrs` CRDT、私有频道 RLS、广播与在线状态；`SUPACLOUD_REALTIME_ENGINE=container` Elixir 回退与 `postgres_changes` 已退役）。
- **边缘云函数（Edge Functions）**：基于 Bun Worker 线程池（`@supacloud/edge-runtime`）与 `/proc/self/fd` inode 摘要绑定激活，支持 Web 标准 `fetch` 入口、`@supacloud/host` 原生 `Bun.serve` 应用及 `globalThis.Deno` 兼容垫片。

SupaCloud **明确不承诺**复刻 Supabase Cloud 专有商业云特性，包括托管计费与组织市场、跨洲多区域托管只读副本、Logflare/BigQuery 云端分析流水线或 S3 Iceberg 分析桶。

## 3. 选型建议

- 选择 **Supabase Cloud**：希望使用全托管 SaaS、全球边缘节点且不想承担任何宿主机或 PostgreSQL 运维职责。
- 选择 **官方 Supabase 自托管（Docker）**：仅在 Docker 中运行单个项目，且希望直接使用上游容器镜像、保持最小自定义控制面。
- 选择 **SupaCloud 完整平台**：需要数据主权、内网离线或私有云 Linux 部署、在共享硬件上强隔离承载多个项目、统一编排 Pages + Functions + 数据库迁移 Release Saga、集成国内 OAuth/企业统一身份认证，并具备 VictoriaLogs 与 pgBackRest 日常运维闭环。
- 选择 **SupaCloud 单文件版（Standalone）**：需要零 Docker 依赖的单文件程序用于本地 AI 辅助 Vibecoding、每 Git 工作树并发自动化测试或轻量边缘单项目服务。

关于完整运维验收契约与多租户拓扑，请继续阅读[自托管稳定基线](./self-hosted-stable-baseline.zh-CN.md)与[多租户控制与数据面架构](./architecture-multi-tenant.zh-CN.md)。

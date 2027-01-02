# SupaCloud 与 Supabase 及主流 BaaS 竞品对比

[English](supacloud-vs-supabase.md) | [简体中文](supacloud-vs-supabase.zh-CN.md)

SupaCloud 在**项目级客户端协议与开发工作流**上保持与 `@supabase/supabase-js` 的兼容，同时聚焦解决另一个工程命题：在**自有基础设施上零外部中间件、高密度、强隔离地运营多个项目**，并原生内建原子发布编排、静态 Pages 托管、后台异步执行与可选的编译期应用治理。

关于应用工程栈与 **NestJS、AdonisJS v6、Elysia、Fastify** 等 TypeScript 后端框架的机制对比，详见 [主流框架架构对比与选型指南](framework-comparison.zh-CN.md)。

## 1. 与 Supabase（Cloud / 官方 Docker 自托管）的运行与运维对比

| 能力维度 | SupaCloud 完整平台 | SupaCloud 单文件版（`crates/standalone`） | Supabase Cloud | 官方 Supabase 自托管（Docker） |
| --- | --- | --- | --- | --- |
| 核心运维单元 | 自有 Linux 主机上并发托管多个强隔离项目（`supa_<ref>`） | 单进程单二进制承载一个自包含项目 | 云端托管项目 | 每套 Docker Compose 栈仅对应单个项目 |
| 控制面与 Web 控制台 | 内建纯 Rust `platformd` + Svelte 5 Web Console + `supacloud-admin` | 内建轻量 `/_studio` 本地控制台；无多租户控制面 | 闭源托管控制台与 Management API | 单实例 Studio；无多项目生命周期控制面 |
| 租户隔离边界 | 每项目独立 PostgreSQL 19 数据库（默认 `pgvector`）、角色、HBA `samerole` 配对、Postrust（`:310x`）、零分叉多 Realm FerrisKey OIDC（`/realms/{ref}`）、`enc:v2:` 加密密钥与无 Header 自定义域名 Pingap 路由 | 每项目目录独立 `0700` Unix Socket PostgreSQL（`listen_addresses=''`） | 云厂商托管多区域隔离 | 需人工复制整套 Compose 目录并手动错开端口 |
| 数据面网关 | 纯 Rust Pingap 边缘网关 + 无锁签名快照 `supacloud-data-gateway`（`:9112`） | 单进程 Rust 路由器统一承载 REST、Auth、Storage、Realtime 与 `SCR1` Worker | 托管 Kong / Cloudflare 边缘层 | Kong / Vector Docker 容器 |
| 跨面原子发布 | `supacloud-opsd` Release Saga v2 统一编排数据库迁移、Postrust 重载、函数、Pages 与定时任务，支持逆拓扑自动 CAS 回滚 | 本地文件即时热重载 / `supacloud dev` | 数据库迁移与 Edge Functions 分离推送；无内建 Pages 托管 | 需人工重启容器与编写迁移脚本 |
| 前端静态托管 | 内建 SupaCloud Pages（CAS 归档指针、自定义域名、Pingap `file_server` 预压缩与图像旁路、GitHub Webhook） | 开发期本地静态文件服务 | 需依赖外部托管（Vercel、Cloudflare Pages、Netlify） | 需自行额外部署静态托管服务 |
| 异步任务、物联网与缓存 | 内聚纯 Rust `worker-supervisor`（区域亲和异步任务、DLQ、Cron、Webhook Outbox）、纯 Rust `RMQTT 5.0` -> 分片 PGMQ 物联网桥接、零中间件 `PeerMesh` 集群协同与 `data-gateway` `pgredis` L1 + `LISTEN/NOTIFY` `{hashTag}` 缓存 | 进程内 PGMQ / 异步任务队列与 `SCR1` Bun Worker | `pg_cron`、`pg_net`、Supabase Queues、Edge Function `waitUntil` | 需手工拼装扩展与调度链路 |
| 媒体与文档处理 | 纯 Rust `image-gateway`（`candle` safetensors 视觉模型 + imgproxy URL）及可选 `pdf-helper` / `office-converter` | 共享 `dataplane-core` 存储与图像变换核心 | 托管 imgproxy 图像变换 | 可选独立 imgproxy 容器 |
| 内网离线与国内政企适配 | Ed25519 签名 Linux `amd64`/`arm64` 离线 `.run` 安装包；零分叉多 Realm FerrisKey `v0.10.x` OIDC（存量 GoTrue 零改密平迁）、Abyss 联邦桥（微信/支付宝/钉钉/企微/飞书）、小程序与腾讯云短信 OTP | 零 Docker、零系统 `bun` 依赖的单文件可执行程序 | 仅限公有云联网使用 | 需手工同步离线镜像并自建国内认证代理 |
| 可选编译期应用工程框架 | `@supacloud/app` + `@supacloud/compiler` + `crates/app-compiler` + `@supacloud/host` + ZModel（`FORCE RLS`、`SC4255` 索引与 `EXPLAIN` 门禁及 277 项 `SCxxxx` 诊断） | 同一套编译产物可直接在 `SCR1` 或 `bun run dev` 中运行 | 需自行选型后端应用框架 | 需自行选型后端应用框架 |

## 2. 横向 BaaS 竞品全景对比（Appwrite、PocketBase、Convex / Firebase）

除 Supabase 外，团队在选型一体化后端平台时常评估 **Appwrite**、**PocketBase** 以及 **Convex / Firebase**。它们的核心工程权衡与 SupaCloud 的结构优势如下：

| 对比维度 | SupaCloud | Appwrite | PocketBase | Convex / Firebase |
| --- | --- | --- | --- | --- |
| **数据库底座与生态开放度** | 原生 **PostgreSQL 19**（完整 SQL、扩展、窗口函数、`pgvector`、逻辑复制与标准备份工具链） | MariaDB（通过文档集合抽象屏蔽底层关系能力，难以直接发挥原生 SQL 与 RLS 优势） | 嵌入式单文件 **SQLite**（读性能优异，但受单写节点并发吞吐与水平扩展上限约束） | 专有闭源文档/响应式存储引擎（放弃标准 SQL 与数据零成本迁出能力） |
| **运行时与中间件栈复杂度** | **零外部中间件**：纯静态编译 Rust 守护进程 + PostgreSQL 19 + Bun，免 Redis、免 Kong、免消息中间件 | PHP / Swoole + MariaDB + Redis + Traefik + 多个异步 Worker 容器，单机内存底噪较高 | 单 Go 可执行文件，零外部依赖（SupaCloud `Standalone` 提供同级单文件体验并保留真 PostgreSQL 内核） | 纯公有云托管服务，不支持物理隔离内网与完整多租户私有部署 |
| **数据隔离与权限证明** | 数据库内核级 **`FORCE ROW LEVEL SECURITY`** + 编译期 `SC4235` InitPlan 与在线 Catalog 对账，绕过应用层直连仍受租户与行级策略保护 | 应用层集合/文档权限校验（依赖 PHP 网关层拦截，非数据库引擎内核强制） | 应用层规则表达式（SQLite 无原生多角色 RLS） | 应用层规则脚本或专有查询函数隔离 |
| **复杂业务编码与慢查询防护** | Rust Oxc + TS 7.1 `contentMapper` 支持 `.linq` / `.read.sql` / `@Command`，在**编译期**通过 `SC4255` 拦截无索引全表扫描（`Seq Scan`）与外排退化 | 云函数以独立容器/运行时松散挂载，无跨应用与数据库的统一静态编译门禁 | Go 钩子或嵌入式 JS VM 扩展，缺少大型模块化单体静态 DI 与 SQL 执行计划门禁 | Convex 提供强类型 TS 函数，但锁定专有索引 API 且不支持复杂关系联表与聚合 SQL |
| **内网离线交付与政企生态** | Ed25519 签名 Linux `amd64`/`arm64` 离线包、原生微信/支付宝/钉钉/国内短信与统一 SupAuth JWKS | 依赖 Docker 镜像同步，国内企业认证需自行二次开发适配 | 适合轻量工具或小型内部单项目，无多项目企业级控制面与统一备份编排 | 无法在无外网或主权合规内网落地 |

## 3. 协议兼容范围与明确非目标

SupaCloud 对标准 `@supabase/supabase-js` 核心工作流保持实测兼容：

- **REST 与 RPC**：每项目独立运行经源码构建的 Postrust `v6.0.0`（含 `docs/patches/` 中经审计的多 Schema GraphQL 类型名消毒补丁；原 `null` RPC 参数、`+` 查询串解码与 `sqlx 0.9.1` 补丁已由上游原生合入）。
- **只读 GraphQL**：通过 Postrust GraphQL 暴露强类型只读查询面（`GRAPHQL_SURFACE_POLICY`）；写变更统一走 Postrust REST、受治理 RPC 或持久化 `@Command` 接口。
- **身份认证（Auth）**：零分叉多 Realm FerrisKey `v0.10.x`（`:3333`，独立 `supacloud_iam` 库）按 `/realms/{project_ref}` 隔离项目（网关兼容 `/auth/v1/*`，支持存量 GoTrue 零改密原 UUID 平迁），原生提供 Passkey/TOTP/DCR/RFC 8693、Abyss 国内身份源联邦（微信/支付宝/钉钉/企微/飞书）、微信小程序、腾讯云短信 OTP 及可选外部 SupAuth 非对称 JWKS 联邦。
- **对象存储（Storage）**：兼容 Supabase 存储桶与对象接口、一次性原子签名上传、TUS 断点续传、向量桶以及项目级独立外部 S3 绑定（严格失败关闭，绝不静默回退全局存储）。
- **实时订阅（Realtime）**：纯 Rust `supacloud-realtime-gateway`（`:4000`，基于内置 PostgreSQL `pgoutput` `CopyBoth` 流式逻辑复制、零 `wal2json` 依赖，提供无行级数据的 `table_invalidated` 失效广播 + `x-supacloud-min-lsn` 因果回源、Local-First Shapes、`yrs` CRDT、私有频道 RLS、广播与在线状态；`SUPACLOUD_REALTIME_ENGINE=container` Elixir 回退与 `postgres_changes` 已退役）。
- **边缘云函数（Edge Functions）**：基于 Bun Worker 线程池（`@supacloud/edge-runtime`）与 `/proc/self/fd` inode 摘要绑定激活，支持 Web 标准 `fetch` 入口、`@supacloud/host` 原生 `Bun.serve` 应用及 `globalThis.Deno` 兼容垫片。

SupaCloud **明确不承诺**复刻 Supabase Cloud 专有商业云特性，包括托管计费与组织市场、跨洲多区域托管只读副本、Logflare/BigQuery 云端分析流水线或 S3 Iceberg 分析桶。

## 4. 选型建议

- 选择 **Supabase Cloud / Convex / Firebase**：希望使用全托管公有云 SaaS、全球边缘节点，无私有化数据主权要求且不想承担任何宿主机或数据库运维职责。
- 选择 **官方 Supabase 自托管（Docker）或 Appwrite**：仅在 Docker 中运行单个中小型项目，且习惯使用多容器 Compose 编排。
- 选择 **PocketBase**：构建并发写入规模较小、单 SQLite 文件即可承载的个人工具或嵌入式微型单项目应用。
- 选择 **SupaCloud 完整平台**：需要数据主权、内网离线或私有云 Linux 部署、在共享硬件上零中间件强隔离承载多个 PostgreSQL 19 项目、统一编排 Pages + Functions + 数据库迁移 Release Saga、集成国内 OAuth/企业统一身份认证，并借助编译期治理保障中大型团队与 AI Vibecoding 交付质量。
- 选择 **SupaCloud 单文件版（Standalone）**：需要与 PocketBase 同级轻量的零 Docker 单文件程序，但同时要求底层是真正的 PostgreSQL 数据库、完整 RLS 隔离与同一套可无缝晋级至生产多租户平台的编译产物。

关于完整运维验收契约与多租户拓扑，请继续阅读[自托管稳定基线](./self-hosted-stable-baseline.zh-CN.md)、[多租户控制与数据面架构](./architecture-multi-tenant.zh-CN.md)与[主流框架架构对比指南](./framework-comparison.zh-CN.md)。

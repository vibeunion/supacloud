# SupaCloud 文档中心

[English](./README.md) | [简体中文](./README.zh-CN.md)

本索引汇总 SupaCloud 自托管多项目平台（`crates/*`）、可选编译期应用工程栈（`packages/*`）与单文件版运行时（`crates/standalone`）的全部现行官方手册。`docs/` 与 `docs/architecture/` 下的全部 38 篇技术手册均提供简体中文（`*.zh-CN.md`）与英文（`*.md`）双语对照版本。

## 1. 产品总览与边界定位

- [项目全景介绍](./project-introduction.zh-CN.md) — 基于 30 个纯 Rust Crates 与 22 个 TypeScript Packages 的总体架构、核心子系统、关键工作流、部署形态与能力边界 ([English](./project-introduction.md))
- [自托管稳定基线](./self-hosted-stable-baseline.zh-CN.md) — 首要支持组合（Ubuntu 24.04 LTS `amd64`、Pigsty `v4.7.0` / PostgreSQL 19）、四道验收门、证据状态与租户隔离核查表 ([English](./self-hosted-stable-baseline.md))
- [SupaCloud 与 Supabase 及主流 BaaS 竞品对比](./supacloud-vs-supabase.zh-CN.md) — SupaCloud 完整平台、单文件版与 Supabase（Cloud / Docker 自托管）、Appwrite、PocketBase、Convex / Firebase 在多租户隔离、零外部中间件、原子发布与离线政企能力上的对比 ([English](./supacloud-vs-supabase.md))
- [SupaCloud 与 NestJS / AdonisJS / Elysia / Fastify / .NET Metalama 架构对比与 AOP 语法全景对照](./framework-comparison.zh-CN.md) — 静态零容器 DI、8 层 Metalama Fabric、零 `eval` Native AOT、`.linq`/`.logdef` 语言拓展、`SC4255` 复合索引门禁的十维架构对比，以及与 **.NET Metalama / NestJS 12 / AdonisJS v6 / Elysia 2 (with IoC)** 的 **16 维 AOP 支持矩阵与同场景完整语法对照** ([English](./framework-comparison.md))
- [Supabase 零停机平迁与原生微信认证升级指南](./supabase-migration.zh-CN.md) — 两阶段标准迁移操作单：第一阶段原样导入 `JWT_SECRET` 与跨 `ref` 旧密钥（`legacy_jwt_ref`）、完整保留 `auth.users` UUID、`/rest/v1/rpc/*` 及 `1883` 现场硬件 MQTT；第二阶段双轨平滑升级至纯 Rust `/auth/v1/wechat/*` 与 `sb_publishable_*` ([English](./supabase-migration.md))
- [存量业务项目零重置密码迁移至 FerrisKey OIDC 2.1 + PKCE 操作手册](./ferriskey-oidc-migration.zh-CN.md) — `bun run migrate:ferriskey` 分阶段引导脚本、Dry-Run 哈希与角色审计、保留原 `sub` UUID 的在线 `$2a$`/`$2b$`/`$2y$` `bcrypt` 导入、`@supacloud/js` PKCE 与 `@supacloud/host` ES256 改造模板及三网关 `410 UPGRADE_TO_OIDC_PKCE` 验收 ([English](./ferriskey-oidc-migration.md))

## 2. 平台架构与编译期规范

- [Rust 工作区与 30 个 Crates 参考手册](../crates/README.md) — 全部 30 个纯 Rust Crate（含 `crates/app-compiler` Oxc AST 引擎）职责、端口、`supacloud-platformd` 多角色特性门控、静态 musl 构建约束与聚焦 Cargo 测试命令
- [TypeScript 工作区与 22 个 Packages 参考手册](../packages/README.md) — 全部 22 个 TypeScript 包分层边界、依赖铁律、已退役包替代映射与单包校验命令
- [多租户控制与数据面架构](./architecture-multi-tenant.zh-CN.md) — `platformd` / `control-bff`、`opsd`（`:9110`）、`data-gateway`（`:9112`）、`worker-supervisor`（`:9114`）、纯 Rust `pgoutput` Realtime（`Shapes` + `yrs` CRDT）、零中间件 `PeerMesh` + PG 19 CAS 集群协同、`RMQTT 5.0` -> 分片 PGMQ、无 Header 自定义域名 Pingap、共享多 Realm FerrisKey `v0.10.x`（`:3333`）与每租户 Postrust（`:310x`）、`enc:v2:` 密钥信封与 `pg_hba.conf` `samerole` 隔离机制 ([English](./architecture-multi-tenant.md))
- [Rust 自治运维与 Release Saga（`supacloud.release-control.v2`）](./rust-ops-cutover.zh-CN.md) — 统一发布状态机、Postrust 三级 Schema 重载门禁、逆拓扑自动 CAS 回滚、静态 musl 构建产物与停机切流操作单 ([English](./rust-ops-cutover.md))
- [静态 DI、双层 AOT 代码生成与边界 AOP 规范](./architecture/static-aop.zh-CN.md) — 冻结运行期契约、Angular 风格构造器静态依赖注入语义、单态零反射代码生成与单一持久化 Command 边界 ([English](./architecture/static-aop.md))
- [双模式 AOT 治理与 Stage-2 二进制派生规范](./architecture/tiered-aot-governance.zh-CN.md) — 兼容模式 JSC 字节码与类型保留 Native AOT（强制 `bundle/index.aot.ts` 侧车）、`derive-binary --tier`（`compatible` | `aot-compatible` | `native-aot`、`--pgo-auto`）及 `opsd` Stage-2 节点沙箱派生 ([English](./architecture/tiered-aot-governance.md))
- [Metalama 编译期 Fabric 对齐与架构上限（Waves 2–6 终局闭环）](./architecture/metalama-alignment.zh-CN.md) — 8 层特化度级联、DI 内置切面、`@Internal`/`@Closed`/`includeDerivedTypes`/`@Immutable` 代码即架构、命名 `CachingProfile` + `L1+L2` + `{hashTag}` 同槽缓存、6 项只读编译器 MCP 工具与 SARIF/HTML 自省，以及五项硬架构上限 ([English](./architecture/metalama-alignment.md))
- [PostgreSQL Database Contract 与双账本边界](./architecture/database-contract.zh-CN.md) — 模型无关的数据库契约、四类数据访问入口（`model-command`、`postrust-read`、`governed-sql`、`legacy-rpc`）及平台与业务命令账本隔离 ([English](./architecture/database-contract.md))
- [ZenStack v3 ZModel 与 Bun SQL 适配器架构](./architecture/zenstack-upgrade.zh-CN.md) — `@supacloud/db-zenstack` 分层、Schema 感知的 `($N::text)::jsonb` 参数防双重序列化、身份绑定只读与事务门面、`pg_proc` 强校验 SQL 函数桥接及 ZModel 策略向 PostgreSQL RLS 的确定性投射 ([English](./architecture/zenstack-upgrade.md))
- [只读 GraphQL 数据目录与写入边界](./architecture/graphql-mutation-boundary.zh-CN.md) — Postrust GraphQL 只读暴露策略（`GRAPHQL_SURFACE_POLICY`）与受治理写入分流 ([English](./architecture/graphql-mutation-boundary.md))

## 3. 安装部署、运行档次、环境变量与日常运维

- [部署档次选型指南](./deployment-profiles.zh-CN.md) — `pigsty`（多项目生产基线）、`podman`（单机默认档次）、`solo`、`standalone`（`SCR1` 单文件版）与外部集群交接边界 ([English](./deployment-profiles.md))
- [Podman 单机边界与集群交接](./podman-cluster-migration.zh-CN.md) — Quadlet/systemd 单机运维范围及向外部高可用 PostgreSQL / S3 演进的交接步骤 ([English](./podman-cluster-migration.md))
- [内网离线安装与升级手册](./offline-airgap-delivery.zh-CN.md) — Ed25519 签名的 Linux `amd64`/`arm64` `.run` 自解压包与 `.tar.xz` 归档、离线验签、安装升级与回滚流程 ([English](./offline-airgap-delivery.md))
- [平台安装与运维手册](./platform-operations.zh-CN.md) — 官方引导安装、四层免 SSH 日常运维平面、独立临时 systemd 升级事务、pgBackRest 备份与灾备恢复边界 ([English](./platform-operations.md))
- [环境变量、配置文件与运行参数全量手册](./environment-reference.zh-CN.md) — 覆盖 `config.env` / `/etc/supabase/install.env`、Rust 守护进程参数、显式 `.env.supacloud.<name>` / `supacloud.json` 解析优先级、项目级 `enc:v2:` 密钥与前端 `envSchema` ([English](./environment-reference.md))
- [PostgreSQL 19 与 Pigsty v4.7 升级操作单](./postgres-major-upgrade.zh-CN.md) — Pigsty `v4.7.0` / PostgreSQL 19 版本锁定、前置预检、`18 -> 19` 跨大版本升级演练与回滚边界 ([English](./postgres-major-upgrade.md))
- [Postrust v6.0.0 运行时锁定与生命周期](./postrust-v6.0.0-adoption.zh-CN.md) — `docs/patches/` 补丁收敛说明、组件级暂停/恢复/重载对账、OpenAPI Schema 收敛检查与 REST 兼容性说明 ([English](./postrust-v6.0.0-adoption.md))
- [可观测性、VictoriaLogs 与 Prometheus 指标](./observability.zh-CN.md) — VictoriaLogs 日志持久化、Prometheus 采集端点、SSE 实时日志流与外部日志 Drain 配置 ([English](./observability.md))
- [SLO 告警处置单与请求/任务全链路追踪](./request-task-tracing.zh-CN.md) — 对应 `supacloud-slo.rules.yml` 全部十项线上告警排查手册、五大紧急止血三命令单，以及跨 HTTP、队列与异步任务的链路追踪上下文 ([English](./request-task-tracing.md))
- [配置模板与运维目录参考](./supacloud.yml.example) — 平台运行配置示例、[项目引导最小输入示例](./project-bootstrap.yml.example)、[宿主机配置模板（`infra/`）](../infra/README.md)、[监控与 systemd 资产（`infrastructure/`）](../infrastructure/README.md)、[构建与门禁脚本（`scripts/`）](../scripts/README.md) 与 [辅助工具目录（`tools/`）](../tools/README.md)

## 4. CLI、持续交付、边缘运行时与持久化编排

- [统一 CLI 与 MCP 参考手册](./cli-guide.zh-CN.md) — 默认纯 Rust 原生运行的 `supacloud`、`supacloud-admin` 与 `supacloudctl`、`supacloud-standalone`、`supacloud-compiler`（34 项子命令，含 `--sarif`、`aspects --html/--workspace` 与 `mcp-tool`）、原子函数清单发布及含 6 项只读编译器分析工具的本地/远端 MCP 服务 ([English](./cli-guide.md))
- [前端静态托管与受管 SSR（SupaCloud Pages）](./frontend-hosting.zh-CN.md) — 不可变归档哈希、CAS 原子激活、自定义域名与证书、Pingap `file_server` 预压缩与图像旁路、`/_supacloud/runtime-config.json`、`supacloudVitePlugin` 及 GitHub Webhook 自动发布 ([English](./frontend-hosting.md))
- [Edge Runtime、后台异步函数、定时任务与 Realtime](./edge-runtime-guide.zh-CN.md) — Bun Worker 线程池（锁定 `compat_epoch >= 2`）、`/proc/self/fd` 文件描述符绑定激活、`600 MiB` 多文件函数包准入、`worker-supervisor` 异步任务与 DLQ、Cron 定时调度、PGMQ 队列、Webhook Outbox 与 Rust Realtime 网关 ([English](./edge-runtime-guide.md))
- [持久化命令、业务状态机与审批工作流](./approval-durable.zh-CN.md) — `@supacloud/commands`、`@supacloud/approval`、ZModel `supacloud:transitions` / `supacloud:approval` 声明式状态机、Maker-Checker 双人复核与单一执行所有者准则（[English](./approval-durable.md) · [Outbox 示例](./examples/outbox/README.md)）

## 5. 应用工程、Vibecoding 与数据库治理

- [应用开发框架与原生宿主手册](./application-framework.zh-CN.md) — `crates/app-compiler`（Rust Oxc 数据面）、`@supacloud/app`、`@supacloud/compiler`（TS 7.1 `contentMapper` `.linq`/`.logdef` 强类型指标）、`@supacloud/host`（零 Elysia 原生 `Bun.serve`）、`production: true` 启动门禁、Effect 错误契约、双模式 `PublishAot`（`publishAot: false | true`）及 `@supacloud/testing` ([English](./application-framework.md))
- [Vibecoding 黄金路径与 AI 协作规范](./vibecoding-golden-paths.zh-CN.md) — `< 4 KB` `.supacloud/ai-digest.md` 上下文导航、6 项只读编译器 MCP 工具、`aspects --html` / `--sarif` 离线审查、ZModel 全栈代码生成与每工作树 Standalone 闭环 ([English](./vibecoding-golden-paths.md))
- [数据库治理、ZModel RLS 与环境晋级](./database-governance.zh-CN.md) — `@supacloud/db` 运行期与治理入口拆分、`db/modules.ts` 声明式目录、`FORCE ROW LEVEL SECURITY`、`SC4255` B-tree 复合索引 QuickFix 与 PGlite/PG `EXPLAIN` 退化检测及迁移晋级流 ([English](./database-governance.md))
- [兼容性、弃用诊断与自动退役策略](./compatibility-and-deprecation-policy.zh-CN.md) — 分层兼容窗口、已完成物理退役的 `SC9001`–`SC9009` 与常驻 `supacloud-compiler migrate --write` 自动迁移、Edge Runtime `compat_epoch >= 2` 窗口、`enc:v2:` 密钥重封装及网关零流量切换门禁 ([English](./compatibility-and-deprecation-policy.md))
- [编译器诊断码参考（`SC1xxx`–`SC8xxx`）](./errors/README.md) — 自动生成的全部 260 项现行编译期、架构/数据库治理与类型安全诊断码说明、违规反例与修复指引

## 6. 身份鉴权、私有缓存、存储媒体与客户端 SDK

- [身份认证、零分叉 FerrisKey OIDC、国内登录与 ReBAC v1.2 授权边界](./authorization-boundary.zh-CN.md) — 共享多 Realm FerrisKey `v0.10.x`（`:3333`，支持存量 GoTrue 零改密平迁）、Passkey/TOTP/DCR/RFC 8693、Abyss 联邦桥（微信/支付宝/钉钉/企微/飞书）、小程序与腾讯云短信 OTP、可选外部 SupAuth JWKS、协作者 RBAC 及编译期 ReBAC v1.2（`SC4040`–`SC4043`） ([English](./authorization-boundary.md))
- [FerrisKey 多 Realm OIDC 2.1 + PKCE 迁移操作单](./ferriskey-oidc-migration.zh-CN.md) — 单租户 GoTrue 向共享 Zero-Fork FerrisKey `v0.10.2`（`supacloud_iam`）切流流程、双库 SHA-256 灾备预检与十万级用户 `ferris-ctl` 离线批量导入 ([English](./ferriskey-oidc-migration.md))
- [私有缓存与限流数据面（`pgredis`）](./pgredis-runtime.zh-CN.md) — 内聚于 `supacloud-data-gateway` 的零拷贝 L1 缓存、PostgreSQL `LISTEN/NOTIFY` 事务一致性失效、命名 `CachingProfile` 二级 `L1+L2` 容错缓存、`clusterHashTag` 同槽标签内聚与四类限流器 ([English](./pgredis-runtime.md))
- [对象存储、项目级 S3 与纯 Rust Candle 媒体服务](./image-service-imgproxy-compatibility.zh-CN.md) — 项目级外部 S3 绑定、TUS 断点续传、向量桶、imgproxy 兼容图像变换、纯 Rust `candle` safetensors 视觉模型及可选 `pdfium` / Office 文档转换 ([English](./image-service-imgproxy-compatibility.md))
- [客户端与前端 SDK 集成手册](./supacloud-js.zh-CN.md) — 基于 `@supabase/supabase-js` 的 `@supacloud/js`、强类型生成客户端、`@supacloud/query` 标签与 Realtime 自动失效、`@supacloud/app-svelte` 及 SVAdmin 零 `any` 数据源对接 ([English](./supacloud-js.md))

## 7. 性能基准与文档维护

- [框架层性能对比测试方案](./framework-performance-benchmark.zh-CN.md) — 云端 CI 4 核固定环境、Hono 5 / Elysia 2 / Gin / Fastify / NestJS 同契约校验口径与双负载驱动复现方法 ([English](./framework-performance-benchmark.md))
- [README 架构配图维护说明](./readme-visuals.zh-CN.md) — `docs/assets/readme/labels.json` 三语标签维护、确定性 SVG 渲染与 `check-readme-docs.mjs` 校验命令 ([English](./readme-visuals.md))
- [多语言翻译与同步策略](./translation-policy.zh-CN.md) — 英文权威源与简体中文、西班牙语首页及配图的同步规则 ([English](./translation-policy.md))

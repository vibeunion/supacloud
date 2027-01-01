# SupaCloud 项目全景介绍

[English](project-introduction.md) | [简体中文](project-introduction.zh-CN.md)

本文基于仓库当前主线源码（30 个纯 Rust Crates 与 22 个 TypeScript Packages）编写，供研发成员、平台运维与架构评审人员快速把握 SupaCloud 的产品定位、子系统拓扑、关键工作流与验收边界。具体发布版本与生产主机验收结论以 `.release-please-manifest.json`、GitHub Releases 清单及带日期的实机验收记录为准。

## 1. 产品定位

SupaCloud 是一个**自托管多项目应用平台**，让团队在自有服务器或私有云上统一创建、隔离、发布、观测和恢复多个 Supabase 兼容项目。

官方自托管 Supabase 侧重于启动单套服务；SupaCloud 则把多租户长期运营所需的平台工程能力收敛为一套闭环系统：

- 每个项目拥有独立 PostgreSQL 19 数据库（`supa_<ref>`，默认启用 `pgvector`）、独立数据库角色、独立 Postrust 进程、零分叉多 Realm FerrisKey `v0.10.x` OIDC 边界（`/realms/{project_ref}`）、独立 `enc:v2:` HKDF-SHA256 + AAD 密码学信封与无 Header 自定义域名 Pingap 路由；
- 纯 Rust 控制与数据平面（`platformd`、`opsd`、`data-gateway`、`worker-supervisor`、`realtime-gateway`）将租户控制编排、Release Saga 原子发布、零中间件 `PeerMesh` + PG 19 CAS 多节点协同、`pgoutput` Realtime（`Shapes` + `yrs` CRDT）、`RMQTT 5.0` -> 分片 PGMQ 物联网桥接与异步工作流监管解耦到独立 systemd 守护进程；
- Web Console（Svelte 5 + `@svadmin/*`）以及默认纯 Rust 原生运行的开发者 CLI（`supacloud`）、运维 CLI（`supacloud-admin`）与统一分发器（`supacloudctl`）覆盖日常交付与四层免 SSH 运维；
- 可选的编译期应用工程层（`crates/app-compiler` + `@supacloud/app` + `@supacloud/compiler` + `@supacloud/host` + ZModel）把架构约束、静态依赖注入、Metalama 风格编译期切面、`.linq`/`.logdef` 语言拓展、260 项 `SCxxxx` 诊断（含 `SC4255` 复合索引与 `EXPLAIN` 门禁）与行级安全策略前移到编译阶段；
- 独立的纯 Rust 单文件运行时（`supacloud-standalone`）在单个可执行文件内集成私有 Unix Socket PostgreSQL、Rust Realtime、`/_studio` 与内嵌 `SCR1` Bun Worker，满足本地开发、每工作树 CI 与小型单项目部署。

## 2. 三个互补的产品层次

以下形态服务于不同运行边界，不是可互换的版本：

| 层次 | 定位与职责 | 是否运行完整平台所必需 |
| --- | --- | --- |
| **Full Platform** | 主产品：多项目控制面、数据网关、Pingap 边缘路由、原子发布、可观测性、升级与灾备恢复 | 必需 |
| **Web Console / `supacloud` / `supacloud-admin`** | 标准人类与自动化操作入口，日常研发与平台治理无需 SSH 登录宿主机或访问平台源码 | 必需 |
| **应用工程栈（`@supacloud/app` / `compiler` / `host` / `db*`）** | 可选的 TypeScript + ZModel 编译期治理层，输出零反射静态 AOT 代码与强类型客户端 | 非必需（标准 `@supabase/supabase-js` 项目可直接运行在平台上） |
| **SupaCloud Standalone（`crates/standalone`）** | 独立的纯 Rust 单文件单项目运行时 | 独立产品，不作为多项目平台的生产验收证据 |

## 3. 总体架构与进程拓扑

```text
┌────────────────────────────────────────────────────────────────────────────┐
│                               操作与开发入口                                │
│    Web Console (SvelteKit 5)     supacloud     supacloud-admin     MCP     │
└─────────────────────────────────────┬──────────────────────────────────────┘
                                      │ HTTPS / Admin Key / Project Key
┌─────────────────────────────────────▼──────────────────────────────────────┐
│                     纯 Rust 控制与自治运维面 (crates/*)                      │
│  supacloud-platformd (control-bff + studio-host + meta-db, :8080/:9090)    │
│    ├─ 租户生命周期、enc:v2: 密钥库、组织协作者 RBAC、Pingap 路由与设置对账   │
│  supacloud-opsd (:9110, 独立 cgroup)                                        │
│    ├─ Release Saga v2 状态机、Postrust 三级 Schema 重载门禁、自动 CAS 回滚   │
│    └─ Stage-2 二进制派生、定时自动备份、函数历史版本有界保留与对账控制       │
└──────────────┬──────────────────────────────────────────┬──────────────────┘
               │ Admin API JSON 发布                       │ 签名数据面快照 / 任务调度
┌──────────────▼────────────────────┐      ┌──────────────▼──────────────────┐
│   Pingap Edge Gateway (:80/:443)  │      │ supacloud-worker-supervisor     │
│   (`crates/pingap-edge`)          │      │ (:9114, 独立 cgroup)            │
│   ├─ ACME TLS / Gzip / Zstd       │      │ ├─ Worker 生命周期与隔离检疫     │
│   ├─ 项目级限流 / CORS / 安全头    │      │ ├─ 异步后台函数与 DLQ 投递       │
│   └─ Pages 静态预压缩与 Sidecar   │      │ ├─ Cron / One-Shot 定时调度器    │
└────┬─────────┬────────────────────┘      │ └─ Webhook Outbox 签名分发器     │
     │         │                           └──────────────┬──────────────────┘
     │         │ /functions/v1*, /storage/v1*, /internal  │
     │         ▼                                          ▼
     │  ┌────────────────────────────────────┐   ┌───────────────────────────┐
     │  │ supacloud-data-gateway (:9112)     │   │ Edge Runtime (:9005)      │
     │  │ ├─ 无锁签名租户快照与 sb_* / JWT    │   │ (`packages/edge-runtime`) │
     │  │ ├─ 内聚 pgredis L1 + NOTIFY 缓存   │   │ ├─ Bun Worker 线程池       │
     │  │ ├─ 分布式锁与四态幂等屏障           │   │ └─ /proc/self/fd 摘要绑定 │
     │  │ └─ Storage / TUS / 向量桶 / 媒体路由│   └───────────────────────────┘
     │  └──────┬─────────────────────────────┘
     ▼         ▼
┌─────────────────────┐  ┌─────────────────────────┐  ┌──────────────────────┐
│ Postrust (:310x)    │  │ FerrisKey v0.10 (:3333) │  │ Rust 专项数据面服务   │
│ 每项目独立进程      │  │ 零分叉多 Realm OIDC     │  │ ├─ realtime-gateway  │
│ REST + 只读 GraphQL │  │ Abyss 联邦 / 国内登录   │  │ ├─ image-gateway     │
└──────────┬──────────┘  └────────────┬────────────┘  │ └─ jit / ai-gateway  │
           ▼                          ▼               └──────────┬───────────┘
┌────────────────────────────────────────────────────────────────▼───────────┐
│                 PostgreSQL 19 基础设施（Pigsty v4.7.0 基线）                │
│     每项目独立数据库 supa_<ref> · HBA samerole 配对 · RLS · RPC · PGMQ      │
└────────────────────────────────────────────────────────────────────────────┘
```

### 3.1 纯 Rust 控制与数据平面（30 个 Crates）

仓库 `crates/` 工作区采用 `#![forbid(unsafe_code)]` 与 Linux 静态 musl（`mimalloc` 分配器、2 MiB 线程栈）构建，目标生产服务器无需安装 `rustc` 或 `cargo`：

| 分组 | 核心 Crates | 职责边界 |
| --- | --- | --- |
| 统一宿主与控制面 | `platformd`、`control-bff`、`studio-host`、`meta-db`、`auth-broker` | 多角色（Multicall）平台主二进制、项目与组织 RBAC BFF、零分叉多 Realm FerrisKey OIDC 对账与 Abyss/微信/短信 RFC 8693 联邦桥、`PeerMesh` + PG 19 CAS 集群协同、Web Console 宿主、元数据库迁移与 `enc:v2:` HKDF-SHA256 + AAD 密钥库 |
| 自治发布与运维 | `opsd`、`ops-tooling`、`installer`、`repo-doctor` | `127.0.0.1:9110` Release Saga v2 编排、双模式 Stage-2 节点级 `.aot` 派生、Postrust 三级 Schema 重载门禁、逆拓扑自动 CAS 回滚、主机升级锁、Sigstore/Ed25519 离线验签、pgBackRest 备份验收与健康巡检 |
| 高吞吐数据网关 | `data-gateway`、`dataplane-core`、`fs-authority` | `127.0.0.1:9112` 无锁签名快照租户表、无 Header 自定义域名与非对称 JWKS / `sb_*` 校验、`x-supacloud-min-lsn` 因果读副本路由、`pgredis` L1 + `{hashTag}` 缓存限流、纯 Rust `RMQTT 5.0` -> 分片 PGMQ 物联网桥、Storage / TUS / 向量桶及 `O_NOFOLLOW` 原子文件写入 |
| 执行与边缘网关 | `worker-supervisor`、`edge-supervisor`、`pingap-edge`、`jit-gateway`、`ai-gateway` | `127.0.0.1:9114` 区域亲和 Worker 监管与检疫（`compat_epoch >= 2`）、异步后台函数、Cron 定时任务、Webhook Outbox、分布式 ACME/TLS CAS 同步的受管 Pingap 边缘网关、Singleflight JIT 数据库代理与 CRDT 用量汇聚 AI 网关 |
| 实时与媒体处理 | `realtime-gateway`、`realtime-core`、`image-gateway`、`image-core`、`pdf-helper`、`office-converter` | 默认 `:4000` 纯 Rust `pgoutput` v1 `CopyBoth` 逻辑复制 Realtime 网关（零 `wal2json`、亚百毫秒 `PeerMesh` 槽位交接、`Shapes` 与 `yrs` CRDT）、imgproxy 图像变换、纯 Rust `candle` safetensors 视觉推理以及可选 `pdfium` / Office 转换 |
| 原生 CLI、Oxc 编译器与单文件版 | `cli`、`admin-cli`、`db-governance`、`app-compiler`、`standalone`、`contracts`、`runtime-core` | 默认纯 Rust 原生 `supacloud` / `supacloud-admin` / `supacloudctl` CLI、多核 Rust Oxc AST 语法治理与 `.linq`/`.logdef` 转译引擎（`app-compiler`）、SQL 治理 CLI、单文件 `supacloud-standalone` 与跨语言 Wire Schema 契约 |

### 3.2 TypeScript 应用工程、控制台与运行时（22 个 Packages）

`packages/` 工作区覆盖可选应用工程栈、Edge Worker 宿主、Web Console 与客户端 SDK：

| 分组 | 核心 Packages | 职责边界 |
| --- | --- | --- |
| 应用声明与静态编译器 | `@supacloud/app`、`@supacloud/compiler`、`@supacloud/host`、`@supacloud/delivery`、`@supacloud/testing` | 模块/控制器/Command/Job 装饰器、`production: true` 启动门禁与静态切面原语；双模式 `PublishAot` 代码生成（`publishAot: false | true`，`native-aot` 强约束 `bundle/index.aot.ts`）、离线 `aspects --html` / SARIF 2.1.0、6 项只读编译器 MCP、`doctor --production`、Metalama 2027.0 8 层 Fabric 治理、机械化证伪与 LSP；零 Elysia 原生 `Bun.serve` 宿主（`@supacloud/host`）；交付契约、Stage-2 `delivery_tier` 与测试工具 |
| 数据库治理与持久化编排 | `@supacloud/db`、`@supacloud/db-zenstack`、`@supacloud/model-tooling`、`@supacloud/commands`、`@supacloud/contracts`、`@supacloud/approval`、`@supacloud/worker` | 运行期零 `eval` 数据库原语与延迟加载 `libpg-query` 的离线治理拆分；ZenStack v3 ZModelIR 与 `FORCE ROW LEVEL SECURITY` 策略编译；四态持久化事务 Command 与审计账本；Maker-Checker 持久化审批状态机与项目队列 Worker |
| 边缘函数、控制台与 SDK | `@supacloud/edge-runtime`、`@supacloud/function-adapter`、`@supacloud/web-console`、`@supacloud/cli`、`@supacloud/admin`、`supacloud`、`@supacloud/supacloud-js`、`@supacloud/query`、`@supacloud/app-svelte`、`vscode-extension` | Bun Worker 线程池云函数运行时；Svelte 5 + Tailwind CSS v4 + `@svadmin/*` 自托管控制台；Rust 原生 CLI 优先的 npm 分发包装器（含 MCP 与 AI Skill）；平台增强 SDK、TanStack Query 标签/Realtime 失效绑定与 VS Code 扩展（260 项诊断） |

## 4. 关键工程机制

### 4.1 租户级硬隔离与零分叉多 Realm FerrisKey OIDC 认证

每个项目默认分配独立数据库 `supa_<ref>`（自动启用 `pgvector`）、登录角色 `role_<ref>` 与 Postrust 鉴权角色 `authenticator_<ref>`（独立 `supacloud-postrust@<ref>.service` `:310x`），并对 `PUBLIC` 与 `supabase_realtime_admin` 撤销 `CONNECT`。在 Pigsty PostgreSQL 19 上，`ensure_pigsty_tenant_hba_rule` 通过与数据库同名的 `NOLOGIN` 角色建立 `db: samerole` 回环放行与未配对拒绝规则，避免 `authenticator_A` 连入 `supa_B`。

身份认证收敛为零分叉纯 Rust 多 Realm 架构，并兼容外部联邦：

- **零分叉多 Realm FerrisKey `v0.10.x`（默认主干）**：单实例共享 `supacloud-ferriskey.service`（`:3333`，独立 `supacloud_iam` 库）按 `/realms/{project_ref}` 隔离项目终端用户（网关兼容 `/auth/v1/*`），原生支持 ES256/RS256 非对称 JWKS、Passkey/WebAuthn、TOTP MFA、DCR 与 RFC 8693 令牌交换；业务库 `supa_<ref>` 通过 HMAC-SHA256 签名 Webhook 实时维护只读 `auth.users` / `auth.identities` 投影，保持 `auth.uid()` RLS 与外键零断层，并支持存量 GoTrue `$2a$/$2b$/$2y$` bcrypt 用户零改密平迁。
- **国内身份源联邦（`crates/auth-broker`）与可选 SupAuth 共享 JWKS**：通过 Abyss OIDC 联邦桥接入微信网页/公众号、支付宝、钉钉、企微与飞书，通过 RFC 8693 原生承载微信小程序与腾讯云短信 OTP；跨应用单点登录亦可按需绑定外部或主项目非对称 JWKS 权威源（`SupAuth`）。

### 4.2 统一 Release Saga 与逆拓扑自动回滚

`supacloud-opsd` 将数据库迁移、Postrust Schema 同步、Edge Functions、前端 Pages 与定时任务纳入同一条带租约互斥（`project_mutations` fencing lease）的 Release Saga 状态机：

1. 前置词法扫描 SQL 迁移批次，未显式批准破坏性 DDL 时以 `409 DESTRUCTIVE_MIGRATION_REQUIRES_APPROVAL` 失败关闭；
2. 应用兼容迁移后执行三级 Postrust Schema 重载门禁（`NOTIFY pgrst` 轮询 OpenAPI 指纹 → 校验 `/proc/<pid>/stat` 进程代数并发送 `SIGUSR1` → 受控重启单元并确认 `/ready`）；
3. 预热候选函数包后按拓扑序原子推进 CAS 指针（Functions → Frontend → Schedules），执行冒烟探针与 Canary 5xx SLO 观察；
4. 若激活后探针或 SLO 违约且满足自动回滚条件，按逆拓扑序（Schedules → Frontend → Functions）执行 CAS 回滚；若期间已有新热修推进指针，则以 `STALE_AUTHORITY_SUPERSEDED` 安全停止，绝不覆盖更新状态。

### 4.3 双模式 PublishAot 代码生成与编译期 8 层 Fabric 切面

为同时适配 Bun Standalone 字节码模式（`--compile --bytecode --trim`）与原生 AOT 模式（`--compile --aot --trim`，要求类型保留侧车 `bundle/index.aot.ts` 并支持 `--pgo-auto`），编译器在 `verifyZeroEval` 门禁下严禁输出 `eval`、`new Function`、`node:vm`、动态 `import()` 或运行期 `Proxy`：

- 数据热路径（TypeBox 路由校验与参数转换、单遍 JSON 响应序列化、构造器静态 DI 工厂、位置直调器、PII 路径前缀树脱敏、编译期字段契约、静态 SQL Row Mapper）全部展开为单态静态 TypeScript；
- 横切治理采用编译期 8 层级联 Fabric（`defaultAspects < project fabric < transitiveModuleFabric < moduleFabric < controllerFabric < inherited < @Controller < operation`），在编译期完成拓扑排序（`SC4034`、`SC4038`）、挂载资格检查（`SC4035`）、目标契约检查（`SC4036`）、ReBAC v1.2 校验（`SC4040`–`SC4043`）及缓存/存储/队列/媒体静态门禁（`SC4044`–`SC4050`），不改写业务方法体 AST，也不破坏 `@Command` 单一事务回执与 `Object.is` 返回值完整性。

### 4.4 单一 Database Contract 与双命令账本隔离

业务数据访问围绕同一份 PostgreSQL Database Contract 与唯一正向迁移账本展开，按风险划分为四条通道：常规查询与低风险 CRUD 直接走 `@supabase/supabase-js` + Postrust REST + PostgreSQL RLS；编译器车道上的有状态写入、幂等、事务与审计统一进入 `@Command`（使用 `transaction.db`）；复杂 SQL 投影走纳入目录对账的 `governed-sql`；存量函数通过 `legacy-rpc` 渐进收敛。

平台控制面的租户引导账本 `supacloud_commands.receipts`（位于 `crates/meta-db`）与应用业务持久化账本 `supacloud_commands.execution_receipts` / `execution_audit`（位于 `packages/db`）严格物理隔离，互不混用。

## 5. 部署形态与选型

| 部署形态 | 适用场景 | 核心组成与边界 |
| --- | --- | --- |
| **原生 systemd + Pigsty（主生产基线）** | 自有 Linux 服务器长期运营多个隔离项目 | Ubuntu 24.04 LTS `amd64`、Pigsty `v4.7.0` / PostgreSQL 19、Rust 控制与数据面、Pingap、VictoriaLogs；单机基线不承诺跨机 HA |
| **Podman 单机档次（新装默认）** | 不部署 Pigsty 的中小规模单机自托管 | Quadlet / systemd 托管容器与外部或本机 PostgreSQL，不能替代多项目 Pigsty 验收证据 |
| **内网完整离线包（Air-Gap）** | 无公网出口的政企与专网 Linux 主机 | Ed25519 签名的 `linux-amd64` / `linux-arm64` `.run` 自解压包与 `.tar.xz` 归档，内置静态 `unxz` 与离线验签 |
| **Docker Compose（`docker/self-host`）** | 容器化功能体验与单租户开发联调 | 单租户容器评估栈，不代表多项目 Pigsty HBA 与多 Realm FerrisKey 隔离 |
| **Standalone 单文件版（`crates/standalone`）** | 本地 Vibecoding、Git Worktree 并发测试、边缘单项目 | 单一可执行文件托管私有 `0700` Unix Socket PostgreSQL、Rust Realtime、`/_studio` 与内嵌 `SCR1` Bun Worker |

## 6. 明确的非目标与工程边界

- **合码不等于发版或上线**：`main` 分支合入代码不代表 npm 包或 Release 二进制已发布，也不替代真实主机上的第 2–4 道验收门记录。
- **二进制回滚不回滚数据库**：产物指针回退不会自动撤销已执行的 SQL DDL 或外部第三方副作用；备份清单校验通过也不等于已完成独立环境恢复演练。
- **单机基线不宣称高可用**：跨节点自动故障转移、多活调度与多地域容灾需独立架构与实机故障演练证据支撑。
- **协议兼容不等于托管云全量复刻**：兼容范围限定在已测试并写入手册的 Supabase 客户端协议与 CLI 工作流，不包含托管计费、全球多区控制面或 Logflare 分析栈。

## 7. 核心手册索引

| 方向 | 推荐阅读 |
| --- | --- |
| 稳定基线与竞品对比 | [自托管稳定基线](./self-hosted-stable-baseline.zh-CN.md) · [SupaCloud 与 Supabase / BaaS 对比](./supacloud-vs-supabase.zh-CN.md) · [主流框架架构对比（NestJS / AdonisJS / Elysia / Fastify）](./framework-comparison.zh-CN.md) |
| 多租户与 Rust 运维架构 | [多租户控制与数据面架构](./architecture-multi-tenant.zh-CN.md) · [Rust 自治运维与 Release Saga](./rust-ops-cutover.zh-CN.md) |
| 安装、升级、环境与监控 | [部署档次指南](./deployment-profiles.zh-CN.md) · [内网离线交付](./offline-airgap-delivery.zh-CN.md) · [平台安装与运维](./platform-operations.zh-CN.md) · [环境变量与运行配置](./environment-reference.zh-CN.md) · [PostgreSQL 19 升级](./postgres-major-upgrade.zh-CN.md) · [可观测性](./observability.zh-CN.md) |
| 应用工程、AOP 与数据库 | [Vibecoding 黄金路径](./vibecoding-golden-paths.zh-CN.md) · [应用开发框架](./application-framework.zh-CN.md) · [静态 AOP 规范](./architecture/static-aop.zh-CN.md) · [双模式 AOT 治理](./architecture/tiered-aot-governance.zh-CN.md) · [Metalama 对齐](./architecture/metalama-alignment.zh-CN.md) · [数据库治理](./database-governance.zh-CN.md) |
| 运行时、安全、媒体与 SDK | [CLI 与 MCP 指南](./cli-guide.zh-CN.md) · [Edge Runtime 与队列](./edge-runtime-guide.zh-CN.md) · [前端静态托管](./frontend-hosting.zh-CN.md) · [认证与 ReBAC v1.2](./authorization-boundary.zh-CN.md) · [存储与 Candle 媒体](./image-service-imgproxy-compatibility.zh-CN.md) · [@supacloud/js SDK](./supacloud-js.zh-CN.md) |

# SupaCloud

[English](README.md) | [简体中文](README.zh-CN.md) | [Español](README.es-ES.md)

**用 AI 构建类型明确的业务应用，把多个隔离项目稳定运行在自己掌控的基础设施上。**

SupaCloud 由自托管多项目纯 Rust 控制与数据平面（`30` 个纯 Rust Crates），以及可选的编译期应用工程层（`22` 个 TypeScript Packages）组成。平台侧负责每项目独立 PostgreSQL 19 隔离（默认开启 `pgvector`）、零分叉多 Realm FerrisKey `v0.10.x` OIDC（`:3333`）、纯 Rust `pgoutput` Realtime（`Shapes` + `yrs` CRDT + `x-supacloud-min-lsn` 因果一致性读）、零中间件 `PeerMesh` + PG 19 CAS 多节点协同、纯 Rust `RMQTT 5.0` -> 分片 PGMQ 物联网桥接、Release Saga 原子发布、无 Header 自定义域名 Pingap 路由、可观测性、升级与灾备恢复；应用层通过多核 Rust Oxc AST 引擎（`crates/app-compiler`）与 TypeScript 7.1 `contentMapper`（零落盘直引 `.zmodel`、`.linq`、`.logdef`、`.read.sql`、`.graphql`），为研发团队和 AI Agent 提供双层静态零 `eval` AOT 代码生成（双模式 `publishAot: false | true`）、Metalama 2027.0 8 层 Fabric 切面、277 项编译诊断（`SC1xxx`–`SC8xxx`）、`SC4255` B-tree 复合索引与 `EXPLAIN` 退化门禁、离线 `aspects --html` / SARIF 2.1.0（`--sarif`）审查报告、6 项只读编译器 MCP 工具以及按变更范围收敛的验证闭环。

[快速开始](#快速开始) · [选择运行边界](#选择运行边界) · [架构设计](#架构设计) · [文档导航](#文档导航)

英文 README 是权威源。多语言同步规则与证据边界见[翻译策略](docs/translation-policy.zh-CN.md)。

![SupaCloud 将多项目纯 Rust 平台、可选静态应用工程层和单文件 Standalone 运行时划分为清晰的运维边界。](docs/assets/readme/overview.zh-CN.svg)

<!-- section:goals -->
## SupaCloud 解决什么问题

SupaCloud 面向既希望发挥 AI 辅助研发效率，又不愿让 Agent 在每次修改时随意破坏模块边界、数据库策略或发布流程，同时需要掌控底层基础设施的研发与平台团队。

| 需求 | SupaCloud 提供 |
| --- | --- |
| 稳定启动与迭代功能 | 约定清晰的 TypeScript + ZModel 工作区、代码生成器，以及统一的 `supacloud app` CLI 与本地 MCP 入口。 |
| 收敛 AI 的上下文与改动面 | `.supacloud/ai-digest.md`（`< 4 KB`）与 `app context` 按需输出脱敏模块图、RLS 矩阵和接口契约，无需扫全仓。 |
| 把架构违规挡在编译期 | 双层静态 AOT 代码生成、Metalama 风格编译期 Fabric 切面、`FORCE ROW LEVEL SECURITY` 对账与 `verifyZeroEval` 零动态求值校验。 |
| 长期运营多租户项目 | 纯 Rust 控制与数据平面（`platformd`、`opsd`、`data-gateway`、`worker-supervisor`）、Pingap 网关、Web Console 与 PITR 恢复流程。 |

业务规则、实体关系和对象级授权归应用管；租户隔离（`supa_<ref>`）、零分叉多 Realm FerrisKey `v0.10.x` OIDC 认证（`/realms/{project_ref}` 兼容 `/auth/v1/*` 网关路由、ES256/RS256 非对称 JWKS 与 HMAC 签名 `supa_<ref>.auth.users` 只读投影）、密钥边界、不可变产物激活与宿主机生命周期归平台管；跨系统统一单点登录亦可按需联邦外部 SupAuth JWKS 身份源。

<!-- section:choose -->
## 选择运行边界

以下形态面向不同运维边界，彼此配合而非可互换的发行版：

| 你的目标 | 起步文档 | 职责与边界 |
| --- | --- | --- |
| 不装 Pigsty，在单机快速部署 | [部署档次指南](docs/deployment-profiles.zh-CN.md) | `podman` 或 `solo` 单机档次、Quadlet/systemd 托管单元、显式外部 PostgreSQL 绑定与恢复边界。 |
| 在物理隔离的 Linux 内网交付 | [内网离线交付手册](docs/offline-airgap-delivery.zh-CN.md) | Ed25519 签名的 Linux `amd64`/`arm64` `.run` 与 `.tar.xz` 完整离线包、内置或外部数据库、离线升级与回滚。 |
| 在自有服务器上运营多个隔离项目 | [平台安装与运维手册](docs/platform-operations.zh-CN.md) | Pigsty `v4.7.0` / PostgreSQL 19、纯 Rust 控制与数据面、Pingap 网关、Web Console 与四层免 SSH 日常运维。 |
| 开发模块化、强契约业务后端与全栈应用 | [应用开发框架手册](docs/application-framework.zh-CN.md) | 可选的 `@supacloud/app` + `@supacloud/compiler` + `@supacloud/host` + ZModel 技术栈；脚手架演示配置不等于生产部署。 |
| 本地开发、CI 工作树或小型单项目主机 | [SupaCloud 单文件版](#supacloud-lite) | 纯 Rust 单文件二进制（`crates/standalone`）+ 私有 Unix Socket PostgreSQL + 内嵌 `SCR1` Bun Worker 与 `/_studio`。 |

需要共享控制平面、多 Realm FerrisKey OIDC 与租户级 Postrust 独立进程及统一备份治理时选完整平台；单进程即可满足本地开发、每工作树隔离测试或轻量单项目托管时选单文件版。

<!-- section:start -->
## 快速开始

### 1. 初始化 AI 友好的应用工程

```bash
npm install -g @supacloud/cli
supacloud app init --root ./orders-api --name orders-api
cd orders-api
bun install
bun run check
```

初始化后的目录固定为 `src/application.ts`、`src/app.module.ts`、`src/features/`、`src/shared/`、`generated/` 与 `.supacloud/ai-digest.md`。业务代码写在 `src/features/` 下，`generated/**` 由编译器全权生成，不要手工改动。

### 2. 运行有边界的本地验证循环

```bash
supacloud app context --format json > context.json
supacloud app verify --changed --format json
supacloud app doctor --format json > doctor.json
supacloud app fix --from-doctor doctor.json --fix-index 0
```

`context` 向 Agent 提供当前任务涉及的模块图与输入范围；`verify --changed` 基于 Git 增量执行类型、契约与同目录单测；`doctor` 输出稳定 `SCxxxx` 诊断码及带 SHA-256 校验的修复预览；`fix` 默认只预览不写盘，也不会替开发者臆测业务权限。

### 3. 启动本地开发服务

```bash
bun run dev
```

本地开发模式仅用于功能联调。正式上线前，需接入真实身份校验、PostgreSQL 持久化适配器、RLS 策略与发布验收。

### 4. 部署自托管平台运行时

部署完整自托管平台前，先阅读[自托管稳定基线](docs/self-hosted-stable-baseline.zh-CN.md)，再按[平台安装与运维手册](docs/platform-operations.zh-CN.md)执行：

```bash
curl -fsSL https://raw.githubusercontent.com/vibeunion/supacloud/main/setup.sh | sudo bash
```

引导脚本直接取自官方仓库。显式配置的代理仅用作后续 Release 资产下载回退，所有网络下载产物均须通过 SHA256 与构建来源证明校验。

未显式指定 Pigsty（`v4.7.0`、PostgreSQL 19）或外部数据库时，新装主机默认采用 Podman 单机档次。Quadlet 与 systemd 托管边界详见[部署档次指南](docs/deployment-profiles.zh-CN.md)与 [Podman 单机说明](podman/self-host/README.md)。

物理隔离的 Linux 主机请从 [GitHub Releases](https://github.com/vibeunion/supacloud/releases) 下载带 Ed25519 签名的完整离线包（`offline-v<version>` 下的 `linux-amd64` 与 `linux-arm64` 资产及 `.sha256` 校验文件），按[内网离线交付手册](docs/offline-airgap-delivery.zh-CN.md)执行安装与升级。

### 开发业务应用

请使用已发布的 `@supacloud/cli` 及其配套框架版本。模板选型（`minimal`、`client`、`command`、`model-command`、`fullstack`、`enterprise-vibecoding`）与渐进治理档位（`starter`、`standard`、`enterprise`）见[应用开发框架手册](docs/application-framework.zh-CN.md)。

```bash
npm install -g @supacloud/cli
supacloud app init --root ./my-app --name my-app
cd my-app
bun install
bun run check
```

默认 `app init`（`minimal`）生成 `@supacloud/app`、`@supacloud/compiler`、`@supacloud/host`（零 Elysia 原生 `Bun.serve` 宿主）与 Effect 应用栈，并以 `@supacloud/js` 作为数据面客户端。纯前端或仅需客户端 SDK 的目录请使用 `supacloud app init --template client`。控制面开通项目时不会编译或加载应用层代码。

<a id="supacloud-lite"></a>
### 运行 SupaCloud 单文件版（Standalone）

从 [GitHub Releases](https://github.com/vibeunion/supacloud/releases)（`standalone-v<version>`）下载预编译单文件二进制（`supacloud-standalone-{linux,macos}-{amd64,arm64}` 及 `SHA256SUMS`），或在项目目录从源码构建并直接运行：

```bash
bun run scripts/build-standalone-single-file.ts --out dist/supacloud
./dist/supacloud start --project-dir .
```

在另一终端进入同一目录查看访问密钥：

```bash
./dist/supacloud keys --project-dir .
```

浏览器端 `@supacloud/js` 只使用匿名 key，严禁打入 `service_role` key。运行状态默认存放在 `.supacloud/`：原生 PostgreSQL 通过私有 `0700` Unix Domain Socket（`listen_addresses=''`）通信，Realtime 在 Rust 进程内零 FFI 运行，`/_studio` 提供本地管理界面，TypeScript/JS Edge Functions 由内嵌 `SCR1` BunJS + `@supacloud/host` Worker 执行，宿主机无需预装 `bun`。

<a id="human-entrypoints"></a>
<a id="人类入口"></a>
### 选择正确的命令行工具

| 命令 | 使用对象与职责边界 |
| --- | --- |
| `supacloud` | 项目开发者：Vibecoding 本地循环、数据库迁移、云函数、存储、队列、日志与前端 Pages 发布。 |
| `supacloud-admin` | 平台运维人员：主机安装、升级事务、动态参数、备份恢复、SSH 带外急救与租户生命周期管理。 |
| `supacloudctl` | 本地统一分发器；注意与受管服务器上的 `/usr/local/bin/supacloud` 守护二进制区分。 |

可通过 `npm install -g supacloud` 一次安装两个本地 CLI（暴露 `supacloudctl`），也可分别安装 `@supacloud/cli` 与 `@supacloud/admin`。环境变量优先级与本地/远端 MCP 模式详见 [CLI 与 MCP 使用手册](docs/cli-guide.zh-CN.md)。

<!-- section:architecture -->
## 架构设计

### 从声明到静态 AOT 执行

![应用路径从 TypeScript 声明经过静态编译，生成 AOT 契约并进入零 Elysia 原生 Bun.serve 宿主（@supacloud/host）；业务领域服务始终归应用所有。](docs/assets/readme/build-runtime.zh-CN.svg)

常规查询与简单 CRUD 直接通过 `@supacloud/js` 走 Postrust 与 PostgreSQL RLS。在编译器应用车道上，`@supacloud/app` 声明模块、控制器、持久化 Command、后台 Job 与静态切面；`@supacloud/compiler` 执行 8 层 Metalama Fabric 编译期架构约束与 `277` 项诊断（`SC1xxx`–`SC8xxx`），产出零 `eval` 的单态静态工厂、TypeBox AOT 解码器、单遍 JSON 序列化器、静态 SQL Row Mapper 与强类型客户端；`@supacloud/host` 直接在原生 `Bun.serve` 上运行编译产物，采用对齐 `.NET PublishAot` 的双模式契约（默认 `publishAot: false` 运行 JSC FTL JIT `js-bundle`，`publishAot: true` 基于已核验 `bundle/index.aot.ts` 产出 100% 静态 `native-aot`，托管控制面支持 `"auto"` 配置态自动晋升，本地 CLI 另提供可选 `publishAot: "compatible"` / `explain-aot` 迁移诊断桥接）。设计取舍与五项架构上限详见[静态 AOP 规范](docs/architecture/static-aop.zh-CN.md)、[双模式 AOT 治理规范](docs/architecture/tiered-aot-governance.zh-CN.md)与 [Metalama 编译期对齐手册](docs/architecture/metalama-alignment.zh-CN.md)。

### 从请求到项目级隔离存储

![存储请求在完成身份鉴权后解析可信 projectRef，再路由至项目独占的 S3 绑定；后端异常不会自动回退到共享存储。](docs/assets/readme/project-storage.zh-CN.svg)

`supacloud-data-gateway` 仅在完成 JWT 或不透明 `sb_*` API Key 验签并绑定租户 RLS 上下文后解析存储路由。已绑定外部 S3 的项目使用专属 endpoint、凭据、物理桶和根前缀承载该项目下全部逻辑桶；后端不可达或配置失效时直接报错，不向平台全局存储回退。详见[存储与纯 Rust 媒体服务手册](docs/image-service-imgproxy-compatibility.zh-CN.md)。

<!-- section:benchmarks -->
## 框架层性能基准

![云端 CI 在固定 4 核 Ubuntu 24.04 Runner 上对比 9 项框架在 POST /echo 同契约请求校验下的 5 轮吞吐与尾延迟中位数。](docs/assets/readme/framework-benchmark.zh-CN.svg)

<!-- benchmark-table:start -->
云端 CI 实测基线（2027-01-02，提交 `17f19306f`，`linux/x64` 4 核 AMD EPYC 9V45 96-Core Processor，5 轮独立子进程轮换顺序 × 每场景 10,000 请求，Go keep-alive 压测并发 64，预热 1,000 请求，全程 0 错误）：

| 路径 | 运行时与产物形态 | `POST /echo` req/s (P95) | `GET /params/:id` req/s | `GET /json` req/s |
| --- | --- | ---: | ---: | ---: |
| **SupaCloud Native AOT Binary** | `Bun 1.5.0 (--compile --bytecode --trim, 87.23 MiB)` | 87,426 (1.80 ms) | 99,436 | 94,230 |
| **SupaCloud Native Host (Bun.serve)** | `Bun 1.5.0 (@supacloud/host)` | 83,336 (1.76 ms) | 93,680 | 97,225 |
| Hono 5 | `Bun 1.5.0 (hono 5.0.5)` | 80,027 (1.90 ms) | 89,521 | 91,241 |
| Elysia 2 Native | `Bun 1.5.0 (elysia 2.0.0-rc.9)` | 76,049 (1.94 ms) | 90,737 | 95,767 |
| Gin | `Go version binary (gin 1.11.0, 29.81 MiB)` | 71,113 (2.46 ms) | 77,399 | 80,856 |
| Fastify 5 | `Node 24.22.3 (fastify 5.12.8)` | 38,277 (3.21 ms) | 61,464 | 58,700 |
| NestJS 12 (Platform Node) | `Node 24.22.3 (@nestjs/platform-node 12.3.2)` | 28,959 (2.85 ms) | 45,834 | 46,351 |
| NestJS 12 (Express) | `Node 24.22.3 (@nestjs/platform-express 12.3.2)` | 17,308 (5.05 ms) | 21,429 | 32,791 |
| Express 5 | `Node 24.22.3 (express 5.3.0)` | 16,984 (5.62 ms) | 28,838 | 33,371 |
<!-- benchmark-table:end -->

所有被测路径在计时前均通过一致的请求契约与非法输入探针预检，不包含跳过校验的裸传输数字。数据由 [framework-comparison-latest.json](docs/benchmarks/framework-comparison-latest.json) 渲染，并在核心框架包发版后由云端 CI 自动提 PR 刷新；复现脚本、双压测驱动（`go-loadgen` 与 `node-fetch`）以及**云端 PostgreSQL 18 + ES256 真实用户认证查库压测（`db-auth`）**——其中 SupaCloud Stage-2 Native AOT 在 `GET /auth/me` 实时验签联表查询下达到 **16,248.1 中位 RPS**（P99 `8.078 ms`），对比 Elysia 2（`14,802.8`）、Gin（`14,288.0`）、NestJS 12（`9,659.1`）与 Fastify 5（`7,732.0`）——详见[框架性能对比方案](docs/framework-performance-benchmark.zh-CN.md)与[基准测试目录说明](benchmarks/framework-comparison/README.md)。上方回环表格仅隔离 HTTP 框架层开销。

### 竞品对比与核心优势：为什么选择 SupaCloud

SupaCloud 将传统研发中割裂的两层能力——**自托管多项目 BaaS 基础设施**与**编译期强治理 TypeScript 业务框架**——垂直协同为一套零外部中间件的确定性工程体系：

#### 1. 自托管多项目平台层 vs 主流 BaaS 竞品

| 能力维度 | SupaCloud（完整平台 & 单文件版） | Supabase（Cloud / 官方 Docker 自托管） | Appwrite | PocketBase | Convex / Firebase |
| --- | --- | --- | --- | --- | --- |
| **多租户隔离与承载密度** | 单台/集群 Linux 并发承载多项目：每项目独立 PG 19 `supa_<ref>`、专属角色、`samerole` HBA 配对、`enc:v2:` 密钥与无锁 Rust `data-gateway` | 公有云托管；官方 Docker 自托管每套 Compose 仅单项目（多项目需手工复制目录与端口） | 多容器 PHP/Swoole 栈共享 MariaDB 实例按表隔离 | 单 Go 二进制绑定单项目嵌入式 SQLite 文件 | 闭源公有云多租户托管，无完整多租户私有化控制面 |
| **中间件依赖与多节点集群** | **零外部中间件**（仅 `Rust + PostgreSQL 19 + Bun`：内嵌 `PeerMesh` + PG 19 栅栏租约/CAS 集群协同、纯 Rust `pgoutput` Realtime `Shapes` + `yrs` CRDT + `x-supacloud-min-lsn` 因果读、`pgredis` L1 + `LISTEN/NOTIFY` `{hashTag}`、分片 PGMQ + `RMQTT 5.0` 物联网桥接、默认预装 `pgvector`） | Kong、GoTrue、PostgREST、Elixir Realtime、Vector、Supavisor、imgproxy 等 12+ 容器组件 | MariaDB、Redis、Swoole Workers、Traefik、ClamAV 等多套中间件 | 零外部中间件（单进程 SQLite，受单写节点并发上限约束） | 绑定专有云存储与封闭查询运行时 |
| **跨面原子发布与回滚** | `opsd` Release Saga v2 统一编排 SQL 迁移、三级 Postrust 重载、云函数、前端 Pages、定时任务以及分布式 Pingap ACME/TLS 与无 Header 自定义域名 CAS 同步，异常自动逆拓扑 CAS 回滚 | 数据库迁移与 Edge Functions 分离推送；前端需额外部署至 Vercel / Cloudflare | 函数与站点独立部署，无跨数据库 Schema 与代码产物的原子回滚状态机 | 手工替换二进制与执行迁移 | 云端原子推送，但锁定专有非关系型/封闭 Schema 引擎（无法复用原生 PostgreSQL 生态） |
| **离线内网、单二进制与政企认证** | Ed25519 签名 Linux 离线 `.run` 安装包 + 零 Docker `SCR1` 单文件版 + 零分叉多 Realm FerrisKey `v0.10.x` OIDC（`:3333`，Passkey/TOTP/DCR/RFC 8693 与存量 GoTrue 零改密平迁）、Abyss 联邦桥（微信/支付宝/钉钉/企微/飞书）、小程序与腾讯云短信 OTP | Cloud 强依赖公网；Docker 自托管需手工搬运多镜像并自建国内登录代理 | 强依赖 Docker 容器编排，无单二进制离线自解压交付 | 单文件二进制轻量易用，但不具备 PostgreSQL 19 `FORCE RLS` 与企业控制面 | 纯公有云锁定，不支持物理隔离内网交付 |

协议兼容边界与选型建议详见 [SupaCloud 与 Supabase 及主流 BaaS 竞品对比](docs/supacloud-vs-supabase.zh-CN.md)。

#### 2. 编译期全栈应用层 vs 主流 TypeScript 后端框架

| 工程维度 | SupaCloud（`app` + `compiler` + `host` + `db`） | NestJS 12 | AdonisJS v6 | Elysia 2 | Fastify 5 |
| --- | --- | --- | --- | --- | --- |
| **依赖注入与模块边界** | 构建期 `ts.TypeChecker` 静态拓扑展开为零容器单态工厂；编译期拦截循环依赖（`SC1001`）、跨作用域泄漏（`SC1002`）、跨切片越界（`SC1003`）、`@Internal`/`@Closed` 可见性（`SC4257`/`SC4258`）与 `includeDerivedTypes` 派生继承门禁 | 运行期 `reflect-metadata` 动态容器查找；作用域错配与循环常推迟至启动或请求期暴露 | 运行期字符串/类绑定 IoC 容器；无编译期作用域 DAG 证明 | 链式 `.decorate()` / `.derive()` 上下文传递；无模块化 DI 容器 | `avvio` 插件树与装饰器挂载；无模块化 DI 容器 |
| **切面治理、零 `eval` 与 Native AOT** | 8 层静态 Metalama Fabric、命名 `CachingProfile`（`L1+L2` + `{hashTag}`）、静态 TypeBox `Code()`、`O(K)` 响应序列化、双模式 `publishAot: false | true`（`js-bundle` / `native-aot`）、离线 `aspects --html` 与 SARIF 2.1.0，以及 6 项只读编译器 MCP 工具（**100% 零 `eval`**） | 运行期 Guard/Interceptor/Pipe 动态链 + RxJS 包装 + `class-validator` 反射遍历，阻碍静态裁剪 | 运行期中间件 + VineJS 校验器，面向 Node.js，无单二进制 Native AOT 管线 | 运行期 TypeBox `TypeCompiler` 调用 `new Function` 动态拼装代码，在严格零 `eval` / AOT 沙箱中直接阻断 | `ajv` 与 `fast-json-stringify` 默认依赖运行期 `new Function` 动态编译 |
| **跨语言边界与零落盘直引** | TS 7.1 `contentMapper` + Rust Oxc 零落盘原生 `import` `.zmodel`、`.linq`（含 `groupBy`/`having`/Keyset 游标）、`.logdef`（`Symbol.dispose` + 强类型 `Counter`/`Histogram` 指标 `SC6025`）、`.read.sql` 与 `.graphql` | 仅标准 `.ts`；Prisma / GraphQL 依赖外部 CLI 先落盘生成胶水文件 | 仅标准 `.ts` + Edge 服务端模板 | 仅标准 `.ts`（大规模链式路由泛型易拖慢 `tsc` 推导与 IDE 响应） | 仅标准 `.ts` / `.js` |
| **数据库 RLS、索引与持久化命令** | ZModel 投射 PG 19 `FORCE RLS`（`SC4235` InitPlan）、`SC4255` B-tree 复合索引一键写回 + 嵌入式 PGlite `EXPLAIN` 全表扫描/外排拦截、单次 RTT `@Command` CTE 账本与 `Effect` 错误穷尽校验 | 无内置数据库治理；第三方 ORM 无编译期 RLS 或复合索引覆盖证明，幂等与 Outbox 靠手工拼装 | Lucid ActiveRecord 运行期拼装查询，无编译期 RLS 或索引门禁；异步队列依赖外部 Redis | 无内置数据层、持久化命令账本与编译期 SQL 物理计划门禁 | 纯 HTTP 传输微内核；领域治理与数据库策略需自行搭建 |

完整的十维机制拆解、16 维五框架 AOP 支持矩阵及同场景语法对照详见 [SupaCloud 与 NestJS、AdonisJS、Elysia、Fastify 及 .NET / Metalama 架构对比指南](docs/framework-comparison.zh-CN.md)。

<!-- section:compatibility -->
## 保证与证据边界

| 边界 | 工程口径 |
| --- | --- |
| 仓库合码与正式发版 | 代码合入 `main` 不等于 npm 包或二进制已发布，更不等于生产已上线（合码≠上线）。`docker/self-host` 仅用于单租户容器联调体验，不能证明多项目 Pigsty 与多 Realm FerrisKey 隔离。第 2–4 道验收门与高可用须以真实主机带日期的验收记录为准，见[自托管稳定基线](docs/self-hosted-stable-baseline.zh-CN.md)。 |
| Pigsty 与 PostgreSQL 基线 | 新装默认锁定 Pigsty `v4.7.0` 与 PostgreSQL 19（`PG_VERSION=19`）。存量升级与跨大版本演练请按 [PostgreSQL 与 Pigsty 升级手册](docs/postgres-major-upgrade.zh-CN.md)执行。 |
| 兼容窗口与自动退役 | 版本门控编译器自动退役（通过 `supacloud-compiler migrate --write` 自动迁移已退役的 `SC9001`–`SC9009`）、Edge Runtime 兼容纪元与网关零流量切换开关统一遵循[兼容性与自动退役策略](docs/compatibility-and-deprecation-policy.zh-CN.md)。 |
| 生成契约协同升级 | `@supacloud/compiler`、`@supacloud/app`、`@supacloud/host`、`@supacloud/db` 与 `generated/` 产物须同步升级，并通过 `supacloud-compiler check` 校验零漂移。 |
| Supabase 客户端与协议 | 兼容范围限定在已文档化并纳入测试的 REST、Auth、Storage、Realtime、Functions 与 PGMQ 工作流，不承诺复刻全部 Supabase Cloud 托管商业特性。 |
| 单文件版（Standalone） | 进程内回环 OIDC `dev_auth` 面向本地开发与单项目轻量部署；需要多 Realm FerrisKey OIDC、Abyss 联邦身份源与多项目隔离时请使用完整平台。 |
| 运行时机制边界 | 内存单测不能证明 PostgreSQL 事务原子性或外部 S3 行为；Worker 预热与自动重试用于降低延迟与瞬态抖动，不是无条件零冷启动或零丢失承诺。 |

<!-- section:docs -->
## 文档导航

| 主题域 | 核心手册 |
| --- | --- |
| 产品总览与竞品对比 | [项目全景介绍](docs/project-introduction.zh-CN.md) · [自托管稳定基线](docs/self-hosted-stable-baseline.zh-CN.md) · [SupaCloud 与 Supabase / BaaS 对比](docs/supacloud-vs-supabase.zh-CN.md) · [主流框架架构对比](docs/framework-comparison.zh-CN.md) |
| 平台架构与 Rust 底座 | [多租户控制与数据面架构](docs/architecture-multi-tenant.zh-CN.md) · [Rust 自治运维与 Release Saga](docs/rust-ops-cutover.zh-CN.md) · [静态 AOP 规范](docs/architecture/static-aop.zh-CN.md) · [双模式 AOT 治理](docs/architecture/tiered-aot-governance.zh-CN.md) · [Metalama 编译期对齐](docs/architecture/metalama-alignment.zh-CN.md) |
| 安装部署与日常运维 | [部署档次指南](docs/deployment-profiles.zh-CN.md) · [内网离线交付](docs/offline-airgap-delivery.zh-CN.md) · [平台安装与运维](docs/platform-operations.zh-CN.md) · [环境变量与运行配置](docs/environment-reference.zh-CN.md) · [PostgreSQL 19 升级](docs/postgres-major-upgrade.zh-CN.md) |
| 应用工程与数据库治理 | [Vibecoding 黄金路径](docs/vibecoding-golden-paths.zh-CN.md) · [应用开发框架](docs/application-framework.zh-CN.md) · [数据库治理与环境晋级](docs/database-governance.zh-CN.md) · [主流框架架构对比](docs/framework-comparison.zh-CN.md) · [编译器诊断码速查](docs/errors/README.md) |
| 运行时、交付与客户端 | [CLI 与 MCP 指南](docs/cli-guide.zh-CN.md) · [Edge Runtime 与异步队列](docs/edge-runtime-guide.zh-CN.md) · [前端静态托管](docs/frontend-hosting.zh-CN.md) · [持久化命令与审批流](docs/approval-durable.zh-CN.md) · [@supacloud/js 客户端 SDK](docs/supacloud-js.zh-CN.md) |
| 安全、缓存、媒体与监控 | [认证与 ReBAC v1.2 授权边界](docs/authorization-boundary.zh-CN.md) · [私有缓存数据面](docs/pgredis-runtime.zh-CN.md) · [存储与 Candle 媒体服务](docs/image-service-imgproxy-compatibility.zh-CN.md) · [可观测性与 SLO](docs/observability.zh-CN.md) |

全部手册索引见 [SupaCloud 文档中心](docs/README.zh-CN.md)。

<!-- section:license -->
## 贡献与许可证

提交变更前请阅读 [CONTRIBUTING.md](CONTRIBUTING.md)。修改三语首页、代码示例或架构配图后须同步生成并校验，维护方式见 [README 配图说明](docs/readme-visuals.zh-CN.md)。

SupaCloud 自有代码采用 Apache License 2.0（`Apache-2.0`）许可，详见 [LICENSE](LICENSE) 与 [NOTICE](NOTICE)。第三方组件保留各自原有许可证。

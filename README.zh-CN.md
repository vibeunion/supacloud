# SupaCloud

[English](README.md) | [简体中文](README.zh-CN.md) | [Español](README.es-ES.md)

**用 AI 构建类型明确的业务应用，再把隔离项目运行在自己掌控的基础设施上。**

SupaCloud 将自托管多项目控制平面与可选的应用工程层组合在一起。
控制平面负责项目隔离、交付、可观测性、升级和恢复；应用工程层为 AI
提供稳定的项目结构、生成器、编译器诊断和变更范围验证。

[开始 Vibecoding](#快速开始) · [选择运行边界](#选择你的边界) · [理解架构](#架构设计) · [阅读文档](#文档导航)

英文 README 是权威源。同步规则与证据边界见[翻译策略](docs/translation-policy.md)。

![SupaCloud 将多项目平台、可选应用工程层和单项目 Lite 运行时划分为清晰的运维边界。](docs/assets/readme/overview.zh-CN.svg)

<!-- section:goals -->
## SupaCloud 解决什么问题

SupaCloud 面向希望获得 AI 开发速度、同时不让 Agent 在每次任务中重新猜测
项目结构、授权边界和交付步骤的团队。

| 需求 | SupaCloud 提供 |
| --- | --- |
| 快速开始一个功能 | 约定明确的 TypeScript 项目、生成器和统一的 `supacloud app` 入口。 |
| 限制 AI 的修改范围 | `app context` 输出脱敏模块图和 task pack，Agent 不必扫描整个仓库。 |
| 尽早发现错误 | 静态契约、编译器诊断、运行时 Schema 和聚焦验证。 |
| 运行真实项目 | 用于项目隔离、交付、日志、升级与恢复的自托管控制平面。 |

业务规则、业务关系和对象级授权由应用负责；项目隔离与基础设施集成由平台
负责。SupAuth 仍是外部统一用户中心依赖，SupaCloud 不要求每个应用重复建设
一套用户系统。

<!-- section:choose -->
## 选择你的边界

这些能力互相配合，但不是可以互换的版本：

| 你要做什么 | 从这里开始 | 它负责什么 |
| --- | --- | --- |
| 不使用 Pigsty 在单机运行 | [部署档次](docs/deployment-profiles.zh-CN.md) | `solo` 或 `podman` 档次、本地 provider、显式外部数据库绑定和恢复边界。 |
| 在物理隔离的 Linux 主机离线安装 | [内网离线交付](docs/offline-airgap-delivery.zh-CN.md) | amd64/arm64 签名的完整核心离线包、内置或外部 PostgreSQL、离线升级与回滚。 |
| 在自有服务器上管理多个项目 | [完整平台运维](docs/platform-operations.zh-CN.md) | 包括 Pigsty 基础设施、Management API、Web Console、项目生命周期与运维职责。 |
| 开发类型明确、模块化的业务应用 | [应用模板](docs/application-starter.md) | 可选开发层；演示不提供生产身份、持久化或自动部署。 |
| 运行本地优先或小型单项目后端 | [SupaCloud 单文件版](#supacloud-lite) | 纯 Rust 统一单文件（`crates/standalone`）+ 私有 Unix Socket 原生 PostgreSQL + 内嵌 BunJS Edge Worker；单进程单项目。 |

需要共享控制平面或独立 GoTrue 运行时，使用完整平台；单进程就是合适的运维
形态时，使用 Lite。可选应用工程层可以面向两种边界，但生成的模板本身不等于
生产身份、数据库或部署系统。

<!-- section:start -->
## 快速开始

### 1. 创建适合 AI 开发的应用

```bash
npm install -g @supacloud/cli
supacloud app init --root ./orders-api --name orders-api
cd orders-api
bun install
bun run check
```

生成的目录结构刻意保持简单：`src/application.ts`、`src/app.module.ts`、
`src/features/`、`src/shared/` 和 `generated/`。业务切片放在
`src/features/`；`generated/` 是编译器产物，不要手工编辑。

### 2. 使用有边界的本地循环

```bash
supacloud app context --format json > context.json
supacloud app verify --changed --format json
supacloud app doctor --format json > doctor.json
supacloud app fix --from-doctor doctor.json --fix-index 0
```

`context` 为 AI 提供相关模块图和允许的输入；`verify --changed` 使用 Git
识别受影响模块及其同目录测试；`doctor` 返回稳定诊断和可预览修复计划。
`fix` 默认只预览，不会猜测业务权限。

### 3. 运行应用

```bash
bun run dev
```

这是本地开发流程，不代表生产就绪。上线前仍需接入真实身份、数据库、授权和
交付验收。

### 4. 需要时选择运行时

部署完整自托管平台前，先阅读[稳定基线](docs/self-hosted-stable-baseline.zh-CN.md)，
再按[平台运维指南](docs/platform-operations.zh-CN.md)执行：

```bash
curl -fsSL https://raw.githubusercontent.com/vibeunion/supacloud/main/setup.sh | sudo bash
```

引导脚本直接来自官方仓库。显式配置的代理只用于后续 Release/API 下载的回退。网络 Release 产物必须完成校验和与来源证明验证。

新安装在没有明确选择 Pigsty 或外部数据库时默认使用 Podman 单机档次。请阅读[部署档次](docs/deployment-profiles.zh-CN.md)
和 [Podman 单机指南](podman/self-host/README.md)，了解 Quadlet/systemd 边界。

对于物理隔离的 Linux 主机，请从
[GitHub Releases](https://github.com/vibeunion/supacloud/releases)
下载带签名的完整离线包（`offline-v<version>` 下的 `linux-amd64` 与 `linux-arm64` 资产，附带 `.sha256` 校验文件和信任公钥），并按
[内网离线交付指南](docs/offline-airgap-delivery.zh-CN.md) 安装。每个完整包均包含全部 12 个核心组件、安装脚本与 `supacloudctl`。

### 开发应用

使用已发布且包含 `app init` 的 CLI，以及它生成的框架版本组合。[应用模板指南](docs/application-starter.md)区分了本地打包验收与 npm 正式发布。

```bash
npm install -g @supacloud/cli
supacloud app init --root ./my-app --name my-app
cd my-app
bun install
bun run check
```

这会生成强制的编译器/Effect 应用栈（`@supacloud/app`、编译器、Elysia、Effect），并以 `@supabase/supabase-js` 作为数据面客户端。它不是生产部署。仅客户端目录使用 `supacloud app init --template client`。集成前需替换演示适配器，另行执行真实业务与数据库验收。Management API 开通项目时不编译该项目。

<a id="supacloud-lite"></a>
### 运行 SupaCloud 单文件版（Standalone）

从 [GitHub Releases](https://github.com/vibeunion/supacloud/releases)（`standalone-v<version>`）下载预编译单文件二进制（`supacloud-standalone-{linux,macos}-{amd64,arm64}` 及 `SHA256SUMS`），或在项目目录中从源码构建并启动：

```bash
bun run scripts/build-standalone-single-file.ts --out dist/supacloud
./dist/supacloud start --project-dir .
```

在另一个终端进入同一目录：

```bash
./dist/supacloud keys --project-dir .
```

将匿名 key 用于 `@supabase/supabase-js`，不要把 service-role key 放入浏览器代码。默认状态保存在 `.supacloud/`。原生 PostgreSQL 通过私有 `0700` Unix Domain Socket（`listen_addresses=''`）托管，Realtime 在 Rust 进程内零 FFI 运行，TypeScript/JS Edge Functions 由内嵌 `SCR1` BunJS + `@supacloud/host` Worker 按需拉起，目标主机无需安装系统 `bun`。

<a id="人类入口"></a>
### 使用正确的 CLI

| 命令 | 使用者与职责 |
| --- | --- |
| `supacloud` | 项目使用者：开发、数据库、函数、存储、日志和前端工作流。 |
| `supacloud-admin` | 平台运维者：安装、升级、SSH 诊断和平台级项目生命周期管理。 |
| `supacloudctl` | 可选的本地统一分发入口，不是服务端二进制。 |

`supacloud` 名称保留给 `/usr/local/bin/supacloud` 服务端二进制，不是项目 CLI 的别名。需要一次安装两个本地 CLI 时使用 `npm install -g supacloud`（提供统一入口 `supacloudctl`）。连接配置和显式 Bun 调用方式见 [CLI 指南](docs/cli-guide.md)与[运维指南](docs/platform-operations.zh-CN.md)。

<!-- section:architecture -->
## 架构设计

### 从声明到执行

![应用路径从 TypeScript 声明经过静态编译，生成契约并进入零 Elysia 原生 Bun.serve 宿主（@supacloud/host）；业务服务始终由应用负责。](docs/assets/readme/build-runtime.zh-CN.svg)

项目数据访问使用 `@supabase/supabase-js`。下面这些包是默认 `app init`（`minimal`）强制应用工程栈。Management API 开通项目时不编译、也不导入这套栈。

`@supacloud/app` 声明应用模型，`@supacloud/compiler` 分析并生成静态 AOT 装配、解码器、响应序列化器与契约，`@supacloud/host` 直接基于原生 `Bun.serve` 托管编译后的模块（**运行时零 Elysia 依赖**，`@supacloud/elysia` 保留为可选的 Elysia 2 向后兼容适配器）。应用元数据和业务模块不引入第三方 HTTP 框架类型。静态 AOP 与现有 Angular 风格 DI 契约已冻结，不要新增运行时切点或新的 Angular API。

### 从请求到项目级存储

![授权后的存储请求先解析可信 projectRef，再路由到一个项目专属的 S3 绑定；不同后端之间不会自动回退。](docs/assets/readme/project-storage.zh-CN.svg)

完整平台只在完成授权后解析存储。已绑定项目使用一个具有独立 endpoint、
凭据、物理桶和根前缀的 S3 兼容后端。绑定无效或发生故障时直接返回错误，
不会回退到全局存储。已有对象需要按文档执行 adoption 流程，并安排无流量切换窗口。

<!-- section:benchmarks -->
## 框架层性能基准

![云端 CI 在固定 4 核 Ubuntu 24.04 Runner 上对比 9 项框架在 POST /echo 同契约请求校验下的 5 轮吞吐与尾延迟中位数。](docs/assets/readme/framework-benchmark.zh-CN.svg)

<!-- benchmark-table:start -->
云端 CI 实测基线（2026-12-22，提交 `18803fd9f`，`linux/x64` 4 核 AMD EPYC 9V45 96-Core Processor，5 轮独立子进程轮换顺序 × 每场景 10,000 请求，Go keep-alive 压测并发 64，预热 1,000 请求，全程 0 错误）：

| 路径 | 运行时与产物形态 | `POST /echo` req/s (P95) | `GET /params/:id` req/s | `GET /json` req/s |
| --- | --- | ---: | ---: | ---: |
| **SupaCloud Native AOT Binary** | `Bun 1.5.0 (--compile --bytecode --trim, 86.48 MiB)` | 73,246 (2.00 ms) | 75,100 | 85,777 |
| Elysia 2 Native | `Bun 1.5.0 (elysia 2.0.0-rc.9)` | 70,953 (2.16 ms) | 80,191 | 81,428 |
| **SupaCloud Native Host (Bun.serve)** | `Bun 1.5.0 (@supacloud/host)` | 69,034 (2.16 ms) | 78,447 | 87,295 |
| Hono 4 | `Bun 1.5.0 (hono 4.13.18)` | 65,503 (2.04 ms) | 71,587 | 80,164 |
| Gin | `Go version binary (gin 1.11.0, 28.70 MiB)` | 59,355 (3.11 ms) | 66,805 | 68,787 |
| Fastify 5 | `Node 24.22.3 (fastify 5.12.8)` | 39,400 (2.56 ms) | 56,804 | 43,624 |
| NestJS 12 (Platform Node) | `Node 24.22.3 (@nestjs/platform-node 12.3.2)` | 26,858 (3.53 ms) | 35,209 | 58,011 |
| Express 5 | `Node 24.22.3 (express 5.3.0)` | 19,103 (4.82 ms) | 23,506 | 25,859 |
| NestJS 12 (Express) | `Node 24.22.3 (@nestjs/platform-express 12.3.2)` | 13,253 (6.99 ms) | 25,046 | 27,453 |
<!-- benchmark-table:end -->

所有路径在计时前均通过相同的请求契约与非法输入探针预检，不包含未校验的裸传输基线。数据源自 [framework-comparison-latest.json](docs/benchmarks/framework-comparison-latest.json)，并在核心框架包发版后由云端 CI 自动创建同步 PR 刷新；本地复现命令与双负载驱动（`go-loadgen` 与 `node-fetch`）设计详见[框架性能对比方案](docs/framework-performance-benchmark.zh-CN.md)与[基准测试目录说明](benchmarks/framework-comparison/README.md)。该结果仅反映本地回环框架层相对开销，不包含数据库、TLS、鉴权与真实业务 I/O。

<!-- section:compatibility -->
## 保证与证据

| 边界 | 应如何理解 |
| --- | --- |
| 仓库与发布版本 | 代码已合并到 `main`，不等于对应软件包或二进制已发布，也不等于生产上线（合码≠上线）。`docker/self-host`（一个 GoTrue、一个 Postrust）不能证明多项目 Pigsty 行为。第二至第四道验收门和高可用需要真实主机上的带日期记录。见[运维验收清单](docs/self-hosted-stable-baseline.zh-CN.md)。 |
| Pigsty 安装基线 | 安装默认版本固定为 `v4.7.0`（新装默认 PostgreSQL 19，`PG_VERSION=19`）。请遵循[当前版本与升级检查](docs/upgrade-to-pigsty-4.7.md)，历史迁移标识不代表当前版本。 |
| Elysia 与 Schema | 精确的 beta 与依赖组合见 [compatibility.json](packages/elysia/compatibility.json)。实际结果见带日期的[验收记录](docs/framework-acceptance.md)，目标组合本身不代表已执行验收。 |
| 生成契约 | 编译器、TypeBox Schema、生成客户端与运行时适配器需要协同升级；重新生成并执行[契约迁移检查](docs/route-contract-migration.md)。 |
| Supabase 客户端与 CLI | 兼容性限定在已说明、已测试的协议和工作流，不覆盖所有 Supabase Cloud 功能或全部上游版本。 |
| Lite | 进程内 Auth 不等于完整 GoTrue 兼容；需要独立 GoTrue 运行时时应使用完整平台。 |
| 运行时保证 | 内存测试不能证明 PostgreSQL 原子性或真实 S3 厂商行为。预热和重试是机制，不是无条件零延迟或请求不丢失的保证。 |

<!-- section:docs -->
## 文档导航

| 主题 | 从这里开始 |
| --- | --- |
| 快速入门 | [稳定基线](docs/self-hosted-stable-baseline.zh-CN.md) · [部署档次](docs/deployment-profiles.zh-CN.md) · [内网离线交付](docs/offline-airgap-delivery.zh-CN.md) · [安装与升级](docs/platform-operations.zh-CN.md) · [应用模板](docs/application-starter.md) · [单文件版](#supacloud-lite) |
| 应用工程 | [推荐开发路径](docs/vibecoding-golden-paths.zh-CN.md) · [应用框架](docs/application-framework.md) · [工程目标](docs/engineering-goals.zh-CN.md) |
| 平台与存储 | [多租户架构](docs/architecture-multi-tenant.md) · [项目级 S3](docs/project-scoped-s3.md) · [网关](docs/gateway-customization.md) |
| 交付与执行 | [CLI](docs/cli-guide.md) · [前端托管](docs/frontend-hosting.md) · [后台函数](docs/background-functions.md) · [Edge Runtime](docs/edge-runtime-guide.md) |
| 身份与授权 | [授权边界](docs/authorization-boundary.md) · [项目 OAuth/OIDC](docs/oauth-oidc-provider.md) |
| 平台运维 | [备份与 PITR](docs/pigsty-backup-operations.zh-CN.md) · [可观测性](docs/observability.md) · [仅计划的 AI 运维 MCP](docs/mcp-ai-operations.zh-CN.md) |
| 验收与维护 | [稳定基线](docs/self-hosted-stable-baseline.zh-CN.md) · [框架验收](docs/framework-acceptance.md) · [企业架构就绪度](docs/enterprise-architecture-readiness.zh-CN.md) · [README 配图源文件](docs/readme-visuals.md) |

[完整文档索引](docs/README.zh-CN.md)继续提供 API、迁移、架构记录和故障排查资料。

<!-- section:license -->
## 贡献与许可证

提交修改前请阅读 [CONTRIBUTING.md](CONTRIBUTING.md)。三种首页、示例和生成配图
需要保持同步，详见[README 配图维护说明](docs/readme-visuals.md)。

SupaCloud 自有代码采用 Apache License 2.0（`Apache-2.0`）。详见
[LICENSE](LICENSE) 与 [NOTICE](NOTICE)。第三方组件保留各自许可证。

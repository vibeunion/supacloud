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
| 用 AI 开发类型明确的业务应用 | [应用模板](docs/application-starter.md) | `@supacloud/app`、编译器、Elysia 适配器、生成契约和本地开发循环。 |
| 运行本地优先或小型单项目后端 | [SupaCloud Lite](packages/supacloud-lite/README.md) | Bun + PGlite，每个进程一个项目，并具有独立的存储与恢复边界。 |
| 管理多个隔离项目 | [平台运维](docs/platform-operations.zh-CN.md) | Pigsty、Management API、Web Console、项目生命周期、交付和运维恢复。 |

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

单项目本地或小型部署可以使用：

```bash
bun add @supacloud/lite
bunx supacloud-lite start
```

将匿名 key 用于 `@supabase/supabase-js`，不要把 service-role key 放入浏览器代码。
Lite 状态默认保存在 `.supacloud-lite/`。作为持久服务使用前，请阅读其
[兼容性与恢复边界](packages/supacloud-lite/README.md)。

<!-- section:architecture -->
## 架构设计

### 从声明到执行

![应用路径从 TypeScript 声明经过静态编译，生成契约并进入 Elysia 宿主；业务服务始终由应用负责。](docs/assets/readme/build-runtime.zh-CN.svg)

`@supacloud/app` 描述模块、Provider、Command 和路由契约；
`@supacloud/compiler` 分析应用图并生成普通工厂和契约；
`@supacloud/elysia` 将编译后的模块绑定到 HTTP 宿主。宿主仍需安装 Elysia；
该层不宣称支持任意框架，也不把编译通过等同于业务正确。

### 从请求到项目级存储

![授权后的存储请求先解析可信 projectRef，再路由到一个项目专属的 S3 绑定；不同后端之间不会自动回退。](docs/assets/readme/project-storage.zh-CN.svg)

完整平台只在完成授权后解析存储。已绑定项目使用一个具有独立 endpoint、
凭据、物理桶和根前缀的 S3 兼容后端。绑定无效或发生故障时直接返回错误，
不会回退到全局存储。已有对象需要按文档执行 adoption 流程，并安排无流量切换窗口。

<!-- section:compatibility -->
## 保证与证据

| 边界 | 应如何理解 |
| --- | --- |
| 仓库与发布版本 | 合并到 `main` 不代表对应软件包或二进制已经发布。 |
| TypeScript 框架 | 精确的 Elysia 与 Schema 组合见 [compatibility.json](packages/elysia/compatibility.json)，带日期的验收结果见[框架验收](docs/framework-acceptance.md)。 |
| 生成契约 | 编译器、TypeBox Schema、生成客户端和适配器需要协同升级，然后执行[契约迁移检查](docs/route-contract-migration.md)。 |
| Supabase 兼容性 | 兼容性限定在已说明、已测试的协议和工作流，不代表完整覆盖 Supabase Cloud。 |
| 运行时保证 | 内存测试不能证明 PostgreSQL 原子性或真实 S3 厂商行为。重试和预热是机制，不是 exactly-once 或零延迟保证。 |

将完整平台作为生产基础设施前，请阅读[自托管稳定基线](docs/self-hosted-stable-baseline.zh-CN.md)；
让 AI 修改应用前，请阅读[Vibecoding 黄金路径](docs/vibecoding-golden-paths.zh-CN.md)。

<!-- section:docs -->
## 文档导航

| 主题 | 从这里开始 |
| --- | --- |
| AI 辅助应用开发 | [黄金路径](docs/vibecoding-golden-paths.zh-CN.md) · [应用模板](docs/application-starter.md) · [应用框架](docs/application-framework.md) |
| 平台运维 | [稳定基线](docs/self-hosted-stable-baseline.zh-CN.md) · [平台运维](docs/platform-operations.zh-CN.md) · [CLI 指南](docs/cli-guide.md) |
| 运行时选择 | [SupaCloud Lite](packages/supacloud-lite/README.md) · [Edge Runtime](docs/edge-runtime-guide.md) · [后台函数](docs/background-functions.md) |
| 数据与交付 | [数据库治理](docs/database-governance.md) · [项目级 S3](docs/project-scoped-s3.md) · [前端托管](docs/frontend-hosting.md) |
| 可靠性与恢复 | [可观测性](docs/observability.md) · [备份与 PITR](docs/pigsty-backup-operations.zh-CN.md) · [发布证据](docs/release-evidence.md) |

[完整文档索引](docs/README.zh-CN.md)继续提供 API、迁移、架构记录和故障排查资料。

<!-- section:license -->
## 贡献与许可证

提交修改前请阅读 [CONTRIBUTING.md](CONTRIBUTING.md)。三种首页、示例和生成配图
需要保持同步，详见[README 配图维护说明](docs/readme-visuals.md)。

SupaCloud 自有代码采用 Apache License 2.0（`Apache-2.0`）。详见
[LICENSE](LICENSE) 与 [NOTICE](NOTICE)。第三方组件保留各自许可证。

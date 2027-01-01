# SupaCloud 框架性能对比方案

[English](framework-performance-benchmark.md) | [简体中文](framework-performance-benchmark.zh-CN.md)

## 目标

每次 SupaCloud 核心版本发布或基准套件变更后，在固定的云端 CI runner（`ubuntu-24.04`）上自动测量 SupaCloud 原生 AOT 宿主与主流框架的同契约 HTTP 开销，用于两件事：

1. 量化 `@supacloud/host`（零 Elysia 原生 `Bun.serve` 路由表 + 编译器静态 TypeBox `Code()` AOT 校验器 + `--compile --bytecode --trim` 独立可执行文件）相对原生框架的开销收敛效果；
2. 在相同请求契约、预检探针与受控客户端下，给出 SupaCloud 与 Hono、Elysia、Gin、Fastify、Express、NestJS 的可复现横向对比。

“性能强”只能在同一场景、同一 runner、重复测量后成立。单次 CI 结果是相对框架开销信号，不是生产容量承诺。关于 SupaCloud 与 NestJS、AdonisJS v6、Elysia、Fastify 在编译期 DI/AOP、零 `eval` AOT、`.linq` 与 `SC4255` 数据库索引治理上的完整架构机制对比，详见 [SupaCloud 与主流框架架构对比与选型指南](framework-comparison.zh-CN.md)。

## 对比矩阵（9 条同契约路径）

| 路径 ID | 运行时与形态 | 校验机制 | 角色 |
| --- | --- | --- | --- |
| `supacloud-bun-native-compiled` | Bun 1.5 `--compile --bytecode --trim` 独立二进制 | `@supacloud/compiler` 静态 TypeBox `Code()` AOT | 单二进制生产交付主路径 |
| `supacloud-bun-native-aot` | Bun 1.5 + `@supacloud/host` | `@supacloud/compiler` 静态 TypeBox `Code()` AOT (`requireStaticValidators: true`) | 原生 `Bun.serve({ routes })` 宿主主路径 |
| `elysia-native-contract-bun` | Bun 1.5 + Elysia 2 原生 | Elysia 2 TypeBox route schema | Bun 内部对照基线 |
| `hono-bun` | Bun 1.5 + Hono 5 | TypeBox `Compile()` 预编译校验 | Bun 生态轻量框架对手 |
| `gin-go` | Go 1.27 独立编译二进制 | `go-playground/validator` 标签（指针字段区分零值） | 编译型语言对手 |
| `fastify` | Node 24 + Fastify 5 | TypeBox JSON Schema + Ajv (`coerceTypes: false`) | Node 高性能对手 |
| `nestjs-node` | Node 24 + NestJS 12 (`@nestjs/platform-node`) | TypeBox Pipe | Node 企业级框架对照 |
| `nestjs-express` | Node 24 + NestJS 12 (`@nestjs/platform-express`) | TypeBox Pipe | Node 企业级框架对照 |
| `express` | Node 24 + Express 5 | TypeBox `Value.Check` 中间件 | Node 传统基线 |

## 请求场景、双负载驱动与契约校验

每轮重新启动独立子进程并轮换框架与场景顺序，覆盖三类同契约场景：

- `GET /json`（`static-json`）：静态路由分发与 JSON 序列化基线；
- `GET /params/benchmark`（`path-params`）：路径参数提取、契约校验与响应序列化；
- `POST /echo`（`json-body`）：JSON 请求体解析、静态 TypeBox 契约校验与响应序列化。

计时前必须通过合法边界值（`0`、空字符串 `""`）与 5 类非法输入探针（缺字段、错类型、`null`、非法 JSON 均须返回 4xx）。

为消除单线程 Node `fetch` 客户端在高吞吐原生服务（`Bun.serve` AOT / `Gin`）上先于服务端饱和的问题，云端全量运行同时产出两组可复核报告：

1. **`go-loadgen`（主报告 `report.json` / `report.md`）**：Go `net/http` keep-alive 并发压测器（默认并发 `64`），同时校验完整响应 JSON 字段相等并记录客户端 CPU 占比；
2. **`node-fetch`（历史基线对照 `report-node-fetch.json` / `report-node-fetch.md`）**：Node 24 原生 `fetch` 客户端（并发 `32`），保持与历史版本报告纵向可比。

## 云端 PostgreSQL 18 + ES256 真实用户认证业务压测（`db-auth`）

回环无库基准仅隔离 HTTP 路由与参数校验开销；为验证真实业务链路下的端到端表现，`benchmarks/framework-comparison/db-auth/` 在云端 `ubuntu-24.04` Runner 上挂载 `postgres:18` 服务容器，对 9 条路径执行**不跨请求缓存验签结果或会话行**的完整用户认证压测。

### 业务与安全契约不变量

每轮启动前统一初始化 `auth_users` 与 `auth_sessions` 表并执行安全探针预检（篡改签名、已吊销会话、禁用账户必须返回 `401`，越权访问返回 `403`，非法请求体返回 `4xx`）：

- `GET /auth/me`（`auth-me`）：严格解析 `Authorization: Bearer` 头，执行 WebCrypto `ES256 (ECDSA P-256)` 非对称验签与 RFC 7515/7519 声明校验，实时查询 PostgreSQL 18 `auth_sessions INNER JOIN auth_users`（校验 `revoked_at IS NULL AND expires_at > NOW() AND u.is_active = TRUE`），构造冻结请求身份上下文（`Object.isFrozen(identity)`、`Object.isFrozen(access.permissions)` 与不可枚举 `accessToken`）并返回当前用户档案；
- `POST /auth/profile`（`auth-profile-update`）：完整 `ES256` 验签、RBAC 权限校验（`profile:write`）、静态请求体契约校验、PostgreSQL 18 会话联表校验与 `UPDATE auth_users ... RETURNING` 持久化更新；
- `POST /auth/login`（`auth-login`）：请求体契约校验、PostgreSQL 18 账户查询、`PBKDF2-HMAC-SHA256`（1,000 次迭代 + 恒定时间比对）密码校验、`INSERT INTO auth_sessions` 会话写入与 `ES256` 私钥签发令牌。

### 云端 CI 实测结果（GitHub Actions Run `51860821603`）

测试环境：`linux/x64`（`AMD EPYC 9V45 96-Core Processor`，4 vCPU，`ubuntu-24.04`）+ `postgres:18`，`3,000 请求 × 5 轮` 独立子进程轮换中位数，`go-loadgen` keep-alive 并发 `64`，预热 `300` 请求，数据库连接池上限 `32`，全部 27 组场景 `0` 错误。编译产物体积：`supacloud-stage2-aot` Stage-1 `.aot.ts` 为 `1,226.9 KiB`、单文件二进制 `61.94 MiB`；`supacloud-bytecode` 为 `87.33 MiB`；`gin-go` 为 `29.81 MiB`。

#### 1. `GET /auth/me`（ES256 验签 + PG18 实时会话联表查询）

| 框架 / 运行时 | 中位 RPS | P50 (ms) | P95 (ms) | P99 (ms) | 错误数 |
| :--- | ---: | ---: | ---: | ---: | ---: |
| **SupaCloud Stage-2 Native `--aot` (`.aot.ts` + `Bun.SQL`)** | **16,248.1** | 3.759 | **6.047** | **8.078** | 0 |
| **SupaCloud Bytecode + FTL JIT (`Bun.SQL`)** | **16,131.7** | **3.715** | 6.577 | 8.239 | 0 |
| **SupaCloud Native Host (`Bun.serve` + `Bun.SQL`)** | **15,754.2** | 3.762 | 6.953 | 8.860 | 0 |
| Hono 5 (`Bun 1.5` + `Bun.SQL`) | 15,416.3 | 3.900 | 6.770 | 8.602 | 0 |
| Elysia 2 (`Bun 1.5` + `Bun.SQL`) | 14,802.8 | 4.064 | 6.835 | 8.087 | 0 |
| Gin 1.11 (`Go 1.27` + `database/sql pq`) | 14,288.0 | 3.865 | 9.207 | 13.107 | 0 |
| NestJS 12 (`Node 24` + `pg.Pool`) | 9,659.1 | 6.383 | 9.157 | 10.421 | 0 |
| Fastify 5 (`Node 24` + `pg.Pool`) | 7,732.0 | 7.478 | 13.526 | 19.299 | 0 |
| Express 5 (`Node 24` + `pg.Pool`) | 7,528.7 | 7.824 | 11.434 | 13.361 | 0 |

#### 2. `POST /auth/profile` 与 `POST /auth/login`

| 框架 / 运行时 | `POST /auth/profile` 中位 RPS (P50 / P95 / P99 ms) | `POST /auth/login` 中位 RPS (P50 / P95 / P99 ms) | 错误数 |
| :--- | ---: | ---: | ---: |
| **SupaCloud Native Host (`Bun.serve` + `Bun.SQL`)** | **4,215.5** (12.444 / 35.849 / 50.948) | **7,260.4** (8.648 / 12.828 / 15.210) | 0 |
| **SupaCloud Stage-2 Native `--aot` (`.aot.ts` + `Bun.SQL`)** | **4,029.6** (13.079 / 38.762 / 54.056) | **7,289.3** (8.114 / 12.870 / 15.477) | 0 |
| **SupaCloud Bytecode + FTL JIT (`Bun.SQL`)** | **4,052.6** (12.932 / 37.832 / 56.100) | **7,023.9** (8.525 / 13.715 / 17.891) | 0 |
| Hono 5 (`Bun 1.5` + `Bun.SQL`) | 4,178.5 (12.449 / 36.932 / 53.397) | 6,678.1 (8.271 / 13.887 / 17.572) | 0 |
| Elysia 2 (`Bun 1.5` + `Bun.SQL`) | 3,814.1 (13.426 / 39.881 / 57.750) | 7,655.7 (8.059 / 12.252 / 14.058) | 0 |
| Gin 1.11 (`Go 1.27` + `database/sql pq`) | 4,011.1 (13.637 / 34.591 / 47.360) | 5,935.6 (10.098 / 18.471 / 22.422) | 0 |
| Fastify 5 (`Node 24` + `pg.Pool`) | 3,613.2 (15.711 / 30.477 / 41.296) | 4,628.4 (13.436 / 19.478 / 22.169) | 0 |
| NestJS 12 (`Node 24` + `pg.Pool`) | 3,598.5 (16.228 / 27.753 / 35.302) | 4,012.5 (14.994 / 21.900 / 29.914) | 0 |
| Express 5 (`Node 24` + `pg.Pool`) | 3,482.7 (15.787 / 25.949 / 75.988) | 3,649.9 (16.935 / 23.749 / 28.159) | 0 |

## CI 与发布触发链路

`.github/workflows/framework-comparison.yml`（回环 HTTP 开销与 README 自动同步）与 `.github/workflows/framework-db-auth-benchmark.yml`（PostgreSQL 18 + ES256 真实用户认证压测）共同覆盖云端持续验证：

1. **`workflow_run`（监听 `Release Please` 在 `main` 完成）**：解决 `GITHUB_TOKEN` 发版事件不级联触发 `on: release` 工作流的问题；当 `chore: release main` 合入且涉及 `compiler`、`app`、`host`、`edge-runtime`、`supacloud` 版本发布时自动在云端跑全量对比；
2. **`workflow_dispatch`（手动/按需云端压测）**：两套工作流均支持指定 `ref`、`requests`、`rounds`、`concurrency` 在固定 `ubuntu-24.04` 云端 Runner 生成对比报告与可下载构件（`framework-comparison.yml` 还可通过 `sync_readme=true` 自动提 PR 刷新三语 README 与 SVG 图表）；
3. **`release`（`published`）**：兼容手动或恢复发布的 `host-v*`、`app-v*`、`compiler-v*`、`supacloud-v*`、`edge-runtime-v*`、`management-api-v*` Release；
4. **`pull_request`（改动核心运行时或基准目录时）**：`framework-comparison.yml` 执行 9 适配器契约冒烟压测；当改动涉及 `packages/{host,compiler,db}/**` 或 `benchmarks/framework-comparison/**` 时，`framework-db-auth-benchmark.yml` 自动拉起 `postgres:18` 容器跑完 5 轮认证业务压测并输出 Check-Run 结构化摘要与报告构件。

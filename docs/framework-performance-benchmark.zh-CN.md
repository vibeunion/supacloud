# SupaCloud 框架性能对比方案

## 目标

每次 SupaCloud 核心版本发布或基准套件变更后，在固定的云端 CI runner（`ubuntu-24.04`）上自动测量 SupaCloud 原生 AOT 宿主、Elysia 适配器与主流框架的同契约 HTTP 开销，用于两件事：

1. 量化 `@supacloud/elysia/bun-native`（零 Elysia 原生 `Bun.serve` 路由表 + 编译器静态 TypeBox `Code()` AOT 校验器 + `--compile --bytecode --trim` 独立可执行文件）相对旧版 Elysia 包装层及原生框架的开销收敛效果；
2. 在相同请求契约、预检探针与受控客户端下，给出 SupaCloud 与 Hono、Elysia、Gin、Fastify、Express、NestJS 的可复现横向对比。

“性能强”只能在同一场景、同一 runner、重复测量后成立。单次 CI 结果是相对框架开销信号，不是生产容量承诺。

## 对比矩阵（10 条同契约路径）

| 路径 ID | 运行时与形态 | 校验机制 | 角色 |
| --- | --- | --- | --- |
| `supacloud-bun-native-compiled` | Bun 1.5 `--compile --bytecode --trim` 独立二进制 | `@supacloud/compiler` 静态 TypeBox `Code()` AOT | 单二进制生产交付主路径 |
| `supacloud-bun-native-aot` | Bun 1.5 + `@supacloud/elysia/bun-native` | `@supacloud/compiler` 静态 TypeBox `Code()` AOT (`requireStaticValidators: true`) | 原生 `Bun.serve({ routes })` 宿主主路径 |
| `supacloud-elysia-bun` | Bun 1.5 + `@supacloud/elysia` (Elysia 2) | Elysia 2 route schema + 静态 AOT | Elysia 兼容宿主对照 |
| `elysia-native-contract-bun` | Bun 1.5 + Elysia 2 原生 | Elysia 2 TypeBox route schema | Bun 内部对照基线 |
| `hono-bun` | Bun 1.5 + Hono 4 | TypeBox `Compile()` 预编译校验 | Bun 生态轻量框架对手 |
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

## CI 与发布触发链路

`.github/workflows/framework-comparison.yml` 覆盖四类触发路径：

1. **`workflow_run`（监听 `Release Please` 在 `main` 完成）**：解决 `GITHUB_TOKEN` 发版事件不级联触发 `on: release` 工作流的问题；当 `chore: release main` 合入且涉及 `elysia`、`compiler`、`app`、`edge-runtime`、`supacloud` 版本发布时自动在云端跑全量对比；
2. **`workflow_dispatch`（手动/按需云端压测）**：支持指定 `ref`、`requests`、`rounds`、`concurrency` 随时在固定 `ubuntu-24.04` 云端 Runner 生成对比报告；
3. **`release`（`published`）**：兼容手动或恢复发布的 `elysia-v*`、`app-v*`、`compiler-v*`、`supacloud-v*`、`edge-runtime-v*`、`management-api-v*` Release；
4. **`pull_request`（改动 `benchmarks/framework-comparison/**` 或该工作流时）**：自动执行单测与 10 适配器契约冒烟压测，防止基准脚本静默腐化。

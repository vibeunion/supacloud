# 框架性能优化准入规则

## 原则

性能是约束条件，不是目标函数。SupaCloud 的价值主要在编译期契约、模块与 DI、
command governance、错误语义、OpenAPI/GraphQL 和部署体验。任何性能改动必须先
证明不破坏这些能力，再证明在真实路由形态下有收益。

## 不可妥协清单

以下行为不因性能优化而改变：

- Elysia 生命周期 hook、HTTP policy 和 command governance 的执行顺序；
- `ApplicationError`、校验错误、`Response` 与普通对象的错误映射；
- 404/405、参数路由优先级和 trailing slash 语义；
- request context、request scope 和 pending work 的生命周期；
- 插件回退、模块边界和编译产物的兼容性；
- OpenAPI/GraphQL 文档与诊断信息的完整性；
- 开发期错误可读性、日志和 tracing 的可观测性。

## 准入顺序

1. 先做语义和开发体验检查，再谈 RPS。
2. 用真实路由形态（带 policy/command/hook）测 p95/p99，不用裸路由代替。
3. benchmark 只作为防回退和定位异常的工具，不作为架构决策的唯一依据。
4. 新路径默认 opt-in；先证明收益，再考虑扩大范围。
5. 任何改动必须保留回退到现有 Elysia 路径的能力。

## 当前数据

在 2026-11-27 的 framework-comparison 运行中：

- Gin 的服务端进程树 CPU 为 270% 到 304%，Bun 路径为 69% 到 89%。Gin 的
  RPS 领先主要来自多核扩展，不只是单请求效率。
- phase profile 显示 Elysia 的 route lookup + parse/validate 约 4µs，
  handler 和 serialize 均为亚微秒级；每个请求的大头在 Bun.serve 传输和
  客户端，而不是 Elysia 内部。
- `normalize: false` 在 body 路由上约 +6%，但会改变额外属性的校验语义，
  因此只保留为 A/B 开关，不作为默认值。

## 优化分级

| 级别 | 内容 | 当前结论 |
| --- | --- | --- |
| P1 | 关闭 body 路由与原生 Elysia 的差距，A/B `normalize` | 已具备测量工具，`normalize` 收益有限且改语义 |
| P2 | 复杂 schema 的 AOT/frozen validator | 等复杂 schema 的 A/B 数据 |
| P4 | pipeline/command 路由的分配优化 | 等生产路由占比数据 |
| P3 | 编译期精确路由 fast path | 默认关闭；只有在 phase profile 证明 route dispatch 占比足够高时才做 |

P3 即使完全绕过 Elysia，也受单进程 Bun 的传输和 CPU 上限约束；在当前机器上，
raw Bun 的 static/body 仍低于 Gin，因此不应以“跑赢 Gin”为默认目标。

# SupaCloud 与 NestJS、AdonisJS、Elysia、Fastify 及 .NET / Metalama 架构对比与选型指南

[English](framework-comparison.md) | [简体中文](framework-comparison.zh-CN.md)

本文从编译模型、运行期开销、数据库安全与索引治理、单二进制 Native AOT 交付以及多租户基础设施协同五个工程维度，对比 **SupaCloud 应用工程栈**（`@supacloud/app` + `@supacloud/compiler` + `crates/app-compiler` + `@supacloud/host` + `@supacloud/db`）与 TypeScript / Node.js / Bun 生态中四款代表性后端框架：**NestJS 12**、**AdonisJS v6**、**Elysia 2** 与 **Fastify 5**。

同契约云端基准压测的脚本、Runner 规格与复现方式详见 [框架层性能对比测试方案](framework-performance-benchmark.zh-CN.md)。

## 1. 架构定位差异：编译期全栈治理引擎 vs 运行期 HTTP / MVC 框架

主流 TypeScript 后端框架通常分布在光谱的两端：

1. **运行期反射与 IoC 容器框架（NestJS、AdonisJS v6）**：提供完善的模块化分层、依赖注入、守卫/拦截器或 ActiveRecord ORM，但依赖启动阶段的运行期元数据扫描（`reflect-metadata`）、动态 IoC 容器查找与运行期对象校验，无法在编译阶段闭合数据库 RLS 策略、SQL 复合索引覆盖或零动态代码生成（`--disallow-code-generation-from-strings=strict`）约束。
2. **轻量 HTTP 路由微框架（Fastify、Elysia）**：聚焦 HTTP 路由分发与 JSON Schema 校验吞吐，但本身不包含静态依赖注入作用域隔离、跨模块分层门禁、持久化事务回执状态机与 PostgreSQL 行级安全治理；同时其默认高性能校验器（Fastify 的 `ajv` / `fast-json-stringify`、Elysia 的 TypeBox `TypeCompiler`）均依赖运行期 `new Function(...)` 动态拼装代码，在严格零 `eval` / Native AOT 沙箱中会直接阻断。

SupaCloud 走的是第三条路线（对齐 **.NET Source Generators + Metalama 编译期 Fabric + ASP.NET Core Native AOT**）：**保留 NestJS / Angular 的模块化构造器注入人体工学，在构建期通过 Rust Oxc（`crates/app-compiler`）与 TypeScript 7.1（`tsgo` `contentMapper`）双层编译器将 DI 容器、8 层 AOP 切面、TypeBox 校验器、`.linq` / `.read.sql` 查询与 PostgreSQL `FORCE ROW LEVEL SECURITY` 全部静态展开为零反射、零 `eval` 的扁平代码**，直接运行于原生 `Bun.serve`（`@supacloud/host`）。

```text
                [运行期动态容器 / 反射]                     [编译期静态展开 / 零容器 AOT]
  全栈模块化    NestJS 12 (reflect-metadata + Pipe/Guard)   SupaCloud (@supacloud/app + compiler + db)
  与领域治理    AdonisJS v6 (Runtime IoC + Lucid ORM)       - 零容器静态 DI + 8 层 Metalama Fabric
                                                            - 静态 TypeBox Code() + O(K) 单遍序列化
                                                            - .linq/.logdef/.zmodel + SC4255 EXPLAIN 门禁
  ----------------------------------------------------------------------------------------------------
  HTTP 传输层   Fastify 5 (avvio + Ajv new Function)        @supacloud/host (纯 Bun.serve 零 Elysia 宿主)
  与路由微内核  Elysia 2 (链式泛型推导 + TypeCompiler JIT)   - 兼容 Stage-2 Native AOT + PGO 符号重排
```

## 2. 十维核心工程机制对比矩阵

| 工程维度 | SupaCloud (`app` + `compiler` + `host` + `db`) | NestJS 12 | AdonisJS v6 | Elysia 2 | Fastify 5 | **.NET 9/10 + Metalama (2026.1)** |
| --- | --- | --- | --- | --- | --- | :--- |
| **依赖注入（DI）与作用域检查** | 编译期 `ts.TypeChecker` 静态拓扑展开为零容器单态工厂；编译期阻断循环依赖（`SC1001`）、跨作用域泄漏（`SC1002`）与跨切片越界引用（`SC1003`） | 运行期 `reflect-metadata` + 动态容器解析；作用域错配与隐式循环常推迟至启动或请求期暴露 | 运行期 IoC 容器（字符串别名/类绑定）；无编译期作用域 DAG 静态证明 | 无内置模块 DI 容器；通过 `.decorate()` / `.derive()` 按实例链注入请求上下文 | 无内置 DI 容器；通过 `avvio` 插件树与 `fastify.decorate` 挂载共享实例 |
| **横切面（AOP）与防回退棘轮** | Metalama 对齐的 8 层静态边界 Fabric，编译期展开为固定顺序洋葱调用链；内置闭包不可变性检查（`SC4051`）、`divorce` 源码物化与 `SC4230`–`SC4254` 架构棘轮 | 运行期 Guard / Interceptor / Pipe / Filter 动态链 + RxJS Observable 包装开销 | 运行期 HTTP Middleware + Bouncer 授权钩子 | 运行期生命周期钩子（`onBeforeHandle` / `onAfterHandle`） | 运行期生命周期钩子（`onRequest` / `preHandler` / `onSend`） | 编译期 MSIL / Roslyn AST 重写、Fabric 与架构验证；允许方法体内部与属性 Getter 黑盒插桩及 `[Introduce]` 合成成员，需替换专有 `Metalama.Compiler` |
| **契约校验、序列化与零 `eval` AOT** | 编译期生成单态 TypeBox `Code()` 源码 + `O(K)` 单遍可信 JSON 序列化器；100% 满足 `--disallow-code-generation-from-strings=strict` 与 Stage-2 Native AOT | 默认 `class-validator` / `class-transformer` 运行期反射遍历，装饰器与反射元数据阻碍纯静态裁剪 | VineJS 预编译 Schema 校验器，面向 Node.js 运行时，无单二进制 Native AOT 管线 | TypeBox `TypeCompiler.Compile` 在运行期调用 `new Function` 动态生成代码，触发严格零 `eval` 阻断 | `ajv` 与 `fast-json-stringify` 默认依赖运行期 `new Function` 动态编译（需额外离线预编译方可规避） |
| **宿主传输层与运行时底座** | `@supacloud/host` 直接驱动原生 `Bun.serve`（物理禁用 Elysia，`APPLICATION_DELIVERY_TIER_ELYSIA_FORBIDDEN`），零适配器中间层 | 抽象 HTTP Adapter（包裹 Express 5 或 Fastify 5），多一层框架桥接与上下文分配 | 自研 Node.js `http` 路由与 `HttpContext` 封装 | 原生 `Bun.serve` 路由封装 | 原生 Node.js `http` / `http2` + `find-my-way` 基数树路由 |
| **语言拓展与零落盘虚拟模块** | TypeScript 7.1 `contentMapper` + Rust Oxc 原生直引 `.zmodel`、`.graphql`、`.read.sql`、`.linq`（含 `groupBy`/`having`/Keyset 游标）与 `.logdef`（零分配日志 + `Symbol.dispose`），带精确 UTF-16 `SpanMap` | 仅标准 `.ts`；GraphQL / Prisma 依赖独立 CLI 落盘生成文件后再编译 | 仅标准 `.ts` + Edge 服务端模板引擎 | 仅标准 `.ts` | 仅标准 `.ts` / `.js` |
| **PostgreSQL RLS 与复合索引校验** | ZModel 编译投射 `FORCE ROW LEVEL SECURITY` + `(SELECT auth.uid())` InitPlan（`SC4235`）；`SC4255` 统一校验 `.linq` / `.read.sql` / 内联 SQL 的 B-tree E-S-R / E-G-S 复合索引与 PGlite/PG `EXPLAIN` 退化，支持一键写回 `@@index` | 无内置数据库治理；交由 Prisma / TypeORM / Drizzle，缺乏编译期 RLS 与 B-tree 索引覆盖证明 | 内置 Lucid ActiveRecord ORM；迁移与查询均在运行期构建，无编译期 RLS 或索引覆盖门禁 | 无内置数据层；用户自行拼装 Drizzle / Prisma / `Bun.SQL` | 无内置数据层；通过 `@fastify/postgres` 或第三方 ORM 接入 |
| **持久化写操作与类型化错误契约** | `@Command` 单次数据库 RTT CTE 原子落盘回执、审计与 Outbox；默认强制 `Effect<A, E, R>` 错误穷尽映射与有界重试（`SC3030`–`SC3050`） | 普通 `async` 控制器 + `HttpException` 抛出；幂等回执与 Outbox 需业务自行实现 | 普通 `async` 控制器 + 异常处理器；内置队列/事件需外部 Redis 驱动 | 普通 `async` 函数返回联合状态；无持久化命令账本原语 | 普通 `async` 处理器；无内置持久化命令或类型化错误代数 |
| **大型工程类型检查扩展性** | 控制器与 Command 保持显式扁平签名 + Rust Oxc 8 通道多核并行语法扫描 + `< 4 KB` `.supacloud/ai-digest.md`，百模块级单体增量检查稳定 | 扁平类方法签名，`tsc` 扩展性稳定，但隐式装饰器字符串与动态模块易产生运行期盲区 | 扁平控制器类签名，目录约定清晰 | 深度链式泛型路由累加在路由规模扩大后显著拉高 `tsc` 类型推导耗时与编辑器内存占用 | 路由泛型按单端点隔离，但跨插件 `declare module 'fastify'` 全局扩充需手工维护一致性 |
| **端到端客户端与多语言 SDK** | 同一 `ApplicationGraph` 零反射生成 `client.ts`（含强制幂等键约束）、OpenAPI 3.1（含破坏性变更 `openapi-diff`）及 Python / Go / Dart SDK | `@nestjs/swagger` 运行期扫描生成 OpenAPI，再借外部工具二次生成客户端 | Tuyau 提供基于路由的端到端 TypeScript 客户端类型同步 | Eden Treaty 基于服务端导出类型直接推导 TypeScript 客户端，无需代码生成 | 依赖 `@fastify/swagger` 导出 OpenAPI 后接入外部生成器 |
| **多租户平台与自治运维协同** | 原生接入 Rust `Pingap` 网关、`data-gateway`（内置 `pgredis` L1 + `LISTEN/NOTIFY` 缓存与限流）、`Postrust`、`opsd` Release Saga v2 与单文件 `Standalone` | 纯应用进程；网关、多租户隔离、Redis 缓存、队列与回滚发布需外部基础设施拼装 | 纯应用进程；缓存、会话、限流与队列依赖 Redis 等外部中间件 | 纯应用进程 | 纯应用进程 |

## 3. SupaCloud 相对五款主流技术栈的六项核心结构优势

### 3.1 兼得 NestJS 的企业级模块秩序与超越微框架的零开销执行

在传统选型中，团队往往被迫在**“架构治理能力（NestJS / AdonisJS）”**与**“极致吞吐和冷启动（Elysia / Fastify）”**之间二选一：引入运行期 IoC 容器、拦截器链与反射校验必然带来请求路径分配与冷启动惩罚；退回微框架又会让百人协作的模块化单体退化为缺乏边界约束的胶水代码。

SupaCloud 通过编译期静态展开消除了这一对立：开发者编写与 NestJS / Angular 同构的 `@Module`、`@Controller`、`@Injectable`、`@Command` 与 8 层 Fabric 切面，但 `@supacloud/compiler` 在构建期完成全部依赖拓扑求值、作用域校验与切面织入，产出的 `generated/application.ts` 仅包含直接函数调用与单态对象字面量（由 `SC4254` 守护 JavaScriptCore Hidden Class 单态内联缓存）。

在云端固定规格实测（GitHub Actions Run `51860821603`，`ubuntu-24.04` 4 vCPU + `postgres:18`，无跨请求缓存的真实 `ES256` 非对称验签 + PostgreSQL 会话联表查询 `GET /auth/me`）中：

- **SupaCloud Stage-2 Native `--aot`**：中位吞吐 **`16,248.1 RPS`**（P95 `6.047 ms`，P99 `8.078 ms`）；
- **SupaCloud Native Host (`Bun.serve`)**：中位吞吐 **`15,754.2 RPS`**；
- **Elysia 2 (`Bun 1.5`)**：中位吞吐 **`14,802.8 RPS`**；
- **NestJS 12 (`Node 24`)**：中位吞吐 **`9,659.1 RPS`**；
- **Fastify 5 (`Node 24`)**：中位吞吐 **`7,732.0 RPS`**。

即在携带完整模块 DI、RBAC 权限冻结身份上下文与静态响应契约的前提下，SupaCloud 在真实认证查库链路上不仅显著领先运行于 Node 24 的 NestJS（约 `1.68x`）与 Fastify（约 `2.10x`），也因消除了运行期动态包装而略优于同在 Bun 1.5 上的 Elysia 2。

### 3.2 为什么物理移除 Elysia 并彻底淘汰运行期 `new Function` 校验

Fastify（`ajv` + `fast-json-stringify`）与 Elysia（TypeBox `TypeCompiler.Compile`）之所以比传统反射校验快，核心技巧都是在服务启动或首次命中路由时拼接 JavaScript 字符串并调用 `new Function(...)` 即时编译。然而该机制在现代高安全与 AOT 部署下存在两项硬伤：

1. **违反严格零动态代码生成门禁**：在开启 `--disallow-code-generation-from-strings=strict` 的多租户 Edge Worker 沙箱或锁死 V8/JSC JIT 权限的合规环境中，任何 `eval` / `new Function` 调用都会在运行期直接抛出异常崩溃。
2. **阻断 Native AOT 与冷启动确定性**：静态编译器无法分析运行期拼出的函数体，且数百条路由在冷启动阶段集中编译 Schema 会抬高首请求延迟。

因此，`@supacloud/host` 已物理退役早期 Elysia 适配层（由 `crates/app-compiler` 的 `zero_eval.rs` 与交付打包门禁强制执行 `APPLICATION_DELIVERY_TIER_ELYSIA_FORBIDDEN`，并在 `SC4108` 中将 `elysia`、`ajv` 列为 AOT 阻断项）：

- **请求侧**：`@supacloud/compiler` 在构建期直接将路由 TypeBox Schema 编译为具名静态 TypeScript 布尔窄化代码（`typebox-aot.ts`），无任何运行期 Schema 图留存（`omitRuntimeSchemas: true`）。
- **响应侧**：针对已通过 ZModel / `DataCatalogDocument` 证明列非空性与标量类型的查询结果，编译器自动晋升为单遍直接字符串拼接序列化器（`O(K)` trusted-JSON fast-path），省去 `JSON.stringify` 对已知安全整数、UUID 与布尔字段的二次动态扫描。

### 3.3 双层编译器（Rust Oxc + TypeScript 7.1 `contentMapper`）突破 `.ts` 语言边界

NestJS、AdonisJS、Elysia 与 Fastify 均受限于标准 `.ts` 文件边界——只要涉及 ORM 模型、SQL 查询文件或 GraphQL 查询，就必须依赖外部 CLI 先在磁盘生成 `.ts` 胶水文件（易引发磁盘生成物漂移），或者退化为运行期字符串拼接与深层泛型体操。

SupaCloud 将编译器拆分为职责清晰的两层：

- **Rust Oxc AST 数据面（`crates/app-compiler`）**：利用 `oxc_parser` 竞技场内存分配与 `rayon` 多核并行（支持常驻 NDJSON `worker` 会话），在毫秒级完成 8 类跨文件纯语法治理扫描（`SC4108`、`SC4230`/`SC4236`、`SC4249`、`SC4253`、`SC4254`、零 `eval` 审计）以及 `.linq` / `.logdef` 源码降级转译。
- **TypeScript 7.1（`tsgo`）`contentMapper` 语义控制面**：在编译器、Bun 运行时插件、Vite 构建与 `SupaCloudLanguageServer` LSP 中统一在内存虚拟映射 5 类领域源文件，并维护精确到字节/字符的双向 `SpanMap`：
  - **`.zmodel`**：直接导入强类型表契约、迁移指纹与 RLS 策略元数据；
  - **`.linq`**：提供类型安全的类 C# LINQ 声明式查询（覆盖 `from`、`join`/`leftJoin`、`where`、`groupBy`、`having`、`count`/`countDistinct`/`sum`/`min`/`max`、`distinct`、`orderBy*`/`thenBy*` 以及自动展开为 PostgreSQL 行值元组 `(a, b) > ($1, $2)` 或混合方向析取谓词的 `afterCursor`/`beforeCursor` Keyset 游标分页），构建期直接降级为参数化 `$1..$N` SQL 与单态 Row Mapper，零运行期 ORM 查询构建开销；
  - **`.logdef`**：对齐 `.NET [LoggerMessage]`，编译生成先判断 `logger.isEnabled(level)` 再求值参数的零分配结构化日志函数、编译期敏感字段（`pii` / `secret`）自动脱敏，以及基于 `using scope = beginScope(...)`（`Symbol.dispose`）的词法作用域追踪；
  - **`.read.sql` 与 `.graphql`**：直接导入经 Schema 校验的参数化只读 SQL 执行器与零依赖 GraphQL 操作解析器。

### 3.4 编译期闭合的数据库治理：从 `FORCE RLS` 到 `SC4255` 索引与 `EXPLAIN` 门禁

在上述四款外部框架中，数据库慢查询与多租户越权几乎只能在集成测试或线上故障时暴露：开发者少写了一个 `WHERE tenant_id = ...` 就可能泄漏跨租户数据；在 `.linq` 或 ORM 中写了多列过滤加排序分页，却忘了建匹配的 B-tree 复合索引，表数据量过万后立即退化为全表扫描与磁盘外部排序。

SupaCloud 将数据库安全与查询执行计划前置到了编译期：

1. **数据库引擎强制兜底的 `FORCE ROW LEVEL SECURITY`**：`zenstack/schema.zmodel` 中的 `@@allow` / `@@deny` 确定性投射为 PostgreSQL 19 `ENABLE` + `FORCE ROW LEVEL SECURITY` 策略，并由 `SC4235` 强制包裹 `(SELECT auth.uid())` InitPlan 避免逐行重算、由 `SC4234` 强制校验外键索引、由 `SC4101` 校验 RLS 谓词索引。
2. **`SC4255` 统一复合索引校验与一键 QuickFix**：编译器自动提取 `.linq`、`.read.sql` 与内联 `SELECT` SQL 中的等值过滤列（Equality）、分组列（GroupBy）、排序列与方向（Sort `ASC`/`DESC`）及范围谓词（Range），对照 `schema.zmodel` 的 `@@index` / `@@unique` / `@id` 校验 B-tree 最左前缀法则（E-S-R / E-G-S）与 Keyset 游标方向一致性；缺失索引时直接报错并附带 `add_zmodel_composite_index` 语义修复，执行 `supacloud-compiler fix --write` 即可将精确的 `@@index([...])` 写回对应 `model`。
3. **基于嵌入式 PGlite / PostgreSQL 的 `EXPLAIN (FORMAT JSON)` 物理计划验证**：开启 `sql-prepare-verify` 后，编译器在真实 PostgreSQL 优化器（零外部依赖嵌入式 `PGlite` 或远端实例）上执行参数化 `PREPARE` 与 `EXPLAIN (FORMAT JSON, GENERIC_PLAN)`，自动拦截高基数表上的 `Seq Scan` 全表扫描与外排 `Sort` 退化，并按 `(schemaHash, sqlHash, mode)` 持久化缓存至 `.supacloud/sql-prepare-cache.json`。

```ts
// orders-summary.linq —— 零落盘直引、编译期降级为参数化 SQL，并接受 SC4255 E-G-S 复合索引与 EXPLAIN 校验
import { OrdersTable } from "./schema.zmodel";

export const highValueCustomerSummary = from(OrdersTable)
  .where((o, p: { tenantId: string; status: string; minTotal: number }) =>
    o.tenant_id === p.tenantId && o.status === p.status,
  )
  .groupBy((o) => ({ customer_id: o.customer_id }))
  .having((g, p) => g.sum("total_cents") >= p.minTotal)
  .orderByAsc((g) => g.key.customer_id)
  .select((g) => ({
    customerId: g.key.customer_id,
    orderCount: g.count(),
    grossCents: g.sum("total_cents"),
  }));
```

### 3.5 零外部中间件依赖的 Rust 数据面与确定性运维闭环

使用 NestJS、AdonisJS、Elysia 或 Fastify 构建生产系统时，框架只接管进程内的 HTTP 请求路由；团队仍需额外部署和维护 Nginx/Kong 网关、Redis 缓存与限流集群、BullMQ 异步队列、对象存储签名网关以及自定义数据库迁移流水线。

SupaCloud 应用层与底层 30 个纯 Rust Crates 构成原生闭环：

- **免 Redis 缓存与限流（`pgredis`）**：`@supacloud/app` 内置的缓存与限流切面直接对接 `supacloud-data-gateway` 进程内零拷贝 L1 缓存与 PostgreSQL `LISTEN/NOTIFY` 事务一致性失效通道，省去独立 Redis 集群双写不一致与运维成本；
- **持久化 `@Command` 与 `worker-supervisor`**：单次 PostgreSQL CTE 事务同时写入业务状态、幂等回执、审计记录与 PGMQ / Webhook Outbox，由纯 Rust `supacloud-worker-supervisor` 驱动公平背压重试与死信隔离；
- **本地开发至多租户生产同构**：本地或单机直接以单个 `supacloud-standalone`（`SCR1`）二进制拉起完整 PostgreSQL + Auth + Realtime + Bun Worker 闭环；生产环境由 `supacloud-opsd` 执行带三级 Schema 重载门禁、逆拓扑自动 CAS 回滚与宿主机本地 Stage-2 `--aot-order=pgo.order` 派生的 Release Saga v2。

### 3.6 对比 .NET 9/10 + Metalama：完整吸收编译期精髓，规避专有编译器替换与黑盒织入

Metalama 是工业界成熟的 .NET 编译期 AOP 与架构验证标杆，SupaCloud 的 8 层 Fabric 级联、`divorce` 无损源码物化以及多项编译期契约均直接对标 Metalama 生态，并在不破除五项冻结架构上限的前提下完整吸收了其非侵入式能力：

- **已完整对齐并落地的 Metalama（`2024.2` / `2025.1` / `2026.1` LTS / `2027.0`）与 Roslyn 生态特性**：8 层确定性 Fabric 与类型级 `defineControllerFabric`、`.supacloud/aspects.introspection.json` 构建期持久化切面溯源索引与 LSP `Aspect Explorer` 入向 CodeLens / 隐式织入目标跳转 / `supacloud.aspectExplorer` 层级树（对标 `Metalama 2027.0` `.mlsym` 与 VS `Aspect Explorer`）、声明式 `.aspect-test.ts` + 行内 `// @expect-diagnostic` + `.fixed.ts` 黄金快照套件（对标 `Metalama.Testing.AspectTesting`）、参数级 `suppressDiagnostics[].target` 精确豁免与 `SC4233` 防扩面棘轮（`2024.2`）、`archPredicates`（`and`/`or`/`not`）引用谓词代数 + `ReferenceKinds`（`2025.1`）+ `@Internal({ allowBoundaries, allowReferenceKinds })` 模块内边界角色与 DI 引用方式隔离（`SC4240`/`SC4251`/`SC4257`）、基于 Rust Oxc 的 `syntax-pattern` AST 模式门禁与 `replaceWith` 自动修复（`SC4256`）、边界参数与 `@Immutable()` 深度不可变性静态分析（`SC6016`）、编译期单态 `compiledCacheKey` 展开与 128 字符哈希压缩 / `schemaVersion` / L1 `freezeSnapshots` / 分布式故障降级（`SC4055`）、Schema 绑定可复用 `[Invariant]` 契约、请求级单飞 `requestMemoizeAspect`、ZModel 数据分类驱动日志 PII 泄漏门禁（`SC6022`）与 `.logdef` `[LogProperties]` 嵌套 DTO 扁平化（`4263` `LOGGEN035`），以及 Roslyn `NetAnalyzers` 级 `AbortSignal` 签名与透传（`SC6020`/`SC6017`）、`using` 释放（`SC6018`）、异步阻塞 I/O 拦截（`SC6019`）、静态日志模板（`SC6021`）、异常因果链 `{ cause }` 保留（`SC6023` `CA2200`）与 WebCrypto CSPRNG 随机源门禁（`SC6024` `CA5394`）。
- **零专有编译器分叉（Zero Compiler Fork）**：Metalama 需要通过 NuGet 将微软官方 `csc` 编译器替换为专有分叉 `Metalama.Compiler`；SupaCloud 直接运行在官方标准 TypeScript `7.1.2`（`contentMapper` 协议）与纯安全 Rust 多线程 `oxc_parser`（`#![forbid(unsafe_code)]`）之上，前后端 100% 共享原生 TypeScript 类型且零编译器锁定。
- **显式边界确定性展开 vs 方法体内部黑盒改写**：Metalama 允许在任意私有方法内部、属性 Getter/Setter 上重写控制流或通过 `[Introduce]` 注入源码中不可见的合成成员，容易破坏“所见即所得”的故障排查体验；SupaCloud 严格限制在 `Module` / `Route` / `Command` / `Job` 四类显式边界展开，禁止多轮重试 `next()` 循环与篡改 `@Command` 返回对象引用（`Object.is` + 深度冻结）。
- **从代码切面直通 PostgreSQL 19 数据面与 Agent-Ready Web**：Metalama 的静态分析止步于 C# 进程内存边界，无法感知数据库引擎的真实策略与执行计划；SupaCloud 将编译期证明直接贯穿至 PostgreSQL 19 `FORCE RLS` 多租户强隔离、`.linq` / `.read.sql` 的 `SC4255` 复合索引与 `EXPLAIN (FORMAT JSON)` 退化拦截、单事务 `@Command` 幂等审计账本，并将前置契约与鉴权语义同步投射至 OpenAPI 3.1 与 W3C WebMCP 工具目录。

## 4. 客观选型边界：什么时候应该选择其他框架？

没有任何技术栈适合所有场景。SupaCloud 通过**收敛技术栈自由度**（锁定 Bun 原生宿主与 PostgreSQL 18/19）换取编译期端到端确定性；在以下场景中，外部框架仍是更合适的选择：

- **选择 NestJS**：团队运行在传统 Node.js 运行时，重度依赖大量仅支持 CommonJS 或 `reflect-metadata` 的存量内部 SDK，或者业务需要同时连接 MySQL、Oracle、MongoDB、gRPC 微服务网格且无法收敛至 PostgreSQL + Bun。
- **选择 AdonisJS v6**：构建经典的 Node.js 服务端渲染（Edge 模板 + Session Cookie）单体 Web 应用，团队偏爱 Ruby on Rails / Laravel 风格的 ActiveRecord 约定优于配置体验，且不需要多租户数据库 `FORCE RLS` 或单二进制 Native AOT 交付。
- **选择 Elysia**：构建无数据库或自带轻量存储、仅包含十几个端点的独立 Bun 边缘小服务，希望利用链式路由与 Eden 在几分钟内完成原型验证，且部署环境不要求 `--disallow-code-generation-from-strings=strict` 零 `eval` 门禁。
- **选择 Fastify**：工作在标准 Node.js LTS 生态中，需要极致轻量、成熟稳定的 HTTP 传输层与庞大的 `@fastify/*` 插件生态来构建 API 网关转发层或协议转换服务，且不需要框架接管领域层 DI、持久化命令状态机或数据库治理。
- **选择 SupaCloud**：以 **PostgreSQL + Bun/TypeScript** 为核心底座构建中大型业务系统、SaaS 多租户平台、高合规政企内网/离线交付系统（Ed25519 签名包 / 单二进制 AOT），或推进高密度 **AI Vibecoding 工程化**——需要编译器在代码合入前替人和 AI 兜住模块边界、类型零逃逸、行级数据隔离、B-tree 复合索引覆盖与持久化事务一致性。
- **选择 .NET 9/10 + Metalama**：团队主力技术栈为 C# / ASP.NET Core，依赖成熟的 .NET CLR 生态与重度面向对象的领域模型方法级插桩（如 WPF/MAUI `INotifyPropertyChanged` 属性重写或跨类 `[Introduce]` Mixin 注入），且无需与前端 TypeScript 全栈同构共享编译期契约。

### Metalama / .NET Roslyn 生态 Wave-5 与 Wave-6 终局收官补记

截至 Wave-5 与 Wave-6 终局收官，SupaCloud 在严格维持零反射、零业务方法体改写、零 `eval` / `Proxy` 五项硬上限的前提下，已完整吸收 Metalama `2025.1`–`2027.0`（含 `Metalama.Mcp`、`Metalama.Framework.Workspaces`、`Metalama.Patterns.Caching`、`Metalama.Extensions.Architecture.Aspects`）与 `.NET 9 / 10.2` Roslyn 生态的全部非侵入式工程能力：包括 `CachingProfile` 命名缓存契约（`SC4056`）、双层 L1+L2 `LayeredReadCacheStore`（默认 `prefer-primary` 主库防脏回填）、分片集群 `{hashTag}` 同槽共置（`createPgRedisCacheStore`）及级联标签依赖 DAG（`SC4057`）、`.logdef` 强类型指标 AOT 生成器与高基数/PII 维度门禁（`4264` / `SC6025`）、OASIS `SARIF 2.1.0` CI 代码扫描导出（`--sarif`）、零脚本自包含静态 HTML 织入双栏对比报告（`aspects --html`）、六项编译器与切面只读 MCP 工具（`app_aspect_introspect` / `app_aspect_preview_diff` / `app_syntax_pattern_search` / `app_compiler_diagnostics_sarif` / `app_diagnostic_explain` / `app_code_metrics`）、`@Closed()` / `InternalOnlyImplement` 受限实现门禁（`SC4258`）、`includeDerivedTypes` 派生类引用限制传递（`SC4240` / `SC4251`）、派生类命名规约（`SC4243`）、传染式 `@Experimental`（`SC4039`）、Fabric 与 `[Durable]` 编译器 AST 句柄泄漏校验（`SC4051`）、多应用 Workspace 切面聚合内省（`aspects --workspace`）、平台工具链兼容矩阵门禁（`SC4058`）、`--vcs-clean` 封闭构建干净源码门禁，以及自操作死分支与动态/静态正则 ReDoS 安全门禁（`SC6026` / `SC6027` / `SC6028`，总计 **260** 项结构化编译诊断）。

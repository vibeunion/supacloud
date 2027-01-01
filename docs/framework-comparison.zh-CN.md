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

## 5. 横切面（AOP）能力全景矩阵与五框架同场景语法对照

在实际业务工程中，“如何以最小侵入性统一实施鉴权、限流、多租户读缓存、写后缓存级联失效、结构化指标与入参/出参契约”直接决定了框架在百模块规模下的可维护性与运行期损耗。本节专门针对 **SupaCloud**、**.NET 9/10 + Metalama（`2026.1` LTS / `2027.0`）**、**NestJS 12**、**AdonisJS v6** 以及 **Elysia 2（含接入 `tsyringe` / `inversify` 等外部 IoC 容器）** 的横切面（AOP）能力与同场景代码写法进行逐项对照。

### 5.1 十六维 AOP 与架构即代码支持度对比表

| AOP / 架构治理维度 | SupaCloud (`@supacloud/app` + `compiler`) | .NET 9/10 + Metalama (`2026.1`–`2027.0`) | NestJS 12 | AdonisJS v6 | Elysia 2 + IoC (`macro` + `tsyringe`) |
| --- | --- | --- | --- | --- | --- |
| **1. 织入时机与编译器依赖** | **编译期静态展开**（官方标准 TS `7.1` `contentMapper` + 纯安全 Rust `oxc_parser`，**零编译器分叉**） | **编译期 MSIL / Roslyn 重写**（需将官方 `csc` 替换为专有 `Metalama.Compiler`） | **运行期动态拼接**（启动期扫描 `reflect-metadata` + 请求期构建拦截链） | **运行期中间件栈**（`start/kernel.ts` 懒加载类 + 请求期实例化） | **运行期钩子队列**（路由注册期按链式顺序压栈 + 运行期 `tsyringe` 反射解析） |
| **2. 切点边界与代码透明度** | **显式四边界**（`Module` / `Route` / `Command` / `Job`），不改写业务方法体，调试栈 100% 透明 | **任意粒度**（含私有方法、属性 Getter/Setter、字段与事件重写，以及 `[Introduce]` 合成隐式成员） | 控制器类与路由方法级（`@UseGuards` / `@UseInterceptors` / `@UsePipes`）；非 HTTP 服务调用需另引第三方代理 | **仅 HTTP 路由层**（`Server` / `Router` / `Named` 三层中间件）；Service 或后台任务直接调用不经过中间件 | **仅 HTTP 路由实例链**（`onBeforeHandle` / `resolve` / `onAfterHandle`）；普通 IoC Service 方法无原生切面边界 |
| **3. 跨层级联与配置深度合并** | **8 层确定性特化度级联**（`defaultAspects` -> 项目 `fabrics` -> `transitiveModuleFabric` -> `moduleFabric` -> `inherited` -> `controllerFabric` -> `@Controller` -> 操作级），内置 `optionsStrategy: "merge"` 编译期常量折叠 | 完整 `ProjectFabric` / `TransitiveProjectFabric` / `NamespaceFabric` / `TypeFabric` + `IHierarchicalOptions<T>` | 3 层（全局 `APP_INTERCEPTOR` -> 控制器级 -> 方法级），多层级参数合并需手写 `Reflector.getAllAndMerge` | 3 层固定顺序（`server.use` -> `router.use` -> 路由/分组 `.use(middleware.xxx(opts))`），无跨模块传递 Fabric | 依赖链式 `.guard()` / `.use()` / `.macro()` 词法注册先后顺序；后注册钩子不回溯生效于前序插件路由 |
| **4. 切面内 DI 注入与作用域证明** | `defineInjectableAspectFactory({ deps })` 接入同一编译期静态 DI 解析器，编译期阻断单例捕获请求对象（`SC1002`）与循环依赖（`SC1001`） | `[IntroduceDependency]` 注入目标类构造器或 `IServiceProvider` 服务定位器 | 拦截器标 `@Injectable()` 注入依赖；若全局单例拦截器误注入 `Scope.REQUEST` 服务将导致静默降级或运行期异常 | 中间件类标 `@inject()` 由运行期 IoC 容器按请求解析（需开启 `container_bindings_middleware`） | 原生钩子仅读取链式 `decorate`/`resolve` 上下文；接入 `tsyringe` 需在钩子内手动 `container.resolve()`，无编译期作用域 DAG 校验 |
| **5. 拓扑排序与互斥校验** | 声明式 `order: { before, after }`（支持精确名、`role:<role>` 与 `*` 轴心）Kahn 拓扑排序 + 环路报错 `SC4034` + 切面互斥 `conflictsWith`（`SC4053`） | `[AspectOrder]` 属性拓扑排序 | 完全按装饰器数组书写顺序执行；顺序写反（如缓存置于鉴权前）编译期零告警 | 完全按 `kernel.ts` 与 `.use([...])` 数组顺序执行 | 完全按 `.use()` / `.onBeforeHandle()` 链式调用顺序执行 |
| **6. 目标挂载资格门禁** | 内置 `eligibility` 编译期门禁（**`SC4035`**）：读缓存挂载到 `POST`、`@Command` 或 `@Sse` 流式路由立即阻断编译，`ifEligible: true` 自动安全跳过 | `BuildEligibility` 编译期强校验（`LAMA0037` 等） | **无编译期校验**（误将 `@UseInterceptors(CacheInterceptor)` 挂在写接口或流式端点上仅在运行期产生事故） | **无编译期校验** | **无编译期校验** |
| **7. 切面无状态与 AST 泄漏防护** | **`SC4051`** 编译期静态审计切面与 Fabric 闭包写操作及 `ts.Program` / `TypeChecker` 驻留泄漏（对标 `[ImmutableType]` + `[Durable]`） | `LAMA0870`–`LAMA0879` `[ImmutableType]` 与 `#1829` `[Durable]` 编译期校验 | 无（拦截器实例属性跨请求共享可变状态极易引发并发串租户 Bug） | 中间件默认每请求新建实例，但模块顶层闭包可变状态无静态检查 | 插件/宏闭包内可变状态无静态检查 |
| **8. 写操作事务账本与返回恒等** | `@Command` 强制单次 `next()` 调用（`EXECUTION_CONTINUATION_REUSED`）与 `Object.is` 返回对象恒等 + 递归冻结，确保幂等回执与审计账本零篡改 | 允许切面内循环多次调用 `meta.Proceed()` 或任意替换返回值 | RxJS `next.handle().pipe(retry(3), map(...))` 可多次重放下游 Handler 或替换响应对象，易破坏写幂等 | `await next()` 后可任意覆写 `ctx.response`，无内置单事务命令回执保护 | `onAfterHandle` / `mapResponse` 可直接替换返回值，无内置命令事务账本保护 |
| **9. 缓存 Profile、双层 L1+L2 与集群同槽失效** | `CachingProfile`（`SC4056`）+ `createLayeredReadCacheStore`（默认 `prefer-primary`）+ `createPgRedisCacheStore({ clusterHashTag })` 同槽防 `CROSSSLOT` + 编译期级联标签 DAG（`SC4057`） | `Metalama.Patterns.Caching`（`CachingProfile`、`LayeredCachingBackend`、`PreferMaster`、Redis `{hashTag}`、`CacheItem.Dependencies`） | `@nestjs/cache-manager`（基础 TTL 键值缓存，无编译期租户 `varyBy` 门禁 `SC4044` 或标签依赖 DAG 校验） | `@adonisjs/cache`（基于 BentoCache 的运行期多级 L1+L2 与标签缓存，无编译期租户隔离/标签闭合校验） | 无官方内置缓存切面，需在 `onBeforeHandle` / `onAfterHandle` 手写缓存读写与键拼接 |
| **10. 前置/后置契约与 OpenAPI / WebMCP 投射** | 配置级与行内 `contracts` 编译生成单态 `generated/contracts.ts`（`SC6014`/`SC6015` + 静态正则 ReDoS 门禁 `SC6028`），自动投射至 OpenAPI 3.1 与 W3C WebMCP | `Metalama.Patterns.Contracts` 编译期织入 C# 入参/返回值断言，但不自动投射至 HTTP OpenAPI 或 WebMCP | `ValidationPipe`（`class-validator` 运行期反射校验），与 `@nestjs/swagger` 装饰器需双份维护或依赖 CLI 插件 | VineJS 预编译 Schema 请求校验，需显式在控制器内调用 `request.validateUsing()` | 路由内联 TypeBox `t.Object` 同时驱动请求校验与 OpenAPI，但缺少跨 Schema 自动织入的后置/跨字段不变量契约 |
| **11. 架构即代码、受限实现与派生传递** | 内置 `layer-architecture`（`SC4250`）、`archPredicates` + `includeDerivedTypes`（`SC4240`/`SC4251`）、`@Internal`（`SC4257`）、`@Closed()`（`SC4258`）、`syntax-pattern`（`SC4256`）、AST 度量（`SC4249`） | `Metalama.Extensions.Architecture` + `Validation` + `Metrics`（`CanOnlyBeUsedFrom`、`InternalOnlyImplement`、`IncludeDerivedTypes`） | 无内置编译器门禁（需外部拼装 `eslint-plugin-boundaries` 或 Nx 模块标签，无法感知 DI Token 派生链） | 无内置架构依赖编译器门禁 | 无内置架构依赖编译器门禁 |
| **12. 零 `eval` 与单二进制 Native AOT** | **100% 原生支持**（零 `reflect-metadata`、零 `Proxy`、零 `new Function`，直通 Stage-2 `bun build --compile --aot`） | 支持 .NET NativeAOT，但部分依赖运行期反射序列化的扩展需额外 Source Generator 适配 | `reflect-metadata`、`class-transformer` 与动态模块阻碍纯静态裁剪与严格零 `eval` 沙箱 | 面向 Node.js 运行时与动态 `import()` 懒加载控制器/中间件，无单二进制 Native AOT 管线 | 原生 `TypeCompiler` 依赖 `new Function`（零 `eval` 阻断）；叠加 `tsyringe` 后进一步引入 `reflect-metadata` AOT 慢路径（`SC4108`） |
| **13. 源码物化脱钩（`divorce`）** | `supacloud app aspects --materialize --strip-config --write` 一键将全部隐式 Fabric 与契约无损还原为普通显式 TS 代码并校验等价性 | `metalama divorce` CLI 将织入代码物化回普通 C# 源码 | 不适用（本身即为运行期框架耦合代码） | 不适用 | 不适用 |
| **14. IDE 切面透视与 AI MCP 工具链** | `.mlsym` `O(1)` 反向索引 + LSP 入向 CodeLens / 织入跳转 + **6 项只读编译器 MCP 工具**（含离线错误码百科 `app_diagnostic_explain` 与 `app_code_metrics`） | VS `Aspect Explorer` + `.mlsym` + `Metalama.Mcp`（`2027.0`） | 无原生切面织入链 IDE 静态透视或编译器 MCP | 无原生中间件有效链静态 LSP 透视 | 无原生钩子有效链静态 LSP 透视（依赖 TS 悬停查看深层推导类型） |
| **15. 声明式切面测试与审计报告** | `.aspect-test.ts`（`// @expect-diagnostic` + `.snap` + `.fixed.ts`）、`--sarif`（SARIF 2.1.0 + QuickFix）与零脚本 `aspects --html` 双栏 Diff 报告 | `Metalama.Testing.AspectTesting` + `HtmlWriter` + MSBuild `<ErrorLog>` SARIF | 需启动 `Test.createTestingModule` + `supertest` 运行期集成测试验证拦截器顺序 | 需启动 `testUtils.httpServer()` 运行期 HTTP 测试验证中间件 | 需通过 `app.handle(new Request(...))` 运行期调用验证钩子 |
| **16. PR 防回退治理棘轮** | **`SC4230` / `SC4233` 纯 AST 棘轮**：PR 中删减切面策略、放宽缓存租户隔离、移除 `includeDerivedTypes` 或扩大豁免面直接阻断合入 | 无内置 Git 基线棘轮（依赖外部 Roslyn Baseline / Sonar 规则） | 无 | 无 | 无 |

### 5.2 同一业务场景下五款框架的 AOP 语法全景对照

为直观对比语法表达力、类型安全性与运行期代价，以下用五款框架实现**完全相同的订单垂直切片横切需求**：

- **读边界 `GET /orders/:orderId`**：要求自动织入① **静态 DI 注入的耗时指标切面**（必须在读缓存之前执行以统计真实命中耗时）、② **多租户隔离的命名 Profile 读缓存**（标签 `orders:detail`，自动排除追踪参数 `traceId`）；
- **写边界 `POST /orders/:orderId/approve`**：要求① **前置字段契约校验**（审批备注 `note` 非空且去首尾空格）、② **权限守卫**（`orders:approve`）、③ **单事务持久化执行且严禁篡改返回对象身份**、④ **成功后级联失效** `orders:detail` 与下游汇总标签 `orders:list`；
- **架构封装边界**：支付网关基类 `PaymentGatewayBase` 允许跨模块构造器 DI 注入，但严禁 `billing` 以外的模块私自继承或实现。

#### 1) SupaCloud（`@supacloud/app` + `@supacloud/compiler`：编译期 8 层静态边界 AOP）

```ts
// 1. 定义可静态 DI 注入、带编译期资格与偏序约束的无状态切面 (SC4034 / SC4035 / SC4051)
import {
  Body, Closed, Command, Controller, Get, METRICS_COLLECTOR, Module, Param, Post,
  cacheInvalidationAspect, defineInjectableAspectFactory, defineModuleFabric,
  profileReadCacheAspect, type MetricsCollector,
} from "@supacloud/app";
import { t, type Static } from "@supacloud/host";
import { Effect } from "effect";

export const orderMetricsAspect = defineInjectableAspectFactory(
  {
    effectKind: "observer",
    role: "telemetry",
    deps: [METRICS_COLLECTOR] as const,
    inheritable: true,
    // 编译期拓扑保证在任何 read-cache 角色切面外层执行，环冲突直接报 SC4034
    order: { before: ["role:read-cache"] },
  },
  (_cfg: void, collector: MetricsCollector) => async (ctx, next) => {
    const sample = collector.recordStart({
      kind: ctx.kind,
      operation: ctx.name,
      module: ctx.target?.module,
      dimensions: {},
    });
    const started = performance.now();
    try {
      const res = await next();
      await sample.finish("ok", performance.now() - started);
      return res; // @Command 边界强制校验 Object.is(res, committedValue)
    } catch (err) {
      await sample.finish("error", performance.now() - started);
      throw err;
    }
  },
);

// 2. 模块级 Fabric：同一处声明架构校验 (verify) 与按边界自动织入 (weave)
const ordersFabric = defineModuleFabric({
  verify: {
    requireCommandGovernance: { requirePermission: true, requireIdempotency: true, requireAudit: true },
    requireCacheGovernance: true,
    codeMetrics: { maxCyclomaticComplexity: 10, maxConstructorDeps: 6 },
  },
  weave: [
    { targets: ["route", "command"], aspects: [orderMetricsAspect()] },
  ],
});

// 3. @Closed() (SC4258)：允许 orders 模块通过构造器 DI 注入，但严禁非 billing 模块 extends/implements
@Closed({ reason: "核心清算网关仅允许 billing 模块扩展适配器", allowModules: ["billing"] })
export class PaymentGatewayBase {}

// 4. 业务控制器与持久化 @Command：零样板手工包裹，前置契约与级联缓存标签全部在编译期闭合
const OrderIdParams = t.Object({ orderId: t.String({ format: "uuid" }) });
const ApproveBody = t.Object({ note: t.String({ maxLength: 200 }) });
const OrderDto = t.Object({ orderId: t.String(), status: t.String() });

@Command({
  name: "orders.approve",
  permission: "orders:approve",
  idempotency: "required",
  transaction: "required",
  audit: "orders.approved",
})
export class ApproveOrderCommand {
  execute(orderId: string, _body: Static<typeof ApproveBody>) {
    return Effect.succeed({ orderId, status: "approved" });
  }
}

@Controller("/orders")
export class OrdersController {
  constructor(private readonly approveCmd: ApproveOrderCommand) {}

  @Get("/:orderId", {
    params: OrderIdParams,
    responses: { 200: OrderDto },
    tags: ["orders:detail"],
    aspects: [
      // 编译期折叠 supacloud.config.ts 中的 cacheGovernance.profiles["hot-detail"] (SC4056)
      // 若误挂到 @Post 或 @Sse 路由上，编译期直接报 SC4035 阻断！
      profileReadCacheAspect({ profile: "hot-detail", excludeKeyFields: ["traceId"] }),
    ],
  })
  getDetail(@Param("orderId") orderId: string) {
    return Effect.succeed({ orderId, status: "pending" });
  }

  @Post("/:orderId/approve", {
    params: OrderIdParams,
    body: ApproveBody,
    responses: { 200: OrderDto },
    command: ApproveOrderCommand,
    // 编译期根据 cacheGovernance.tagDependencies 自动静态展开为 ["orders:detail", "orders:list"] (SC4057)
    invalidateTags: ["orders:detail"],
    // 编译生成单态 generated/contracts.ts 校验器并同步投射至 OpenAPI 3.1 & W3C WebMCP (SC6014/SC6028)
    contracts: [{ path: "note", notEmpty: true, trimmed: true }],
    aspects: [cacheInvalidationAspect({})],
    effect: { required: true, dependencies: [], errors: [] },
  })
  approve(@Param("orderId") orderId: string, @Body() body: Static<typeof ApproveBody>) {
    return this.approveCmd.execute(orderId, body);
  }
}

@Module({
  name: "orders",
  fabric: ordersFabric,
  providers: [ApproveOrderCommand],
  controllers: [OrdersController],
})
export class OrdersModule {}
```

#### 2) .NET 9/10 + Metalama（`2026.1` LTS / `2027.0`：Roslyn 编译器分叉 + 方法体 AST 重写）

```csharp
// 需安装 Metalama.Framework 并以专有 Metalama.Compiler 替换官方 Roslyn csc 编译器
using Metalama.Extensions.Architecture.Aspects;
using Metalama.Framework.Aspects;
using Metalama.Framework.Eligibility;
using Metalama.Framework.Fabrics;
using Metalama.Patterns.Caching.Aspects;
using Metalama.Patterns.Contracts;

[AspectOrder(AspectOrderDirection.RunTime, typeof(OrderMetricsAttribute), typeof(CacheAttribute))]
[assembly: AspectOrder(AspectOrderDirection.RunTime, typeof(OrderMetricsAttribute), typeof(CacheAttribute))]

public sealed class OrderMetricsAttribute : OverrideMethodAspect
{
    // 向目标业务类隐式合成注入私有字段 _metrics ([Introduce] 改变类结构)
    [IntroduceDependency]
    private readonly IMetricsCollector _metrics;

    public override void BuildEligibility(IEligibilityBuilder<IMethod> builder)
        => builder.MustNotBeStatic();

    // T# 模板在编译期重写目标方法内部 MSIL/AST 控制流
    public override dynamic? OverrideMethod()
    {
        var sw = ValueStopwatch.StartNew();
        try
        {
            var result = meta.Proceed(); // 内联替换为原方法体
            this._metrics.RecordOk(meta.Target.Method.Name, sw.GetElapsedTime());
            return result;
        }
        catch
        {
            this._metrics.RecordError(meta.Target.Method.Name, sw.GetElapsedTime());
            throw;
        }
    }
}

// ProjectFabric 跨命名空间批量织入
internal sealed class OrdersFabric : ProjectFabric
{
    public override void AmendProject(IProjectAmender amender)
    {
        amender.SelectTypesDerivedFrom(typeof(OrdersController))
               .SelectMany(t => t.Methods)
               .AddAspectIfEligible<OrderMetricsAttribute>();
    }
}

// 受限实现门禁 (SupaCloud @Closed / SC4258 的上游对标原型)
[InternalOnlyImplement]
public interface IPaymentGateway {}

public class OrdersController
{
    [Cache(ProfileName = "hot-detail")]
    public OrderDto GetDetail(Guid orderId, [NotCacheKey] string? traceId = null)
        => new(orderId, "pending");

    [InvalidateCache(nameof(GetDetail))]
    public OrderDto Approve(Guid orderId, [NotEmpty] string note)
        => new(orderId, "approved");
}
```

#### 3) NestJS 12（运行期 `reflect-metadata` + RxJS `Observable` 拦截链）

```ts
// 依赖 reflect-metadata 与 rxjs；每次请求分配 ExecutionContext + Observable 管道
import {
  Body, CallHandler, Controller, ExecutionContext, Get, Injectable,
  Module, NestInterceptor, Param, ParseUUIDPipe, Post, SetMetadata,
  UseGuards, UseInterceptors,
} from "@nestjs/common";
import { CacheInterceptor, CacheTTL } from "@nestjs/cache-manager";
import { Observable, tap } from "rxjs";

@Injectable()
export class OrderMetricsInterceptor implements NestInterceptor {
  constructor(private readonly metrics: MetricsService) {}

  intercept(ctx: ExecutionContext, next: CallHandler): Observable<unknown> {
    const started = performance.now();
    const handlerName = `${ctx.getClass().name}.${ctx.getHandler().name}`;
    return next.handle().pipe(
      tap({
        next: () => this.metrics.recordOk(handlerName, performance.now() - started),
        error: () => this.metrics.recordError(handlerName, performance.now() - started),
      }),
    );
  }
}

// 注意：
// 1. 装饰器数组顺序完全靠人工维护；若将 CacheInterceptor 写在 OrderMetricsInterceptor 前，缓存命中将漏记指标且编译期零告警。
// 2. 若误把 @UseInterceptors(CacheInterceptor) 标在 @Post 上，TypeScript 与 Nest CLI 均不会报错。
// 3. 缺少内置标签级联失效 DAG 与单事务 @Command 返回身份冻结，需在业务方法内手写 cacheManager.del(...)。
@Controller("orders")
@UseInterceptors(OrderMetricsInterceptor)
export class OrdersController {
  constructor(private readonly orders: OrdersService) {}

  @Get(":orderId")
  @UseInterceptors(CacheInterceptor)
  @CacheTTL(30_000)
  getDetail(@Param("orderId", ParseUUIDPipe) orderId: string) {
    return this.orders.getDetail(orderId);
  }

  @Post(":orderId/approve")
  @UseGuards(PermissionsGuard)
  @SetMetadata("permission", "orders:approve")
  async approve(@Param("orderId", ParseUUIDPipe) orderId: string, @Body() dto: ApproveOrderDto) {
    const res = await this.orders.approve(orderId, dto);
    await this.orders.evictOrderCaches(orderId); // 散落在业务代码中的手工缓存清理
    return res;
  }
}

@Module({ controllers: [OrdersController], providers: [OrdersService, OrderMetricsInterceptor] })
export class OrdersModule {}
```

#### 4) AdonisJS v6（运行期 `@inject()` IoC + 三层 `HttpContext` 中间件栈 + Bouncer）

```ts
// app/middleware/order_metrics_middleware.ts —— 清晰的下游/上游 await next() 模型，但仅作用于 HTTP 路由层
import { inject } from "@adonisjs/core";
import type { HttpContext } from "@adonisjs/core/http";
import type { NextFn } from "@adonisjs/core/types/http";
import MetricsService from "#services/metrics_service";

@inject()
export default class OrderMetricsMiddleware {
  constructor(private metrics: MetricsService) {}

  async handle(ctx: HttpContext, next: NextFn) {
    const started = performance.now();
    try {
      await next();
      this.metrics.recordOk(ctx.route?.name ?? ctx.request.url(), performance.now() - started);
    } catch (error) {
      this.metrics.recordError(ctx.route?.name ?? ctx.request.url(), performance.now() - started);
      throw error;
    }
  }
}

// start/routes.ts + app/controllers/orders_controller.ts
import router from "@adonisjs/core/services/router";
import cache from "@adonisjs/cache/services/main";
import vine from "@vinejs/vine";
import { middleware } from "#start/kernel";

const approveValidator = vine.compile(vine.object({ note: vine.string().trim().minLength(1).maxLength(200) }));

router
  .group(() => {
    router.get("/orders/:orderId", async ({ params, auth }) => {
      // 缓存读写、租户前缀拼接与标签注册需在 Handler 内部命令式调用 BentoCache
      return cache.namespace(`tenant:${auth.user!.tenantId}`).getOrSet({
        key: `order:${params.orderId}`,
        ttl: "30s",
        tags: ["orders:detail"],
        factory: () => ({ orderId: params.orderId, status: "pending" }),
      });
    });

    router.post("/orders/:orderId/approve", async ({ params, request, bouncer }) => {
      await bouncer.authorize("orders:approve");
      const payload = await request.validateUsing(approveValidator);
      const result = { orderId: params.orderId, status: "approved", note: payload.note };
      // 标签失效同样靠业务代码手工触发；漏失效或拼错标签名无编译期 SC4045/SC4057 校验
      await cache.deleteByTag({ tags: ["orders:detail", "orders:list"] });
      return result;
    });
  })
  .use([middleware.auth(), middleware.orderMetrics()]);
```

#### 5) Elysia 2 + IoC（`macro` 生命周期钩子 + `tsyringe` 外部依赖注入容器）

在 Elysia 中接入 IoC 通常面临**“原生链式上下文推导”**与**“外部装饰器 IoC 容器（`tsyringe` / `inversify` / `elysiajs-di`）”**之间的结构性张力：

```ts
// 接入 tsyringe 必须开启 emitDecoratorMetadata 并全局引入 reflect-metadata（触发 AOT 慢路径 SC4108）
import "reflect-metadata";
import { Elysia, t } from "elysia";
import { container, injectable, singleton } from "tsyringe";

@singleton()
class MetricsCollector {
  record(op: string, ms: number, ok: boolean) { /* ... */ }
}

@injectable()
class OrdersService {
  constructor(private readonly metrics: MetricsCollector) {}
  async approve(orderId: string, note: string) {
    return { orderId, status: "approved" as const, note };
  }
}

// 通过 Elysia 1.2+/2.0 对象式 macro 封装鉴权、耗时与手工缓存钩子
const governancePlugin = new Elysia({ name: "orders-governance" }).macro({
  permission(requiredPerm: string) {
    return {
      beforeHandle({ headers, status }) {
        const perms = (headers["x-permissions"] ?? "").split(",");
        if (!perms.includes(requiredPerm)) return status(403, { code: "FORBIDDEN" });
      },
    };
  },
  observed(operationName: string) {
    return {
      async beforeHandle({ store }) {
        (store as Record<string, number>)[operationName] = performance.now();
      },
      afterHandle({ store }) {
        const started = (store as Record<string, number>)[operationName] ?? performance.now();
        // 钩子与 IoC 容器割裂：需在运行时通过全局 container.resolve 手动拉取单例
        container.resolve(MetricsCollector).record(operationName, performance.now() - started, true);
      },
    };
  },
});

// 注意三项工程边界：
// 1. 钩子严格依赖链式注册先后顺序：若在 .use(governancePlugin) 之前声明的路由，不会继承插件内的 onError / 钩子。
// 2. t.Object 默认由 Elysia 在运行期通过 TypeCompiler (new Function) 动态生成校验函数，在严格零 eval / Edge 沙箱中直接阻断。
// 3. 若改用 elysiajs-di / elysia-decorator 等 @Controller 装饰器包装层以获得构造器注入，则会丢失 Elysia 链式返回类型推导（Eden Treaty 无法直接零生成同步类型），同时仍无编译期切面资格 (SC4035) 或作用域泄漏 (SC1002) 证明。
export const ordersApp = new Elysia({ prefix: "/orders" })
  .use(governancePlugin)
  .get(
    "/:orderId",
    async ({ params }) => ({ orderId: params.orderId, status: "pending" }),
    {
      params: t.Object({ orderId: t.String({ format: "uuid" }) }),
      observed: "orders.getDetail",
    },
  )
  .post(
    "/:orderId/approve",
    async ({ params, body }) => {
      const svc = container.resolve(OrdersService);
      return await svc.approve(params.orderId, body.note.trim());
    },
    {
      params: t.Object({ orderId: t.String({ format: "uuid" }) }),
      body: t.Object({ note: t.String({ minLength: 1, maxLength: 200 }) }),
      permission: "orders:approve",
      observed: "orders.approve",
    },
  );
```

### 5.3 核心架构结论：为什么“静态边界 Fabric + 零容器 DI”是 TypeScript AOT 后端的最优解

从上述五套真实代码的对照可以清晰看到三条分水岭：

1. **相比 NestJS 12 与 AdonisJS v6**：SupaCloud 保留了完全一致的 `@Module` / `@Controller` / 构造器 DI 业务可读性，但将原本发生在每一次 HTTP 请求上的反射元数据读取、RxJS `Observable` 包装与容器动态查找**100% 移到了构建期**，同时补齐了运行期框架无法实现的编译期挂载资格门禁（`SC4035`）、拓扑环路检测（`SC4034`）、切面无状态校验（`SC4051`）与缓存标签 DAG 校验（`SC4057`）。
2. **相比 Elysia 2 + 外部 IoC（`tsyringe` / `inversify`）**：在微框架上外挂装饰器 IoC 容器往往陷入“既引入了 `reflect-metadata` 与 `new Function` 破坏零 `eval` AOT，又打断了链式泛型丢失 Eden 类型推导，同时还没有真正的模块化作用域与非 HTTP 任务边界治理”的双输局面；SupaCloud 在保持扁平类方法签名（百模块级 `tsc` 秒级增量检查）的同时，直接由同一个 `ApplicationGraph` 零反射生成端到端强类型 `client.ts`、OpenAPI 3.1 与 Stage-2 Native AOT 二进制。
3. **相比 .NET 9/10 + Metalama**：SupaCloud 吸收了 Metalama 最具工程价值的 8 层 Fabric 级联、`BuildEligibility`、`CachingProfile` / 双层缓存 / 级联标签、`@Closed()` / `includeDerivedTypes` 架构门禁、`divorce` 物化与 `Metalama.Mcp` 工具链，但通过**主动冻结五项硬架构上限**（只织入显式边界、不注入合成类成员、不执行图灵完备编译期用户脚本、不重放 `@Command` `next()`、零专有编译器分叉），实现了标准 TypeScript `tsc` 零插件兼容与从代码切面到 PostgreSQL 19 `FORCE RLS` / `SC4255` 索引计划的全栈编译期闭合。

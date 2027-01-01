# 应用开发框架与原生宿主手册

[English](application-framework.md) | [简体中文](application-framework.zh-CN.md)

SupaCloud 可选应用工程栈以 **Metalama 编译期 Fabric 与架构治理**为主参考，结合 NestJS 风格业务模块组织、Angular 风格静态构造器依赖注入与 Micronaut 风格静态直接调用代码生成，为运行在原生 `Bun.serve`（`@supacloud/host`）与 Edge Worker 上的 TypeScript 后端提供零动态求值（zero-eval）AOT 工程闭环。

关于静态 DI 语义、编译期 AOP 五项硬上限、双模式 PublishAot 派生规范及与 Metalama / NestJS / AdonisJS / Elysia (IoC) 的横切面语法对照，详见 [architecture/static-aop.zh-CN.md](architecture/static-aop.zh-CN.md)、[architecture/metalama-alignment.zh-CN.md](architecture/metalama-alignment.zh-CN.md)、[architecture/tiered-aot-governance.zh-CN.md](architecture/tiered-aot-governance.zh-CN.md) 与 [framework-comparison.zh-CN.md](framework-comparison.zh-CN.md#5-横切面aop能力全景矩阵与五框架同场景语法对照)。

## 1. 编译执行管线与核心子包

```text
TypeScript 业务声明 (@supacloud/app) + .zmodel / .linq / .logdef / .read.sql / .graphql
  -> crates/app-compiler (Rust Oxc 多核并行语法扫描、AOT 形状/零 eval 门禁、.linq/.logdef 降级)
  -> @supacloud/compiler (TS 7.1 contentMapper、DI 图校验、8 层 Fabric 织入、260 项 SC 诊断、SC4255 索引/EXPLAIN 校验)
    -> generated/* (单态工厂、TypeBox Code() 校验器、O(K) 单遍 JSON 序列化器、静态 SQL Row Mapper、强类型客户端)
      -> @supacloud/host (零 Elysia 原生 Bun.serve 宿主；兼容 Bytecode 与 Native AOT)
        -> Stage-2 opsd delivery_tier (js-bundle | native-aot) / CLI derive-binary
```

| 子包 / Crate | 核心职责 |
| --- | --- |
| `crates/app-compiler` | 基于 `oxc_parser` 与 `rayon` 多核并行的 Rust AST 数据面（含常驻 NDJSON `worker` 与 `SUPACLOUD_DISABLE_RUST_AST=1` 确定性回退），负责 8 通道跨文件语法治理扫描（`SC4108`、`SC4230`/`SC4236`、`SC4249`、`SC4253`、`SC4254`、统一零 `eval`/零 Elysia 校验）以及 `.linq` / `.logdef` 源码降级转译。 |
| `@supacloud/app` | 业务与架构装饰器（`@Module`、`@Injectable`、`@Inject`、`@Controller`、`@Get`/`@Post`/...、`@Command`、`@Query`、`@Job`、`@Schedule`、`@InfraResource`、`@RequirePermission`、`@Internal`、`@Closed`、`@Immutable`、`@Experimental`）、8 层静态切面原语（`defineStaticAspect`、`defineInjectableAspect`、`defineModuleFabric`、`defineTransitiveModuleFabric`、`defineControllerFabric`）、二级缓存与 `pgredis` 适配器（`createLayeredReadCacheStore`、`createPgRedisCacheStore`）、DI 内置切面与平台 Token（`DB_CLIENT`、`REQUEST_CONTEXT`、`JOB_CONTEXT`、`READ_CACHE_STORE`、`RATE_LIMIT_STORE`、`METRICS_COLLECTOR`）。根入口与 `@supacloud/app/core` 完全零 Angular 依赖（`@supacloud/app/runtime` 隔离可选客户端桥接）。 |
| `@supacloud/compiler` | TypeScript 7.1 `contentMapper` 虚拟模块管道、静态依赖/作用域/边界校验器、8 层 Metalama Fabric 织入器（含 `defineControllerFabric`）、`SC4255` B-tree 复合索引与 PGlite/PG `EXPLAIN` 校验器、单态 TypeBox AOT 校验/解码与 `O(K)` 单遍响应序列化器（`typebox-aot.ts`）、双模式 `publishAot: false | true`（托管 `js-bundle` / `native-aot`，含可选本地 CLI `"compatible"` 诊断桥）与 `bundle/index.aot.ts` 打包器、Stage-2 `derive-binary`（含 `--pgo-auto`）与 `explain-aot`、离线 `aspects --html` 双栏审查与 SARIF 2.1.0（`--sarif`）、`doctor --production`、OpenAPI 3.1 与多语言 `client-sdk` 生成器、`.supacloud/ai-digest.md`、`migrate` 自动源码迁移与 `SupaCloudLanguageServer` LSP。 |
| `@supacloud/host` | 直接构建于 `Bun.serve` 与 Web 标准 `Request`/`Response` 之上的零 Elysia HTTP 与 Worker 宿主（`bun-native`），提供 `t.*` 静态 HTTP 参数强转 Schema、`createHttpPolicySuite`、`commandGovernance`、`production: true` 启动就绪校验（`assertProductionApplicationReady`）、零 Fiber Effect 快路径与隔离的请求/任务生命周期。 |
| `@supacloud/testing` | `createTestModule` Provider 覆写、`testRequest` / `testJson` / `testJsonError` HTTP 断言、`runAspectTestScenario` 切面管线快照测试、PGlite / PostgreSQL 18+ 测试夹具与 RLS 权限矩阵断言辅助工具。 |

## 2. 脚手架模板与渐进治理档位（`supacloud app init`）

```bash
supacloud app init --root ./orders-api --name orders-api
```

| 模板（`--template`） | 生成技术栈与适用场景 |
| --- | --- |
| `minimal`（默认） | `@supacloud/app` + `@supacloud/compiler` + `@supacloud/host` + Effect + `@supabase/supabase-js` + `@supacloud/js` + `.mcp.json` |
| `client` | 纯 `@supabase/supabase-js` 前端/客户端目录，不引入编译器或服务端框架 |
| `command` | 基于 `@supacloud/commands` 与 PostgreSQL 持久化回执账本的 `@Command` HTTP & Worker 工程模板 |
| `model-command` | 完整 ZModel + `@supacloud/db-zenstack` + 持久化 `@Command` + `FORCE ROW LEVEL SECURITY` 领域模板 |
| `fullstack` | 后端编译器应用栈 + `web/` 前端工作区（支持 `--frontend react\|vue\|svelte`）与 `supacloud dev` 一键全栈联调 |
| `enterprise-vibecoding` | 预开启 `governance: "enterprise"`、离线 `databaseGovernance`、防回退棘轮（`SC4230`–`SC4237`）与 AI Vibecoding 门禁的企业级起手模板 |

渐进治理档位（`--governance starter | standard | enterprise`）按团队阶段平滑演进：

- **`starter`**：允许 `effect: false` 普通 `Promise` 路由处理器，同时强制校验静态路由 Schema 与模块 DI 边界。
- **`standard`**（默认）：要求显式声明 Effect 类型化错误契约（`SC3030`–`SC3050`）并通过零逃逸类型安全门（`SC6001`–`SC6013`）。
- **`enterprise`**：开启离线 `databaseGovernance`（`mode: "check"`、`ownership: "enforce"`）、ReBAC/缓存/队列 Fabric 审计、后端 AOT 遗留包与单态对象形状门禁（`SC4253`、`SC4254`）以及 `SC4230`–`SC4237` 防回退治理棘轮。

## 3. 编写业务垂直切片（Feature Slice）

```ts
import { Body, Command, Controller, Module, Param, Post } from "@supacloud/app/core";
import { t, type Static } from "@supacloud/host";
import { Effect } from "effect";

const ApproveOrderParams = t.Object({ orderId: t.String({ format: "uuid" }) });
const ApproveOrderBody = t.Object({ note: t.Optional(t.String({ maxLength: 200 })) });
const ApproveOrderResult = t.Object({ orderId: t.String(), status: t.Literal("approved") });

@Command({
  name: "orders.approve",
  permission: "orders:approve",
  idempotency: "required",
  transaction: "required",
  audit: "orders.approved",
})
export class ApproveOrderCommand {
  execute(orderId: string, _input: Static<typeof ApproveOrderBody>) {
    return Effect.succeed({ orderId, status: "approved" as const });
  }
}

@Controller("/orders")
export class OrdersController {
  constructor(private readonly approveOrder: ApproveOrderCommand) {}

  @Post("/:orderId/approve", {
    params: ApproveOrderParams,
    body: ApproveOrderBody,
    responses: { 200: ApproveOrderResult },
    command: ApproveOrderCommand,
    effect: { required: true, dependencies: [], errors: [] },
  })
  approve(@Param("orderId") orderId: string, @Body() body: Static<typeof ApproveOrderBody>) {
    return this.approveOrder.execute(orderId, body);
  }
}

@Module({
  name: "orders",
  tags: ["scope:orders", "type:feature"],
  providers: [ApproveOrderCommand],
  controllers: [OrdersController],
})
export class OrdersModule {}
```

编译期强制校验的核心契约：

- **按状态码映射的 `responses`（`{ 200: Schema }`）**：统一驱动处理器返回类型检查、单遍 JSON 响应序列化、强类型客户端解码与 OpenAPI 3.1 生成（旧版单一 `response: Schema` 以 `SC3026` 阻断，可通过 `supacloud-compiler migrate --write` 自动迁移）。
- **冒号权限语法（`orders:approve`）**：全仓统一强制（`SC4032`；历史点号权限通过 `supacloud-compiler migrate --write` 自动迁移）。
- **严格生命周期隔离**：`application`（单例）仅可依赖 `application`（`SC1002`）；`request` 可依赖 `application | request`；`job` 可依赖 `application | job`。`request` 与 `job` 级 Provider 必须归属本业务模块私有（`SC2015`）。
- **模块边界预设**：在 `supacloud.config.ts` 配置 `moduleBoundaryPreset: "modular-monolith" | "angular-enterprise" | "clean-architecture"`，阻断跨业务切片直引或分层逆向依赖（`SC1003`）。
- **单态对象形状与历史遗留包门禁**：在项目或 `@Module` Fabric 中开启 `forbidLegacyAotPackages: true`（`SC4253`，拦截 CommonJS 语法及 `axios`/`uuid`/`lodash`/`moment` 等 22 个遗留后端包并提供纯 AST 自动修复）与 `requireMonomorphicAotShapes: true`（`SC4254`，拦截 `delete obj.prop` 字典退化与同函数内不一致的 `return { ... }` 属性顺序）。

## 4. 挂载 `@supacloud/host`、生产启动门禁与零漂移校验

```ts
import { createApplication } from "@supacloud/host";
import { createCompiledModules } from "../generated/application";

export const app = createApplication({
  name: "orders-api",
  modules: createCompiledModules(),
  deps: {},
  commandGovernance: {
    authorize: async (_invocation) => { /* 基于调用者身份校验权限 */ },
    idempotency: async (_invocation, next) => next(),
    transaction: async (_invocation, next) => next(),
    audit: {
      succeeded: async () => {},
      failed: async () => {},
    },
  },
});
```

生产上线前须绑定真实 PostgreSQL 持久化适配器（`createDeliveryApplication` / `createPostgresCommandStore`），并在 `createApplication` 开启 `production: true`（或调用 `assertProductionApplicationReady`），使缺失路由授权、缺失静态 `registerRoutes`、缺失后台 `jobExecutor` 或缺失静态校验器的应用在启动阶段立即失败关闭。在 CI 执行 `bunx supacloud-compiler check --strict` 与 `bunx supacloud-compiler doctor --production --json`，拒绝 `generated/**` 与 `.supacloud/ai-digest.md` 漂移、残留警告、`starter` 治理档位、不完整契约及非零 `eval` 产物；使用 `bunx supacloud-compiler release-evidence --delivery-manifest <file> --delivery-target <name> --json` 核验不可变 Stage-1 零 `eval`、AOT 能力与命令治理证据（真实宿主机部署完成前 `deploymentReady` / `deploymentVerified` 始终保持 `false`）。

## 5. 双模式 PublishAot 治理（`publishAot`）、可选本地诊断桥、`explain-aot` 与 Stage-2 `delivery_tier`

项目在 `supacloud.config.ts` 中采用对齐 `.NET <PublishAot>` 的双模式纯 `bun-native` 交付契约（历史 `hostTarget`、`aotProfile: "balanced"` 与旧三档运行时 `l1`/`l2`/`l3` 已物理退役；由 `SC4230` 与 `SC4235` 棘轮阻止降级回退）：

- **`publishAot: false`（默认，托管 `js-bundle` 模式）**：编译静态 TypeBox 校验器、HTTP 参数解码器、静态 SQL Row Mapper 与单遍 JSON 响应序列化器（`omitRuntimeSchemas: true`），在静态类型构建通过时一并保留 `bundle/index.aot.ts` 类型 sidecar，并对回退到零 `eval` `typebox/value` 的动态路由或第三方依赖发出 `warn`（`SC4102` / `SC4108`）。
- **`publishAot: true`（托管 `native-aot` 纯静态模式）**：要求 100% 静态 AOT 覆盖（`requireStaticAot: true`，`SC4101` / `SC4102` / `SC4108` 全部升级为 `error`），在 Stage-1 打包时注入 `--define __SUPACLOUD_PURE_AOT__=true` 裁剪运行时回退死分支，并产出已核验的 `bundle/index.aot.ts` 与 `bundle/aot.json`。
- **可选本地 CLI 迁移诊断桥（`publishAot: "compatible"` + `explain-aot`）**：非托管运行时第三档，仅供引入存量第三方包的工程在本地开启 `publishAot: true` 前过渡审计——保持 `pureAot: false`，将 `SC4108` 中的**硬运行时阻断包**（`ajv`、`bcrypt`、`sharp`、`node:vm`、`bun:ffi`、`elysia` 等）升为 `error`、将**软 JSC 慢路径包**（`reflect-metadata`、`class-validator` 等）保留为 `warn`，并配合 `bunx supacloud-compiler explain-aot ./src/index.ts --app-only --json` 量化慢路径成因。

在托管多租户平台上，`opsd` 与 `control-bff` 严格运行两种 `delivery_tier`：**`js-bundle`**（默认）或 **`native-aot`**（在宿主机本地沙箱执行 `--compile --aot --no-compile-runtime` 派生共享运行时 `.aot` 产物并通过 `bun --aot-program-file` 启动；控制面配置态 `auto` 在核验 `bundle/index.aot.ts` + `pureAotCompatible: true` 且宿主机 Bun >= `1.5.0` 时自动解析为 `native-aot`）。构建独立单文件二进制时运行 `supacloud-compiler derive-binary --tier <compatible|native-aot>`（或本地过渡诊断 `aot-compatible`，支持 `--pgo-auto`）。详见[双模式 PublishAot 治理规范](architecture/tiered-aot-governance.zh-CN.md)与[本地交付构建手册](../packages/compiler/DELIVERY.md)。

## 6. 双层编译器架构（Rust Oxc 数据面 + TypeScript 7.1 `contentMapper`）与语言拓展

SupaCloud 将编译管线划分为**多核 Rust 语法数据面**与 **TypeScript 7.1（`tsgo`）跨文件语义控制面**，在消除全仓 AST 扫描耗时的同时原生拓展了 TypeScript 的领域文件边界：

1. **Rust Oxc AST 数据面（`crates/app-compiler`）**：
   - 基于竞技场内存分配的 `oxc_parser` 与 `rayon` 工作窃取线程池（通过常驻 NDJSON `worker` 进程与 `@supacloud/compiler` 通信，支持 `SUPACLOUD_DISABLE_RUST_AST=1` 纯 JS 确定性回退）。
   - 单次遍历并行执行 8 项纯语法治理扫描：架构摘要提取（`archSummary`）、方法圈复杂度与行数门禁（`SC4249`）、运行时值导入阻断分析（`SC4108`）、JSC Hidden-Class 单态对象形状守护（`SC4254`）、22 项遗留 AOT 阻断包与 CJS 语法扫描（`SC4253`）、`supacloud.config.ts` 棘轮与测试断言提取（`SC4230`/`SC4236`）、AST 模式匹配（`syntaxPattern`）以及统一零 `eval`/零 Elysia Bundle 核验（`zeroEval`）。

2. **TypeScript 7.1 `contentMapper` 零落盘领域文件直引**：
   通过 `createSupaCloudTsContentMapper`、`createSupaCloudBunPlugin`、`supacloudVitePlugin` 与 `SupaCloudLanguageServer` 四端共享虚拟映射与 UTF-16/UTF-8 `SpanMap`，业务代码无需外部预生成脚本即可直接 `import` 以下五类源文件：
   - **`.zmodel`**：导入强类型表契约、列级非空证明与 RLS 策略指纹；
   - **`.linq`**：类 C# LINQ 声明式查询模块，支持 `from`、`join`/`leftJoin`、`where`、`groupBy`、`having`、聚合投影（`count`、`countDistinct`、`sum`、`min`、`max`）、`distinct`、`orderByAsc`/`orderByDesc`/`thenByAsc`/`thenByDesc` 以及自动生成 PostgreSQL 行值元组 `(a, b) > ($1, $2)` 或混合方向析取谓词的 `afterCursor`/`beforeCursor` Keyset 游标分页，编译期直接降级为参数化 `$1..$N` SQL 并接入 `SC4255` 复合索引校验；
   - **`.logdef`**：对齐 `.NET [LoggerMessage]` 与 `IMeterFactory`，编译生成带 `logger.isEnabled(level)` 短路守卫的零分配结构化日志函数、编译期 `pii` / `secret` 字段自动脱敏、支持 `using scope = beginScope(...)`（`Symbol.dispose`）的词法追踪作用域，以及防高基数标签爆炸（`SC6025`）的强类型 `Counter` / `Histogram` 指标收集器；
   - **`.read.sql` 与 `.graphql`**：直接导入经 Schema 校验的参数化只读 SQL 查询器与零运行时依赖 GraphQL 操作客户端。

关于 `.linq` / `.read.sql` 的 `SC4255` B-tree 复合索引校验与 PGlite / PostgreSQL `EXPLAIN` 退化检测，详见[数据库治理手册](database-governance.zh-CN.md#4-编译期查询复合索引校验sc4255与-pglite--postgresql-explain-退化门禁)。

## 7. 编译期 8 层静态 AOP、代码即架构（Architecture-as-Code）与 6 项只读编译器 MCP

SupaCloud 在严格锁定五项硬架构上限（显式四类边界、零合成类成员 `[Introduce]`、零图灵完备编译期用户脚本、`@Command` `Object.is` 返回值身份保持、零运行期 `Proxy`/`reflect-metadata`/`eval`）的前提下，将 Metalama `2026.1` LTS / `2027.0` 的工程闭环完整下沉到编译期：

1. **8 层特化度 Fabric 级联与静态拓扑编织**：
   - 按 `defaultAspects < project fabric < transitiveModuleFabric < moduleFabric < controllerFabric < inherited < @Controller < operation` 确定性归并，通过 `orderAfter` / `orderBefore` 执行零模糊拓扑排序（环依赖或缺失锚点以 `SC4034` / `SC4038` 阻断），通过 `conflictsWith` 执行静态互斥检查（`SC4054`）。
   - `defineInjectableAspect` 由同一个零容器静态 DI 图注入强类型服务并支持 `SC1002` 生命周期逃逸检查；热路径契约（前置/后置字段契约、PII 前缀树脱敏、`compiledCacheKey` `SC4055`）直接内联为单态 TypeScript。
2. **代码即架构（`@Internal`、`@Closed`、`includeDerivedTypes` 与 `@Immutable`）**：
   - `@Internal({ allowModules?, allowTags?, allowBoundaries?, allowReferenceKinds? })`（`SC4257`）精细控制符号入向可见性，支持区分 `type-import` 与 `value-import`、模块内阻断 `@Controller` 跨层直注 `@Command`/`@Job` 私有服务，以及拦截绕过 DI 的直接 `new`；
   - `@Closed()` / `internal-only-implement`（`SC4258`）允许外部模块正常导入与构造器 DI 注入，但阻断未经授权的跨模块 `implements` / `extends`；`can-only-be-used-from`（`SC4240`）与 `cannot-be-used-from`（`SC4251`）支持 `includeDerivedTypes: true` 将访问限制沿静态继承链传递至全部派生子类；`@Immutable()`（`SC4256`）执行深层不可变字段证明。
3. **命名缓存档案（`CachingProfile`）、二级 `L1+L2` 缓存与 `pgredis` `{hashTag}` 同槽内聚**：
   - `supacloud.config.ts` 统一声明 `cachingProfiles`（`SC4056`）与防环 `tagDependencies` 级联失效 DAG（`SC4057`），运行时结合 `createLayeredReadCacheStore`（`prefer-primary` 降级容错）与 `createPgRedisCacheStore(client, { clusterHashTag })` 彻底消除 Redis Cluster 多键 `CROSSSLOT` 报错（详见 [pgredis-runtime.zh-CN.md](pgredis-runtime.zh-CN.md#21-命名缓存档案cachingprofile二级-l1l2-容错缓存与-clusterhashtag-同槽标签内聚)）。
4. **对标 `Metalama.Mcp` 的 6 项只读编译器 MCP 工具、离线双栏 HTML 切面报告与 SARIF 2.1.0 代码扫描**：
   - `supacloud mcp serve --project-dir .` 原生暴露 `app_aspect_introspect`、`app_aspect_preview_diff`、`app_syntax_pattern_search`、`app_compiler_diagnostics_sarif`（SARIF 2.1.0）、`app_diagnostic_explain`（离线检索全部 260 项 `SCxxxx` 文档）与 `app_code_metrics`（方法圈复杂度与模块行数度量），以及 `.mlsym` 对齐的只读自省资源；CLI 同步支持生成零脚本离线双栏织入审查报告（`supacloud-compiler aspects --html`）与带预计算 QuickFix 替换补丁的 SARIF 2.1.0 扫描产物（`diagnostics --sarif` / `check --sarif`）。

关于与 **.NET Metalama**、**NestJS 12**、**AdonisJS v6** 及 **Elysia 2（with IoC）** 的 16 维 AOP 能力全景矩阵与同场景完整代码对照，详见[框架架构对比与选型指南第 5 节](framework-comparison.zh-CN.md#5-横切面aop能力全景矩阵与五框架同场景语法对照)。

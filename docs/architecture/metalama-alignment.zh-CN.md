# SupaCloud 静态架构下的 Metalama 编译期对齐与架构上限

[English](metalama-alignment.md) | [简体中文](metalama-alignment.zh-CN.md)

状态：**以 Metalama 为主参考的已落地生产级编译期治理层**，构建于 [static-aop.md](static-aop.md) 冻结的静态 AOP 与 Angular 风格构造器 DI 契约之上。

SupaCloud 以 **Metalama** 作为编译期策略织入、架构治理与代码物化（`divorce`）的首要设计参考（Micronaut、NestJS 与 Angular 作为直调代码生成、业务模块组织与构造器 DI 的辅助语义参考），在**编译期**完整对齐 AST 分析、静态织入、通配符选择器、`role:*` / `*` 拓扑排序、目标资格校验、前置/后置契约、AST 代码度量、标签驱动缓存、架构即代码、防回退棘轮、LSP 实时透视、织入 Diff 预览与源码物化，同时严格守护五项运行期冻结不变量：

- 冻结的 `Aspect` 运行期签名 `(context, next) => ...` 与 `invokeAspect` 语义（`@Command` 强制保持 `Object.is` 返回引用恒等、单次 `next()` 调用保护与结构化生命周期排空）。
- **彻底零**运行期切点扫描、`Proxy`、反射容器、`eval`、`new Function`、动态 `import()` 或任意业务方法体 AST 改写。
- 同时兼容 Bun Standalone 默认字节码模式（`--compile --bytecode --trim --format=esm`）与原生 AOT 模式（`--compile --aot --trim`）。
- 单一持久化 `@Command` 数据库事务、幂等回执与审计账本。

## 1. 核心能力映射与诊断门禁矩阵

| Metalama 概念 | SupaCloud 编译期等价物 | 编译器实现与 `SC` 诊断门禁 |
| --- | --- | --- |
| 切面声明与静态元数据 | `defineStaticAspect`、`defineBoundaryAdvice`、`defineInjectableAspect`、`defineStaticAspectFactory`、`defineInjectableAspectFactory` | 不可枚举 `STATIC_ASPECT_META` / `INJECTABLE_ASPECT_META`，由 `aspect-metadata-ast.ts` 纯 AST 提取 |
| `IAspect.AddAspect` 前置依赖 | `requires`（切面、`aspectRules`、`aspectPolicies`、`fabrics`） | 传递织入并携带 `requiredBy` 溯源参与拓扑排序 |
| 切面确定性排序（`AspectOrderAttribute`） | `order: { before, after }`（支持精确名称、`role:<role>` 与 `*` 轴心） | 确定性 Kahn 拓扑排序；环冲突阻断 **`SC4034`**（`aspect-order-cycle`） |
| 目标资格门禁（`BuildEligibility`） | `eligibility: { allowedTargets, httpMethods, readOnlyOnly, forbidInsideTransaction, requireIdempotency, requireAuth, forbidStreaming, allowedAuth, requireModuleTags, forbidModuleTags }` | **`SC4035`**（`aspect-ineligible-target`）及 `remove_explicit_aspect` 自动修复；`ifEligible: true` 自动跳过 `@Sse` / `@Ndjson` 流式路由 |
| 切面互斥（`conflictsWith`） | `conflictsWith?: readonly string[]`（名称或 `"role:<role>"`） | **`SC4053`**（`aspect-mutual-exclusion-violation`，不可豁免阻断错误）及语义化移除 QuickFix |
| 未织入本地切面卫生检查 | `scanUnusedProjectStaticAspects` 扫描 `src/` 下导出的静态切面 | **`SC4054`**（`unused-static-aspect`，默认 `warn`，`enterprise` 下 `error`） |
| 目标结构契约（`meta.ReportDiagnostic`） | `requireTargetContract`（错误映射、输入/响应 Schema、审计、幂等、事务、模块标签、缓存标签等） | **`SC4036`**（`aspect-target-contract-violation`） |
| N 层架构依赖矩阵（`Architecture` DAG） | `ArchitectureRule`（`kind: "layer-architecture"`）与 `implements`/`extendsClasses` 契约 | **`SC4250`**（`arch-layer-violation`）、**`SC4251`**（`cannot-be-used-from`）、**`SC4252`**（`arch-implement-contract`）+ **`SC4230`** 棘轮 |
| 项目/模块/控制器级 Fabric（8 层特化度级联） | `supacloud.config.ts#fabrics`、`defineTransitiveModuleFabric`、`defineModuleFabric`、`defineControllerFabric`（`optionsStrategy: "replace" \| "merge"`） | 8 层级联（`defaultAspects < project < transitiveModule < module < inherited < controllerFabric < @Controller < operation`）；**`SC4033`**、**`SC4037`**、**`SC4038`** |
| 无状态切面不可变性（`[ImmutableType]`） | `scanAspectImmutability` + `stateful?: { reason: string }` | **`SC4051`**（`aspect-mutable-closure-state`）阻断调用回调内改写外部闭包或单例集合 |
| 编译期 AST 代码度量（`Metalama.Extensions.Metrics`） | `computeApplicationCodeMetrics`、`fabric.verify.codeMetrics`（行数、语句数、圈复杂度、参数与构造依赖上限） | **`SC4249`**（`arch-code-metrics-threshold`）+ **`SC4230`** 棘轮 |
| 参数级局部诊断豁免（`SuppressionDefinition.WithFilter` `2024.2`） | `suppressDiagnostics?: readonly [{ code, target?, reason }]`（支持按被拦截包名/符号名 `target` 精确豁免单一调用点） | **`SC4052`**（白名单校验 + 目标感知 `remove_diagnostic_suppression` QuickFix）+ **`SC4233`**（禁止移除 `target` 放大豁免面） |
| 编译期前置/后置契约（`Metalama.Patterns.Contracts`） | 配置级与就近 `contracts` 自动编译至 `generated/contracts.ts` 并自动织入，同步投射至 OpenAPI 3.1、WebMCP 与 `/.well-known/model-context.json` | **`SC6014`**（`contract-unknown-field`）、**`SC6015`**（`contract-invalid-rule`）+ 逐字段 **`SC4230`** 棘轮 |
| 跨栈领域治理（ReBAC / 缓存 / 存储 / 队列 / 媒体 / AOT） | ZModel ReBAC v1.2、`pgredis` 租户缓存、`storageBuckets`、`queueGovernance`、`imagePresets`、遗留包与单态对象形状 | **`SC4040`–`SC4050`**、**`SC4244`–`SC4245`**、**`SC4253`**（遗留 AOT 包门禁）、**`SC4254`**（JSC 单态对象形状） |
| IDE 实时透视、`.mlsym` 持久化内省与 `metalama divorce` 物化 | `SupaCloudLanguageServer`、`.supacloud/aspects.introspection.json`（`Metalama 2027.0` `O(1)` `aspectUsageIndex`）、`materializeProjectAspects` | 默认只读预览织入前后 Diff；`--introspect` 输出构建期切面全量溯源索引；`--materialize --strip-config --write` 无损还原 |
| 自定义 AST 语法模式与自动修复（`Metalama.Extensions.Validation` + `CodeFixes`） | `ArchitectureRule` (`kind: "syntax-pattern"`) 与 `fabric.verify.syntaxPatterns`（`$(var)` 元变量、`where` 捕获正则、`replaceWith` 模板） | **`SC4256`**（Rust Oxc 多线程匹配 + `replace_syntax_pattern` QuickFix，受 `SC4230` 棘轮保护） |
| 符号级入向可见性与边界/引用代数（`ReferencePredicate` `2024.2` + `ReferenceKinds` `2025.1`） | `archPredicates`（`and` / `or` / `not`）、`allowedBoundaries` / `allowedReferenceKinds` 与 `@Internal({ allowModules?, allowTags?, allowBoundaries?, allowReferenceKinds? })` | **`SC4240`** / **`SC4251`** / **`SC4257`**（支持区分 `type-import` 与 `value-import`、模块内阻断 `@Controller` 注入 `@Command`/`@Job` 专用服务及阻断绕过 DI 的直接 `new`） |
| 深度不可变领域值与边界参数保护（`Metalama.Patterns.Immutability`） | `@Immutable()` 类装饰器、`ImmutableValue` 品牌接口与 `Route`/`@Command`/`@Job` 边界入参深层写保护 | **`SC6016`**（编译期拦截原地赋值、`delete`、`Object.assign` 及集合变异方法调用） |
| 编译期单态缓存键、128 字符哈希压缩与分布式容错（`Caching 2026.1`） | `compiledCacheKey` + `compressLongCacheKey`（保留 `{slot}`/`tenant:` 前缀）、`schemaVersion`、`freezeSnapshots` 与 `onStoreError: "bypass" \| "throw"` | **`SC4055`**（字段防泄漏）+ 故障降级不绕过 `ASPECT_CACHE_IDENTITY_REQUIRED` 租户隔离底线 |
| Schema 级可复用不变量与条件契约（`Metalama.Patterns.Contracts 2026.1`） | `contracts[].target.schema` 自动横跨 Route / `@Command` / `@Job` 织入前置与后置校验；支持 `when`、`luhn`（`[CreditCard]`）、`isoDateTime` | **`SC6014` / `SC6015`**（无条件前置契约自动投射至 OpenAPI 3.1 与 W3C WebMCP） |
| 请求级只读单飞记忆化（`Metalama.Patterns.Memoization` 边界归约） | `requestMemoizeAspect`（`scope: "request"`，`GET`/`HEAD` 边界）与 `createRequestScopedMemoizer`（`WeakMap` 隔离，零跨租户串味） | **`SC4035`**（严格禁止织入写路由、事务 `@Command` 或流式响应） |
| ZModel 数据分类驱动日志脱敏与 `[LogProperties]` 展开（`Flashtrace` + `.NET Compliance.Redaction`） | ZModel `@pii` / `@password` / `@deny` 与结构化日志交叉核查；`.logdef` `logProperties` 静态嵌套 DTO 扁平化（`"customer.email"` 自动掩码、`@deny` 字段物理剥离） | **`SC6022`**（`redact_log_pii_field` QuickFix）与 `.logdef` **`4263`**（`LOGGEN035` 阻断复杂对象直接插值进日志模板） |
| 声明式 `.aspect-test.ts` 与 `.fixed.ts` 黄金快照套件（`Metalama.Testing.AspectTesting` `2026.1`/`2027.0`） | `parseDeclarativeAspectTestFile`、`runDeclarativeAspectTest`、`runAspectTestDirectory`（支持 `// @file:`、`// @supacloud-test-target`、行内 `// @expect-diagnostic` 与自动 QuickFix 回归对比） | 自动校验并落盘 `.aspect-test.snap` 与 `.aspect-test.fixed.ts`，零漂移锁定诊断位置与修复源码 |
| LSP `Aspect Explorer` 入向透视与织入目标导航（`Visual Studio Tools` + `2027.0` `.mlsym`） | 切面声明行 `"Aspect Explorer: Woven on N target(s)"` 入向 CodeLens、`textDocument/references` 隐式织入目标跳转与 `supacloud.aspectExplorer` 工作区层级树 | 基于 `.mlsym` `aspectUsageIndex` `O(1)` 反向定位所有显式及通过 Fabric/Policy 隐式织入该切面的边界目标 |
| Roslyn `IOperation` / `NetAnalyzers` 异步、日志、异常因果链与加密随机源门禁 | 检测 `AbortSignal` 签名与透传（`CA1068`/`CA2016`）、`using` 释放（`CA2000`）、`*Sync` 阻塞 I/O（`CA1849`）、动态日志模板（`CA2254`）、吞异常/丢失 `{ cause }`（`CA1031`/`CA2200`）与 `Math.random()`（`CA5394`） | **`SC6017`–`SC6021`**、**`SC6023`**（`preserve_error_cause`）与 **`SC6024`**（`replace_insecure_random` 升级至 WebCrypto CSPRNG） |

## 2. CLI 与 MCP 工作流（对齐 `Metalama.Mcp` 2027.0）

关于 SupaCloud 与 `.NET Metalama`、`NestJS 12`、`AdonisJS v6`、`Elysia 2 + IoC` 的 16 维 AOP 支持矩阵及同一业务场景完整代码对比，详见[框架架构对比第 5 节](../framework-comparison.zh-CN.md#5-横切面aop能力全景矩阵与五框架同场景语法对照)。

```sh
# 统一研发 CLI / MCP 入口
supacloud app aspects [--target <module-or-op>] [--format json]
supacloud app aspects --diff [--target <name>] [--format json]
supacloud app aspects --metrics [--target <name>] [--format json]
supacloud app aspects --materialize [--strip-config] [--write] [--format json]

# 底层编译器 CLI（含 .mlsym 持久化内省、跨应用 --workspace 聚合、零脚本静态 HTML 双栏报告、SARIF 2.1.0 与 --vcs-clean 门禁）
supacloud-compiler aspects [rootDir] [--target <module-or-op>] [--introspect] [--workspace] [--diff] [--ade] [--html <report.html>] [--materialize] [--strip-config] [--write] [--json]
supacloud-compiler check [rootDir] [--strict] [--vcs-clean] [--sarif <report.sarif.json>] [--json]

# 只读编译器 MCP 工具集（同样由 `supacloud mcp serve` 原生通过 JSON-RPC stdio 暴露）
supacloud-compiler mcp-tool app_aspect_introspect --args '{"workspace":true}'
supacloud-compiler mcp-tool app_aspect_preview_diff --args '{"target":"OrdersController.list","adeMarkdown":true}'
supacloud-compiler mcp-tool app_syntax_pattern_search --args '{"pattern":"auditTrace($(evt), $(status))"}'
supacloud-compiler mcp-tool app_compiler_diagnostics_sarif --args '{}'
supacloud-compiler mcp-tool app_diagnostic_explain --args '{"code":"SC4258"}'
supacloud-compiler mcp-tool app_code_metrics --args '{"module":"orders","minCyclomaticComplexity":5}'

# 生成零 any、符合 SC4051 无状态约束的静态切面脚手架
supacloud app generate --kind aspect --module <module> --name <aspect-name>
```

## 3. 编译期架构能力与全链路工程闭环

### 3.1 8 层 Fabric 特化度级联、就近 `TypeFabric` 与架构即代码

1. **传递式模块 Fabric（`defineTransitiveModuleFabric`）与控制器级就近 `TypeFabric`（`defineControllerFabric`）**：
   - `ModuleFabricScope = "module" | "importers" | "module-and-importers"` 配合 `includeTransitive?: boolean` 可沿直接与多跳 `@Module({ imports })` 依赖图自动传递 `verify` 规则与 `weave` 切面策略（当消费者集合为空时自动跳过，避免无引用 SDK 模块向全局泄漏策略）。
   - `@Controller({ fabric })` 类级 `verify` + `weave` 降级为第 5 层级联策略，与项目、模块、继承链及操作级无缝融合。
   - **确定性 8 层特化度级联**：Tier 0（`defaultAspects`）-> Tier 1（项目 `fabrics` / `aspectPolicies`）-> Tier 2（`transitiveModuleFabric`，跨 SDK 同层冲突触发 `SC4033`）-> Tier 3（所属模块 `moduleFabric`）-> Tier 4（`inherited` 继承链）-> Tier 5（`controllerFabric`）-> Tier 6（`@Controller({ aspects })`）-> Tier 7（操作级显式 `aspects`）。配合 `optionsStrategy: "merge"`，编译器在构建期将 8 层普通对象参数递归合并为单一提升常量 `__configuredAspect_<Module>_<name>_<hash8>`，并由 `SC4038`（`explicit-aspect-order-violation`）+ `reorder_explicit_aspects` 自动修复、`SC4230` 棘轮与 `divorce` 物化完整覆盖。
2. **`Metalama.Extensions.Architecture` 对称架构门禁（`SC4240`、`SC4250`、`SC4251`、`SC4252`、`SC4258`）与角色级 `skipAspects`**：
   - `layer-architecture`（`SC4250`）跨直接 `@Module` 导入、重导出模块/Provider 与 `providedIn: "root"` 令牌强制执行 N 层有向无环架构矩阵，支持 `requireAllModulesLayered`、`excludeModules` 与 `remove_module_import` QuickFix。
   - `can-only-be-used-from`（`SC4240`）与负向对偶 `cannot-be-used-from`（`SC4251`）支持 `archPredicates`（`and` / `or` / `not`）、`ReferenceKinds`（区分 `type-import`、`value-import`、`di-inject`、`new-instantiation`、`inheritance`）以及 **`includeDerivedTypes: true`**（将 `targetTokens` 访问限制沿静态继承链与 DI Token 别名传递至全部派生子类）。
   - `extractClassHeritageContract` 零反射提取传递 `extends` 基类与 `implements` 接口契约至 `ControllerNode` / `CommandNode` / `JobNode` / `ProviderNode`，同时驱动基于接口匹配的 Fabric 织入、`implement-contract`（`SC4252`）、`derived-naming-convention`（`SC4243`）与 `@Closed()` / `internal-only-implement`（`SC4258`）。
   - `skipAspects` 支持精确名称、`"role:<role>"` 与 `"*"`（`SC4032` 校验），精确区分控制器级豁免（跳过 Tier 0–5）与操作级豁免（跳过 Tier 0–6），同时保留操作级显式替换切面。

### 3.2 Schema 驱动编译期契约、机械化证伪（Falsification）与无损 `divorce` 物化

1. **零样板编译期契约自动织入与就近 `contracts`**：
   - `ContractValidatorSpec.target`（`{ module?, route?, command?, job?, schema? }`）在编译、`checkProject` 与 LSP 实时诊断中对照提取的 TypeBox Schema 校验字段路径（`SC6014`）、规则类型兼容性（`SC6015`）及静态正则灾难性回溯风险（`SC6028`）。
   - 配置级 `autoWeave`（绑定 `target` 时默认开启）与路由/`@Command`/`@Job` 就近声明的 `contracts` 统一编译进 `generated/contracts.ts`，并在 `generated/application.ts` 内自动织入单态 `create<Pascal>ContractAspect()`（消除 `src -> generated` 循环引用，同时保持非 Command 管线单态内联展开与 `@Command` `Object.is` 返回引用恒等）。
2. **防回退 `SemanticSnapshot` 与 `GovernanceRatchet`（`SC4230` / `SC4234`）**：
   - 将 `@Command({ input, output })` Schema 指纹、`controller.fabric`、`suppressDiagnostics`、`cacheGovernance`、`platformRequirements` 与就近 `contracts` 纳入语义快照与 AST 棘轮，逐规则阻止删减或弱化契约。
3. **自动织入契约的无损 `metalama divorce` 物化**：
   - `materializeProjectAspects` 生成 `src/aspects/contracts.materialized.ts`，在开启 `--strip-config` 时剥离就近与配置级隐式规则，并通过 `verifyAspectDivorceEquivalence` 校验阶段顺序与合并参数 100% 等价。
4. **机械化属性证伪、反例收缩（Shrinking）与 CLI Cram 回归验证**：
   - 直接复用现有 TypeBox JSON Schema 与 `ContractValidatorSpec`（零第二套契约 DSL），提供确定性种子属性生成（`conforming` / `adversarial` / `mixed`）、结构化反例收缩（`runPropertyFalsification`）、权限矩阵证伪（`falsifyGovernancePermissionMatrix`）与 CLI Cram 交互快照验证（`verifyCramTranscript`）。

### 3.3 切面/Fabric 不可变性、AST 代码度量与目标感知审计豁免

1. **切面与 Fabric 无状态及 `[Durable]` 句柄防泄漏校验（`SC4051`）**：
   - 静态扫描 `defineStaticAspect*`、`defineBoundaryAdvice`、`defineInjectableAspect*` 及 `define*Fabric` 回调，阻断改写外部词法变量、模块单例或捕获集合（除非委派给静态 DI 端口或显式声明非空 `stateful: { reason }`），并禁止在切面或 Fabric 中驻留 `ts.Program` / `ts.SourceFile` / `ts.TypeChecker` 等编译器 AST 句柄。
2. **切面互斥（`SC4053`）、未使用切面卫生（`SC4054`）与流式资格保护（`SC4035` / `SC4036`）**：
   - 内置读缓存切面原生携带 `forbidStreaming: true`，物理封堵在 `@Sse` / `@Ndjson` 流式 `GET` 路由上误挂读缓存的隐患；`scanUnusedProjectStaticAspects` 自动检出 `src/` 中从未被织入或引用的死切面（`SC4054`）。
3. **编译期 AST 代码度量（`SC4249`）与参数级诊断豁免（`SC4052` / `SC4233`）**：
   - 确定性 AST 度量（有效代码行数、语句数、圈复杂度、参数个数、构造器依赖扇入）可在 `ArchitectureRule`、项目/模块/控制器 Fabric 中分层设卡，也可通过 MCP `app_code_metrics` 按模块实时查询。
   - 受严格白名单与必填 `reason` 约束的 `suppressDiagnostics: [{ code, target?, reason }]` 在豁免失效时报告 `SC4052`（附带目标感知移除 QuickFix），移除 `target` 放大豁免范围则触发 `SC4233` 阻断。
4. **标准静态 DI 切面令牌与 `[CacheKey]` / `[NotCacheKey]` 投影**：
   - `READ_CACHE_STORE === READ_CACHE_STORE_PORT`、`RATE_LIMIT_STORE === RATE_LIMIT_STORE_PORT`、`METRICS_COLLECTOR === METRICS_COLLECTOR_PORT`、`CACHING_PROFILES` 与 `CACHE_LOCK_MANAGER` 统一支撑 `readCacheAspect`、`profileReadCacheAspect`、`cacheInvalidationAspect`、`rateLimitAspect` 与 `injectableMetricsAspect`。

### 3.4 原生宿主协议映射、信封归一化与一等公民取消语义（`@supacloud/host`）

1. **HTTP / Command / Job 信封自动归一化与确定性缓存键**：
   - 编译产出的 `validate<Pascal>Contract` 与运行期 `createContractAspect` 在路由管线上自动解包 `{ body, params, query }` 信封（在扁平 `@Command`/`@Job` 入参上零额外分配）；`createDeterministicCacheKey` 自动剥离 `request`、`headers`、`cookie` 等易变传输元数据。
2. **结构化 HTTP/SSE 错误映射与后台队列死信分流**：
   - `@supacloud/host` 统一将切面与契约异常映射为 `422 ASPECT_PRECONDITION_FAILED`、`401 ASPECT_CACHE_IDENTITY_REQUIRED`、`403 ROUTE_PERMISSION_DENIED`、`429 ASPECT_RATE_LIMITED`、`503 ASPECT_BULKHEAD_REJECTED` / `ASPECT_CIRCUIT_OPEN`、`504 ASPECT_TIMEOUT` 及脱敏 `500`；在后台队列 Worker 中，确定性契约/身份/权限拒绝（`isNonRetryableAspectProtocolError`）直接转入死信队列（`queue.deadLetter`）而不空耗重试配额，瞬态限流/熔断/超时则正常退避释放（`queue.release`）。
3. **一等公民取消（Cancellation）语义**：
   - `isCancellationError` 统一识别 `AbortError` 与 Effect 中断标记：`createCircuitBreakerAspect` 默认不将调用方主动取消计入故障阈值避免误开路，`createOtelAspect` 标注 `supacloud.cancelled: true`，宿主将纯中断映射为 `499 EFFECT_INTERRUPTED`。

### 3.5 OpenAPI 3.1、W3C WebMCP 与零 `eval` 受控智能体编排投射

1. **契约与切面语义自动投射至 OpenAPI 3.1、WebMCP 与 `/.well-known/model-context.json`**：
   - 无条件前置契约自动叠加至 OpenAPI 3.1 `parameters` / `requestBody`（保留 `$ref` 的 `allOf` 覆盖）与 `generated/webmcp.ts`（`WEBMCP_TOOL_CATALOG`）；同时根据已织入的鉴权、租户缓存、背压与超时切面自动推导 `bearerAuth` 及 `401`/`403`/`429`/`503`/`504` 响应契约，并输出 `x-supacloud.aspects` 与 `x-supacloud.contracts` 扩展元数据。
2. **按权限收敛的客户端智能体编排沙箱**：
   - `renderGovernedAgentOrchestratorModule` 生成严格受限于 `ModelContextManifest` 的零 `eval` 工具箱（强制携带 `idempotencyKey` 与 `AbortSignal`）；`validateAgentOrchestrationScript` 在沙箱运行前静态拦截 `eval`、`Function`、动态 `import()`、`process`、`Bun.spawn`、`node:*` 与未授权工具调用。

### 3.6 增量编译缓存完备性、ADE 语义审阅与后端单态 AOT 治理扩展

1. **增量编译缓存完备性与阶段耗时遥测**：
   - `COMPILER_CODEGEN_TEMPLATE_EPOCH`、`optionsKeyOf` 与 `ModuleDependencyGraph` 保障增量失效零漏判，`CompileStats` 暴露 `timingsMs` 与 `moduleCacheHitRatio`。
2. **声明优先 ADE 审阅、词法 Token Diff 与内联 Mermaid 管线图**：
   - `renderAspectDiffPreview` 与 `formatAspectAdeReviewMarkdown`（`aspects --diff --ade`）过滤纯排版换行噪音并输出 `flowchart LR` 切面管线图，对接 VS Code `supacloud.previewAspectDiff` / `supacloud.previewAspectAde` 面板。
3. **后端 AOT 遗留包隔离（`SC4253`）与 JSC 单态对象形状守护（`SC4254`）**：
   - `forbid-legacy-aot-packages`（**`SC4253`**）拦截 CommonJS 语法与 `bcrypt`/`jsonwebtoken`/`uuid`/`ajv`/`ioredis` 等遗留依赖并提供 `replace_legacy_aot_import` AST 修复；`require-monomorphic-aot-shapes`（**`SC4254`**）拦截 `delete` 属性删除与分叉的 `return { ... }` 键顺序，配合 `AotCompatRegistry` 与平台封闭白名单 `KNOWN_ZERO_EVAL_PACKAGE_SHIMS` 保障 Stage-1/Stage-2 Native AOT 峰值性能（详见 [tiered-aot-governance.zh-CN.md](tiered-aot-governance.zh-CN.md)）。

## 4. 五项硬架构上限（为何有意排除其余动态/侵入式特性）

在冻结的零反射、零动态求值 AOT 执行契约下，SupaCloud 已到达编译期 Metalama 对齐的理论边界，以下五类机制因违反核心不变量被永久排除：

1. **任意业务方法内部或私有辅助函数 AST 改写（`OverrideMethod` 内部拦截、`OverrideFieldOrProperty`、`OverrideEvent`）**：违反仅在 `Module` / `Route` / `Command` / `Job` 显式边界织入的原则，避免将副作用隐藏在黑盒内部辅助调用中并破坏 `inspect` / `executionPlan` 确定性。
2. **向现有类动态注入成员或合成接口实现（`[Introduce]`、`Adviser.ImplementInterface`、`INotifyPropertyChanged`）**：破坏标准 `tsc` 与编辑器零插件类型检查；跨切面能力统一走显式静态构造器 DI（`defineInjectableAspect`）与 `generated/*.ts` 代码生成。
3. **编译期图灵完备命令式 T# 模板执行或运行期多次重入 `next()` 循环**：破坏确定性封闭构建、单次 continuation 结构化并发（`EXECUTION_CONTINUATION_REUSED`）与单一 `@Command` 事务/回执/审计账本。
4. **篡改或短路 `@Command` 返回值**：违反 `Object.is(result, value)` 数据完整性护栏（`ASPECT_RESULT_REPLACED` / `ASPECT_CONTINUATION_REQUIRED`），确保幂等回执与审计日志记录的始终是真实提交的领域对象。
5. **运行期动态切点、`Proxy`、`reflect-metadata` 或 `eval` / `new Function`**：违反 `verifySelfContainedZeroEvalBundle` 零动态求值门禁与单态直接调用分发（详见 [tiered-aot-governance.zh-CN.md](tiered-aot-governance.zh-CN.md)）。

## 5. Wave-5 非侵入式生态收官特性（Metalama 2025.1–2027.0 / .NET 9–10.2 / Roslyn NetAnalyzers）

在不触碰上述五项硬架构上限的前提下，Wave-5 完成了最后五项编译期与纯静态 DI 特性闭环（错误码文档扩展至 **256** 项）：

1. **`CachingProfile` 命名缓存配置中心、分布式防击穿锁超时与后台刷新过载退避（`SC4056` + `SC4230`）**：`@supacloud/app` 新增 `createCachingProfileRegistry`、`createInMemoryCacheLockManager`、`CACHING_PROFILES`、`CACHE_LOCK_MANAGER` 与三依赖静态 DI 工厂 `profileReadCacheAspect`，支持 `isEnabled` 动态旁路、`slidingExpirationSeconds` 滑动续期、`isOverloaded` SWR 后台刷新背压退避，以及 `acquireLockTimeoutMs` + `onLockTimeout: "throw" | "bypass" | "serve-stale"` 双重检查防击穿锁；`@supacloud/compiler` 在编译期折叠 `cacheGovernance.profiles` 默认参数，通过 `SC4056`（`invalid-cache-profile`）阻断未声明 Profile 与跨租户 `varyBy: "public"` 越权继承，并由 `SC4230` 棘轮禁止删除 Profile 或放宽租户隔离。
2. **`.logdef` 强类型指标 Source Generator 与高基数维度门禁（`4264` + `SC6025`）**：Rust `supacloud-app-compiler`（`crates/app-compiler/src/telemetry_aot.rs`）与 TS 回退引擎同步支持 `.logdef` `metrics`（`counter` / `upDownCounter` / `histogram` / `gauge`），零反射生成单态 `add*` / `record*` 发射函数与枚举字面量 `*Tags` 接口；编译期通过 `.logdef` `4264` 与 TS 语义分析器 `SC6025`（`metrics-unbounded-cardinality-tag`）联动 ZModel `@pii` / `@deny` 分类，拦截 `userId`、`tenantId`、`requestId`、`email` 等无界高基数或敏感标签。
3. **OASIS `SARIF 2.1.0` 静态分析与自动修复报告导出（`--sarif`）**：`createSarifReport` / `createSarifReportWithFixes` 及 CLI `supacloud-compiler check | compile | diagnostics --sarif <file>` 将 `SC1xxx`–`SC6xxx` 诊断目录、1-based 源码坐标与 `applyDiagnosticFix` dry-run 补丁导出为标准 SARIF 2.1.0 JSON，原生对接 GitHub Code Scanning 与 IDE SARIF 视图。
4. **`Metalama.Extensions.HtmlWriter` 零脚本自包含静态 HTML 织入与双栏 Diff 报告（`aspects --html`）**：`renderAspectHtmlReport`、`supacloud-compiler aspects --html <file>` 与 `runDeclarativeAspectTest({ htmlReportPath })` 生成零 `<script>`、零外部 CDN、全量 XSS 转义的静态 HTML5 报告，集成 `.mlsym` 反向索引矩阵、8 层溯源链、Authored vs Woven 双栏代码对比与 `skipAspects` / `suppressDiagnostics` 审计台账。
5. **Roslyn 正确性与安全终局分析器对（`SC6026` + `SC6027`）**：`SC6026`（`source-suspicious-self-operation`，对齐 Roslyn `CA2245` / `CA1508`）捕获无副作用自赋值、恒真/恒假自比较（提示 `Number.isNaN`）及重复 `if / else if` 死分支；`SC6027`（`source-dynamic-regex-redos`，对齐 Roslyn `CA3012`）在受治理边界内阻断由运行期非字面量输入动态构造 `new RegExp(...)`，从编译期消除 ReDoS 回溯与正则注入风险。

## 6. Wave-6 终局非侵入式生态闭环（Metalama 2026.1 LTS–2027.0 / Workspaces / MCP）

在继续严守第 4 节五项硬架构上限的前提下，Wave-6 完成了 `Metalama 2026.1` LTS、`Metalama 2027.0` 与 `Metalama.Framework.Workspaces` 最后五项工程化与静态治理能力的终局闭环（结构化编译错误码扩展至 **260** 项）：

1. **`Metalama.Mcp`（`2027.0`）编译器、切面、代码度量与离线错误码百科只读 MCP 工具套件**：`@supacloud/compiler`（`COMPILER_MCP_TOOL_DEFINITIONS`、`executeCompilerMcpTool`、`explainCompilerDiagnostic`、`supacloud-compiler mcp-tool <name> --args <json>`）与 Rust `crates/cli`（`supacloud mcp serve`）原生暴露六项只读编译器 MCP 工具（`app_aspect_introspect`、`app_aspect_preview_diff`、`app_syntax_pattern_search`、`app_compiler_diagnostics_sarif`、`app_diagnostic_explain`、`app_code_metrics`）及 `aspects-introspection` `.mlsym` 资源，使 AI 编程代理无需触发全量构建即可 O(1) 查询切面溯源链与合并参数、预览单目标 Authored vs Woven 代码差异、按 `$(var)` 元变量检索 AST 语法模式、获取附带 dry-run QuickFix 补丁的 SARIF 2.1.0 诊断报告、离线读取 `docs/errors/<SCxxxx>.md` 修复指南（对齐 `HelpLinkUri` `#2319`），并按模块/操作计算 AST 圈复杂度与 DI 扇入度量。
2. **双层 L1+L2 `LayeredReadCacheStore`、分片集群 `{hashTag}` 同槽共置与级联标签依赖有向无环图（`SC4057` + `SC4230`）**：`@supacloud/app` 新增 `createLayeredReadCacheStore`（对标 `LayeredCachingBackendConfiguration`）与 `expandTransitiveCacheTags`（对标 `CacheItem.Dependencies` `#2070` / `#2368`），在分布式 L2（`pgredis`）前挂载短 TTL 进程内 L1 热点缓存，默认启用 `readPreference: "prefer-primary"`（对齐 `Metalama 2027.0` `#2371` `PreferMaster` 主库读取防脏回填契约）、“先淘汰 L2 再淘汰 L1”顺序以及有界并发级联标签失效；同时扩展 `createPgRedisCacheStore(client, { clusterHashTag, writeRetryAttempts, writeRetryDelayMs })`，将数据键 `{slot}:<key>` 与标签集合 `{slot}:tag:<tag>` 共置至同一 CRC16 哈希槽以避免分片 Redis 集群 `invalidateTag` 批量删除触发 `CROSSSLOT` 错误。`@supacloud/compiler` 对 `cacheGovernance.tagDependencies` 执行 DAG 环路与 `requireTagClosure` 孤立标签校验（**`SC4057`** `cache-tag-dependency-cycle`），在 `applyCompileTimeCacheProfiles` 中编译期静态展开级联失效标签，并由 `SC4230` 棘轮防止删减依赖边。
3. **`InternalOnlyImplement` / `@Closed()` 受限实现边界、`includeDerivedTypes` 派生类引用传递、派生类命名规约与传染式 `@Experimental`（`SC4258` + `SC4240`/`SC4251` + `SC4243` + `SC4039`）**：`@supacloud/app` 新增 `@Closed(options)`（`CLOSED_METADATA` / `getClosedMeta`），`@supacloud/compiler` 对 `@Closed()`、JSDoc `@internalImplement` / `@closed` 及 `ArchitectureRule` `kind: "internal-only-implement"` 执行 **`SC4258`**（`internal-only-implement-violation`），允许外部模块正常导入类型与构造器 DI 注入，但精确阻断未经授权的跨模块 `implements` / `extends`；`can-only-be-used-from`（`SC4240`）与 `cannot-be-used-from`（`SC4251`）新增 `includeDerivedTypes: true`（对标 `ReferenceValidator.IncludeDerivedTypes`，纳入 `SC4230` 棘轮），将 `targetTokens` 访问限制沿静态继承链与 DI Token 别名传递至全部派生子类；新增 `ArchitectureRule` `kind: "derived-naming-convention"`（对标 `DerivedTypesMustRespectRegexNamingConvention`，触发 `SC4243`）；同时升级 `SC4039` 支持传染式 `@Experimental`（含 JSDoc `@experimental`），实验性模块、Provider、Command、Job 与切面互调时自动豁免冗余 `allowExperimental` 声明。
4. **Fabric 编写者不可变性与 `[Durable]` 编译器 AST 句柄泄漏门禁（`SC4051`）+ 静态正则灾难性回溯 ReDoS 门禁（`SC6028`）**：`SC4051`（`scanAspectImmutability`）扩展覆盖 `defineModuleFabric`、`defineControllerFabric`、`defineTransitiveModuleFabric` 的外部闭包写操作（对标 `LAMA0870`–`LAMA0879`），并拦截在切面或 Fabric 中驻留 `ts.Program` / `ts.SourceFile` / `ts.TypeChecker` 等编译器 AST 句柄的行为（对标 `[Durable]` `#1829`）；新增 **`SC6028`**（`source-static-regex-redos`），与动态正则门禁 `SC6027` 互补，在编译期对正则字面量 `/.../`、静态 `new RegExp("...")` 及 `ContractFieldRule.pattern` 执行 star-height >= 2 嵌套量词与重叠分支灾难性回溯分析。
5. **跨应用 Workspace 切面聚合内省（`aspects --workspace`）、平台工具链兼容矩阵门禁（`SC4058`）与封闭构建干净源码门禁（`--vcs-clean`）**：`aggregateWorkspaceAspectIntrospection` 与 `supacloud-compiler aspects --workspace` 跨 `supacloud.workspace.json` / `apps/*` 聚合多应用 `.mlsym` 切面清单与全局 `aspectUsageIndex`（对标 `Metalama.Framework.Workspaces`）；`platformRequirements`（`minBunVersion`、`minCompilerVersion`、`minTypeScriptVersion`、`postgresMajor`）在编译期执行 **`SC4058`**（`unsupported-platform-matrix`，对标 `LAMA0600`，纳入 `SC4230` 棘轮）；`verifyVcsCleanSourceTree` 与 `supacloud-compiler check | compile --vcs-clean` 对齐 `MetalamaVcsCheck=FailOnChange`，在已跟踪源码存在未提交改动时阻断非纯净 CI 构建。

## 7. 离线双栏 HTML 织入审查台（`aspects --html`）、SARIF 2.1.0 自动修复导出（`--sarif`）与 CI 集成操作单

在本地审查、离线政企交付与 GitHub Actions CI 中，可通过两条零副作用命令同时产出人类可读的静态织入双栏 HTML 报告与机器可消费的 OASIS SARIF 2.1.0 代码扫描产物（完整参数与 JSON 示例详见 [cli-guide.zh-CN.md 第 4.1 节](../cli-guide.zh-CN.md#41-离线切面织入双栏审查报告aspects---htmlsarif-210-代码扫描--sarif与-6-项只读编译器-mcp-工具)）：

```yaml
- name: Verify SupaCloud Governance & Emit Offline HTML + SARIF 2.1.0
  run: |
    bunx supacloud-compiler aspects --html ./reports/aspects-review.html
    bunx supacloud-compiler check --strict --vcs-clean --sarif ./reports/supacloud.sarif

- name: Upload SARIF 2.1.0 (with Precomputed Dry-Run QuickFixes) to GitHub Code Scanning
  if: always()
  uses: github/codeql-action/upload-sarif@v3
  with:
    sarif_file: ./reports/supacloud.sarif
    category: supacloud-compiler

- name: Archive Zero-JS Dual-Pane Aspect Weaving HTML Report
  if: always()
  uses: actions/upload-artifact@v4
  with:
    name: supacloud-aspects-html-report
    path: ./reports/aspects-review.html
```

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

## 2. CLI 与 MCP 工作流

```sh
# 统一研发 CLI / MCP 入口
supacloud app aspects [--target <module-or-op>] [--format json]
supacloud app aspects --diff [--target <name>] [--format json]
supacloud app aspects --metrics [--target <name>] [--format json]
supacloud app aspects --materialize [--strip-config] [--write] [--format json]

# 底层编译器 CLI（含 .supacloud/aspects.introspection.json 持久化内省索引）
supacloud-compiler aspects [rootDir] [--target <module-or-op>] [--introspect] [--diff] [--materialize] [--strip-config] [--write] [--json]

# 生成零 any、符合 SC4051 无状态约束的静态切面脚手架
supacloud app generate --kind aspect --module <module> --name <aspect-name>
```

## 3. 原生宿主协议映射与队列死信分流（`@supacloud/host`）

`@supacloud/host` 统一将切面与编译期契约异常映射为结构化 HTTP / SSE 错误响应（`422 ASPECT_PRECONDITION_FAILED`、`401 ASPECT_CACHE_IDENTITY_REQUIRED`、`403 ROUTE_PERMISSION_DENIED`、`429 ASPECT_RATE_LIMITED`、`503 ASPECT_BULKHEAD_REJECTED` / `ASPECT_CIRCUIT_OPEN`、`504 ASPECT_TIMEOUT` 及脱敏 `500`）；在后台队列 Worker 中，确定性契约/身份/权限拒绝（`isNonRetryableAspectProtocolError`）直接转入死信队列（`queue.deadLetter`）而不空耗重试配额，瞬态限流/熔断/超时则正常退避释放（`queue.release`）。

## 4. 五项硬架构上限（为何有意排除其余动态/侵入式特性）

在冻结的零反射、零动态求值 AOT 执行契约下，SupaCloud 已到达编译期 Metalama 对齐的理论边界，以下五类机制因违反核心不变量被永久排除：

1. **任意业务方法内部或私有辅助函数 AST 改写（`OverrideMethod` 内部拦截、`OverrideFieldOrProperty`）**：破坏仅在模块/路由/Command/Job 显式边界织入的可预测性。
2. **向现有类动态注入成员或合成接口实现（`[Introduce]`、Mixins）**：破坏标准 `tsc` 与编辑器零插件类型检查；跨切面依赖统一走静态构造器 DI（`defineInjectableAspect`）与 `generated/*.ts`。
3. **编译期图灵完备命令式模板执行或运行期多次重入 `next()` 循环**：破坏确定性封闭构建、单次 continuation 结构化并发（`EXECUTION_CONTINUATION_REUSED`）与单一 `@Command` 事务账本。
4. **篡改或短路 `@Command` 返回值**：违反 `Object.is(result, value)` 数据完整性护栏，确保幂等回执与审计日志记录的始终是真实提交的业务对象。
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

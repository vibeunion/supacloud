# 静态 AOP、依赖注入与双层 AOT 代码生成规范

[English](static-aop.md) | [简体中文](static-aop.zh-CN.md)

状态：**FROZEN**。已实现的静态切面与 Angular 风格构造器依赖注入契约保持语义冻结，禁止新增运行期切点发现、方法代理、反射容器或新的 Angular 浏览器面 API。`@supacloud/app` 与 `@supacloud/app/core` 不导入 `@angular/core`；打包期 external 兼容桥仅隔离在 `@supacloud/app/runtime`。`createApplication` 不包含 `injector` 字段。

日常功能开发请从[应用开发框架手册](../application-framework.zh-CN.md)进入；编译期 Fabric、8 层级联与架构上限见 [metalama-alignment.zh-CN.md](metalama-alignment.zh-CN.md)；与 `.NET Metalama`、`NestJS`、`AdonisJS`、`Elysia + IoC` 的 16 维 AOP 对比及同场景代码对照见[框架架构对比第 5 节](../framework-comparison.zh-CN.md#5-横切面aop能力全景矩阵与五框架同场景语法对照)；双模式 PublishAot 与 Stage-2 二进制派生规范见 [tiered-aot-governance.zh-CN.md](tiered-aot-governance.zh-CN.md)。

## 设计基准

SupaCloud **优先以 Metalama 作为编译期切面、Fabric、架构治理和代码物化的主参考**；Micronaut、NestJS 与 Angular 仅作为辅助语义参考，不能覆盖 Metalama 对静态织入、资格门禁、确定性排序和治理证据的约束。Micronaut 补充编译期分析与直调代码生成，NestJS 补充业务模块组织，Angular 补充构造器依赖注入语义。HTTP 与 Worker 运行期统一由零 Elysia 依赖的原生 `Bun.serve` 宿主 `@supacloud/host` 承载（旧 `@supacloud/elysia` 兼容层与 `hostTarget` 配置均已物理退役，可通过 `supacloud-compiler migrate --write` 自动迁移）。

### 双层静态代码生成准则

Bun Standalone 默认字节码模式（`--compile --bytecode --trim --format=esm`，保留 JSC FTL JIT）与原生 AOT 模式（`--compile --aot --trim`，要求类型保留侧车 `bundle/index.aot.ts`）依赖单态（Monomorphic）、零反射的静态代码才能在 `verifyZeroEval` 零动态求值约束下发挥峰值吞吐：

1. **数据热路径编译为单态静态 TypeScript**：TypeBox 路由请求校验与字符串参数转型（`route-schema-aot.ts`）、单遍 JSON 响应序列化器（`response-serializer-aot.ts`）、构造器静态 DI 工厂与位置参数直调器（`generate.ts`）、PII 路径前缀树脱敏器（`pii-codegen.ts`）、编译期字段契约（`contract-codegen.ts`）、静态 SQL Row Mapper 以及强类型 RPC/SQL 契约均在构建期生成纯静态 TypeScript，不退回多态 Schema 树解释器或反射查找容器。
2. **控制流切面坚持编译期 Fabric + 固定 `aspectPipeline`，不改写业务方法体 AST**：不生成 `*.woven.ts` 业务方法体改写文件或运行期 `Proxy`。切面内在元数据（`defineStaticAspect`）、静态 DI 切面依赖注入（`defineInjectableAspect`）、前置切面闭包（`requires`）、偏序拓扑排序（`SC4034`、`SC4038`）、挂载资格门禁（`SC4035`）与目标结构契约断言（`SC4036`）全部在编译期收敛；生成期输出模块顶层预冻结的 `CompiledAspectTargetMeta`（`ctx.target`），对非 Command 的 `observer` / `guard` 边界自动展开为单态直调链，同时在 `@Command` 边界严格保持单次事务回执与 `Object.is` 结果引用完整性。

| 参考体系 | 落地范围 | 明确排除项 |
| --- | --- | --- |
| **Metalama（主参考）** | 8 层级联 `fabrics` / `defineModuleFabric` / `defineTransitiveModuleFabric` / `defineControllerFabric`（`match -> verify + weave`）、`defineStaticAspect*`、`defineInjectableAspect*`、`ctx.target`、`requires`、`conflictsWith`、拓扑排序、机械化证伪与编译期契约 | 不做任意业务方法体 AST 改写、类成员注入或图灵完备编译期模板 |
| Micronaut（辅助） | 编译期语义分析、依赖图校验、直接 `new` 工厂与固定切面调用链 | 不引入 JVM 动态代理类或透明私有方法拦截 |
| NestJS | 按业务领域组织 `@Module` / Provider / `@Controller`，默认私有、显式 `exports` | 不引入运行时反射容器或服务端 RxJS 拦截器管道 |
| Angular | 构造参数 Token、`@Optional()` / `@Self()` / `@SkipSelf()`、`providedIn: "root"`、`useExisting`、`multi: true` 与确定性销毁钩子 | 不在服务端请求路径使用 DOM injector、运行期 `inject()` 或跨模块隐式作用域冒泡 |

<a id="已实施的静态服务端-di-语义"></a>
## 已实施的静态服务端 DI 语义

依赖校验、静态工厂代码生成与 `executionPlan` 共用同一套静态解析器。跨模块依赖仅沿显式 `exports` 路径解析；菱形重导出复用同一实例，两个独立来源冲突报 `SC2013`。

| 声明方式 | 编译生成行为 |
| --- | --- |
| 普通构造参数 | 当前模块 → 公开 `imports` → `providedIn: "root"` 默认绑定 → 显式平台 Token |
| `@Self()` | 仅在当前作用域内解析，不向父作用域或 `imports` 回退 |
| `@SkipSelf()` | 跳过当前局部绑定；`request` / `job` 可回退至所属模块的 `application` 父作用域及公开 `imports`（缺失报 `SC2005`） |
| `@Optional()` | 无可见绑定时注入 `null`（而非 `undefined`）；不豁免作用域违规、歧义或循环依赖 |
| 同一参数多修饰符 | 按参数索引独立解析；同一参数同时标注 `@Self()` 与 `@SkipSelf()` 报 `SC2014` |
| `useExisting` | 复用目标实例或目标 `multi` 数组，不重复实例化或销毁（自引用报 `SC2004`/`SC2008`，环路报 `SC1007`） |
| `multi: true` | 按声明顺序收集全部贡献后注入只读数组；混用不同生命周期作用域报 `SC2016` |
| `providedIn: "root"` | 作为应用级默认 Provider 参与全局循环依赖与可达性检查（未引用时可触发 `SC5001`） |

`application` 单例严禁注入 `request` 或 `job` 作用域对象（`SC1002`）；`request` 与 `job` 互为平行兄弟作用域，且禁止跨模块直接导出和借用（`SC2015`）——跨功能协作应通过 `application` 级端口显式传参。每个请求或任务作用域并发隔离，构造中途抛错时按逆序执行已创建实例的清理钩子，且销毁调用幂等去重。

## 单一业务写入与治理边界

HTTP 协议解析、TypeBox 请求/响应契约校验与状态码映射由 `@supacloud/host` 统一负责；业务权限重验、四态幂等回执、PostgreSQL 单一事务与持久化审计统一归属 `@Command` 持久化适配器。

```text
HTTP / Worker / 可信 CLI
  → 入口 Schema 校验与可信身份绑定
  → 受治理的 @Command 入口
      → 权限校验 + 幂等回执锁定 + 单一数据库事务
      → 编译期静态切面链与业务 Handler
          → 纯 TypeScript 领域逻辑 + transaction.db
      → 业务写入 + execution_receipts + execution_audit 同事务提交
  → 协议层响应序列化或 Effect 错误映射
```

切面编写遵循六条硬规则：

1. **静态显式绑定**：使用命名静态切面或编译期 Fabric 规则织入；`defineOperationAspect` 的 `kind` 与 `name` 必须为静态字面量且与目标匹配（不匹配报 `SC4030`），禁止裸调 `command.execute()` 绕过治理管线（`SC4029`）。
2. **单次 Continuation**：正常执行路径只能调用一次 `next()`；禁止缓存、延迟重放或在切面内对业务写操作做自动重试。
3. **单一事务与账本**：Command 切面运行在既有受控 continuation 内，不得另开数据库事务、自建第二套幂等回执表或在独立连接上补写业务审计。
4. **保持结果身份**：Command 业务切面必须原样返回 `next()` 产出的结果引用（`Object.is` 校验），普通对象与数组会被递归冻结以确保回执与审计记录真实提交值。
5. **作用域干净**：请求与任务身份绝不缓存进 `application` 单例；领域服务通过构造器显式接收端口。
6. **错误透明**：不吞没下游失败，也不把未知写状态伪装成成功；公开 HTTP 错误码通过 Effect 错误标签映射输出。

## 关联实现与验证入口

- 执行期 continuation 与生命周期实现：`packages/app/EXECUTION.md`
- 编译器静态 DI / AOP 与 Metalama Waves 2–6 回归套件：`packages/compiler/src/framework-architecture.test.ts`、`packages/compiler/src/static-di-aop.test.ts`、`packages/compiler/src/metalama-ecosystem-wave2.test.ts` 至 `metalama-ecosystem-wave6.test.ts`
- Metalama 编译期对齐与硬架构上限（260 项编译诊断 + 6 项只读编译器 MCP 工具）：[metalama-alignment.zh-CN.md](metalama-alignment.zh-CN.md)
- 五框架 16 维 AOP 支持矩阵与同场景代码对照：[framework-comparison.zh-CN.md](../framework-comparison.zh-CN.md#5-横切面aop能力全景矩阵与五框架同场景语法对照)

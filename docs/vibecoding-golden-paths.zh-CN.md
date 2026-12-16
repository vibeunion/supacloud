# Vibecoding 黄金路径

[English](vibecoding-golden-paths.md) | [简体中文](vibecoding-golden-paths.zh-CN.md)

状态：目标工程体验，不代表已完成。
已实施的改动及其验证边界见[本地验收记录](vibecoding-acceptance.md)。

## 目标

SupaCloud 借鉴 Angular 的**工程体验**——单一入口、强约定、生成器、编译期反馈与可执行诊断——但不照搬 NgModule、装饰器体系或包体量。运行时与平台能力保持 SupaCloud 原生。

> Angular 参考的是工程体验，不是技术实现；目标是让 Vibecoding 变成一条有约束、可诊断、可交付的开发流水线。

默认策略见[《Vibecoding 默认策略》](vibecoding-default-policy.zh-CN.md)：没有特殊需求时，
生成器和 AI 使用经过验证的最佳路径；替代方案必须显式选择并承担额外治理责任。

## 快速开始

```bash
supacloud app init --root ./orders-app --name orders-app --frontend react   # 默认全栈 starter（支持 react|vue|svelte|none）
cd orders-app && bun install && bun run check

supacloud app init --template client --root ./orders-client --name orders-client  # 显式仅客户端
supacloud app schema-diff --root . --format json     # ZModel 前向增量 DDL 与 RLS 差量 preview

supacloud app context --format json > context.json   # AI 读取已编译的项目图
supacloud app infer --format json > inference.json   # 只读结构推断与明确输入
supacloud app verify --changed --format json         # 只验证 Git 变更影响的模块
supacloud app doctor --format json > doctor.json     # 可执行诊断 + 修复计划
supacloud app fix --from-doctor doctor.json --fix-index 0  # 从诊断报告预览一个修复
```

## 单一入口

开发者与 AI 只面对一套 CLI，不需要记住底层包：

```bash
supacloud app init        # 默认编译器/Effect 项目；业务切片位于 src/features/<feature>
supacloud app init --template client  # 显式仅 @supabase/supabase-js 客户端
supacloud app dev         # 运行项目现有的本地开发脚本
supacloud app watch       # 仅编译器 watch
supacloud app verify-plan --target health  # 聚焦测试，不默认回退到全量测试
supacloud app verify --changed --format json  # 读取 Git 变更，只跑受影响的 colocated tests
supacloud app generate ...        # 生成器
supacloud app check               # 编译器治理检查
supacloud app context --format json
supacloud app doctor              # 可执行健康报告
supacloud app fix --from-doctor doctor.json --fix-index 0  # 默认预览，--write 落盘
supacloud deploy              # 交付
```

`app` 命名空间是规范的应用开发入口；已有顶层 aliases 与它共享同一实现和执行策略，
但 Agent 应优先使用 `supacloud app <verb>` 以保持上下文完整。

> 生成项目中的本地开发循环是 `bun run dev`（watch、编译、重启）；
> `supacloud dev ...` 是独立的远程项目 sync/watch/migrate 模块，二者不同。

## 强约定项目结构

目标是固定、AI 易读的布局，让 Agent 不必扫描仓库即可定位入口、业务模块、生成文件与受保护文件：

```text
src/
  application.ts # host factory
  app.module.ts  # application composition
  features/      # 业务切片与同目录测试
  shared/        # token、跨模块契约与工具
web/             # 隔离的 Vite 前端工作区（支持 React、Vue 3、Svelte 5；--frontend none 时不生成）
  src/features/registry.ts  # slice 生成器自动注册的 SLICE_PANELS，由 App.(tsx|vue|svelte) 自动挂载
generated/       # 编译器产物，含 slices.ts 与 client.ts（不要手改；会做漂移校验）
supabase/db/modules.ts # RLS 所有权清单（slice 生成器自动同步）
supacloud.config.ts
.mcp.json        # 本地工作区 MCP 配置（`supacloud mcp serve --project-dir .`，18 个工具）
```

最小 starter 和生成器使用 `src/features/`。显式兼容模板保留 `src/review/`、
`src/orders/` 和 `src/sync/`；不要为了采用默认布局而搬动已有项目文件。
普通读取继续使用 RLS 保护的 PostgREST client；GraphQL 仍是显式启用的契约管线。
`generated/**` 由编译器生成并提交，以便 `supacloud app check` 检测漂移；不要直接编辑。

## 生成器优先

常见任务都有稳定、可重复的生成器，产物可读、可改、可重复生成，不是黑盒：

```bash
supacloud app generate --kind slice    --model Order --permission orders:approve --ops list,detail,create,update,delete,approve --storage-bucket attachments --with-relations
supacloud app generate --kind tx-command --name checkout --models Order,OrderItem --permission orders:write
supacloud app generate --kind members  --permission members:manage --register-in src/app.module.ts
supacloud app generate --kind delivery-host --name orders-app
supacloud app graduate --target managed-pg --promote-candidates
supacloud app generate --kind module   --name orders
supacloud app generate --kind controller --module orders  # 唯一顶层模块时可省略 --module
supacloud app generate --kind command  --module orders --name accept
supacloud app generate --kind query    --module orders --name list
supacloud app generate --kind job      --module orders --name sync-orders
supacloud app generate --kind contract --module orders --name accept
supacloud app generate --kind feature  --name case-approval --permission cases:approve --rpc approveCase \
  --database-source db/schema.ts --database-table public.reviews --database-type ReviewRow
```

`feature` 生成器提供审批业务切片骨架：它同时生成 HTTP 契约、
Query、受治理 Command、状态声明、异步任务边界、HTTP 路由、失败关闭测试和
交付检查清单。权限名、持久化 RPC、数据库来源、表和行类型必须显式提供，
框架不会猜测业务授权或数据库模型。
它不生成第二套数据库模型，也不伪造数据库、身份或生产回执。
数据库版本校验、授权、事务和任务宿主仍须接入；生成测试不代表真实数据库或 E2E 验收。

当项目只有一个顶层模块时，以上单文件生成器可以省略 `--module`，
`module/resource/feature` 也可以省略 `--register-in`。存在多个根模块时，
CLI 会停止并要求显式选择，不会按文件顺序猜测。

## 编译器替开发者做更多判断

编译器提前报告可静态证明的错误：模块依赖、Scope 误用、路由/Schema 不一致、Command 缺少权限/事务/幂等、生成文件漂移、非法跨层引用、Provider 能力未配置。

## AI 专用上下文

`supacloud app infer --format json` 输出可应用的结构事实、需要确认的候选和永远保持显式的业务输入；它不执行代码、不读取凭据、不访问数据库。`supacloud app context --format json` 输出已编译的模块图、Provider、路由/Command/Job、诊断与建议命令。`--target <name>` 支持模块名/类名，以及模块拥有的 Provider、Controller、Command、Job 和 Query 名称；结果仍以所属模块的邻域为边界，`subject` 保持规范模块名，版本 1 数据结构不变。存在多个所属模块时会报歧义，要求显式指定模块。带 `--target` 时还会输出版本化 `task` pack，明确 `ownedFiles`、`referenceFiles`、`requiredInputs`、允许命令和验证计划，避免 AI 自行扫描仓库或猜测权限。AI 读结构化上下文，不接触凭据或真实用户数据。`app check --format json` 与
`app doctor --format json` 还会返回 `next` 命令列表，Agent 可以从失败检查或
preview-ready 修复直接进入下一步验证，不必自行猜测命令。

变更验证使用 Git 作为唯一变更来源：

```bash
supacloud app verify --changed --format json
```

它先运行编译器、生成物漂移和数据库源契约检查，再按模块所有权选择
colocated `*.test.*`/`*.spec.*` 文件；没有 `--changed` 会直接拒绝，编译或
契约失败时不会执行测试。它不会替你修复生成物、运行全量测试或证明真实数据库、
RLS、交付读回；失败后按输出的 `next` 进入 `doctor`/`context`。

数据库任务使用同样的边界化上下文：

```bash
supacloud db context --root . --module_file db/modules.ts --module cases
supacloud db context --root . --module_file db/modules.ts --target public.case_create
```

输出会指出 ZModel 结构源、SQL 行为源、对象对应的测试和允许的验证命令。AI
应修改维护源并新增前向 migration，不应扫描完整 schema dump、手改生成物或改写已应用 migration。

### 结构推断与操作所有权闭环

`app infer` 只从已编译的应用图推断可解释的结构事实：唯一根模块、路由参数绑定、
只有一个模块导出的注入 token 的模块导入候选、Command 缺少的显式权限。唯一根模块
属于 `safe`，模块导入和未知参数属于 `confirm`，权限、租户/RLS 和表操作所有权
属于 `never`，不会自动写入。JSON 输出同时给出 `commands` 和 `next`，Agent 可
直接进入 `context`、`verify-plan`、`check` 或数据库所有权命令。就绪级别和 Rust
边界清单见[编译器推断](compiler-inference.md)。

表操作所有权不在应用图中推断，而是声明在 `db/modules.ts` 的 `operationOwnership`：

```bash
supacloud db operation-ownership suggest --module cases   # 只读证据 + enforcement 就绪状态
supacloud db operation-ownership adopt --module cases     # 默认预览
supacloud db operation-ownership adopt --module cases --write
```

`suggest` 的 `enforcement.blocking` 会列出仍为 ambiguous/unknown 的操作；
`suggest` 的 `enforcement.ready` 为 true 时才把配置从 `ownership: "assist"`
切到 `"enforce"`，让未分类操作成为编译错误而不是兼容性 warning。`adopt` 的
`audit` 字段保存本次采纳/跳过的条目和 `sourceHash`，便于人工复核；两条命令都不访问数据库、
不修改权限策略。

## 三条黄金路径

默认 `minimal` 路径先稳定交付（不再让开发者手动拼接全套基础设施）；选择前端框架（默认 `react`，也支持 `vue` / `svelte` / `none`）后，自动串联 Vite `/api` 代理、`@supacloud/query` 无框架响应式订阅（`createProcedureQuerySubscription` / `createProcedureMutationController`）、`generated/slices.ts` 与 SupaCloud Lite Model Bridge（`POST /_supacloud/control/model-tx`），直接运行真实 PGlite + PostgreSQL RLS + `supacloud_commands` 收据/审计账本。本地 `supacloud mcp serve` 提供 16 个工具（含 `test_request_as_user` 的 `target: "lite" | "app"` 与 6 个 `app_*` 工具：`app_context`、`app_generate_slice`、`app_doctor`、`app_fix`、`app_verify`、`app_schema_diff`）。

先保证少数几条路径稳定，每条都有模板、生成器、示例、测试与部署流程：

1. **HTTP API**：控制器、路由契约与请求/响应校验。
2. **数据库事务与 Command**：持久化授权、幂等、事务与审计。
3. **Worker / Edge**：后台任务与边缘函数的明确治理边界。

不要一开始支持所有组合，也不要为每个能力新增包。

## 诊断必须可执行

`doctor` 返回稳定错误码、文件位置、原因、修复建议、完整 `fix` 数据与默认预览命令。每个 `fixPlan` 条目包含 `readiness` 和 `reason`：

- `preview`：执行器支持，且所需策略输入已明确。
- `input-required`：仍需提供权限、策略值或具体模块导入。
- `manual`：执行器尚不支持该语义修改。

`autoFixable` 仅统计可预览条目；`inputRequired` 和 `manualFixes` 分别统计其余建议。可预览不代表通过 AST 校验、获得写入授权或业务正确；不会自动推断权限或降低策略要求。

```bash
supacloud app context --format json > context.json
supacloud app doctor --format json > doctor.json
supacloud app fix --from-doctor doctor.json --fix-index 0          # 预览
supacloud app fix --from-doctor doctor.json --fix-index 0 --write  # 审查后应用
```

## 共享 Command 装配

`@supacloud/elysia` 提供可选的 `bindCompiledCommand`：模块、Command 类名、治理适配器、处理函数和结果解码器只配置一次；HTTP、Worker 和可信服务端调用逐次传入输入、Request、已验证身份与 scope。

它委托现有直接执行/预览 API，不替换路由绑定、不添加队列引擎，也不把业务策略移出所属模块。显式传入 `preview` 函数时，返回类型保证可直接调用预览；动态可选配置仍需先判断。示例见 [运行时文档](../packages/elysia/README.md#bind-a-command-once)。

同一操作不要同时使用路由 Command 绑定和内部直接绑定调用，避免重复治理。长生命周期绑定不要捕获请求级服务；输入校验、Worker 宿主身份验证仍须显式完成。内存适配器测试不证明真实数据库原子性。

## 兼容与发布

### 查询消费者的默认安全入口

对于需要 Promise 的页面 loader，使用 `@supacloud/query` 的 `fetchQueryResult`，
传入生成的 `queryOptions`、既有领域 decoder 和页面/对象生命周期 signal。
框架复用 QueryClient 的原始响应缓存，每个调用者在缓存命中时仍独立解码；
取消一个调用者不取消其他观察者，显式刷新阻止旧响应覆盖新缓存，
敏感结果可用 `cache: "none"` 绕过缓存。详见
[查询消费者契约与验收](../packages/query/README.md#imperative-reads-with-domain-contracts)。

这是一项查询执行层的减负能力，不是全链路黄金路径已经完成。业务仍定义领域 Schema、
租户/主体身份键和组件目标生命周期；不把任意 SQL 结果自动推断为可靠契约。
该入口不处理写命令、事务、后台任务终态，也不自动迁移 Example 或发布 npm 包。
消费者采用后可移除对应的请求计数、取消和逐调用者解码包装，但需保留尚未迁移的
传输、身份切换、业务解码器及写后失效策略。

上下文与修复计划增量不改变现有运行时 DI、权限、事务、队列、前端传输或部署拓扑。Command 绑定是额外的便捷入口，原有 API 保留。

CLI 在仓库开发时依赖本地 compiler，确保测试覆盖配套实现。发布时须通过现有 `sync-compiler-dependency.mjs` 将本地引用转换为已发布版本范围。本地构建通过不等于 npm 已发布或生产验收通过。

### Database 到 SVAdmin 的列元数据导出

CLI `database` 的 `export_svadmin_schema` 只导出列、主键和外键元数据，供后续的 `@svadmin/mcp` `svadmin_generateResource` 使用。它本身不生成契约或 Svelte 组件，也不能替代数据库验收。

```bash
database action="export_svadmin_schema" table="orders" format="json"
```

schema 和 table 必须是未加引号的 PostgreSQL 标识符。没有主键约束时，名为 `id` 的列会被标记为主键；没有外键约束时，以 `_id` 结尾的列会被标记为外键。

## 渐进式治理与防屎山护栏（P0–P2）

SupaCloud 应用框架的目标不是只给大项目增加仪式感，而是用一套从 Day-0 即可平滑演进的静态 AOP/DI 体系，防止 AI Vibecoding 在迭代中把小项目写成不可维护的屎山：

1. **三档渐进式治理等级（`governance: "starter" | "standard" | "enterprise"`）**
   - 小项目与原型可直接以 `app init --governance starter` 起步，自动启用轻量读路由（`simpleReads`，`effect: false`），保留跨模块边界、禁止客户端写旁路与共享 I/O 护栏；当团队/代码规模增长时，只需在 `supacloud.config.ts` 中将 `governance` 升级为 `standard` 或 `enterprise`，无需重写业务代码即可逐步开启严格门禁与数据库源码契约校验。
   - 默认仍保持 `"standard"`，既有项目不配置 `governance` 时保持原有行为不变。

2. **统一编译期门禁与内置防屎山规则（`app compile` / `app check` / `app verify`）**
   - `compileProject` 与 `checkProject` 共用同一条深层治理检查管线：不再只在部分 CLI 子命令检查架构，任何编译或检查都会统一运行切面检查、Effect 错误穷尽检查、环境契约检查、RLS 索引检查、SQL 目录对齐、架构边界规则、Slice 体积卫生检查与 Git 治理棘轮：
     - `SC4204` (`forbid-shared-business-io`)：禁止 `src/shared/`、`src/lib/`、`src/utils/` 等共享工具层直接导入数据库/网络 I/O（如 `supabase-js`、`@supacloud/db`、`node:http`、`fetch`），迫使 IO 收敛到所属 Feature 与 Adapter。
     - `SC4205` (`forbid-unowned-src-files`)：禁止 `src/` 下出现未归属到任何编译期 `@Module` 的孤儿文件（除 `shared/`、`aspects/`、`host/`、`app.module.ts` 等声明白名单外）。
     - `SC4206` (`forbid-client-write-bypass`)：禁止前端/客户端文件直接持有 `service_role` 或绕过治理写库。
     - `SC4220`–`SC4222` (`lintSliceHygiene`)：AST 级检查单文件/单方法行数预算与孤儿未引用 `@Command`，及早清理废弃 Slice。
     - `SC4230`–`SC4233` (`runGitGovernanceRatchet`)：`app verify` 与 `app doctor` 通过 Git 棘轮阻止 AI 通过降低 `governance` 等级、关闭 TypeScript `strict`、篡改已跟踪迁移文件或追加 `@ts-ignore` 来“骗过”门禁。

3. **减仪式不减安全（`DecoratedModelCommand` 与 `simpleReads`）**
   - 写路径默认生成继承自 `DecoratedModelCommand`（`@supacloud/commands`）的命令类，直接从类上的 `@Command(...)` 元数据读取 `name`、`auditEvent`、`permission`，消除重复样板字段；写路径依旧保留完整 Effect 组合、权限校验证书、幂等回放与事务审计。
   - 读路径在 `governance: "starter"` 或 `requireRouteEffects: false` 下自动开启 `simpleReads`（`@Get(..., { effect: false })` 与 `Promise` 返回），减少简单查询的 Effect 包装复杂度。

4. **编译期默认切面与显式豁免审计（`defaultAspects` + `skipAspects`）**
   - 可在 `supacloud.config.ts` 声明 `defaultAspects: { route, command, job }`，由编译器在校验文件存在性与导出签名（`SC4011`）后直接静默织入 `generated/application.ts` 最外层，零运行时代理、零反射。
   - `@supacloud/app/aspects` 内置零配置标准切面预设（`defaultTimingAspect`、`defaultStructuredLogAspect`、`defaultRateLimitAspect`、`defaultTimeoutAspect` 及 `STANDARD_DEFAULT_ASPECTS_PRESET`），小项目无需手写自定义 Aspect。
   - 个别端点/命令/任务可通过 `skipAspects: [{ name, reason }]` 显式豁免，原因不可为空（`SC4031`/`SC4032`）；所有生效切面洋葱顺序与豁免理由可通过 `supacloud app explain --aspects`、`app context` 与 PR 摘要 `supacloud app verify --changed --markdown` 查看。

## 大小项目一体化闭环与数据边界（P4–P8）

- **小项目单文件起步与平滑拆分**：在 `governance: "starter"` 下，`app init` 的默认 `health` 路由直接采用 `simpleReads`（`effect: false`），并支持 `supacloud app generate --kind slice --compact` 将命令/控制器/模块合并为单一 `<slug>.feature.ts`（契约仍独立于 `<slug>.contracts.ts` 以保留前端零运行时边界），代码膨胀时使用 `supacloud app split --target <slug>` 无损拆分为标准的 `commands.ts + module.ts`。
- **渐进式升级预检与棘轮阻断（`app upgrade --governance`）**：`assessGovernanceUpgrade` 在写入前模拟目标档位（`starter -> standard -> enterprise`）检查，输出阻断清单、可自愈项数量与待拆分 `--compact` 切片建议；通过 `supacloud app upgrade --governance <tier> --write` 一键持久化配置并重编译，同时拒绝任何降级行为（`SC4230`）。
- **Day-2 演进与自动化防线**：`supacloud app schema-diff --write` 生成增量 SQL 的同时自动同步对应 `<slug>.test.ts` 中的 `SAMPLE_DEFAULTS`；`app init` 同步生成 `.githooks/pre-commit` 与 `hooks:install` 脚本强制提交前执行 `supacloud app verify --changed`。
- **深度跨模块边界与非受控写路由拦截（`SC4207`–`SC4209`）**：
  - `SC4207` (`forbid-cross-feature-table-write`)：禁止 Feature A 的非事务模块直接修改 Feature B 拥有的 ZModel 表，跨表原子写走显式 `app generate --kind tx-command`（标记 `type:tx-command`）。
  - `SC4208` (`forbid-cross-feature-deep-import`)：禁止 Feature 间直接跨目录深层导入内部 Service/Command/Repository 实现，允许通过 `*.contracts.ts`、`@Module`、`import type`、共享层及 `type:tx-command` 事务模块协作。
  - `SC4209` (`forbid-unguarded-mutation-route`)：审计未绑定 `@Command` 的写方法 HTTP 路由（`POST`/`PUT`/`PATCH`/`DELETE`，排除 auth/webhook/search 等白名单），防止写请求绕过权限、事务、幂等与审计 AOP。
- **Autofix-First 编译器诊断自愈、PR 评分卡与 `app heal --write` 收敛**：为常见静态治理违规直接提供可执行修复载荷（`SC1005` 孤儿模块 / `SC4205` 未归属含 `@Module` 源码 -> `add_module_import`；`SC4032` 未知豁免 -> `remove_obsolete_skip_aspect`；`SC4222` 孤儿 `@Command` -> `remove_unused_command`；`SC4206` 客户端 `SUPABASE_SERVICE_ROLE_KEY` 暴露 -> `replace_client_service_role_env`；`SC4215` 含敏感/PII 字段的通配符 `.select("*")` -> `narrow_client_select_columns`；`SC4233` 新增逃生舱注释 -> `remove_escape_hatch_comment`）。`runAppHeal` 统一归一化路径并在多轮内收敛；`app verify --changed --markdown` 输出含静态 AOP 覆盖率、边界/卫生/棘轮分类与可自愈项提示的 PR 评分卡。
- **客户端-ZModel 查询与 RLS/PII 静态对齐（`SC4214`、`SC4215`）**：编译期交叉检查 `web/src` 及 `.client.ts`/`.tsx`/`.svelte`/`.vue` 中的 `.from("<table>")` 调用与 ZModel 模型：读缺少 `@@allow("read", ...)` 的表或直接在客户端 `insert`/`update`/`upsert`/`delete` Command 治理表均触发 `SC4214`；通配符或显式读取 `@password`/`@omit`/`@pii`/密钥字段触发 `SC4215` 并尽量给出精确安全列收缩方案。
- **零配置 PR 评分卡与工作区门禁流水线（P9）**：`app init` 默认生成 `.github/workflows/supacloud-governance.yml`（全量拉取 Git 历史以支持棘轮检查，运行 `supacloud app verify --changed --markdown` 并写入 `$GITHUB_STEP_SUMMARY`）；仓库自身通过 `.github/workflows/app-governance-check.yml` 接入 PR 治理测试与 `scripts/vibecoding-eval-ledger.ts` 多模型历史账本回退比对。

## 声明式 ZModel 投影（Round-2 生成物）

ZModel 仍是唯一结构源。除表、RLS 与命令契约外，编译期还会从同一份 ZModel 投影出下列确定性产物，`app init` 默认启用，既有项目通过 `supacloud.config.ts` 的 `generateFsm` / `generateHybridSearch` / `generateDevPersonas` / `generateContractSnapshot` 显式开关：

| 维护源声明 | 数据库投影 | 生成物 |
| --- | --- | --- |
| `@@meta("supacloud:transitions", "status: draft->submitted, submitted->approved\|rejected")` | 表级 `BEFORE UPDATE` 状态守卫触发器，非法跳转以 `ERRCODE 23514` 失败；不拦截 `INSERT` 初始状态 | `generated/fsm.ts`（`canTransition<Model><Field>` / `allowedNext<Model><Field>States` / `assert<Model><Field>Transition`）与 `generated/ui-catalog.ts` 的 `transitions` |
| `/// @pii.mask("email"\|"phone")`、`/// @pii.hash`、`/// @pii.nullify`、`/// @pii.redact` | `supacloud_audit_logs` 触发器写入 `old_row`/`new_row` 时用 `[REDACTED]` 覆盖对应列 | `generated/pii.ts` |
| `@@meta("supacloud:hybridSearch", "fields=title,content;dim=1536")` | `vector(dim)` 与 `tsvector GENERATED ... STORED` 列、HNSW + GIN 索引、`SECURITY INVOKER`（调用者 RLS 生效）的 RRF 检索 RPC | `generated/hybrid-search.ts`（`match<Model>Hybrid` + `formatPgVectorLiteral`） |
| 租户/角色策略 | 不做数据库投影 | `generated/dev-personas.ts`（`tenant_1` Owner/Member、`tenant_2` Outsider、`anon` Guest） |

相关约束：

- 这些投影都只做表级护栏，不替代 RLS、`@Command` 授权、事务与幂等；写路径仍必须走受治理 Command。
- 状态机与混合检索的详情见[业务状态机](business-state-machines.md)；RLS 拒绝的排查顺序仍是 Policy → Grant → Column ACL。
- pgvector 的 HNSW 索引最多支持 2000 维：超过该维度时只省略索引并输出 `-- REVIEW REQUIRED` 注释，不会让 migration 直接失败。
- `supacloud app schema-diff --write` 生成的仍是前向增量 SQL；已应用 migration 不被改写，扩展、索引与函数均按幂等语句生成。

`.supacloud/contract-snapshot.json` 记录最近一次编译的契约基线：ZModel 出现破坏性变更时 `app doctor` 报 `VIBECODING_BREAKING_SCHEMA_CHANGE`，并通过 `app fix --write`（`sync_contract_snapshot`）显式接受新基线；`src` 中的 `@Job` 缺少对应 `pgmq.create(...)` migration 时报 `VIBECODING_JOB_QUEUE_UNDECLARED`，并以 `create_job_queue_migration` 生成幂等队列初始化 SQL。两者都只警告，不自动改写业务代码。

MCP 侧同步暴露这些产物供 AI 只读消费：`supacloud://project/ai-digest`、`supacloud://project/ui-catalog`、`supacloud://project/rls-matrix`、`supacloud://project/dev-personas`（未生成时返回提示而非报错），以及 `evolve_zmodel_feature`、`diagnose_rls_denial`、`add_governed_command` 三个引导 prompt；订阅后按文件变更推送 `notifications/resources/updated`。

## 不建议做的事

- 不照搬 Angular 的 NgModule 与装饰器体系。
- 不为显得完整而增加大量包。
- 不创建包含所有运行时能力的巨型包。
- 不让 AI 依赖隐式约定或内部 API。
- 不同时维护多套 Schema、权限与迁移规则。

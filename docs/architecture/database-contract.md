# Database Contract：可替换的模型后端

- 状态：Accepted
- 日期：2026-11-09
- 范围：SupaCloud 数据访问、模型策略、Command 与存量项目迁移

## 两套命令表

不要把下面两套账本当成一张表，也不要合并它们的写入管线：

| 账本 | 位置 | 用途 |
| --- | --- | --- |
| `supacloud_commands.receipts` | `packages/management-api/src/db/sql-modules/commands-public.sql` | 租户引导命令。`workflow_run_id` 外键指向 `supacloud_workflows.runs` |
| `supacloud_commands.execution_receipts` 与 `execution_audit` | `packages/db/src/command-schema.ts` | 应用 durable Command。业务写入、回执和审计在应用事务里 |

Management API 的 bootstrap 函数 `supacloud_commands.submit` 写入第一张表。
应用 `createPostgresCommandStore` 写入第二组表。

## 决策

SupaCloud 对应用公开的稳定边界是 **Database Contract**，不是某个 ORM 或模型编译器。
Database Contract 包含模型关系、行策略、受治理的 SQL/RLS/grants/views、Postrust
契约、RPC registry/catalog，以及供 Command 使用的身份绑定读端口和事务模型端口。

当前实现后端仍是 ZModel + ZenStack。它负责模型推导、策略查询约束和生成类型；
`@supacloud/db-zenstack` 是可信 host 内部的 adapter；`@supacloud/db/zenstack` 只做兼容再导出。应用业务代码不得依赖 Prisma
client、ZenStack 通用 CRUD 或 ZenStack 生成的业务 RPC。替换该 adapter
只表示在同一套 PostgreSQL Database Contract 上更换模型/策略适配器（当前是 ZenStack）。
迁移账本仍然只有一份。这不是新增第二套写入数据库、查询语言、迁移账本或身份存储的许可。

ZenStack policy 只约束经过 model adapter 的访问，不能代替 PostgreSQL 的 RLS、grants
或 Postrust/RPC 的数据库权限。模型上的行级 `@@allow` / `@@deny` 会投影成
`authenticated` 的 PostgreSQL RLS。`supacloud-db check` 和编译器
`database-contracts --check` 要求迁移账本逐条包含这些语句；缺一条或改一句都失败，
并且 check 不写文件。这是同一条离线 source contract 检查，不是新的 doctor 目录：
checker 能跑时层是 `source`，checker 起不来时层仍是 `runtime`。它不读取在线 Catalog。

投影覆盖行级 `@@allow` / `@@deny`、显式声明了 `@relation(fields, references)` 的关系谓词（生成确定性 `EXISTS` 子查询，不猜测隐式关系），以及静态无条件字段级 `@deny("read"|"update", true)` 列级收回；storage policy 与条件字段 `@deny` 仍保留在受审查 SQL 中。宿主连接默认不设置 `request.jwt.claims`（可在需要时显式开启事务局部 `bindJwtClaims` / `jwtClaims` 绑定），所以宿主上的 `USING (true)` 仍属于宿主演进边界。只有需要跳过行级投影的模型才可显式设置 `policyRls: "deferred"`；省略该字段即要求投影与账本一致。

## `#2549` 后续落地状态（已完成离线与目录契约实现；真实宿主机验收另行上报）

[#2549](https://github.com/vibeunion/supacloud/pull/2549) 记录的后续能力已按确定性规则合入代码与契约测试：

- 关系谓词（例如 `review.ownerId`、`attachment.ownerId`）：仅当字段显式声明 `@relation(fields: [...], references: [...])` 且目标模型在同 schema 中存在时，投影为关联表限定别名的 `EXISTS (SELECT 1 FROM ...)` 子查询；隐式关系或多对多仍 fail-closed。
- 字段级 `@deny` 作为列权限：静态 `@deny("read"|"update", true)` 投影为 `REVOKE SELECT/UPDATE ("col") ... FROM role`（配合显式 `grants` 时自动做列作用域授权）。
- 可选 `forceRls`（`FORCE ROW LEVEL SECURITY`）、`grants` 投影选项，以及命令宿主（`createBunCommandDatabase(..., { jwtClaims })` / `forIdentity(..., { bindJwtClaims: true })`）事务局部 `set_config('request.jwt.claims', ..., true)`。
- 在线 catalog 证明：`reconcilePolicyRls` 与 `normalizePgPolicyExpr` 对 `pg_policy`（`pg_get_expr`）与模型投射谓词执行规范化等价证明，并检测缺失策略、`FORCE RLS` 缺失或表达式漂移。
- 已从 command starter 移除 `policyRls: "deferred"`，并在 `001`–`005` 迁移中落盘投射策略及 `003` 的 `AS RESTRICTIVE` storage/membership 护栏。

## 四类入口

| 入口 | 适用范围 | 约束 |
| --- | --- | --- |
| `model-command` | 编译器应用车道的业务写入、状态转换、幂等、审计、跨表事务 | 进入 durable Command，使用 `transaction.db` |
| `postrust-read` | 普通查询、低风险 CRUD、`@supabase/supabase-js` 及其他兼容客户端 | 使用最小数据库角色、RLS 和公开 contract |
| `governed-sql` | 不能安全重写的稳定 SQL 投影、领域函数或生成 RPC | 只能通过受审查的函数/读 contract，禁止裸 SQL；允许由代码或工具生成，但必须进入 registry/catalog |
| `legacy-rpc` | 存量 RPC 迁移桥 | 保留退出条件；新增 RPC 应进入 governed-sql，并保留来源和契约 |

数据库模块用 `operationOwnership` 为每个 schema-qualified 表操作显式指定上述入口之一
（`postrust-data-api` / `durable-command` / `governed-sql-rpc` / `legacy-rpc`）。
同一 `table + operation` 出现不同 owner 时，compiler 以
`database-operation-ownership` 拒绝；声明只复用现有模块与 Manifest，不是第二套治理管线。
可选的 `databaseGovernance.ownership: "assist"` 会根据已有 `anon` /
`authenticated` grants 输出确定性 evidence；它只把 `SELECT` grant 视为高置信度
Postrust 建议，写 grant 保持 ambiguous，不会猜测 Command。`"enforce"` 要求
ambiguous/unknown 操作补齐显式归属。
详见 [Database Governance](../database-governance.md#操作所有权operation-ownership)。

Command 只是编译器应用车道的写入边界，不是全平台唯一业务写入路径。在该车道内，
Command 决定“能否执行业务动作”，模型 policy 决定“能访问哪些记录”，RLS 和 grants
保护数据库入口，约束保证数据不变量。任何一层都不能替代另外一层。Postrust 与
`@supabase/supabase-js` 仍是普通读取和低风险 CRUD 的一等数据面。

## 迁移规则

1. 编译器应用车道上的新功能默认选择 `model-command` 或 `postrust-read`。普通读取和低风险 CRUD 继续走 Postrust 与 `@supabase/supabase-js`。
2. 需要保留 SQL 事实源或生成 RPC 时，选择 `governed-sql`，并记录函数签名、权限、事务语义、返回契约和生成来源。代码生成器可以产出 SQL、registry 或 catalog；生成方式不改变审查和数据库权限要求。
3. 存量 `legacy-rpc` 只能通过迁移台账维护，不得因为“架构纯粹”批量删除；新 RPC 不能成为无来源的孤立 capability。
4. 删除一个 legacy RPC 前，必须证明新入口的行为、权限、幂等、审计、事务回滚和跨租户隔离等价，
   并通过唯一的正向 migration 交付。
5. 应用只依赖 `@supacloud/db/model-contract` 的 port。当前模型/策略适配器仍是
   `@supacloud/db/zenstack`。以后替换它，仍落在同一套 PostgreSQL Database Contract
   和同一份迁移账本上。

`@supacloud/compiler` 的 `database-contracts` 可以同时记录 `modelSchema`、Postrust
snapshot、RPC registry、RPC catalog 和 migration order。`--check` 是离线新鲜度门禁；
发布门禁再执行模块 Catalog 对账、RLS/grants 检查和实际行为测试。

## 验收

```gherkin
Feature: Backend-neutral database contract
  Scenario: Model backend remains replaceable
    Given an application uses the model read and command ports
    When the trusted host selects a different model/policy adapter
    Then business modules require no ORM client or generated RPC changes
    And the same PostgreSQL Database Contract and its one migration ledger remain
    And no second write database, query language, or auth store is introduced

  Scenario: Direct database access remains protected
    Given a model policy allows a tenant-scoped read
    When the same table is queried through Postrust or RPC
    Then database role grants and RLS still enforce the tenant boundary

  Scenario: Row policy and Postgres RLS stay one projection
    Given a ZModel row policy the compiler can emit
    When the migration ledger omits or changes that RLS statement
    Then the existing database source contract check fails closed
    And the checker reports it at the source layer
    And ordinary reads still use Postrust and @supabase/supabase-js
    And Command remains the compiler-lane write boundary

  Scenario: Generated RPC remains traceable
    Given a new RPC capability is produced by code or a SQL generator
    When its registry or generated catalog entry is absent
    Then the project boundary check fails

  Scenario: Command remains the compiler-lane write boundary
    Given a compiler-application business write is invoked through HTTP or a worker
    When the same idempotency key is replayed
    Then one transaction produces one business change, one receipt and one audit result
    And ordinary reads and low-risk CRUD still use Postrust and @supabase/supabase-js
```

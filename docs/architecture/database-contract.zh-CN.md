# Database Contract 与双命令账本边界

[English](database-contract.md) | [简体中文](database-contract.zh-CN.md)

- 状态：Accepted
- 更新日期：2026-12-28
- 适用范围：SupaCloud 数据访问分层、模型策略投影、持久化 Command 与存量 RPC 演进

## 1. 两套物理隔离的命令账本

平台控制面的租户引导账本与应用层持久化 Command 账本分属不同子系统，严禁混用表结构或合并写入管线：

| 账本表 | 代码归属 | 职责边界 |
| --- | --- | --- |
| `supacloud_commands.receipts` | `crates/meta-db`（控制面元数据库） | 平台级租户引导与生命周期工作流回执，外键关联 `supacloud_workflows.runs` |
| `supacloud_commands.execution_receipts` 与 `execution_audit` | `packages/db/src/command-schema.ts`（租户业务数据库） | 应用层 `@Command` 持久化执行回执与业务审计，与 `transaction.db` 业务变更在同一事务内原子提交 |

## 2. 模型无关的 PostgreSQL Database Contract

SupaCloud 向业务应用暴露的长期契约是 **PostgreSQL Database Contract**，而非特定 ORM 的私有客户端。Database Contract 统一涵盖：

- 关系表结构、约束与唯一正向 SQL 迁移账本；
- 行级安全策略（`ENABLE` + `FORCE ROW LEVEL SECURITY`）、角色与列级 `GRANT` / `REVOKE`；
- Postrust REST 与只读 GraphQL 暴露面、受治理的 SQL 函数注册表（RPC registry / catalog）；
- 供 `@Command` 与服务端查询使用的身份绑定只读门面及单连接事务门面（`@supacloud/db/model-contract`）。

当前模型与策略适配器实现位于 `@supacloud/db-zenstack`（基于 ZenStack v3 ZModel + Kysely + Bun SQL），而 `@supacloud/db` 保持零 ZenStack 依赖并将运行期轻量入口（`@supacloud/db`、`/bun`、`/model-contract`）与离线 SQL 解析治理入口（按需延迟加载 `libpg-query`）严格拆分，确保所有后端打包产物均满足零 `eval` 与跨打包器可移植性。替换模型适配器仅代表在同一套 PostgreSQL Database Contract 与同一份迁移账本上更换模型层实现，绝不引入第二套写入数据库、第二套迁移执行器或独立身份存储。

## 3. ZModel 策略向 PostgreSQL RLS 的确定性投影

ZenStack 运行期策略仅保护经由模型适配器的调用，不能替代数据库层的权限与 RLS。编译器与 `supacloud-db` 将 `zenstack/schema.zmodel` 中的声明确定性投影为 PostgreSQL 权限语句，并在离线 `check` 与在线 Catalog 对账（`reconcilePolicyRls`）中双向校验：

- 行级 `@@allow` / `@@deny` 投影为多角色（`anon`、`authenticated`）InitPlan 优化的 PostgreSQL RLS 策略及 `FORCE ROW LEVEL SECURITY`；
- 显式声明 `@relation(fields: [...], references: [...])` 的同 schema 关联谓词投影为带限定别名的 `EXISTS (SELECT 1 FROM ...)` 子查询（隐式或多对多关系保持失败关闭）；
- 静态无条件字段级 `@deny("read"|"update", true)` 投影为列级 `REVOKE SELECT/UPDATE ("col")` 权限回收；
- 迁移账本遗漏或篡改任意一条投射策略时，`supacloud-db check` 与编译器 `database-contracts --check` 直接阻断构建。仅显式标注 `policyRls: "deferred"` 的手写 SQL 表可豁免自动行级投射。

## 4. 四类数据访问通道与操作所有权

| 访问通道 | 适用场景 | 安全与治理约束 |
| --- | --- | --- |
| `model-command` | 编译器应用车道的业务写入、状态流转、四态幂等、审计与跨表事务 | 必须经由 `@Command` 持久化执行器，在单连接事务内使用 `transaction.db` |
| `postrust-read`（`postrust-data-api`） | 常规查询、低风险表级 CRUD、`@supabase/supabase-js` 客户端直连 | 受最小权限数据库角色、列级 ACL 与 PostgreSQL RLS 强制保护 |
| `governed-sql`（`governed-sql-rpc`） | 复杂多表聚合投影、向量混合检索（RRF）或不可拆分的存储过程 | 必须纳入 `db/modules.ts` 与 RPC registry/catalog 对账，声明明确角色授权与返回契约，禁止拼接裸 SQL（`SC6007`/`SC6008`） |
| `legacy-rpc` | 存量项目迁移过渡期保留的历史 RPC | 必须显式登记退出边界（`SC9008` 已推动向 `registry`/`catalog` 收敛），新增函数禁止落入无主 `legacy-rpc` |

在 `db/modules.ts` 中，`operationOwnership` 为每个 `schema.table + operation` 指定唯一通道所有者；同一表操作出现冲突归属时编译器直接报错。开启 `databaseGovernance.ownership: "enforce"`（`enterprise` 治理档位默认启用）后，所有未声明归属的写操作均须显式收敛。详见[数据库治理与环境晋级手册](../database-governance.zh-CN.md)。

# 数据库治理、ZModel RLS 与环境晋级手册

[English](database-governance.md) | [简体中文](database-governance.zh-CN.md)

SupaCloud 将 PostgreSQL 行级安全策略（`ENABLE` + `FORCE ROW LEVEL SECURITY`）、角色与列级权限（`GRANT`/`REVOKE`）、RPC 函数目录、表级操作所有权以及单向前滚 SQL 迁移统一纳管为编译期静态校验产物，彻底告别零散手工脚本。

底层架构取舍与双账本边界详见 [architecture/database-contract.md](architecture/database-contract.md) 与 [architecture/zenstack-upgrade.md](architecture/zenstack-upgrade.md)。

## 1. `@supacloud/db` 子路径分层（运行期与治理期物理拆分）

`@supacloud/db` 将零 `eval` 生产运行期原语与离线 SQL AST 治理工具拆分为独立子路径，确保后端与 Edge Function 产物在 Bun、Vite 与 esbuild 下紧凑可移植，绝不把原生/WASM SQL 解析器打入线上运行包：

| 导出子路径 | 所属平面 | 内容与依赖边界 |
| --- | --- | --- |
| `@supacloud/db` / `./runtime` / `./bun` / `./bun-dialect` | 生产运行期 | `createBunSqlHost` 有界连接池生命周期、连接串边界校验、基于 Bun SQL 的 Kysely PostgreSQL 方言，以及 `supacloud_commands.execution_receipts` / `execution_audit` 持久化账本。零 ZenStack 依赖，零 `libpg-query` 加载 |
| `@supacloud/db/model-contract` | 领域类型边界 | 供业务模块注入的后端无关、身份绑定只读门面（`ModelReadClient`）与事务端口（`session.transaction`） |
| `@supacloud/db/governance` / `./sql-analysis` / `./source-contracts` | 离线构建与 CI | 按需延迟加载 `libpg-query` 执行 SQL AST 解析、`normalizePgPolicyExpr` RLS 等价性证明、外键索引检查（`SC4234`）、RPC 目录核验与 `.supacloud/db-governance.lock.json` 锁文件校验 |
| `@supacloud/db-zenstack`（重导出 `./zenstack` / `./model`） | 受信任宿主适配器 | 在经审阅的 `trustedHosts`（`src/host`）内通过 `createZenStackDatabase` 将编译期 `ZModelIR`（`zenstack/schema.zmodel`）绑定至 `createBunSqlHost` |

## 2. 编写声明式 `db/modules.ts` 与 ZModel RLS

1. **在 `zenstack/schema.zmodel` 声明数据模型与多角色策略**：
   - 行级 `@@allow` / `@@deny` 规则编译为面向 `anon`、`authenticated` 等多角色的 PostgreSQL RLS 策略，自动包裹 `(SELECT auth.uid())` InitPlan 优化并强制生成 **`FORCE ROW LEVEL SECURITY`**。
   - 静态字段级 `@deny("read" | "update", true)` 编译为列级 `REVOKE SELECT/UPDATE ("col")` 权限回收语句。
   - 复杂自定义 SQL 谓词可显式声明 `@@meta("supacloud:rls", "sql")`，在 `db/policies/<table>.sql` 中维护经 AST 等价比对的原生策略。

2. **在 `db/modules.ts` 声明表所有权与受治理 RPC 边界**：

```ts
import { defineDatabaseModule } from "@supacloud/db/governance";

export const ordersDbModule = defineDatabaseModule({
  name: "orders",
  tables: ["public.orders", "public.order_items"],
  forceRls: true,
  operationOwnership: {
    "public.orders": {
      select: "postrust-data-api",
      insert: "durable-command",
      update: "durable-command",
      delete: "durable-command",
    },
  },
  functions: ["public.match_orders_hybrid"],
});
```

3. **在 `supacloud.config.ts` 开启编译器数据库治理门禁**：

```ts
export default defineSupacloudConfig({
  governance: "enterprise",
  databaseGovernance: {
    mode: "check",
    ownership: "enforce",
  },
});
```

4. **生成并锁定数据库契约（`.supacloud/db-governance.lock.json`）**：

```bash
bun run db:generate
bun run db:check
```

## 3. CLI 审计、在线 Catalog 对账与跨环境迁移晋级

使用 `supacloud db` 获取面向 AI 的收敛上下文、离线 SQL 静态检查、在线 Catalog 对账，以及绑定摘要审批的单向迁移晋级（`本地 -> 预发 -> 生产`，全程零裸 `DATABASE_URL` 暴露）：

```bash
# 导出收敛的 AI Schema/RPC 上下文与离线 SQL 静态检查
supacloud db context --root . --module_file db/modules.ts --module orders
supacloud db lint --root . --module_file db/modules.ts
supacloud db explain --target public.orders --module_file db/modules.ts

# 针对本地 Standalone 实例在线核对 RLS、FORCE RLS 与角色授权
supacloud db module_check --lite --project_dir .
supacloud db role_check --schema public

# 远端环境迁移干跑预演与绑定审批摘要的安全执行
supacloud --env staging db plan --dir supabase/migrations
supacloud --env staging db apply --dir supabase/migrations --approved_digest <sha256-digest>
```

### 单向前滚与 Expand-Migrate-Contract 演进铁律

- 严禁修改 `supabase/migrations/` 下已执行的迁移文件，严禁手工篡改 `supabase_migrations.schema_migrations` 账本，严禁引入 `prisma migrate` 或 `zenstack db push` 等第二套迁移器。
- 破坏性 DDL（`DROP TABLE`、`DROP COLUMN`、收窄字段类型 `ALTER COLUMN TYPE`）会被 `supacloud-opsd` 识别 dollar-quote 的 SQL 词法分类器精准拦截并返回 `409 DESTRUCTIVE_MIGRATION_REQUIRES_APPROVAL`，须按 Expand-Migrate-Contract 分阶段演进并显式审批后方可放行。

## 4. 编译期查询复合索引校验（`SC4255`）与 PGlite / PostgreSQL `EXPLAIN` 退化门禁

除表级 RLS 与外键索引（`SC4101`、`SC4234`、`SC4235`）外，`@supacloud/compiler` 与 `@supacloud/db` 在编译期对 `.linq`、`.read.sql` 以及内联 `SELECT` SQL 执行两层查询性能门禁：

### 4.1 静态 B-tree 最左前缀（E-S-R / E-G-S）校验与一键 QuickFix

编译器从 Rust Oxc `.linq` IR 与 PostgreSQL SQL AST 中统一提取每个主查询表的等值谓词列（Equality）、`GROUP BY` 分组键（GroupBy）、`ORDER BY` 排序列及方向（Sort `ASC`/`DESC`）与范围/Keyset 游标谓词列（Range），对照 `zenstack/schema.zmodel` 中已声明的 `@id`、`@@unique` 与 `@@index` 验证：

1. **最左前缀覆盖**：复合索引前导列必须依次覆盖等值过滤列（任意排列）、`GROUP BY` 分组键以及 `ORDER BY` 排序列或首个范围谓词列（`Equality -> GroupBy -> Sort / Range`）；
2. **排序与 Keyset 游标方向一致性**：多列排序与 `afterCursor` / `beforeCursor` 游标分页要求索引列方向与查询方向一致（全正序/全逆序可共享双向 B-tree 扫描；`ASC + DESC` 混合方向必须具备显式匹配方向的复合索引，否则 PostgreSQL 无法消除增量外排）。

当检测到缺失复合索引时，编译器发出 **`SC4255`（`unindexed-query-predicate`）** 诊断并附带 `add_zmodel_composite_index` 语义修复载荷，无需手工查找模型位置即可原子写回 `schema.zmodel`：

```bash
# 预览并自动向对应 ZModel model 块写入推荐的 @@index([...])
bunx supacloud-compiler fix ./fix.json --dry-run
bunx supacloud-compiler fix ./fix.json --write
```

### 4.2 基于 PGlite / PostgreSQL 的 `EXPLAIN (FORMAT JSON)` 物理计划验证

静态索引匹配无法覆盖复杂连接基数偏斜或隐式函数导致索引失效的场景。在 `sql-prepare-verify` 中绑定 `createPgQueryExplainExecutor`（零外部依赖的嵌入式 `PGlite` 实例或开发库连接）后，编译器会：

1. 对参数化 SQL 执行真实 `PREPARE` 类型校验（`SC6009`–`SC6011`），并在同一会话上运行 `EXPLAIN (FORMAT JSON, GENERIC_PLAN)`（自动兼容回退至 `EXPLAIN (FORMAT JSON)`）；
2. 递归遍历物理计划树，当目标表的统计/声明行数达到高基数阈值（`estimatedTableRowsThreshold`，默认 `1,000` 行）且出现未加索引的 **`Seq Scan`** 或磁盘/外排 **`Sort`** 节点时，自动转化为带具体过滤条件、排序键与 `@@index(...)` 建议的 **`SC4255`** 告警；
3. 按 `(schemaHash, sqlHash, mode)` 将验证通过的结果与 `EXPLAIN` 诊断持久化缓存于 `.supacloud/sql-prepare-cache.json`，在 Schema 与查询未变更的增量构建中保持零重复解析开销。

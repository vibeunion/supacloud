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

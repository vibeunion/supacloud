# ZenStack v3 ZModel 与 Bun SQL 适配器架构

[English](zenstack-upgrade.md) | [简体中文](zenstack-upgrade.zh-CN.md)

状态：已落地主线架构（`@supacloud/db` + `@supacloud/db-zenstack` + `@supacloud/model-tooling`）。

日常开发工作流见[应用开发框架手册](../application-framework.zh-CN.md)与[数据库治理手册](../database-governance.zh-CN.md)。

## 1. 职责切分与包边界

模型驱动应用以 `zenstack/schema.zmodel` 作为数据结构、行级策略与全栈元数据（`@pii`、`@ui`、`supacloud:transitions`、`supacloud:approval`、`supacloud:outbox`、`supacloud:hybridSearch`）的唯一事实源：

| 层级 | 所属包 | 负责事项 | 严禁越界事项 |
| --- | --- | --- | --- |
| 运行期数据库契约与驱动 | `@supacloud/db`（`/bun`、`/model-contract`） | `createBunSqlHost` 连接池生命周期、Kysely PostgreSQL 方言桥接、持久化 Command 回执/审计表协议、零 `eval` 可移植打包 | 不依赖 ZenStack，不在运行期包入口静态加载 `libpg-query` 原生/WASM 解析器 |
| 离线 SQL 与 Catalog 治理 | `@supacloud/db`（治理子路径）与 `crates/db-governance` | 按需延迟加载 `libpg-query`、RLS 谓词规范化等价证明（`reconcilePolicyRls`）、`.supacloud/db-governance.lock.json` 锁文件校验 | 不进入线上 Edge Function 业务运行闭包 |
| ZModel / 策略运行期适配器 | `@supacloud/db-zenstack` | `createZenStackDatabase`、身份绑定只读门面 `models`、事务写入门面 `session.transaction` | 不直接暴露底层 ORM 客户端，不进入 Rust 控制面依赖树 |
| 开发期模型编译与内省 | `@supacloud/model-tooling` | `supacloud-model generate / check / pull`、ZModelIR 提取与 `.zmodel` 语言服务辅助 | 仅限 `devDependencies`，不进入生产运行镜像 |

## 2. 可信宿主绑定与五项事务原语

在可信组合根（默认 `src/host`，由 `database.sources.json` 的 `trustedHosts` 白名单门禁守护）中，`createZenStackDatabase(schema, pool, {})` 完成身份校验后通过 `forIdentity(identity)` 返回只读 `models` 与 `commandStore`。普通 `src/features/**` 业务代码严禁直接导入宿主连接池或绕过策略插件，只允许引用 `@supacloud/db/model-contract` 类型契约。

在 `@Command` 事务生命周期内，`session.transaction` 仅暴露五项受控能力，并在事务提交或回滚后立即失效：

1. **`db`**：绑定当前已验证身份的模型读写委托（闭包隔离，无法取出私有客户端或关闭策略）。
2. **`lock(keys)`**：在同一数据库连接上对去重排序后的业务键（1–16 个非空键，单键 `<= 200` 字符）加事务级咨询锁 `pg_advisory_xact_lock`，随事务结束自动释放并消除乱序死锁。
3. **`readFunction(name, args)`**：调用 schema 限定的数据库只读函数；每次调用均在 `pg_proc` 中核验函数唯一存在且 `provolatile IN ('s', 'i')`（拒绝 `VOLATILE` 函数与系统 schema），以绑定参数在同一事务连接上执行。
4. **`readFunctionByRow(name, row)`**：校验目标表唯一单列主键与行类型签名后，在当前事务与 RLS 上下文内读取单行并传入 `STABLE`/`IMMUTABLE` 行投影函数（零行或多行均失败关闭）。
5. **`callFunction(name, args, options)`**：受控写链桥接；强制核验目标函数具备 `SECURITY DEFINER`、不含 `$user` 的显式 `search_path`、当前角色 `EXECUTE` 授权及白名单 schema，与模型写入、回执和审计共享同一事务原子提交或回滚。

对于需要挂载通用只读管理资源的原生宿主，应用通过 `@supacloud/host` 结合可信身份绑定的只读 `models` 门面仅暴露显式声明 TypeBox 契约的 `GET`/`HEAD` 查询端点，不开放任何自动生成的 CRUD 写入路由。

## 3. 标准模型演进与迁移交付流

1. 修改 `zenstack/schema.zmodel`，补充明确的行级 `@@allow` / `@@deny` 策略与业务注解。
2. 生成并校验模型与数据库源码契约（将 `.zmodel`、`zenstack/generated/`、`generated/` 与 `db/` 产物一并提交）：

   ```sh
   bun run db:generate
   bun run db:check
   ```

3. 存量无模型数据库可通过控制面安全内省导出候选文件（CLI 不接触 `DATABASE_URL` 或公网数据库端口），人工审阅补齐策略后再迁入 `zenstack/schema.zmodel`：

   ```sh
   bun run db:pull -- --candidate output/database-audit/baseline.zmodel
   bun run db:plan
   bun run db:apply -- --approved_digest <reviewed-digest>
   ```

4. 所有结构与策略变更均须收敛为经审阅的正向 SQL 迁移，通过平台唯一迁移账本计划与执行；禁止在项目中使用 `prisma migrate`、`zenstack db push` 或改写已生效的历史迁移文件。

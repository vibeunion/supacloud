# ADR：GraphQL 只读暴露策略与写入边界

[English](graphql-mutation-boundary.md) | [简体中文](graphql-mutation-boundary.zh-CN.md)

- **状态**：已采纳（Accepted）
- **责任组件**：`@supacloud/compiler`、`crates/data-gateway`、`crates/control-bff`、`@supacloud/commands`

## 架构决策

SupaCloud 完整平台（Postrust Hasura GraphQL 方言）与单文件版（`crates/standalone`）对外暴露的 `/graphql/v1` 端点**默认严格只读**（`GRAPHQL_SURFACE_POLICY.readOnly = true`）：

1. **查询（Queries）**：`/graphql/v1` 在 PostgreSQL `GRANT`、RLS 策略与请求治理配额（`maxDepth`、`maxFields`、`maxComplexity`、`maxPageSize`）保护下提供关联读取、聚合（`_aggregate`）与 Relay 分页连接（`_connection`）。
2. **订阅（Subscriptions）**：实时失效通知（`table_invalidated` 广播配合 `x-supacloud-min-lsn` 只读 GraphQL/REST 回源）、Shapes、在线状态与广播统一走 `/realtime/v1/*`。`data-gateway` 与 `standalone` 网关层直接以 HTTP `400`（`GRAPHQL_SUBSCRIPTION_USE_REALTIME`）拦截发往 `/graphql/v1*` 的 `Upgrade: websocket` 升级请求。
3. **变更写入（Mutations）**：业务写操作归属两条受治理通道：
   - **`@supacloud/commands`**（编译器应用车道）：承载需要幂等回执（`supacloud_commands.execution_receipts`）、事务一致性与审计轨迹（`supacloud_commands.execution_audit`）的领域状态变更；
   - **Postrust `/rest/v1`**（及 `@supabase/supabase-js`）：承载受角色契约与 PostgreSQL RLS 保护的常规低风险 CRUD。

当开启 GraphQL 治理（`config.graphql_governance.enabled = true`）时，发往 `POST /graphql/v1` 的任何 Mutation 文档均会在进入 Postrust 前被 `data-gateway` 以 HTTP `400`（错误码 `GRAPHQL_MUTATION_DISABLED`）直接拦截；`GET`/`HEAD` Mutation 请求返回 `GRAPHQL_GET_MUTATION_DENIED`。

## 为何默认禁用自动生成的 GraphQL 表级 Mutation

- **单一持久化写账本**：暴露自动生成的表级 GraphQL Mutation 会制造绕过 `@Command` 权限核验、乐观锁、事务性 Outbox 与审计日志的无回执旁路写通道。
- **显式领域不变量**：业务状态机流转、幂等重放与跨表不变量应收敛在受治理的 `@Command` 处理器或经审阅的 SQL RPC 中，而非通用表级 CRUD GraphQL Mutation。

## 受治理的显式白名单例外

针对确需有界 GraphQL Mutation 的存量迁移场景：

- 管理员必须同时显式开启 `graphql_governance.enabled = true` 与 `graphql_governance.allowMutations = true`。
- 开启 `allowMutations: true` 时必须配置 `persistedOnly: true` 或非空 `operations` 操作名白名单，否则请求以 `GRAPHQL_MUTATION_GOVERNANCE_REQUIRED` 失败关闭。
- 白名单放行的操作仍严格受当前已验签 JWT 角色（`anon`、`authenticated`、`service_role`）的 PostgreSQL `GRANT` 与 RLS 策略约束。

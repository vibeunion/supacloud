# Postrust v3.5.0 运行时锁定、补丁集与生命周期

[English](postrust-v3.5.0-adoption.md) | [简体中文](postrust-v3.5.0-adoption.zh-CN.md)

SupaCloud 使用从源码确定性构建的 **Postrust `v3.5.0`** 二进制（由 `scripts/lib/postrust_pin.sh` 与 `scripts/build_supacloud_postrust.sh` 统一锁定）为每个项目提供兼容 PostgREST 的 REST（`/rest/v1`）与只读 Hasura 方言 GraphQL（`/graphql/v1`）服务，不将上游预构建容器镜像直接作为生产输入。

## 1. 经审计的补丁集（`docs/patches/`）

`scripts/build_supacloud_postrust.sh` 与 `docker/self-host/postrust/Dockerfile` 在上游 `v3.5.0` 源码之上确定性应用以下四项受审补丁：

| 补丁文件 | 作用说明 |
| --- | --- |
| `docs/patches/postrust-v3.5.0-null-rpc-plus-query.patch` | 保持 JSON `null` RPC 参数语义与 URL 查询串 `+` 解码行为同 `@supabase/postgrest-js` 完全一致 |
| `docs/patches/postrust-v3.5.0-graphql-type-names.patch` | 在多 Schema 租户目录下稳定生成的 GraphQL 类型命名，避免跨 Schema 名称漂移 |
| `docs/patches/postrust-v3.5.0-sqlx-0.9.1.patch` | 对齐 `sqlx 0.9.1` 连接池生命周期与空闲回收边界，防止多租户宿主机耗尽 PostgreSQL `max_connections` |
| `docs/patches/postrust-v3.5.0-temporary-fixes.patch` | 经 `.github/workflows/postrust-temporary-fixes.yml` 持续校验的合并临时修复层 |

## 2. 每项目进程隔离与组件生命周期

每个项目在确定性的本机回环端口（`>= 3100`）上运行独立的 `supacloud-postrust@<ref>.service` systemd 单元：

- 仅以 `authenticator_<ref>` 角色连接对应的 `supa_<ref>` 数据库（受 Pigsty HBA `db: samerole` 配对规则强制约束），并在验签项目 JWT（或 SupAuth 统一认证源 JWKS）后通过 `SET LOCAL ROLE` 切换至 `anon`、`authenticated` 或 `service_role`。
- 组件期望状态（`active` 与 `paused`）按项目独立持久化并与 GoTrue 解耦对账，确保 REST 维护或 Schema 重载绝不中断活跃的 Auth 登录会话。
- `supacloud-opsd`（内置 `postrust_watchdog`）持续监控单元健康度与进程世代标记（经 `crates/fs-authority` 写入 `<ref>_postrust.current`）。

## 3. 三级 Schema 重载门禁

在每次 `supacloud-opsd` Release Saga 执行期间（`postrust_schema_synced` 阶段），在 Postrust 完整反映新应用的 SQL 迁移之前，新的 Edge Functions 与 Pages 前端版本均禁止提前激活：

1. **第一级（`NOTIFY` 通知）**：发送 `SELECT pg_notify('pgrst', 'reload schema')`，并轮询 Postrust OpenAPI 根文档直至匹配预期的表与 RPC Schema 指纹。
2. **第二级（`SIGUSR1` 信号）**：比对 `/proc/<pid>/stat` 进程 `starttime` 时钟滴答与 `<ref>_postrust.current`，当 `NOTIFY` 监听滞后时精准投递 `SIGUSR1` 触发重载。
3. **第三级（受控单元重启）**：重启 `supacloud-postrust@<ref>.service` 并确认 `/ready` 探针与 OpenAPI 指纹收敛后，方可推进后续 CAS 版本指针。

关于只读 GraphQL 查询复杂度预算及写变更阻断策略（`GRAPHQL_MUTATION_DISABLED`），详见[只读 GraphQL 数据目录与写入边界](architecture/graphql-mutation-boundary.zh-CN.md)。

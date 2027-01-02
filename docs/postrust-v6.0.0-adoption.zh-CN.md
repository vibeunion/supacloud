# Postrust v6.0.0 运行时锁定、补丁收敛与生命周期

[English](postrust-v6.0.0-adoption.md) | [简体中文](postrust-v6.0.0-adoption.zh-CN.md)

SupaCloud 使用从源码确定性构建的 **Postrust `v6.0.0`** 二进制（由 `scripts/lib/postrust_pin.sh`、`scripts/build_supacloud_postrust.sh` 与 `scripts/build_postrust_temporary_fixes.sh` 统一锁定）为每个项目提供兼容 PostgREST 的 REST（`/rest/v1`）与只读 Hasura 方言 GraphQL（`/graphql/v1`）服务；上游未打补丁的官方容器镜像（`docker.io/postrust/postrust:v6.0.0`）被安装器显式拒止，绝不作为生产输入。

## 1. 补丁集审计与上游收敛（`docs/patches/`）

从 `v5.1.0` 升级至 `v6.0.0` 后，源码构建路径（`POSTRUST_VERSION=v6.0.0`）与预编译层路径（`v6.0.0+supacloud.2`）继续统一收敛为**单一受审补丁**；此前所有兼容性补丁保持退役，相关能力已由上游 `v4.0.0`–`v6.0.0` 原生提供：

| 补丁文件 | `v6.0.0` 状态 | 处置结论与技术原因 |
| --- | --- | --- |
| `docs/patches/postrust-v6.0.0-graphql-type-names.patch` | **保留启用（必需）** | 同时包含上游 `postrust/postrust#135`（实时订阅 `NOTIFY` 仅发送 `operation`/`table`/`schema` 变更信号，避免宽行触发 PostgreSQL 8000 字节 `payload string too long` 导致写入事务回滚）与跨 Schema PostgreSQL 复合类型、域类型及自定义 GraphQL 标量/对象名的标识符消毒（`graphql_type_name`）及 `pg_type__` 前缀防撞保护，防止 `app.fa_cases`、`public.users` 等多 Schema 目录导致 `async-graphql` 构建失败或覆盖表对象类型；同时保证标量描述不依赖字段遍历顺序：仅被消毒改写的名称保留原始 PostgreSQL 类型，数组拼写（`_uuid`/`uuid[]`）归约到叶子类型（`uuid`） |
| `docs/patches/postrust-v5.1.0-graphql-type-names.patch` | **退役（被替换）** | 作为回滚制品保留；源码构建与锁定基线现统一指向 `v6.0.0` 超集补丁 |
| `docs/patches/postrust-v3.5.0-null-rpc-plus-query.patch` | **退役（上游已合入）** | JSON `null` RPC 参数保留 SQL `NULL`（`SqlParam::Null`）及 URL 查询串 `+` 空格解码行为已在 `v4.0.0+` 原生合入 |
| `docs/patches/postrust-v3.5.0-sqlx-0.9.1.patch` | **退役（上游已合入）** | 上游 `v6.0.0` 的 `Cargo.lock` 已原生锁定 `sqlx` `0.9.1` |
| `docs/patches/postrust-v3.5.0-temporary-fixes.patch` | **退役（统一收敛）** | `build_supacloud_postrust.sh` 与 `build_postrust_temporary_fixes.sh` 现统一应用单一 `postrust-v6.0.0-graphql-type-names.patch` |

## 2. 运行时兼容与 OpenAPI 根文档门禁（`PGRST_OPENAPI_ROOT`）

自 Postrust `5.0.0+` 起，即便启用了 `PGRST_COMPAT_MODE=true`，`PGRST_OPENAPI_ROOT` 默认仍为 `false`（访问 `GET /` 仅返回简短服务标识，不再输出 Swagger 2.0 OpenAPI Schema）。

- **内网回环按需开启**：`scripts/lib/postrust_launcher.sh`（除非配置了 `openapi-mode = "disabled"` 或显式覆盖 `openapi-root`）、`crates/standalone/src/rest_plane.rs` 以及 Compose/Quadlet 编排统一导出 `PGRST_OPENAPI_ROOT=true` 与 `PGRST_COMPAT_MODE=true`，确保 `supacloud-opsd` Release Saga 的 OpenAPI Schema 收敛校验、Studio Table Editor / API 文档以及 `service_role` 元数据内省继续获取完整的 Swagger 2.0 `paths` 与 `definitions`。
- **公网边界默认拒止**：外部 `anon` 与 `authenticated` 角色对 `/rest/v1` 或 `/rest/v1/` 根路径的请求仍由数据面网关（`crates/dataplane-core/src/postrust_guard.rs` 中的 `should_reject_anon_openapi_root`、`supacloud-data-gateway`、`supacloud-edge-gateway` 与 `supacloud-standalone`）统一拦截并返回 `403 OPENAPI_SCHEMA_FORBIDDEN`。

## 3. 每项目进程隔离与三级 Schema 重载门禁

每个项目在确定性的本机回环端口（`>= 3100`）上运行独立的 `supacloud-postrust@<ref>.service` systemd 单元：

- 仅以 `authenticator_<ref>` 角色连接对应的 `supa_<ref>` 数据库（受 Pigsty HBA `db: samerole` 配对规则强制约束），并在验签项目 JWT（或 SupAuth 统一认证源 JWKS）后通过 `SET LOCAL ROLE` 切换至 `anon`、`authenticated` 或 `service_role`。
- 组件期望状态（`active` 与 `paused`）按项目独立持久化并与 FerrisKey 认证服务解耦对账，确保 REST 维护或 Schema 重载绝不中断活跃的 Auth 登录会话。
- **实时订阅的直连 PostgreSQL URI**：Postrust GraphQL 订阅依赖会话绑定的 `LISTEN/NOTIFY` 连接；事务池（`PG_PORT=6432`）会静默丢弃通知直到周期刷新。因此 SupaCloud 在池化 DSN 与直连地址不同时，使用 `PG_DIRECT_HOST` / `PG_DIRECT_PORT`（默认 `PG_HOST` / `5432`）渲染 `db-direct-uri` / `PGRST_DB_DIRECT_URI`。
- 在每次 `supacloud-opsd` Release Saga 执行期间（`postrust_schema_synced` 阶段），在 Postrust 通过以下三级递进门禁完成 SQL 迁移收敛前，新的 Edge Functions 与 Pages 前端版本均禁止提前激活：
  1. **第一级（`NOTIFY` 通知）**：发送 `SELECT pg_notify('pgrst', 'reload schema')`，并轮询 Postrust OpenAPI 根文档直至匹配预期的表与 RPC Schema 指纹。
  2. **第二级（`SIGUSR1` 信号）**：比对 `/proc/<pid>/stat` 进程 `starttime` 时钟滴答与 `<ref>_postrust.current`，当 `NOTIFY` 监听滞后时精准投递 `SIGUSR1` 触发重载。
  3. **第三级（受控单元重启）**：重启 `supacloud-postrust@<ref>.service` 并确认 `/ready` 探针与 OpenAPI 指纹收敛后，方可推进后续 CAS 版本指针。

## 4. Postrust 6.0 REST 兼容性说明

Postrust `6.0.0` 是 HTTP API 主版本更新：部分此前被应答的 REST 请求现在会按 PostgREST 语义被拒绝或返回不同结果。

- **写入必须使用受支持的 Body Media Type**：`text/plain`、`text/xml`、`application/octet-stream` 请求体返回 `400 PGRST102`；客户端必须发送 `application/json`。兼容模式下写入和函数 `POST` 遇到未知 `Content-Type` 同样返回 `400 PGRST102`。
- **`GET /rpc/<fn>` 参数**：JSON 请求体不再提供函数参数；参数必须放在查询串中。
- **返回标量值的函数**（`RETURNS int`、`SETOF text` 等）按以函数名命名的单列表读取：`select`、过滤与 `order` 必须使用该名称，`limit`/`offset`/`Range` 生效，且受 `PGRST_DB_MAX_ROWS` 截断。
- **兼容模式 JSON 格式**改为 PostgreSQL 原生输出：按 `select` 列顺序、PostgreSQL 空白与数值/时间格式、按会话时区输出 `timestamptz`、`NaN`/无穷大按文本输出；重复的 `select`、`columns`、`on_conflict` 参数取第一个值。
- **带引号名称与函数设置**：`order`、JSON 路径、过滤条件与 `or`/`and` 支持带引号名称；函数自身的 `statement_timeout` / `SET` 设置对 REST 调用生效。

关于只读 GraphQL 查询复杂度预算及写变更阻断策略（`GRAPHQL_MUTATION_DISABLED`），详见[只读 GraphQL 数据目录与写入边界](architecture/graphql-mutation-boundary.zh-CN.md)。

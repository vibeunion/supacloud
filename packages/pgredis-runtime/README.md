# SupaCloud pgredis-runtime

`pgredis-runtime` 是 SupaCloud 的私有缓存数据面。它按项目加载独立 PostgreSQL
连接池，并只向 Edge Runtime 暴露经过内部认证的 KV/TTL API。

上游 pgredis 实现位于 `git@github.com:vibeunion/postgresx.git` 的
`packages/pgredis`；当前发布包名仍为 `@postgresx/noredis`。需要检查或同步上游时使用
SSH remote，不使用 HTTPS remote。

pgredis 不要求 `pg_cron`、`pg_stat_statements` 或 `pg_ivm` 才能启动。它只使用
PostgreSQL 核心事务、JSONB、UNLOGGED 表和 LISTEN/NOTIFY；这些扩展分别用于观测、
定时维护和物化视图增量维护，属于推荐或可选能力。

边界：

- Edge Worker 只持有请求级 HTTP binding，不创建 PostgreSQL 连接或 L1。
- v1 只提供 `get`、`set`、`delete`、`ttl`、原子 `getset`、原子
  `getdel`，以及批量 `mget`/`mset`；不提供队列、限流或 Redis 协议。
- 批量操作只消耗一次 HTTP 往返：`mget` 为单条 SQL，`mset` 为单个事务；单次请求的键
  数量由 `PGREDIS_RUNTIME_MAX_KEYS_PER_REQUEST` 限制（默认 100）。
- 跨实例失效由可插拔的 `InvalidationTransport` 抽象；单实例部署可用
  `PGREDIS_RUNTIME_SINGLE_INSTANCE=true` 关闭 `pg_notify` 发布与 LISTEN 监听，仅保留
  本地 L1 清理。
- 每租户连接池按需开连接；进程级 `PGREDIS_RUNTIME_MAX_TOTAL_CONNECTIONS` 预算封顶同时
  持有的数据库操作/事务，避免多租户突发压垮数据库。
- Management API 可通过独立内部令牌访问有界管理接口，提供平台/项目状态、
  精确键操作，以及必须匹配项目 Ref 的命名空间清空。Web Console 不直连本服务。
- PGMQ 仍是 SupaCloud 唯一队列实现，Pingap 仍负责网关限流。
- 当前使用上游 `@postgresx/noredis` 的 `PgKvCache`，包括其 TTL 清理、L1 失效、读合并
  （singleflight）和可选负缓存/字节预算实现。L1 仅存在于每租户 runtime client，并通过
  PostgreSQL `LISTEN/NOTIFY` 跨实例失效；监听不健康时清空并暂停 L1，重连确认后再恢复。
  L1 计数与状态由 `PgKvCache.stats()`（上游 0.11.0）暴露，并汇总到
  `/internal/v1/admin/metrics`。
- `set`、`delete`、`getset`、`getdel` 的数据变更与失效通知在同一事务中提交；
  `getset` 使用可重试的 `SERIALIZABLE` 事务，避免交换结果与通知分离。
- 缓存表为 `UNLOGGED`，只适合可重建缓存，不承担持久业务事实。

每个租户由 Management API 生成只供本服务读取的
`/etc/supabase/pgredis-tenants/<ref>_pgredis.env`，其中数据库角色必须是
`role_<ref>`。该凭据目录不挂载到 Edge Runtime，服务也不接受调用方传入数据库 URL。

Edge 父进程持有内部签名密钥，并为每个函数请求签发短时 capability。Worker
只得到请求作用域 capability；请求结束后，未注册的 detached Promise 无法继续使用
binding，避免模块缓存或异步任务继承下一租户上下文。

## 内部接口

- `POST /internal/v1/cache`：Edge Runtime 使用请求级 capability 调用。
- `GET /internal/v1/admin/status`：返回活跃租户、租户容量、每租户连接数与 L1 配置。
- `GET /internal/v1/admin/projects/:ref/status`：返回项目是否配置、是否活跃、租约与最后使用时间。
- `POST /internal/v1/admin/cache`：Management API 使用内部令牌代理精确键操作；`flush` 必须同时提交匹配的 `confirmProjectRef`。
- `GET /internal/v1/admin/metrics`：返回 Prometheus 文本格式的缓存数据面指标。

管理接口只监听私有网络，不通过 Pingap 路由，也不返回租户数据库 URL、凭据或配置指纹。
完整操作说明见 [`../../docs/pgredis-runtime.md`](../../docs/pgredis-runtime.md)。

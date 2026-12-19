# pgredis Runtime (Consolidated into Rust `supacloud-data-gateway`)

SupaCloud 的 PostgreSQL 缓存、应用级配额限流与分布式租约锁数据面已统一收敛至单轨原生 Rust `supacloud-data-gateway`（默认内部端口 `:9112`），旧版独立 Bun `packages/pgredis-runtime` 二进制与容器已正式退役。它按项目维护隔离的 PostgreSQL 连接池和有界 L1，本身不承担队列、网关级 IP 限流或持久业务数据。

上游 pgredis 仓库：`git@github.com:vibeunion/postgresx.git`，对应目录为
`packages/pgredis`。发布包名暂为 `@postgresx/noredis`；同步上游代码时应使用 SSH 地址。

## PostgreSQL 扩展边界

pgredis 的 KV 路径只依赖 PostgreSQL 核心能力：事务、JSONB、`UNLOGGED` 表和
`LISTEN/NOTIFY`。因此以下扩展都不是 pgredis 的启动硬依赖：

- `pg_stat_statements`：推荐，用于定位真正需要缓存或优化的 SQL；
- `pg_cron`：推荐，用于项目级物化视图刷新或其他数据库维护任务；
- `pg_ivm`：可选，仅适用于需要增量维护的物化视图，不参与 KV 读写。

pgredis-runtime 默认每 60 秒调用上游 `PgKvCache.cleanupExpired()`，每批最多 500 行；
因此没有 `pg_cron` 时缓存表仍能正常回收。可以用 `PGREDIS_RUNTIME_CLEANUP_INTERVAL_MS`
和 `PGREDIS_RUNTIME_CLEANUP_BATCH_SIZE` 调整清理节奏。健康和管理状态会公开这组扩展策略，
但不会因为推荐扩展缺失而拒绝启动。

## 架构边界

```text
Edge Worker
  -> Edge Runtime 请求级 binding + 短时 capability
  -> pgredis-runtime 私有 Edge API

Web Console
  -> Management API 会话 / 项目授权
  -> Management API 私有服务令牌
  -> pgredis-runtime 管理 API
```

- `pgredis-runtime` 不通过 Pingap 暴露，也不映射宿主机端口。
- Web Console 只调用 Management API；浏览器不会接触内部令牌、数据库 URL 或端口 `9010`。
- 跨租户复用的 Worker 模块只持有稳定 facade，不持有 PostgreSQL 连接、租户客户端或 L1。
- 租户凭据只存在于 runtime 专属目录
  `/etc/supabase/pgredis-tenants/<ref>_pgredis.env`，并要求数据库角色匹配
  `role_<ref>`。
- PGMQ 继续作为唯一队列实现；Pingap 继续负责网关级 DDoS / IP 粗粒度限流，而应用身份级限流配额原语由 `pgredis-runtime` 限流面承担。

## 数据语义

Edge 和控制面均只提供已知键操作：

- `get`
- `set`，可选 `ttlMs` / 外部 API 的 `ttl_ms`
- `delete`
- `ttl`
- 原子 `getset`
- 原子 `getdel`
- 批量 `mget` / `mset`

不提供 `KEYS`、`SCAN`、键前缀枚举或 Redis 协议。缓存表使用 `UNLOGGED`，数据必须可重建，
不能作为持久业务事实。

批量操作只消耗一次 HTTP 往返：`mget` 用一条 SQL 读取整批键，`mset` 在单个 PostgreSQL
事务内写入整批键并由上游 `PgKvCache.mset` 统一发布失效通知。往返次数与延迟不随键数量线性
增长。`mset` 可携带一个作用于整批的 `ttlMs`；提交成功后逐键清理本实例 L1，其他实例由
`LISTEN/NOTIFY` 失效。单次请求的键数量默认上限为 100，可用
`PGREDIS_RUNTIME_MAX_KEYS_PER_REQUEST` 调整（外部 schema 的硬上限为 512）。

跨实例失效通过可插拔的 `InvalidationTransport` 抽象：默认实现使用共享 PostgreSQL
NOTIFY 频道发布与监听。单实例部署可设置 `PGREDIS_RUNTIME_SINGLE_INSTANCE=true`，切换到
本地传输：写路径不再发送 `pg_notify`，也不启动 LISTEN 监听，只保留提交后的本地 L1 清理。
这不是语义变更——单实例本就不需要跨实例广播——但能省掉每次写的一次 `pg_notify`。

所有写操作与失效通知在同一 PostgreSQL 事务中提交。项目命名空间清空通过
`clearNamespace()` 在同一事务内删除数据并发送 `clearNamespace` 通知；本实例 L1 仅在事务
提交成功后清空，其他实例由 `LISTEN/NOTIFY` 失效。事务失败时不会提前清空 L1 或广播已提交
失效。

## Management API

平台管理员可读取：

```http
GET /v1/cache
```

返回服务状态、活跃租户数量、租户容量、每租户连接数、L1 配置和活跃租户摘要。响应不包含
数据库凭据或连接字符串。

项目 owner/admin 可读取和操作：

```http
GET  /v1/projects/:ref/cache
POST /v1/projects/:ref/cache/operations
POST /v1/projects/:ref/cache/flush
```

精确键操作示例：

```json
{
  "op": "set",
  "key": "session:user:42",
  "value": { "role": "editor" },
  "ttl_ms": 60000
}
```

清空操作必须把路由中的项目 Ref 作为确认值再次提交：

```json
{
  "confirmation": "project-ref"
}
```

Management API 会重新构造内部请求，调用方无法通过 body 覆盖路由项目 Ref。委托访问沿用
`operations.read` 和 `operations.manage` 能力；平台状态要求平台管理员权限。

## Web Console

- `/project/:ref/cache`：查看项目配置/活跃状态，执行精确键操作，并通过输入项目 Ref 和浏览器
  二次确认清空项目缓存。
- `/platform/cache`：查看数据面健康、活跃租户容量、每租户连接数、L1 参数和活跃租户摘要。

面板不提供键扫描、数据库凭据显示、runtime 重启、队列操作或第二套限流配置。

## 配置

Management API：

```dotenv
PGREDIS_RUNTIME_INTERNAL_URL=http://127.0.0.1:9112
PGREDIS_RUNTIME_INTERNAL_TOKEN=<at-least-32-bytes>
PGREDIS_RUNTIME_INTERNAL_TIMEOUT_MS=5000
```

Runtime：

```dotenv
PGREDIS_RUNTIME_INTERNAL_TOKEN=<same-internal-token>
PGREDIS_RUNTIME_CONNECTIONS_PER_TENANT=2
PGREDIS_RUNTIME_MAX_TOTAL_CONNECTIONS=256
PGREDIS_RUNTIME_L1_MAX_ENTRIES=1000
PGREDIS_RUNTIME_L1_TTL_MS=30000
PGREDIS_RUNTIME_L1_NEGATIVE_TTL_MS=0
PGREDIS_RUNTIME_L1_MAX_BYTES=0
PGREDIS_RUNTIME_L1_MAX_ENTRY_BYTES=0
PGREDIS_RUNTIME_CLEANUP_INTERVAL_MS=60000
PGREDIS_RUNTIME_CLEANUP_BATCH_SIZE=500
PGREDIS_RUNTIME_MAX_KEYS_PER_REQUEST=100
PGREDIS_RUNTIME_SINGLE_INSTANCE=false
```

Docker 与 Podman 部署中，Management API、Edge Runtime 与 `data-gateway` 共享私有 `edge-pgredis` 网络；只有 `data-gateway` 额外加入数据库私网。systemd 安装由 `install.sh` 生成并同步同一内部令牌，统一由 Rust `supacloud-data-gateway` 监听 `127.0.0.1:9112`（可通过 `DATA_GATEWAY_PORT` 覆盖）。

## 连接与并发

每个租户一个 Bun SQL 连接池，`PGREDIS_RUNTIME_CONNECTIONS_PER_TENANT` 是该租户的突发上限；
Bun 按需开连接，空闲租户通常只占一条。为了避免“多租户 × 每租户上限”在突发时压垮数据库，
runtime 还有一个**进程级数据库操作预算**：

- `PGREDIS_RUNTIME_MAX_TOTAL_CONNECTIONS`（默认 `MAX_TENANTS × CONNECTIONS_PER_TENANT`，默认
  256）限制同时持有的租户数据库操作/事务数量。一个事务或一条语句占一个配额，等到可用才执行。
- 因事务回调直接使用底层事务句柄，配额不会递归获取，不会自锁。
- 因此可以“上调每租户上限（弹性突发）+ 收紧全局预算（保护数据库）”；不改预算时行为与过去
  一致（默认预算等于理论最大值）。

## L1 调优

每个租户一个进程内 L1（上游 `PgKvCache`），默认按 `PGREDIS_RUNTIME_L1_MAX_ENTRIES`（1000）
条目淘汰，`PGREDIS_RUNTIME_L1_TTL_MS`（30000）为本地 TTL：

- `PGREDIS_RUNTIME_L1_NEGATIVE_TTL_MS`（0 关闭）：把 L2 缺失缓存一小段时间（建议 250ms），
  降低对不存在键的重复回源；`set` 和删除通知会立即清除。
- `PGREDIS_RUNTIME_L1_MAX_BYTES`（0 关闭）：超过近似字节上限时按 LRU 淘汰，防止少量大值
  占用超出条目数预期的内存。
- `PGREDIS_RUNTIME_L1_MAX_ENTRY_BYTES`（0 关闭）：拒绝缓存超过该大小的单值。

并发读同一键会合并为一次数据库查询（上游 singleflight，默认开启）。失效监听不健康
（`close`/`error`/重连中）时，L1 会清空并暂停，直到确认重新 `LISTEN`，避免在通知断档
期间返回陈旧值；对应 `l1_paused_tenants` 指标。

## 可观测性

`GET /internal/v1/admin/metrics`（需内部令牌）返回 Prometheus 文本格式（`text/plain;
version=0.0.4`），进程内累计，重启后清零：

- `supacloud_pgredis_cache_operations_total{op,outcome}`：按操作与结果的计数
- `supacloud_pgredis_cache_operation_duration_ms`：按 `op` 的耗时直方图（桶 + sum + count）
- `supacloud_pgredis_invalidation_publishes_total{op}`：跨实例失效发布次数
- `supacloud_pgredis_transaction_retries_total`：序列化失败后的重试次数
- `supacloud_pgredis_transaction_retry_exhausted_total`：重试耗尽的次数
- `supacloud_pgredis_cross_instance_invalidation`：是否启用跨实例失效（1/0）
- `supacloud_pgredis_active_tenants` / `supacloud_pgredis_tenant_capacity` / `supacloud_pgredis_l1_max_entries`
- `supacloud_pgredis_l1_hits` / `supacloud_pgredis_l1_misses` / `supacloud_pgredis_l1_hit_ratio`
- `supacloud_pgredis_l1_negative_hits`：由负缓存直接命中的读（无回源）
- `supacloud_pgredis_l1_inflight_reads` / `supacloud_pgredis_l1_coalesced_reads`：读合并（singleflight）
  进行中与合并次数
- `supacloud_pgredis_l1_bytes`：当前持有的租户 L1 近似字节数
- `supacloud_pgredis_l1_paused_tenants`：因失效监听不健康而暂停 L1 的租户数
- `supacloud_pgredis_database_operations_in_flight` / `supacloud_pgredis_database_operation_limit`
  （后者为 0 表示未设置显式预算）

L1 指标来自上游 `PgKvCache.stats()`（`@postgresx/noredis@0.8.0` 起提供 `l1Hits`/`l1Misses`，
`0.8.1` 起提供 `l1Paused`，`0.9.0` 起提供 `inflightReads`/`coalescedReads`，`0.10.0` 起提供
`l1NegativeHits`，`0.11.0` 起提供 `l1Bytes`/`l1MaxBytes`），按当前持有的租户缓存汇总。租户 cache
被淘汰/重建时其计数会重置，因此这些值是 gauge 而非单调 counter；`hit_ratio` 在无读时为 0，且
只统计正向命中（负缓存命中单独计入 `l1_negative_hits`）。

## 故障与回滚

- Management API 未配置足够长度的内部令牌时会 fail closed，返回
  `PGREDIS_RUNTIME_NOT_CONFIGURED`。
- runtime 不可达或超时时，控制面返回受控的 `502`、`503` 或 `504`，不会透传内部认证细节。
- 项目未生成租户缓存配置时，状态接口显示未配置，键操作返回
  `PGREDIS_PROJECT_NOT_CONFIGURED`。
- 回滚面板和 Management API 代理不会影响 Edge 数据面；回滚 runtime 前应保持
  `@postgresx/noredis@0.6.1` 的 L1 失效和原子交换修复，避免恢复到已知阻塞版本。

## 应用身份级限流 / 配额原语边界

`pgredis-runtime` 不承担网关级 / DDoS 粗粒度 IP 限流（该职责继续由 Pingap 处理），
也不向浏览器直接开放。当 Edge Functions 或应用后端需要按 `user_id`、`phone`、
`api_key` 或租户配额执行原子限流时，可通过独立作用域的限流端点接入：

- **Capability 作用域**：`scope: "cache" | "ratelimit" | "all"`；Edge Runtime 默认签发
  `scope: "all"` 短时 capability，并通过全局 `SupaCloud.ratelimit` / `SupaCloud.captcha`
  只读绑定暴露。
- **内部端点**：`POST /internal/v1/ratelimit`（Edge capability）与
  `POST /internal/v1/admin/ratelimit`（控制面令牌），支持 `counter`（原子计数）、
  `fixed_window`、`sliding_window` 与 `token_bucket`。
- **持久表策略**：限流表由 `@postgresx/noredis` 创建并显式开启 `unlogged: false`，保证
  配额状态崩溃可恢复，不与 `UNLOGGED` KV 缓存混用；控制面 `/status` 仍固定汇报
  `capabilities.rateLimit: false`（表示不替代 Pingap 网关限流），并额外汇报
  `capabilities.appRateLimitPrimitives: true`。

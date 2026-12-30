# 私有缓存与限流数据面（`pgredis`）参考手册

[English](pgredis-runtime.md) | [简体中文](pgredis-runtime.zh-CN.md)

`pgredis` 是直接内聚于 **`crates/data-gateway`（`supacloud-data-gateway`，`127.0.0.1:9112`）** 的多租户缓存、原子计数器与限流数据面。它在无需额外部署独立 Redis 集群、且不向 Edge Function Worker 暴露任何数据库凭据的前提下，提供亚毫秒级零拷贝 L1 内存读取与事务一致的 PostgreSQL `LISTEN/NOTIFY` 跨实例失效同步。

## 1. 内部 HTTP 接口与隔离契约

Pingap 绝不将外部公网流量路由至 `/internal/v1/*`；仅宿主机本地受信任运行时（`edge-runtime`、`worker-supervisor` 与 `platformd`）可凭内部服务鉴权访问以下端点：

| 内部端点 | 方法 | 功能说明 |
| --- | --- | --- |
| `/internal/v1/cache` | `POST` | 请求作用域 Worker 缓存操作（`get`、`set`、`del`、`getset`、`incr`、`invalidateTags`、`clearNamespace`） |
| `/internal/v1/ratelimit` | `POST` | 原子限流判定（`fixed_window`、`sliding_window`、`token_bucket`、`concurrency`） |
| `/internal/v1/admin/status` | `GET` | 全局 L1 内存占用、活跃租户监听连接数与连接池健康度 |
| `/internal/v1/admin/metrics` | `GET` | 分操作延迟、L1 命中/未命中计数与 `LISTEN` 重连计数 |
| `/internal/v1/admin/projects/{ref}/status` | `GET` | 单项目缓存键数量、L1 占用与一致性同步状态 |
| `/internal/v1/admin/projects/{ref}/refresh` | `POST` | 强制清空指定项目 `{ref}` 的 L1 缓存并重同步监听通道 |
| `/internal/v1/admin/cache` & `/ratelimit` | `POST` | Web Console BFF 审计代理操作（精确键查询/删除与需确认 `projectRef` 的命名空间清空） |

### 安全与职责不变量

- **短期请求作用域能力令牌**：Edge Worker 通过 `globalThis.SupaCloud.pgredis` 或 `@supacloud/app` DI Token（`READ_CACHE_STORE` / `RATE_LIMIT_STORE`）访问缓存；宿主按单次活跃请求注入绑定当前项目的短期能力令牌，Worker 绝不持有 `role_<ref>` 数据库密码，也无法跨租户寻址。
- **断线重连强一致保护**：每次缓存写入或按标签/命名空间清理均在**同一 PostgreSQL 事务**内落表并发送 `pg_notify`；一旦 `LISTEN` 连接抖动重连，`data-gateway` 会先暂停该租户 L1 命中并清空本地陈旧条目，再恢复读取。
- **与持久化队列严格分界**：`pgredis` 不承载后台异步任务或 Webhook Outbox；持久化消息归 **PGMQ**，公网入口限流归 **Pingap**。

## 2. 编译期缓存与限流静态治理（`SC4044` & `SC4045`）

`@supacloud/app` 与 `@supacloud/compiler` 提供基于静态 DI 的内置切面工厂（`optionsStrategy: "merge"`、`inheritable: true`），直接绑定 `READ_CACHE_STORE` 与 `RATE_LIMIT_STORE`：

```ts
import {
  Controller,
  Get,
  Post,
  injectableCacheInvalidationAspect,
  injectableRateLimitAspect,
  injectableReadCacheAspect,
} from "@supacloud/app";

@Controller("/catalog", {
  aspects: [injectableRateLimitAspect({ limit: 120, windowSeconds: 60, algorithm: "sliding_window" })],
})
export class CatalogController {
  @Get("/items", {
    tags: ["catalog:items"],
    responses: { 200: CatalogListSchema },
    aspects: [
      injectableReadCacheAspect({
        ttlSeconds: 30,
        tags: ["catalog:items"],
        varyBy: "tenant",
        keyOptions: { excludeFields: ["traceId"], ignoreUndefined: true },
      }),
    ],
  })
  list() { /* ... */ }

  @Post("/items", {
    body: CreateCatalogItemSchema,
    responses: { 201: CatalogItemSchema },
    command: CreateCatalogItemCommand,
    invalidateTags: ["catalog:items"],
    aspects: [injectableCacheInvalidationAspect({ useTargetInvalidateTags: true })],
  })
  create() { /* ... */ }
}
```

### 静态编译器门禁

- **`SC4035` / `SC4105`**：禁止将读缓存切面织入非 `GET` 路由、流式路由或 `@Command` 写边界；确保缓存失效严格在 `next()` 成功后触发并保持 `@Command` 返回值的 `Object.is` 引用恒等。
- **`SC4044`（`cache-missing-tenant-vary`）**：多租户路由启用读缓存却未按租户隔离（`varyBy: "tenant"`）时直接阻断编译；运行期若缺失已验证租户身份则以 `ASPECT_CACHE_IDENTITY_REQUIRED` 失败关闭，绝不退化为全局共享键。
- **`SC4045`（`cache-tag-mismatch`）**：交叉核验缓存标签语法，确保每个失效标签均对应项目已声明的读取标签（开启 `requireCacheGovernance` 时双向闭合校验）。
- **`DeterministicCacheKeyOptions`**：将 `[CacheKey]` / `[NotCacheKey]` 字段投影（`includeFields`、`excludeFields`、`ignoreUndefined`）编译为规范化键生成器，避免无关追踪参数打碎缓存命中率。

## 3. Web Console 与运维处置流程

运维人员可通过 Web Console **Platform → Cache**（经 `platformd` 审计代理）或 `supacloud-admin` 管理缓存平面：

1. **排查陈旧读**：检查目标租户 L1 命中率与 `LISTEN` 通道状态。
2. **精确键驱逐**：仅清理 `{ref}` 下单个异常或脏缓存键，不影响其他业务键。
3. **二次确认清空命名空间**：输入精确 `projectRef` 后，在单事务内原子删除该项目持久化缓存行并广播 `clearNamespace`。

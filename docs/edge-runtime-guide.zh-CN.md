# Edge Runtime、后台异步函数、定时任务与 Realtime 手册

[English](edge-runtime-guide.md) | [简体中文](edge-runtime-guide.zh-CN.md)

SupaCloud 将低延迟同步 HTTP 云函数执行（`@supacloud/edge-runtime`）与持久化后台异步任务、Cron 定时调度、外发 Webhook 投递（`crates/worker-supervisor`）及 Realtime WebSocket 实时订阅（`crates/realtime-gateway`）解耦在清晰的纯 Rust 与 Bun 运行边界内。

## 1. 同步 Edge Runtime（`@supacloud/edge-runtime`）

同步云函数运行在有界 **Bun Worker 线程池**（默认 `127.0.0.1:9005`）中。生产主机协同无损升级要求开启外部独立托管模式（`EDGE_RUNTIME_MODE=external`，由 `supacloud-edge-runtime.service` 守护）；内嵌于 `supacloud.service` 的模式仅限单进程评估场景。

### 产物打包与文件描述符绑定不变量

- **零动态求值打包门禁**：`supacloud-compiler bundle-edge` 对应用与第三方依赖统一强制执行 `verifyZeroEval`（严禁 `eval`、`new Function`、`node:vm` 与动态代码生成，自动将 17 个历史 ES3/ES5 补丁包重定向至原生虚拟模块）。
- **双纪元滑动兼容窗口（硬下限 `compat_epoch >= 2`）**：Epoch 1 与旧版兼容开关（`legacy_follow_redirect_error`、`legacy_json_response_coercion`）已物理退役；`supacloud-worker-supervisor` 按 `[N-1, N]` 兼容下限（`EDGE_RUNTIME_MIN_COMPAT_EPOCH >= 2`）校验产物的 `compat_epoch`，低于下限直接返回 `503 COMPAT_EPOCH_RETIRED`。
- **Linux `/proc/self/fd` Inode 证明激活**：在 Linux 宿主机上，`crates/fs-authority` 以 `O_NOFOLLOW | O_CLOEXEC` 打开激活态产物并核对权威 SHA-256 摘要，Worker 直接通过 `/proc/self/fd/<fd>` 加载模块，从根源阻断符号链接替换或验签后篡改（TOCTOU）。
- **单函数资源与出站护栏**：强制执行墙钟超时、`data-gateway` `30 MiB` 请求体上限（控制面多文件函数包发布支持最大 `600 MiB`）、每项目出站域名白名单（`/v1/projects/:ref/egress-policies`）、显式 Secret 注入白名单与 `waitUntil` 结构化排空。

## 2. 后台异步函数与任务状态机（`crates/worker-supervisor`）

长耗时任务（AI 推理流水线、报表导出、批量数据导入）统一经由 `supacloud-data-gateway`（`:9112`）准入并由 `supacloud-worker-supervisor`（`:9114`）异步执行：

### 准入方式与协议头

可通过函数 `backgroundRoutes` 路由规则匹配（`supacloud edge_functions config --background_routes "/jobs/*"`）、调用 `@supacloud/js` `supacloud.tasks.invoke(...)`，或直接发送异步协议头触发：

| HTTP 头 / 响应 | 方向 | 语义说明 |
| --- | --- | --- |
| `Prefer: respond-async` | 请求头 | 请求进入异步 PGMQ / `project_tasks` 队列而非同步等待 HTTP 返回 |
| `Idempotency-Key` | 请求头 | 在项目任务幂等窗口内对重复异步提交自动去重 |
| `202 Accepted`（`{ "taskId", "status": "queued" }`） | 响应 | 加密任务记录持久化落库后由 `data-gateway` 立即返回 |

### 任务生命周期与死信队列（DLQ）恢复

```text
queued -> running (project_task_attempts 围栏租约执行)
            ├─> succeeded (记录输出与结果镜像)
            ├─> cancelled (协作式 AbortSignal / 运维主动取消)
            ├─> queued (attempt < maxAttempts 时指数退避重试)
            └─> dead_lettered (达到 maxAttempts 或不可重试错误时转入 DLQ)
```

- 静态落库的任务负载统一采用 `enc:v2:` AES-256-GCM（HKDF-SHA256 + 表/列/行 AAD，历史 `enc:v1:` 在 `init-db` 阶段自动幂等重加密）存储，仅在 `worker-supervisor` 派发至 Worker 前于内存解密。
- 突破内存水位或硬超时未退出的失控 Worker 会被 `SIGKILL` 强制回收，并将对应槽位标记为 `Quarantined`，绝不波及相邻租户。
- 任务进度通过 WebSocket `/ws/tasks`（`@supacloud/js/task-events`）实时推送，进入终态时可选触发带签名的生命周期回调 Webhook。

## 3. 定时任务（Schedules）、PGMQ 队列与外发 Webhook 验签

### 声明式 Cron 与单次定时任务

```ts
import { Job, Schedule } from "@supacloud/app";
import { Type } from "typebox";

@Schedule({ cron: "0 * * * *", overlapPolicy: "skip" })
@Job({
  name: "billing.reconcileHourly",
  mode: "pgmq",
  idempotency: "required",
  maxAttempts: 3,
  timeoutSec: 120,
  input: Type.Object({ windowIso: Type.String() }),
})
export class ReconcileHourlyJob { /* ... */ }
```

- `@Schedule` + `@Job` 声明直接编译进 `supacloud.json`（`backend.schedules`），在 `supacloud-opsd` Release Saga 发布期间原子收敛。
- `overlapPolicy` 支持 `skip`（上一轮未结束则跳过本次触发）、`queue`（串行排队一次待执行）与 `allow`，每次触发均审计记录在 `scheduled_function_runs`。

### PGMQ 编译期静态治理（`SC4048`、`SC4049`、`SC4245`）

- 编译器静态核对 `@Job({ queue })` 与 `queueGovernance` 拓扑一致性（`SC4048`），校验 ZModel `@@meta("supacloud:outbox", ...)` 事件结构（含 `@pii` 敏感字段自动掩码 `[REDACTED]`）与消费端 Job 输入契约对齐（`SC4049`），并强制关键队列开启治理声明（`SC4245`）。

### 外发 Webhook 签名校验（`v1=` HMAC-SHA256）

`worker-supervisor` 在消费 `webhook_outbox` 时强制拦截私网 CIDR SSRF，并附带 `x-supacloud-signature: v1=<hex>` 与 `x-supacloud-timestamp` 签名头：

```ts
import { createHmac, timingSafeEqual } from "node:crypto";

export function verifySupaCloudWebhook(rawBody: string, timestamp: string, signatureHeader: string, secret: string): boolean {
  const expected = `v1=${createHmac("sha256", secret).update(`${timestamp}.${rawBody}`).digest("hex")}`;
  const a = Buffer.from(expected);
  const b = Buffer.from(signatureHeader);
  return a.length === b.length && timingSafeEqual(a, b);
}
```

<a id="realtime-gateway-model"></a>
## 4. 纯 Rust Realtime 网关模型（`crates/realtime-gateway`）

- `@supabase/supabase-js` 客户端统一连接 `wss://<project-api-host>/realtime/v1/websocket`。
- `:4000` 唯一 Realtime 引擎为纯 Rust **`supacloud-realtime-gateway`**（`crates/realtime-gateway` + `crates/realtime-core`），直接消费 PostgreSQL 内置 **`pgoutput`（PGv3 `CopyBoth`）** 逻辑复制流（空闲 0 SQL QPS、零 `wal2json` C 插件依赖），提供无行级数据的 `table_invalidated` 表失效广播（配合 `x-supacloud-min-lsn` 因果一致 GraphQL/REST 回源）、Local-First `Shapes`（`/realtime/v1/shapes`）、`yrs` `CRDT`（`/realtime/v1/crdt`）、私有频道 RLS、Broadcast 与 Presence。
- 历史 `SUPACLOUD_REALTIME_ENGINE=container`（Elixir OTP 回退通道）及 `postgres_changes`（`realtime.subscription` / `realtime.apply_rls`）已退役；上游连接断开时直接干净关闭客户端 WebSocket，不存在任何向 Bun `LISTEN/NOTIFY` 静默降级的回退路径。
- 私有 Broadcast 与 Presence 频道统一通过租户库 `supa_<ref>` 中的 `realtime.messages` RLS 策略鉴权：

```sql
CREATE POLICY "tenant_topic_read" ON realtime.messages
  FOR SELECT TO authenticated
  USING (realtime.topic() LIKE 'org:' || (SELECT auth.jwt() ->> 'org_id') || ':%');
```

# 客户端与前端 SDK 集成手册（`@supacloud/js`、`@supacloud/query`、`@supacloud/app-svelte`）

[English](supacloud-js.md) | [简体中文](supacloud-js.zh-CN.md)

SupaCloud 官方客户端库以无侵入分层方式构建在 `@supabase/supabase-js` 之上，使 Web、移动端与 Svelte 5 管理后台能够在**单一已认证会话**下同时调用 Postrust/Auth/Storage/Realtime、平台异步能力与编译器生成的强类型业务接口客户端，无需在前端引入重型依赖注入框架。

## 1. 子路径导出与职责边界

| 包名 / 子路径 | 核心职责 |
| --- | --- |
| `@supabase/supabase-js` | GoTrue 会话、Postrust REST、Storage 上传与 Realtime WebSocket 标准客户端 |
| `@supacloud/js`（根入口） | `createSupaCloudClient({ supabase })`：后台异步任务（`tasks`）、PGMQ 队列（`queues`）、生命周期 Webhook、国内 OAuth 辅助方法以及带签名的图片/PDF 渲染 URL 构造器（`storage.pdf`） |
| `@supacloud/js/task-events` | WebSocket `/ws/tasks` 任务进度流客户端（内置有界自动重连） |
| `@supacloud/js/contracts` & `./query` | 生成客户端共享响应信封、`Idempotency-Key` 辅助类型与缓存标签描述符 |
| `@supacloud/js/realtime` & `./reactive` | 强类型 Realtime 频道辅助工具与响应式流适配器 |
| `@supacloud/js/office` | 自动遵循 ZModel `@pii.*` 敏感列剔除规则的 OpenXML / Office 导出辅助契约 |
| `@supacloud/query` | TanStack Query v5 适配器，联动编译器产出的 `generated/cache-tags.ts` 与 `generated/queries.ts` 实现按标签与 Realtime 自动失效 |
| `@supacloud/app-svelte` | Svelte 5 Runes 组件生命周期绑定、在途任务追踪（`@supacloud/app/pending-work`）与离线 Outbox 命令重放 |

## 2. 单会话初始化（`withApp`）

```ts
import { createClient } from "@supabase/supabase-js";
import { createSupaCloudClient } from "@supacloud/js";
import { createOrdersApiClient } from "./generated/client";

const supabase = createClient(import.meta.env.VITE_SUPABASE_URL, import.meta.env.VITE_SUPABASE_ANON_KEY);

export const supacloud = createSupaCloudClient({ supabase });
export const ordersApi = supacloud.withApp(
  createOrdersApiClient({
    baseUrl: `${import.meta.env.VITE_SUPABASE_URL}/functions/v1/orders-api`,
  }),
);
```

- 统一通过 `supacloud.supabase` 访问底层 Supabase 客户端（旧版 `client.compat.supabase` 与 `client.withClient(...)` 已弃用，详见 [compatibility-and-deprecation-policy.zh-CN.md](compatibility-and-deprecation-policy.zh-CN.md)）。
- 严禁将 `SUPABASE_SERVICE_ROLE_KEY` 或 `sb_secret_*` 私密密钥打包进浏览器或移动端应用。

## 3. 后台异步任务、PGMQ 队列与签名 PDF/图像渲染 URL

```ts
// 1. 触发后台异步云函数（202 Accepted）并查询进度
const receipt = await supacloud.tasks.invoke("monthly-closing", {
  body: { month: "2026-12" },
  idempotencyKey: "closing-2026-12",
});
const current = await supacloud.tasks.get(receipt.id);

// 2. PGMQ 队列读写（标准参数：sleepSeconds、n、archive；历史 delayMs 已退役）
const queue = supacloud.queues.from("invoice_outbox");
await queue.send({ invoiceId: "inv_1001" }, { sleepSeconds: 5 });
const messages = await queue.receive({ n: 10, sleepSeconds: 60 });
for (const msg of messages) {
  await queue.archive(msg.msg_id);
}

// 3. 构造文档作用域的签名 PDF 单页栅格化预览 URL
const pageWebpUrl = supacloud.storage.pdf.buildSignedPageUrl({
  bucket: "private-contracts",
  path: "2026/master-agreement.pdf",
  page: 2,
  dpi: 150,
  format: "webp",
  maxWidth: 1280,
  token: signedPdfScopeToken,
  expiresAt: 1900000200,
});
```

## 4. 标签驱动 TanStack Query、Svelte 5 与零 `any` SVAdmin 对接

当后端控制器将 `@Get("/orders", { tags: ["orders:list"] })` 与 `@Post("/orders/:id/approve", { command: ApproveOrderCommand, invalidateTags: ["orders:list"] })` 配对声明时，`@supacloud/compiler` 自动生成 `generated/queries.ts`、`generated/fsm.ts` 与 `generated/ui-catalog.ts`：

- **确定性缓存与 Realtime 失效（`@supacloud/query` + `@supacloud/app-svelte`）**：调用 `approveOrder` 成功后自动使所有活跃的 `"orders:list"` TanStack Query 缓存键失效；标注了 `@@meta("supacloud:realtime", "full")` 的模型在组件挂载期间自动通过共享 Realtime 连接接收变更推送。
- **零 `any` SVAdmin（`@svadmin/core`）资源挂载**：`generated/ui-catalog.ts` 将 ZModel 中的 `/// @ui.label`、`/// @ui.badge`、`/// @ui.i18n`、PII 脱敏规则（`/// @pii.*`）与合法 FSM 下一状态迁移（`generated/fsm.ts`）直接投射为强类型 SVAdmin `DataProvider` 与 `<AutoTable>` 描述符，实现 Postrust 读取与 `@Command` 写入无缝衔接。

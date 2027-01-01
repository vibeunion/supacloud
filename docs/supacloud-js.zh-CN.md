# 客户端与前端 SDK 集成手册（`@supacloud/js`、`@supacloud/query`、`@supacloud/app-svelte`）

[English](supacloud-js.md) | [简体中文](supacloud-js.zh-CN.md)

SupaCloud 官方客户端库 `@supacloud/js` 内置零 `@supabase/supabase-js` 依赖的原生 Postrust、Zero-Fork FerrisKey OIDC、Storage、Edge Functions 与多路复用 Realtime 客户端，使 Web、小程序、移动端与 Svelte 5 管理后台能够在**单一已认证会话**下同时调用强类型数据面、平台异步能力与编译器生成的业务接口客户端，无需安装任何第三方 `@supabase/*` 包。

## 1. 子路径导出与职责边界

| 包名 / 子路径 | 核心职责 |
| --- | --- |
| `@supacloud/js`（根入口） | `createClient<Database>`（原生强类型 Postrust REST/RPC、Zero-Fork FerrisKey OIDC `auth`、`storage`、`functions` 与 `realtime`）、`createSupaCloudClient({ supabase })`、`SupaCloudFerrisKeyOidcClient`、后台异步任务（`tasks`）、PGMQ 队列（`queues`）、`pgvector` 编解码器以及带签名的图片/PDF 渲染 URL 构造器（`storage.pdf`） |
| `@supacloud/js/miniprogram` | 零 `rxjs`、零 `node:*`、零 `@tanstack/query-core` 的小程序开箱即用独立子路径套件，支持微信（`wx`）、Mpx、UniApp（`uni`）、Taro（`Taro`）、支付宝（`my`）与抖音（`tt`）小程序（无需单独安装独立 npm 包） |
| `@supacloud/js/task-events` | WebSocket `/ws/tasks` 任务进度流客户端（内置有界自动重连） |
| `@supacloud/js/contracts` & `./query` | 生成客户端共享响应信封、`Idempotency-Key` 辅助类型与缓存标签描述符 |
| `@supacloud/js/realtime` & `./reactive` | 强类型 Realtime 频道辅助工具与响应式流适配器 |
| `@supacloud/js/office` | 自动遵循 ZModel `@pii.*` 敏感列剔除规则的 OpenXML / Office 导出辅助契约 |
| `@supacloud/query` | TanStack Query v5 适配器，联动编译器产出的 `generated/cache-tags.ts` 与 `generated/queries.ts` 实现按标签与 Realtime 自动失效 |
| `@supacloud/app-svelte` | Svelte 5 Runes 组件生命周期绑定、在途任务追踪（`@supacloud/app/pending-work`）与离线 Outbox 命令重放 |

## 2. 单会话初始化（`withApp`）

```ts
import { createClient, createSupaCloudClient } from "@supacloud/js";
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

## 5. 内置 `pgvector` 向量编解码辅助（Postrust REST & GraphQL）

当 PostgreSQL 环境包含 `vector` 扩展时，租户库初始化与 `supacloud-standalone` 会默认启用 `pgvector`。向量列读写与相似度检索 RPC 直接复用 `supacloud.supabase`，`@supacloud/js` 额外导出零依赖编解码工具（`PgVectorInput`、`formatPgVector`、`toPgVectorArray`、`parsePgVector`、`parsePgVectorFloat32`）：

```ts
import { formatPgVector, parsePgVectorFloat32, toPgVectorArray } from "@supacloud/js";

// 写入或调用 RPC 前校验有限浮点数与维度（支持 number[]、Float32Array、Float64Array 或 "[...]"）
await supacloud.supabase.from("documents").insert({
  title: "Vector search",
  embedding: toPgVectorArray(new Float32Array([0.1, 0.2, 0.3]), 3),
});

const { data } = await supacloud.supabase.rpc("search_similar", {
  query_embedding: formatPgVector([0.1, 0.2, 0.3], 3),
  match_count: 5,
});

// Postrust 读取向量列返回文本字面量（"[0.1,0.2,0.3]"）
const vector = parsePgVectorFloat32(data[0].embedding, 3);
```

## 6. 小程序端开箱即用集成（`@supacloud/js/miniprogram`）

微信小程序（`wx`）、Mpx、UniApp（`uni`）、Taro（`Taro`）、支付宝（`my`）与抖音（`tt`）**无需单独拆发独立 npm 包**。直接从 `@supacloud/js/miniprogram` 导入即可加载独立构建产物（`"sideEffects": false`，零 `rxjs`、零 `@tanstack/query-core`、零 `node:*` 依赖），自动按需非侵入补齐小程序 JSCore 缺失的 Web 标准原语（`Headers`、`AbortController`、`TextEncoder`、`TextDecoder`、`atob`、`btoa`），内置 5 WebSocket 并发池管控与单连接多频道复用、读写因果一致性 `x-supacloud-min-lsn` 追踪，以及纯 Zero-Fork FerrisKey OIDC 会话自动续期：

```ts
import { createMiniProgramSupaCloudClient } from "@supacloud/js/miniprogram";
import { createCanteenApiClient } from "./generated/client";
import type { Database } from "./generated/database";

export const mp = createMiniProgramSupaCloudClient<Database>({
  projectUrl: import.meta.env.VITE_SUPABASE_URL,
  projectRef: import.meta.env.VITE_SUPACLOUD_PROJECT_REF,
  publishableKey: import.meta.env.VITE_SUPABASE_ANON_KEY,
  apiClient: createCanteenApiClient({
    baseUrl: `${import.meta.env.VITE_SUPABASE_URL}/functions/v1/canteen-api`,
  }),
});

// 内置强类型 Postrust 查询自动复用唯一 FerrisKey OIDC 会话与因果一致性 LSN：
// const { data } = await mp.from("orders").select("id,status,total_cents");

// 1. 单飞防并发 wx.login() -> FerrisKey RFC 8693 ES256 会话落盘与自动 OIDC 续期
await mp.miniAuth.ensureSession();

// 2. 微信 <button open-type="getPhoneNumber"> 手机号一键绑定与老用户换绑
async function onGetPhoneNumber(e: { detail: { code?: string; errMsg?: string } }) {
  await mp.miniAuth.bindPhoneNumber(e.detail);
}

// 3. 原生 wx.uploadFile / wx.downloadFile 直传直下（自动携带 Bearer JWT 与进度回调）
await mp.miniStorage.upload({
  bucket: "receipts",
  path: "2027/01/order-01.jpg",
  filePath: tempFilePath,
  upsert: true,
  onProgress: ({ progress }) => console.log(progress),
});

// 4. 单 Socket 多路复用 Realtime + 基于 wx.getStorageSync 的 Shapes 快照与离线 Outbox（零 IndexedDB）
mp.channel("orders").onTableInvalidated({ schema: "public", table: "orders" }, (tick) => {
  console.log("Updated LSN:", tick.lsn);
}).subscribe();
```

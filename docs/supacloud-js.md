# Client & Frontend SDK Integration (`@supacloud/js`, `@supacloud/query`, `@supacloud/app-svelte`)

[English](supacloud-js.md) | [简体中文](supacloud-js.zh-CN.md)

SupaCloud layers official client libraries cleanly on top of `@supabase/supabase-js` so web, mobile, and Svelte 5 admin consoles share **one authenticated session** across Postrust/Auth/Storage/Realtime, platform async primitives, and compiler-generated business procedure clients—without requiring a frontend DI framework.

## 1. Subpath Exports & Package Roles

| Package / Subpath | Responsibility |
| --- | --- |
| `@supabase/supabase-js` | Canonical browser & server client for Supabase / FerrisKey OIDC sessions, Postrust REST, Storage uploads, and Realtime sockets |
| `@supacloud/js` (root) | `createSupaCloudClient({ supabase })` & `SupaCloudFerrisKeyOidcClient`: multi-realm FerrisKey OIDC PKCE/RFC 8693 client, background tasks (`tasks`), PGMQ queues (`queues`), lifecycle webhooks, China/OAuth helpers, `pgvector` codecs, and signed image/PDF render URL builders (`storage.pdf`) |
| `@supacloud/js/miniprogram` | Standalone zero-`rxjs`, zero-`node:*`, zero-`@tanstack/query-core` out-of-the-box suite for WeChat (`wx`), Mpx, UniApp (`uni`), Taro (`Taro`), Alipay (`my`), and Douyin (`tt`) Mini-Programs (no separate npm package needed) |
| `@supacloud/js/task-events` | WebSocket `/ws/tasks` progress event stream client with bounded reconnects |
| `@supacloud/js/contracts` & `./query` | Shared procedure-client envelope types, `Idempotency-Key` helpers, and cache-tag descriptors |
| `@supacloud/js/realtime` & `./reactive` | Typed Realtime topic helpers and RxJS/signal stream adapters |
| `@supacloud/js/office` | Typed OpenXML / Office document export helpers honoring ZModel `@pii.*` column exclusions |
| `@supacloud/query` | TanStack Query v5 adapter wiring compiler-emitted `generated/cache-tags.ts` and `generated/queries.ts` for automatic tag + Realtime invalidation |
| `@supacloud/app-svelte` | Svelte 5 runes & component lifecycle bindings, pending-work tracking (`@supacloud/app/pending-work`), and offline outbox command replay |

## 2. Single-Session Initialization (`withApp`)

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

- Access the shared Supabase client via `supacloud.supabase` (legacy `client.compat.supabase` and `client.withClient(...)` are deprecated; see [compatibility-and-deprecation-policy.md](compatibility-and-deprecation-policy.md)).
- Never bundle `SUPABASE_SERVICE_ROLE_KEY` or `sb_secret_*` keys into browser or mobile clients.

## 3. Async Tasks, PGMQ Queues & Scoped PDF/Image Render URLs

```ts
// 1. Dispatch an asynchronous background function (202 Accepted) and stream progress
const receipt = await supacloud.tasks.invoke("monthly-closing", {
  body: { month: "2026-12" },
  idempotencyKey: "closing-2026-12",
});
const current = await supacloud.tasks.get(receipt.id);

// 2. PGMQ queue operations (canonical options: sleepSeconds, n, archive)
const queue = supacloud.queues.from("invoice_outbox");
await queue.send({ invoiceId: "inv_1001" }, { sleepSeconds: 5 });
const messages = await queue.receive({ n: 10, sleepSeconds: 60 });
for (const msg of messages) {
  await queue.archive(msg.msg_id);
}

// 3. Build document-scoped signed PDF rasterization URLs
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

## 4. Tag-Driven TanStack Query, Svelte 5 & Zero-`any` SVAdmin Wiring

When backend controllers pair `@Get("/orders", { tags: ["orders:list"] })` with `@Post("/orders/:id/approve", { command: ApproveOrderCommand, invalidateTags: ["orders:list"] })`, `@supacloud/compiler` generates `generated/queries.ts`, `generated/fsm.ts`, and `generated/ui-catalog.ts`:

- **Deterministic Cache & Realtime Invalidation (`@supacloud/query` + `@supacloud/app-svelte`)**: Executing `approveOrder` automatically invalidates all active `"orders:list"` TanStack Query keys; models annotated with `@@meta("supacloud:realtime", "full")` dispatch topic invalidations over the shared Realtime socket while mounted.
- **Zero-`any` SVAdmin (`@svadmin/core`) Resource Mounting**: `generated/ui-catalog.ts` projects ZModel `/// @ui.label`, `/// @ui.badge`, `/// @ui.i18n`, PII masking rules (`/// @pii.*`), and valid FSM next-state transitions (`generated/fsm.ts`) directly into typed SVAdmin `DataProvider` and `<AutoTable>` descriptors over Postrust reads and `@Command` writes.

## 5. Built-in `pgvector` Helpers (Postrust REST & GraphQL)

Tenant databases and `supacloud-standalone` enable `pgvector` (`vector`) by default when available in PostgreSQL. Postrust serves vector reads, writes, and similarity search RPCs over standard `supacloud.supabase` calls, while `@supacloud/js` exports zero-dependency codec helpers (`PgVectorInput`, `formatPgVector`, `toPgVectorArray`, `parsePgVector`, `parsePgVectorFloat32`):

```ts
import { formatPgVector, parsePgVectorFloat32, toPgVectorArray } from "@supacloud/js";

// Insert or query with validated finite vectors (accepts number[], Float32Array, Float64Array, or "[...]")
await supacloud.supabase.from("documents").insert({
  title: "Vector search",
  embedding: toPgVectorArray(new Float32Array([0.1, 0.2, 0.3]), 3),
});

const { data } = await supacloud.supabase.rpc("search_similar", {
  query_embedding: formatPgVector([0.1, 0.2, 0.3], 3),
  match_count: 5,
});

// Postrust returns pgvector columns as text literals ("[0.1,0.2,0.3]")
const vector = parsePgVectorFloat32(data[0].embedding, 3);
```

## 6. Mini-Program Out-of-the-Box Integration (`@supacloud/js/miniprogram`)

Mini-Program apps (WeChat `wx`, Mpx, UniApp `uni`, Taro `Taro`, Alipay `my`, Douyin `tt`) do **not** need a separate npm package. Importing from `@supacloud/js/miniprogram` loads an isolated, tree-shakeable bundle (`"sideEffects": false`, zero `rxjs`, zero `@tanstack/query-core`, zero `node:*`) that non-destructively polyfills missing JSCore Web primitives (`Headers`, `AbortController`, `TextEncoder`, `TextDecoder`, `atob`, `btoa`), enforces WeChat's 5-WebSocket ceiling via single-socket channel multiplexing, tracks causal `x-supacloud-min-lsn`, and speaks Zero-Fork FerrisKey OIDC natively:

```ts
import { createClient } from "@supabase/supabase-js";
import { createMiniProgramSupaCloudClient } from "@supacloud/js/miniprogram";
import { createCanteenApiClient } from "./generated/client";

export const mp = createMiniProgramSupaCloudClient({
  projectUrl: import.meta.env.VITE_SUPABASE_URL,
  projectRef: import.meta.env.VITE_SUPACLOUD_PROJECT_REF,
  publishableKey: import.meta.env.VITE_SUPABASE_ANON_KEY,
  // Standard: inject createClient<Database> so Postrust and FerrisKey OIDC share one typed session
  createSupabaseClient: createClient,
  apiClient: createCanteenApiClient({
    baseUrl: `${import.meta.env.VITE_SUPABASE_URL}/functions/v1/canteen-api`,
  }),
});

// 1. Singleflight wx.login() -> FerrisKey RFC 8693 ES256 JWT + automatic OIDC refresh
await mp.miniAuth.ensureSession();

// 2. WeChat <button open-type="getPhoneNumber"> binding & re-binding
async function onGetPhoneNumber(e: { detail: { code?: string; errMsg?: string } }) {
  await mp.miniAuth.bindPhoneNumber(e.detail);
}

// 3. Direct wx.uploadFile / wx.downloadFile with progress & Bearer token
await mp.miniStorage.upload({
  bucket: "receipts",
  path: "2027/01/order-01.jpg",
  filePath: tempFilePath,
  upsert: true,
  onProgress: ({ progress }) => console.log(progress),
});

// 4. Single-socket multiplexed Realtime + offline Shapes & Outbox over wx storage (zero IndexedDB)
mp.channel("orders").onTableInvalidated({ schema: "public", table: "orders" }, (tick) => {
  console.log("Updated LSN:", tick.lsn);
}).subscribe();
```

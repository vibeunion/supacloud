# 前端静态托管与受管 SSR（SupaCloud Pages）

[English](frontend-hosting.md) | [简体中文](frontend-hosting.zh-CN.md)

SupaCloud Pages 将静态站点、SPA 与受管 Node SSR 托管直接内建于多项目平台之中，使前端构建产物、不可变预览地址、运行期公开配置、自定义域名、TLS 证书、Edge Functions 与数据库迁移共享同一项目身份与统一 Release Saga 事务。

## 1. 不可变归档、预览路径与 CAS 原子激活流

1. **内容寻址打包**：执行 `supacloud frontend deploy --dir ./web/build`（或通过 `supacloud ship deploy` 交付整项目发布）会计算确定性的 SHA-256 归档摘要，校验文件数量与字节上限，并通过 `crates/fs-authority`（`O_NOFOLLOW`、临时 inode `fsync`、原子目录重命名）将产物解压至不可变版本目录。
2. **按部署 ID 寻址的预览路径**：在切换生产指针之前或独立于生产流量之外，可通过 `supacloud-data-gateway` 的 `/frontend/v1/projects/{ref}/deployments/{deployment_id}/{*asset_path}` 路径直接验收不可变部署产物。
3. **Compare-and-Swap（CAS）原子激活**：晋级发布仅在当前生效摘要与调用方观测基线一致时原子更新 `active-release.json`（并发竞争返回 `409 Conflict`）。
4. **毫秒级 CAS 回滚**：

   ```bash
   supacloud frontend releases
   supacloud frontend rollback --release_id <previous-release-id>
   ```

   在统一 Release Saga 执行期间，若激活后的 Canary 5xx SLO 探针超限，`supacloud-opsd` 会按逆拓扑顺序（`Schedules -> Frontend -> Functions`）自动回退 `active-release.json`。

## 2. Pingap `file_server` 预压缩、缓存规则与自定义响应头

受管 Pingap（`crates/pingap-edge`）依托 Linux 内核页缓存直接通过 `file_server` 提供静态 Pages 服务——不引入网关磁盘缓存插件，也不在请求热路径动态改写 HTML 或图像；受管 SSR 部署则由 Pingap 反向代理至对应的受管 Node 进程：

| 资产类别 | Pingap `file_server` 服务方式与 `Cache-Control` |
| --- | --- |
| 带指纹构建包（`/_app/*`、`/assets/*`） | 按 `Accept-Encoding` 直接返回预构建的 `.br`、`.zst` 或 `.gz` 旁路文件（缺失时回退至协商压缩）；默认 `public_versioned` 模式下返回 `Cache-Control: public, max-age=<ttl>, immutable` |
| 预构建 `.avif` / `.webp` 图像旁路文件 | 按浏览器 `Accept` 请求头返回匹配的图像格式变体，附带 `Vary: Accept` 与对应资产的 `Cache-Control` |
| HTML 文档与 SPA 回退页（`index.html`） | 返回 `Cache-Control: no-cache`，确保客户端立即感知 CAS 激活与回滚 |
| 运行期公开配置与版本指针（`/_supacloud/runtime-config.json`、`/.well-known/supacloud-frontend-release`） | 返回 `Cache-Control: no-store`，防止环境配置覆盖层与版本探针被上游 CDN 缓存污染 |
| 缺失资产（`404`） | 返回 `Cache-Control: no-cache`，避免瞬时未命中污染上游 CDN |

建议在 CI 构建阶段生成 `.br` / `.gz`（以及 `.avif` / `.webp` 媒体旁路文件），避免占用线上网关 CPU；可在 Web Console **Settings → Delivery optimization**（`GET/PATCH /v1/projects/:ref/config/delivery-optimization`）配置项目级缓存模式（`public_versioned` | `public` | `disabled`）。

### HTTP 自动跳转 HTTPS、自定义响应头与路径级缓存规则

- **HTTP 跳转 HTTPS（`https_redirect`）**：已发布站点默认以 `308 Permanent Redirect` 将明文 HTTP 重定向至 `https://{host}{uri}`，同时为 ACME HTTP-01 证书校验保留 `/.well-known/acme-challenge*` 明文 HTTP 通路。确需提供明文 HTTP 服务时，可在 `POST/PATCH /v1/projects/:ref/frontend/deployments` 传入 `{"https_redirect": false}`，或执行 `supacloud frontend update --id <deployment-id> --https-redirect false`。
- **`response_headers` 与 `cache_rules`**：静态部署支持最多 32 条自定义响应头（叠加在默认的 `X-Content-Type-Options` 与 `Referrer-Policy` 之上，拒绝控制字符）以及最多 32 条有序 `cache_rules`（支持精确路径或尾部 `*` 前缀匹配，覆盖非不可变路由默认缓存头）：

  ```json
  {
    "response_headers": {
      "Content-Security-Policy": "default-src 'self'; frame-ancestors 'self' https://app.example.team",
      "Permissions-Policy": "camera=(), microphone=(self \"https://app.example.team\"), geolocation=()"
    },
    "cache_rules": [
      { "path": "/config.json", "cache_control": "no-store" }
    ]
  }
  ```

## 3. 在线版本指针与受控历史版本清理

### 前端在线版本指针（`/.well-known/supacloud-frontend-release`）

不可变静态版本激活后，托管域名会在同源路径暴露只读版本指针，不包含任何密钥或环境变量：

```text
GET /.well-known/supacloud-frontend-release
Cache-Control: no-store
Content-Type: application/json; charset=utf-8

{"schema":"supacloud.frontend-release-pointer.v1","release_id":"<64-char-sha256>"}
```

在 SPA 启动入口挂载一次 `@supacloud/app/browser` 提供的 `watchFrontendRelease()`，即可在无弹窗且无未保存编辑状态（检查 `dialog[open]`、`[aria-modal="true"]`、`[data-supacloud-unsaved="true"]`、`[data-supacloud-busy="true"]`）时立即刷新后台标签页，或在前台空闲 30 秒后安全刷新：

```ts
import { watchFrontendRelease } from "@supacloud/app/browser";

const watcher = watchFrontendRelease(); // default autoReload: "safe"; pass { autoReload: "never" } for custom UI-only banners

window.addEventListener("supacloud:frontend-update-available", (event) => {
  console.info("new frontend release", event.detail.releaseId);
});
```

### 受控不可变版本清理与未引用 Blob 回收

不可变版本默认持久保留，直至通过 Management API 或 CLI 显式清理（严禁在宿主机磁盘上手动删除发布目录）：

```bash
# Preview candidate releases and reclaimable bytes (dry-run by default)
supacloud frontend prune_releases --ref <project-ref> --id web --keep 20

# Execute pruning + unreferenced blob garbage collection
supacloud frontend prune_releases --ref <project-ref> --id web --keep 20 --apply
```

`POST /v1/projects/:ref/frontend/deployments/:id/releases/prune`（`{"keep": 20, "dry_run": true}`，其中 `keep` 取值范围为 `1..1000`，且必须显式传入 `dry_run`）始终保留当前生效版本、激活账本记录的最近一次回滚目标以及最新的 `keep` 个版本。若存在并发激活事务或持有有效暂存租约的活跃 Blob 上传，接口返回 `409 Conflict`（已过期的崩溃残留租约不会阻塞 GC）。

## 4. 运行期公开配置、Vite 治理插件与构建产物冒烟门禁

### 一次构建多环境复用的运行期公开配置（`/_supacloud/runtime-config.json`）

在 `supacloud.json` 中开启 `frontend.runtimeConfig: true` 可将环境相关的公开配置（如 OAuth/SupAuth `client_id` 或外部服务 URL）与离线 CI 构建产物解耦：

```json
{
  "context": {
    "default_environment": "production",
    "environments": {
      "production": {
        "public": {
          "VITE_FA_SUPAUTH_CLIENT_ID": "a8098c1a-f86e-11da-bd1a-00112444be1e",
          "VITE_FA_IM_WEB_URL": "https://im.example.com"
        }
      }
    }
  },
  "frontend": {
    "outputDirectory": "dist",
    "runtimeConfig": true
  }
}
```

- 在部署阶段（含复用同一份 CI 产物的 `--skip-build` 跨环境晋级），CLI 自动生成 `dist/_supacloud/runtime-config.json`（`Cache-Control: no-store`），并拦截任何混入的 `service_role` 密钥或 `ci-placeholder-*` 占位值。
- `@supacloud/compiler` 基于 `supacloud.config.ts#envSchema` 自动生成 `generated/client-env.ts`（内置优先读取运行期覆盖层的 `loadSupacloudRuntimeConfig()` 与 `readClientEnv()`）以及 `generated/vite-env.d.ts`，并在编译期执行三项前端治理诊断：
  - `SC4246`（`env-scattered-client-access`）：禁止在生成或指定的配置模块之外散落读取 `import.meta.env.<KEY>`。
  - `SC4247`（`cjs-default-import-in-client`）：拦截 `.svelte` 与客户端模块中对已知 CJS 包的裸默认导入。
  - `SC4248`（`vite-env-dts-drift`）：校验 `vite-env.d.ts` 的 `ImportMetaEnv` 字段与 `envSchema` 严格同步。
- 部署前置预检（`hosted-compat-preflight`）会阻断 `placeholder_oauth_client_id`、`unregistered_oauth_client_id`（与目标项目已注册 OAuth 客户端列表实时核对）以及 `.cnb.yml` / `.github/workflows` 与 `package.json#packageManager` 之间的 `ci_runtime_version_drift`。

### 官方 Vite 编译治理插件（`@supacloud/compiler/vite`）

```ts
import { defineConfig } from "vite";
import { svelte } from "@sveltejs/vite-plugin-svelte";
import { supacloudVitePlugin } from "@supacloud/compiler/vite";

export default defineConfig({
  plugins: [
    svelte(),
    supacloudVitePlugin({
      generatedDir: "../generated",
      envSchema: {
        VITE_FA_API_URL: { required: true, pattern: "^https?://" },
        VITE_FA_IM_WEB_URL: { required: false },
        VITE_FA_SUPAUTH_CLIENT_ID: { required: true },
      },
      maxJsChunkBytes: 600 * 1024,
      strictWarnings: true,
      allowedWarnings: [],
    }),
  ],
});
```

`supacloudVitePlugin` 统一开发态与生产构建的 `define` 绑定，确保 `/llms.txt` 与 `/.well-known/model-context.json` 在 Vite 开发中间件与生产 `emitFile` 产物之间逐字节一致，将未列入白名单的打包器警告（如 `INEFFECTIVE_DYNAMIC_IMPORT`）升级为构建失败，并强制执行单 JS Chunk 体积上限。

### 构建产物与回环 OIDC 冒烟校验（`supacloud app smoke`）

```bash
supacloud app smoke \
  --lite-url http://localhost:54321 \
  --dist-dir ./dist \
  --max-js-chunk-bytes 614400 \
  --reject-dist-placeholders \
  --verify-agent-discovery \
  --oidc-client-id a8098c1a-f86e-11da-bd1a-00112444be1e \
  --browser-smoke
```

## 5. 框架预设、Management API 接口与 TLS 故障恢复

### SvelteKit 与 SPA 部署模式

- **SvelteKit 受管 Node SSR（`framework: "sveltekit"`）**：使用 `@sveltejs/adapter-node`，校验 `build/index.js` 与生产 `package.json` 依赖，探测 `health_check_path`（默认 `/`），并自动识别 Pingap 注入的 `x-forwarded-proto`、`x-forwarded-host` 与 `x-forwarded-port` 请求头以保证表单 Action 与重定向行为正确。
- **SvelteKit 静态站点 / SPA（`framework: "sveltekit-static"`）**：使用 `@sveltejs/adapter-static`，直接由 Pingap `file_server` 托管，零 Node SSR 进程开销。
- **纯 API 型 SvelteKit Edge Function（`framework: "sveltekit-function"`）**：无需托管完整前端页面时，通过 `@supacloud/function-adapter/sveltekit-adapter` 封装 `+server.ts` 接口运行。

### Management API 接口参考（`/v1/projects/:ref/frontend/*`）

| 方法与路径 | 用途 |
| --- | --- |
| `GET /v1/projects/:ref/frontend/frameworks` | 列出内置前端框架的构建与输出目录默认值（`react`、`vue`、`sveltekit`、`sveltekit-static`、`nextjs` 等） |
| `POST /v1/projects/:ref/frontend/deployments` | 创建前端部署目标（`domain`、`custom_domains`、`https_redirect`、`response_headers`、`cache_rules`、`env_vars`） |
| `GET / PATCH / DELETE /v1/projects/:ref/frontend/deployments/:id` | 查看部署详情、更新路由/响应头/缓存规则或删除部署目标 |
| `POST /v1/projects/:ref/frontend/deployments/:id/deploy/git` | 触发隔离的 Git 分支构建（`git_url`、`branch`） |
| `POST /v1/projects/:ref/frontend/deployments/:id/deploy/upload` | 上传预构建归档包（`application/zip` 或 `multipart/form-data`） |
| `POST /v1/projects/:ref/frontend/deployments/:id/redeploy` | 使用当前配置重新构建并部署 |
| `GET /v1/projects/:ref/frontend/deployments/:id/logs` | 实时流式读取或拉取构建日志 |
| `PUT /v1/projects/:ref/frontend/deployments/:id/env` | 全量替换构建与运行期 `env_vars` |
| `POST / DELETE /v1/projects/:ref/frontend/deployments/:id/domains[/:domain]` | 绑定或解绑自定义域名（CNAME 指向 `<deployment_id>.<project_ref>.<BASE_DOMAIN>`） |
| `POST /v1/projects/:ref/frontend/deployments/:id/releases/prune` | 预演或执行不可变历史版本清理与 `blob_gc` |

### 自定义域名、GitHub Webhook 与失败关闭启动恢复

- **自定义域名与按需 TLS**：通过 `supacloud-admin gateway upsert_route`、`POST .../domains` 或 Web Console 绑定项目域名；Pingap 按需签发 ACME/Lego 证书，并在到期前 30 天自动续期。
- **GitHub Webhook 自动构建发布**：在 Web Console **Settings → Branches** 配置带共享密钥（`X-Hub-Signature-256` HMAC 验签）的仓库 Webhook 及分支/路径排除规则（如 `dependabot/*, docs/*`），代码推送后将在隔离工作区完成构建并经同一套 CAS 账本原子激活。
- **失败关闭启动恢复**：若进程崩溃中断网关路由切换并导致 `project_mutations` 记录停留在 `outcome_unknown`，`platformd` 拒绝猜测路由归属，直至 Pingap Admin API `/config/` 现网状态与 `active-release.json` 通过审计变更账本完成对账收敛。

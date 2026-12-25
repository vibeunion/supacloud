# SupaCloud 前端托管指南

本文档介绍如何在 SupaCloud 中部署和管理前端应用。

## 概述

SupaCloud 提供内置的前端托管服务，支持多种前端框架：

| 框架 | ID | SSR 支持 | 默认构建命令 | 默认输出目录 |
|--------|-----|----------|--------------|------------|
| 静态文件 | `static` | ❌ | - | - |
| React | `react` | ❌ | `npm run build` | `dist` |
| Vue | `vue` | ❌ | `npm run build` | `dist` |
| Svelte | `svelte` | ❌ | `npm run build` | `dist` |
| Next.js | `nextjs` | ✅ | `npm run build` | `.next` |
| Nuxt | `nuxt` | ✅ | `npm run build` | `.output` |
| SvelteKit SSR (`adapter-node`) | `sveltekit` | ✅ | `npm run build` | `build` |
| SvelteKit Static (`adapter-static`) | `sveltekit-static` | ❌ | `npm run build` | `build` |
| Astro | `astro` | ❌ | `npm run build` | `dist` |
| Remix | `remix` | ✅ | `npm run build` | `build` |

## API 端点

### 获取部署列表

```bash
GET /v1/projects/:ref/frontend/deployments
```

**响应示例：**
```json
{
  "deployments": [
    {
      "id": "abc12345",
      "project_ref": "my-project",
      "name": "my-app",
      "framework": "react",
      "domain": "abc12345.my-project.example.com",
      "custom_domains": ["www.myapp.com"],
      "build_command": "npm run build",
      "output_dir": "dist",
      "install_command": "npm install",
      "node_version": "20",
      "health_check_path": "/",
      "env_vars": {
        "VITE_API_URL": "https://my-project.supabase.co"
      },
      "status": "success",
      "created_at": "2024-01-01T00:00:00Z",
      "updated_at": "2024-01-01T00:00:00Z",
      "last_deployed_at": "2024-01-01T12:00:00Z",
      "deployment_url": "https://abc12345.my-project.example.com"
    }
  ]
}
```

### 创建部署

```bash
POST /v1/projects/:ref/frontend/deployments
```

**请求体：**
```json
{
  "name": "my-app",
  "framework": "react",
  "domain": "myapp.example.com",
  "custom_domains": ["www.myapp.com"],
  "build_command": "npm run build",
  "output_dir": "dist",
  "install_command": "npm install",
  "node_version": "20",
  "health_check_path": "/",
  "env_vars": {
    "VITE_API_URL": "https://my-project.supabase.co",
    "VITE_ANON_KEY": "your-anon-key"
  }
}
```

### 从 Git 部署

```bash
POST /v1/projects/:ref/frontend/deployments/:id/deploy/git
```

**请求体：**
```json
{
  "git_url": "https://github.com/user/repo.git",
  "branch": "main"
}
```

### 上传 ZIP 部署

```bash
POST /v1/projects/:ref/frontend/deployments/:id/deploy/upload
```

**请求体：** `multipart/form-data` 的 `file` 字段，或 `application/zip`

### 重新部署

```bash
POST /v1/projects/:ref/frontend/deployments/:id/redeploy
```

### 获取部署详情

```bash
GET /v1/projects/:ref/frontend/deployments/:id
```

### 更新部署配置

```bash
PATCH /v1/projects/:ref/frontend/deployments/:id
```

### HTTP 到 HTTPS 重定向

已发布的前端站点默认把明文 HTTP 以 308 重定向到同一主机的 HTTPS：`https://{host}{uri}`。HTTPS 请求不经过这条重定向。`/.well-known/acme-challenge*` 不参与重定向，HTTP-01 校验仍走明文。

某个站点要继续用明文 HTTP 提供页面时，在创建或更新部署时把 `https_redirect` 设为 `false`。省略该字段，或设为 `true`，保持默认重定向。关掉之后，网关不再发布重定向；站点若已经发布过重定向，重新配置时会删掉它。站点路由本身保留。

```json
{ "https_redirect": false }
```

CLI 使用同一字段：`supacloud frontend update --id <deployment-id> --https-redirect false`。

### 自定义响应头与按路径缓存

静态前端部署支持两个可选字段，用于在发布路由上补充响应策略：

- `response_headers`：`Record<string, string>`，对所有静态响应生效的额外响应头（例如 `Content-Security-Policy`、`Permissions-Policy`）。最多 32 个，名称区分大小写不重复，值不允许控制字符。
- `cache_rules`：`Array<{ path: string; cache_control: string }>`，按声明顺序为匹配路径设置 `Cache-Control`。`path` 必须以 `/` 开头，支持精确路径（`/config.json`）或末尾通配（`/assets/*`）；最多 32 条。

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

说明：

- 两个字段在创建（`POST /frontend/deployments`）和更新（`PATCH /frontend/deployments/:id`）时均可设置；已激活站点更新后会立即重配网关路由，写入失败会回滚到旧路由。
- `cache_rules` 生效于未被默认静态资源路由（如 `/assets/*` 的 `immutable` 缓存）接管的路径；`/` 与 `*.html` 的默认 `no-cache` 可被显式规则覆盖。
- 响应头由网关叠加在默认安全头（`X-Content-Type-Options`、`Referrer-Policy`）之上，不改变缓存头处理。

### 删除部署

```bash
DELETE /v1/projects/:ref/frontend/deployments/:id
```

### 获取构建日志

```bash
GET /v1/projects/:ref/frontend/deployments/:id/logs
```

### 设置环境变量

```bash
PUT /v1/projects/:ref/frontend/deployments/:id/env
```

**请求体：**
```json
{
  "env_vars": {
    "VITE_API_URL": "https://new-url.supabase.co",
    "VITE_ANON_KEY": "new-key"
  }
}
```

### 添加自定义域名

```bash
POST /v1/projects/:ref/frontend/deployments/:id/domains
```

**请求体：**
```json
{
  "domain": "www.myapp.com"
}
```

### 删除自定义域名

```bash
DELETE /v1/projects/:ref/frontend/deployments/:id/domains/:domain
```

### 获取支持的框架

```bash
GET /v1/projects/:ref/frontend/frameworks
```

**响应示例：**
```json
{
  "frameworks": [
    {
      "id": "react",
      "name": "React",
      "defaults": {
        "build_command": "npm run build",
        "output_dir": "dist",
        "install_command": "npm install",
        "node_version": "20",
        "health_check_path": "/",
        "is_ssr": false
      }
    },
    {
      "id": "nextjs",
      "name": "NextJS",
      "defaults": {
        "build_command": "npm run build",
        "output_dir": ".next",
        "install_command": "npm install",
        "node_version": "20",
        "is_ssr": true
      }
    }
  ]
}
```

## 部署示例

### SvelteKit 部署模式

- SSR 项目使用 `framework: "sveltekit"`，并在 `svelte.config.js` 中配置
  `@sveltejs/adapter-node`。SupaCloud 会校验 `build/index.js`，保留
  `package.json` 与已安装的生产依赖，并通过 Node 启动服务。
- SSG/SPA 项目使用 `framework: "sveltekit-static"`，并配置
  `@sveltejs/adapter-static`。产物由 Pingap 直接托管，不启动 SSR 进程。
- SSR 默认探测 `/`；可以通过 `health_check_path` 改成 `/healthz`、
  `/ready` 等应用路由。任意非 5xx 响应表示进程已经就绪。
- SvelteKit SSR service 会信任 Pingap 注入的 `x-forwarded-proto`、
  `x-forwarded-host` 和 `x-forwarded-port`，以便 form actions、重定向和
  服务端 URL 推导使用外部访问地址。

如果 SvelteKit 项目只提供 `+server.ts` API 路由，也可以部署为 Edge
Function：使用 `@supacloud/function-adapter/sveltekit-adapter`，并在函数配置
中设置 `framework: "sveltekit-function"`。该模式不托管页面、静态资源或长
生命周期 SSR 进程；完整应用仍使用上面的 `sveltekit` Hosting 模式。

### 1. 创建并部署 React 应用

```bash
curl -X POST http://localhost:9090/v1/projects/my-project/frontend/deployments \
  -H "Authorization: Bearer $MASTER_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{
    "name": "my-react-app",
    "framework": "react",
    "domain": "myapp.example.com",
    "env_vars": {
      "VITE_API_URL": "https://my-project.supabase.co",
      "VITE_ANON_KEY": "your-anon-key"
    }
  }'
```

### 2. 从 Git 部署 Next.js 应用

```bash
curl -X POST http://localhost:9090/v1/projects/my-project/frontend/deployments/abc12345/deploy/git \
  -H "Authorization: Bearer $MASTER_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{
    "git_url": "https://github.com/user/my-nextjs-app.git",
    "branch": "main"
  }'
```

### 3. 上传 ZIP 文件部署

```bash
curl -X POST http://localhost:9090/v1/projects/my-project/frontend/deployments/abc12345/deploy/upload \
  -H "Authorization: Bearer $MASTER_TOKEN" \
  -H "Content-Type: application/zip" \
  --data-binary @my-app.zip
```

### 4. 配置 Vue 应用

```bash
curl -X POST http://localhost:9090/v1/projects/my-project/frontend/deployments \
  -H "Authorization: Bearer $MASTER_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{
    "name": "my-vue-app",
    "framework": "vue",
    "build_command": "npm run build",
    "output_dir": "dist",
    "install_command": "npm install",
    "node_version": "20"
  }'
```

## 环境变量

部署时可以设置环境变量，这些变量在构建和运行时可用：

### Vite 项目

```env
VITE_API_URL=https://my-project.supabase.co
VITE_ANON_KEY=your-anon-key
VITE_SUPABASE_URL=https://my-project.supabase.co
```

### Next.js 项目

```env
NEXT_PUBLIC_API_URL=https://my-project.supabase.co
NEXT_PUBLIC_ANON_KEY=your-anon-key
NEXT_PUBLIC_SUPABASE_URL=https://my-project.supabase.co
```

### Nuxt 项目

```env
NUXT_PUBLIC_API_URL=https://my-project.supabase.co
NUXT_PUBLIC_ANON_KEY=your-anon-key
NUXT_PUBLIC_SUPABASE_URL=https://my-project.supabase.co
```

## 自定义域名

### 添加自定义域名

```bash
curl -X POST http://localhost:9090/v1/projects/my-project/frontend/deployments/abc12345/domains \
  -H "Authorization: Bearer $MASTER_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{
    "domain": "www.myapp.com"
  }'
```

### DNS 配置

添加自定义域名后，需要在 DNS 提供商处配置 CNAME 记录：

| 类型 | 主机记录 | 记录值 |
|------|---------|---------|
| CNAME | www | abc12345.my-project.example.com |
| CNAME | @ | abc12345.my-project.example.com |

## 构建状态

| 状态 | 说明 |
|------|------|
| `pending` | 部署已创建，等待构建 |
| `building` | 正在构建中 |
| `success` | 构建成功，已部署 |
| `failed` | 构建失败 |

## Pingap 路由

系统会在部署构建成功后，通过 SupaCloud Pingap API 为默认域名和自定义域名创建托管路由。
默认域名格式为 `<部署ID>.<项目ref>.<BASE_DOMAIN>`；静态站点由 Pingap 直接提供文件服务，
SSR 站点则由 Pingap 反向代理到对应的受管进程。无需安装或维护 Nginx。

## 前端发布版本指针

不可变静态发布激活后，托管域名会提供同源、只读的当前发布指针：

```text
GET /.well-known/supacloud-frontend-release
Cache-Control: no-store
Content-Type: application/json; charset=utf-8

{"schema":"supacloud.frontend-release-pointer.v1","release_id":"<64位sha256>"}
```

该指针只用于发现新旧版本，不包含项目配置、环境变量或凭据。HTML 与 SPA fallback 继续使用
`no-cache`，内容哈希资源继续使用 `immutable` 长缓存；不要为了更新提示把静态资源改成
`no-store`。

浏览器在应用启动时调用一次即可，默认开箱即用：

```ts
import { watchFrontendRelease } from "@supacloud/app/browser";

const watcher = watchFrontendRelease();

// 应用销毁时停止；普通 SPA 也可以不处理，页面刷新后自然结束。
watcher.stop();
```

默认 `autoReload: "safe"`：

- 页面在后台时，发现新发布立即刷新；
- 页面在前台时，静默等待 30 秒；期间没有键盘/鼠标/滚动活动，且没有输入框焦点、
  打开的弹窗、上传/任务中标记时自动刷新；
- 以下 DOM 标记会阻止自动刷新，等条件解除或页面转入后台后再刷新：
  - `dialog[open]`
  - `[aria-modal="true"]`
  - `[data-supacloud-unsaved="true"]`
  - `[data-supacloud-busy="true"]`
- 应用仍可通过 `onUpdate` 或 `supacloud:frontend-update-available` 事件展示自己的提示；
  不需要提示时无需任何回调；
- 需要完全禁用自动刷新时显式设置 `autoReload: "never"`。

```ts
window.addEventListener("supacloud:frontend-update-available", (event) => {
  console.info("new frontend release", event.detail.releaseId);
});
```

Legacy 静态部署、SSR 和反向代理部署没有不可变 `release_id`，不会暴露该指针。

## 不可变发布保留与清理

不可变 release 默认持续保留；需要回收历史存储时使用受控清理接口，而不是手工删除目录：

```text
POST /v1/projects/:ref/frontend/deployments/:id/releases/prune
Content-Type: application/json

{"keep":20,"dry_run":true}
```

`keep` 为 1–1000 的整数，`dry_run` 必须显式提供且省略时不会被推断。清理始终保留当前生效
release、激活 journal 记录的上一次回滚目标，以及按创建时间最新的 `keep` 个 release；
存在未完成激活或进行中的 blob 上传（包括其他 Management API 实例通过 staging lease 持有的上传）时返回 409；
崩溃残留的过期 staging 租约不会永久阻塞清理。`dry_run: true` 只返回候选 release 与可回收
字节数；`dry_run: false` 会先完整校验保留 release，删除候选 release 目录，再回收不再被
任何保留 release 引用的 blob，并在回执的 `blob_gc` 中返回 GC 结果。

CLI 默认即 dry-run，只有显式 `--apply` 才会执行删除：

```bash
supacloud frontend prune_releases --ref abc123 --id web --keep 20
supacloud frontend prune_releases --ref abc123 --id web --keep 20 --apply
```

## 目录结构

```
/var/supacloud/frontends/
├── my-project/
│   ├── abc12345/
│   │   ├── deployment.json
│   │   ├── source/
│   │   │   ├── package.json
│   │   │   ├── src/
│   │   │   └── node_modules/
│   │   └── build/
│   │       ├── index.html
│   │       ├── assets/
│   │       └── ...
```

## 故障排除

### 构建失败

1. 查看构建日志：
```bash
curl http://localhost:9090/v1/projects/my-project/frontend/deployments/abc12345/logs \
  -H "Authorization: Bearer $MASTER_TOKEN"
```

2. 检查 Node.js 版本是否正确
3. 验证 `package.json` 中的构建命令是否存在

### 自定义域名无法访问

1. 检查 DNS 配置是否正确
2. 确认域名指向正确的 CNAME
3. 检查防火墙规则是否允许 80 端口

### SSR 应用部署问题

对于 SSR 应用（Next.js、Nuxt 等）：

1. 确保应用支持静态导出
2. 检查 `output_dir` 配置是否正确
3. 验证环境变量是否正确设置

## 运行时公开配置、Vite 构建门禁与产物冒烟

### 1. 一次构建、多环境运行时公开配置（`/_supacloud/runtime-config.json`）

在 `supacloud.json` 中启用 `frontend.runtimeConfig: true` 后，离线 CI 无需把环境相关的 OAuth/SupAuth `client_id` 或 `ci-placeholder-*` 占位值硬编码进前端 JS bundle：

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

- 发布时（包括 `--skip-build` 复用同一份 CI 构建产物），CLI 会按目标环境生成 `dist/_supacloud/runtime-config.json`（自动配置 `Cache-Control: no-store`，并拒绝任何 `service_role` 密钥或 `ci-placeholder-*` 占位符）。
- `@supacloud/compiler` 会从 `supacloud.config.ts` 的 `envSchema` 自动生成 `generated/client-env.ts`（内置 `loadSupacloudRuntimeConfig()` 与 `readClientEnv()`）和 `generated/vite-env.d.ts`，并在编译期执行 `SC4246`（禁止业务代码散落直读 `import.meta.env`）、`SC4247`（拦截 `.svelte` 等源码对已知 CJS 包的裸默认导入）与 `SC4248`（检查 `vite-env.d.ts` 漂移）。
- 部署预检（`hosted-compat-preflight`）会同时拦截 `placeholder_oauth_client_id`、`unregistered_oauth_client_id`（对照目标项目已注册 OAuth 客户端）以及 CI 配置（`.cnb.yml` / `.github/workflows`）与 `package.json#packageManager` 的 Bun 运行时版本漂移（`ci_runtime_version_drift`）。

### 2. 官方 Vite 治理插件（`@supacloud/compiler/vite`）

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

该插件将所有已声明的公开变量统一注入 `define`（消除 dev 与 build 取值不一致），让 Vite dev 中间件与生产构建 `emitFile` 共用同一份 `/llms.txt` 与 `/.well-known/model-context.json` Agent 发现资产，将未登记构建告警（如 `INEFFECTIVE_DYNAMIC_IMPORT`）升级为硬失败，并强制校验单 JS chunk 体积上限。

### 3. 离线生产构建产物与 OIDC 登录冒烟（`supacloud app smoke`）

```bash
supacloud app smoke \
  --lite-url http://127.0.0.1:54321 \
  --dist-dir ./dist \
  --max-js-chunk-bytes 614400 \
  --reject-dist-placeholders \
  --verify-agent-discovery \
  --oidc-client-id a8098c1a-f86e-11da-bd1a-00112444be1e \
  --browser-smoke
```

## 最佳实践

1. **使用环境变量**：敏感信息（API 密钥）通过环境变量传递，不要硬编码
2. **优化构建**：配置适当的构建命令以优化生产构建
3. **设置缓存头**：静态资源会自动配置长期缓存
4. **监控日志**：定期检查构建日志以发现潜在问题
5. **使用 CI/CD**：结合 Git 部署实现自动化部署流程

# SupaCloud Lite

[中文](#中文) | [English](#english)

---

## 中文

SupaCloud Lite 是一个面向单项目部署的 Bun 原生 Supabase 兼容后端。它使用 PGlite 在进程内运行 PostgreSQL，并实现 Supabase 客户端依赖的 REST、Auth、Storage、Realtime 和 Edge Functions 协议。

V1 的目标不是复刻完整 Supabase 平台控制面，而是让现有应用在尽量少改代码的前提下，使用官方 `@supabase/supabase-js` 连接一个轻量、本地、无 Docker 的后端。

### 状态

- 运行时：npm 包需要 Bun 1.4.4+；单二进制发行版已内嵌 Bun 和 PGlite 资源
- 数据库：PGlite 0.6.3（PostgreSQL 19），或 native PostgreSQL 19（默认下载 Theseus 19.0.0）
- 项目模型：单进程、单项目，内部 project ref 固定为 `local`
- 客户端：直接使用官方 `@supabase/supabase-js`
- 数据目录：`.supacloud-lite/db`
- 对象存储：默认使用 `.supacloud-lite/storage`，也可切换为内存或远端 S3
- 密钥文件：`.supacloud-lite/secrets.json`，权限为 `0600`

### 快速开始

```bash
bun add @supacloud/lite
bunx supacloud-lite start
```

也可以从 GitHub Release 下载当前平台的 `supacloud-lite-*` 单二进制。该文件不需要预装 Bun、Node、npm 或 Docker：

```bash
chmod +x ./supacloud-lite-linux-x64
./supacloud-lite-linux-x64 start --project-dir /path/to/project
```

单二进制仍读取项目的 `supabase/` 目录，并在项目外部写入 `.supacloud-lite/` 持久化状态；它不包含 Web 控制台或 Supabase Studio。Linux x64/arm64、macOS x64/arm64 和 Windows x64 分别使用独立产物，不能跨操作系统或 CPU 架构混用。

获取匿名 key：

```bash
bunx supacloud-lite keys
```

仅在服务端确实需要绕过 RLS 时打印 `service_role` key：

```bash
bunx supacloud-lite keys --service-role
```

客户端代码无需切换到专有 SDK：

```ts
import { createClient } from '@supabase/supabase-js'

const supabase = createClient('http://127.0.0.1:54321', process.env.SUPACLOUD_LITE_ANON_KEY!)

const { data, error } = await supabase.from('todos').select('*')
```

### 项目约定

SupaCloud Lite 直接读取现有 Supabase CLI 目录：

```text
supabase/
  config.toml
  migrations/*.sql
  seed.sql
  functions/<name>/index.ts
  functions/.env
  webhooks.json
```

`config.toml` 当前支持 Auth、API schema/max rows、Storage bucket/size limit、seed 和 function entrypoint 等常用配置。

#### Function 框架契约（Elysia / Hono）

Function 默认导出 fetch 函数，也支持框架路由器对象——Elysia 实例（`handle()`）与 Hono 应用（`fetch()`），与 SupaCloud Edge Runtime 的契约一致：

```ts
// functions/api/index.ts
import { Elysia } from 'elysia'

export default new Elysia()
  .get('/', () => ({ ok: true }))
  .get('/cases/:id', ({ params }) => params)
```

框架路由器按 function-local 路径接收请求（`/functions/v1/api/cases/42` → `/cases/42`），与生产 Edge Runtime 的 `toFunctionLocalUrl` 行为一致；普通 fetch 函数与不带 `routes` 的 `{ fetch }` 对象保持原有完整 URL 不变。也可在 `config.toml` 显式声明：

```toml
[functions.api]
framework = "elysia"   # fetch（默认）| elysia | hono
```

注意：浏览器预检（OPTIONS）会转发给框架应用，框架函数应自行挂载 CORS（如 `@elysiajs/cors`），与生产 Edge Runtime 行为一致。

函数的依赖由 `Bun.build` 在加载时打包：相对导入以导入文件为基准；本地函数代码中的裸包名与 `npm:` 说明符从项目的 `node_modules` 解析（如 `npm:@scope/pkg@1.2.3/subpath`）。显式版本必须是匹配已安装包的 semver 版本或范围；使用 dist-tag 时通过 `bun add <包名>@<tag>` 安装，再使用不带版本的导入。缺少依赖时打包会报错，不会经 CDN 下载 npm 包。`https://` URL 导入仍在首次加载时抓取并缓存到临时目录。

#### Function 限制与能力声明

`[functions.<name>]` 可声明运行限制（limits）与能力（capabilities），字段与生产 Edge Runtime Manifest v2 一一对应：

```toml
[functions.api]
timeout_ms = 15000                        # limits.timeout_ms
max_request_body_bytes = 1048576          # limits.max_request_body_bytes
max_response_body_bytes = 524288          # limits.max_response_body_bytes
wait_until_timeout_ms = 2000              # limits.wait_until_timeout_ms
max_heap_bytes = 134217728                # limits.max_heap_bytes（校验，不强制隔离）
outbound_hosts = ["api.example.com"]      # capabilities.outbound_hosts
secrets = ["OPENAI_API_KEY"]              # capabilities.secrets
background = true                         # capabilities.background
```

| config.toml 字段 | 类型 | 语义 | 生产 Edge Runtime 对应 |
| --- | --- | --- | --- |
| `timeout_ms` | integer | 单次调用超时；超时返回 504 并 abort 请求 | `limits.timeout_ms` |
| `max_request_body_bytes` | integer | 请求体上限；content-length 超限返回 413，无长度声明的流式 body 超限则中断读取 | `limits.max_request_body_bytes` |
| `max_response_body_bytes` | integer | 响应体上限；content-length 超限直接替换为 502，流式 body 超限则在传输中截断（状态行已提交，客户端看到流中断） | `limits.max_response_body_bytes` |
| `wait_until_timeout_ms` | integer | 响应返回后等待 `EdgeRuntime.waitUntil` 后台任务的最长时间；超时不再等待（任务继续运行，记录警告） | `limits.wait_until_timeout_ms` |
| `max_heap_bytes` | integer | 1 字节到 512 MiB。strict 模式拒绝非法值。Lite 没有 Worker 隔离，不会按该值采样堆或回收进程 | `limits.max_heap_bytes` |
| `outbound_hosts` | string[] | `fetch` 出站 host 白名单（精确匹配，不含端口）；loopback（localhost/127.0.0.1/::1）始终放行，未声明的 host 直接抛错 | `capabilities.outbound_hosts` |
| `secrets` | string[] | 函数可见的环境变量白名单：基础三键（`SUPABASE_URL`/`SUPABASE_ANON_KEY`/`SUPABASE_SERVICE_ROLE_KEY`）+ 声明的 key，通过 `ctx.env` 提供 | `capabilities.secrets` |
| `background` | boolean | 是否允许 `EdgeRuntime.waitUntil`；设为 `false` 时调用抛出与生产一致的错误 | `capabilities.background` |

`EdgeRuntime.waitUntil(promise)` 注册跨响应的后台任务：响应照常返回，任务在响应后等待 allSettled（上限 `wait_until_timeout_ms`），任务中再次调用 `waitUntil` 的嵌套任务同样被追踪。Lite 面向本地开发默认**允许** `waitUntil`（向后兼容）；生产 Edge Runtime 需要声明 `background` capability。`backend.close()` 不等待仍在漂移的后台任务。

与生产的差异：Lite 面向本地开发，未声明时默认**不限制**（不包 fetch、env 全量可见）；生产 Edge Runtime 有 900s 超时与 30MB 请求体的默认上限。OPTIONS 预检与正常请求走同一路径、受同一组限制约束。

#### Auth 运行方式

Lite 不下载、安装或启动独立的 GoTrue 进程。`/auth/v1/*` 由同一个 Bun 进程中的内置 Auth 实现处理，并与该 Lite 项目的 PGlite `auth` schema 共享生命周期；这避免了 sidecar 的配置、端口和会话一致性负担。

Auth 默认启用。如项目不需要客户端登录接口，可在 `supabase/config.toml` 中关闭该路由：

```toml
[auth]
enabled = false
```

关闭后 `/auth/v1/*` 返回 `404`，但不会把 Lite 变成完整 GoTrue 运行时，也不会自动移除已有的 `auth` schema 或 API key。需要完整 GoTrue 行为、多项目鉴权或独立鉴权进程时，应使用完整 SupaCloud 平台。

在 loopback 地址启动时，Lite 会启用兼容 `signInWithOtp({ phone })` / `verifyOtp({ type: 'sms' })` 的本地短信收件箱，可在 `/sms-inbox` 查看验证码。短信收件箱与邮件收件箱独立、内存有界，绑定到非 loopback 地址时绝不会挂载。网络暴露的嵌入式用法必须显式注入 `BackendConfig.smsSender`；Lite 没有会把验证码写入控制台的生产 fallback。

手机号必须是 E.164 格式。短信验证码在数据库中保存为域分离的 keyed-HMAC，单次兑换、最多五次错误、按可信连接 IP/手机号指纹限流，并默认对同一手机号执行 60 秒持久化发送冷却。自定义 sender 的异常只返回净化错误，不记录手机号、验证码、短信正文或供应商响应。

`signInWithSSO()` 可通过已配置的 OAuth/OIDC provider 使用。provider 名称可通过
`provider_id` 传入，也可以在 `[auth.external.<provider>]` 中配置
`sso_domains = ["example.com"]` 后按邮箱域名解析：

```toml
[auth.external.acme]
enabled = true
client_id = "acme-client"
secret = "replace-me"
authorize_url = "https://idp.example.com/authorize"
token_url = "https://idp.example.com/token"
userinfo_url = "https://idp.example.com/userinfo"
sso_domains = ["acme.example"]
```

这只提供 GoTrue-compatible 的 SSO 入口并复用 Lite 的 OAuth/PKCE callback；
它不会实现 SAML assertion、企业 IdP 管理或未配置 provider 的自动发现。

### 新版应用兼容

Lite 支持平铺 SQL 与 `时间戳目录/migration.sql`，执行前检查重复版本和已应用 SQL 的内容漂移；目标绑定复用 `@supacloud/db`，`migrate --json` 可输出不含参数值的校验记录。`--runtime-mode strict` 对齐函数默认限制并拒绝无效配置、缺失函数和未声明的后台任务。`max_heap_bytes` 接受与生产 Edge Runtime 相同的 1 字节到 512 MiB 声明；strict 模式拒绝非法值。Lite 在进程内执行函数，不按该预算采样堆或回收进程。

`/graphql/v1` executes Hasura-shaped reads as SQL under the caller role and RLS. It does not require `pg_graphql`. Mutations, aggregates, subscriptions, and Relay documents are rejected. See the English GraphQL paragraph below.

`doctor --production` 在能力报告之外检查单机生产阻断项和运维义务：strict 运行时、非内存存储、外部身份同源代理、公开地址、数据库/存储目录隔离、状态目录位置和快照新鲜度。阻断项使命令以非零退出码结束；警告项表示必须由部署方承担的运维责任（例如 S3 对象不在快照内、PGlite 容量验证、TLS 必须由反代终止）。

外部 SupAuth 可通过 `createSupAuthLiteIdentity` 复用 `@supacloud/elysia` 的验证和业务侧本地用户映射；本地 Auth 仍是默认模式。外部模式不会把本地令牌降级当成 SupAuth，也不会根据请求头授予权限。

如果浏览器应用与身份服务不同源，且身份服务没有为业务域名开放 CORS，可在 Lite 前面启用受限的同源 OAuth 反代：

```sh
supacloud-lite start \
  --external-auth-proxy-issuer https://auth.example.com/auth/v1 \
  --external-auth-proxy-redirect-origin https://app.example.com
```

反代只接受 `/auth/v1/oauth/token`（POST）、`/auth/v1/oauth/userinfo`（GET）和
`/auth/v1/logout`（GET/POST），不会转发 cookie、`x-forwarded-*` 或任意上游地址。
授权请求仍由浏览器顶层跳转到身份服务；应用端把 token/userinfo 指向 Lite 同源地址。
嵌入宿主也可以直接调用 `createExternalAuthProxy()`。

完整配置、边界和回归方法见仓库文档 `docs/lite-runtime-compatibility.md`。性能基线可在源码目录运行 `bun run benchmark`，native 模式加 `--native`。

### CLI

```text
supacloud-lite start [--json] [--studio] [--apphost]
supacloud-lite dev [--json] [--studio] [--apphost] [--types-output <path>]
supacloud-lite handoff
supacloud-lite complete [--json] [--module-file supabase/db/modules.ts]
supacloud-lite migrate
supacloud-lite status
supacloud-lite keys [--service-role]
supacloud-lite auth create-user --email <email> --password-stdin [--email-confirm] [--json]
supacloud-lite auth dev-tokens [--users userA,userB,admin] [--json]
supacloud-lite gen types [-o database.types.ts]
supacloud-lite db reset
supacloud-lite db diff [-f migration_name]
supacloud-lite db pull [migration_name] [--baseline]
supacloud-lite db check [--module-file supabase/db/modules.ts]
supacloud-lite snapshot create [-o backup.tar.gz]
supacloud-lite snapshot restore <backup.tar.gz> [--force]
supacloud-lite upgrade [-o pre-upgrade.tar.gz]
supacloud-lite inspect
supacloud-lite doctor [--json] [--production]
supacloud-lite import --from <supabase-project> [--json]
supacloud-lite compat [--json]
supacloud-lite version
```

`import` 把本地 Supabase 项目的 config、migrations、seed / `import/data.sql`、Auth 用户、Storage 对象和 Functions 导入 Lite，并打印验收清单。无法在本机核对的行保持未勾选并写明原因。这不是部署。详见 `docs/supabase-import-lab.md`。

首次初始化或 state 目录不存在/为空时，先运行 `supacloud-lite migrate`。`db reset` 只接受已经初始化且保留有效 `secrets.json` 标记的 state；它不会为 reset 创建或覆盖项目 secrets。当本机已有 `supacloud-lite start` / `dev` 在该数据目录运行时，`migrate`、`complete`、`db check`、`db reset`、`gen types`、`inspect`、`auth create-user`、`auth dev-tokens` 会自动通过 Loopback Control RPC（`.supacloud-lite/control.json`）在运行中实例内执行并刷新 schema cache，无需停服；仍直接打开数据目录的命令（`db diff`、`db pull`、`snapshot`）继续保持排他锁。`dev` 模式还会监听 `supabase/functions/**`、`supabase/migrations/*.sql`、`supabase/config.toml` 与 `*.zmodel` 实现热重载与 `database.types.ts` 自动刷新。

#### 创建本地 Auth 账号与 dev-tokens

支持在停服离线或 `start`/`dev` 运行中（自动走 Loopback Control RPC）创建本地用户：

```sh
supacloud-lite auth create-user --project-dir ./my-project \
  --email operator@example.com --password-stdin --email-confirm --json < /secure/password.txt
```

在非 `strict` 本地开发模式下，可通过 `supabase/config.toml` 的 `[lite.dev] seed_users = ["userA", "userB", "admin"]` 声明测试身份，或一键签发仅含 `authenticated` 角色的开发 JWT（绝不返回 `service_role`）用于多用户 RLS 验证：

```sh
supacloud-lite auth dev-tokens --project-dir ./my-project --json
```

不要将密码写进命令行参数或 shell 历史；文件应限制为当前用户可读，并按自己的凭据管理流程清理。命令只接受 stdin 的一行 UTF-8 密码（最多 4096 字节），移除末尾一个 LF/CRLF，保留空格。交互终端输入和 `--password` 参数会被拒绝。

这是离线、本地账号创建操作，不连接远程 Auth API，不执行待应用的业务迁移、seed、函数或 webhook；请先用 `migrate` 初始化应用 schema。即使关闭公开注册，也可以由本机管理员创建账号。邮箱默认未确认；只有管理员已核实邮箱时才加 `--email-confirm`。未确认账号能否登录仍受项目的邮箱确认配置控制，命令不会发送确认邮件。

命令遵守有效密码长度策略，拒绝重复邮箱（不覆盖密码）、`--memory`、禁用 Auth、外部身份模式及占用中的数据目录。输出仅含用户 ID、邮箱和确认状态，不含密码、项目密钥或登录 token。该账号使用普通 `authenticated` 角色；业务权限仍由应用自己的成员关系和 RLS 管理。

`db diff` / `db pull` 只读检查现有数据库，不会初始化 live backend 或自动应用待执行迁移；已应用历史必须与本地迁移精确一致。生成的 DDL 先在不含 seed 的临时影子数据库中重放并核对受支持的 Catalog。检测到不能完整重建的 view/function/trigger/policy、权限、RLS 或非追加 enum 变更时拒绝生成，改用官方 Supabase pg-delta；这不是完整 PostgreSQL Catalog 覆盖。

`db pull` 默认写入 `.supacloud-lite/schema-drafts`，不修改迁移账本。仅对已审核且已存在于数据库的变更使用 `--baseline`：它记录账本而不执行 DDL，提交确认后才发布到迁移目录，禁止覆盖已有文件。若失败后留下 `.sql.pending`，停止启动/迁移，保留文件并检查对应账本版本与 SQL；只有确认匹配提交后才能发布该文件。不要猜测提交结果或直接重放捕获的 DDL。库调用方在 `baseline: false` 时也应把 `migrationsDir` 指向草稿目录。恢复步骤及文件/数据库非原子边界见仓库 `docs/select-agent-backend.md`。

`db check` 是只读治理命令：加载 `@supacloud/db` 的 `defineDatabaseModule` 清单（默认 `supabase/db/modules.ts`），对声明的 SQL 源做静态 lint，并把声明的表/RLS 策略/RPC/授权与 Lite 数据库的真实 Catalog 对账（pg_policy、pg_proc、grants）。存在 error 级问题（声明缺失、RLS 未启用、security definer 未固定 search_path、PUBLIC 授权）时以非零退出码结束，可接入 CI；不会修改数据库。

通用参数：

- `--project-dir`：包含 `supabase/` 的项目目录
- `--host` / `--port`：监听地址和端口
- `--api-url`：对外 API URL，用于 Auth issuer、OAuth callback、邮件链接和 Functions 环境
- `--site-url`：前端站点 URL，用作 Auth 默认跳转目标
- `--state-dir`：Lite 状态根目录
- `--data-dir`：PGlite 数据目录
- `--storage-dir`：对象存储目录
- `--storage-backend`：`fs`、`memory` 或 `s3`
- `--s3-prefix`：远端 S3 对象 key 前缀
- `--memory`：使用内存数据库

环境变量：

- `SUPACLOUD_LITE_HOST`
- `SUPACLOUD_LITE_PORT`
- `SUPACLOUD_LITE_API_URL`
- `SUPACLOUD_LITE_SITE_URL`
- `SUPACLOUD_LITE_STATE_DIR`
- `SUPACLOUD_LITE_DATA_DIR`
- `SUPACLOUD_LITE_STORAGE_DIR`
- `SUPACLOUD_LITE_STORAGE_BACKEND`：`fs`（默认）、`memory` 或 `s3`
- `SUPACLOUD_LITE_S3_PREFIX`：S3 对象 key 前缀，可被 `--s3-prefix` 覆盖
- `SUPACLOUD_LITE_S3_ENDPOINT_ACCESS_KEY_ID` / `SUPACLOUD_LITE_S3_ENDPOINT_SECRET_ACCESS_KEY`：启用入站 `/storage/v1/s3` 的 SigV4 凭据，必须成对设置
- `SUPACLOUD_LITE_S3_ENDPOINT_REGION`：入站 S3 期望的 SigV4 region，默认 `us-east-1`
- `SUPACLOUD_LITE_S3_ENDPOINT_BUCKETS`：逗号分隔的入站 S3 bucket allowlist；为空表示项目内全部 bucket
- `SUPACLOUD_LITE_POSTGRES_MIRROR`：native 引擎下载 PostgreSQL 发布包时使用的 HTTPS 镜像前缀，例如 `https://ghproxy.net/`
- `SUPACLOUD_LITE_ENGINE`：`pglite`（默认）或 `native`
- `SUPACLOUD_LITE_REPLICATION_PROFILE`：仅支持显式值 `powersync`，且仅用于 native 引擎
- `SUPACLOUD_LITE_REPLICATION_HOST` / `SUPACLOUD_LITE_REPLICATION_PORT`：PowerSync 数据库监听地址和端口，默认 `127.0.0.1:54322`
- `SUPACLOUD_LITE_REPLICATION_ALLOW_CIDRS`：逗号分隔的 PowerSync 客户端 CIDR allowlist
- `SUPACLOUD_LITE_POWERSYNC_TABLES`：逗号分隔、带 schema 的 publication 表 allowlist
- `SUPACLOUD_LITE_POWERSYNC_PASSWORD`：独立 replication role 密码，至少 32 字符；不支持 CLI 密码参数
- `SUPACLOUD_LITE_REPLICATION_TLS_CERT_FILE` / `SUPACLOUD_LITE_REPLICATION_TLS_KEY_FILE`：非 loopback 监听必需
- `SUPACLOUD_LITE_JWT_SECRET`
- `SUPACLOUD_LITE_VAULT_KEY`

native 引擎首次运行会下载约 12 MB 的 Theseus PostgreSQL 发布包并缓存在 `~/.cache/supacloud-lite`。网络无法直连 GitHub 时，可设置镜像前缀；Lite 会把完整上游 URL 追加到该前缀，并在解压执行前继续校验固定或上游发布的 SHA-256。镜像不能包含 URL 凭据、query 或 fragment；除 loopback 测试地址外必须使用 HTTPS。

```bash
SUPACLOUD_LITE_POSTGRES_MIRROR=https://ghproxy.net/ supacloud-lite migrate --engine native
```

使用远端 S3 时，启动前设置 `SUPACLOUD_LITE_STORAGE_BACKEND=s3`，并按 Bun S3 约定提供 `S3_BUCKET`、`S3_ACCESS_KEY_ID`、`S3_SECRET_ACCESS_KEY`、`S3_ENDPOINT`、`S3_REGION` 等变量；也支持对应的 `AWS_*` 变量。CLI 不接受密钥参数，避免凭据出现在进程列表中。

S3 模式下 `db reset` 会被拒绝，因为 Lite 不能把数据库元数据清理与远端对象删除做成原子操作；需要先明确处理远端 bucket/prefix，再切回本地或内存存储执行重置。

网络暴露时必须提供足够强的 JWT secret 和独立 vault key。默认生成的密钥适合单机项目；不要把 `.supacloud-lite/secrets.json` 提交到版本库。

### Windows 内嵌终端排障

Lite 需要 Bun 读取已安装的 `dist/cli.js`、项目配置和 PGlite WASM 文件。若在 TRAE 等 IDE 内嵌 PowerShell 中出现 `EPERM reading`，先在同一终端运行最小文件读取测试：

```powershell
Set-Content .\bun-read-test.js 'console.log("ok")'
bun .\bun-read-test.js
```

如果这个不含 Lite 的命令也返回 `EPERM`，故障发生在 Bun 启动应用之前，Lite 无法在应用代码内绕过宿主终端的文件访问限制。请切换到系统 PowerShell 或 Windows Terminal；随后升级到当前稳定版 Bun，并检查 IDE 沙箱、终端隔离和安全软件策略。`node` 能读取同一文件不代表 Bun 进程获得了相同的宿主权限。修复环境后再运行 `npx supacloud-lite --help` 验证。

若最小测试成功而 Lite 仍失败，请保留完整错误、`bun --version`、终端类型和项目路径，再提交 Lite 问题。不要为绕过 `EPERM` 放宽项目目录的全局 ACL。

### 升级、快照与恢复

生产或持久化环境升级时，必须先停止当前 Lite 进程。npm 安装先更新项目锁定的依赖，再运行受控升级命令：

```bash
# 明确指定目标版本；不要在生产启动命令中隐式使用 @latest
bun add @supacloud/lite@0.2.0

# 自动创建升级前快照，然后执行尚未应用的 supabase/migrations
bunx supacloud-lite upgrade
```

单二进制安装需要先下载并校验候选文件，再由候选二进制迁移现有项目：

```bash
./supacloud-lite-new version
./supacloud-lite-new upgrade --project-dir /path/to/project
./supacloud-lite-new start --project-dir /path/to/project
```

替换程序文件与数据库迁移是两个独立动作。`upgrade` 不会联网、自我替换二进制或修改 `package.json`；它默认先把升级前快照写入 `.supacloud-lite/backups/pre-upgrade-<timestamp>.tar.gz`，快照成功后才执行尚未记录的 migrations 和 seed。升级失败时快照会保留，并打印恢复命令。需要回滚时，停止候选进程，用升级前快照恢复状态，再重新启动上一个已验证版本。

PGlite 0.6 将底层 PostgreSQL 从 18 升到 19，旧数据目录不能直接打开。npm 安装的 `upgrade` 会自动执行逻辑导出/恢复；单文件二进制需要先用 `bunx @supacloud/lite upgrade --project-dir <dir>` 迁移一次。详见 [PGlite 18 → 19 迁移说明](../../docs/lite-pglite18-to19-migration.md)。

旧版 Lite 曾在 `public` schema 中直接给 `anon`、`authenticated` 和 `service_role` 授予函数执行权。已有持久化项目可能仍保留这些 ACL 和默认 ACL。升级不会自动批量撤销，因为 PostgreSQL 不能可靠区分旧版 Lite 注入的权限与项目显式授权。升级后应先创建快照，再审计 `pg_proc.proacl` 和 `pg_default_acl`。如果确认三个角色的默认函数权限不是项目意图，请先在新 migration 中撤销它们，再为需要收紧的每个已有函数增加带完整签名的显式 `REVOKE` / `GRANT`。不要对整个 schema 的已有函数执行无差别 `REVOKE`。可丢弃的本地项目可以使用 `supacloud-lite db reset` 在新的默认权限上重放 migrations；仅重启旧状态不会清理历史 ACL。

```sql
select n.nspname, p.proname, pg_get_function_identity_arguments(p.oid), p.proacl
from pg_proc p
join pg_namespace n on n.oid = p.pronamespace
where n.nspname = 'public'
order by p.proname, pg_get_function_identity_arguments(p.oid);

select defaclrole, defaclnamespace, defaclobjtype, defaclacl
from pg_default_acl;

alter default privileges in schema public
  revoke execute on functions from anon, authenticated, service_role;
```

也可以单独创建可移植快照：

```bash
# 使用默认文件名和目录
bunx supacloud-lite snapshot create

# 指定输出位置
bunx supacloud-lite snapshot create -o ./backups/project-a.tar.gz
```

快照是一个 gzip 压缩的 tar 文件，包含：

- PGlite 数据目录；
- `fs` 模式的对象文件；
- `secrets.json`，用于保持 JWT、会话和 Vault 解密兼容；
- 快照格式、Lite 版本和 Storage backend 清单。

快照包含敏感密钥，输出文件在 Unix 系统上会设置为 `0600`；仍应按数据库备份级别加密、限制访问并设置保留周期。创建快照前必须停止 Lite。若检测到数据目录锁，命令会拒绝继续；只有确认进程已退出后才能人工删除陈旧锁。

恢复到新项目或空状态目录：

```bash
bunx supacloud-lite snapshot restore ./backups/project-a.tar.gz
```

目标状态目录非空时默认拒绝覆盖。确认要替换现有状态时显式使用：

```bash
bunx supacloud-lite snapshot restore ./backups/project-a.tar.gz --force
```

`--force` 不会直接删除旧数据，而是把旧状态目录重命名为 `.supacloud-lite.restore-<id>` 形式的回滚副本，并在输出中打印完整路径。验证新状态后再由运维人员清理该目录。

使用自定义 `--state-dir`、`--data-dir` 或 `--storage-dir` 时，创建和恢复必须传入相同参数。数据库与 Storage 目录不得重叠，也不能指向文件系统根目录或符号链接。

S3 模式的快照只包含数据库中的 Storage 元数据和密钥，不复制远端对象，也不会读取或保存 S3 凭据。恢复时必须传入 `--storage-backend s3`，并重新提供原 bucket/prefix 的环境变量；跨 bucket 迁移仍需使用对象存储自身的复制工具。

内存数据库没有可持久化的数据，因此 `snapshot` 和 `upgrade` 会拒绝 `--memory`。

### S3 兼容入口

设置 `SUPACLOUD_LITE_S3_ENDPOINT_ACCESS_KEY_ID` 和 `SUPACLOUD_LITE_S3_ENDPOINT_SECRET_ACCESS_KEY` 后，Lite 会在 `/storage/v1/s3` 挂载 SigV4 + XML 的 S3 协议入口。AWS SDK 使用 path-style endpoint：

```ts
const s3 = new S3Client({
  endpoint: 'https://example.com/storage/v1/s3',
  region: 'us-east-1',
  forcePathStyle: true,
  credentials: { accessKeyId, secretAccessKey },
})
```

支持 `ListBuckets`、Bucket 创建/HEAD/删除、`PutObject`、`GetObject`/Range、`HeadObject`、`DeleteObject`、`DeleteObjects`、`ListObjectsV2`、`CopyObject`、Presigned GET，以及最多 10000 个 part 的 multipart 上传。Multipart part 会先写入 StorageDriver 的临时 key，完成时按顺序合并；因此它适合单机 Lite，不是大规模并行对象组装服务。

S3 对象和 multipart 完成后的总大小上限为 64 MiB，同时遵守 bucket 的大小、MIME 类型限制及项目默认大小限制。Multipart 完成请求必须明确列出升序且不重复的 part；XML 请求体上限为 2 MiB。
项目最多保留 128 个活跃 multipart 上传、10000 个临时 part 和 256 MiB 临时数据。上传 24 小时后过期，启动和后续 multipart 请求会清理过期数据；删除 bucket 时也会清理其临时分片。

第一版明确限制：只支持 path-style，不支持 virtual-hosted-style、S3 ACL/Bucket Policy、Versioning、Object Lock、Replication、S3 Select 和 `STREAMING-*` SigV4 payload。S3 凭据是服务级凭据，默认绕过 RLS；需要隔离时用 `SUPACLOUD_LITE_S3_ENDPOINT_BUCKETS` 限定 bucket。S3 写入仍使用与普通 Storage API 相同的 bucket/object 元数据和 StorageDriver。

### 兼容范围

| 能力 | V1 状态 | 说明 |
| --- | --- | --- |
| `supabase.from()` | 已验证核心 | 自动测试覆盖 CRUD、过滤、RLS；嵌套关系、RPC 和高级 Postrust 语法属于实验性兼容 |
| `supabase.auth` | 已验证核心 | 由内置 Auth 实现而非独立 GoTrue 进程提供；自动测试覆盖邮箱密码、会话和 bcrypt；OTP/Magic Link、匿名用户、OAuth、MFA 属于实验性兼容 |
| `supabase.storage` | 已验证核心 | 覆盖上传下载、列表、删除、TUS/RLS、远端 S3 驱动，以及 Bun.Image 的 `contain`/`fill`、格式和质量变换子集；`cover` 明确不支持 |
| `supabase.channel()` | 已验证核心 | 自动测试覆盖 `postgres_changes`、DELETE RLS 隔离和事件快照校验；Broadcast、Presence 属于实验性兼容 |
| `supabase.functions.invoke()` | 已验证核心 | 自动测试覆盖 Bun.build、默认 handler、公开函数和同进程重启 |
| Supabase Queues / PGMQ | 已验证核心 | 提供 `pgmq_public` 的 `send`、`send_batch`、`read`、`pop`、`archive`、`delete` RPC；队列数据持久化在项目数据库（PGlite 或 native PostgreSQL）中 |
| Edge Functions `SupaCloud.pgredis` | 已验证核心 | 提供单项目持久 KV、TTL、原子 `getset`/`getdel`；绑定只在当前函数请求内可用 |
| Supabase migrations | 支持 | 按文件名排序，记录到 `supabase_migrations` |
| PostgreSQL RLS | 支持 | 使用 `anon`、`authenticated`、`service_role` 数据库角色执行 |
| Maker-Checker SQL | 支持 | 参考 migration 在 PGlite/native 自动测试中覆盖角色分离、行版本、幂等、非法跃迁和只增审计 |
| Commands / Artifacts | 支持 | 与完整 SupaCloud 使用相同 SQL contract；PGlite/native 均通过 `@supacloud/js` 端到端测试 |
| Logical Replication / PowerSync source | 有条件支持 | PGlite 不支持；native 仅在显式 `powersync` profile 下支持，默认关闭 |
| Postrust 完整线协议 | 部分支持 | 目标是常用 `supabase-js` 行为，不承诺所有 Postrust 边角行为 |
| PostgreSQL 扩展 | 默认扩展集 + Native 可扩展 | PGlite 默认包含 `pgvector`、实验性 PostGIS、`pg_textsearch`、官方 `pgmq` 及 Lite 原有扩展；Native 模式支持挂载与 PostgreSQL 主版本、操作系统和 ABI 匹配的 operator-managed 扩展安装 |
| Supabase Studio | 不支持 | V1 不提供管理 UI |
| 多项目控制面 | 不支持 | V1 每个进程只运行一个项目，可通过多个进程部署多个项目 |

RLS 表的 Realtime DELETE 无法在行删除后安全重放 SELECT policy，因此 V1 只向 `service_role` 订阅者发送这类 DELETE 事件。普通用户仍可收到通过逐行 RLS 校验的 INSERT/UPDATE 事件。

Postrust 的边缘语义补充：表和 view 的 `Prefer: count=planned` 和 `count=estimated` 都在当前角色与 JWT claims 的只读事务中读取最外层 `count(*)` 输入节点的 `Plan Rows`（该计数聚合节点本身恒为 1），保留过滤条件、RLS、inner embed、view 和查询本身的 GROUP BY 聚合。Lite 不直接读取全表 `pg_class.reltuples`；`estimated` 是保守的 planner 兼容实现，不实现 Postrust 按阈值切换精确计数的行为，估算值仍可能不准确。两者都只用于 GET/HEAD，结果仍写入 `Content-Range`。`Prefer: tx=rollback` 可包裹成功的 POST/PATCH/DELETE，返回与实际提交相同的状态和 representation，但事务最终回滚且不触发 CDC/webhook。其他 `Prefer` 值（`return`、`resolution`、`missing`）行为不变。

Realtime 也支持服务端 HTTP 广播：

```http
POST /realtime/v1/api/broadcast
apikey: <project-anon-key>
authorization: Bearer <access-token>
content-type: application/json

{"messages":[{"topic":"room:42","event":"notice","payload":{"text":"hello"},"private":false}]}
```

请求沿用 Realtime 的 `messages` 数组格式，单次最多 100 条，每条 `event` 最多 256 字节、`topic` 最多 256 字节、`payload` 最多 1 MiB。`private: true` 会按 `realtime.messages` 的 INSERT policy 校验调用者；整个批次先完成校验再发送，任一主题无写权限时返回 `403`，不会部分广播。成功返回 `202 {"message":"Broadcast sent"}`。该端点只做实时投递，不持久化消息；需要离线补偿时仍应使用数据库表或 outbox。

### Capability doctor 与 PowerSync profile

`doctor` 输出 Lite 自己的稳定能力契约，不复制完整 Management API：

```bash
supacloud-lite doctor --json
```

### PostgreSQL 扩展生态

默认 native 下载包使用 PostgreSQL 19（Theseus 19.0.0）。已有 PostgreSQL 17/18 数据目录和物理快照须继续通过 `--postgres-dir` 选择原主版本安装，完成逻辑迁移后才能使用 19；不能直接替换二进制打开旧数据。
参见 [PostgreSQL 17 → 18 迁移方案](../../docs/lite-postgres17-to18-migration.md) 的逻辑迁移步骤。

Lite 默认把一组常用扩展打进 PGlite：`uuid-ossp`、`pgcrypto`、`citext`、
`pg_trgm`、`ltree`、`hstore`、`fuzzystrmatch`、`pgvector`、
`pg_textsearch`、PostGIS 和官方 `pgmq`。其中 PostGIS 是上游实验性包，
应按实际空间数据 workload 验证。需要 `pg_graphql`、`pg_cron` 或其他未
打包的 native 扩展时，应使用 `--engine native`，并提供一套与 Lite 使用的
PostgreSQL 主版本、操作系统、CPU 架构和 ABI 匹配的 PostgreSQL 安装：

```bash
supacloud-lite migrate \
  --engine native \
  --postgres-dir /opt/postgresql/19

supacloud-lite doctor \
  --engine native \
  --postgres-dir /opt/postgresql/19 \
  --json
```

`doctor --json` 的 `postgres_extensions.available` 来自 PostgreSQL 的
`pg_available_extensions`，`installed` 来自当前数据库的 `pg_extension`；
它只报告数据库实际可见的扩展，不会把“存在 control 文件”误报成已经可用。
扩展迁移仍由项目自己的 `CREATE EXTENSION` migration 管理。

“完整 PostgreSQL 扩展生态”因此表示：Lite 不再人为限制 native 扩展，
而是使用 operator-managed PostgreSQL 的真实扩展目录；它不表示每个平台、
每个 PostgreSQL 主版本和每个扩展都能被同一个 Release 二进制打包。需要
扩展的动态库、control/SQL 文件和系统依赖由 PostgreSQL 安装提供，并且
升级 PostgreSQL 主版本时必须重新验证扩展 ABI 和数据目录兼容性。

默认 PGlite 输出会明确包含：

```json
{
  "engine": "pglite",
  "state_machine_sql": "supported",
  "durable_workflows": "supported",
  "commands": "supported",
  "artifacts": "supported",
  "postrust_schema_config": "static",
  "logical_replication": "unsupported",
  "powersync_source": "unsupported"
}
```

PGlite 永远不伪造 WAL、publication 或 replication slot。单机现场 ELN 可以直接把 Lite 当作本地服务器；多设备离线同步应使用中央 SupaCloud + PowerSync，或由应用 outbox 把本地 Lite 数据推送到中央 SupaCloud。PowerSync 客户端本地数据库是 SQLite，与 Lite/PGlite 不是同一层能力。

Native Lite 默认仍使用 `wal_level=minimal`、关闭 WAL sender 并且不监听数据库 TCP。只有显式启用 profile 才配置有界 Logical Replication：

```bash
export SUPACLOUD_LITE_POWERSYNC_PASSWORD='<secret-store-value-at-least-32-characters>'
supacloud-lite migrate \
  --engine native \
  --replication-profile powersync \
  --powersync-tables public.eln_entries,public.eln_observations

supacloud-lite doctor --json \
  --engine native \
  --replication-profile powersync \
  --powersync-tables public.eln_entries,public.eln_observations
```

该 profile 使用独立 `supacloud_powersync` 登录角色、显式 `powersync` publication、`wal_level=logical`、4 个 sender、4 个 slot 和 `max_slot_wal_keep_size=1024MB`。默认只允许 loopback 上的 SCRAM 连接；非 loopback 监听必须同时提供 TLS 证书、权限受限的私钥和显式 CIDR allowlist。POSIX 平台要求私钥 mode 不向 group/other 开放；Windows 部署应通过文件 ACL 达到同等限制。

Lite 会创建或更新 replication role 与 publication allowlist，但**不会创建、删除或猜测 replication slot**。slot 由固定版本的 PowerSync 服务和运维流程持有。`doctor` 只读检查 WAL、sender/slot 容量、角色、publication、replica identity 和现有 slot 的滞留/失效状态。

### 从 Supabase 迁移

应用代码、SQL migrations、RLS policy、Storage 调用和 Realtime 订阅可以保持原来的 Supabase 形状。迁移时仍需验证以下边界：

1. 把现有 `supabase/migrations`、`config.toml`、Functions 和 seed 文件带到 Lite 项目。
2. 先用 `supacloud-lite migrate` 初始化空 state 并重放 schema；只有在已初始化的可丢弃 state 上需要再次重放时才使用 `supacloud-lite db reset`，然后导入业务数据。
3. 对使用 PGlite 未提供扩展或 Postrust 高级语法的 SQL/API 做替代处理。
4. 通过真实 `@supabase/supabase-js` 集成测试验证关键查询、RLS、Storage 和 Realtime。

Lite 使用 Bun 原生 bcrypt，并兼容验证常见 GoTrue bcrypt 密码散列，因此经过映射的 `auth.users` 用户可保留密码。Auth 表结构、identity、refresh token 和 provider metadata 仍需通过受控迁移脚本转换；不要直接覆盖整个 `auth` schema。迁移后必须抽样验证登录，并为无法识别的散列准备密码重置流程。

### 队列与 Edge 缓存

Lite 在项目数据库（PGlite 或 native PostgreSQL）中提供 Supabase Queues 的公开 RPC façade。应用可以直接使用官方客户端的
`supabase.schema('pgmq_public').rpc(...)`，无需额外的队列进程：

```sql
-- 队列创建属于管理操作，应放在项目 migration 中，而不是匿名请求路径。
select pgmq.create('emails');
```

```ts
const queues = supabase.schema('pgmq_public')
const { data: ids } = await queues.rpc('send_batch', {
  queue_name: 'emails',
  messages: [{ to: 'user@example.com' }],
  sleep_seconds: 0,
})
const { data: messages } = await queues.rpc('read', {
  queue_name: 'emails',
  sleep_seconds: 60,
  n: 10,
})
```

Lite 的 PGMQ 层还提供 `set_vt`，支持直接 SQL 调整可见性超时。消息按
PGMQ 语义至少投递一次；`pop` 会立即删除消息，`archive` 是确认路径。
`sleep_seconds` 和 visibility timeout 只控制消息何时可再次领取，不是消息 TTL。
队列名遵循官方 PGMQ 的 1-47 位小写字母、数字、下划线和短横线规则，并且
必须以字母或数字开头。默认 Data API 暴露 `public` 和 `pgmq_public`；如果
显式设置 `dbSchemas`，Lite 会严格使用该列表，需要队列 RPC 时应把
`pgmq_public` 明确加入。
Durable workflow 的 run、step、event 和内部队列也保存在同一项目数据库中，可跨进程重启恢复；内部 workflow 队列不会通过 `pgmq_public` 暴露给 Data API 角色。Workflow 提供重试、取消和 dead-letter 失败原语，但不会自动执行 Saga 补偿；补偿步骤及其幂等性仍由应用工作流显式定义。

Edge Function 内可使用 `globalThis.SupaCloud.pgredis`：

```ts
const cache = globalThis.SupaCloud.pgredis
await cache.set('welcome:user:42', { rendered: true }, 60_000)
const value = await cache.get<{ rendered: boolean }>('welcome:user:42')
```

缓存实现使用项目自己的 PGlite 表，支持 `get`、`set`、`delete`、`ttl`、原子 `getset` 和原子 `getdel`。这里的 TTL 只作用于 pgredis 缓存键，不会改变消息队列的生命周期。默认边界与标准版一致：key 最长 512 个字符、JSON 值最大 1,048,576 bytes、TTL 最大 31,536,000,000ms。有 TTL 的值在读取时会惰性清理，Lite 的 retention sweeper 还会周期性删除过期行；文件数据库会跨重启保留缓存，`--memory` 数据库则随进程退出丢失。绑定按函数请求和项目隔离，函数返回后启动的 detached Promise 不能继续访问它；Lite 不提供跨项目共享、Redis 协议、队列或限流能力。
Lite 的缓存调用是进程内数据库操作，不具备标准版跨进程 HTTP binding 的超时和请求中止传播；不要在同一 JavaScript 进程中混合加载 Lite 与标准 Edge Runtime，两者都拥有全局 `SupaCloud` binding，Lite 检测到已有其他实现时会拒绝启动。

### 多项目

V1 不在一个进程内复用多个 PGlite 项目。需要多个项目时，为每个项目配置独立的工作目录、端口和 `.supacloud-lite` 状态目录，并用进程管理器分别启动。这样可保持数据库、JWT、Storage 和 Realtime 的故障域隔离。

### 生产部署

`deploy/` 提供单机生产部署模板：systemd 用户/目录/状态目录约定、Pingap TLS 反代、外部 SupAuth 同源代理、快照维护窗口、S3 对象单独备份和回滚步骤。Lite 不自带 TLS、HA 或控制面；必须保持单进程单状态目录，并由 Pingap/Nginx 终止 TLS。生产前至少应完成容量测试、恢复演练和未认证请求失败关闭验证。

### 资源边界

PGlite 是 WebAssembly PostgreSQL，不是 SQLite。它换来了 PostgreSQL SQL、角色、RLS 和 Supabase 迁移兼容性，但内存占用通常高于 PocketBase/SQLite。生产部署前应按真实 schema、并发和 Realtime 负载做容量测试。

npm 包继续通过依赖目录加载 PGlite。GitHub Release 的平台单二进制则内嵌 Bun、PGlite JS、核心 WASM/data 和 Lite 使用的 contrib 扩展；启动时会把扩展压缩包释放到受限的临时目录，PGlite 初始化完成后立即清理。项目配置、Functions、数据库、对象存储和密钥仍保持外置。

### API

```ts
import { createProjectBackend, startProjectServer } from '@supacloud/lite'

const running = await startProjectServer({
  projectDir: process.cwd(),
  host: '127.0.0.1',
  port: 54321,
  storageBackend: 's3',
})

await running.close()
```

图片变换目前提供 Bun.Image 的兼容子集：`width`、`height`、`resize=fill|contain`，以及 `format=origin|jpeg|png|webp|avif` 和 JPEG/WebP/AVIF `quality`。AVIF 编码依赖宿主机的 AV1 编码器；Linux 或未安装对应系统编解码器时会返回 `UnsupportedImageFormat`，调用方应回退到 WebP 或原图。`resize=cover` 需要裁剪能力，当前 Bun 运行时没有对应 API，因此会明确返回不支持错误，不会错误地把图片拉伸成 `cover`。

Storage 还提供两个运维端点：`GET /storage/v1/status` 无需项目 API key，返回服务名称、版本和健康状态；`GET /storage/v1/metrics` 需要 `service_role`，以 Prometheus 文本格式输出 bucket 数、对象元数据行数和声明对象总字节数。指标只统计 Lite 自己的 `storage` schema，不代表远端 S3 bucket 的真实用量或后台清理延迟。

也可以使用 `createLiteBackend()` 直接创建内存或自定义目录的嵌入式后端，并把它的 `fetch` 传给自定义宿主。

### 来源与许可

协议实现派生并精简自一个采用 MIT 许可的上游协议实现；PGlite 使用 Apache-2.0。完整说明见 `THIRD_PARTY_NOTICES.md` 和 `LICENSES/`。

---

## English

SupaCloud Lite is a Bun-native, Supabase-compatible backend designed for single-project deployments. It runs PostgreSQL in-process using PGlite and implements the REST, Auth, Storage, Realtime, and Edge Functions protocols that the Supabase client relies on.

The goal of V1 is not to replicate the full Supabase platform control plane, but to let existing applications connect to a lightweight, local, Docker-free backend using the official `@supabase/supabase-js` with minimal code changes.

### Status

- Runtime: the npm package requires Bun 1.4.4+; the single-binary release embeds Bun and PGlite assets
- Database: PGlite 0.6.3 (PostgreSQL 19), or native PostgreSQL 19 (Theseus 19.0.0 by default)
- Project model: single process, single project, with an internal project ref fixed as `local`
- Client: uses the official `@supabase/supabase-js` directly
- Data directory: `.supacloud-lite/db`
- Object storage: defaults to `.supacloud-lite/storage`, can also be switched to memory or remote S3
- Secrets file: `.supacloud-lite/secrets.json`, with permissions `0600`

### Quick Start

```bash
bun add @supacloud/lite
bunx supacloud-lite start
```

You can also download the `supacloud-lite-*` single binary for your current platform from the GitHub Release. This file does not require Bun, Node, npm, or Docker to be pre-installed:

```bash
chmod +x ./supacloud-lite-linux-x64
./supacloud-lite-linux-x64 start --project-dir /path/to/project
```

The single binary still reads the project's `supabase/` directory and writes `.supacloud-lite/` persistent state outside the project; it does not include a web console or Supabase Studio. Linux x64/arm64, macOS x64/arm64, and Windows x64 use separate artifacts and cannot be mixed across operating systems or CPU architectures.

Agent handoff after start. The JSON contains only the project URL, the anon key, and the next commands:

```bash
bunx supacloud-lite start --json
bunx supacloud-lite handoff
bunx supacloud-lite complete --module-file supabase/db/modules.ts
```

`complete` runs the existing RLS reconcile. Skipping it is not done. The handoff never includes the `service_role` key. `keys --json` and `start --json` reject `--service-role`.

Get the anon key:

```bash
bunx supacloud-lite keys
```

Print the privileged key only for an operator process that must bypass RLS. Do not pass it to an agent or model context:

```bash
bunx supacloud-lite keys --service-role
```

Client code does not need to switch to a proprietary SDK:

```ts
import { createClient } from '@supabase/supabase-js'

const supabase = createClient('http://127.0.0.1:54321', process.env.SUPACLOUD_LITE_ANON_KEY!)

const { data, error } = await supabase.from('todos').select('*')
```

### Project Conventions

SupaCloud Lite reads the existing Supabase CLI directory directly:

```text
supabase/
  config.toml
  migrations/*.sql
  seed.sql
  functions/<name>/index.ts
  functions/.env
  webhooks.json
```

`config.toml` currently supports common configuration such as Auth, API schema/max rows, Storage bucket/size limit, seed, and function entrypoint.

#### How Auth Works

Lite does not download, install, or start a standalone GoTrue process. `/auth/v1/*` is handled by a built-in Auth implementation in the same Bun process, sharing its lifecycle with that Lite project's PGlite `auth` schema; this avoids the configuration, port, and session-consistency burden of a sidecar.

Auth is enabled by default. If your project does not need a client login interface, you can disable this route in `supabase/config.toml`:

```toml
[auth]
enabled = false
```

When disabled, `/auth/v1/*` returns `404`, but this does not turn Lite into a full GoTrue runtime, nor does it automatically remove the existing `auth` schema or API keys. When you need full GoTrue behavior, multi-project authentication, or a standalone authentication process, use the full SupaCloud platform.

When bound to loopback, Lite enables a local SMS inbox compatible with `signInWithOtp({ phone })` / `verifyOtp({ type: 'sms' })`; open `/sms-inbox` to inspect codes. The SMS inbox is independent from email, memory-bounded, and never mounted on a network-exposed bind. Embedded network deployments must inject `BackendConfig.smsSender`; there is no production console fallback for OTP bodies.

Phone numbers must use E.164. SMS codes are stored as domain-separated keyed HMACs, are single-use, burn after five wrong attempts, and are limited by trusted connection IP plus a keyed phone fingerprint, with a persistent 60-second per-phone send cooldown by default. Provider failures are sanitized and never log the phone, code, SMS body, or raw provider response.

For a self-hosted anti-bot gate, enable the built-in local CAPTCHA before public
OTP issuance:

```toml
[auth.captcha]
provider = "local"
challenge_ttl = "3m"
max_attempts = 5
```

Clients fetch `GET /auth/v1/captcha/challenge`, display the returned image, and
pass `<challenge-id>.<answer>` as Supabase Auth's `options.captchaToken` for
`signUp`, `signInWithOtp`, or `resetPasswordForEmail`. Challenges are bound to
the request source, expire automatically, allow only a small number of failed
attempts, and are consumed once. The provider is disabled by default and does
not require hCaptcha, Turnstile, or another overseas service.

`signInWithSSO()` can use a configured OAuth/OIDC provider. Pass the provider
name as `provider_id`, or configure `sso_domains = ["example.com"]` under
`[auth.external.<provider>]` for domain-based resolution:

```toml
[auth.external.acme]
enabled = true
client_id = "acme-client"
secret = "replace-me"
authorize_url = "https://idp.example.com/authorize"
token_url = "https://idp.example.com/token"
userinfo_url = "https://idp.example.com/userinfo"
sso_domains = ["acme.example"]
```

This provides the GoTrue-compatible SSO entry point and reuses Lite's OAuth/PKCE
callback. It does not implement SAML assertions, enterprise IdP management, or
automatic discovery of unconfigured providers.

### CLI

```text
supacloud-lite start [--json] [--studio] [--apphost]
supacloud-lite dev [--json] [--studio] [--apphost] [--types-output <path>]
supacloud-lite handoff
supacloud-lite complete [--json] [--module-file supabase/db/modules.ts]
supacloud-lite migrate
supacloud-lite status
supacloud-lite keys [--service-role]
supacloud-lite auth create-user --email <email> --password-stdin [--email-confirm] [--json]
supacloud-lite auth dev-tokens [--users userA,userB,admin] [--json]
supacloud-lite gen types [-o database.types.ts]
supacloud-lite db reset
supacloud-lite db diff [-f migration_name]
supacloud-lite db pull [migration_name] [--baseline]
supacloud-lite db check [--module-file supabase/db/modules.ts]
supacloud-lite snapshot create [-o backup.tar.gz]
supacloud-lite snapshot restore <backup.tar.gz> [--force]
supacloud-lite upgrade [-o pre-upgrade.tar.gz]
supacloud-lite inspect
supacloud-lite doctor [--json] [--production]
supacloud-lite import --from <supabase-project> [--json]
supacloud-lite compat [--json]
supacloud-lite version
```

`import` loads a local Supabase project's config, migrations, seed or `import/data.sql`, Auth users, Storage objects, and Functions into Lite, then prints a verify checklist. Rows that this machine cannot check stay unchecked with a blocker. This is not a deployment. See `docs/supabase-import-lab.md`.

Run `supacloud-lite migrate` first when initializing a project or when the state directory is missing or empty. `db reset` only accepts initialized state with a valid `secrets.json` marker; it never creates or replaces project secrets for a reset. When a local `supacloud-lite start` or `dev` server is already running on the data directory, `migrate`, `complete`, `db check`, `db reset`, `gen types`, `inspect`, `auth create-user`, and `auth dev-tokens` automatically route over the Loopback Control RPC (`.supacloud-lite/control.json`) and refresh the schema cache in-process without stopping the server; offline inspection/archive commands (`db diff`, `db pull`, `snapshot`) still enforce the exclusive data-directory lock. `dev` mode also watches `supabase/functions/**`, `supabase/migrations/*.sql`, `supabase/config.toml`, and `*.zmodel` for live function reload, migration application, and `database.types.ts` regeneration.

#### Create a Local Auth User & Dev Tokens

Provision a local Auth user offline or live via the Loopback Control RPC while `start`/`dev` is running:

```sh
supacloud-lite auth create-user --project-dir ./my-project \
  --email operator@example.com --password-stdin --email-confirm --json < /secure/password.txt
```

In non-`strict` local development mode, declare `[lite.dev] seed_users = ["userA", "userB", "admin"]` in `supabase/config.toml` or mint dev-only `authenticated` JWTs (never `service_role`) for immediate multi-user RLS checks:

```sh
supacloud-lite auth dev-tokens --project-dir ./my-project --json
```

Keep passwords out of command arguments and shell history. Restrict the file to its owner and remove it according to your credential-handling policy. The command accepts one UTF-8 password line on stdin (at most 4096 bytes), removes one trailing LF/CRLF, and preserves spaces. Interactive terminal input and `--password` arguments are rejected.

This is an offline, local operation: it does not contact a remote Auth API or run pending application migrations, seed, functions, or webhooks. Initialize application schemas with `migrate` first. Local administrators can provision accounts even when public signup is disabled. Email is unconfirmed by default; use `--email-confirm` only after verifying the address. Login eligibility for unconfirmed accounts still follows the project's email-confirmation settings; this command does not send confirmation mail.

The command enforces the effective password-length policy and rejects duplicate emails without changing passwords, `--memory`, disabled Auth, external identity, and occupied data directories. Output contains only the user ID, email, and confirmation status, never passwords, project keys, or session tokens. Accounts have the ordinary `authenticated` role; application membership and RLS still govern business permissions.

Common flags:

- `--project-dir`: the project directory containing `supabase/`
- `--host` / `--port`: listen address and port
- `--api-url`: public API URL, used for Auth issuer, OAuth callback, email links, and Functions environment
- `--site-url`: frontend site URL, used as the default Auth redirect target
- `--state-dir`: Lite state root directory
- `--data-dir`: PGlite data directory
- `--storage-dir`: object storage directory
- `--storage-backend`: `fs`, `memory`, or `s3`
- `--s3-prefix`: remote S3 object key prefix
- `--memory`: use an in-memory database

Environment variables:

- `SUPACLOUD_LITE_HOST`
- `SUPACLOUD_LITE_PORT`
- `SUPACLOUD_LITE_API_URL`
- `SUPACLOUD_LITE_SITE_URL`
- `SUPACLOUD_LITE_STATE_DIR`
- `SUPACLOUD_LITE_DATA_DIR`
- `SUPACLOUD_LITE_STORAGE_DIR`
- `SUPACLOUD_LITE_STORAGE_BACKEND`: `fs` (default), `memory`, or `s3`
- `SUPACLOUD_LITE_S3_PREFIX`: S3 object key prefix, can be overridden by `--s3-prefix`
- `SUPACLOUD_LITE_S3_ENDPOINT_ACCESS_KEY_ID` / `SUPACLOUD_LITE_S3_ENDPOINT_SECRET_ACCESS_KEY`: SigV4 credentials enabling the inbound `/storage/v1/s3` endpoint; set both together
- `SUPACLOUD_LITE_S3_ENDPOINT_REGION`: SigV4 region expected by the inbound S3 endpoint, default `us-east-1`
- `SUPACLOUD_LITE_S3_ENDPOINT_BUCKETS`: comma-separated bucket allowlist for the inbound endpoint; empty means every project bucket
- `SUPACLOUD_LITE_POSTGRES_MIRROR`: HTTPS prefix used to proxy native-engine PostgreSQL release downloads, for example `https://ghproxy.net/`
- `SUPACLOUD_LITE_ENGINE`: `pglite` (default) or `native`
- `SUPACLOUD_LITE_REPLICATION_PROFILE`: explicit `powersync` opt-in for the native engine only
- `SUPACLOUD_LITE_REPLICATION_HOST` / `SUPACLOUD_LITE_REPLICATION_PORT`: PowerSync database listener, default `127.0.0.1:54322`
- `SUPACLOUD_LITE_REPLICATION_ALLOW_CIDRS`: comma-separated PowerSync client CIDR allowlist
- `SUPACLOUD_LITE_POWERSYNC_TABLES`: comma-separated schema-qualified publication table allowlist
- `SUPACLOUD_LITE_POWERSYNC_PASSWORD`: dedicated replication-role password of at least 32 characters; no CLI password flag is provided
- `SUPACLOUD_LITE_REPLICATION_TLS_CERT_FILE` / `SUPACLOUD_LITE_REPLICATION_TLS_KEY_FILE`: required for non-loopback listeners
- `SUPACLOUD_LITE_JWT_SECRET`
- `SUPACLOUD_LITE_VAULT_KEY`

On its first run, the native engine downloads an approximately 12 MB Theseus PostgreSQL release into `~/.cache/supacloud-lite`. If GitHub is not directly reachable, set a mirror prefix; Lite appends the complete upstream URL and still verifies the pinned or published SHA-256 before extracting or executing the archive. The mirror must not contain URL credentials, a query, or a fragment, and must use HTTPS except for loopback test endpoints.

```bash
SUPACLOUD_LITE_POSTGRES_MIRROR=https://ghproxy.net/ supacloud-lite migrate --engine native
```

When using remote S3, set `SUPACLOUD_LITE_STORAGE_BACKEND=s3` before starting, and provide variables such as `S3_BUCKET`, `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY`, `S3_ENDPOINT`, and `S3_REGION` according to Bun S3 conventions; the corresponding `AWS_*` variables are also supported. The CLI does not accept secret parameters to avoid credentials appearing in the process list.

In S3 mode, `db reset` is rejected because Lite cannot make database metadata cleanup and remote object deletion an atomic operation; you must explicitly handle the remote bucket/prefix first, then switch back to local or memory storage to perform the reset.

When exposed to the network, you must provide a sufficiently strong JWT secret and an independent vault key. The default generated keys are suitable for single-machine projects; do not commit `.supacloud-lite/secrets.json` to version control.

### Windows Embedded Terminal Troubleshooting

Lite requires Bun to read the installed `dist/cli.js`, project configuration, and PGlite WASM files. If you encounter `EPERM reading` in an IDE-embedded PowerShell such as TRAE, first run a minimal file read test in the same terminal:

```powershell
Set-Content .\bun-read-test.js 'console.log("ok")'
bun .\bun-read-test.js
```

If this command, which does not involve Lite, also returns `EPERM`, the failure occurs before Bun starts the application, and Lite cannot work around the host terminal's file access restrictions within application code. Switch to the system PowerShell or Windows Terminal; then upgrade to the current stable version of Bun, and check the IDE sandbox, terminal isolation, and security software policies. The fact that `node` can read the same file does not mean the Bun process has the same host permissions. After fixing the environment, run `npx supacloud-lite --help` to verify.

If the minimal test succeeds but Lite still fails, keep the full error, `bun --version`, terminal type, and project path, then submit a Lite issue. Do not loosen the global ACL of the project directory to work around `EPERM`.

### Upgrade, Snapshot, and Restore

When upgrading a production or persistent environment, you must stop the current Lite process first. For npm installs, update the project's locked dependency first, then run the controlled upgrade command:

```bash
# Specify the target version explicitly; do not implicitly use @latest in production startup commands
bun add @supacloud/lite@0.2.0

# Automatically create a pre-upgrade snapshot, then apply any pending supabase/migrations
bunx supacloud-lite upgrade
```

For single-binary installs, download and verify the candidate file first, then have the candidate binary migrate the existing project:

```bash
./supacloud-lite-new version
./supacloud-lite-new upgrade --project-dir /path/to/project
./supacloud-lite-new start --project-dir /path/to/project
```

Replacing the program file and migrating the database are two separate actions. `upgrade` does not go online, self-replace the binary, or modify `package.json`; it first writes a pre-upgrade snapshot to `.supacloud-lite/backups/pre-upgrade-<timestamp>.tar.gz` by default, and only after the snapshot succeeds does it apply the unrecorded migrations and seed. If the upgrade fails, the snapshot is retained and a restore command is printed. To roll back, stop the candidate process, restore state from the pre-upgrade snapshot, and restart the last verified version.

PGlite 0.6 moves the embedded PostgreSQL major from 18 to 19, so an existing data directory cannot be opened directly. The npm `upgrade` command performs a logical dump/restore automatically; standalone binaries require a one-time `bunx @supacloud/lite upgrade --project-dir <dir>`. See the [PGlite 18 → 19 migration runbook](../../docs/lite-pglite18-to19-migration.md).

Older Lite versions directly granted function execution in the `public` schema to `anon`, `authenticated`, and `service_role`. Existing persistent projects may retain those ACLs and default ACLs. Upgrades do not revoke them in bulk because PostgreSQL cannot reliably distinguish an old Lite-injected grant from an intentional project grant. After taking a snapshot, audit `pg_proc.proacl` and `pg_default_acl`. If the three roles' default function privileges are not project intent, revoke them in a new migration, then add an explicit `REVOKE` / `GRANT` with the complete signature for each existing function that needs tighter access. Do not issue an indiscriminate schema-wide `REVOKE` against existing functions. Disposable local projects can use `supacloud-lite db reset` to replay migrations on the corrected defaults; merely restarting an old state does not remove historical ACLs.

```sql
select n.nspname, p.proname, pg_get_function_identity_arguments(p.oid), p.proacl
from pg_proc p
join pg_namespace n on n.oid = p.pronamespace
where n.nspname = 'public'
order by p.proname, pg_get_function_identity_arguments(p.oid);

select defaclrole, defaclnamespace, defaclobjtype, defaclacl
from pg_default_acl;

alter default privileges in schema public
  revoke execute on functions from anon, authenticated, service_role;
```

You can also create a portable snapshot separately:

```bash
# Use the default filename and directory
bunx supacloud-lite snapshot create

# Specify the output location
bunx supacloud-lite snapshot create -o ./backups/project-a.tar.gz
```

A snapshot is a gzip-compressed tar file containing:

- the PGlite data directory;
- object files in `fs` mode;
- `secrets.json`, to keep JWT, session, and Vault decryption compatible;
- a manifest of the snapshot format, Lite version, and Storage backend.

Snapshots contain sensitive secrets; the output file is set to `0600` on Unix systems. You should still encrypt, restrict access to, and set a retention period for it at the database backup level. Lite must be stopped before creating a snapshot. If a data directory lock is detected, the command refuses to proceed; a stale lock can only be deleted manually after confirming the process has exited.

Restore to a new project or an empty state directory:

```bash
bunx supacloud-lite snapshot restore ./backups/project-a.tar.gz
```

When the target state directory is non-empty, overwriting is rejected by default. To explicitly replace the existing state, use:

```bash
bunx supacloud-lite snapshot restore ./backups/project-a.tar.gz --force
```

`--force` does not directly delete old data; instead, it renames the old state directory to a rollback copy in the form `.supacloud-lite.restore-<id>` and prints the full path in the output. Operators should clean up that directory only after verifying the new state.

When using custom `--state-dir`, `--data-dir`, or `--storage-dir`, the same arguments must be passed for both create and restore. The database and Storage directories must not overlap, nor can they point to the filesystem root or symbolic links.

Snapshots in S3 mode only contain the Storage metadata and secrets in the database; they do not copy remote objects, nor do they read or save S3 credentials. When restoring, you must pass `--storage-backend s3` and re-provide the environment variables for the original bucket/prefix; cross-bucket migration still requires the object storage's own replication tool.

In-memory databases have no persistable data, so `snapshot` and `upgrade` reject `--memory`.

### Application Compatibility

`db diff` / `db pull` inspect existing live state without backend bootstrap or
pending migration application. Applied history must match local migrations
exactly. Generated DDL is replayed in a disposable, seed-free shadow and checked
against the supported catalog. Detected unsupported view/function/trigger/policy,
ACL, RLS or non-append enum changes fail closed with pg-delta guidance; this is
not complete PostgreSQL catalog coverage.

CLI `db pull` writes to `.supacloud-lite/schema-drafts` by default and never
implicitly updates the ledger. Use `--baseline` only for reviewed DDL already
present in live state: it records history without executing DDL and publishes
the migration after confirmed commit, without overwriting existing files. On an
uncertain outcome, stop startup/migration, retain `.sql.pending`, and compare the
ledger version and exact SQL before publishing or retrying. Never guess commit
state or replay captured DDL against the already-changed database. Library
callers should also use a draft `migrationsDir` when `baseline` is false. See
repository document `docs/select-agent-backend.md` for recovery and the
non-atomic filesystem/database boundary.

Lite accepts flat SQL and timestamp folders containing `migration.sql`, validates
duplicate versions and applied SQL drift before pending migrations, and reuses
`@supacloud/db` for reviewed target bindings. `migrate --json` emits a hash-only
binding attestation. Strict mode enforces bounded function defaults and rejects
invalid declarations, missing functions and undeclared background work.
`max_heap_bytes` accepts the production range of 1 byte through 512 MiB and
is rejected when invalid in strict mode. Lite does not sample or retire on
that budget, because functions run in-process.

`/graphql/v1` serves Hasura-shaped reads (`query_root`, `where`, `order_by`,
`limit`, and foreign-key fields) as SQL in the caller's transaction, so
PostgreSQL `GRANT` and RLS apply. A hosted read document of that shape is a
Lite document. Mutations, aggregates, subscriptions, relationship filters, and
Relay `*Collection` documents are rejected. Lite does not embed Postrust and
does not require the `pg_graphql` extension for this route. `doctor --json`
reports the route as supported once the database is open, and unverified
before that. External SupAuth can reuse the shared Elysia verifier through
`createSupAuthLiteIdentity` and an explicit application-owned local user mapping.

When the browser application and the identity service have different origins and
the identity service does not allow the application origin via CORS, Lite can
serve a restricted same-origin OAuth proxy:

```sh
supacloud-lite start \
  --external-auth-proxy-issuer https://auth.example.com/auth/v1 \
  --external-auth-proxy-redirect-origin https://app.example.com
```

The proxy accepts only `/auth/v1/oauth/token` (POST),
`/auth/v1/oauth/userinfo` (GET) and `/auth/v1/logout` (GET/POST). It never
forwards cookies, `x-forwarded-*`, or arbitrary upstream URLs. Authorization
remains a top-level navigation to the identity service; the application points
token/userinfo at the Lite same-origin address. Embedded hosts can call
`createExternalAuthProxy()` directly.

`doctor --production` adds single-node production policy checks: strict runtime,
non-memory storage, external identity proxying, public URLs, database/storage
path separation, state-directory location and snapshot freshness. Blockers exit
non-zero; warnings are operational obligations such as backing up S3 objects
outside the Lite snapshot, capacity-testing PGlite, and terminating TLS at the
proxy.

See repository document `docs/lite-runtime-compatibility.md` for configuration
and acceptance boundaries. Run `bun run benchmark` (or add `--native`) in the
source package for a synthetic baseline, not a production performance claim.

### S3-compatible endpoint

When `SUPACLOUD_LITE_S3_ENDPOINT_ACCESS_KEY_ID` and `SUPACLOUD_LITE_S3_ENDPOINT_SECRET_ACCESS_KEY` are set, Lite mounts a SigV4 + XML S3 endpoint at `/storage/v1/s3`. Configure AWS SDKs with a path-style endpoint:

```ts
const s3 = new S3Client({
  endpoint: 'https://example.com/storage/v1/s3',
  region: 'us-east-1',
  forcePathStyle: true,
  credentials: { accessKeyId, secretAccessKey },
})
```

It supports `ListBuckets`, bucket create/HEAD/delete, `PutObject`, `GetObject`/Range, `HeadObject`, `DeleteObject`, `DeleteObjects`, `ListObjectsV2`, `CopyObject`, presigned GET, and multipart uploads with up to 10000 parts. Multipart parts are staged in the StorageDriver and concatenated on completion; this is suitable for single-node Lite, not a distributed object-assembly service.

S3 objects, including completed multipart uploads, are limited to 64 MiB and also honor bucket size/MIME restrictions and the project default size limit. Completion requests must explicitly list unique parts in ascending order. XML request bodies are limited to 2 MiB.
Each project allows at most 128 active uploads, 10000 staged parts and 256 MiB of staged bytes. Uploads expire after 24 hours and are reclaimed at startup and on subsequent multipart requests. Bucket deletion also removes its staged multipart data.

The first version deliberately excludes virtual-hosted-style addressing, S3 ACL/Bucket Policy, Versioning, Object Lock, Replication, S3 Select, and `STREAMING-*` SigV4 payloads. S3 credentials are service-level and bypass RLS by default; use `SUPACLOUD_LITE_S3_ENDPOINT_BUCKETS` to restrict buckets. S3 writes use the same bucket/object metadata and StorageDriver as the normal Storage API.

### Compatibility Scope

| Capability | V1 Status | Notes |
| --- | --- | --- |
| `supabase.from()` | Verified core | Automated tests cover CRUD, filtering, and RLS; nested relations, RPC, and advanced Postrust syntax are experimentally compatible |
| `supabase.auth` | Verified core | Provided by the built-in Auth implementation rather than a standalone GoTrue process; automated tests cover email/password, sessions, and bcrypt; OTP/Magic Link, anonymous users, OAuth, and MFA are experimentally compatible |
| `supabase.storage` | Verified core | Covers upload/download, list, delete, TUS/RLS, remote S3 driver, and a subset of Bun.Image `contain`/`fill`, format, and quality transforms; `cover` is explicitly unsupported |
| `supabase.channel()` | Verified core | Automated tests cover `postgres_changes`, DELETE RLS isolation, and event snapshot validation; Broadcast and Presence are experimentally compatible |
| `supabase.functions.invoke()` | Verified core | Automated tests cover Bun.build, default handlers, public functions, and in-process restart |
| Supabase Queues / PGMQ | Verified core | Provides `send`, `send_batch`, `read`, `pop`, `archive`, and `delete` RPCs for `pgmq_public`; queue data is persisted in the project database (PGlite or native PostgreSQL) |
| Edge Functions `SupaCloud.pgredis` | Verified core | Provides single-project persistent KV, TTL, and atomic `getset`/`getdel`; the binding is only available within the current function request |
| Supabase migrations | Supported | Sorted by filename, recorded in `supabase_migrations` |
| PostgreSQL RLS | Supported | Executed using the `anon`, `authenticated`, and `service_role` database roles |
| Maker-Checker SQL | Supported | The reference migration is tested on PGlite/native for role separation, row versions, idempotency, illegal transitions, and append-only audit |
| Commands / Artifacts | Supported | Uses the same SQL contract as full SupaCloud; PGlite/native are both exercised end-to-end through `@supacloud/js` |
| Logical Replication / PowerSync source | Conditional | PGlite is unsupported; native requires the explicit `powersync` profile and remains disabled by default |
| Full Postrust wire protocol | Partial | Targets common `supabase-js` behavior; does not promise all Postrust edge-case behavior |
| PostgreSQL extensions | Bundled parity set plus native-extensible | PGlite bundles the default Lite extension set, including `pgvector`, experimental PostGIS, `pg_textsearch`, and `pgmq`; native mode can use an operator-managed PostgreSQL installation whose extensions match the PostgreSQL major version, OS, CPU architecture, and ABI |
| Supabase Studio | Not supported | V1 does not provide an admin UI |
| Multi-project control plane | Not supported | V1 runs only one project per process; multiple projects can be deployed via multiple processes |

Realtime DELETE on RLS tables cannot safely replay SELECT policies after a row is deleted, so V1 only sends such DELETE events to `service_role` subscribers. Regular users can still receive INSERT/UPDATE events that pass row-by-row RLS validation.

Postrust edge semantics: for tables and views, `Prefer: count=planned` and `count=estimated` both read the `Plan Rows` of the outermost `count(*)` input inside the current role and JWT-claims read-only transaction (that counting aggregate itself always produces one row). This preserves filters, RLS, inner embeds, views, and the query's own GROUP BY aggregates. Lite does not read relation-wide `pg_class.reltuples` directly; `estimated` is a conservative planner-based compatibility implementation, not Postrust's threshold-based switch to exact counting, and estimates may still be inaccurate. Both are only evaluated for GET/HEAD and still populate `Content-Range`. `Prefer: tx=rollback` wraps a successful POST/PATCH/DELETE, returns the same status and representation as a commit, then rolls the transaction back without firing CDC/webhooks. Other `Prefer` values (`return`, `resolution`, `missing`) keep their existing behavior.

Realtime also exposes server-side HTTP broadcast:

```http
POST /realtime/v1/api/broadcast
apikey: <project-anon-key>
authorization: Bearer <access-token>
content-type: application/json

{"messages":[{"topic":"room:42","event":"notice","payload":{"text":"hello"},"private":false}]}
```

It uses Realtime's `messages` envelope: at most 100 messages per request, each `event` and `topic` at most 256 bytes, and each `payload` at most 1 MiB. `private: true` authorizes the caller through the `realtime.messages` INSERT policy. The whole batch is authorized before any delivery, so one denied topic returns `403` without partially broadcasting. Success returns `202 {"message":"Broadcast sent"}`. This endpoint delivers live events only; use a database table or outbox when messages must survive disconnects.

### Capability doctor and PowerSync profile

`supacloud-lite doctor --json` reports a stable Lite capability contract without copying the full Management API. PGlite explicitly reports Logical Replication and PowerSync source support as `unsupported`; it never emulates WAL, publications, or slots. Multi-device offline deployments should use central SupaCloud + PowerSync, while a single field workstation can use Lite as a local project server or upload through an application-owned outbox.

### PostgreSQL extension ecosystem

The default native download uses PostgreSQL 19 (Theseus 19.0.0). Keep selecting
the original PostgreSQL installation with `--postgres-dir` for existing major
17/18 data directories and physical snapshots until a logical migration to 19 is
complete. Replacing binaries cannot upgrade an existing data directory.
See the [PostgreSQL 17 to 18 migration runbook (中文)](../../docs/lite-postgres17-to18-migration.md)
for the logical dump/restore workflow.

Lite ships a PostgreSQL-shaped default extension set in PGlite. New databases
install `uuid-ossp`, `pgcrypto`, `citext`, `pg_trgm`, `ltree`, `hstore`,
`fuzzystrmatch`, `pgvector`, `pg_textsearch`, PostGIS, and the official PGMQ
extension automatically when the corresponding bundled WASM package is
available. PostGIS is experimental upstream and should be validated against
the application's geometry workload.

PGlite can load only WASM/bundled extensions. For `pg_graphql`, `pg_cron`, or
other extensions that are not in this bundled set, use `--engine native` with
a PostgreSQL installation whose major version, OS, CPU architecture, and ABI
match the Lite process:

```bash
supacloud-lite migrate \
  --engine native \
  --postgres-dir /opt/postgresql/19

supacloud-lite doctor \
  --engine native \
  --postgres-dir /opt/postgresql/19 \
  --json
```

In `doctor --json`, `postgres_extensions.available` comes from
`pg_available_extensions` and `installed` comes from `pg_extension`. The report
describes what the live database can see; it does not mistake a control file
for an extension that has been successfully loaded. Extension migrations remain
application-owned `CREATE EXTENSION` migrations.

“Full PostgreSQL extension ecosystem” therefore means that native Lite does not
artificially restrict the extensions supplied by the operator-managed
PostgreSQL installation. It does not mean that every platform, PostgreSQL major
version, extension shared library, control/SQL file, and system dependency can
be shipped inside the same Release binary. PostgreSQL major upgrades require
separate extension ABI and data-directory validation.

Native Lite keeps `wal_level=minimal`, WAL senders, and database TCP disabled by default. The explicit profile enables bounded Logical Replication:

```bash
export SUPACLOUD_LITE_POWERSYNC_PASSWORD='<secret-store-value-at-least-32-characters>'
supacloud-lite migrate --engine native --replication-profile powersync \
  --powersync-tables public.eln_entries,public.eln_observations
supacloud-lite doctor --json --engine native --replication-profile powersync \
  --powersync-tables public.eln_entries,public.eln_observations
```

The profile manages the dedicated `supacloud_powersync` login role and explicit `powersync` publication, with four WAL senders, four slots, and `max_slot_wal_keep_size=1024MB`. It uses loopback SCRAM by default; non-loopback listeners require TLS files and explicit CIDRs. POSIX systems reject group/other-readable private keys; Windows deployments must enforce the equivalent file ACL. Lite never creates or deletes a replication slot. PowerSync and the operator remain responsible for the exact slot lifecycle.

### Migrating from Supabase

Application code, SQL migrations, RLS policies, Storage calls, and Realtime subscriptions can keep their original Supabase shape. When migrating, you still need to validate the following boundaries:

1. Bring the existing `supabase/migrations`, `config.toml`, Functions, and seed files into the Lite project.
2. Use `supacloud-lite migrate` to initialize empty state and replay the schema. Use `supacloud-lite db reset` only when replaying an already initialized disposable state, then import business data.
3. Provide alternatives for SQL/API that use extensions not offered by PGlite or advanced Postrust syntax.
4. Verify key queries, RLS, Storage, and Realtime through real `@supabase/supabase-js` integration tests.

Lite uses Bun's native bcrypt and is compatible with validating common GoTrue bcrypt password hashes, so mapped `auth.users` users can keep their passwords. Auth table structure, identity, refresh tokens, and provider metadata still need to be converted via a controlled migration script; do not directly overwrite the entire `auth` schema. After migration, you must sample-verify logins and prepare a password reset flow for unrecognized hashes.

### Queues and Edge Cache

Lite uses the official `pgmq` extension on PGlite by default and retains a
SQL fallback for native PostgreSQL installations where `pgmq` is unavailable.
The Lite-owned `pgmq_public` façade adds the Supabase-compatible RPC surface
and idempotent send support. Applications can directly use the official client's
`supabase.schema('pgmq_public').rpc(...)` without an additional queue process:

```sql
-- Queue creation is an administrative operation and should be placed in a project migration, not in the anonymous request path.
select pgmq.create('emails');
```

```ts
const queues = supabase.schema('pgmq_public')
const { data: ids } = await queues.rpc('send_batch', {
  queue_name: 'emails',
  messages: [{ to: 'user@example.com' }],
  sleep_seconds: 0,
})
const { data: messages } = await queues.rpc('read', {
  queue_name: 'emails',
  sleep_seconds: 60,
  n: 10,
})
```

Lite's `pgmq` layer also provides `set_vt`, allowing direct SQL adjustment of
visibility timeouts. Messages are delivered at least once according to PGMQ
semantics; `pop` deletes the message immediately, and `archive` is the
acknowledgment path. `sleep_seconds` and visibility timeouts only control when
a message can be claimed again; they are not message TTLs. Queue names follow
the official PGMQ 1-47 character lowercase letter, digit, underscore, and
hyphen rule, and must start with a letter or digit. Queue creation, metrics,
purge, settings, and management APIs remain available through direct SQL but
are not part of Lite's public RPC façade.
Durable workflow runs, steps, events, and the internal queue are stored in the same project database and survive process restarts. Data API roles cannot access the internal workflow queue through `pgmq_public`. Workflow retry, cancellation, and dead-letter operations are failure primitives, not automatic Saga compensation; applications must define compensation steps and their idempotency explicitly.

Within an Edge Function, you can use `globalThis.SupaCloud.pgredis`:

```ts
const cache = globalThis.SupaCloud.pgredis
await cache.set('welcome:user:42', { rendered: true }, 60_000)
const value = await cache.get<{ rendered: boolean }>('welcome:user:42')
```

The cache implementation uses the project's own PGlite tables and supports `get`, `set`, `delete`, `ttl`, atomic `getset`, and atomic `getdel`. This TTL applies only to pgredis cache keys and does not change queue message lifecycles. The default boundaries are consistent with the standard version: keys up to 512 characters, JSON values up to 1,048,576 bytes, and TTLs up to 31,536,000,000ms. Values with a TTL are lazily cleaned up on read, and Lite's retention sweeper periodically deletes expired rows; the file database retains the cache across restarts, while the `--memory` database loses it when the process exits. The binding is isolated by function request and by project; detached Promises started after the function returns cannot continue to access it; Lite does not provide cross-project sharing, a Redis protocol, queues, or rate-limiting capabilities.
Lite's cache calls are in-process database operations and do not have the timeout and request-abort propagation of the standard version's cross-process HTTP binding; do not mix loading Lite and the standard Edge Runtime in the same JavaScript process, as both own the global `SupaCloud` binding, and Lite will refuse to start if it detects that another implementation is already present.

### Multiple Projects

V1 does not multiplex multiple PGlite projects within a single process. When multiple projects are needed, configure an independent working directory, port, and `.supacloud-lite` state directory for each project, and start them separately with a process manager. This keeps the database, JWT, Storage, and Realtime failure domains isolated.

### Production Deployment

The `deploy/` directory documents a single-node production contract: systemd
service account/state directories, Pingap TLS termination, external SupAuth
same-origin proxying, snapshot maintenance windows, separate S3 object backup,
and rollback. Lite does not bundle TLS, HA, or a control plane. Keep one process
per state directory and terminate TLS at Pingap/Nginx. Before production, run
capacity tests, a restore drill, and an unauthenticated-request fail-closed
check.

### Resource Boundaries

PGlite is WebAssembly PostgreSQL, not SQLite. It trades off for PostgreSQL SQL, roles, RLS, and Supabase migration compatibility, but its memory footprint is typically higher than PocketBase/SQLite. Before production deployment, you should perform capacity testing against the real schema, concurrency, and Realtime load.

The npm package continues to load PGlite through the dependency directory. The platform single binary from the GitHub Release embeds Bun, PGlite JS, core WASM/data, and the contrib extensions used by Lite; on startup, it extracts the extension archives to a restricted temporary directory and cleans them up immediately after PGlite initialization. Project configuration, Functions, database, object storage, and secrets remain external.

### API

```ts
import { createProjectBackend, startProjectServer } from '@supacloud/lite'

const running = await startProjectServer({
  projectDir: process.cwd(),
  host: '127.0.0.1',
  port: 54321,
  storageBackend: 's3',
})

await running.close()
```

Image transforms currently provide a compatible subset of Bun.Image: `width`, `height`, `resize=fill|contain`, as well as `format=origin|jpeg|png|webp|avif` and JPEG/WebP/AVIF `quality`. AVIF encoding depends on an AV1 encoder supplied by the host; Linux or hosts without the required system codec return `UnsupportedImageFormat`, so callers should fall back to WebP or the original. `resize=cover` requires cropping capability, which the current Bun runtime does not have a corresponding API for, so it explicitly returns an unsupported error instead of incorrectly stretching the image to `cover`.

Storage also exposes two operational endpoints: `GET /storage/v1/status` needs no project API key and returns the service name, version, and health; `GET /storage/v1/metrics` requires `service_role` and returns Prometheus text with bucket count, object metadata rows, and declared object bytes. These metrics cover Lite's `storage` schema only; they do not claim the real usage of a remote S3 bucket or background cleanup latency.

You can also use `createLiteBackend()` to directly create an embedded backend with an in-memory or custom directory, and pass its `fetch` to a custom host.

### Provenance and License

The protocol implementation is derived and slimmed down from an MIT-licensed upstream protocol implementation; PGlite uses Apache-2.0. See `THIRD_PARTY_NOTICES.md` and `LICENSES/` for full details.

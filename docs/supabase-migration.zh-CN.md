# Supabase 零停机平迁 SupaCloud 与原生微信认证升级指南

[English](supabase-migration.md) | [简体中文](supabase-migration.zh-CN.md)

本手册给出将生产业务系统（含微信小程序、Web/App 客户端、`/rest/v1/rpc/*` 业务存储过程，以及 `1883`/`8883` 现场卡机与物联网 MQTT 设备群）从 **Supabase Cloud** 或 **官方自托管 Supabase Docker** 零停机迁移至 **SupaCloud** 的两阶段标准操作方案，保证存量用户登录态不断开、客户端免强更、现场硬件免刷固件。

## 1. 迁移总体架构与两阶段切流原则

生产环境迁移最核心的风险是将“后端基础设施切流”与“微信小程序提审发版 / 现场硬件刷固件”强行绑定在同一天。SupaCloud 通过原生兼容层将迁移拆解为两个独立可控的阶段：

| 维度 | 第一阶段：零端侧改动平迁（切流日） | 第二阶段：平滑升级原生体系（后续常规发版） |
| --- | --- | --- |
| **认证运行模式** | **双轨导入过渡 + 零分叉多 Realm FerrisKey `v0.10.x`**（原样兼容旧 HS256 JWT，并经 `migrate-ferriskey` 零改密导入原 `auth.users` UUID 与 bcrypt 哈希） | **共享多 Realm FerrisKey OIDC**（`/realms/{ref}` 兼容 `/auth/v1/*`）+ 纯 Rust 原生微信认证 Broker（`/auth/v1/wechat/*`，RFC 8693），或按需接入外部 SupAuth OIDC |
| **JWT 与 API 密钥** | 原样导入旧 `GOTRUE_JWT_SECRET`、`SUPABASE_ANON_KEY`、`SUPABASE_SERVICE_ROLE_KEY`（自动启用 `legacy_jwt_ref` 跨项目 `ref` 别名校验），同时下发新 `sb_publishable_*` / `sb_secret_*` | 新版客户端切换至 `sb_publishable_*`；待 `observed_legacy_uses_total == 0` 后一键退役旧静态 HS256 密钥 |
| **微信登录链路** | 原样保留现有 `wechat_login` Edge Function（或直接切至 `/auth/v1/wechat/miniprogram`）；`auth.users` UUID 与 `@wechat.com` / `@wechat.local` 存量数据零改动 | 小程序切换至 `POST /auth/v1/wechat/miniprogram`；自动识别存量 `@wechat.com` / `@wechat.local` 伪邮箱与 `unionid`，零重复建号 |
| **REST / RPC 与 RLS** | `/rest/v1/*` 与 `/rest/v1/rpc/*` 在 Postrust `v6.0.0` 原样运行，`auth.uid()` 与 RLS 策略 100% 一致 | 按需将高频复杂写操作渐进演进至 `@supacloud/app` `@Command` 持久化事务边界 |
| **现场卡机 / MQTT** | 在纯 Rust `supacloud-rmqtt` + PG19 `PGMQ` 上保持原域名、`1883` / `8883` 端口与设备鉴权账号不变 | 按需为新增设备签发租户隔离的作用域 MQTT 凭证（`/v1/projects/{ref}/mqtt/credentials`） |

### 本地模式（Local Mode）与 SupAuth 共享模式选型准则

- **存量 Supabase 项目迁移默认采用项目独立 Realm 模式（`local`）**：每个迁移项目独占独立的 `supa_<ref>` 数据库与专属 FerrisKey OIDC Realm（`/realms/{ref}`），通过 `POST /v1/projects/{ref}/auth/migrate-ferriskey`（`ferris-ctl realm import --from supabase --source-preserve-ids`）1:1 保留原 `auth.users` UUID `sub` 与 `$2a$/$2b$/$2y$` bcrypt 哈希（首次登录自动无感升级为 `Argon2id`），并通过 HMAC 签名 Webhook 保持只读投影表、指向 `auth.users(id)` 的业务外键以及 `auth.uid()` RLS 策略零断层。
- **SupAuth 共享模式（`SUPACLOUD_AUTH_RUNTIME_OWNER_REF`）仅用于新建多应用统一身份套件**：共享模式由主项目以 ES256/RS256 非对称密钥统一签发跨应用 SSO 令牌，仅在完成跨系统用户 UUID 归一治理后再行启用。

## 2. 第一阶段：100% 零端侧改动平迁操作单

### 步骤 1.1 创建目标项目并无损导入原 Supabase 认证密钥材料

您可以在创建项目时（`POST /v1/projects`）或针对已创建的 SupaCloud 项目（`POST /v1/projects/{project_ref}/auth/import-supabase` 或 `/api-keys/import-supabase`）一键导入原环境的 `JWT_SECRET`、`ANON_KEY` 与 `SERVICE_ROLE_KEY`。

- **跨项目 `ref` 别名自动兼容（`legacy_jwt_ref`）**：当客户从 Supabase Cloud（例如原项目 `ref` 为 `dglewlzugrtygzysqrce`）迁移至语义化的 SupaCloud 项目（例如 `seagoo`）时，已发版小程序与存量用户 JWT 载荷中的 `"ref"` 声明仍为 `"dglewlzugrtygzysqrce"`。SupaCloud 会在验签通过后自动写入 `legacy_jwt_ref = "dglewlzugrtygzysqrce"`（`SUPACLOUD_IMPORTED_LEGACY_JWT_REF`），在 `control-bff`、`data-gateway`、`realtime-gateway` 与 `opsd` 全链路放行该受信别名，且**绝不覆盖**导入的原 `ANON_KEY` 与 `SERVICE_ROLE_KEY`。
- **官方自托管 Docker 无 `ref` 密钥自动兼容**：官方 Docker Compose 模板签发的密钥通常不含 `"ref"` 字段（仅含 `"iss": "supabase-demo"`），SupaCloud 通过常量时间 SHA-256 密钥摘要（`anon_key_hash` / `service_role_key_hash`）直接精确定位所属租户。

通过 SupaCloud CLI 执行导入：

```bash
supacloud auth import-supabase \
  --ref seagoo \
  --jwt-secret "<ORIGINAL_GOTRUE_JWT_SECRET>" \
  --anon-key "<ORIGINAL_SUPABASE_ANON_KEY>" \
  --service-role-key "<ORIGINAL_SUPABASE_SERVICE_ROLE_KEY>"
```

或通过控制面 HTTP API 导入：

```bash
curl -X POST "https://console.example.com/v1/projects/seagoo/auth/import-supabase" \
  -H "Authorization: Bearer ${MASTER_OR_ADMIN_TOKEN}" \
  -H "Content-Type: application/json" \
  -d '{
    "jwt_secret": "<ORIGINAL_GOTRUE_JWT_SECRET>",
    "jwt_secret_is_base64": false,
    "anon_key": "<ORIGINAL_SUPABASE_ANON_KEY>",
    "service_role_key": "<ORIGINAL_SUPABASE_SERVICE_ROLE_KEY>"
  }'
```

导入完成后，SupaCloud 自动以 `enc:v2:` AES-256-GCM 信封加密落盘至 `public.projects`，原子同步 `<ref>.env` 与 `<ref>.conf`，广播 `NOTIFY supacloud_gateway_sync` 并热重载 `data-gateway`、`postrust` 与项目认证 Realm 配置。

### 步骤 1.2 迁移 PostgreSQL `auth`、`public` 与 `storage` 全量数据

从源端 Supabase 数据库导出 `auth`、`public` 与 `storage` Schema 并恢复至目标租户库 `supa_<project_ref>`，确保所有 `auth.users.id` UUID、密码哈希、活跃 `refresh_tokens`、业务表、RLS 策略及 SQL RPC 函数完整保留：

```bash
pg_dump "${SOURCE_SUPABASE_DB_URL}" \
  --no-owner --no-privileges \
  --schema=auth --schema=public --schema=storage \
  --file=supabase_migration.sql

psql "${TARGET_SUPACLOUD_TENANT_DB_URL}" \
  --single-transaction \
  --file=supabase_migration.sql
```

导入 SQL 函数与视图后，按需触发 Postrust Schema 缓存热重载：

```bash
supacloud project service_control --ref seagoo --service postrust --action reload
```

### 步骤 1.3 兼容过渡期 Edge Functions、自定义域名与 `1883` MQTT 硬件接入

1. **预先托管微信小程序密钥（`enc:v2:`）**：在控制面配置微信小程序 `app_id` 与 `app_secret` 时，SupaCloud 除了写入 `project_control_secrets`（`scope = "wechat-auth"`），还会自动将加密后的 `WECHAT_MINIPROGRAM_APP_ID` 与 `WECHAT_MINIPROGRAM_APP_SECRET` 同步至 `project_secrets`，使迁移过来的旧 `wechat_login` Edge Function 无需改动即可继续读取环境变量：

```bash
curl -X POST "https://console.example.com/v1/projects/seagoo/auth/wechat/miniprogram" \
  -H "Authorization: Bearer ${MASTER_OR_ADMIN_TOKEN}" \
  -H "Content-Type: application/json" \
  -d '{
    "app_id": "wx1234567890abcdef",
    "app_secret": "<WECHAT_MINIPROGRAM_APP_SECRET>",
    "pseudo_email_domain": "wechat.supacloud.local",
    "legacy_email_domains": ["wechat.com", "wechat.local"]
  }'
```

2. **部署存量自定义 Edge Functions（第一阶段免发版兼容）**：若线上小程序仍在调用 `/functions/v1/wechat_login`，直接通过 `supacloud edge_functions deploy` 原样部署即可。
3. **绑定原业务域名与 `1883` MQTT 设备凭证**：在控制面绑定原 API 域名（`POST /v1/projects/seagoo/domains`），并将存量现场卡机/物联网设备的 MQTT 账号导入 `/v1/projects/seagoo/mqtt/credentials`，现场设备即可继续直连 `1883` / `8883` 端口并将上行报文经 `supacloud-mqtt-ingress` 写入 PostgreSQL 19 `PGMQ`。

### 步骤 1.4 DNS 切流前四项联调预检

在修改公网 DNS 解析前，通过 `Host` 头直连新网关 IP 完成预检：

```bash
# 1. 验证原 SUPABASE_ANON_KEY 在无 x-supacloud-project-ref 头时可正常调用 /rest/v1/rpc/*
curl -i "https://127.0.0.1/rest/v1/rpc/health_check" \
  -H "Host: api.customer.example.com" \
  -H "apikey: ${ORIGINAL_SUPABASE_ANON_KEY}" \
  -H "Authorization: Bearer ${ORIGINAL_SUPABASE_ANON_KEY}"

# 2. 验证存量已登录用户的旧 access_token 可直接通过 RLS 与 /auth/v1/user 鉴权
curl -i "https://127.0.0.1/auth/v1/user" \
  -H "Host: api.customer.example.com" \
  -H "apikey: ${ORIGINAL_SUPABASE_ANON_KEY}" \
  -H "Authorization: Bearer ${EXISTING_USER_ACCESS_TOKEN}"
```

两项均返回 `200 OK` 后，将源域名 DNS TTL 调低至 `60s` 并切换至 SupaCloud 网关。线上已登录小程序用户与现场 MQTT 硬件均可无缝过渡。

## 3. 第二阶段：平滑升级纯 Rust 原生微信认证与 `sb_publishable_*` 密钥体系

第一阶段稳定运行后，可在常规小程序/客户端发版窗口内平滑切换至原生微信认证接口与不透明 API Key，彻底淘汰伪邮箱硬编码密码的自定义 Edge Function。

### 步骤 2.1 切换至纯 Rust 原生 `/auth/v1/wechat/*` 认证端点

SupaCloud 内置纯 Rust 微信认证 Broker（`supacloud-auth-broker::wechat`），由 `pingap-edge`、`data-gateway` 与 `control-bff` 全链路原生承载，**无需动态拼接或部署任何 Edge Function 代码**，且所有密钥均以 `enc:v2:` 信封加密保护：

| 微信渠道 | 控制面配置接口 | 数据面原生登录接口 | 核心能力 |
| --- | --- | --- | --- |
| **微信小程序** | `POST /v1/projects/{ref}/auth/wechat/miniprogram`（或 Web Console `wechat_miniprogram`） | `POST /auth/v1/wechat/miniprogram` | `jscode2session` 换取 `openid`/`unionid`、可选 `phone_code`（`getuserphonenumber`）实时换取手机号、可选 AES-128-CBC `encrypted_data` + `iv` 解密并强制校验 `watermark.appid`（`session_key` 绝不出服务端） |
| **微信公众号（MP）** | `POST /v1/projects/{ref}/auth/wechat/mp`（或 Web Console `wechat_mp`） | `GET` / `POST /auth/v1/wechat/mp` | 生成 `snsapi_userinfo` / `snsapi_base` OAuth2 授权跳转链接、回调 Fragment 会话下发或 JSON `code` 兑换 |
| **微信开放平台（网页扫码）** | `POST /v1/projects/{ref}/auth/wechat/open`（或 Web Console `wechat`） | `GET` / `POST /auth/v1/wechat/open` | 生成 `snsapi_login` 网页扫码登录链接、受 `site_url` / `uri_allow_list` 白名单保护的回调跳转或 JSON `code` 兑换 |

#### 微信小程序客户端升级代码示例

将原先调用自定义 `wechat_login` 云函数 + `signInWithPassword` 的两步伪邮箱登录，替换为单次原生 `/auth/v1/wechat/miniprogram` 请求（由 `auth-broker` 经 RFC 8693 向 FerrisKey 兑换令牌），并将返回的兼容会话直接注入 `supabase.auth.setSession`：

```ts
const { code } = await wx.login();

const res = await fetch(`${SUPACLOUD_URL}/auth/v1/wechat/miniprogram`, {
  method: "POST",
  headers: {
    "Content-Type": "application/json",
    apikey: SUPACLOUD_PUBLISHABLE_KEY, // sb_publishable_*（双轨期亦兼容旧 anon key）
  },
  body: JSON.stringify({
    code,
    phone_code: buttonEvent?.detail?.code, // 可选：一键绑定微信已验证的 E.164 手机号
  }),
});

if (!res.ok) {
  throw new Error(`WeChat login failed: ${res.status}`);
}

const session = await res.json();
await supabase.auth.setSession({
  access_token: session.access_token,
  refresh_token: session.refresh_token,
});
```

#### 存量伪邮箱老用户“零重复建号”自动识别机制

当早期通过旧 Supabase `wechat_login` 云函数注册的老用户首次通过原生 `/auth/v1/wechat/miniprogram`（或 `/auth/v1/wechat/mp`、`/auth/v1/wechat/open`）登录时：

1. **跨端 `unionid` 与 `openid` 元数据优先合一**：优先在 `auth.users` 中匹配 `user_metadata.unionid`（实现小程序、公众号、网页扫码同一微信主体自动归并至同一用户 UUID）或精确匹配 `user_metadata.openid`。
2. **大小写感知的存量伪邮箱自动匹配**：微信 `openid` 含大小写混合字符，而 GoTrue 落盘 `auth.users.email` 时统一转为小写。SupaCloud 会按序检索 `${openid_lower}@<pseudo_email_domain>`、`${openid_lower}@wechat.com` 与 `${openid_lower}@wechat.local`，并通过已存 `user_metadata.openid` 防范极小概率的大小写哈希碰撞。
3. **保留原 UUID 并经 RFC 8693 签发正式 OIDC 会话**：命中老用户后，100% 保留其原有 `auth.users.id` UUID（业务表外键与历史订单零断链），自动补全 `openid`、`unionid` 与已验证手机号，通过 RFC 8693 Token Exchange 由 FerrisKey 签发正式会话并同步只读投影，在响应中返回 `"wechat": { "legacy_user_matched": true }`。

### 步骤 2.2 双轨切换 `sb_publishable_*` / `sb_secret_*` 并安全退役旧静态密钥

1. **新版端侧切换至 `sb_publishable_*`**：通过 `GET /v1/projects/{project_ref}/api-keys` 获取项目级 `sb_publishable_*` 密钥并随新版小程序发布；双轨运行期间，`sb_publishable_*` 与导入的旧 `SUPABASE_ANON_KEY` 同时有效。
2. **观测旧密钥残余流量归零**：通过控制面预检接口与 Prometheus 指标（`supacloud_legacy_api_key_uses_total`）确认所有旧版客户端均已完成升级：

```bash
curl "https://console.example.com/v1/projects/seagoo/api-keys/legacy-policy" \
  -H "Authorization: Bearer ${MASTER_OR_ADMIN_TOKEN}"
```

3. **一键退役旧 HS256 静态密钥**：当 `es256_jwt_keys_active` 为 `true` 且 `observed_legacy_uses_total` 降至 `0` 后，执行退役指令关闭旧静态 `anon` / `service_role` 密钥：

```bash
curl -X PATCH "https://console.example.com/v1/projects/seagoo/api-keys/legacy-policy" \
  -H "Authorization: Bearer ${MASTER_OR_ADMIN_TOKEN}" \
  -H "Content-Type: application/json" \
  -d '{ "legacy_api_keys_enabled": false }'
```

若切流后发现个别遗留终端仍在使用旧密钥，随时发送 `{"legacy_api_keys_enabled": true}` 即可在数秒内跨 `pingap-edge`、`data-gateway` 与 `realtime-gateway` 热恢复，无需重启数据库或 FerrisKey 认证服务。

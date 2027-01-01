# 存量业务项目零重置密码迁移至 FerrisKey OIDC 2.1 + PKCE 操作手册

[English](./ferriskey-oidc-migration.md) | [简体中文](./ferriskey-oidc-migration.zh-CN.md)

本手册规定存量 SupaCloud 业务项目从单租户独立驻留 GoTrue（`supacloud-gotrue@<ref>.service`）切换至共享 **Zero-Fork FerrisKey `v0.10.2` 多 Realm OIDC 2.1 + PKCE** 运行时（`1 Project = 1 FerrisKey Realm`，路径 `/realms/{project_ref}`）的标准操作流程。整个迁移过程不强制用户重置密码，也不修改业务数据库现有的外键与 `FORCE ROW LEVEL SECURITY` 策略。

## 1. 迁移边界与四项保留契约

SupaCloud 采用纯标准 OIDC 2.1 + PKCE 切流方案，不保留旧版 GoTrue JSON 密码接口兼容转换层。存量业务数据库与账号凭证依靠以下四项平台机制保持连续运行：

1. `supacloud_iam` 独立库与多 Realm 隔离：FerrisKey 将身份与凭证数据存放在独立的 `supacloud_iam` PostgreSQL 数据库中，建库时默认执行 `REVOKE CONNECT ON DATABASE supacloud_iam FROM PUBLIC`，进程以非特权系统账户 `supacloud-ferriskey` 运行，每个项目按 `project_ref` 映射为独立 `/realms/{project_ref}`。
2. `bcrypt` 哈希零重置导入与 Argon2id 透明升级：GoTrue 存量 `$2a$`、`$2b$`、`$2y$` `bcrypt` 哈希（cost `4..=14`，60 字符）连同原用户 `id`（`sub` UUID）直接导入 FerrisKey。用户首次使用原密码登录通过后，FerrisKey 自动在后台将密码重哈希升级为 **Argon2id**；含冒号的角色名（例如 `dept:canteen`）自动规范化为下划线（`dept_canteen`）。
3. 业务表 `FORCE RLS` 与外键零 DDL 改动：`control-bff` 拉取并清洗 `/realms/{project_ref}/protocol/openid-connect/certs` 公钥集，同步写入 `projects.config.auth.oauth_server.jwt_jwks` 与租户 `<ref>.env` `JWT_JWKS`，供 `Postrust`、`data-gateway`、`realtime-gateway` 与 `edge-runtime` 直接验签。同时，带时间戳防重放与 `delivery_id` 幂等去重的 HMAC-SHA256 Webhook 会将 `user.created`、`user.updated`、`user.deleted` 事件实时投影到业务库只读 `supa_<ref>.auth.users` 表，保证 `auth.uid()`、`auth.jwt()` 与业务外键继续生效。
4. 国内认证通道（`Abyss` 联邦与 RFC 8693 换票）：微信开放平台、微信公众号、支付宝、钉钉、企业微信、飞书共 6 类通道由 `supacloud-auth-broker` 封装为标准 ES256 OIDC 上游并挂载到 FerrisKey **Abyss** 身份联邦；微信小程序 `code2Session` 与腾讯云短信 OTP 则通过 RFC 8693 Token Exchange 签发同源 Realm ES256 JWT。

## 2. 引导式迁移脚本与双库灾备预检

仓库内置 `scripts/migrate_project_to_ferriskey.ts`（`bun run migrate:ferriskey`），默认工作在只读 Dry-Run 模式；一旦发现前端泄露 `service_role` 密钥或存量库存在不支持的密码哈希算法，脚本会在写入前主动阻断。

### 2.1 宿主机双库灾备快照

在变更生产 Realm 之前，先在宿主机对 `supacloud_meta`（`control-plane.pgdump`）与 `supacloud_iam`（`iam-plane.pgdump`）生成带 SHA-256 校验票据的双库备份：

```bash
DATABASE_URL="postgresql://postgres@127.0.0.1:5432/supacloud_meta" \
SUPACLOUD_IAM_DATABASE_URL="postgresql://postgres@127.0.0.1:5432/supacloud_iam" \
  /usr/local/bin/supacloud-platformd control-plane-safety preflight \
  /var/lib/supacloud/backups/pre-ferriskey-cutover
```

### 2.2 使用 `bun run migrate:ferriskey` 分阶段推进

按「代码预检 -> Realm 编排与 Dry-Run 审计 -> 在线导入与切流验收」三步依次执行：

```bash
# 阶段 A：扫描本地业务前端/应用仓库中的旧版 GoTrue 密码与注册调用点
bun run migrate:ferriskey -- \
  --preflight-only \
  --project-dir /path/to/your-app \
  --json

# 阶段 B：实时编排 FerrisKey Realm（含 JWKS / Abyss / Aegis 下发）并执行只读 Dry-Run 审计
MASTER_TOKEN="${MASTER_TOKEN}" bun run migrate:ferriskey -- \
  --ref seagoo \
  --api-url http://127.0.0.1:9090 \
  --provision \
  --redirect-uri "https://app.seagoo.cn/auth/callback,http://127.0.0.1:5173/auth/callback" \
  --dry-run \
  --json

# 阶段 C：执行在线零重置 bcrypt 导入，并自动探测 OIDC 发现端点、ES256 JWKS 与 410 守卫
MASTER_TOKEN="${MASTER_TOKEN}" bun run migrate:ferriskey -- \
  --ref seagoo \
  --api-url http://127.0.0.1:9090 \
  --project-dir /path/to/your-app \
  --provision \
  --redirect-uri "https://app.seagoo.cn/auth/callback,http://127.0.0.1:5173/auth/callback" \
  --execute-online \
  --project-url https://api.seagoo.cn \
  --verify-cutover \
  --json
```

### 2.3 Dry-Run 审计准入标准

开启 `--execute-online`（或在 Web Console `Auth -> FerrisKey Realm` 点击在线执行）前，逐项核对 `dry_run_summary`：

| 审计字段 | 准入条件 | 异常处置方式 |
| :--- | :--- | :--- |
| `bcrypt_preserved_count` | 等于存量密码登录有效用户数 | 确认密码前缀为 `$2a$` / `$2b$` / `$2y$` 且 cost 位于 `4..=14` |
| `passwordless_count` | 等于纯短信 OTP / 小程序无密码账号数 | 原样导入无密码账户，迁移后继续通过短信 OTP 或 Abyss 扫码登录 |
| `unsupported_hash_count` | **必须等于 `0`**（大于 `0` 时脚本默认阻断） | 先为历史非 `bcrypt` 账号下发重置链接或完成清洗，再决定是否显式传入 `--allow-unsupported-hashes` |
| `sanitized_colon_roles` | 统计 `:` 被替换为 `_` 的角色数 | 若大于 `0`，同步更新业务代码中引用旧冒号角色名的权限判断逻辑 |

## 3. 超大规模租户离线批量导入（10 万用户以上）

10 万用户以内的项目可直接使用 `--execute-online`，由 `control-bff` 通过租户连接池读取 `supa_<ref>.auth.users` 完成在线导入（内部字段 `bcrypt_hash_for_import` 已标注 `#[serde(skip_serializing)]`，哈希不会出现在 HTTP 响应中）。10 万用户以上的大表建议在数据库宿主机导出 CSV 后调用 `ferris-ctl` 批量写入：

```bash
export PROJECT_REF="seagoo"

psql "postgresql://postgres@127.0.0.1:5432/supa_${PROJECT_REF}" -c "\copy (
  SELECT id, email, encrypted_password, (email_confirmed_at IS NOT NULL) AS email_verified, created_at
  FROM auth.users WHERE deleted_at IS NULL AND is_anonymous = false
) TO '/tmp/${PROJECT_REF}_users.csv' WITH CSV HEADER"

ferris-ctl import-supabase-users \
  --realm "${PROJECT_REF}" \
  --input "/tmp/${PROJECT_REF}_users.csv"
shred -u "/tmp/${PROJECT_REF}_users.csv"
```

导入完成后，在租户库 `supa_<project_ref>` 核对影子表有效用户数：

```sql
SELECT count(*) AS total_users,
       count(*) FILTER (WHERE encrypted_password LIKE '$2%') AS bcrypt_users
FROM auth.users
WHERE deleted_at IS NULL;
```

## 4. 业务前后端 OIDC 2.1 + PKCE 改造模板

### 4.1 浏览器与小程序客户端（`@supacloud/js`）

业务侧原有的 `supabase.from(...)`、`supabase.storage` 与 `supabase.channel(...)` 调用无需修改。将密码登录替换为 `SupaCloudFerrisKeyOidcClient`，并在初始化 `createClient` 时挂载 `createSupaCloudOAuthFetch`，即可把 `supabase-js` 的后台 `refresh_token` 续期自动改写到 FerrisKey OIDC Token 端点：

```typescript
import { createClient } from "@supabase/supabase-js";
import {
  createFerrisKeyOidcClient,
  createPkceChallenge,
  createSupaCloudOAuthFetch,
} from "@supacloud/js";

const PROJECT_URL = "https://api.seagoo.cn";
const REALM = "seagoo";
const CLIENT_ID = `${REALM}-web`;
const PUBLISHABLE_KEY = "sb_publishable_xxx";
const REDIRECT_URI = `${window.location.origin}/auth/callback`;

export const oidc = createFerrisKeyOidcClient({
  baseUrl: PROJECT_URL,
  realm: REALM,
  clientId: CLIENT_ID,
  routeStyle: "gateway",
  apikey: PUBLISHABLE_KEY,
});

export const supabase = createClient(PROJECT_URL, PUBLISHABLE_KEY, {
  global: {
    fetch: createSupaCloudOAuthFetch({
      clientId: CLIENT_ID,
      realm: REALM,
    }),
  },
});

export async function startOidcLogin(
  idpAlias?: "wechat_open" | "wechat_mp" | "dingtalk" | "alipay" | "wecom" | "feishu",
) {
  const pkce = await createPkceChallenge(32);
  const state = crypto.randomUUID();
  sessionStorage.setItem("fk_pkce_verifier", pkce.codeVerifier);
  sessionStorage.setItem("fk_oauth_state", state);

  const authorizeUrl = oidc.buildAuthorizeUrl({
    redirectUri: REDIRECT_URI,
    codeChallenge: pkce.codeChallenge,
    state,
    ...(idpAlias ? { identityProviderAlias: idpAlias } : {}),
  });
  window.location.assign(authorizeUrl);
}

export async function handleOidcCallback(callbackUrl: string) {
  const url = new URL(callbackUrl);
  const code = url.searchParams.get("code") ?? "";
  const returnedState = url.searchParams.get("state") ?? "";
  const expectedState = sessionStorage.getItem("fk_oauth_state") ?? "";
  const codeVerifier = sessionStorage.getItem("fk_pkce_verifier") ?? "";
  sessionStorage.removeItem("fk_pkce_verifier");
  sessionStorage.removeItem("fk_oauth_state");

  if (!code || !expectedState || returnedState !== expectedState) {
    throw new Error("OIDC callback state mismatch or missing authorization code");
  }

  const tokens = await oidc.exchangeAuthorizationCode({
    code,
    redirectUri: REDIRECT_URI,
    codeVerifier,
  });

  if (tokens.refresh_token) {
    await supabase.auth.setSession({
      access_token: tokens.access_token,
      refresh_token: tokens.refresh_token,
    });
  }
  return tokens;
}

export async function loginWithMiniProgram(wxJsCode: string) {
  return oidc.signInWithWechatMiniProgram({ code: wxJsCode });
}

export async function loginWithSmsOtp(phone: string, otpCode: string) {
  return oidc.verifySmsOtp({ phone, token: otpCode });
}
```

### 4.2 服务端与原生应用宿主验签（`@supacloud/host`）

自建后端或 Bun AOT 服务通过 `createSupAuthRequestContext` 绑定项目 `/realms/{realm}` 签发者与 ES256 JWKS 公钥端点，自动拒绝跨 Realm 令牌与浏览器端伪造的 `service_role` 声明：

```typescript
import { createSupAuthRequestContext } from "@supacloud/host";

const REALM = "seagoo";
const ISSUER = `https://api.seagoo.cn/realms/${REALM}`;

export const resolveAuthContext = createSupAuthRequestContext({
  issuer: ISSUER,
  audience: "authenticated",
  clientId: `${REALM}-web`,
  projectId: REALM,
  jwksUrl: `${ISSUER}/protocol/openid-connect/certs`,
  resolveAccess: async (identity) => ({
    projectId: REALM,
    tenantId: identity.subject,
    permissions: [],
  }),
});
```

## 5. 退役接口替换表、上线验收与应急回退

### 5.1 三网关统一 `410 UPGRADE_TO_OIDC_PKCE` 替换对照表

在 FerrisKey 模式下，`data-gateway`、`control-bff` 与 `standalone` 共享 `supacloud_runtime_core::ferriskey_guard` 守卫，对已退役的 GoTrue 专属端点统一返回 `410` 与项目级 OIDC 发现地址：

| 旧版 GoTrue 调用方式 | FerrisKey 模式网关响应 | 标准 OIDC 2.1 + PKCE 替代方案 |
| :--- | :--- | :--- |
| `supabase.auth.signInWithPassword(...)` | `410 UPGRADE_TO_OIDC_PKCE` | `oidc.buildAuthorizeUrl(...)` + `oidc.exchangeAuthorizationCode(...)` |
| `supabase.auth.signUp(...)` | `410 UPGRADE_TO_OIDC_PKCE` | 跳转 FerrisKey Realm 托管注册页走 PKCE 授权码流程 |
| `POST /auth/v1/token?grant_type=password` | `410 UPGRADE_TO_OIDC_PKCE` | 浏览器端改用 PKCE `authorization_code`；服务端机器调用改用 Confidential Client |
| `POST /auth/v1/recover` / `/magiclink` | `410 UPGRADE_TO_OIDC_PKCE` | Realm 登录页自助找回，或由服务端管理员调用 `auth.generate_link` |
| `POST /auth/v1/otp` + `/auth/v1/verify` | **200 OK（原生保留）** | `oidc.sendSmsOtp(...)` + `oidc.verifySmsOtp(...)`（RFC 8693 换票） |
| `POST /auth/v1/wechat/miniprogram` | **200 OK（原生保留）** | `oidc.signInWithWechatMiniProgram(...)`（RFC 8693 换票） |

### 5.2 上线验收五项检查与回退步骤

1. 存量密码登录验证：使用迁移前的存量账号与原密码完成一次 PKCE 登录，确认返回的 JWT 头部为 `alg: "ES256"` 且 `sub` 与原 `auth.users.id` 一致。
2. 数据面 `JWT_JWKS` 与 RLS 验证：携带新签发的 `access_token` 请求 `/rest/v1/<table>` 与 `/functions/v1/<fn>`，确认 `auth.uid()` 正常命中原有业务数据。
3. Webhook 影子表投影验证：在 Web Console 新建或禁用一名测试用户，确认 `supa_<ref>.auth.users` 在数秒内同步更新。
4. 退役端点 `410` 守卫验证：确认 `POST /auth/v1/signup` 返回 HTTP `410`、`code: "UPGRADE_TO_OIDC_PKCE"` 及当前项目的 `oidc_discovery_url`。
5. 应急回退预案：由于迁移读取 `supa_<ref>.auth.users` 时未破坏原有记录，若上线窗口发现第三方旧客户端尚未升级完毕，可将 `SUPACLOUD_AUTH_ENGINE=gotrue-legacy` 切回旧版单租户路由应急；若需执行平台级数据库灾备回退，运行 `supacloudctl restore-db --from /var/lib/supacloud/backups/pre-ferriskey-cutover` 即可校验 SHA-256 摘要并同步恢复 `supacloud_meta` 与 `supacloud_iam` 双库。

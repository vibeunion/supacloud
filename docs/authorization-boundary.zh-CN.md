# 身份认证、零分叉 FerrisKey OIDC、国内登录与 ReBAC v1.2 授权边界手册

[English](authorization-boundary.md) | [简体中文](authorization-boundary.zh-CN.md)

SupaCloud 严格划分三个互不越权、失败关闭（fail-closed）的安全平面：**平台协作者 RBAC**、**项目终端用户认证（零分叉 FerrisKey `v0.10.x` 多 Realm OIDC）**与**业务对象级授权（PostgreSQL RLS + 编译期 ReBAC v1.2）**。

## 1. 三层非重叠安全平面

| 安全平面 | 权威组件 | 管辖范围 |
| --- | --- | --- |
| **平台协作者 RBAC** | `supacloud-platformd`（`control-bff` + `auth-broker`） | 组织团队、项目归属、细粒度协作者能力白名单（`operations.read`、`operations.manage`、数据库/密钥作用域）、审计导出与 `sb_*` API Key 轮换 |
| **项目终端用户认证** | 共享多 Realm FerrisKey `v0.10.x`（`supacloud-ferriskey.service` `:3333`，独立 `supacloud_iam` 库） | 按项目隔离的 OIDC Realm（`/realms/{project_ref}`）、WebAuthn/Passkey 与 TOTP MFA、OAuth 2.1 / OIDC 授权服务器与动态客户端注册（DCR）、Abyss 联邦身份源、RFC 8693 令牌交换与非对称 ES256 JWT 签发 |
| **应用与数据对象授权** | PostgreSQL `FORCE ROW LEVEL SECURITY` + `@Command` + ReBAC v1.2 | 租户成员资格校验、行/列级数据可见性（`auth.uid()`、`auth.jwt()`）、`supa_<ref>.auth.users` 只读 Webhook 投影、持久化命令权限与基于关系图的资源访问控制 |

合法的 JWT `sub` 绝不代表自动拥有跨项目成员身份。`data-gateway`、`realtime-gateway`、`postrust` 与 `@supacloud/host` 在映射身份前均严格校验 `iss`（`/realms/{project_ref}`）、`aud`、`exp` 与非对称 JWKS 公钥（`ES256`/`RS256`），跨 Realm 令牌或客户端伪造身份头（如 `x-user-id`）一律失败关闭。

## 2. 零分叉 FerrisKey 多 Realm 架构与 GoTrue 退役

| 架构维度 | 零分叉 FerrisKey `v0.10.x` 实施契约 |
| --- | --- |
| **进程收敛与库级隔离** | 直接退役每项目独立的 `supacloud-gotrue@<ref>.service`（`:41xx`）Go 进程，收敛为单实例共享 Rust `supacloud-ferriskey.service`（`:3333`），其内部状态独立存储于 `supacloud_iam` 库，上游代码零魔改、可随时随官方版本无缝升级 |
| **PostgreSQL RLS 与外键触发器零断层** | 租户业务库（`supa_<ref>`）完整保留 `auth.uid()`、`auth.jwt()`、`auth.role()` 以及只读投影表 `auth.users` / `auth.identities`；通过 FerrisKey HMAC-SHA256 签名 Webhook（`POST /v1/projects/{ref}/auth/webhooks/ferriskey`，校验 `x-ferriskey-timestamp` 与 `x-ferriskey-signature`）实时幂等同步用户生命周期，业务表外键与触发器无需拆卸 |
| **Realtime 纯非对称 JWKS 鉴权** | `supacloud-realtime-gateway` 原生支持无对称 `JWT_SECRET` 的纯 JWKS 租户验签与角色归一化，并强制拦截跨 Realm 令牌订阅私有频道 |
| **存量用户零改密平迁** | `POST /v1/projects/{ref}/auth/migrate-ferriskey` 与 `ferris-ctl realm import --from supabase --source-preserve-ids` 原样保留存量 UUID `sub`（确保 `auth.uid()` 零漂移），直接导入 GoTrue `$2a$`/`$2b$`/`$2y$` bcrypt 哈希（cost `4..=14`，60 字符），并在用户首次成功登录时自动无感重哈希为 `Argon2id` |

## 3. 项目级 OAuth 2.1 / OIDC 服务端与国内认证外挂适配层

### OAuth 2.1 / OIDC 授权服务器

每个项目对应的 `/realms/{project_ref}`（网关同时兼容 `/auth/v1/*` 映射）开箱提供标准 OAuth 2.1 / OIDC 服务：

- 自动发现与公钥端点：`GET /realms/{ref}/.well-known/openid-configuration`（兼容 `GET /auth/v1/.well-known/openid-configuration`）与 `GET /realms/{ref}/protocol/openid-connect/certs`。
- PKCE `S256` 授权码流、动态客户端注册（`POST /realms/{ref}/clients/register`）与 RFC 8693 标准令牌交换（`urn:ietf:params:oauth:grant-type:token-exchange`）。

### 零分叉国内登录源与腾讯云短信 OTP（`crates/auth-broker`）

所有国内特有认证协议全部收敛在平台侧 `supacloud-auth-broker` 中，通过标准 OIDC 联邦与 RFC 8693 与上游 FerrisKey 对接：

- **Abyss OIDC 标准联邦桥（`/auth/v1/bridge/oidc/{provider}/*`）**：将非标准浏览器跳转协议（**微信开放平台网页扫码**、**微信公众号 OAuth2**、**支付宝**、**钉钉**、**企业微信**、**飞书**）包装为标准 ES256 OIDC Identity Provider，由上游 FerrisKey **Abyss** 模块原生完成账号联邦与关联。
- **微信小程序原生登录（`POST /auth/v1/wechat/miniprogram`）**：在 `auth-broker` 内完成 `jscode2session`、`phone_code` 换绑与 AES-128-CBC `encrypted_data` + `iv` 解密（强校验 `watermark.appid`），零重复匹配存量 `@wechat.com` / `@wechat.local` / `unionid` / `openid` 用户以保留原 UUID `sub`，再通过 **RFC 8693 Token Exchange** 由 FerrisKey 签发正规 OIDC 会话。
- **腾讯云短信 OTP 原生闭环（`POST /auth/v1/otp` 与 `POST /auth/v1/verify`）**：由 `auth-broker` 生成 CSPRNG 6 位验证码、仅缓存 HMAC-SHA256 摘要、强制执行 60 秒重发冷却（`429`）与 5 次防爆破上限（`429`），直连腾讯云短信 API v3 下发，验码通过后经 **RFC 8693 Token Exchange** 换取 FerrisKey 会话令牌。

## 4. 编译期 ReBAC v1.2 静态治理（`SC4040`–`SC4043`）

当平面角色字符串不足以表达对象关系图权限（如目录层级继承、单据审阅人指派）时，`@supacloud/app` 与 `@supacloud/compiler` 基于 ZModel `supacloud:rebac*` 元数据在编译期执行 ReBAC v1.2 静态校验：

```ts
import { Controller, Get, RequirePermission, createRebacGuardAspect } from "@supacloud/app";

@Controller("/documents")
export class DocumentsController {
  @Get("/:docId", {
    params: DocParamsSchema,
    responses: { 200: DocDetailSchema },
    aspects: [
      createRebacGuardAspect({
        resourceType: "document",
        relation: "viewer",
        resourceIdParam: "docId",
      }),
    ],
  })
  @RequirePermission("document:viewer")
  getDocument() { /* ... */ }
}
```

### 静态 ReBAC 诊断规则

- **`SC4035`**：禁止将路由级 ReBAC 切面织入 `auth: "public"` 公开端点或 `transaction: "required"` 的 `@Command`（Command 授权统一在持久化事务边界内执行）。
- **`SC4040`（`rebac-missing-contract`）**：命中 `fabric.verify.requireRebacGovernance` 的操作缺失 ReBAC 守卫或资源契约。
- **`SC4041`（`rebac-unknown-resource-param`）**：`resourceIdParam` 引用的参数不存在于路由 TypeBox `params`/`query`/`body` Schema 中。
- **`SC4042`（`rebac-catalog-mismatch`）**：`resourceType` 或 `relation` 未在 ZModel ReBAC 关系目录中声明。
- **`SC4043`（`rebac-spec-invariant`）**：检测 ZModel 元数据中的循环或非法关系元组定义。
- **`SC4230`**：通过治理棘轮防止意外移除 `requireRebacGovernance` 规则。

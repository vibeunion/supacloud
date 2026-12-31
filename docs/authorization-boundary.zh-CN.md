# 身份认证、OAuth 2.1 / OIDC、国内登录与 ReBAC v1.2 授权边界手册

[English](authorization-boundary.md) | [简体中文](authorization-boundary.zh-CN.md)

SupaCloud 严格划分三个互不越权、失败关闭（fail-closed）的安全平面：**平台协作者 RBAC**、**项目终端用户认证（GoTrue `v2.200.0` / SupAuth）**与**业务对象级授权（PostgreSQL RLS + 编译期 ReBAC v1.2）**。

## 1. 三层非重叠安全平面

| 安全平面 | 权威组件 | 管辖范围 |
| --- | --- | --- |
| **平台协作者 RBAC** | `supacloud-platformd`（`control-bff` + `auth-broker`） | 组织团队、项目归属、细粒度协作者能力白名单（`operations.read`、`operations.manage`、数据库/密钥作用域）、审计导出与 `sb_*` API Key 轮换 |
| **项目终端用户认证** | 每项目独立 GoTrue `v2.200.0`（`:410x`）或 SupAuth 主项目 GoTrue | 终端用户注册登录、TOTP/短信 MFA、OAuth/OIDC/SSO 登录源、项目级 OAuth 2.1 授权服务器、签发 JWT（`sub`、`role`、`aal`、`amr`）与 Auth Hooks |
| **应用与数据对象授权** | PostgreSQL `FORCE ROW LEVEL SECURITY` + `@Command` + ReBAC v1.2 | 租户成员资格校验、行/列级数据可见性、持久化命令权限与基于关系图的资源访问控制 |

合法的 JWT `sub` 绝不代表自动拥有跨项目成员身份。所有受保护端点在映射身份前均严格校验 `iss`、`aud`、`exp` 与受信签名公钥，绝不信任未验签的解码负载或客户端传入的身份头（如 `x-user-id`）。

## 2. GoTrue `v2.200.0` 本地模式与 SupAuth 共享认证中心

| 模式 | 配置方式 | 运行与密码学规则 |
| --- | --- | --- |
| **本地模式（默认）** | 每项目独立 `supacloud-gotrue@<ref>.service` | 独占 `supa_<ref>.auth` Schema、`enc:v2:` 加密保存的项目 `JWT_SECRET`（支持通过 `POST /v1/projects/{ref}/auth/import-supabase` 原样导入外部 Supabase `JWT_SECRET` 及跨项目 `legacy_jwt_ref` 别名），以及完整的单项目 Studio 用户/登录源管理 |
| **SupAuth 共享模式** | `SUPACLOUD_AUTH_RUNTIME_OWNER_REF=<owner-ref>` | 主项目强制采用非对称 **ES256 或 RS256** 签发令牌（拒绝仅启用 HS256 的主项目）。从属项目不运行本地 GoTrue，将 `/auth/v1` 路由至 `<owner-ref>` 并通过公开 JWKS 验签，同时禁用 Studio 内的 GoTrue 写操作，由本地 `supa_<ref>` 库独立掌控业务表、成员关系与 RLS |

注：由于上游 Realtime 租户鉴权协议依赖单项目对称密钥而非外部非对称 JWKS，共享模式下的从属项目暂不支持需鉴权的 Realtime 私有频道；需要鉴权 Realtime 订阅或存量 Supabase 零停机平迁的项目请使用本地模式（详见 [Supabase 零停机平迁与原生微信认证升级指南](./supabase-migration.zh-CN.md)）。

## 3. 项目级 OAuth 2.1 / OIDC 服务端与国内企业登录

### OAuth 2.1 / OIDC 授权服务器

每个本地模式项目（或 SupAuth 主项目）均可直接作为符合标准的 OAuth 2.1 / OIDC 身份提供方：

- 自动发现与公钥端点：`GET /auth/v1/.well-known/openid-configuration` 与 `GET /auth/v1/.well-known/jwks.json`。
- PKCE 授权码与客户端管理：通过 Web Console 或 CLI（`supacloud auth oauth-clients`）注册机密或公开 PKCE 客户端。

### 国内 OAuth 登录源与腾讯云短信 OTP

平台内置纯 Rust 原生适配器，无需外挂第三方认证代理或动态部署云函数即可开箱接入国内企业与消费级登录：

- **微信生态（`wechat` / `wechat_miniprogram` / `wechat_mp`）**：由 `supacloud-auth-broker::wechat` 原生承载 `/auth/v1/wechat/open`（开放平台网页扫码）、`/auth/v1/wechat/mp`（公众号 OAuth2）与 `/auth/v1/wechat/miniprogram`（小程序 `jscode2session`、`phone_code` 换取手机号、AES-128-CBC `encrypted_data` + `iv` 解密与 `watermark.appid` 校验，`enc:v2:` 密钥加密落盘，并自动零重复匹配存量 `@wechat.com` / `@wechat.local` 迁移用户）。
- **支付宝与钉钉**：企业级与消费级 OAuth2 身份交换及自动账号关联策略。
- **腾讯云短信 OTP**：原生支持腾讯云短信 SDK AppID、备案签名 `SignName`、模板 `TemplateId` 及按 IP / 手机号多维限流。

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

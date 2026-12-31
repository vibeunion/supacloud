# Authentication, OAuth 2.1 / OIDC, China Auth & ReBAC v1.2 Manual

[English](authorization-boundary.md) | [简体中文](authorization-boundary.zh-CN.md)

SupaCloud enforces three distinct, fail-closed security planes: **Platform Collaborator RBAC**, **Project End-User Authentication (GoTrue `v2.200.0` / SupAuth)**, and **Object-Level Business Authorization (PostgreSQL RLS + Compile-Time ReBAC v1.2)**.

## 1. Three Non-Overlapping Security Planes

| Security Plane | Authority | Governed Surface |
| --- | --- | --- |
| **Platform Collaborator RBAC** | `supacloud-platformd` (`control-bff` + `auth-broker`) | Organization teams, project ownership, fine-grained collaborator capability allowlists (`operations.read`, `operations.manage`, DB/secret scopes), audit exports, and `sb_*` API key rotation |
| **Project End-User Authentication** | Per-project GoTrue `v2.200.0` (`:410x`) or SupAuth Owner GoTrue | End-user sign-in, TOTP/Phone MFA, OAuth/OIDC/SSO providers, project OAuth 2.1 authorization server, signed JWT issuance (`sub`, `role`, `aal`, `amr`), and Auth Hooks |
| **Application & Data Authorization** | PostgreSQL `FORCE ROW LEVEL SECURITY` + `@Command` + ReBAC v1.2 | Tenant membership validation, row/column visibility, durable command permissions, and relationship-based resource access |

A valid JWT `sub` never implies cross-project membership. Protected endpoints verify `iss`, `aud`, `exp`, and allowed signing keys before mapping identity; unverified decoded JWT payloads or client-supplied identity headers (`x-user-id`) are never trusted.

## 2. GoTrue `v2.200.0` Local Mode vs. SupAuth Shared Authority

| Mode | Configuration | Operational & Cryptographic Rules |
| --- | --- | --- |
| **Local Mode** (default) | Per-project `supacloud-gotrue@<ref>.service` | Dedicated `supa_<ref>.auth` schema, AES-256-GCM encrypted project `JWT_SECRET` (including imported external Supabase `JWT_SECRET` and cross-`ref` `legacy_jwt_ref` aliases via `POST /v1/projects/{ref}/auth/import-supabase`), and full per-project Studio user/provider management |
| **SupAuth Shared Mode** | `SUPACLOUD_AUTH_RUNTIME_OWNER_REF=<owner-ref>` | Owner project signs tokens with asymmetric **ES256 or RS256** (HS256-only owners are rejected). Dependents run zero local GoTrue processes, route `/auth/v1` to `<owner-ref>`, verify JWTs via public JWKS, block GoTrue mutations in Studio, and retain local `supa_<ref>` authority for business tables, memberships, and RLS |

Note: Because upstream Realtime tenant auth expects a single project HS256 secret rather than asymmetric external JWKS, authenticated Realtime subscriptions on shared-mode dependent projects remain unsupported; use Local Mode when authenticated Realtime channels or zero-downtime Supabase migrations are required (see [Supabase Migration & Native WeChat Upgrade Guide](./supabase-migration.md)).

## 3. Project-Scoped OAuth 2.1 / OIDC Server & China Enterprise Auth

### OAuth 2.1 / OIDC Authorization Server

Each Local-Mode (or SupAuth owner) project can act as a standards-compliant OAuth 2.1 / OIDC provider:

- Discovery & JWKS: `GET /auth/v1/.well-known/openid-configuration` and `GET /auth/v1/.well-known/jwks.json`.
- PKCE Authorization Code & Client Management: Register confidential or public PKCE clients via Web Console or CLI (`supacloud auth oauth-clients`), with custom client-authentication fixes validated on GoTrue `v2.200.0`.

### China OAuth Providers & Tencent Cloud SMS

First-class built-in pure-Rust adapters cover domestic enterprise and consumer login workflows without external auth proxies or generated Edge Functions:

- **WeChat (`wechat` / `wechat_miniprogram` / `wechat_mp`)**: Pure-Rust `supacloud-auth-broker::wechat` endpoints `/auth/v1/wechat/open` (Open Platform Web QR), `/auth/v1/wechat/mp` (Official Account OAuth2), and `/auth/v1/wechat/miniprogram` (`jscode2session`, `phone_code`, and AES-128-CBC `encrypted_data` + `iv` with `watermark.appid` enforcement, `enc:v2:` secret persistence, and zero-duplicate matching of migrated `@wechat.com` / `@wechat.local` accounts).
- **Alipay & DingTalk**: Enterprise and consumer OAuth2 identity exchange with automatic account-linking policies.
- **Tencent Cloud SMS OTP**: Native phone OTP & Auth Hook delivery supporting Tencent Cloud SMS SDK AppID, approved `SignName`, `TemplateId`, and per-IP / per-phone rate limiting.

## 4. Compile-Time ReBAC v1.2 Static Governance (`SC4040`–`SC4043`)

When role strings alone cannot express object-graph permissions (such as folder hierarchy inheritance or document reviewer assignments), `@supacloud/app` and `@supacloud/compiler` check ReBAC v1.2 contracts at compile time against ZModel `supacloud:rebac*` metadata:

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

### Static ReBAC Diagnostics

- **`SC4035`**: Rejects weaving route-level ReBAC aspects onto `auth: "public"` endpoints or inside `transaction: "required"` `@Command` handlers (Command authorization executes inside the durable Command transaction).
- **`SC4040` (`rebac-missing-contract`)**: Route/operation matched by `fabric.verify.requireRebacGovernance` omits a ReBAC guard or resource contract.
- **`SC4041` (`rebac-unknown-resource-param`)**: `resourceIdParam` references a parameter absent from the route's TypeBox `params`/`query`/`body` schema.
- **`SC4042` (`rebac-catalog-mismatch`)**: `resourceType` or `relation` does not exist in the ZModel ReBAC relation catalog.
- **`SC4043` (`rebac-spec-invariant`)**: Detects cyclic or malformed relation-tuple definitions in ZModel metadata.
- **`SC4230`**: Ratchets `requireRebacGovernance` rules against silent removal.

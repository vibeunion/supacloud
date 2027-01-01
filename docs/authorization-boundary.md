# Authentication, Zero-Fork FerrisKey OIDC, China Auth & ReBAC v1.2 Manual

[English](authorization-boundary.md) | [简体中文](authorization-boundary.zh-CN.md)

SupaCloud enforces three distinct, fail-closed security planes: **Platform Collaborator RBAC**, **Project End-User Authentication (Zero-Fork FerrisKey `v0.10.x` Multi-Realm OIDC)**, and **Object-Level Business Authorization (PostgreSQL RLS + Compile-Time ReBAC v1.2)**.

## 1. Three Non-Overlapping Security Planes

| Security Plane | Authority | Governed Surface |
| --- | --- | --- |
| **Platform Collaborator RBAC** | `supacloud-platformd` (`control-bff` + `auth-broker`) | Organization teams, project ownership, fine-grained collaborator capability allowlists (`operations.read`, `operations.manage`, DB/secret scopes), audit exports, and `sb_*` API key rotation |
| **Project End-User Authentication** | Shared Multi-Realm FerrisKey `v0.10.x` (`supacloud-ferriskey.service` `:3333`, `supacloud_iam` DB) | Per-project OIDC realm isolation (`/realms/{project_ref}`), WebAuthn/Passkey & TOTP MFA, OAuth 2.1 / OIDC Server + Dynamic Client Registration, Abyss OIDC Federation, RFC 8693 Token Exchange, and signed ES256 JWT issuance |
| **Application & Data Authorization** | PostgreSQL `FORCE ROW LEVEL SECURITY` + `@Command` + ReBAC v1.2 | Tenant membership validation, row/column visibility (`auth.uid()`, `auth.jwt()`), read-only `supa_<ref>.auth.users` webhook projection, durable command permissions, and relationship-based resource access |

A valid JWT `sub` never implies cross-project membership. Every gateway (`data-gateway`, `realtime-gateway`, `postrust`, `@supacloud/host`) verifies `iss` (`/realms/{project_ref}`), `aud`, `exp`, and asymmetric JWKS (`ES256`/`RS256`) before normalizing claims; cross-realm tokens and unverified client headers (`x-user-id`) fail closed.

## 2. Zero-Fork FerrisKey Multi-Realm Architecture & GoTrue Retirement

| Architectural Aspect | Zero-Fork FerrisKey `v0.10.x` Contract |
| --- | --- |
| **Process & Database Isolation** | Retires per-project `supacloud-gotrue@<ref>.service` (`:41xx`) Go daemons in favor of a single shared Rust `supacloud-ferriskey.service` (`:3333`) backed by an isolated `supacloud_iam` PostgreSQL database |
| **PostgreSQL RLS & FK Continuity** | Business databases (`supa_<ref>`) retain `auth.uid()`, `auth.jwt()`, `auth.role()`, and a read-only `auth.users` / `auth.identities` projection synchronized via HMAC-SHA256 signed FerrisKey webhooks (`POST /v1/projects/{ref}/auth/webhooks/ferriskey`, `x-ferriskey-timestamp` + `x-ferriskey-signature`), keeping foreign keys and triggers intact |
| **Realtime JWKS Parity** | `supacloud-realtime-gateway` verifies asymmetric FerrisKey realm JWKS tokens directly without requiring a symmetric `JWT_SECRET`, rejecting cross-realm `iss` mismatches |
| **Zero-Password-Reset Migration** | `POST /v1/projects/{ref}/auth/migrate-ferriskey` & `ferris-ctl realm import --from supabase --source-preserve-ids` preserve every existing user's UUID `sub` and import GoTrue `$2a$`/`$2b$`/`$2y$` bcrypt hashes (cost `4..=14`, 60 chars) for automatic Argon2id upgrade on first login |

## 3. Project-Scoped OAuth 2.1 / OIDC Server & Domestic Identity Adapters

### OAuth 2.1 / OIDC Authorization Server

Each project realm (`/realms/{project_ref}`, exposed seamlessly under `/auth/v1/*`) provides a standards-compliant OAuth 2.1 / OIDC server:

- Discovery & JWKS: `GET /realms/{ref}/.well-known/openid-configuration` (aliased at `GET /auth/v1/.well-known/openid-configuration`) and `GET /realms/{ref}/protocol/openid-connect/certs`.
- PKCE `S256`, Dynamic Client Registration (`POST /realms/{ref}/clients/register`), and RFC 8693 Token Exchange (`urn:ietf:params:oauth:grant-type:token-exchange`).

### Zero-Fork China Identity & Tencent Cloud SMS OTP (`crates/auth-broker`)

All China-specific authentication protocols execute inside `supacloud-auth-broker` without forking or patching upstream FerrisKey:

- **Abyss OIDC Federation Bridge (`/auth/v1/bridge/oidc/{provider}/*`)**: Wraps non-standard browser OAuth2 flows (**WeChat Open QR**, **WeChat Official Account MP**, **Alipay**, **DingTalk**, **WeCom**, **Feishu**) into a local ES256 OIDC Identity Provider federated natively by FerrisKey **Abyss**.
- **WeChat Mini-Program (`POST /auth/v1/wechat/miniprogram`)**: Exchanges `jscode2session`, `phone_code`, and AES-128-CBC `encrypted_data` + `iv` (`watermark.appid` verified), matches legacy `@wechat.com` / `@wechat.local` / `unionid` / `openid` accounts preserving UUID `sub`, and mints FerrisKey OIDC tokens via **RFC 8693 Token Exchange**.
- **Native Tencent Cloud SMS OTP (`POST /auth/v1/otp` & `POST /auth/v1/verify`)**: CSPRNG 6-digit challenge, HMAC-SHA256 digest storage, 60s resend cooldown (`429`), 5-attempt cap (`429`), Tencent Cloud SMS API v3 dispatch, and **RFC 8693 Token Exchange** session issuance.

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

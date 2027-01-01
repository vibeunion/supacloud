# Existing Project Zero-Password-Reset Migration to FerrisKey OIDC 2.1 + PKCE

[English](./ferriskey-oidc-migration.md) | [简体中文](./ferriskey-oidc-migration.zh-CN.md)

Standard operational runbook for migrating existing SupaCloud projects from per-tenant GoTrue (`supacloud-gotrue@<ref>.service`) onto the shared **Zero-Fork FerrisKey `v0.10.2` Multi-Realm OIDC 2.1 + PKCE** runtime (`1 Project = 1 FerrisKey Realm` at `/realms/{project_ref}`) without forcing user password resets or modifying tenant PostgreSQL foreign keys and `FORCE ROW LEVEL SECURITY` policies.

## 1. Migration Scope & Four Preserved Contracts

SupaCloud executes a pure OIDC 2.1 + PKCE cutover without maintaining a legacy GoTrue JSON password-translation shim. Existing application databases and user credentials remain intact through four platform invariants:

1. **Isolated Multi-Realm Storage (`supacloud_iam`)**: FerrisKey stores identity and realm metadata in a dedicated `supacloud_iam` PostgreSQL database hardened with `REVOKE CONNECT ON DATABASE supacloud_iam FROM PUBLIC`. Each SupaCloud project maps 1:1 to `/realms/{project_ref}` under the unprivileged `supacloud-ferriskey` Linux account.
2. **Zero-Password-Reset `bcrypt` Import & Transparent Argon2id Upgrade**: Existing GoTrue `$2a$`, `$2b$`, and `$2y$` `bcrypt` hashes (cost `4..=14`, 60 characters) import directly into FerrisKey alongside the original user `id` (`sub` UUID). On each user's first successful login, FerrisKey verifies the `bcrypt` digest and transparently re-hashes the credential to **Argon2id**. Role names containing colons (such as `dept:canteen`) are sanitized to underscores (`dept_canteen`).
3. **Zero DDL Changes for `FORCE RLS` & Foreign Keys**: `control-bff` fetches and sanitizes `/realms/{project_ref}/protocol/openid-connect/certs` into `projects.config.auth.oauth_server.jwt_jwks` and `<ref>.env` `JWT_JWKS`, feeding `Postrust`, `data-gateway`, `realtime-gateway`, and `edge-runtime`. A replay-protected, `delivery_id`-deduplicated HMAC-SHA256 webhook projects `user.created`, `user.updated`, and `user.deleted` events into read-only `supa_<ref>.auth.users` rows so `auth.uid()`, `auth.jwt()`, and foreign keys continue working unchanged.
4. **Domestic Identity Federation (`Abyss` & RFC 8693)**: Six domestic QR and enterprise providers (`wechat_open`, `wechat_mp`, `alipay`, `dingtalk`, `wecom`, `feishu`) are bridged by `supacloud-auth-broker` as standard ES256 OIDC upstreams federated into FerrisKey **Abyss**, while WeChat Mini-Program `code2Session` and Tencent Cloud SMS OTP issue realm-scoped ES256 JWTs via RFC 8693 Token Exchange.

## 2. Guided Migration CLI & Dual-Database Backup Preflight

SupaCloud ships `scripts/migrate_project_to_ferriskey.ts` (`bun run migrate:ferriskey`), which enforces a safe-by-default Dry-Run workflow and fails closed if unsupported password hashes or frontend `service_role` leaks are detected.

### 2.1 Host Dual-Database Disaster-Recovery Backup

Before mutating production realms, capture an attested SHA-256 dual-database snapshot covering both `supacloud_meta` (`control-plane.pgdump`) and `supacloud_iam` (`iam-plane.pgdump`):

```bash
DATABASE_URL="postgresql://postgres@127.0.0.1:5432/supacloud_meta" \
SUPACLOUD_IAM_DATABASE_URL="postgresql://postgres@127.0.0.1:5432/supacloud_iam" \
  /usr/local/bin/supacloud-platformd control-plane-safety preflight \
  /var/lib/supacloud/backups/pre-ferriskey-cutover
```

### 2.2 Staged Execution with `bun run migrate:ferriskey`

Run the migration script in three progressive stages (source preflight, Dry-Run audit, and online import + cutover verification):

```bash
# Stage A: Scan the local frontend/application repository for retired GoTrue password calls
bun run migrate:ferriskey -- \
  --preflight-only \
  --project-dir /path/to/your-app \
  --json

# Stage B: Provision the FerrisKey realm & JWKS/Abyss/Aegis blueprint and run a read-only Dry-Run audit
MASTER_TOKEN="${MASTER_TOKEN}" bun run migrate:ferriskey -- \
  --ref seagoo \
  --api-url http://127.0.0.1:9090 \
  --provision \
  --redirect-uri "https://app.seagoo.cn/auth/callback,http://127.0.0.1:5173/auth/callback" \
  --dry-run \
  --json

# Stage C: Execute online zero-reset bcrypt import and verify OIDC discovery, ES256 JWKS & 410 guard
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

### 2.3 Dry-Run Audit Gate Criteria

Inspect `dry_run_summary` before passing `--execute-online` (or executing via Web Console `Auth -> FerrisKey Realm`):

| Summary Field | Pass Condition | Operator Action on Mismatch |
| :--- | :--- | :--- |
| `bcrypt_preserved_count` | Matches active password-authenticated accounts | Confirm hashes use `$2a$` / `$2b$` / `$2y$` with cost `4..=14` |
| `passwordless_count` | Matches SMS-only or social/Mini-Program accounts | Imported without password credentials; users continue via OTP or Abyss IdP |
| `unsupported_hash_count` | **Must equal `0`** (`--execute-online` fails closed above `0`) | Migrate or trigger password-recovery links for legacy non-bcrypt accounts before passing `--allow-unsupported-hashes` |
| `sanitized_colon_roles` | Count of roles where `:` was normalized to `_` | If greater than `0`, update application RBAC checks referencing colon-delimited role names |

## 3. High-Volume Offline Batch Import (100k+ Users)

For tenants under 100,000 users, `--execute-online` imports accounts directly from `supa_<ref>.auth.users` via `control-bff` (`bcrypt_hash_for_import` is marked `#[serde(skip_serializing)]` and never crosses HTTP responses). For larger user tables, export CSV directly on the database host and run `ferris-ctl`:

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

Verify shadow-table projection parity inside `supa_<project_ref>`:

```sql
SELECT count(*) AS total_users,
       count(*) FILTER (WHERE encrypted_password LIKE '$2%') AS bcrypt_users
FROM auth.users
WHERE deleted_at IS NULL;
```

## 4. Application Code Migration to OIDC 2.1 + PKCE

### 4.1 Browser & Mini-Program Client (`@supacloud/js`)

Existing `supabase.from(...)`, `supabase.storage`, and `supabase.channel(...)` calls require no changes. Replace password/signup calls with `SupaCloudFerrisKeyOidcClient` and wire `createSupaCloudOAuthFetch` into `createClient` so session `refresh_token` rotation targets the FerrisKey OIDC token endpoint:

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

### 4.2 Backend & Native Host Verification (`@supacloud/host`)

Server-side Bun AOT hosts validate per-realm ES256 tokens via `createSupAuthRequestContext`, blocking cross-realm `iss` tokens and rejecting end-user `service_role` claims:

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

## 5. Retired GoTrue Endpoint Matrix, Verification & Rollback

### 5.1 Gateway `410 UPGRADE_TO_OIDC_PKCE` Replacement Matrix

Under FerrisKey mode, `data-gateway`, `control-bff`, and `standalone` enforce `supacloud_runtime_core::ferriskey_guard` uniformly across all retired GoTrue-only routes:

| Legacy GoTrue Call | FerrisKey Gateway Response | Standard OIDC 2.1 + PKCE Replacement |
| :--- | :--- | :--- |
| `supabase.auth.signInWithPassword(...)` | `410 UPGRADE_TO_OIDC_PKCE` | `oidc.buildAuthorizeUrl(...)` + `oidc.exchangeAuthorizationCode(...)` |
| `supabase.auth.signUp(...)` | `410 UPGRADE_TO_OIDC_PKCE` | Hosted FerrisKey realm registration via PKCE redirect flow |
| `POST /auth/v1/token?grant_type=password` | `410 UPGRADE_TO_OIDC_PKCE` | PKCE `authorization_code` for browsers; confidential client for M2M |
| `POST /auth/v1/recover` / `/magiclink` | `410 UPGRADE_TO_OIDC_PKCE` | Self-service realm recovery UI or server-side `auth.generate_link` |
| `POST /auth/v1/otp` + `/auth/v1/verify` | **200 OK (Preserved)** | `oidc.sendSmsOtp(...)` + `oidc.verifySmsOtp(...)` (RFC 8693) |
| `POST /auth/v1/wechat/miniprogram` | **200 OK (Preserved)** | `oidc.signInWithWechatMiniProgram(...)` (RFC 8693) |

### 5.2 Go-Live Checklist & Emergency Rollback

1. **Legacy Password Sign-In**: Sign in through the OIDC PKCE login page with an existing pre-migration password and confirm the issued JWT uses `alg: "ES256"` with `sub` matching the original `auth.users.id`.
2. **Data-Plane `JWT_JWKS` & RLS**: Query `/rest/v1/<table>` and `/functions/v1/<fn>` using the ES256 `access_token` and confirm `auth.uid()` resolves existing rows.
3. **Webhook Shadow Projection**: Create or disable a test user in Web Console and confirm `supa_<ref>.auth.users` updates within seconds.
4. **Unified `410` Diagnostic Guard**: Confirm `POST /auth/v1/signup` returns `410` with `code: "UPGRADE_TO_OIDC_PKCE"` and the realm's `oidc_discovery_url`.
5. **Emergency Rollback**: Because migration reads `supa_<ref>.auth.users` non-destructively, setting `SUPACLOUD_AUTH_ENGINE=gotrue-legacy` restores legacy per-tenant GoTrue routing during an emergency window. For full control-plane + IAM database disaster recovery, run `supacloudctl restore-db --from /var/lib/supacloud/backups/pre-ferriskey-cutover` to verify SHA-256 receipts and restore both `supacloud_meta` and `supacloud_iam`.

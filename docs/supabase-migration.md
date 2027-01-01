# Supabase to SupaCloud Zero-Downtime Migration & Native WeChat Upgrade Guide

[English](supabase-migration.md) | [简体中文](supabase-migration.zh-CN.md)

This manual provides the authoritative two-phase runbook for migrating production workloads—including WeChat Mini-Programs, web/mobile apps, `/rest/v1/rpc/*` business endpoints, and `1883`/`8883` IoT MQTT hardware fleets—from **Supabase Cloud** or **official self-hosted Supabase Docker** onto **SupaCloud** without breaking active user sessions or requiring forced client/firmware upgrades.

## 1. Migration Architecture & Two-Phase Cutover Principles

Production migrations fail when infrastructure cutover is coupled with client Mini-Program review cycles or on-site hardware firmware flashing. SupaCloud decouples them into two deterministic phases:

| Dimension | Phase 1: Zero-Client-Change Cutover (Day 1) | Phase 2: Smooth Native Upgrade (Subsequent Release) |
| --- | --- | --- |
| **Auth Engine Mode** | **Dual-Track Legacy JWT + Zero-Fork Multi-Realm FerrisKey `v0.10.x`** (honors imported HS256 JWTs and imports `auth.users` UUIDs + bcrypt hashes via `migrate-ferriskey` with zero password reset) | **Shared Multi-Realm FerrisKey OIDC** (`/realms/{ref}` mapped under `/auth/v1/*`) + Native Rust WeChat Broker (`/auth/v1/wechat/*`, RFC 8693) or optional external SupAuth OIDC |
| **JWT & API Keys** | Import original `GOTRUE_JWT_SECRET`, `SUPABASE_ANON_KEY`, `SUPABASE_SERVICE_ROLE_KEY` (+ automatic `legacy_jwt_ref` cross-ref alias) alongside newly issued `sb_publishable_*` / `sb_secret_*` | New clients adopt `sb_publishable_*`; retire legacy HS256 keys once `observed_legacy_uses_total == 0` |
| **WeChat Login** | Keep existing `wechat_login` Edge Function (or point straight to `/auth/v1/wechat/miniprogram`); `auth.users` UUIDs & `@wechat.com` / `@wechat.local` rows stay untouched | Switch Mini-Program to `POST /auth/v1/wechat/miniprogram`; automatic legacy `@wechat.com` / `@wechat.local` & `unionid` matching prevents duplicate accounts |
| **REST / RPC & RLS** | `/rest/v1/*` and `/rest/v1/rpc/*` run unmodified on Postrust `v6.0.0` with identical `auth.uid()` RLS context | Optionally graduate high-throughput mutations into `@supacloud/app` `@Command` boundaries |
| **IoT / Card-Reader MQTT** | Keep existing domain, `1883` / `8883` port, and device credentials on pure-Rust `supacloud-rmqtt` + PG19 `PGMQ` | Optionally adopt scoped per-device MQTT credentials (`/v1/projects/{ref}/mqtt/credentials`) |

### Choosing Local Mode vs. SupAuth Shared Mode

- **Always use per-project isolated Realm Mode (`local`, default) when migrating an existing Supabase project**: Every migrated project runs an isolated `supa_<ref>` PostgreSQL database and dedicated FerrisKey OIDC realm (`/realms/{ref}`), preserving `auth.users` UUID `sub` values and `$2a$/$2b$/$2y$` bcrypt hashes 1:1 via `POST /v1/projects/{ref}/auth/migrate-ferriskey` (`ferris-ctl realm import --from supabase --source-preserve-ids`, auto-upgrading to `Argon2id` on first login) while keeping read-only `auth.users` projections, foreign keys, and `auth.uid()` RLS policies intact.
- **Reserve SupAuth Shared Mode (`SUPACLOUD_AUTH_RUNTIME_OWNER_REF`) for new multi-app suites**: Shared Mode delegates `/auth/v1` to an asymmetric ES256/RS256 owner project for cross-app SSO and should only be adopted after unifying user UUIDs across apps.

## 2. Phase 1: Zero-Client-Change Migration Runbook

### Step 1.1 Create Target Project & Import Original Supabase Auth Material

You can import your original Supabase `JWT_SECRET`, `ANON_KEY`, and `SERVICE_ROLE_KEY` either during project creation (`POST /v1/projects`) or onto an existing SupaCloud project (`POST /v1/projects/{project_ref}/auth/import-supabase` or `/api-keys/import-supabase`).

- **Cross-Ref Compatibility (`legacy_jwt_ref`)**: When migrating from a Supabase Cloud project (for example, `dglewlzugrtygzysqrce`) into a human-readable SupaCloud project ref (for example, `seagoo`), SupaCloud cryptographically verifies the imported HS256 keys against `jwt_secret`, automatically records `legacy_jwt_ref = "dglewlzugrtygzysqrce"` (`SUPACLOUD_IMPORTED_LEGACY_JWT_REF`), and preserves the exact shipped `ANON_KEY` and `SERVICE_ROLE_KEY` without re-minting or overwriting them.
- **Self-Hosted Docker Ref-Less Compatibility**: Keys minted by official self-hosted Supabase Docker templates (which carry `"iss": "supabase-demo"` and omit the `"ref"` claim) are verified and routed by constant-time SHA-256 key digest (`anon_key_hash` / `service_role_key_hash`).

Using the SupaCloud CLI:

```bash
supacloud auth import-supabase \
  --ref seagoo \
  --jwt-secret "<ORIGINAL_GOTRUE_JWT_SECRET>" \
  --anon-key "<ORIGINAL_SUPABASE_ANON_KEY>" \
  --service-role-key "<ORIGINAL_SUPABASE_SERVICE_ROLE_KEY>"
```

Or via Management HTTP API:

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

SupaCloud seals all imported material under `enc:v2:` AES-256-GCM envelopes in `public.projects`, atomically updates `<ref>.env` and `<ref>.conf`, triggers `NOTIFY supacloud_gateway_sync`, and reloads `data-gateway`, `postrust`, and the project's Auth realm configuration.

### Step 1.2 Migrate PostgreSQL `auth`, `public`, and `storage` Data

Dump the source Supabase PostgreSQL database (`auth`, `public`, and `storage` schemas) and restore into `supa_<project_ref>` so all `auth.users.id` UUIDs, password hashes, active refresh tokens, tables, views, RLS policies, and SQL RPC functions remain intact:

```bash
pg_dump "${SOURCE_SUPABASE_DB_URL}" \
  --no-owner --no-privileges \
  --schema=auth --schema=public --schema=storage \
  --file=supabase_migration.sql

psql "${TARGET_SUPACLOUD_TENANT_DB_URL}" \
  --single-transaction \
  --file=supabase_migration.sql
```

After restoring SQL functions or views, trigger a Postrust schema cache reload if needed:

```bash
supacloud project service_control --ref seagoo --service postrust --action reload
```

### Step 1.3 Preserve Edge Functions, Custom Domains & `1883` MQTT Hardware Ingress

1. **Pre-register WeChat AppID / AppSecret (`enc:v2:`)**: Configuring WeChat Mini-Program credentials in SupaCloud automatically syncs encrypted `WECHAT_MINIPROGRAM_APP_ID` and `WECHAT_MINIPROGRAM_APP_SECRET` into `project_secrets`, so any migrated `wechat_login` Edge Function continues to read `Deno.env.get("WECHAT_MINIPROGRAM_APP_SECRET")` without modification:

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

2. **Deploy Migrated Edge Functions (Phase-1 Compatibility)**: If your shipped Mini-Program currently invokes `/functions/v1/wechat_login`, deploy that function unchanged via `supacloud edge_functions deploy`.
3. **Bind Custom Domain & `1883` MQTT Broker**: Bind the original API domain (`POST /v1/projects/seagoo/domains`) and register existing device MQTT credentials (`/v1/projects/seagoo/mqtt/credentials`) so field card readers and IoT terminals connect to port `1883` / `8883` without firmware changes.

### Step 1.4 Pre-DNS Cutover Verification Checklist

Run these four checks against the SupaCloud gateway IP (using `Host: <your-api-domain>`) before switching DNS:

```bash
# 1. Verify original SUPABASE_ANON_KEY works on /rest/v1 RPC without x-supacloud-project-ref
curl -i "https://127.0.0.1/rest/v1/rpc/health_check" \
  -H "Host: api.customer.example.com" \
  -H "apikey: ${ORIGINAL_SUPABASE_ANON_KEY}" \
  -H "Authorization: Bearer ${ORIGINAL_SUPABASE_ANON_KEY}"

# 2. Verify an existing Supabase user access_token passes RLS & /auth/v1/user
curl -i "https://127.0.0.1/auth/v1/user" \
  -H "Host: api.customer.example.com" \
  -H "apikey: ${ORIGINAL_SUPABASE_ANON_KEY}" \
  -H "Authorization: Bearer ${EXISTING_USER_ACCESS_TOKEN}"
```

Once both return `200 OK`, lower DNS TTL to `60s` and switch the DNS record to SupaCloud. Active Mini-Program users and on-site MQTT hardware transition with zero downtime.

## 3. Phase 2: Smooth Upgrade to Native Rust WeChat Auth & `sb_publishable_*` Keys

After Phase 1 stabilizes in production, upgrade client applications on your normal release cadence to eliminate legacy pseudo-email Edge Function hacks and static HS256 API keys.

### Step 2.1 Switch WeChat Login to Native `/auth/v1/wechat/*` Endpoints

SupaCloud provides a pure-Rust WeChat authentication broker (`supacloud-auth-broker::wechat`) routed natively through `pingap-edge`, `data-gateway`, and `control-bff` with **zero dynamically generated Edge Functions** and **zero plaintext secrets**:

| Channel | Control-Plane Config Endpoint | Data-Plane Login Endpoint | Capabilities |
| --- | --- | --- | --- |
| **WeChat Mini-Program** | `POST /v1/projects/{ref}/auth/wechat/miniprogram` (or Web Console `wechat_miniprogram`) | `POST /auth/v1/wechat/miniprogram` | `jscode2session`, optional `phone_code` (`getuserphonenumber`), optional AES-128-CBC `encrypted_data` + `iv` with `watermark.appid` enforcement (`session_key` never leaves the server) |
| **WeChat Official Account (MP)** | `POST /v1/projects/{ref}/auth/wechat/mp` (or Web Console `wechat_mp`) | `GET` / `POST /auth/v1/wechat/mp` | OAuth2 `snsapi_userinfo` / `snsapi_base` redirect URL generation, callback fragment session delivery, or JSON code exchange |
| **WeChat Open Platform (Web QR)** | `POST /v1/projects/{ref}/auth/wechat/open` (or Web Console `wechat`) | `GET` / `POST /auth/v1/wechat/open` | Web QR `snsapi_login` URL generation, validated `redirect_to` callback, or JSON code exchange |

#### Mini-Program Client Upgrade Example

Replace custom `supabase.functions.invoke("wechat_login", ...)` + `signInWithPassword` calls with a single native `/auth/v1/wechat/miniprogram` request (minted via RFC 8693 Token Exchange against FerrisKey) and pass the returned compatible session straight into `supabase.auth.setSession`:

```ts
const { code } = await wx.login();

const res = await fetch(`${SUPACLOUD_URL}/auth/v1/wechat/miniprogram`, {
  method: "POST",
  headers: {
    "Content-Type": "application/json",
    apikey: SUPACLOUD_PUBLISHABLE_KEY, // sb_publishable_* (or legacy anon key during dual-track)
  },
  body: JSON.stringify({
    code,
    phone_code: buttonEvent?.detail?.code, // optional: binds verified +86 / E.164 phone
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

#### How Zero-Duplicate Legacy User Matching Works

When an existing user who previously registered through a legacy Supabase `wechat_login` Edge Function signs in via `/auth/v1/wechat/miniprogram` (or `/auth/v1/wechat/mp` / `/auth/v1/wechat/open`):

1. **Cross-Channel `unionid` & `openid` Metadata Match**: Checks `auth.users` for matching `user_metadata.unionid` (unifying Mini-Program, Official Account, and Web QR logins onto one UUID) or exact `user_metadata.openid`.
2. **Case-Aware Legacy Pseudo-Email Match**: Because WeChat `openid` values are mixed-case while GoTrue normalizes `auth.users.email` to lowercase, SupaCloud searches `${openid_lower}@<pseudo_email_domain>`, `${openid_lower}@wechat.com`, and `${openid_lower}@wechat.local`, while guarding against mixed-case collisions via stored `user_metadata.openid`.
3. **Verified Phone Match & RFC 8693 Session Issuance**: Preserves the user's exact `auth.users.id` UUID (so all business tables and RLS rows stay linked), attaches `openid` / `unionid` / verified `phone`, mints an authoritative OIDC session from FerrisKey via RFC 8693 Token Exchange with webhook projection sync, and returns `"wechat": { "legacy_user_matched": true }`.

### Step 2.2 Dual-Track Cutover from Legacy HS256 Keys to `sb_publishable_*` / `sb_secret_*`

1. **Ship `sb_publishable_*` in New Client Releases**: Retrieve the project's opaque `sb_publishable_*` key from `GET /v1/projects/{project_ref}/api-keys`. Both `sb_publishable_*` and the imported legacy `SUPABASE_ANON_KEY` remain active simultaneously during the dual-track window.
2. **Monitor Remaining Legacy Key Traffic**: Query preflight readiness and Prometheus counters (`supacloud_legacy_api_key_uses_total`) to confirm all old Mini-Program or server callers have upgraded:

```bash
curl "https://console.example.com/v1/projects/seagoo/api-keys/legacy-policy" \
  -H "Authorization: Bearer ${MASTER_OR_ADMIN_TOKEN}"
```

3. **Retire Legacy HS256 API Keys**: Once `es256_jwt_keys_active` is `true` and `observed_legacy_uses_total` drops to `0`, disable legacy HS256 `anon` and `service_role` keys permanently:

```bash
curl -X PATCH "https://console.example.com/v1/projects/seagoo/api-keys/legacy-policy" \
  -H "Authorization: Bearer ${MASTER_OR_ADMIN_TOKEN}" \
  -H "Content-Type: application/json" \
  -d '{ "legacy_api_keys_enabled": false }'
```

If an unexpected legacy caller surfaces, re-enabling (`{"legacy_api_keys_enabled": true}`) takes effect across `pingap-edge`, `data-gateway`, and `realtime-gateway` within seconds without restarting PostgreSQL or FerrisKey.

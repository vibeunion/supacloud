# OAuth 2.1 / OIDC Provider

SupaCloud tracks the newer Supabase Auth OAuth 2.1 Server / OIDC Provider model while keeping SupaCloud's project isolation model.

This feature is project-scoped. A project can become its own OAuth 2.1 authorization server and OIDC identity provider, but projects do not share issuer state, client registrations, signing keys, runtime state, or database state.

Upstream reference:

- [Supabase OAuth 2.1 Server](https://supabase.com/docs/guides/auth/oauth-server)
- [Supabase OAuth Server: Getting Started](https://supabase.com/docs/guides/auth/oauth-server/getting-started)
- [Supabase self-hosted Auth keys](https://supabase.com/docs/guides/self-hosting/self-hosted-auth-keys)

## Compatibility Contract

SupaCloud exposes Management API helpers for the Supabase-compatible public Auth endpoints:

| Capability | Public project endpoint |
|---|---|
| OIDC discovery | `/auth/v1/.well-known/openid-configuration` |
| OAuth authorization server metadata | `/.well-known/oauth-authorization-server/auth/v1` |
| JWKS | `/auth/v1/.well-known/jwks.json` |
| Authorization | `/auth/v1/oauth/authorize` |
| Token exchange | `/auth/v1/oauth/token` |
| UserInfo | `/auth/v1/oauth/userinfo` |
| Dynamic client registration | `/auth/v1/oauth/clients/register` |

The public OAuth flow stays on the project Auth endpoint. The Management API only manages project-scoped status, migration, and OAuth client CRUD.

## Direct Migration

This version does not keep an enable-only mode.

To migrate a project:

```bash
curl -X POST "$SUPACLOUD_API_URL/v1/projects/$SUPACLOUD_PROJECT_REF/auth/oauth-server/migrate" \
  -H "Authorization: Bearer $MANAGEMENT_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{ "allow_dynamic_registration": true, "authorization_path": "/authorize.html" }'
```

Migration writes project-scoped Auth config:

- `auth.oauth_server.enabled = true`
- `auth.oauth_server.issuer = <project-api-url>/auth/v1`
- `auth.oauth_server.authorization_path = /authorize.html` (origin-relative hosted authorize page path)
- `auth.oauth_server.signing_alg = "ES256"`
- `auth.oauth_server.jwt_keys = [...]`
- `auth.oauth_server.jwt_jwks = { "keys": [...] }`
- `auth.oauth_server.migrated_at = <timestamp>`

SupaCloud uses ES256 for new OIDC signing keys to match the current Supabase Auth signing-key direction. The generated key material is project-scoped.

## Runtime Configuration

After migration, tenant runtime generation injects:

| Runtime | Config |
|---|---|
| GoTrue / Supabase Auth | `GOTRUE_OAUTH_SERVER_ENABLED=true`, `GOTRUE_OAUTH_SERVER_ALLOW_DYNAMIC_REGISTRATION`, `GOTRUE_JWT_ISSUER`, `GOTRUE_JWT_KEYS` |
| PostgREST | `jwt-secret` set to the project `JWT_JWKS` JSON |
| Edge/runtime env | `JWT_KEYS`, `JWT_JWKS`, existing `JWT_SECRET` for compatibility |
| SupaCloud internal validators | Project JWKS first, legacy HS256 fallback when needed |

`JWT_KEYS` contains only ES256 private signing material for Auth. `JWT_JWKS` contains public verification material for API components. The GoTrue admin proxy signs short-lived ES256 `service_role` tokens from `JWT_KEYS`; it does not require HS256 in `JWT_KEYS`.

## RS256 AWS KMS Signing

GoTrue v2.193.0 supports RS256 signing through AWS KMS-backed JWKs. SupaCloud stores the KMS signing JWK in the project-scoped `auth.oauth_server.jwt_keys` config and exposes only the public RSA JWK through `jwt_jwks`.

```http
POST /v1/projects/:ref/auth/oauth-server/kms-rs256
```

```json
{
  "aws_kms_arn": "arn:aws:kms:us-east-1:123456789012:key/...",
  "key_id": "kms-key-1",
  "public_jwk": {
    "kty": "RSA",
    "n": "...",
    "e": "AQAB"
  },
  "allow_dynamic_registration": false
}
```

The GoTrue host must have AWS credentials that can call `kms:Sign` for the configured key. KMS-only projects cannot use the local Management API OAuth admin proxy until a matching KMS signer is configured for the management process; client registration and token issuance still run through GoTrue.

## SAML Rotation

Passkey/WebAuthn configuration is available as an experimental GoTrue v2.194+
capability. The Management API follows Supabase's flat contract:
`passkey_enabled`, `webauthn_rp_display_name`, `webauthn_rp_id`, and the
comma-separated string `webauthn_rp_origins`. The control plane validates the
RP ID and origins before persisting, and checks the installed GoTrue version
before restarting it. Applications must use
a compatible Supabase SDK and explicitly opt in with
`auth.experimental.passkey = true`. This capability applies to the GoTrue-based
main/self-hosted runtime; SupaCloud Lite has a separate embedded PGlite auth
runtime and does not inherit it automatically.

SAML SP key rotation uses GoTrue's dual-key window:

```json
{
  "saml": {
    "enabled": true,
    "private_key": "<current PKCS#1 DER base64>",
    "private_key_next": "<next PKCS#1 DER base64>",
    "allow_encrypted_assertions": true
  }
}
```

Deploy the next key first, wait for IdP metadata caches to refresh, then promote it into `private_key` and clear `private_key_next`.

## Legacy API Key Compatibility

Migration keeps existing `anon` and `service_role` API keys usable. See the
[project API key migration guide](project-api-key-migration.md) for the
host rollout, GoTrue admin boundary, acceptance checks and rollback.

The Rust data gateway matches each project API key against `opaqueKeys` in the
tenant's signed snapshot. A legacy HS256 `anon` or `service_role` JWT must match
the registered digest and pass both its own expiry and any registration expiry.
Do not configure a global `JWT_SECRET` to restore API keys. The snapshot contains
only public verification keys from `JWT_JWKS` (or the legacy `JWT_KEYS` fallback),
never symmetric secrets or private JWK parameters. Storage requests carrying
both `apikey` and `Authorization: Bearer ...` use the bearer identity.

After upgrading `opsd` and the gateway, regenerate and reload the signed snapshot.
Check that `jwksPublicKeys` contains the expected public key IDs. Migrate clients
to `sb_publishable_*` and servers to `sb_secret_*` separately. Monitor
`supacloud_legacy_api_key_uses_total` by project and role on the internal metrics
endpoint. To retire both legacy registrations at the gateway, set
`legacyApiKeysEnabled: false` in the project's runtime material
(`SUPACLOUD_LEGACY_API_KEYS_ENABLED=false`), then regenerate and reload the
snapshot. A missing key field during cutover retains its previous registration;
an explicit empty value removes it. This does not revoke keys on upstreams
accessed outside the gateway.

Legacy HS256 user sessions are not a migration blocker. If an old session is rejected by Auth after ES256 migration, the user should re-enter their password to obtain a fresh ES256 token.

This is not a shared-auth model:

- The legacy key material is still project-scoped.
- It does not let one project or account manage another project.
- It does not introduce a global issuer, global OAuth client table, or global runtime state.

## Management API

### Get OAuth Server Status

```bash
GET /v1/projects/:ref/auth/oauth-server
```

Example response:

```json
{
  "project_ref": "abcdefghijklmnopqrst",
  "organization_id": "org_123",
  "account_isolated": true,
  "enabled": true,
  "allow_dynamic_registration": true,
  "issuer": "https://abcdefghijklmnopqrst.api.example.com/auth/v1",
  "discovery_url": "https://abcdefghijklmnopqrst.api.example.com/auth/v1/.well-known/openid-configuration",
  "oauth_authorization_server_metadata_url": "https://abcdefghijklmnopqrst.api.example.com/.well-known/oauth-authorization-server/auth/v1",
  "jwks_url": "https://abcdefghijklmnopqrst.api.example.com/auth/v1/.well-known/jwks.json",
  "authorization_endpoint": "https://abcdefghijklmnopqrst.api.example.com/auth/v1/oauth/authorize",
  "token_endpoint": "https://abcdefghijklmnopqrst.api.example.com/auth/v1/oauth/token",
  "userinfo_endpoint": "https://abcdefghijklmnopqrst.api.example.com/auth/v1/oauth/userinfo",
  "registration_endpoint": "https://abcdefghijklmnopqrst.api.example.com/auth/v1/oauth/clients/register",
  "signing_alg": "ES256",
  "oidc_id_token_ready": true,
  "migration_status": "oidc_es256_migrated",
  "warnings": []
}
```

The status projection preserves a nullable `organization_id` as `null`; it does
not invent a default organization. Missing or deleted projects return 404.
Malformed persisted authentication context and database read failures return
503 with `PROJECT_AUTH_CONTEXT_UNAVAILABLE`, without database error details.
The reader accepts object configuration, one legacy JSON-text object layer,
or a nullable configuration column. Malformed, scalar, array and repeatedly
encoded configuration values are rejected.

### Migrate Project

```bash
POST /v1/projects/:ref/auth/oauth-server/migrate
```

Body:

```json
{
  "allow_dynamic_registration": true,
  "authorization_path": "/authorize.html"
}
```

`authorization_path` must be an origin-relative path beginning with one `/`.
Absolute URLs, `//` network-path references, query strings, fragments,
backslashes, control characters, and dot-traversal segments are rejected to
keep GoTrue redirects on the configured public host. It defaults to
`/authorize.html` when omitted.

Both OIDC migration and KMS configuration stop before runtime apply if the
settings update returns no project. A non-null service result alone is not
proof of an atomic persisted receipt; that write path still needs an
independent transaction/receipt audit.

### OAuth Client CRUD

The Management API proxies project-scoped OAuth client administration to that project's GoTrue runtime:

| Method | Endpoint |
|---|---|
| `GET` | `/v1/projects/:ref/auth/oauth-clients` |
| `POST` | `/v1/projects/:ref/auth/oauth-clients` |
| `GET` | `/v1/projects/:ref/auth/oauth-clients/:clientId` |
| `PUT` | `/v1/projects/:ref/auth/oauth-clients/:clientId` |
| `DELETE` | `/v1/projects/:ref/auth/oauth-clients/:clientId` |
| `POST` | `/v1/projects/:ref/auth/oauth-clients/:clientId/regenerate-secret` |

All Management API routes require a valid Management API token or a project-scoped service-role token for the same `:ref`.

OAuth management responses use `Cache-Control: no-store`. The GoTrue admin
proxy rejects redirects, including same-origin redirects, so it does not
forward project administration credentials to a redirect target.

## `@supacloud/js`

```ts
const status = await client.auth.oauthServer.getStatus();

await client.auth.oauthServer.migrateToOidc({
  allowDynamicRegistration: true,
});

const discovery = await client.auth.oauthServer.getDiscovery();
const jwks = await client.auth.oauthServer.getJwks();

const authorizeUrl = await client.auth.oauthServer.buildAuthorizeUrl({
  clientId: "client_123",
  redirectUri: "https://app.example.com/callback",
  scope: ["openid", "email"],
  state: "opaque-state",
  codeChallenge: "pkce-challenge",
  codeChallengeMethod: "S256",
  nonce: "nonce",
});

const clients = await client.auth.oauthClients.list();
```

The SDK never accepts `accountId` or `organizationId` for authorization. It sends the same Bearer token as other Management API calls; the server decides project access.

`getStatus()` and `migrateToOidc()` validate all declared status fields and
require `project_ref` to match the requested project. Optional fields may be
absent, and `organization_id` may also be null. Invalid optional values reject
the response instead of being spread into a typed object; undeclared fields
are not exposed. This validation does not establish URL trust, full discovery
or JWKS semantics, or a committed settings transaction.

Local regression evidence includes native PostgreSQL projection reads,
loopback HTTP error/redirect cases, and real ES256 signature/issuer checks.
The native fixture uses a minimal projection table and a Management master
token, not a full migration replay or real project-token acceptance. KMS tests
use fixtures rather than an AWS KMS service.

## Isolation Rules

- Account/project ownership is a pre-existing control-plane boundary.
- OAuth/OIDC does not weaken that boundary.
- Cross-project application integration must use OAuth/OIDC authorization flows.
- Direct service-role, issuer, JWKS, OAuth client table, database, or runtime sharing is not allowed.

# Migrating project API keys after the Rust cutover

The 0.169.1 database publisher could register legacy JWT digests while the
gateway only looked up `sb_` credentials. Deploy the compatibility build
before asking clients to change keys. Do not rotate `JWT_SECRET` to fix this
failure: a project API key and a user's access token have different lifetimes.

## Application migration

| Caller | Existing key | Preferred for new deployments |
| --- | --- | --- |
| Browser, mobile app | `SUPABASE_ANON_KEY` | `SUPABASE_PUBLISHABLE_KEY` (`sb_publishable_*`) |
| Trusted backend or server-only function | `SUPABASE_SERVICE_ROLE_KEY` | `SUPABASE_SECRET_KEY` (`sb_secret_*`) |

1. Obtain the new pair from the project's secret store. Never bundle a secret
   or service-role key into a client. Keep the old pair active during rollout.
2. Pass the publishable key to `createClient(url, publishableKey)`. For raw
   HTTP put the project key in `apikey`. Preserve the signed-in user's
   `Authorization: Bearer <access-token>`; an opaque key is not a user JWT.
3. Deploy trusted jobs and admin clients with a separate server-only client.
   Use the project's gateway URL for `/auth/v1/admin/*`, including from
   functions. A direct `SUPACLOUD_INTERNAL_AUTH_URL` pointing to GoTrue skips
   the exchange. Do not attach a user's session to the admin client. Validate
   one backend at a time, including scheduled jobs, before retiring its key.
4. Rebuild static clients and allow for cached bundles and older mobile
   releases. A legacy session rejected by Auth may need a new sign-in.
   Do not force all users to sign out as part of API key migration.

## Host rollout

Use a scheduled maintenance window for [Rust cutover](rust-ops-cutover.md).
Back up the prior binaries, tenant configuration and signed snapshot securely.
Deploy matching `opsd`, data gateway, worker supervisor **and Edge Runtime**
builds. Restart already-running services after replacing binaries.

- Use the same protected tenant directory on the host (`TENANT_CONFIG_DIR`
  or `SUPACLOUD_TENANTS_DIR`, default `/etc/supabase/tenants`; check any
  Edge `TENANTS_DIR` override). Configure the same private snapshot signing
  key and snapshot directory for the cutover CLI, opsd and gateway.
- Check `<ref>.env` contains the project's own key pairs and authority mode.
  `JWT_JWKS` supplies asymmetric public parameters, with `JWT_KEYS` as a
  legacy source. The snapshot must not contain raw API keys, symmetric JWKs
  or private signing parameters. Never add a global HS256 secret as a fix.
- For managed local/owner Auth, ensure `SUPACLOUD_INTERNAL_GOTRUE_PORT`
  identifies that project's loopback GoTrue and the admin adapter can read
  the protected tenant file. `JWT_KEYS` and `SUPACLOUD_AUTH_ISSUER` must
  match GoTrue. A registered server key is exchanged for a five-minute
  ES256 token for the same project. A pre-OIDC backend requires its registered
  legacy service key. Complete the OIDC upgrade before retiring that key.
  Shared Auth dependents must not receive the owner's signer or admin access.
  Run shared user administration in a trusted service for the owner project
  with the owner's own server key. Never inject it into dependent functions.
- Publish the signed snapshot and reload it on every gateway using the
  authenticated `POST /internal/snapshot/reload`. Verify the generation.
  In a cutover rebuild an absent key field can retain its previous signed
  registration; an explicit empty value removes it. A control-plane publish
  must include all registrations that should remain enabled.

## Acceptance and retirement

Use a test project. Do not log raw credentials, admin responses or full snapshots.

1. Call a known function through `/functions/v1/<slug>/login` with each
   client key. Compare method, path, query, body and application response
   with a direct Edge call. Also check the root URL without a trailing slash.
2. Check an authenticated Storage read with the project key and user token.
   A rejected bearer must not fall back to service privileges. Exercise REST,
   Realtime and all direct upstream paths separately.
3. Test `GET /auth/v1/admin/users` with each server key in an authorized
   local/owner project. Expect rejection for another project's credential,
   a shared dependent, a user bearer or an expired key.
4. Scrape the authenticated gateway `GET /internal/v1/admin/metrics` and track
   `supacloud_legacy_api_key_uses_total` by `project_ref` and `role` across
   instances. This counts successful legacy key checks, not successful HTTP
   responses. Counters reset on restart. Observe a full client and job cycle;
   also inventory direct paths that do not use this verifier.
5. After verifying zero remaining dependencies, set `legacyApiKeysEnabled: false`
   in the project's runtime material (rendered as
   `SUPACLOUD_LEGACY_API_KEYS_ENABLED=false`). Refresh runtime configuration
   and Edge caches, republish and reload the signed snapshot, then repeat the
   probes. New keys must work and old keys must be rejected. This switch does
   **not** revoke credentials at unrelated proxies or directly exposed services.

To roll back a planned retirement, explicitly enable the flag, restore only
still-valid registrations from the trusted project source, refresh Edge and
publish a new signed generation. Never restore a compromised or rotated key.
There is no automatic removal date for legacy registrations.

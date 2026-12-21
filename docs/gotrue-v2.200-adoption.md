# GoTrue v2.200.0 adoption review

SupaCloud pins the stock GoTrue release **v2.200.0**. That tag is a stable official release (`prerelease=false`), published 2026-12-17, commit `2732acc2ae3ded09b71f5964decc631b8a2fe6bb`. The previous pin is recorded in [GoTrue v2.199.0 adoption review](./gotrue-v2.199-adoption.md).

## Why v2.200.0 is the target

v2.200.0 is the newest stable `supabase/auth` tag. Newer published artifacts are `v2.200.0-rc.*` and `v2.199.1-rc.*` release candidates and are not adopted. The release carries no new embedded migration (see below) and is a security and correctness patch set:

- a Postgres hook that exceeds its timeout now warns instead of failing the request;
- the hook URI is no longer echoed in hook error responses;
- the OAuth client token flow requires a session, and OAuth client state uses the flow state expiry;
- MFA recovery sign-in no longer removes the last remaining factor;
- `chi` route names are reported in `http.server.request.duration` metrics;
- Go 1.27.5 with `x/net`, `etree`, `goxmldsig`, and `go-jose` vulnerability patches.

SupaCloud does not set any new environment variable for this release. Existing custom OAuth providers keep `client_auth_method=client_secret`, the Postgres hook timeout warning is observability only, and session/cookie contracts are unchanged.

## Pins

| Surface | Reference |
| --- | --- |
| Binary default | `SUPACLOUD_GOTRUE_DEFAULT_VERSION` in `scripts/lib/gotrue_upgrade.sh` |
| Tenant start check | `GOTRUE_DEFAULT_VERSION` in `scripts/lib/tenant_runtime.sh` |
| Development Compose | `supabase/gotrue:v2.200.0` in `docker/dev/docker-compose.yml` and `docker/dev/Dockerfile` |
| Self-host Compose | `supabase/gotrue:v2.200.0` in `docker/self-host/docker-compose.yml` |
| Podman Quadlet | `docker.io/supabase/gotrue:v2.200.0` in `podman/self-host/quadlet/supacloud-gotrue.container` |
| Management API CI | `supabase/gotrue:v2.200.0` in `.github/workflows/management-api.yml` |
| Offline bundle release | `GOTRUE_VERSION="v2.200.0"` in `.github/workflows/offline-bundle-release.yml` |
| Offline component defaults | `default_version`/`defaultVersion` `2.200.0` in `crates/platformd/src/offline_bundle.rs` and `packages/management-api/src/services/offline-package-center.service.ts` |

The installer downloads `auth-<version>-<arch>.tar.xz` from `https://github.com/supabase/auth/releases/download/<version>/`. It does not build GoTrue from source.

Release assets checked on 2026-12-21 by downloading the official files and computing SHA256:

| Asset | SHA256 |
| --- | --- |
| `auth-v2.200.0-amd64.tar.xz` | `99584134a45538a950f880ed53edc2a08164e08b1d5fd8c61afde968c856bb3f` |
| `auth-v2.200.0-arm64.tar.xz` | `a6726fcf961964d667cc27d7b7d259ed4af385b1d067f724a191a4b0129606b9` |

Both digests match `scripts/lib/gotrue_upgrade.sh` and the checksums published on the [v2.200.0 release](https://github.com/supabase/auth/releases/tag/v2.200.0).

The container tag `supabase/gotrue:v2.200.0` is produced for amd64 and arm64 by `supabase/auth`'s release `publish.yml`. Docker Hub was not reachable from the review machine, so that tag was not re-read directly here.

## Migrations

GoTrue runs its embedded migrations on startup. SupaCloud does not add a second migration, and `supabase_auth_admin` keeps the rights GoTrue needs to apply them. The v2.200.0 tree contains the same 78 `*.up.sql` migrations as v2.199.0; the release adds no schema change. Restoring an older binary does not lose or need to drop anything.

## Behavior that stays unchanged

- `custom_oauth_providers.client_auth_method` remains `client_secret` and `private_key_jwt` stays behind `GOTRUE_EXPERIMENTAL_CLIENT_ASSERTION_*`, which SupaCloud does not set.
- `GOTRUE_EXPERIMENTAL_ENABLE_OTT_AS_SOURCE_OF_TRUTH` and `GOTRUE_EXPERIMENTAL_REJECT_UNVERIFIED_EMAIL_IN_USE_ENABLED` stay at their defaults and are not set.
- Session, password, SMS hook, and refresh-token environment names used by the Management API are unchanged.
- Do not rename the cluster-wide `LOGIN` roles `supabase_auth_admin` or `supabase_admin`.
- Do not adopt `v2.199.1-rc.*` or `v2.200.0-rc.*`.

No host was upgraded or restarted for this pin change.

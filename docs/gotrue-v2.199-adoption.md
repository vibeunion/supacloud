# GoTrue v2.199.0 adoption review

This document preserves the 2026-12-06 acceptance baseline for GoTrue v2.199.0. SupaCloud no longer uses v2.199.0 as its current pin. The current pin is v2.200.0; see the [GoTrue v2.200.0 adoption review](./gotrue-v2.200-adoption.md).

On 2026-12-06, the stock GoTrue release **v2.199.0** was the pin. That tag is a stable official release (`prerelease=false`), published 2026-11-25, commit `0725a1d90cd9fbbb2a26f3baf18afd400a436f66`. The previous pin is recorded in [GoTrue v2.198.0 adoption review](./gotrue-v2.198-adoption.md). Newer `v2.199.1` artifacts are release candidates and are not adopted.

## Why v2.199.0 is the target

v2.199.0 is the newest stable `supabase/auth` tag. The 2026-11-24 review said to wait for a non-prerelease git tag, a `supabase/gotrue:v2.199.0` image, and published `auth-v2.199.0-*.tar.xz` checksums, then move those surfaces together. Those conditions are met. The release adds experimental `private_key_jwt` client assertions for custom OAuth providers and one embedded migration.

SupaCloud does not set `GOTRUE_EXPERIMENTAL_CLIENT_ASSERTION_*` or `GOTRUE_EXPERIMENTAL_REJECT_UNVERIFIED_EMAIL_IN_USE_ENABLED`. Existing custom OAuth providers keep `client_auth_method=client_secret`.

## Pins

| Surface | Reference |
| --- | --- |
| Binary default | `SUPACLOUD_GOTRUE_DEFAULT_VERSION` in `scripts/lib/gotrue_upgrade.sh` |
| Tenant start check | `GOTRUE_DEFAULT_VERSION` in `scripts/lib/tenant_runtime.sh` |
| Development Compose | `supabase/gotrue:v2.199.0` in `docker/dev/docker-compose.yml` |
| Self-host Compose | `supabase/gotrue:v2.199.0` in `docker/self-host/docker-compose.yml` |
| Podman Quadlet | `docker.io/supabase/gotrue:v2.199.0` in `podman/self-host/quadlet/supacloud-gotrue.container` |
| Management API CI | `supabase/gotrue:v2.199.0` in `.github/workflows/management-api.yml` |

The installer downloads `auth-<version>-<arch>.tar.xz` from `https://github.com/supabase/auth/releases/download/<version>/`. It does not build GoTrue from source.

Release assets checked on 2026-12-06 by downloading the official files and computing SHA256:

| Asset | SHA256 |
| --- | --- |
| `auth-v2.199.0-amd64.tar.xz` | `056ed85d91c2077746fbf639e19ffdd557460c561139dada217f9560606d6852` |
| `auth-v2.199.0-arm64.tar.xz` | `24fe720cc7eb22c37766fc77beb1b4b109a8270bd5ac831e6c57b01588530f68` |

Both digests match `scripts/lib/gotrue_upgrade.sh` and the checksums published on the [v2.199.0 release](https://github.com/supabase/auth/releases/tag/v2.199.0).

## Migration added by v2.199.0

GoTrue runs its embedded migrations on startup. SupaCloud does not add a second migration, and `supabase_auth_admin` keeps the rights GoTrue needs to apply them. The v2.199.0 tree contains 78 `*.up.sql` migrations. The one added after v2.198.0 is `migrations/20261116120000_add_client_auth_method_to_custom_oauth_providers.up.sql`. It adds:

- `custom_oauth_providers.client_auth_method text not null default 'client_secret'`
- `custom_oauth_providers.client_assertion_audience text null`

`client_secret` stays `NOT NULL`. A `private_key_jwt` provider would store an empty secret so an older binary can still read the row. SupaCloud does not create `private_key_jwt` providers. Restoring an older binary does not drop these columns.

On a host that is not yet running v2.199.0, back up each tenant `auth` schema before the first start of this binary or image.

## Behavior that stays unchanged

- `GOTRUE_EXPERIMENTAL_ENABLE_OTT_AS_SOURCE_OF_TRUTH` still defaults to false, and SupaCloud does not set it. Phone OTP and the Send SMS Hook stay on the existing path.
- `GOTRUE_EXPERIMENTAL_REJECT_UNVERIFIED_EMAIL_IN_USE_ENABLED` defaults to false. Without it, an unverified provider email that already belongs to another user still creates a separate user. SupaCloud does not enable the new 422 `email_exists` refusal.
- Session, password, SMS hook, and refresh-token environment names used by the Management API are unchanged.
- Do not rename the cluster-wide `LOGIN` roles `supabase_auth_admin` or `supabase_admin`.
- Do not adopt `v2.199.1-rc.1` or `v2.199.1-rc.2`.

No host was upgraded or restarted for this pin change.

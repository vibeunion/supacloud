# SupaCloud Air-Gapped Offline Packaging, Setup & Upgrade Guide

This document describes SupaCloud's air-gapped Linux offline bundle contract (`@supacloud/delivery/offline-bundle`), dual database provisioning modes (bundled local PostgreSQL by default vs connecting an existing PostgreSQL cluster), two-stage visual GUI + built-in `supacloudctl` (`sc`) CLI lifecycle, Class A/B/C guarded offline upgrades, and 3-tier GitHub Actions CI build pipeline.

## 1. Supported Linux & Domestic OS Matrix

SupaCloud offline bundles target **Linux (`amd64` and `arm64`)** exclusively and enforce three strict enterprise air-gap invariants: **zero outbound network requests**, **zero host package repository mutations**, and **SELinux kept Enforcing** (`:Z` volume relabeling + `restorecon`).

- **Debian**: Debian 11, 12+
- **Ubuntu**: Ubuntu 20.04, 22.04, 24.04 LTS
- **RHEL-family**: RHEL, Rocky Linux, AlmaLinux 8 / 9 (`glibc >= 2.28`, portable non-Quadlet systemd `.service` units)
- **Domestic Linux Distributions**:
  - **openEuler**: 22.03 LTS, 24.03 LTS (including Kunpeng / Phytium ARM64 `64KB` kernel page size detection & guardrails)
  - **Anolis OS**: 8, 23
  - **OpenCloudOS**: 8, 9

## 2. Layered `1 + N + Patch` Bundle Architecture

1. **Core Full Bundle (`supacloud-offline-v<ver>-linux-<arch>.run` and `.tar.xz`)**: Bundles all 12 core components (`postgres`, `postrust`, `gotrue`, `realtime-gateway`, `pingap`, `management-api`, `edge-runtime`, `pgredis-runtime`, `image-gateway`, `jit-gateway`, `victoria-logs`, `web-console`), `install.sh`, `bin/supacloudctl`, portable `systemd/*.service` templates (including `systemd/external/*.service` templates for external PostgreSQL), `SUPACLOUD-OFFLINE-BUNDLE.json`, `SUPACLOUD-OFFLINE-BUNDLE.sig` (Ed25519 signature), and `SHA256SUMS`. The official `.run` is a single-command self-extracting installer with an xz payload and an embedded static `unxz` helper (XZ Utils 5.8.4, 0BSD), so the target host does not need the `xz` package.
2. **Optional Hot-Plug Add-ons (`addon-*.tar.xz` / `.tar.gz`, strictly optional)**: `addon-doc-media`, `addon-storage`, `addon-pipelines-realtime-elixir`, `addon-runtime-podman`, and `addon-pigsty-ha`. Drop into `addons/` before running `./install.sh` or install anytime later via `sc addon install` or Web Console `/platform/packages`.
3. **Single-Component Hotfix Patches (`patch-<component>-v<ver>-linux-<arch>.tar.xz` / `.tar.gz`)**: Lightweight delta archives (15–50 MB) for rapid air-gapped component hotfixes without transferring multi-gigabyte images.

New builds no longer produce `.tar.zst` bundles; legacy `.tar.zst` archives remain accepted by `supacloudctl`, the Web Console, and the Management API for compatibility.

## 3. Dual Database Modes: Default Bundled PostgreSQL vs Existing External PostgreSQL

- **Bundled Mode (`--db-mode bundled`, Default)**: Selected out of the box in both the Web Setup Wizard and `install.sh` / `supacloudctl install`. Persists `SUPACLOUD_DEPLOYMENT_PROFILE="podman"` and provisions the bundled PostgreSQL image via `supacloud-postgres.service`.
- **External Mode (`--db-mode external`, Optional)**: Connects SupaCloud to an existing intranet PostgreSQL 15–19 instance, enterprise RDS, or DBA-managed cluster:
  - Skips loading and starting local `supacloud-postgres.service` and decouples `supacloud.service` and `supacloud-postrust.service` `After=`/`Wants=` dependencies (allowing bare-metal hosts without Podman/Docker to run core native services).
  - Persists `SUPACLOUD_DEPLOYMENT_PROFILE="external"` and `SUPACLOUD_DATABASE_URL` atomically to `/etc/supabase/install.env` (`0600` mode) while redacting passwords in `supacloud.install.yaml`, UI summaries, and CLI logs.
  - Built-in preflight (`POST /api/test-db` in the Stage-1 Wizard and `sc test-db` on CLI) verifies PostgreSQL `>= 15`, required extensions (`pgcrypto`, `uuid-ossp`), recommended extensions (`vector`, `pg_stat_statements`, `pgmq`, `pg_graphql`), and multi-tenant provisioning privileges (`SUPERUSER` or `CREATEDB + CREATEROLE`).

## 4. One-Command Install, Upgrade and Daily Use

### One-command install

Copy `supacloud-offline-v<version>-linux-<arch>.run` to the target Linux host, then run:

```bash
chmod +x supacloud-offline-v0.161.0-linux-amd64.run
sudo ./supacloud-offline-v0.161.0-linux-amd64.run --non-interactive

# Optional .tar.xz archive fallback (host requires xz):
mkdir -p sc && tar -xJf supacloud-offline-v0.161.0-linux-amd64.tar.xz -C sc
sudo ./sc/install.sh
```

By default the installer installs bundled PostgreSQL 19, verifies the bundle signature, installs/starts services and runs health checks with no extra arguments. Optional modes:

```bash
# Guided visual wizard: generates emergency credentials, selects/tests the database, one-click install
sudo ./supacloud-offline-v0.161.0-linux-amd64.run --ui

# Connect an existing PostgreSQL cluster (skips local supacloud-postgres.service)
sudo ./supacloud-offline-v0.161.0-linux-amd64.run --db-mode external \
  --db-host 127.0.0.1 --db-port 5432 --db-name postgres \
  --db-user postgres --db-password '<DB_PASSWORD>'
```

- Drop `addon-*.tar.xz` or `addon-*.tar.gz` files into `addons/` before install to auto-discover optional add-ons (legacy `.tar.zst` is still accepted).
- For the `--ui` wizard over a bastion host, forward `ssh -L 9443:127.0.0.1:9443 root@<internal-ip>` and open the tokenized URL printed by the terminal.
- Official bundles verify with the pinned release public key; custom keys can override via `SUPACLOUD_OFFLINE_TRUSTED_PUBLIC_KEY_PEM`.

### One-command upgrade and rollback

No extraction is required for upgrades; one command verifies, backs up, switches atomically and restores the previous release on failure:

```bash
sudo sc upgrade ./supacloud-offline-v0.161.0-linux-amd64.run --dry-run
sudo sc upgrade ./supacloud-offline-v0.161.0-linux-amd64.run --yes
sudo sc rollback          # switch back to the previous retained release
```

`sc upgrade` unpacks `.run` internally with its embedded `unxz`, verifies the Ed25519 signature and `SHA256SUMS`, takes a verified Class-B `pg_dump` backup when required, and atomically switches `/opt/supacloud/current`. It also accepts `supacloud-offline-v<version>-linux-<arch>.tar.xz` archives.

### Daily use

```bash
sc status                 # active release, database mode (redacted), retained releases
sc doctor                 # platform self-check
sc preflight              # host compatibility check
```

Web Console login exposes **Platform → Offline Packages (`/platform/packages`)** for 4 MiB chunked uploads, visual upgrade preflight, one-click atomic upgrades and instant rollback. The `--ui` wizard prints the Studio URL, API Gateway URL and admin credentials; store them offline.

## 5. Official Complete Bundle Releases and Downloads

The offline bundle version follows the Management API control-plane version (`offline-v<management-api-version>`, for example `offline-v0.161.0`), but official complete bundles are **promoted deliberately**, not rebuilt on every package release. Build and publish a platform release through `.github/workflows/offline-bundle-release.yml` (`workflow_dispatch` or an `offline-v*` tag) after the chosen Management API version passes acceptance. Each published release contains dual-architecture complete bundles, their checksums, and the trusted public key:

- `supacloud-offline-v<version>-linux-amd64.run` and `supacloud-offline-v<version>-linux-arm64.run`
- matching `*.run.sha256` sidecars and `*.run.json` build metadata (including the embedded `unxz` SHA-256)
- `supacloud-offline-v<version>-linux-amd64.tar.xz` and `supacloud-offline-v<version>-linux-arm64.tar.xz` (plus `*.tar.xz.sha256` and `*.run.json`) for environments that prefer extracting an archive directly
- `OFFLINE-UNXZ-NOTICE.txt`
- `SUPACLOUD-OFFLINE-TRUSTED-PUBLIC-KEY.pem`

Release downloads: https://github.com/vibeunion/supacloud/releases

```bash
VERSION=0.161.0
BASE="https://github.com/vibeunion/supacloud/releases/download/offline-v${VERSION}"
curl -fLO "${BASE}/supacloud-offline-v${VERSION}-linux-amd64.run"
curl -fLO "${BASE}/supacloud-offline-v${VERSION}-linux-amd64.run.sha256"
curl -fLO "${BASE}/SUPACLOUD-OFFLINE-TRUSTED-PUBLIC-KEY.pem"
sha256sum -c "supacloud-offline-v${VERSION}-linux-amd64.run.sha256"
export SUPACLOUD_OFFLINE_TRUSTED_PUBLIC_KEY_PEM="$(cat SUPACLOUD-OFFLINE-TRUSTED-PUBLIC-KEY.pem)"
chmod +x "supacloud-offline-v${VERSION}-linux-amd64.run"
sudo "./supacloud-offline-v${VERSION}-linux-amd64.run" --non-interactive

# Optional .tar.xz archive fallback (requires host xz):
curl -fLO "${BASE}/supacloud-offline-v${VERSION}-linux-amd64.tar.xz"
curl -fLO "${BASE}/supacloud-offline-v${VERSION}-linux-amd64.tar.xz.sha256"
sha256sum -c "supacloud-offline-v${VERSION}-linux-amd64.tar.xz.sha256"
```

The `.run` installer only relies on POSIX `sh`, `tail`, `head`, `chmod`, `sha256sum`/`shasum`, and `tar`. To inspect or extract without installing, run `./supacloud-offline-v${VERSION}-linux-amd64.run --extract-only <dir>` (or `--extract-only` for the default bundle directory). The `.tar.xz` archive remains available for `tar -xJf` or `supacloudctl`; if a host lacks `xz`, prefer `.run`.

The `.run` file is the stub, embedded `unxz`, and `.tar.xz` payload concatenated; its SHA-256 sidecar and metadata are generated by the build script and included in the SLSA attestation. The archive signature is produced from the repository secret `SUPACLOUD_OFFLINE_SIGNING_PRIVATE_KEY_PEM`; `install.sh` and `supacloudctl` fail closed unless the manifest Ed25519 signature verifies against the trusted public key and every component matches `SHA256SUMS`. The default public key embedded in `@supacloud/delivery/offline-bundle` and `supacloudctl` matches this release key, so CLI install/upgrade and Web Console uploads of official bundles verify without extra configuration. Keep the private key only in GitHub repository secrets. `workflow_dispatch` is the normal promotion path for a platform release, custom core, addon, or patch bundle by supplying `bundle_kind`, `release_version`, and `upload_release_tag`.

## 6. Three-Tier GitHub Actions CI Strategy (`.github/workflows/offline-bundle-release.yml`)

- **Tier 1 (`pull_request`)**: Sub-minute contract, Ed25519 signature, route, UI, dual-DB-mode CLI, and `--synthetic-smoke` bundle verification with a throwaway test key. `--synthetic-smoke` is forbidden for release builds.
- **Tier 2 (deliberate promotion via `offline-v*` tags, `release`, or `workflow_dispatch`)**: Native dual-arch builds on `ubuntu-24.04` (`amd64`) and `ubuntu-24.04-arm` (`arm64`) compile/stage every declared core component, refuse missing artifacts and missing signing secrets, sign the manifest with `SUPACLOUD_OFFLINE_SIGNING_PRIVATE_KEY_PEM` (public key derived from the private key and checked when supplied), generate SLSA provenance, and publish GitHub Release assets.
- **Tier 3 (`workflow_dispatch`)**: On-demand `core`, `addon`, or `patch` bundle generation for customer POCs and targeted air-gapped hotfixes. Unsupported addon payloads fail closed instead of fabricating stub artifacts.

### Verification and activation boundaries

- `supacloudctl` defaults to the pinned official release public key (override with `SUPACLOUD_OFFLINE_TRUSTED_PUBLIC_KEY_PEM` for custom bundles), verifies the Ed25519 signature over the canonical manifest, validates the strict manifest schema, requires and verifies `SHA256SUMS`, rejects unsafe archive paths/links before extraction, and refuses Class-B cutover unless a verified `pg_dump`/`pg_restore` backup completes.
- Core and patch application loads bundled OCI images, installs portable systemd units, runs `daemon-reload`, restarts services, and gates cutover on active-unit health checks; failures restore and reactivate the previous release. Optional addon toggles call allowlisted `systemctl enable/disable --now` operations rather than only mutating state files.
- Components are marked `supports_arm64_64k_page: false` unless built with `--arm64-64k-page-verified`; 64KB Page ARM64 hosts reject bundles without that explicit verification.
- The core offline bundle baseline is PostgreSQL 19 (`supacloud-postgres-19.oci.tar` / `localhost/supacloud-postgres:19`).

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

1. **Core Full Bundle (`supacloud-offline-v<ver>-linux-<arch>.tar.zst`)**: Bundles all 12 core components (`postgres`, `postrust`, `gotrue`, `realtime-gateway`, `caddy`, `management-api`, `edge-runtime`, `pgredis-runtime`, `image-gateway`, `jit-gateway`, `victoria-logs`, `web-console`), `install.sh`, `bin/supacloudctl`, portable `systemd/*.service` templates (including `systemd/external/*.service` templates for external PostgreSQL), `SUPACLOUD-OFFLINE-BUNDLE.json`, `SUPACLOUD-OFFLINE-BUNDLE.sig` (Ed25519 signature), and `SHA256SUMS`.
2. **Optional Hot-Plug Add-ons (`addon-*.tar.zst`, strictly optional)**: `addon-doc-media`, `addon-storage`, `addon-pipelines-realtime-elixir`, `addon-runtime-podman`, and `addon-pigsty-ha`. Drop into `addons/` before running `./install.sh` or install anytime later via `sc addon install` or Web Console `/platform/packages`.
3. **Single-Component Hotfix Patches (`patch-<component>-v<ver>-linux-<arch>.tar.zst`)**: Lightweight delta archives (15–50 MB) for rapid air-gapped component hotfixes without transferring multi-gigabyte images.

## 3. Dual Database Modes: Default Bundled PostgreSQL vs Existing External PostgreSQL

- **Bundled Mode (`--db-mode bundled`, Default)**: Selected out of the box in both the Web Setup Wizard and `install.sh` / `supacloudctl install`. Persists `SUPACLOUD_DEPLOYMENT_PROFILE="podman"` and provisions the bundled PostgreSQL image via `supacloud-postgres.service`.
- **External Mode (`--db-mode external`, Optional)**: Connects SupaCloud to an existing intranet PostgreSQL 15–19 instance, enterprise RDS, or DBA-managed cluster:
  - Skips loading and starting local `supacloud-postgres.service` and decouples `supacloud.service` and `supacloud-postrust.service` `After=`/`Wants=` dependencies (allowing bare-metal hosts without Podman/Docker to run core native services).
  - Persists `SUPACLOUD_DEPLOYMENT_PROFILE="external"` and `SUPACLOUD_DATABASE_URL` atomically to `/etc/supabase/install.env` (`0600` mode) while redacting passwords in `supacloud.install.yaml`, UI summaries, and CLI logs.
  - Built-in preflight (`POST /api/test-db` in the Stage-1 Wizard and `sc test-db` on CLI) verifies PostgreSQL `>= 15`, required extensions (`pgcrypto`, `uuid-ossp`), recommended extensions (`vector`, `pg_stat_statements`, `pgmq`, `pg_graphql`), and multi-tenant provisioning privileges (`SUPERUSER` or `CREATEDB + CREATEROLE`).

## 4. Two-Stage Visual UX & Built-in `supacloudctl` (`sc`) CLI

- **Stage 1 — Ephemeral Bootstrap Web Setup Wizard (`./install.sh --ui` / `supacloud bootstrap-ui`)**: Runs on `127.0.0.1:9443` protected by a one-time 256-bit Bearer token (with `ssh -L 9443:127.0.0.1:9443` bastion tunnel instructions), displays host compatibility checks, offers a 1-click toggle between default Bundled PostgreSQL and Existing External PostgreSQL (with live connection & extension preflight), auto-discovers `addons/`, exports emergency credentials + reproducible `supacloud.install.yaml`, and auto-destroys the bootstrap listener after setup.
- **Stage 2 — Web Console Offline Package & Add-on Center (`/platform/packages`)**: Supports 4 MiB chunked browser uploads (bypassing bastion WebSSH transfer caps), offline Ed25519 signature & SHA-256 verification, Class A/B/C preflight diffs, optional add-on toggles, live transaction ledger polling, and 1-click atomic `/opt/supacloud/current` rollback.
- **Built-in Host CLI (`supacloudctl` / `sc`)**: Provides full parity via `sc status`, `sc preflight`, `sc install` (`--db-mode bundled|external`), `sc test-db`, `sc addon`, `sc upgrade` (preserving active `bundled`/`external` DB mode across upgrades), `sc rollback`, and `sc cleanup`.

## 5. Three-Tier GitHub Actions CI Strategy (`.github/workflows/offline-bundle-release.yml`)

- **Tier 1 (`pull_request`)**: Sub-minute contract, Ed25519 signature, route, UI, dual-DB-mode CLI, and `--synthetic-smoke` bundle verification.
- **Tier 2 (`release` / `offline-v*` tags)**: Native dual-arch builds on `ubuntu-24.04` (`amd64`) and `ubuntu-24.04-arm` (`arm64`), Ed25519 manifest signing, SLSA build provenance attestation, and GitHub Release asset publishing.
- **Tier 3 (`workflow_dispatch`)**: On-demand `core`, `addon`, or `patch` bundle generation for customer POCs and targeted air-gapped hotfixes.

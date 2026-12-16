# SupaCloud Air-Gapped Offline Packaging, Setup & Upgrade Guide

This document describes SupaCloud's air-gapped Linux offline bundle contract (`@supacloud/delivery/offline-bundle`), two-stage visual GUI + built-in `supacloudctl` (`sc`) CLI lifecycle, Class A/B/C guarded offline upgrades, and 3-tier GitHub Actions CI build pipeline.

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

1. **Core Full Bundle (`supacloud-offline-v<ver>-linux-<arch>.tar.zst`)**: Bundles all 12 core components (`postgres`, `postrust`, `gotrue`, `realtime-gateway`, `caddy`, `management-api`, `edge-runtime`, `pgredis-runtime`, `image-gateway`, `jit-gateway`, `victoria-logs`, `web-console`), `install.sh`, `bin/supacloudctl`, portable `systemd/*.service` templates, `SUPACLOUD-OFFLINE-BUNDLE.json`, `SUPACLOUD-OFFLINE-BUNDLE.sig` (Ed25519 signature), and `SHA256SUMS`.
2. **Optional Hot-Plug Add-ons (`addon-*.tar.zst`)**: `addon-doc-media`, `addon-storage`, `addon-pipelines-realtime-elixir`, `addon-runtime-podman`, and `addon-pigsty-ha`. Drop into `addons/` before running `./install.sh` or install anytime later via `sc addon install` or Web Console `/platform/packages`.
3. **Single-Component Hotfix Patches (`patch-<component>-v<ver>-linux-<arch>.tar.zst`)**: Lightweight delta archives (15–50 MB) for rapid air-gapped component hotfixes without transferring multi-gigabyte images.

## 3. Two-Stage Visual UX & Built-in `supacloudctl` (`sc`) CLI

- **Stage 1 — Ephemeral Bootstrap Web Setup Wizard (`./install.sh --ui` / `supacloud bootstrap-ui`)**: Runs on `127.0.0.1:9443` protected by a one-time 256-bit Bearer token (with `ssh -L 9443:127.0.0.1:9443` bastion tunnel instructions), displays host compatibility checks, auto-discovers `addons/`, exports emergency credentials + reproducible `supacloud.install.yaml`, and auto-destroys the bootstrap listener after setup.
- **Stage 2 — Web Console Offline Package & Add-on Center (`/platform/packages`)**: Supports 4 MiB chunked browser uploads (bypassing bastion WebSSH transfer caps), offline Ed25519 signature & SHA-256 verification, Class A/B/C preflight diffs, optional add-on toggles, live transaction ledger polling, and 1-click atomic `/opt/supacloud/current` rollback.
- **Built-in Host CLI (`supacloudctl` / `sc`)**: Provides full parity via `sc status`, `sc preflight`, `sc install`, `sc addon`, `sc upgrade`, `sc rollback`, and `sc cleanup`.

## 4. Three-Tier GitHub Actions CI Strategy (`.github/workflows/offline-bundle-release.yml`)

- **Tier 1 (`pull_request`)**: Sub-minute contract, Ed25519 signature, route, UI, and `--synthetic-smoke` bundle verification.
- **Tier 2 (`release` / `offline-v*` tags)**: Native dual-arch builds on `ubuntu-24.04` (`amd64`) and `ubuntu-24.04-arm` (`arm64`), Ed25519 manifest signing, SLSA build provenance attestation, and GitHub Release asset publishing.
- **Tier 3 (`workflow_dispatch`)**: On-demand `core`, `addon`, or `patch` bundle generation for customer POCs and targeted air-gapped hotfixes.

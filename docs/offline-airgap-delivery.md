# Offline Air-Gap Installation & Upgrade Manual

[English](offline-airgap-delivery.md) | [简体中文](offline-airgap-delivery.zh-CN.md)

SupaCloud publishes complete, self-contained Linux offline bundles (`offline-v<version>`) for `linux-amd64` and `linux-arm64` hosts operating in physically isolated or zero-egress networks.

## 1. Bundle Architecture & Cryptographic Verification

Each official offline release in GitHub Releases provides two equivalent archive formats plus detached verification sidecars:

- **`supacloud-offline-v<version>-linux-<arch>.run`**: Self-extracting installer with an embedded static `unxz` binary so minimal Linux hosts without `xz-utils` can verify and unpack directly.
- **`supacloud-offline-v<version>-linux-<arch>.tar.xz`**: Standard compressed archive for environments that audit or mirror tarballs internally.
- **`.sha256` sidecars & Ed25519 signed manifest**: `install.sh`, `supacloudctl`, and `supacloud-platformd verify-offline-bundle` validate SHA256 digests and the Ed25519 manifest signature against the pinned public key before extracting or executing any payload. No live Sigstore TUF internet egress is required on the target host.

### Included Components

Every complete core bundle contains static musl Rust platform binaries (`supacloud-platformd`, `supacloud-opsd`, `supacloud-data-gateway`, `supacloud-worker-supervisor`, `supacloud-edge-gateway` / Pingap, `supacloud-realtime-gateway`, `supacloud-image-gateway` with pure-Rust `candle` safetensors vision weights), Edge Runtime (`@supacloud/edge-runtime` + Bun runtime), Postrust `v6.0.0`, Zero-Fork FerrisKey `v0.10.x` (with legacy GoTrue migration tooling), Web Console static assets, VictoriaLogs, offline PostgreSQL 19 / Pigsty `v4.7.0` packages (for supported distros: Ubuntu 24.04, Debian 12, RHEL/Rocky/AlmaLinux 9, openEuler, Anolis OS, OpenCloudOS), `install.sh`, and `supacloudctl`.

Optional heavy document helpers (`supacloud-pdf-helper` with `pdfium` and `supacloud-office-converter`) can be staged alongside the core bundle when PDF/Office conversion is required.

## 2. Fresh Air-Gapped Installation

1. On a connected workstation, download the `.run` (or `.tar.xz`) bundle and its `.sha256` file from GitHub Releases and verify the checksum before transferring to the air-gapped network:

   ```bash
   sha256sum -c supacloud-offline-v<version>-linux-amd64.run.sha256
   ```

2. Transfer the verified bundle to the target Linux host and run the self-extracting installer (bundled PostgreSQL 19 mode):

   ```bash
   chmod +x supacloud-offline-v<version>-linux-amd64.run
   sudo ./supacloud-offline-v<version>-linux-amd64.run -- \
     --ip 10.20.30.40 \
     --domain api.internal.example
   ```

3. **External PostgreSQL Mode**: When connecting to an existing enterprise PostgreSQL 19 cluster inside the intranet, pass explicit external database coordinates so local Pigsty installation is skipped:

   ```bash
   sudo ./supacloud-offline-v<version>-linux-amd64.run -- \
     --ip 10.20.30.40 \
     --domain api.internal.example \
     --external-db-url "postgres://postgres:<password>@10.20.30.50:5432/postgres"
   ```

During activation, the installer verifies Ed25519 manifest signatures, deploys the Rust control and data-plane systemd services, converges `supacloud-opsd cutover migrate`, and runs local health read-back checks.

## 3. Air-Gapped Stateful Upgrade & Rollback

1. Stage the new verified `offline-v<target>` bundle on the host (or upload from an Admin jump host via `--artifact_transport local --github_proxy none`, which performs zero internet egress on the server).
2. Confirm a current `pgBackRest` or logical metadata/tenant backup exists before executing the upgrade transaction:

   ```bash
   sudo ./supacloud-offline-v<target>-linux-amd64.run -- --upgrade
   ```

3. The upgrade acquires the non-blocking host upgrade lock, extracts into an atomic staging directory, verifies Ed25519 + SHA256 digests offline, and executes the **target** `supacloud-platformd` upgrade transaction inside a uniquely named transient systemd unit (`EDGE_RUNTIME_MODE=external`).
4. **Rollback Boundary**: Previous binary generations and configuration snapshots are retained under `/opt/supacloud/releases/` for binary rollback (`supacloudctl rollback`). Binary rollback restores service executables and static Console assets only; it never undoes applied SQL migrations or external storage mutations. Always follow [platform-operations.md](platform-operations.md) for post-upgrade health read-back and PITR recovery drills.

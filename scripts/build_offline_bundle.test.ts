import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmod, lstat, mkdir, mkdtemp, readFile, readlink, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  DEFAULT_OFFLINE_BUNDLE_PUBLIC_KEY_PEM,
  generateOfflineBundleSigningKeyPair,
  verifyOfflineBundleManifestSignature,
} from "../packages/delivery/src/offline-bundle";
import { buildOfflineBundle } from "../packages/management-api/tests/helpers/offline-bundle-cli";

describe("offline bundle builder & supacloudctl CLI integration", () => {
  let tmpDir = "";

  beforeEach(async () => {
    tmpDir = await mkdtemp(path.join(os.tmpdir(), "supacloud-bundle-builder-"));
    await chmod(path.resolve(import.meta.dir, "supacloudctl.sh"), 0o755);
  });

  afterEach(async () => {
    if (tmpDir) {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  test("builds signed core, addon, and single-component patch bundles", async () => {
    const keys = generateOfflineBundleSigningKeyPair();
    const outDir = path.join(tmpDir, "dist");

    const coreBundle = await buildOfflineBundle({
      kind: "core",
      releaseVersion: "0.159.0",
      architecture: "amd64",
      outputDir: outDir,
      compression: "gzip",
      syntheticSmoke: true,
      signingPrivateKeyPem: keys.privateKeyPem,
      signingPublicKeyPem: keys.publicKeyPem,
    });

    expect(coreBundle.manifest.components.length).toBe(16);
    const onnxImageComponent = coreBundle.manifest.components.find(
      (component) => component.id === "image-gateway-onnx",
    );
    expect(onnxImageComponent?.relative_path).toBe("core/bin/supacloud-image-onnx");
    expect(onnxImageComponent?.delivery_kind).toBe("native-binary");
    expect(onnxImageComponent?.upgrade_class).toBe("class-a");
    const postgresComponent = coreBundle.manifest.components.find((component) => component.id === "postgres");
    expect(postgresComponent?.version).toBe("19.0.0");
    expect(postgresComponent?.relative_path).toBe("core/images/supacloud-postgres-19.oci.tar");
    expect(postgresComponent?.supports_arm64_64k_page).toBe(false);
    expect(
      verifyOfflineBundleManifestSignature(
        coreBundle.manifest,
        coreBundle.signatureBase64,
        keys.publicKeyPem,
      ),
    ).toBe(true);

    const addonBundle = await buildOfflineBundle({
      kind: "addon",
      addonId: "addon-doc-media",
      releaseVersion: "0.159.0",
      architecture: "arm64",
      outputDir: outDir,
      compression: "gzip",
      syntheticSmoke: true,
      signingPrivateKeyPem: keys.privateKeyPem,
      signingPublicKeyPem: keys.publicKeyPem,
    });
    expect(addonBundle.manifest.bundle_kind).toBe("addon");
    expect(addonBundle.manifest.architecture).toBe("arm64");

    const patchBundle = await buildOfflineBundle({
      kind: "patch",
      targetComponent: "postrust",
      releaseVersion: "3.5.1+supacloud.1",
      architecture: "amd64",
      outputDir: outDir,
      compression: "gzip",
      syntheticSmoke: true,
      signingPrivateKeyPem: keys.privateKeyPem,
      signingPublicKeyPem: keys.publicKeyPem,
    });
    expect(patchBundle.manifest.bundle_kind).toBe("patch");
    expect(patchBundle.manifest.components[0]?.upgrade_class).toBe("class-a");
    expect(patchBundle.manifest.components[0]?.supports_arm64_64k_page).toBe(false);
  });

  test("builds a self-extracting .run with embedded unxz helper and metadata", async () => {
    const xzPath = Bun.which("xz");
    if (!xzPath) return;
    const keys = generateOfflineBundleSigningKeyPair();
    const outDir = path.join(tmpDir, "run-dist");
    const helperPath = path.join(tmpDir, "unxz-wrapper");
    await writeFile(helperPath, `#!/bin/sh\nexec "${xzPath}" "$@"\n`, { mode: 0o755 });
    const built = await buildOfflineBundle({
      kind: "core",
      releaseVersion: "0.159.0",
      architecture: "amd64",
      outputDir: outDir,
      compression: "xz",
      unxzPath: helperPath,
      syntheticSmoke: true,
      signingPrivateKeyPem: keys.privateKeyPem,
      signingPublicKeyPem: keys.publicKeyPem,
    });

    expect(built.archivePath).toBe(path.join(outDir, "supacloud-offline-v0.159.0-linux-amd64.tar.xz"));
    expect(built.selfExtractingFileName).toBe("supacloud-offline-v0.159.0-linux-amd64.run");
    expect(built.selfExtractingPath).toBe(path.join(outDir, "supacloud-offline-v0.159.0-linux-amd64.run"));
    expect(built.selfExtractingSha256).toMatch(/^[a-f0-9]{64}$/);
    expect(built.unxzSha256).toMatch(/^[a-f0-9]{64}$/);
    expect(built.selfExtractingSizeBytes).toBeGreaterThan(built.archiveSizeBytes);

    const sidecar = await readFile(`${built.selfExtractingPath}.sha256`, "utf8");
    expect(sidecar).toBe(`${built.selfExtractingSha256}  ${built.selfExtractingFileName}\n`);
    const metadata = JSON.parse(await readFile(built.selfExtractingMetadataPath!, "utf8"));
    expect(metadata.schema).toBe("supacloud.offline-self-extracting.v1");
    expect(metadata.helper.sha256).toBe(built.unxzSha256);
    expect(metadata.helper.license).toBe("0BSD");
    expect(metadata.archive.sha256).toBe(built.archiveSha256);

    const extractDir = path.join(tmpDir, "run-extracted");
    const extractProc = Bun.spawn([built.selfExtractingPath!, "--extract-only", extractDir], {
      stdout: "pipe",
      stderr: "pipe",
    });
    if ((await extractProc.exited) !== 0) {
      throw new Error(await new Response(extractProc.stderr).text());
    }
    expect(await readFile(path.join(extractDir, "SUPACLOUD-OFFLINE-BUNDLE.json"), "utf8")).toContain(
      "supacloud.offline-bundle-manifest.v1",
    );
  });

  test("fails closed when no offline signing private key is configured", async () => {
    const outDir = path.join(tmpDir, "unsigned-dist");
    await expect(buildOfflineBundle({
      kind: "addon",
      addonId: "addon-doc-media",
      releaseVersion: "0.159.0",
      architecture: "amd64",
      outputDir: outDir,
      compression: "gzip",
      syntheticSmoke: true,
    })).rejects.toThrow("refusing to generate an undisclosed ephemeral key");
  });

  test("validates signed bundles, rejects untrusted signatures, and supports bundled/external DB install, upgrade, and rollback", async () => {
    const scriptPath = path.resolve(import.meta.dir, "supacloudctl.sh");
    const syntaxProc = Bun.spawn(["bash", "-n", scriptPath], { stdout: "pipe", stderr: "pipe" });
    expect(await syntaxProc.exited).toBe(0);

    const keys = generateOfflineBundleSigningKeyPair();
    const outDir = path.join(tmpDir, "cli-dist");
    const built = await buildOfflineBundle({
      kind: "core",
      releaseVersion: "0.159.0",
      architecture: os.arch() === "arm64" ? "arm64" : "amd64",
      outputDir: outDir,
      compression: "gzip",
      syntheticSmoke: true,
      signingPrivateKeyPem: keys.privateKeyPem,
      signingPublicKeyPem: keys.publicKeyPem,
    });

    const unpackedDir = path.join(tmpDir, "unpacked-bundle");
    await mkdir(unpackedDir, { recursive: true });
    const untarProc = Bun.spawn(["tar", "-xzf", built.archivePath, "-C", unpackedDir], {
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(await untarProc.exited).toBe(0);

    const fakeBin = path.join(tmpDir, "fake-bin");
    const systemdDir = path.join(tmpDir, "systemd");
    await mkdir(fakeBin, { recursive: true });
    await writeFile(
      path.join(fakeBin, "podman"),
      `#!/usr/bin/env bash
set -euo pipefail
if [[ "\${1:-}" == "--version" ]]; then echo "podman version 4.9.4"; exit 0; fi
if [[ "\${1:-}" == "load" ]]; then exit 0; fi
exit 0
`,
      { mode: 0o755 },
    );
    await writeFile(
      path.join(fakeBin, "systemctl"),
      `#!/usr/bin/env bash
set -euo pipefail
exit 0
`,
      { mode: 0o755 },
    );
    await writeFile(
      path.join(fakeBin, "pg_dump"),
      `#!/usr/bin/env bash
set -euo pipefail
out=""
for arg in "$@"; do
  case "$arg" in --file=*) out="\${arg#--file=}" ;; esac
done
if [[ -n "$out" ]]; then printf 'PGDMP-fake-backup\\n' > "$out"; fi
exit 0
`,
      { mode: 0o755 },
    );
    await writeFile(
      path.join(fakeBin, "pg_restore"),
      `#!/usr/bin/env bash
set -euo pipefail
if [[ "\${1:-}" == "--list" ]]; then printf 'Archive created by pg_dump\\n'; fi
exit 0
`,
      { mode: 0o755 },
    );

    const commonEnv = {
      ...process.env,
      PATH: `${fakeBin}:${process.env["PATH"] ?? ""}`,
      SUPACLOUD_SYSTEMD_DIR: systemdDir,
      SUPACLOUD_SERVICE_HEALTH_ATTEMPTS: "1",
      SUPACLOUD_OFFLINE_TRUSTED_PUBLIC_KEY_PEM: keys.publicKeyPem,
    };

    // 1. Default install -> bundled PostgreSQL mode
    const bundledReleasesRoot = path.join(tmpDir, "bundled-opt");
    const bundledConfigDir = path.join(tmpDir, "bundled-etc");
    const bundledInstallProc = Bun.spawn(
      ["bash", path.join(unpackedDir, "install.sh"), "--non-interactive"],
      {
        env: {
          ...commonEnv,
          SUPACLOUD_RELEASES_ROOT: bundledReleasesRoot,
          SUPACLOUD_OFFLINE_ROOT: path.join(tmpDir, "bundled-center"),
          SUPACLOUD_CONFIG_DIR: bundledConfigDir,
        },
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    if ((await bundledInstallProc.exited) !== 0) {
      throw new Error(await new Response(bundledInstallProc.stderr).text());
    }
    const bundledEnvText = await readFile(path.join(bundledConfigDir, "install.env"), "utf8");
    expect(bundledEnvText).toContain('SUPACLOUD_DEPLOYMENT_PROFILE="podman"');
    expect(bundledEnvText).not.toContain("SUPACLOUD_DATABASE_URL=");
    const bundledApiService = await readFile(
      path.join(bundledReleasesRoot, "current", "systemd", "supacloud.service"),
      "utf8",
    );
    expect(bundledApiService).toContain("supacloud-postgres.service");
    const bundledPgStat = await lstat(
      path.join(bundledReleasesRoot, "current", "systemd", "supacloud-postgres.service"),
    );
    expect(bundledPgStat.isFile()).toBe(true);

    // 2. External existing PostgreSQL mode -> skips local supacloud-postgres.service, persists 0600 install.env, redacts stdout
    const extReleasesRoot = path.join(tmpDir, "ext-opt");
    const extConfigDir = path.join(tmpDir, "ext-etc");
    const extOfflineRoot = path.join(tmpDir, "ext-center");
    const extLock = path.join(tmpDir, "ext-upgrade.lock");
    const extEnv = {
      ...commonEnv,
      SUPACLOUD_RELEASES_ROOT: extReleasesRoot,
      SUPACLOUD_OFFLINE_ROOT: extOfflineRoot,
      SUPACLOUD_CONFIG_DIR: extConfigDir,
      SUPACLOUD_UPGRADE_LOCK_PATH: extLock,
      CONTROL_PLANE_DATABASE_URL: "postgresql://user:pass@127.0.0.1:5432/supacloud",
    };

    const extInstallProc = Bun.spawn(
      [
        "bash",
        path.join(unpackedDir, "install.sh"),
        "--non-interactive",
        "--db-mode",
        "external",
        "--db-host",
        "127.0.0.1",
        "--db-port",
        "5433",
        "--db-name",
        "supacloud_meta",
        "--db-user",
        "rds_admin",
        "--db-password",
        "MySecret#2026",
        "--db-sslmode",
        "require",
      ],
      {
        env: extEnv,
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    const extStdout = await new Response(extInstallProc.stdout).text();
    if ((await extInstallProc.exited) !== 0) {
      throw new Error(await new Response(extInstallProc.stderr).text());
    }
    expect(extStdout).toContain("postgresql://rds_admin:***@127.0.0.1:5433/supacloud_meta?sslmode=require");
    expect(extStdout).not.toContain("MySecret");

    const extEnvPath = path.join(extConfigDir, "install.env");
    const extEnvStat = await lstat(extEnvPath);
    expect(extEnvStat.mode & 0o777).toBe(0o600);
    const extEnvText = await readFile(extEnvPath, "utf8");
    expect(extEnvText).toContain('SUPACLOUD_DEPLOYMENT_PROFILE="external"');
    expect(extEnvText).toContain(
      'SUPACLOUD_DATABASE_URL="postgresql://rds_admin:MySecret%232026@127.0.0.1:5433/supacloud_meta?sslmode=require"',
    );

    const extApiService = await readFile(
      path.join(extReleasesRoot, "current", "systemd", "supacloud.service"),
      "utf8",
    );
    expect(extApiService).not.toContain("supacloud-postgres.service");
    const disabledPgStat = await lstat(
      path.join(extReleasesRoot, "current", "systemd", "supacloud-postgres.service.disabled"),
    );
    expect(disabledPgStat.isFile()).toBe(true);

    const statusProc = Bun.spawn(["bash", scriptPath, "status"], {
      env: extEnv,
      stdout: "pipe",
      stderr: "pipe",
    });
    const statusOut = await new Response(statusProc.stdout).text();
    expect(await statusProc.exited).toBe(0);
    expect(statusOut).toContain("external (postgresql://rds_admin:***@127.0.0.1:5433/supacloud_meta?sslmode=require");
    expect(statusOut).not.toContain("MySecret");

    // 3. Upgrade preserves external database mode and decouples new release systemd units
    const xzPath = Bun.which("xz");
    const helperPath = path.join(tmpDir, "upgrade-unxz");
    if (xzPath) {
      await writeFile(helperPath, `#!/bin/sh\nexec "${xzPath}" "$@"\n`, { mode: 0o755 });
    }
    const builtNext = await buildOfflineBundle({
      kind: "core",
      releaseVersion: "0.160.0",
      architecture: os.arch() === "arm64" ? "arm64" : "amd64",
      outputDir: outDir,
      compression: xzPath ? "xz" : "gzip",
      ...(xzPath ? { unxzPath: helperPath } : {}),
      syntheticSmoke: true,
      signingPrivateKeyPem: keys.privateKeyPem,
      signingPublicKeyPem: keys.publicKeyPem,
    });
    const upgradeBundlePath = builtNext.selfExtractingPath ?? builtNext.archivePath;
    if (builtNext.selfExtractingPath) {
      await chmod(upgradeBundlePath, 0o644);
    }

    const dryRunProc = Bun.spawn(["bash", scriptPath, "upgrade", upgradeBundlePath, "--dry-run"], {
      env: extEnv,
      stdout: "pipe",
      stderr: "pipe",
    });
    if ((await dryRunProc.exited) !== 0) {
      throw new Error(await new Response(dryRunProc.stderr).text());
    }
    expect(path.basename(await readlink(path.join(extReleasesRoot, "current")))).toBe("v0.159.0");

    const wrongKey = generateOfflineBundleSigningKeyPair();
    const rejectedProc = Bun.spawn(["bash", scriptPath, "upgrade", upgradeBundlePath, "--yes"], {
      env: { ...extEnv, SUPACLOUD_OFFLINE_TRUSTED_PUBLIC_KEY_PEM: wrongKey.publicKeyPem },
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(await rejectedProc.exited).not.toBe(0);
    expect(await new Response(rejectedProc.stderr).text()).toContain("signature verification failed");
    expect(path.basename(await readlink(path.join(extReleasesRoot, "current")))).toBe("v0.159.0");

    const upgradeProc = Bun.spawn(["bash", scriptPath, "upgrade", upgradeBundlePath, "--yes"], {
      env: extEnv,
      stdout: "pipe",
      stderr: "pipe",
    });
    if ((await upgradeProc.exited) !== 0) {
      throw new Error(await new Response(upgradeProc.stderr).text());
    }
    expect(path.basename(await readlink(path.join(extReleasesRoot, "current")))).toBe("v0.160.0");
    const upgradedApiService = await readFile(
      path.join(extReleasesRoot, "current", "systemd", "supacloud.service"),
      "utf8",
    );
    expect(upgradedApiService).not.toContain("supacloud-postgres.service");

    const rollbackProc = Bun.spawn(["bash", scriptPath, "rollback", "--to", "v0.159.0"], {
      env: extEnv,
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(await rollbackProc.exited).toBe(0);
    expect(path.basename(await readlink(path.join(extReleasesRoot, "current")))).toBe("v0.159.0");
  }, 20_000);
});

describe("offline bundle official release publishing", () => {
  test("offline bundles are promoted deliberately and docs expose release downloads", async () => {
    const repoRoot = path.resolve(import.meta.dir, "..");
    const releaseWorkflow = await readFile(path.join(repoRoot, ".github/workflows/release-please.yml"), "utf8");
    const offlineWorkflow = await readFile(
      path.join(repoRoot, ".github/workflows/offline-bundle-release.yml"),
      "utf8",
    );
    const readme = await readFile(path.join(repoRoot, "README.md"), "utf8");
    const readmeZh = await readFile(path.join(repoRoot, "README.zh-CN.md"), "utf8");
    const guide = await readFile(path.join(repoRoot, "docs/offline-airgap-delivery.md"), "utf8");
    const guideZh = await readFile(path.join(repoRoot, "docs/offline-airgap-delivery.zh-CN.md"), "utf8");

    const cli = await readFile(path.join(repoRoot, "scripts/supacloudctl.sh"), "utf8");
    expect(cli).toContain(DEFAULT_OFFLINE_BUNDLE_PUBLIC_KEY_PEM);
    expect(cli).toContain('TRUSTED_PUBLIC_KEY_PEM="${SUPACLOUD_OFFLINE_TRUSTED_PUBLIC_KEY_PEM:-$DEFAULT_OFFLINE_TRUSTED_PUBLIC_KEY_PEM}"');
    expect(guide).toContain("sudo ./sc/install.sh");
    expect(guideZh).toContain("sudo ./sc/install.sh");
    expect(guide).toContain("sudo sc upgrade ");
    expect(guideZh).toContain("sudo sc upgrade ");
    expect(guide).toContain("promoted deliberately");
    expect(guideZh).toContain("按平台版本刻意发布");
    expect(releaseWorkflow).not.toContain("  dispatch-offline-bundle:\n");
    expect(releaseWorkflow).not.toMatch(/gh workflow run offline-bundle-release\.yml/);

    expect(offlineWorkflow).toMatch(
      /build-linux-offline-bundles:[\s\S]*?if: >-[\s\S]*?github\.event_name == 'workflow_dispatch'/,
    );
    expect(offlineWorkflow).toMatch(/workflow_dispatch:/);
    expect(offlineWorkflow).toMatch(
      /publish-offline-release:[\s\S]*?if: >-[\s\S]*?inputs\.upload_release_tag != ''/,
    );
    expect(offlineWorkflow).toContain("(cd packages/web-console && bun install --frozen-lockfile)");
    expect(offlineWorkflow).toContain("scripts/build-standalone.ts");
    expect(offlineWorkflow).toContain("scripts/build-compiled.ts");
    expect(offlineWorkflow).toContain("SUPACLOUD-OFFLINE-TRUSTED-PUBLIC-KEY.pem");
    expect(offlineWorkflow).toContain("scripts/build_offline_unxz.sh");
    expect(offlineWorkflow).toContain("--compression xz");
    expect(offlineWorkflow).toContain("--unxz");
    expect(offlineWorkflow).toContain(
      "TARGET_TAG: ${{ inputs.upload_release_tag || github.event.release.tag_name || github.ref_name }}",
    );

    for (const text of [readme, readmeZh]) {
      expect(text).toContain("https://github.com/vibeunion/supacloud/releases");
      expect(text).toContain("docs/offline-airgap-delivery");
    }
    for (const text of [guide, guideZh]) {
      expect(text).toContain("https://github.com/vibeunion/supacloud/releases");
      expect(text).toContain("supacloud-offline-v${VERSION}-linux-amd64.run");
      expect(text).toContain("supacloud-offline-v${VERSION}-linux-amd64.tar.xz");
      expect(text).toContain("SUPACLOUD-OFFLINE-TRUSTED-PUBLIC-KEY.pem");
      expect(text).toContain("sc upgrade ./supacloud-offline-v0.161.0-linux-amd64.run --yes");
    }
  });
});

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmod, lstat, mkdir, mkdtemp, readFile, readlink, rm, symlink } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  generateOfflineBundleSigningKeyPair,
  verifyOfflineBundleManifestSignature,
} from "../packages/delivery/src/offline-bundle";
import { buildOfflineBundle } from "./build_offline_bundle";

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

    expect(coreBundle.manifest.components.length).toBe(12);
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
  });

  test("validates supacloudctl.sh default bundled DB install, external existing DB install, and offline upgrade/rollback", async () => {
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

    // 1. Default install -> bundled PostgreSQL mode
    const bundledReleasesRoot = path.join(tmpDir, "bundled-opt");
    const bundledConfigDir = path.join(tmpDir, "bundled-etc");
    const bundledInstallProc = Bun.spawn(
      ["bash", path.join(unpackedDir, "install.sh"), "--non-interactive"],
      {
        env: {
          ...process.env,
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
      ...process.env,
      SUPACLOUD_RELEASES_ROOT: extReleasesRoot,
      SUPACLOUD_OFFLINE_ROOT: extOfflineRoot,
      SUPACLOUD_CONFIG_DIR: extConfigDir,
      SUPACLOUD_UPGRADE_LOCK_PATH: extLock,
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
    const builtNext = await buildOfflineBundle({
      kind: "core",
      releaseVersion: "0.160.0",
      architecture: os.arch() === "arm64" ? "arm64" : "amd64",
      outputDir: outDir,
      compression: "gzip",
      syntheticSmoke: true,
      signingPrivateKeyPem: keys.privateKeyPem,
      signingPublicKeyPem: keys.publicKeyPem,
    });

    const upgradeProc = Bun.spawn(["bash", scriptPath, "upgrade", builtNext.archivePath, "--yes"], {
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
  });
});

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, readlink, rm, symlink } from "node:fs/promises";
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

  test("validates supacloudctl.sh bash syntax, preflight, and offline upgrade/rollback execution", async () => {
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

    const cliReleasesRoot = path.join(tmpDir, "cli-opt");
    const cliOfflineRoot = path.join(tmpDir, "cli-center");
    const cliLock = path.join(tmpDir, "cli-upgrade.lock");
    await mkdir(path.join(cliReleasesRoot, "releases", "v0.158.0"), { recursive: true });
    await symlink(
      path.join(cliReleasesRoot, "releases", "v0.158.0"),
      path.join(cliReleasesRoot, "current"),
    );

    const env = {
      ...process.env,
      SUPACLOUD_RELEASES_ROOT: cliReleasesRoot,
      SUPACLOUD_OFFLINE_ROOT: cliOfflineRoot,
      SUPACLOUD_UPGRADE_LOCK_PATH: cliLock,
    };

    const upgradeProc = Bun.spawn(["bash", scriptPath, "upgrade", built.archivePath, "--yes"], {
      env,
      stdout: "pipe",
      stderr: "pipe",
    });
    const upgradeExit = await upgradeProc.exited;
    if (upgradeExit !== 0) {
      throw new Error(await new Response(upgradeProc.stderr).text());
    }
    expect(path.basename(await readlink(path.join(cliReleasesRoot, "current")))).toBe("v0.159.0");

    const rollbackProc = Bun.spawn(["bash", scriptPath, "rollback", "--to", "v0.158.0"], {
      env,
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(await rollbackProc.exited).toBe(0);
    expect(path.basename(await readlink(path.join(cliReleasesRoot, "current")))).toBe("v0.158.0");
  });
});

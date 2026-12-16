import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, readlink, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  generateOfflineBundleSigningKeyPair,
  resolveLinuxDistroCompatibility,
} from "../../../delivery/src/offline-bundle";
import { buildOfflineBundle } from "../../../../scripts/build_offline_bundle";
import {
  applyStagedOfflineBundle,
  completeChunkedBundleUpload,
  initChunkedBundleUpload,
  rollbackOfflineRelease,
  runStagedBundlePreflight,
  writeBundleUploadChunk,
} from "../../src/services/offline-package-center.service";

describe("offline bundle upload, preflight, apply, and rollback pipeline", () => {
  let tmpDir = "";

  beforeEach(async () => {
    tmpDir = await mkdtemp(path.join(os.tmpdir(), "supacloud-bundle-pipeline-"));
  });

  afterEach(async () => {
    if (tmpDir) {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  test("feeds a signed core bundle into offline preflight, atomic apply, and rollback", async () => {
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

    const offlineRoot = path.join(tmpDir, "offline-center");
    const releasesRoot = path.join(tmpDir, "opt-supacloud");
    const lockPath = path.join(tmpDir, "upgrade.lock");

    const vPrev = path.join(releasesRoot, "releases", "v0.158.0");
    await mkdir(vPrev, { recursive: true });
    await writeFile(path.join(vPrev, "VERSION"), "0.158.0\n", "utf8");
    await symlink(vPrev, path.join(releasesRoot, "current"));

    const deps = {
      offlineRoot,
      releasesRoot,
      lockPath,
      trustedPublicKeyPem: keys.publicKeyPem,
      inspectDiskBytes: async () => 50 * 1024 * 1024 * 1024,
      probeHost: async () =>
        resolveLinuxDistroCompatibility({
          osReleaseText: 'ID="anolis"\nVERSION_ID="8.9"\nPRETTY_NAME="Anolis OS 8.9"\n',
          unameMachine: "x86_64",
          pageSizeBytes: 4096,
          selinuxMode: "enforcing",
          podmanVersion: "podman version 4.2.0",
        }),
    };

    const rawBytes = new Uint8Array(await readFile(coreBundle.archivePath));
    const session = await initChunkedBundleUpload(
      {
        fileName: coreBundle.archiveFileName,
        totalBytes: rawBytes.byteLength,
        totalChunks: 1,
        expectedSha256: coreBundle.archiveSha256,
      },
      deps,
    );
    await writeBundleUploadChunk(session.uploadId, 0, rawBytes, deps);
    const staged = await completeChunkedBundleUpload(session.uploadId, deps);
    expect(staged.signatureVerified).toBe(true);
    expect(staged.artifactDigestsVerified).toBe(true);

    const preflight = await runStagedBundlePreflight(staged.bundleId, deps);
    expect(preflight.ready).toBe(true);

    const applied = await applyStagedOfflineBundle(staged.bundleId, { dryRun: false }, deps);
    expect(applied.lifecycle).toBe("succeeded");
    expect(path.basename(await readlink(path.join(releasesRoot, "current")))).toBe("v0.159.0");

    const extractedInstallSh = await readFile(
      path.join(releasesRoot, "releases", "v0.159.0", "install.sh"),
      "utf8",
    );
    expect(extractedInstallSh).toContain("bin/supacloudctl");

    const exampleYaml = await readFile(
      path.join(releasesRoot, "releases", "v0.159.0", "supacloud.install.example.yaml"),
      "utf8",
    );
    expect(exampleYaml).toContain('mode: "bundled"');

    const rolledBack = await rollbackOfflineRelease("v0.158.0", deps);
    expect(rolledBack.lifecycle).toBe("rolled_back");
    expect(path.basename(await readlink(path.join(releasesRoot, "current")))).toBe("v0.158.0");
  });
});

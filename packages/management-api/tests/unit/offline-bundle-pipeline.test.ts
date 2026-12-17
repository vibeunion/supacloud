import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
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

  test("feeds a signed xz core bundle into offline preflight, atomic apply, and rollback", async () => {
    const keys = generateOfflineBundleSigningKeyPair();
    const outDir = path.join(tmpDir, "dist");
    const coreBundle = await buildOfflineBundle({
      kind: "core",
      releaseVersion: "0.159.0",
      architecture: "amd64",
      outputDir: outDir,
      compression: "xz",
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

    let backupCalls = 0;
    let activationCalls = 0;
    const deps = {
      offlineRoot,
      releasesRoot,
      lockPath,
      trustedPublicKeyPem: keys.publicKeyPem,
      inspectDiskBytes: async () => 50 * 1024 * 1024 * 1024,
      backupDatabase: async (backupDir: string) => {
        backupCalls += 1;
        const filePath = path.join(backupDir, "control-plane.dump");
        const content = "PGDMP-pipeline-backup";
        await writeFile(filePath, content, "utf8");
        return {
          filePath,
          sizeBytes: Buffer.byteLength(content),
          sha256: createHash("sha256").update(content).digest("hex"),
        };
      },
      activateRelease: async () => { activationCalls += 1; },
      probeHost: async () =>
        resolveLinuxDistroCompatibility({
          osReleaseText: 'ID="anolis"\nVERSION_ID="8.9"\nPRETTY_NAME="Anolis OS 8.9"\n',
          unameMachine: "x86_64",
          pageSizeBytes: 4096,
          selinuxMode: "enforcing",
          podmanVersion: "podman version 4.2.0",
        }),
    };

    expect(coreBundle.archiveFileName).toEndWith(".tar.xz");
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
    expect(backupCalls).toBe(1);
    expect(activationCalls).toBe(1);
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
    expect(activationCalls).toBe(2);
    expect(path.basename(await readlink(path.join(releasesRoot, "current")))).toBe("v0.158.0");
  });

  test("activates external-database core releases without loading bundled images or enabling local postgres", async () => {
    const keys = generateOfflineBundleSigningKeyPair();
    const outDir = path.join(tmpDir, "dist-external");
    const coreBundle = await buildOfflineBundle({
      kind: "core",
      releaseVersion: "0.160.0",
      architecture: "amd64",
      outputDir: outDir,
      compression: "gzip",
      syntheticSmoke: true,
      signingPrivateKeyPem: keys.privateKeyPem,
      signingPublicKeyPem: keys.publicKeyPem,
    });

    const offlineRoot = path.join(tmpDir, "offline-external");
    const releasesRoot = path.join(tmpDir, "opt-external");
    const lockPath = path.join(tmpDir, "upgrade-external.lock");
    const configDir = path.join(tmpDir, "etc-external");
    const systemdDir = path.join(tmpDir, "systemd-external");
    await mkdir(configDir, { recursive: true });
    await writeFile(
      path.join(configDir, "install.env"),
      'SUPACLOUD_DEPLOYMENT_PROFILE="external"\nSUPACLOUD_DATABASE_URL="postgresql://user:pass@127.0.0.1:5432/supacloud"\n',
      { mode: 0o600 },
    );
    const commands: string[][] = [];
    const runCommand = async (cmd: string[]) => {
      commands.push(cmd);
      if (cmd[0] === "tar" || (cmd[0] === "env" && cmd.includes("tar"))) {
        const proc = Bun.spawn(cmd, { stdout: "pipe", stderr: "pipe" });
        const [stdout, stderr, exitCode] = await Promise.all([
          new Response(proc.stdout).text(),
          new Response(proc.stderr).text(),
          proc.exited,
        ]);
        return { exitCode, stdout, stderr };
      }
      return { exitCode: 0, stdout: "", stderr: "" };
    };
    const deps = {
      offlineRoot,
      releasesRoot,
      lockPath,
      configDir,
      systemdDir,
      trustedPublicKeyPem: keys.publicKeyPem,
      runCommand,
      inspectDiskBytes: async () => 50 * 1024 * 1024 * 1024,
      backupDatabase: async (backupDir: string) => {
        const filePath = path.join(backupDir, "control-plane.dump");
        const content = "PGDMP-external-pipeline-backup";
        await writeFile(filePath, content, "utf8");
        return {
          filePath,
          sizeBytes: Buffer.byteLength(content),
          sha256: createHash("sha256").update(content).digest("hex"),
        };
      },
      probeHost: async () =>
        resolveLinuxDistroCompatibility({
          osReleaseText: 'ID="ubuntu"\nVERSION_ID="24.04"\nPRETTY_NAME="Ubuntu 24.04"\n',
          unameMachine: "x86_64",
          pageSizeBytes: 4096,
          selinuxMode: "disabled",
          podmanVersion: null,
          dockerVersion: null,
          databaseMode: "external",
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
    const applied = await applyStagedOfflineBundle(staged.bundleId, { dryRun: false }, deps);
    expect(applied.lifecycle).toBe("succeeded");
    expect(commands.some((cmd) => cmd[0] === "podman" || cmd[0] === "docker")).toBe(false);
    expect(commands).toContainEqual(["systemctl", "disable", "--now", "supacloud-postgres.service"]);
    const enabledUnits = commands
      .filter((cmd) => cmd[0] === "systemctl" && cmd[1] === "enable")
      .map((cmd) => cmd[2]);
    expect(enabledUnits).not.toContain("supacloud-postgres.service");
    expect(enabledUnits).toContain("supacloud.service");

    const installedApiUnit = await readFile(path.join(systemdDir, "supacloud.service"), "utf8");
    expect(installedApiUnit).not.toContain("supacloud-postgres.service");
    await expect(readFile(path.join(systemdDir, "supacloud-postgres.service"), "utf8")).rejects.toThrow();
  });
});

import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { createHash, generateKeyPairSync } from "node:crypto";
import { mkdir, mkdtemp, readlink, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  CORE_OFFLINE_COMPONENTS,
  OFFLINE_BUNDLE_MANIFEST_FILENAME,
  OFFLINE_BUNDLE_SIGNATURE_FILENAME,
  classifyComponentUpgradeRisk,
  resolveLinuxDistroCompatibility,
  signOfflineBundleManifest,
  type OfflineBundleManifest,
  type OfflineComponentEntry,
} from "@supacloud/delivery/offline-bundle";
import * as auth from "../../src/middleware/auth";
import { createOfflinePackageRoutes } from "../../src/routes/offline-packages";

async function buildSignedTarGzFixture(options: {
  workDir: string;
  fileName: string;
  privateKeyPem: string;
  tamperSignature?: boolean;
  unsafeMember?: "extra" | "symlink";
}): Promise<{ archiveBytes: Uint8Array; archiveSha256: string; bundleId: string }> {
  const payloadDir = path.join(options.workDir, "payload-build");
  await mkdir(path.join(payloadDir, "core"), { recursive: true });

  const sha256Of = (buf: Buffer) => createHash("sha256").update(buf).digest("hex");
  const components: OfflineComponentEntry[] = [];
  const tarMembers: string[] = [OFFLINE_BUNDLE_MANIFEST_FILENAME, OFFLINE_BUNDLE_SIGNATURE_FILENAME];
  let totalUnpackedBytes = 0;

  for (const id of CORE_OFFLINE_COMPONENTS) {
    const relPath = `core/${id}`;
    const payload = Buffer.from(`#!/bin/sh\necho ${id}-0.159.0\n`, "utf8");
    await writeFile(path.join(payloadDir, relPath), payload, { mode: 0o755 });
    const riskClass = classifyComponentUpgradeRisk(id);
    totalUnpackedBytes += payload.byteLength;
    tarMembers.push(relPath);
    components.push({
      id,
      version: id === "postrust" ? "3.5.0+supacloud.1" : "0.159.0",
      category: "core",
      delivery_kind: id === "web-console" ? "static-web-archive" : "native-binary",
      upgrade_class: riskClass,
      relative_path: relPath,
      sha256: sha256Of(payload),
      size_bytes: payload.byteLength,
      requires_db_backup: riskClass === "class-b",
      supports_arm64_64k_page: true,
      systemd_unit: `supacloud-${id}.service`,
    });
  }

  if (options.unsafeMember === "extra") {
    await writeFile(path.join(payloadDir, "evil.txt"), "unexpected", "utf8");
    tarMembers.push("evil.txt");
  } else if (options.unsafeMember === "symlink") {
    await symlink("/etc/passwd", path.join(payloadDir, "evil-link"));
    tarMembers.push("evil-link");
  }

  const bundleId = "supacloud-offline-v0.159.0-linux-amd64";
  const manifest: OfflineBundleManifest = {
    schema: "supacloud.offline-bundle-manifest.v1",
    bundle_id: bundleId,
    bundle_kind: "core",
    release_version: "0.159.0",
    architecture: "amd64",
    built_at: "2026-12-16T08:00:00.000Z",
    source_commit: "9ba0954d40000000000000000000000000000000",
    min_glibc_version: "2.28",
    supported_distro_families: ["debian", "ubuntu", "rhel", "openeuler", "anolis", "opencloudos"],
    total_unpacked_bytes: totalUnpackedBytes,
    components,
  };

  let signature = signOfflineBundleManifest(manifest, options.privateKeyPem);
  if (options.tamperSignature) {
    const raw = Buffer.from(signature, "base64");
    raw[0] = (raw[0] ?? 0) ^ 0xff;
    signature = raw.toString("base64");
  }

  await writeFile(
    path.join(payloadDir, OFFLINE_BUNDLE_MANIFEST_FILENAME),
    `${JSON.stringify(manifest, null, 2)}\n`,
    "utf8",
  );
  await writeFile(path.join(payloadDir, OFFLINE_BUNDLE_SIGNATURE_FILENAME), `${signature}\n`, "utf8");

  const archivePath = path.join(options.workDir, options.fileName);
  const tarProc = Bun.spawn(["tar", "-czf", archivePath, "-C", payloadDir, ...tarMembers], {
    stdout: "pipe",
    stderr: "pipe",
  });
  const exitCode = await tarProc.exited;
  if (exitCode !== 0) {
    const errText = await new Response(tarProc.stderr).text();
    throw new Error(`tar fixture build failed: ${errText}`);
  }

  const archiveBytes = new Uint8Array(await Bun.file(archivePath).arrayBuffer());
  const archiveSha256 = createHash("sha256").update(archiveBytes).digest("hex");
  await rm(payloadDir, { recursive: true, force: true });
  return { archiveBytes, archiveSha256, bundleId };
}

describe("offline package center routes", () => {
  let tmpRoot = "";
  let offlineRoot = "";
  let releasesRoot = "";
  let lockPath = "";
  let publicKeyPem = "";
  let privateKeyPem = "";
  let authSpy: ReturnType<typeof spyOn<typeof auth, "requireAdminAuth">> | null = null;

  beforeEach(async () => {
    tmpRoot = await mkdtemp(path.join(os.tmpdir(), "supacloud-offline-center-"));
    offlineRoot = path.join(tmpRoot, "offline-center");
    releasesRoot = path.join(tmpRoot, "opt-supacloud");
    lockPath = path.join(tmpRoot, "upgrade.lock");

    const prevReleaseDir = path.join(releasesRoot, "releases", "v0.158.0");
    await mkdir(prevReleaseDir, { recursive: true });
    await writeFile(path.join(prevReleaseDir, "VERSION"), "0.158.0\n", "utf8");
    await symlink(prevReleaseDir, path.join(releasesRoot, "current"));

    const kp = generateKeyPairSync("ed25519");
    publicKeyPem = kp.publicKey.export({ format: "pem", type: "spki" }).toString();
    privateKeyPem = kp.privateKey.export({ format: "pem", type: "pkcs8" }).toString();
  });

  afterEach(async () => {
    authSpy?.mockRestore();
    authSpy = null;
    if (tmpRoot) {
      await rm(tmpRoot, { recursive: true, force: true });
    }
  });

  function buildTestApp() {
    return createOfflinePackageRoutes({
      offlineRoot,
      releasesRoot,
      lockPath,
      trustedPublicKeyPem: publicKeyPem,
      inspectDiskBytes: async () => 20 * 1024 * 1024 * 1024,
      backupDatabase: async (backupDir) => {
        const filePath = path.join(backupDir, "control-plane.dump");
        const content = "PGDMP-test-backup";
        await writeFile(filePath, content, "utf8");
        return {
          filePath,
          sizeBytes: Buffer.byteLength(content),
          sha256: createHash("sha256").update(content).digest("hex"),
        };
      },
      activateRelease: async () => {},
      controlAddonService: async (_addonId, enabled) => enabled ? "healthy" : "stopped",
      probeHost: async () =>
        resolveLinuxDistroCompatibility({
          osReleaseText: 'ID="openeuler"\nVERSION_ID="24.03"\nPRETTY_NAME="openEuler 24.03 LTS"\n',
          unameMachine: "x86_64",
          pageSizeBytes: 4096,
          selinuxMode: "enforcing",
          podmanVersion: "podman version 4.9.4",
        }),
    });
  }

  test("enforces platform admin auth on offline package routes", async () => {
    authSpy = spyOn(auth, "requireAdminAuth").mockResolvedValueOnce({
      status: 401,
      body: { error: "Missing Authorization header" },
    });
    const app = buildTestApp();
    const res401 = await app.handle(new Request("http://localhost/v1/system/offline-packages/overview"));
    expect(res401.status).toBe(401);

    authSpy.mockResolvedValueOnce({
      status: 403,
      body: { error: "Admin privileges required" },
    });
    const res403 = await app.handle(new Request("http://localhost/v1/system/offline-packages/overview"));
    expect(res403.status).toBe(403);
  });

  test("completes chunked upload, verifies Ed25519 signature, runs Class-B preflight, atomically activates release, toggles addon, and rolls back", async () => {
    authSpy = spyOn(auth, "requireAdminAuth").mockResolvedValue(undefined);
    const app = buildTestApp();

    const overviewInitRes = await app.handle(new Request("http://localhost/v1/system/offline-packages/overview"));
    expect(overviewInitRes.status).toBe(200);
    const overviewInit = (await overviewInitRes.json()) as {
      activeReleaseId: string;
      hostCompatibility: { distroFamily: string; selinuxMode: string };
    };
    expect(overviewInit.activeReleaseId).toBe("v0.158.0");
    expect(overviewInit.hostCompatibility.distroFamily).toBe("openeuler");
    expect(overviewInit.hostCompatibility.selinuxMode).toBe("enforcing");

    const fixture = await buildSignedTarGzFixture({
      workDir: tmpRoot,
      fileName: "supacloud-offline-v0.159.0-linux-amd64.tar.gz",
      privateKeyPem,
    });

    const splitMid = Math.floor(fixture.archiveBytes.byteLength / 2);
    const chunk0 = fixture.archiveBytes.slice(0, splitMid);
    const chunk1 = fixture.archiveBytes.slice(splitMid);

    const initUploadRes = await app.handle(
      new Request("http://localhost/v1/system/offline-packages/uploads", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          file_name: "supacloud-offline-v0.159.0-linux-amd64.tar.gz",
          total_bytes: fixture.archiveBytes.byteLength,
          total_chunks: 2,
          expected_sha256: fixture.archiveSha256,
        }),
      }),
    );
    expect(initUploadRes.status).toBe(201);
    const session = (await initUploadRes.json()) as { uploadId: string };

    const put0 = await app.handle(
      new Request(`http://localhost/v1/system/offline-packages/uploads/${session.uploadId}/chunks/0`, {
        method: "PUT",
        body: chunk0,
      }),
    );
    expect(put0.status).toBe(200);

    const put1 = await app.handle(
      new Request(`http://localhost/v1/system/offline-packages/uploads/${session.uploadId}/chunks/1`, {
        method: "PUT",
        body: chunk1,
      }),
    );
    expect(put1.status).toBe(200);

    const completeRes = await app.handle(
      new Request(`http://localhost/v1/system/offline-packages/uploads/${session.uploadId}/complete`, {
        method: "POST",
      }),
    );
    expect(completeRes.status).toBe(200);
    const staged = (await completeRes.json()) as {
      bundleId: string;
      signatureVerified: boolean;
      artifactDigestsVerified: boolean;
    };
    expect(staged.bundleId).toBe(fixture.bundleId);
    expect(staged.signatureVerified).toBe(true);
    expect(staged.artifactDigestsVerified).toBe(true);

    const preflightRes = await app.handle(
      new Request(`http://localhost/v1/system/offline-packages/bundles/${staged.bundleId}/preflight`, {
        method: "POST",
      }),
    );
    expect(preflightRes.status).toBe(200);
    const preflight = (await preflightRes.json()) as {
      ready: boolean;
      highestRiskClass: string;
      requiresPreUpgradeBackup: boolean;
    };
    expect(preflight.ready).toBe(true);
    expect(preflight.highestRiskClass).toBe("class-b");
    expect(preflight.requiresPreUpgradeBackup).toBe(true);

    const applyRes = await app.handle(
      new Request(`http://localhost/v1/system/offline-packages/bundles/${staged.bundleId}/apply`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ dry_run: false }),
      }),
    );
    expect(applyRes.status).toBe(202);
    const appliedTx = (await applyRes.json()) as {
      transactionId: string;
      lifecycle: string;
      backupDirectory: string | null;
    };
    expect(appliedTx.lifecycle).toBe("succeeded");
    expect(appliedTx.backupDirectory).not.toBeNull();

    const activeTargetAfterUpgrade = await readlink(path.join(releasesRoot, "current"));
    expect(path.basename(activeTargetAfterUpgrade)).toBe("v0.159.0");

    const txPollRes = await app.handle(
      new Request(`http://localhost/v1/system/offline-packages/transactions/${appliedTx.transactionId}`),
    );
    expect(txPollRes.status).toBe(200);
    const polledTx = (await txPollRes.json()) as { events: Array<{ stage: string }> };
    expect(polledTx.events.map((e) => e.stage)).toContain("class_b_snapshot");
    expect(polledTx.events.map((e) => e.stage)).toContain("runtime_activation");
    expect(polledTx.events.map((e) => e.stage)).toContain("atomic_activate");

    const toggleRes = await app.handle(
      new Request("http://localhost/v1/system/offline-packages/addons/addon-doc-media/toggle", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ enabled: true }),
      }),
    );
    expect(toggleRes.status).toBe(200);
    const togglePayload = (await toggleRes.json()) as { addonId: string; enabled: boolean; status: string };
    expect(togglePayload).toEqual({
      addonId: "addon-doc-media",
      enabled: true,
      status: "healthy",
    });

    const rollbackRes = await app.handle(
      new Request("http://localhost/v1/system/offline-packages/rollback", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ target_release_id: "v0.158.0" }),
      }),
    );
    expect(rollbackRes.status).toBe(200);
    const rollbackTx = (await rollbackRes.json()) as { lifecycle: string; targetVersion: string };
    expect(rollbackTx.lifecycle).toBe("rolled_back");
    expect(rollbackTx.targetVersion).toBe("0.158.0");

    const activeTargetAfterRollback = await readlink(path.join(releasesRoot, "current"));
    expect(path.basename(activeTargetAfterRollback)).toBe("v0.158.0");
  });

  test("rejects offline bundle with tampered Ed25519 signature", async () => {
    authSpy = spyOn(auth, "requireAdminAuth").mockResolvedValue(undefined);
    const app = buildTestApp();

    const forged = await buildSignedTarGzFixture({
      workDir: tmpRoot,
      fileName: "forged-offline-v0.159.0-linux-amd64.tar.gz",
      privateKeyPem,
      tamperSignature: true,
    });

    const initRes = await app.handle(
      new Request("http://localhost/v1/system/offline-packages/uploads", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          file_name: "forged-offline-v0.159.0-linux-amd64.tar.gz",
          total_bytes: forged.archiveBytes.byteLength,
          total_chunks: 1,
          expected_sha256: forged.archiveSha256,
        }),
      }),
    );
    const session = (await initRes.json()) as { uploadId: string };

    await app.handle(
      new Request(`http://localhost/v1/system/offline-packages/uploads/${session.uploadId}/chunks/0`, {
        method: "PUT",
        body: forged.archiveBytes,
      }),
    );

    const completeRes = await app.handle(
      new Request(`http://localhost/v1/system/offline-packages/uploads/${session.uploadId}/complete`, {
        method: "POST",
      }),
    );
    expect(completeRes.status).toBe(403);
    const errBody = (await completeRes.json()) as { code: string };
    expect(errBody.code).toBe("BUNDLE_SIGNATURE_INVALID");
  });

  test("rejects archives with unexpected members or symlink entries", async () => {
    authSpy = spyOn(auth, "requireAdminAuth").mockResolvedValue(undefined);
    const app = buildTestApp();
    for (const unsafeMember of ["extra", "symlink"] as const) {
      const fixture = await buildSignedTarGzFixture({
        workDir: tmpRoot,
        fileName: `unsafe-${unsafeMember}-v0.159.0-linux-amd64.tar.gz`,
        privateKeyPem,
        unsafeMember,
      });
      const initRes = await app.handle(
        new Request("http://localhost/v1/system/offline-packages/uploads", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            file_name: `unsafe-${unsafeMember}-v0.159.0-linux-amd64.tar.gz`,
            total_bytes: fixture.archiveBytes.byteLength,
            total_chunks: 1,
            expected_sha256: fixture.archiveSha256,
          }),
        }),
      );
      const session = (await initRes.json()) as { uploadId: string };
      await app.handle(
        new Request(`http://localhost/v1/system/offline-packages/uploads/${session.uploadId}/chunks/0`, {
          method: "PUT",
          body: fixture.archiveBytes,
        }),
      );
      const completeRes = await app.handle(
        new Request(`http://localhost/v1/system/offline-packages/uploads/${session.uploadId}/complete`, {
          method: "POST",
        }),
      );
      expect(completeRes.status).toBe(400);
      const body = (await completeRes.json()) as { code: string };
      expect(["UNEXPECTED_ARCHIVE_MEMBER", "UNSAFE_ARCHIVE_MEMBER_TYPE"]).toContain(body.code);
    }
  });
});

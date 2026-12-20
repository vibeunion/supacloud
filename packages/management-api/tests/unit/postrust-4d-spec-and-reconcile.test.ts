import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { createHash } from "node:crypto";
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  computePostrustSystemdTemplateSha256,
  extractPostrustSystemdTemplateSha256,
  renderPostrustSystemdTemplateViaOpsd as renderPostrustSystemdTemplate,
} from "../helpers/opsd-systemd-cli";
import {
  postrustConfigRevision,
  postrustHostSpecSha256,
  postrustRuntimeSpecRevision,
  revisionHex,
} from "../../src/services/runtime-revision";
import {
  collectPostrustProcessIdentity,
  parsePostrustProcessIdentityProbeOutput,
  type PostrustProcessIdentityCollectorOperations,
} from "../../src/services/postrust-process-identity";
import { activatePostrustGeneration } from "../../src/services/postrust-generation";
import {
  attestPostrustRuntime,
  computePostrustBinarySha256,
  parsePostrustSystemdShow,
  type PostrustAttestationOperations,
  type PostrustDesiredRuntimeSpec,
  type PostrustProcessIdentity,
  type SystemdProcessIdentity,
} from "../../src/services/postrust-runtime-attestation";
import {
  PostrustSpecMigrationGate,
  reconcileManagedPostrustConfig,
} from "../../src/services/postrust-pool-reconcile";
import {
  executeTenantRuntimeReconciliation,
  type TenantRuntimeReconcileOperations,
} from "../../src/services/tenant-runtime-reconcile";
import * as authMiddleware from "../../src/middleware/auth";
import { projectService } from "../../src/services";
import * as authRuntimeModule from "../../src/services/auth-runtime.service";
import { tenantRuntimeService } from "../../src/services/rust-opsd.service";
import { projectServiceRoutes } from "../../src/routes/project-services";
import { systemRoutes } from "../../src/routes/system";
import {
  normalizeHostProjectServiceName,
  parseProjectServiceCliArgs,
} from "../../src/cli/project";
import { parseRuntimeReconcileCliArgs } from "../../src/cli/runtime";

const SYNTHETIC_REF = "abcdefghijklmnopqrst";
const PID = 4172;
const UID = 981;
const GID = 981;
const tempDirs: string[] = [];

afterEach(async () => {
  await Promise.all(
    tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })),
  );
});

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await realpath(await mkdtemp(join(tmpdir(), prefix)));
  tempDirs.push(dir);
  return dir;
}

function currentUid(): number {
  return typeof process.getuid === "function" ? process.getuid() : 0;
}

function currentGid(): number {
  return typeof process.getgid === "function" ? process.getgid() : 0;
}

describe("4D Runtime Spec Fingerprint, launcher/proc attestation, and canary rolling reconcile", () => {
  test("embeds and extracts deterministic SHA-256 on the Postrust systemd unit template", () => {
    const baseOpts = {
      postrustRts: "",
      postrustBinary: "/usr/local/bin/postrust",
      tenantConfigDir: "/etc/supacloud/tenants",
      memoryMax: "256M",
      cpuWeight: 100,
    };
    const renderedDefault = renderPostrustSystemdTemplate(baseOpts);
    const expectedDefaultSha = computePostrustSystemdTemplateSha256(baseOpts);
    expect(expectedDefaultSha).toMatch(/^[a-f0-9]{64}$/);
    expect(extractPostrustSystemdTemplateSha256(renderedDefault)).toBe(expectedDefaultSha);
    expect(renderedDefault).toContain(
      `Environment="SUPACLOUD_POSTRUST_UNIT_SHA256=${expectedDefaultSha}"`,
    );

    const customOpts = {
      ...baseOpts,
      postrustBinary: "/opt/supacloud/bin/postrust",
    };
    const customSha = computePostrustSystemdTemplateSha256(customOpts);
    expect(customSha).not.toBe(expectedDefaultSha);
    expect(
      extractPostrustSystemdTemplateSha256(renderPostrustSystemdTemplate(customOpts)),
    ).toBe(customSha);
    expect(extractPostrustSystemdTemplateSha256("[Unit]\nDescription=Legacy\n")).toBeNull();
  });

  test("postrust_launcher.sh injects allow-listed 4D attestation digests into clean env -i", async () => {
    const sandbox = await makeTempDir("supacloud-launcher-4d-");
    const tenantDir = join(sandbox, "tenants");
    await mkdir(tenantDir, { recursive: true, mode: 0o711 });
    await chmod(tenantDir, 0o711);
    const stubBin = join(sandbox, "stub-postrust.sh");
    const launcherPath = resolve(import.meta.dir, "../../../../scripts/lib/postrust_launcher.sh");
    const launcherBytes = await readFile(launcherPath);
    const expectedLauncherSha = createHash("sha256").update(launcherBytes).digest("hex");

    const activated = await activatePostrustGeneration({
      tenantDirectory: tenantDir,
      projectRef: SYNTHETIC_REF,
      content: '# Managed by SupaCloud Management API.\nserver-port = 3100\ndb-pool = 8\n',
      controlOwnerUid: currentUid(),
      runtimeGroupGid: currentGid(),
      setControlOwnership: async () => {},
    });
    const expectedConfigDigest = revisionHex(activated.revision);
    const expectedUnitSha = "e".repeat(64);

    await writeFile(
      stubBin,
      "#!/bin/sh\nenv | sort\n",
      { mode: 0o755 },
    );
    await chmod(stubBin, 0o755);

    const child = Bun.spawn({
      cmd: ["/bin/bash", launcherPath, SYNTHETIC_REF],
      env: {
        PATH: process.env.PATH ?? "/usr/bin:/bin",
        SUPACLOUD_POSTRUST_BIN: stubBin,
        SUPACLOUD_POSTRUST_BINARY_TRUST_ROOT: sandbox,
        SUPACLOUD_POSTRUST_CONFIG_DIR: tenantDir,
        SUPACLOUD_POSTRUST_CONFIG_TRUST_ROOT: sandbox,
        SUPACLOUD_POSTRUST_CONTROL_UID: String(currentUid()),
        SUPACLOUD_POSTRUST_UNIT_SHA256: expectedUnitSha,
        PARENT_SECRET_TOKEN: "must-be-scrubbed-by-env-i",
      },
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);

    expect(exitCode).toBe(0);
    expect(stderr).toBe("");
    const envLines = new Map(
      stdout
        .trim()
        .split("\n")
        .map((line) => {
          const idx = line.indexOf("=");
          return idx === -1 ? [line, ""] : [line.slice(0, idx), line.slice(idx + 1)];
        }),
    );
    expect(envLines.get("SUPACLOUD_ATTEST_CONFIG_DIGEST")).toBe(expectedConfigDigest);
    expect(envLines.get("SUPACLOUD_ATTEST_LAUNCHER_SHA256")).toBe(expectedLauncherSha);
    expect(envLines.get("SUPACLOUD_ATTEST_UNIT_SHA256")).toBe(expectedUnitSha);
    expect(envLines.has("PARENT_SECRET_TOKEN")).toBe(false);
  });

  test("extracts only allow-listed 64-hex attestation digests from /proc/<pid>/environ without leaking secrets", async () => {
    const configDigest = "1".repeat(64);
    const launcherDigest = "2".repeat(64);
    const unitDigest = "3".repeat(64);
    const secretUri = "postgres://user:top-secret-password@127.0.0.1:5432/db";

    const operations: PostrustProcessIdentityCollectorOperations = {
      currentUid: () => UID,
      currentGid: () => GID,
      readLink: async () => "/usr/local/bin/postrust",
      async readFile(path) {
        if (path === "/proc/self/status") {
          return Buffer.from(
            [
              "Name:\tprobe",
              `Uid:\t${UID}\t${UID}\t${UID}\t${UID}`,
              `Gid:\t${GID}\t${GID}\t${GID}\t${GID}`,
              "Groups:\t",
              "CapInh:\t0000000000000000",
              "CapPrm:\t0000000000000000",
              "CapEff:\t0000000000000000",
              "CapBnd:\t00000000000000cb",
              "CapAmb:\t0000000000000000",
              "",
            ].join("\n"),
          );
        }
        if (path === `/proc/${PID}/status`) {
          return Buffer.from(
            `Name:\tpostrust\nUid:\t${UID}\t${UID}\t${UID}\t${UID}\nGid:\t${GID}\t${GID}\t${GID}\t${GID}\n`,
          );
        }
        if (path === `/proc/${PID}/stat`) {
          return Buffer.from(`${PID} (postrust) S 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 999888777 20\n`);
        }
        if (path === `/proc/${PID}/cmdline`) {
          return Buffer.from("/usr/local/bin/postrust\0");
        }
        if (path === `/proc/${PID}/environ`) {
          return Buffer.from(
            [
              `PGRST_DB_URI=${secretUri}`,
              `SUPACLOUD_ATTEST_CONFIG_DIGEST=${configDigest}`,
              `SUPACLOUD_ATTEST_LAUNCHER_SHA256=${launcherDigest}`,
              `SUPACLOUD_ATTEST_UNIT_SHA256=${unitDigest}`,
              "",
            ].join("\0"),
          );
        }
        throw new Error(`Unexpected path: ${path}`);
      },
    };

    const collected = await collectPostrustProcessIdentity(
      [String(PID), String(UID), String(GID)],
      operations,
    );
    expect(JSON.stringify(collected)).not.toContain(secretUri);
    expect(collected.attestedDigests).toEqual({
      configDigest,
      launcherSha256: launcherDigest,
      unitTemplateSha256: unitDigest,
    });

    const parsed = parsePostrustProcessIdentityProbeOutput(
      Buffer.from(`${JSON.stringify(collected)}\n`),
    );
    expect(parsed.attestedDigests).toEqual({
      configDigest,
      launcherSha256: launcherDigest,
      unitTemplateSha256: unitDigest,
    });

    expect(() =>
      parsePostrustProcessIdentityProbeOutput(
        Buffer.from(
          `${JSON.stringify({
            ...collected,
            attestedDigests: { configDigest: "not-a-sha256" },
          })}\n`,
        ),
      ),
    ).toThrow("Invalid Postrust process identity probe output");
  });

  test("computes 4D runtime spec revisions and detects unit, launcher, binary, daemon-reload, and legacy drift", async () => {
    const directory = await makeTempDir("supacloud-attest-4d-");
    const fakeBin = join(directory, "postrust-bin");
    await writeFile(fakeBin, "postrust-binary-v1");
    const binShaV1 = await computePostrustBinarySha256(fakeBin);
    expect(binShaV1).toBe(createHash("sha256").update("postrust-binary-v1").digest("hex"));

    const activated = await activatePostrustGeneration({
      tenantDirectory: directory,
      projectRef: SYNTHETIC_REF,
      content: "db-pool = 10\n",
      controlOwnerUid: currentUid(),
      runtimeGroupGid: currentGid(),
      setControlOwnership: async () => {},
    });

    const unitSha = "a".repeat(64);
    const launcherSha = "b".repeat(64);
    const hostSha = postrustHostSpecSha256({
      unitTemplateSha256: unitSha,
      launcherSha256: launcherSha,
      binarySha256: binShaV1,
    });
    expect(hostSha).toMatch(/^[a-f0-9]{64}$/);

    const desiredSpecRevision = postrustRuntimeSpecRevision(SYNTHETIC_REF, {
      configRevision: activated.revision,
      unitTemplateSha256: unitSha,
      launcherSha256: launcherSha,
      binarySha256: binShaV1,
    });
    const desiredRuntimeSpec: PostrustDesiredRuntimeSpec = {
      specRevision: desiredSpecRevision,
      unitTemplateSha256: unitSha,
      launcherSha256: launcherSha,
      binarySha256: binShaV1,
    };

    const parsedShow = parsePostrustSystemdShow(
      [
        "ActiveState=active",
        "MainPID=4172",
        `InvocationID=${"c".repeat(32)}`,
        "ExecMainStartTimestampMonotonic=123456",
        "ExecMainStartTimestamp=Tue 2026-08-11 00:00:00 UTC",
        "NeedDaemonReload=yes",
      ].join("\n"),
    );
    expect(parsedShow.needDaemonReload).toBe(true);

    let needDaemonReload = false;
    let currentBinarySha = binShaV1;
    let attestedDigests: PostrustProcessIdentity["attestedDigests"] = {
      configDigest: revisionHex(activated.revision),
      launcherSha256: launcherSha,
      unitTemplateSha256: unitSha,
    };

    const systemdState = (): SystemdProcessIdentity => ({
      activity: "active",
      mainPid: 4172,
      invocationId: "c".repeat(32),
      startMonotonic: "123456",
      loadedAt: "2026-08-11T00:00:00.000Z",
      ...(needDaemonReload ? { needDaemonReload: true } : {}),
    });

    const canonicalBin = await realpath(fakeBin);
    const ops: PostrustAttestationOperations = {
      runtimeIdentity: async () => ({ uid: currentUid(), gid: currentGid() }),
      systemdMainProcess: async () => systemdState(),
      processIdentity: async () => ({
        startId: "987654321",
        executable: canonicalBin,
        commandLine: attestedDigests ? [canonicalBin] : [canonicalBin, activated.layout.generationPath],
        environmentNames: [
          ...(attestedDigests ? ["PGRST_COMPAT_MODE", "PGRST_DB_POOL"] : []),
          ...(attestedDigests
            ? [
                "SUPACLOUD_ATTEST_CONFIG_DIGEST",
                "SUPACLOUD_ATTEST_LAUNCHER_SHA256",
                "SUPACLOUD_ATTEST_UNIT_SHA256",
              ]
            : []),
        ],
        ...(attestedDigests ? { attestedDigests } : {}),
      }),
      health: async () => "healthy",
      binarySha256: async () => currentBinarySha,
    };

    const loaded = await attestPostrustRuntime(
      {
        projectRef: SYNTHETIC_REF,
        desiredRevision: activated.revision,
        desiredRuntimeSpec,
        port: 3101,
        unit: `supacloud-postrust@${SYNTHETIC_REF}`,
        tenantDirectory: directory,
        postrustBinary: canonicalBin,
        controlOwnerUid: currentUid(),
      },
      ops,
    );
    expect(loaded.attestationState).toBe("loaded");
    expect(loaded.matchesDesired).toBe(true);
    expect(loaded.loadedRevision).toBe(desiredSpecRevision);
    expect(loaded.driftReasons).toEqual([]);

    // Launcher + binary drift -> stale with distinct driftReasons
    attestedDigests = {
      configDigest: revisionHex(activated.revision),
      launcherSha256: "d".repeat(64),
      unitTemplateSha256: unitSha,
    };
    currentBinarySha = "f".repeat(64);
    needDaemonReload = true;
    const stale = await attestPostrustRuntime(
      {
        projectRef: SYNTHETIC_REF,
        desiredRevision: activated.revision,
        desiredRuntimeSpec,
        port: 3101,
        unit: `supacloud-postrust@${SYNTHETIC_REF}`,
        tenantDirectory: directory,
        postrustBinary: canonicalBin,
        controlOwnerUid: currentUid(),
      },
      ops,
    );
    expect(stale.attestationState).toBe("stale");
    expect(stale.matchesDesired).toBe(false);
    expect(stale.driftReasons).toEqual([
      "binary_mismatch",
      "systemd_daemon_reload_required",
      "launcher_mismatch",
    ]);

    // Pre-upgrade process lacking SUPACLOUD_ATTEST_* digests -> unverified_legacy
    attestedDigests = undefined;
    needDaemonReload = false;
    currentBinarySha = binShaV1;
    const legacy = await attestPostrustRuntime(
      {
        projectRef: SYNTHETIC_REF,
        desiredRevision: activated.revision,
        desiredRuntimeSpec,
        port: 3101,
        unit: `supacloud-postrust@${SYNTHETIC_REF}`,
        tenantDirectory: directory,
        postrustBinary: canonicalBin,
        controlOwnerUid: currentUid(),
      },
      ops,
    );
    expect(legacy.attestationState).toBe("unverified_legacy");
    expect(legacy.driftReasons).toEqual(["legacy_unattested_process"]);
  });

  test("PostrustSpecMigrationGate and forceRestart trigger validated restart even when db-pool config is unchanged", async () => {
    const gate = new PostrustSpecMigrationGate();
    const targetV1 = { desiredPool: 10, hostSpecSha256: "1".repeat(64) };
    expect(gate.beginSweep(targetV1)).toBe(true);
    expect(gate.canAttempt()).toBe(true);
    gate.recordFailure(targetV1);
    expect(gate.canAttempt()).toBe(false);
    expect(gate.beginSweep(targetV1)).toBe(false);

    const targetV2 = { desiredPool: 10, hostSpecSha256: "2".repeat(64) };
    expect(gate.beginSweep(targetV2)).toBe(true);
    expect(gate.canAttempt()).toBe(true);

    const content = '# Managed by SupaCloud Management API.\ndb-pool = 10\n';
    const revision = postrustConfigRevision(SYNTHETIC_REF, content);
    const pointerTarget = `${SYNTHETIC_REF}_postrust.d/${revisionHex(revision)}.conf`;
    let restartCalls = 0;
    const result = await reconcileManagedPostrustConfig({
      projectRef: SYNTHETIC_REF,
      projectStatus: "active",
      desiredState: "running",
      desiredContent: content,
      forceRestart: true,
      operations: {
        readCurrentGeneration: async () => ({
          content,
          revision,
          pointerTarget,
        }),
        candidateGeneration: () => {
          throw new Error("candidateGeneration must not run when config content is unchanged");
        },
        activateCandidate: async () => {
          throw new Error("activateCandidate must not run when config content is unchanged");
        },
        currentPointerTarget: async () => pointerTarget,
        validateGeneration: async () => {},
        restorePointer: async () => {},
        restartAndAttest: async (expectedRev) => {
          expect(expectedRev).toBe(revision);
          restartCalls += 1;
        },
      },
    });
    expect(result).toEqual({ state: "updated" });
    expect(restartCalls).toBe(1);
  });

  test("executes SupAuth dependents before owner, supports zero-mutation dryRun, and circuit-breaks remaining wave on canary soak failure", async () => {
    const executionOrder: string[] = [];
    let failFirstCanarySoak = false;

    const buildOps = (): TenantRuntimeReconcileOperations => {
      const restarted = new Set<string>();
      return {
        listProjects: async () => [
          { ref: "owner-proj", status: "active", config: {} },
          { ref: "dep-proj-a", status: "active", config: {} },
          { ref: "dep-proj-b", status: "active", config: {} },
          { ref: "paused-proj", status: "paused", config: {} },
        ],
        listManagedUnitRefs: async () => ["orphan-proj", "owner-proj"],
        authMode: (ref) => (ref === "owner-proj" ? "owner" : "shared"),
        desiredPostrustState: () => "running",
        preparePostrustHost: async (dryRun) => {
          executionOrder.push(`preflight:${dryRun ? "dry" : "live"}`);
          return "a".repeat(64);
        },
        beginPostrustMigrationSweep: () => ({ desiredPool: 10, hostSpecSha256: "a".repeat(64) }),
        canAttemptPostrustMigration: () => true,
        recordPostrustMigrationFailure: () => {
          executionOrder.push("migration_gate_tripped");
        },
        stopOrphanRuntime: async (ref) => {
          executionOrder.push(`stop_orphan:${ref}`);
        },
        pauseInactiveProject: async (ref) => {
          executionOrder.push(`pause_inactive:${ref}`);
        },
        statusPostrust: async (ref) => ({
          component: "postrust",
          desired: "running",
          actual: "running",
          health: failFirstCanarySoak && restarted.has(ref) ? "unhealthy" : "healthy",
          port: 3101,
          unit: `supacloud-postrust@${ref}`,
          last_error: null,
          updated_at: "2026-12-17T00:00:00.000Z",
          last_reconciled_at: "2026-12-17T00:00:00.000Z",
        }),
        inspectPostrustSnapshot: async (ref) => ({
          desiredRevision: `hmac-sha256:${"a".repeat(64)}`,
          loadedRevision: restarted.has(ref)
            ? `hmac-sha256:${"a".repeat(64)}`
            : `hmac-sha256:${"b".repeat(64)}`,
          attestationState: restarted.has(ref) ? "loaded" : "stale",
          matchesDesired: restarted.has(ref),
          desired: "running",
          actual: "running",
          health: failFirstCanarySoak && restarted.has(ref) ? "unhealthy" : "healthy",
          port: 3101,
          unit: `supacloud-postrust@${ref}`,
          loadedAt: "2026-12-17T00:00:00.000Z",
          driftReasons: restarted.has(ref) ? [] : ["launcher_mismatch"],
        }),
        pausePostrust: async (ref) => {
          executionOrder.push(`pause_postrust:${ref}`);
          return {
            component: "postrust",
            desired: "stopped",
            actual: "stopped",
            health: "unknown",
            port: 3101,
            unit: `supacloud-postrust@${ref}`,
            last_error: null,
            updated_at: null,
            last_reconciled_at: null,
          };
        },
        resumePostrust: async (ref) => {
          executionOrder.push(`resume_postrust:${ref}`);
          restarted.add(ref);
          return {
            component: "postrust",
            desired: "running",
            actual: "running",
            health: "healthy",
            port: 3101,
            unit: `supacloud-postrust@${ref}`,
            last_error: null,
            updated_at: null,
            last_reconciled_at: null,
          };
        },
        reconcilePostrustConfig: async (ref) => {
          executionOrder.push(`reconcile_postrust:${ref}`);
          restarted.add(ref);
          return {
            state: "updated",
          };
        },
        recordPostrustReconciled: async () => {},
        recordPostrustFailure: async () => {},
        observeGotrue: async (ref) => ({
          active: ref === "owner-proj" || (ref === "dep-proj-a" && !restarted.has(ref)),
          actual: "running",
          health: "healthy",
        }),
        pauseGotrue: async (ref) => {
          executionOrder.push(`pause_gotrue:${ref}`);
        },
        repairOrRestartGotrue: async (ref, mode) => {
          executionOrder.push(`${mode}_gotrue:${ref}`);
        },
        observeDataPlane: async () => ({
          configured: false,
          desired: "stopped",
          actual: "stopped",
          health: "unknown",
        }),
        controlDataPlane: async () => {},
        sleep: async () => {
          executionOrder.push("soak_sleep");
        },
      };
    };

    // 1. Dry-run performs zero mutations while surfacing all drift reasons
    const dryReport = await executeTenantRuntimeReconciliation(buildOps(), {
      dryRun: true,
      canaryCount: 1,
      concurrency: 2,
    });
    expect(dryReport.dry_run).toBe(true);
    expect(dryReport.updated).toBe(0);
    expect(dryReport.stopped).toBe(0);
    expect(dryReport.drifted).toBe(5);
    expect(executionOrder).toEqual(["preflight:dry"]);

    // 2. Live run orders SupAuth dependent canary before owner-proj
    executionOrder.length = 0;
    const liveReport = await executeTenantRuntimeReconciliation(buildOps(), {
      canaryCount: 1,
      concurrency: 2,
      soakMs: 10,
    });
    expect(liveReport.aborted).toBe(false);
    expect(liveReport.stopped).toBe(2); // orphan-proj + paused-proj
    expect(liveReport.updated).toBe(3); // dep-proj-a (canary) + dep-proj-b & owner-proj (rolling)
    const depCanaryIdx = executionOrder.indexOf("reconcile_postrust:dep-proj-a");
    const ownerIdx = executionOrder.indexOf("reconcile_postrust:owner-proj");
    expect(depCanaryIdx).toBeGreaterThan(-1);
    expect(ownerIdx).toBeGreaterThan(depCanaryIdx);
    expect(executionOrder).toContain("pause_gotrue:dep-proj-a");

    // 3. Canary post-soak failure circuit-breaks remaining rolling wave
    executionOrder.length = 0;
    failFirstCanarySoak = true;
    const abortedReport = await executeTenantRuntimeReconciliation(buildOps(), {
      canaryCount: 1,
      concurrency: 2,
      soakMs: 10,
    });
    expect(abortedReport.aborted).toBe(true);
    expect(abortedReport.errors).toBe(1);
    expect(abortedReport.skipped).toBe(2); // dep-proj-b + owner-proj untouched!
    expect(executionOrder).not.toContain("reconcile_postrust:owner-proj");
    expect(executionOrder).not.toContain("reconcile_postrust:dep-proj-b");
  });

  test("routes GoTrue status/control and POST /v1/system/runtimes/reconcile with auth & CLI argument validation", async () => {
    const authCtxSpy = spyOn(authMiddleware, "getAuthContext").mockResolvedValue({
      role: "admin",
    });
    const reqProjOrAdminSpy = spyOn(authMiddleware, "requireProjectOrAdminAuth").mockResolvedValue(null);
    const reqAdminSpy = spyOn(authMiddleware, "requireAdminAuth").mockResolvedValue(null);
    const getProjectSpy = spyOn(projectService, "getProject").mockResolvedValue({
      ref: SYNTHETIC_REF,
      config: {},
    } as never);
    const authDescSpy = spyOn(authRuntimeModule, "getAuthRuntimeDescriptor").mockReturnValue({
      mode: "shared",
      project_ref: SYNTHETIC_REF,
      authority_project_ref: "owner-project",
      local_gotrue_active: false,
    } as never);
    const managedErrSpy = spyOn(authRuntimeModule, "getAuthRuntimeManagedError").mockReturnValue({
      code: "AUTH_RUNTIME_MANAGED_BY_OWNER",
      authority_project_ref: "owner-project",
      message: "Managed by SupAuth owner",
    } as never);
    const statusGotrueSpy = spyOn(tenantRuntimeService, "statusGotrue").mockResolvedValue({
      component: "gotrue",
      desired: "stopped",
      actual: "running",
      health: "healthy",
      port: 9999,
      unit: "supacloud-gotrue@owner-project",
      runtime_mode: "shared",
      managed_by_ref: "owner-project",
      last_error: null,
      updated_at: "2026-12-17T00:00:00.000Z",
      last_reconciled_at: null,
    });
    const reconcileSpy = spyOn(tenantRuntimeService, "reconcileTenantRuntimes").mockResolvedValue({
      schema: "supacloud.system.runtime-reconcile.v1",
      dry_run: true,
      force_restart: false,
      aborted: false,
      abort_reason: null,
      checked: 1,
      drifted: 0,
      in_sync: 1,
      stopped: 0,
      started: 0,
      updated: 0,
      rolled_back: 0,
      skipped: 0,
      errors: 0,
      host_spec_sha256: "a".repeat(64),
      items: [],
    });

    try {
      // GET /v1/projects/:ref/services/gotrue/status succeeds on shared project
      const getStatusRes = await projectServiceRoutes.handle(
        new Request(`http://localhost/v1/projects/${SYNTHETIC_REF}/services/gotrue/status`),
      );
      expect(getStatusRes.status).toBe(200);
      expect(await getStatusRes.json()).toMatchObject({
        component: "gotrue",
        runtime_mode: "shared",
        managed_by_ref: "owner-project",
      });

      // POST /v1/projects/:ref/services/gotrue/status also succeeds read-only on shared project
      const postStatusRes = await projectServiceRoutes.handle(
        new Request(`http://localhost/v1/projects/${SYNTHETIC_REF}/services/gotrue/status`, {
          method: "POST",
        }),
      );
      expect(postStatusRes.status).toBe(200);
      expect(await postStatusRes.json()).toMatchObject({
        service: "gotrue",
        action: "status",
        success: true,
      });

      // POST /v1/projects/:ref/services/gotrue/restart enforces 409 on shared dependent
      const postRestartConflict = await projectServiceRoutes.handle(
        new Request(`http://localhost/v1/projects/${SYNTHETIC_REF}/services/gotrue/restart`, {
          method: "POST",
        }),
      );
      expect(postRestartConflict.status).toBe(409);

      // POST /v1/system/runtimes/reconcile dispatches coordinated sweep
      const sysRes = await systemRoutes.handle(
        new Request("http://localhost/v1/system/runtimes/reconcile", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            refs: [SYNTHETIC_REF],
            components: ["postrust", "gotrue"],
            dry_run: true,
            canary_count: 1,
            concurrency: 2,
          }),
        }),
      );
      expect(sysRes.status).toBe(200);
      expect(await sysRes.json()).toMatchObject({
        schema: "supacloud.system.runtime-reconcile.v1",
        dry_run: true,
        in_sync: 1,
      });
      expect(reconcileSpy).toHaveBeenCalledWith({
        refs: [SYNTHETIC_REF],
        components: ["postrust", "gotrue"],
        dryRun: true,
        forceRestart: false,
        canaryCount: 1,
        concurrency: 2,
        soakMs: undefined,
        maxFailures: undefined,
      });
    } finally {
      authCtxSpy.mockRestore();
      reqProjOrAdminSpy.mockRestore();
      reqAdminSpy.mockRestore();
      getProjectSpy.mockRestore();
      authDescSpy.mockRestore();
      managedErrSpy.mockRestore();
      statusGotrueSpy.mockRestore();
      reconcileSpy.mockRestore();
    }

    // Host CLI parsers
    expect(normalizeHostProjectServiceName("rest")).toBe("postrust");
    expect(normalizeHostProjectServiceName("auth")).toBe("gotrue");
    expect(parseProjectServiceCliArgs([SYNTHETIC_REF, "dataplane", "restart", "--json"])).toEqual({
      ref: SYNTHETIC_REF,
      service: "dataplane",
      action: "restart",
      json: true,
    });
    expect(() => parseProjectServiceCliArgs([SYNTHETIC_REF, "gotrue", "pause"])).toThrow(
      "not supported for service 'gotrue'",
    );

    expect(
      parseRuntimeReconcileCliArgs([
        "--refs",
        `${SYNTHETIC_REF},tenant-b`,
        "--components",
        "rest,auth,dataplane",
        "--dry-run",
        "--canary",
        "2",
        "--concurrency",
        "3",
        "--soak-ms",
        "1500",
        "--max-failures",
        "2",
        "--json",
      ]),
    ).toEqual({
      refs: [SYNTHETIC_REF, "tenant-b"],
      components: ["postrust", "gotrue", "dataplane"],
      dry_run: true,
      force: false,
      canary_count: 2,
      concurrency: 3,
      soak_ms: 1500,
      max_failures: 2,
      json: true,
    });
    expect(() => parseRuntimeReconcileCliArgs(["--concurrency", "8"])).toThrow(
      "between 1 and 4",
    );
  });
});

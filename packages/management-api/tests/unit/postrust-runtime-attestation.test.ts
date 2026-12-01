import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { chmod, link, lstat, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  activatePostrustGeneration,
  readPostrustPointerTarget,
  replacePostrustPointer,
  validatePostrustGenerationTarget,
} from "../../src/services/postrust-generation";
import {
  attestPostrustRuntime,
  parsePostrustSystemdShow,
  type PostrustAttestationOperations,
  type PostrustAttestationRequest,
  type PostrustProcessIdentity,
  type PostrustSystemdActivity,
  type SystemdProcessIdentity,
} from "../../src/services/postrust-runtime-attestation";
import { postrustConfigRevision } from "../../src/services/runtime-revision";

const PROJECT_REF = "afemibrarjkvzuuawjfi";
const ACTIVE_IDENTITY: SystemdProcessIdentity = {
  activity: "active",
  mainPid: 4172,
  invocationId: "a".repeat(32),
  startMonotonic: "123456789",
  loadedAt: "2026-08-11T00:00:00.000Z",
};
const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(temporaryDirectories.splice(0).map((directory) =>
    rm(directory, { recursive: true, force: true })));
});

function currentUid(): number {
  return typeof process.getuid === "function" ? process.getuid() : 0;
}

function currentGid(): number {
  return typeof process.getgid === "function" ? process.getgid() : 0;
}

async function tenantDirectory(): Promise<string> {
  const createdDirectory = await mkdtemp(join(tmpdir(), "supacloud-postrust-attestation-"));
  const canonicalDirectory = await realpath(createdDirectory);
  temporaryDirectories.push(canonicalDirectory);
  return canonicalDirectory;
}

function request(
  directory: string,
  desiredRevision: string | null,
  postrustBinary = process.execPath,
): PostrustAttestationRequest {
  return {
    projectRef: PROJECT_REF,
    desiredRevision,
    port: 3101,
    unit: `supacloud-postrust@${PROJECT_REF}`,
    tenantDirectory: directory,
    postrustBinary,
    controlOwnerUid: currentUid(),
  };
}

function stoppedOperations(
  activity: PostrustSystemdActivity,
  mainPid = 0,
): PostrustAttestationOperations {
  return {
    runtimeIdentity: async () => ({ uid: currentUid(), gid: currentGid() }),
    systemdMainProcess: async () => ({
      ...ACTIVE_IDENTITY,
      activity,
      mainPid,
      loadedAt: null,
    }),
    processIdentity: async () => {
      throw new Error("process identity must not be read for a non-active unit");
    },
    health: async () => {
      throw new Error("health must not be probed for a non-active unit");
    },
  };
}

async function activeFixture(content = "db-pool = 10\n") {
  const directory = await tenantDirectory();
  const activated = await activatePostrustGeneration({
    tenantDirectory: directory,
    projectRef: PROJECT_REF,
    content,
    controlOwnerUid: currentUid(),
    runtimeGroupGid: currentGid(),
    setControlOwnership: async () => {},
  });
  const executable = await realpath(process.execPath);
  let loadedConfigPath = activated.layout.generationPath;
  let environmentNames: string[] = [];
  let postrustShape = false;
  const processIdentity = (): PostrustProcessIdentity => ({
    startId: "987654321",
    executable,
    commandLine: postrustShape ? [executable] : [executable, loadedConfigPath],
    environmentNames,
  });
  const operations: PostrustAttestationOperations = {
    runtimeIdentity: async () => ({ uid: currentUid(), gid: currentGid() }),
    systemdMainProcess: async () => ACTIVE_IDENTITY,
    processIdentity: async () => processIdentity(),
    health: async () => "healthy",
  };
  return {
    activated,
    directory,
    operations,
    setLoadedConfigPath(path: string) {
      loadedConfigPath = path;
    },
    setEnvironmentNames(names: string[]) {
      environmentNames = names;
    },
    setPostrustShape(value: boolean) {
      postrustShape = value;
    },
  };
}

function validateActiveGeneration(fixture: Awaited<ReturnType<typeof activeFixture>>) {
  return validatePostrustGenerationTarget(
    fixture.directory,
    PROJECT_REF,
    fixture.activated.layout.pointerTarget,
    fixture.activated.ownership,
  );
}

async function setFixtureMode(path: string, mode: number): Promise<void> {
  if ((mode & 0o7000) === 0) {
    await chmod(path, mode);
  } else {
    const octalMode = mode.toString(8);
    const modeChange = spawnSync("/bin/chmod", [octalMode, path]);
    if (modeChange.status !== 0) throw new Error(`Cannot set fixture mode ${octalMode}`);
  }
  expect((await lstat(path)).mode & 0o7777).toBe(mode);
}

describe("Postrust systemd identity parser", () => {
  test("parses a canonical active process identity", () => {
    expect(parsePostrustSystemdShow([
      "ActiveState=active",
      "MainPID=4172",
      `InvocationID=${"a".repeat(32)}`,
      "ExecMainStartTimestampMonotonic=123456789",
      "ExecMainStartTimestamp=2026-08-11T00:00:00.000Z",
    ].join("\n"))).toEqual(ACTIVE_IDENTITY);
  });

  test("rejects missing identities and inactive units with a live PID", () => {
    expect(() => parsePostrustSystemdShow("")).toThrow("Invalid systemd MainPID");
    expect(() => parsePostrustSystemdShow([
      "ActiveState=active",
      "MainPID=0",
      "InvocationID=",
      "ExecMainStartTimestampMonotonic=",
    ].join("\n"))).toThrow("Invalid active systemd process identity");
    expect(() => parsePostrustSystemdShow([
      "ActiveState=inactive",
      "MainPID=4172",
    ].join("\n"))).toThrow("Inactive systemd unit reported a main process");
  });
});

describe("Postrust runtime attestation", () => {
  test("rejects special permission bits on control files and directories", async () => {
    const fixture = await activeFixture();
    for (const specialBit of [0o4000, 0o2000, 0o1000]) {
      await setFixtureMode(fixture.activated.layout.generationPath, 0o440 | specialBit);
      await expect(validateActiveGeneration(fixture)).rejects.toThrow("unsafe metadata");
      await setFixtureMode(fixture.activated.layout.generationPath, 0o440);

      await setFixtureMode(fixture.activated.layout.generationDirectory, 0o750 | specialBit);
      await expect(validateActiveGeneration(fixture)).rejects.toThrow("unsafe metadata");
      await setFixtureMode(fixture.activated.layout.generationDirectory, 0o750);
    }
  });

  test("rejects a hard-linked control file", async () => {
    const fixture = await activeFixture();
    await link(
      fixture.activated.layout.generationPath,
      join(fixture.directory, "hard-linked-generation.conf"),
    );

    await expect(validateActiveGeneration(fixture)).rejects.toThrow("unsafe metadata");
  });

  test("does not replace a generation that changed before activation", async () => {
    const fixture = await activeFixture("db-pool = 10\n");
    const concurrent = await activatePostrustGeneration({
      tenantDirectory: fixture.directory,
      projectRef: PROJECT_REF,
      content: "db-pool = 20\n",
      controlOwnerUid: currentUid(),
      runtimeGroupGid: currentGid(),
      setControlOwnership: async () => {},
    });

    await expect(activatePostrustGeneration({
      tenantDirectory: fixture.directory,
      projectRef: PROJECT_REF,
      content: "db-pool = 30\n",
      expectedPreviousPointerTarget: fixture.activated.layout.pointerTarget,
      controlOwnerUid: currentUid(),
      runtimeGroupGid: currentGid(),
      setControlOwnership: async () => {},
    })).rejects.toThrow("changed before activation");

    expect(await readPostrustPointerTarget(
      concurrent.layout.pointerPath,
      PROJECT_REF,
      concurrent.ownership,
    )).toBe(concurrent.layout.pointerTarget);
  });

  test("attests an active process bound to the authoritative generation", async () => {
    const fixture = await activeFixture();
    const snapshot = await attestPostrustRuntime(
      request(fixture.directory, fixture.activated.revision),
      fixture.operations,
    );

    expect(snapshot).toEqual({
      desiredRevision: fixture.activated.revision,
      loadedRevision: fixture.activated.revision,
      attestationState: "loaded",
      matchesDesired: true,
      actual: "running",
      health: "healthy",
      loadedAt: ACTIVE_IDENTITY.loadedAt,
    });
  });

  test("attests the env-only Postrust launcher against the pointer generation", async () => {
    const fixture = await activeFixture();
    const loadedAt = new Date(Date.now() + 60_000).toISOString();
    fixture.operations.systemdMainProcess = async () => ({ ...ACTIVE_IDENTITY, loadedAt });
    fixture.setPostrustShape(true);
    fixture.setEnvironmentNames(["PGRST_COMPAT_MODE", "PGRST_DB_URI", "PGRST_SERVER_PORT"]);

    expect(await attestPostrustRuntime(
      request(fixture.directory, fixture.activated.revision),
      fixture.operations,
    )).toEqual({
      desiredRevision: fixture.activated.revision,
      loadedRevision: fixture.activated.revision,
      attestationState: "loaded",
      matchesDesired: true,
      actual: "running",
      health: "healthy",
      loadedAt,
    });
  });

  test("still treats PGRST_* as an override for a config-file process", async () => {
    const fixture = await activeFixture();
    fixture.setEnvironmentNames(["PGRST_COMPAT_MODE"]);

    expect(await attestPostrustRuntime(
      request(fixture.directory, fixture.activated.revision),
      fixture.operations,
    )).toMatchObject({
      desiredRevision: fixture.activated.revision,
      attestationState: "drifted",
      matchesDesired: null,
    });
  });

  test("reports an inactive PID-zero unit as stopped", async () => {
    const directory = await tenantDirectory();
    const desiredRevision = postrustConfigRevision(PROJECT_REF, "authority\n");

    expect(await attestPostrustRuntime(
      request(directory, desiredRevision),
      stoppedOperations("inactive"),
    )).toEqual({
      desiredRevision,
      loadedRevision: null,
      attestationState: "stopped",
      matchesDesired: null,
      actual: "stopped",
      health: "unknown",
      loadedAt: null,
    });
  });

  test("maps transitional and failed systemd states without probing a process", async () => {
    const directory = await tenantDirectory();
    const desiredRevision = postrustConfigRevision(PROJECT_REF, "authority\n");

    for (const activity of ["activating", "reloading", "deactivating"] as const) {
      const snapshot = await attestPostrustRuntime(
        request(directory, desiredRevision),
        stoppedOperations(activity),
      );
      expect(snapshot).toMatchObject({
        desiredRevision,
        attestationState: "unreachable",
        actual: "starting",
        health: "unknown",
      });
    }

    expect(await attestPostrustRuntime(
      request(directory, desiredRevision),
      stoppedOperations("failed"),
    )).toMatchObject({
      desiredRevision,
      attestationState: "unreachable",
      actual: "error",
      health: "unhealthy",
    });
  });

  test("keeps authority revision independent from pointer and loaded revisions", async () => {
    const fixture = await activeFixture("db-pool = 10\n");
    const pointerA = fixture.activated;
    const loadedB = await activatePostrustGeneration({
      tenantDirectory: fixture.directory,
      projectRef: PROJECT_REF,
      content: "db-pool = 20\n",
      controlOwnerUid: currentUid(),
      runtimeGroupGid: currentGid(),
      setControlOwnership: async () => {},
    });
    await replacePostrustPointer(
      loadedB.layout,
      pointerA.layout.pointerTarget,
      loadedB.ownership,
      async () => {},
    );
    fixture.setLoadedConfigPath(loadedB.layout.generationPath);
    const authorityRevision = postrustConfigRevision(PROJECT_REF, "db-pool = 30\n");

    expect(await attestPostrustRuntime(
      request(fixture.directory, authorityRevision),
      fixture.operations,
    )).toMatchObject({
      desiredRevision: authorityRevision,
      loadedRevision: loadedB.revision,
      attestationState: "stale",
      matchesDesired: false,
    });
  });

  test("retains authority desired revision for a pointerless legacy process", async () => {
    const fixture = await activeFixture();
    await rm(fixture.activated.layout.pointerPath);
    fixture.setLoadedConfigPath(join(fixture.directory, `${PROJECT_REF}.conf`));
    const authorityRevision = postrustConfigRevision(PROJECT_REF, "authority\n");

    expect(await attestPostrustRuntime(
      request(fixture.directory, authorityRevision),
      fixture.operations,
    )).toMatchObject({
      desiredRevision: authorityRevision,
      loadedRevision: null,
      attestationState: "unverified_legacy",
      matchesDesired: null,
    });
  });

  test("fails closed when systemd reports an impossible state", async () => {
    const directory = await tenantDirectory();
    const desiredRevision = postrustConfigRevision(PROJECT_REF, "authority\n");
    const operations = stoppedOperations("inactive");
    operations.systemdMainProcess = async () => parsePostrustSystemdShow([
      "ActiveState=inactive",
      "MainPID=4172",
    ].join("\n"));

    expect(await attestPostrustRuntime(
      request(directory, desiredRevision),
      operations,
    )).toMatchObject({
      desiredRevision,
      attestationState: "unreachable",
      actual: "error",
      health: "unknown",
    });
  });
});

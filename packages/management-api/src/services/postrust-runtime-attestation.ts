import { realpath } from "node:fs/promises";
import { join, relative, resolve } from "node:path";
import {
  readPostrustPointerTarget,
  validatePostrustGenerationTarget,
  type PostrustControlOwnership,
} from "./postrust-generation";
import {
  parseLinuxRuntimeId,
  parseSystemdMainPid,
  probePostrustProcessIdentity,
  type PostrustProcessIdentity,
  type PostrustRuntimeIdentity,
} from "./postrust-process-identity";
import { logger } from "../utils/logger";
import { probePostrustHealth } from "./postrust-health";

export type { PostrustProcessIdentity } from "./postrust-process-identity";

export type PostrustAttestationState =
  | "loaded"
  | "stale"
  | "drifted"
  | "unverified_legacy"
  | "stopped"
  | "unreachable";

export interface PostrustAttestation {
  desiredRevision: string | null;
  loadedRevision: string | null;
  attestationState: PostrustAttestationState;
  matchesDesired: boolean | null;
  actual: "running" | "stopped" | "starting" | "error";
  health: "healthy" | "unhealthy" | "unknown";
  loadedAt: string | null;
}

export type PostrustSystemdActivity =
  | "active"
  | "activating"
  | "reloading"
  | "deactivating"
  | "inactive"
  | "failed";

export interface SystemdProcessIdentity {
  activity: PostrustSystemdActivity;
  mainPid: number;
  invocationId: string;
  startMonotonic: string;
  loadedAt: string | null;
}

export interface PostrustAttestationOperations {
  systemdMainProcess(unit: string): Promise<SystemdProcessIdentity>;
  runtimeIdentity(projectRef: string): Promise<PostrustRuntimeIdentity>;
  processIdentity(pid: number, identity: PostrustRuntimeIdentity): Promise<PostrustProcessIdentity>;
  health(port: number): Promise<"healthy" | "unhealthy">;
}

export interface PostrustAttestationRequest {
  projectRef: string;
  desiredRevision: string | null;
  port: number;
  unit: string;
  tenantDirectory: string;
  postrustBinary: string;
  controlOwnerUid?: number;
}

type ValidatedGeneration = { path: string; revision: string; modifiedAtMs: number };
type ControlPointerObservation =
  | { kind: "valid"; target: string; generation: ValidatedGeneration }
  | { kind: "absent" | "invalid" };

const ID_PATH = "/usr/bin/id";

function systemdTimestamp(rawTimestamp: string): string | null {
  if (!rawTimestamp || rawTimestamp === "n/a") return null;
  const timestamp = Date.parse(rawTimestamp);
  return Number.isFinite(timestamp) ? new Date(timestamp).toISOString() : null;
}

export function parsePostrustSystemdShow(output: string): SystemdProcessIdentity {
  const properties = new Map(output.trim().split("\n").map((line) => {
    const separator = line.indexOf("=");
    return separator === -1 ? [line, ""] : [line.slice(0, separator), line.slice(separator + 1)];
  }));
  const rawPid = properties.get("MainPID") || "";
  let mainPid: number;
  try {
    mainPid = parseSystemdMainPid(rawPid);
  } catch {
    throw new Error("Invalid systemd MainPID");
  }
  const activity = properties.get("ActiveState") || "";
  if (!["active", "activating", "reloading", "deactivating", "inactive", "failed"].includes(activity)) {
    throw new Error("Invalid systemd ActiveState");
  }
  const invocationId = properties.get("InvocationID") || "";
  const startMonotonic = properties.get("ExecMainStartTimestampMonotonic") || "";
  if (activity === "active" && (
    mainPid <= 0
    || !/^[a-f0-9]{32}$/.test(invocationId)
    || !/^\d+$/.test(startMonotonic)
  )) {
    throw new Error("Invalid active systemd process identity");
  }
  if (activity === "inactive" && mainPid !== 0) {
    throw new Error("Inactive systemd unit reported a main process");
  }
  return {
    activity: activity as PostrustSystemdActivity,
    mainPid,
    invocationId,
    startMonotonic,
    loadedAt: systemdTimestamp(properties.get("ExecMainStartTimestamp") || ""),
  };
}

async function runCommand(command: string[]): Promise<string> {
  const child = Bun.spawn({ cmd: command, stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  if (exitCode !== 0) {
    throw new Error(stderr.trim() || `Command exited with code ${exitCode}`);
  }
  return stdout;
}

const defaultOperations: PostrustAttestationOperations = {
  async systemdMainProcess(unit) {
    return parsePostrustSystemdShow(await runCommand([
      "systemctl",
      "show",
      unit,
      "--property=ActiveState",
      "--property=MainPID",
      "--property=InvocationID",
      "--property=ExecMainStartTimestampMonotonic",
      "--property=ExecMainStartTimestamp",
    ]));
  },
  async runtimeIdentity(projectRef) {
    const runtimeUser = `supacloud-${projectRef}`;
    const [userId, groupId] = await Promise.all([
      runCommand([ID_PATH, "-u", runtimeUser]),
      runCommand([ID_PATH, "-g", runtimeUser]),
    ]);
    const uid = userId.trim();
    const gid = groupId.trim();
    try {
      return { uid: parseLinuxRuntimeId(uid), gid: parseLinuxRuntimeId(gid) };
    } catch {
      throw new Error("Invalid tenant runtime identity");
    }
  },
  processIdentity(pid, identity) {
    return probePostrustProcessIdentity(pid, identity);
  },
  async health(port) {
    // The same readiness probe the reconcile sweep reads: a tenant whose pool
    // cannot hand a connection out is unhealthy here too, so an activation
    // that finds the process already running still restarts it.
    const probe = await probePostrustHealth(port);
    return probe.healthy ? "healthy" : "unhealthy";
  },
};

async function loadedGeneration(
  configPath: string,
  request: PostrustAttestationRequest,
  ownership: PostrustControlOwnership,
): Promise<ValidatedGeneration | null> {
  const tenantDirectory = resolve(request.tenantDirectory);
  const absoluteConfigPath = resolve(configPath);
  const pointerTarget = relative(tenantDirectory, absoluteConfigPath);
  if (pointerTarget.startsWith("..") || resolve(tenantDirectory, pointerTarget) !== absoluteConfigPath) {
    return null;
  }
  try {
    return await validatePostrustGenerationTarget(
      tenantDirectory,
      request.projectRef,
      pointerTarget,
      ownership,
    );
  } catch {
    return null;
  }
}

function sameProcess(
  beforeSystemd: SystemdProcessIdentity,
  afterSystemd: SystemdProcessIdentity,
  beforeProcess: PostrustProcessIdentity,
  afterProcess: PostrustProcessIdentity,
): boolean {
  return beforeSystemd.activity === "active" && afterSystemd.activity === "active"
    && beforeSystemd.mainPid === afterSystemd.mainPid
    && beforeSystemd.invocationId === afterSystemd.invocationId
    && beforeSystemd.startMonotonic === afterSystemd.startMonotonic
    && beforeProcess.startId === afterProcess.startId
    && beforeProcess.executable === afterProcess.executable
    && JSON.stringify(beforeProcess.commandLine) === JSON.stringify(afterProcess.commandLine)
    && JSON.stringify(beforeProcess.environmentNames) === JSON.stringify(afterProcess.environmentNames);
}

function actualState(health: "healthy" | "unhealthy" | "unknown"): "running" | "error" {
  return health === "healthy" ? "running" : "error";
}

type FailureAttestationDetails = {
  loadedAt?: string | null;
  loadedRevision?: string | null;
  matchesDesired?: boolean | null;
  actual?: PostrustAttestation["actual"];
};

function failureAttestation(
  desiredRevision: string | null,
  state: "drifted" | "unverified_legacy" | "unreachable",
  health: "healthy" | "unhealthy" | "unknown",
  details: FailureAttestationDetails = {},
): PostrustAttestation {
  return {
    desiredRevision,
    loadedRevision: details.loadedRevision ?? null,
    attestationState: state,
    matchesDesired: details.matchesDesired ?? null,
    actual: details.actual ?? actualState(health),
    health,
    loadedAt: details.loadedAt ?? null,
  };
}

async function controlPointerObservation(
  request: PostrustAttestationRequest,
  ownership: PostrustControlOwnership,
): Promise<ControlPointerObservation> {
  try {
    const pointerTarget = await readPostrustPointerTarget(
      join(request.tenantDirectory, `${request.projectRef}_postrust.current`),
      request.projectRef,
      ownership,
    );
    if (!pointerTarget) return { kind: "absent" };
    return {
      kind: "valid",
      target: pointerTarget,
      generation: await validatePostrustGenerationTarget(
        request.tenantDirectory,
        request.projectRef,
        pointerTarget,
        ownership,
      ),
    };
  } catch {
    return { kind: "invalid" };
  }
}

function pointerRevision(observation: ControlPointerObservation): string | null {
  return observation.kind === "valid" ? observation.generation.revision : null;
}

function stableControlPointer(
  before: ControlPointerObservation,
  after: ControlPointerObservation,
): boolean {
  if (before.kind === "absent" || after.kind === "absent") {
    return before.kind === "absent" && after.kind === "absent";
  }
  if (before.kind !== "valid" || after.kind !== "valid") return false;
  return before.target === after.target
    && before.generation.path === after.generation.path
    && before.generation.revision === after.generation.revision;
}

function loadedMatchesDesired(
  desiredRevision: string | null,
  loadedRevision: string | null,
): boolean | null {
  return desiredRevision && loadedRevision ? desiredRevision === loadedRevision : null;
}

function legacyCommandLine(request: PostrustAttestationRequest, commandLine: string[]): boolean {
  return commandLine.includes(join(request.tenantDirectory, `${request.projectRef}.conf`));
}

function managedConfigArgument(commandLine: string[]): string | null {
  const configArguments = commandLine.filter((argument) => argument.endsWith(".conf"));
  const configArgument = configArguments[0];
  return configArguments.length === 1 && configArgument !== undefined && commandLine[1] === configArgument
    ? configArgument
    : null;
}

function isPostrustLauncherProcess(
  identity: PostrustProcessIdentity,
  expectedExecutable: string,
): boolean {
  // The Postrust launcher maps the validated generation into PGRST_* variables
  // and execs the binary without a config-file argument. That is the supported
  // startup shape, not an ad-hoc environment override. The Haskell-compatible
  // launcher keeps its config path as argv[1], so it still fails this shape.
  return identity.executable === expectedExecutable
    && identity.commandLine.length === 1
    && identity.commandLine[0] === expectedExecutable
    && identity.environmentNames.includes("PGRST_COMPAT_MODE");
}

function hasPostrustEnvironmentOverride(
  identity: PostrustProcessIdentity,
  expectedExecutable: string,
): boolean {
  if (!identity.environmentNames.some((name) => name.startsWith("PGRST_"))) return false;
  return !isPostrustLauncherProcess(identity, expectedExecutable);
}

function nonActiveAttestation(
  request: PostrustAttestationRequest,
  pointer: ControlPointerObservation,
  systemd: SystemdProcessIdentity,
): PostrustAttestation | null {
  if (systemd.activity === "active") return null;
  if (systemd.activity === "inactive") {
    return {
      desiredRevision: request.desiredRevision,
      loadedRevision: null,
      attestationState: pointer.kind === "invalid" ? "drifted" : "stopped",
      matchesDesired: null,
      actual: "stopped",
      health: "unknown",
      loadedAt: null,
    };
  }
  const failed = systemd.activity === "failed";
  return failureAttestation(
    request.desiredRevision,
    "unreachable",
    failed ? "unhealthy" : "unknown",
    { actual: failed ? "error" : "starting" },
  );
}

type ActiveRuntimeObservation = {
  request: PostrustAttestationRequest;
  pointerBefore: ControlPointerObservation;
  pointerAfter: ControlPointerObservation;
  systemdBefore: SystemdProcessIdentity;
  systemdAfter: SystemdProcessIdentity;
  beforeProcess: PostrustProcessIdentity;
  afterProcess: PostrustProcessIdentity;
  expectedExecutable: string;
  health: "healthy" | "unhealthy";
  loaded: ValidatedGeneration | null;
};

function changedUnitAttestation(
  request: PostrustAttestationRequest,
  systemd: SystemdProcessIdentity,
  health: "healthy" | "unhealthy",
): PostrustAttestation | null {
  if (systemd.activity === "active" && systemd.mainPid > 0) return null;
  const failed = systemd.activity === "failed";
  const actual = failed ? "error" : (systemd.activity === "inactive" ? "stopped" : "starting");
  return failureAttestation(
    request.desiredRevision,
    "unreachable",
    failed ? "unhealthy" : health,
    { actual },
  );
}

function bindingFailure(
  observation: ActiveRuntimeObservation,
  loadedRevision: string | null,
  matchesDesired: boolean | null,
): PostrustAttestation | null {
  const { request, pointerBefore, pointerAfter, systemdAfter, beforeProcess } = observation;
  const details = { loadedAt: systemdAfter.loadedAt, loadedRevision, matchesDesired };
  if (!stableControlPointer(pointerBefore, pointerAfter)) {
    return failureAttestation(request.desiredRevision, "drifted", observation.health, details);
  }
  if (beforeProcess.executable !== observation.expectedExecutable
    || hasPostrustEnvironmentOverride(beforeProcess, observation.expectedExecutable)) {
    return failureAttestation(request.desiredRevision, "drifted", observation.health, {
      loadedAt: systemdAfter.loadedAt,
    });
  }
  if (legacyCommandLine(request, beforeProcess.commandLine)) {
    return failureAttestation(request.desiredRevision, "unverified_legacy", observation.health, {
      loadedAt: systemdAfter.loadedAt,
    });
  }
  return pointerAfter.kind !== "valid" || !observation.loaded
    ? failureAttestation(request.desiredRevision, "drifted", observation.health, details)
    : null;
}

function generationAttestation(
  observation: ActiveRuntimeObservation,
): PostrustAttestation {
  const loadedRevision = observation.loaded?.revision || null;
  const matchesDesired = loadedMatchesDesired(observation.request.desiredRevision, loadedRevision);
  const failure = bindingFailure(observation, loadedRevision, matchesDesired);
  if (failure) return failure;
  const loaded = observation.loaded!;
  if (!observation.request.desiredRevision) {
    return failureAttestation(null, "unreachable", observation.health, {
      loadedAt: observation.systemdAfter.loadedAt,
      loadedRevision: loaded.revision,
    });
  }
  if (pointerRevision(observation.pointerAfter) !== loaded.revision && matchesDesired === true) {
    return failureAttestation(observation.request.desiredRevision, "drifted", observation.health, {
      loadedAt: observation.systemdAfter.loadedAt,
      loadedRevision: loaded.revision,
      matchesDesired: true,
    });
  }
  return {
    desiredRevision: observation.request.desiredRevision,
    loadedRevision: loaded.revision,
    attestationState: matchesDesired ? "loaded" : "stale",
    matchesDesired,
    actual: actualState(observation.health),
    health: observation.health,
    loadedAt: observation.systemdAfter.loadedAt,
  };
}

async function attestActivePostrustRuntime(
  request: PostrustAttestationRequest,
  operations: PostrustAttestationOperations,
  ownership: PostrustControlOwnership,
  runtimeIdentity: PostrustRuntimeIdentity,
  pointerBefore: ControlPointerObservation,
  systemdBefore: SystemdProcessIdentity,
): Promise<PostrustAttestation> {
  let phase = "process-before";
  let systemdAfter: SystemdProcessIdentity | null = null;
  let beforeProcess: PostrustProcessIdentity | null = null;
  let afterProcess: PostrustProcessIdentity | null = null;
  let health: "healthy" | "unhealthy" | "unknown" = "unknown";
  let loadedRevision: string | null = null;
  try {
    beforeProcess = await operations.processIdentity(systemdBefore.mainPid, runtimeIdentity);
    phase = "executable";
    const expectedExecutable = await realpath(request.postrustBinary);
    phase = "health";
    health = await operations.health(request.port);
    phase = "pointer-after";
    const pointerAfter = await controlPointerObservation(request, ownership);
    phase = "config";
    const configArgument = managedConfigArgument(beforeProcess.commandLine);
    let loaded = configArgument
      ? await loadedGeneration(configArgument, request, ownership)
      : null;
    loadedRevision = loaded?.revision ?? null;
    phase = "systemd-after";
    systemdAfter = await operations.systemdMainProcess(request.unit);
    const changedUnit = changedUnitAttestation(request, systemdAfter, health);
    if (changedUnit) return changedUnit;
    if (!loaded && !configArgument && isPostrustLauncherProcess(beforeProcess, expectedExecutable)
      && pointerAfter.kind === "valid" && systemdAfter.loadedAt) {
      // Postrust does not take the generation path as an argument. Accept the
      // pointer only when the generation existed before this process started.
      const startedAt = Date.parse(systemdAfter.loadedAt);
      if (Number.isFinite(startedAt) && pointerAfter.generation.modifiedAtMs <= startedAt + 1_000) {
        loaded = pointerAfter.generation;
        loadedRevision = loaded.revision;
      }
    }
    phase = "process-after";
    afterProcess = await operations.processIdentity(systemdAfter.mainPid, runtimeIdentity);
    phase = "compare";
    if (!sameProcess(systemdBefore, systemdAfter, beforeProcess, afterProcess)) {
      return failureAttestation(request.desiredRevision, "unreachable", health);
    }
    phase = "generation";
    return generationAttestation({
      request,
      pointerBefore,
      pointerAfter,
      systemdBefore,
      systemdAfter,
      beforeProcess,
      afterProcess,
      expectedExecutable,
      health,
      loaded,
    });
  } catch (error: unknown) {
    logger.warn("[Postrust] Runtime attestation failed", {
      projectRef: request.projectRef,
      unit: request.unit,
      phase,
      desiredRevision: request.desiredRevision,
      loadedRevision,
      systemdBefore: {
        activity: systemdBefore.activity,
        mainPid: systemdBefore.mainPid,
        invocationId: systemdBefore.invocationId,
        startMonotonic: systemdBefore.startMonotonic,
      },
      systemdAfter: systemdAfter
        ? {
          activity: systemdAfter.activity,
          mainPid: systemdAfter.mainPid,
          invocationId: systemdAfter.invocationId,
          startMonotonic: systemdAfter.startMonotonic,
        }
        : null,
      beforeProcess: beforeProcess
        ? {
          executable: beforeProcess.executable,
          commandLine: beforeProcess.commandLine,
          environmentNames: beforeProcess.environmentNames,
          startId: beforeProcess.startId,
        }
        : null,
      afterProcess: afterProcess
        ? {
          executable: afterProcess.executable,
          commandLine: afterProcess.commandLine,
          environmentNames: afterProcess.environmentNames,
          startId: afterProcess.startId,
        }
        : null,
      health,
      error: error instanceof Error ? error.message : String(error),
    });
    return failureAttestation(request.desiredRevision, "unreachable", "unknown");
  }
}

export async function attestPostrustRuntime(
  request: PostrustAttestationRequest,
  operations: PostrustAttestationOperations = defaultOperations,
): Promise<PostrustAttestation> {
  let ownership: PostrustControlOwnership;
  let runtimeIdentity: PostrustRuntimeIdentity;
  try {
    runtimeIdentity = await operations.runtimeIdentity(request.projectRef);
    ownership = {
      controlOwnerUid: request.controlOwnerUid ?? 0,
      runtimeGroupGid: runtimeIdentity.gid,
    };
  } catch {
    return failureAttestation(request.desiredRevision, "unreachable", "unknown");
  }

  const pointerBefore = await controlPointerObservation(request, ownership);
  let systemdBefore: SystemdProcessIdentity;
  try {
    systemdBefore = await operations.systemdMainProcess(request.unit);
  } catch {
    return failureAttestation(request.desiredRevision, "unreachable", "unknown");
  }
  const nonActive = nonActiveAttestation(request, pointerBefore, systemdBefore);
  return nonActive ?? attestActivePostrustRuntime(
    request,
    operations,
    ownership,
    runtimeIdentity,
    pointerBefore,
    systemdBefore,
  );
}

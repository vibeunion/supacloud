import { createHash } from "node:crypto";
import postrustLauncherSource from "../../../scripts/lib/postrust_launcher.sh" with { type: "text" };
import {
  activatePreparedEmbeddedPrivilegedHelper,
  cleanupEmbeddedPrivilegedHelperBackup,
  prepareEmbeddedPrivilegedHelperActivation,
  readOptionalPrivilegedHelperIdentity,
  restoreEmbeddedPrivilegedHelper,
  stageEmbeddedPrivilegedHelper,
  verifyInstalledEmbeddedPrivilegedHelper,
  type EmbeddedPrivilegedHelperActivationOperations,
  type EmbeddedPrivilegedHelperActivationState,
  type PreparedEmbeddedPrivilegedHelperActivation,
  type PrivilegedHelperIdentity,
  type PrivilegedHelperOwner,
  type StagedPrivilegedHelper,
} from "./embedded-privileged-helper";

export const POSTRUST_LAUNCHER_TARGET = "/usr/local/libexec/supacloud/postrust-launcher";
export const EMBEDDED_POSTRUST_LAUNCHER_SOURCE = postrustLauncherSource;
export const EMBEDDED_POSTRUST_LAUNCHER_SHA256 = createHash("sha256")
  .update(Buffer.from(postrustLauncherSource, "utf8"))
  .digest("hex");

const POSTRUST_LAUNCHER = {
  label: "Postrust launcher",
  source: EMBEDDED_POSTRUST_LAUNCHER_SOURCE,
  sha256: EMBEDDED_POSTRUST_LAUNCHER_SHA256,
  stagedLabel: "Staged Postrust launcher",
  targetPath: POSTRUST_LAUNCHER_TARGET,
} as const;

export type PostrustLauncherActivationState = EmbeddedPrivilegedHelperActivationState;
export type PostrustLauncherPreflight = PrivilegedHelperIdentity | null;
export type PreparedPostrustLauncherActivation = PreparedEmbeddedPrivilegedHelperActivation;
export type PostrustLauncherActivationOperations = EmbeddedPrivilegedHelperActivationOperations;

export function readPostrustLauncherPreflight(
  targetPath = POSTRUST_LAUNCHER_TARGET,
  owner: PrivilegedHelperOwner = { uid: 0, gid: 0 },
): PostrustLauncherPreflight {
  return readOptionalPrivilegedHelperIdentity(targetPath, owner, 0o755, POSTRUST_LAUNCHER.label);
}

export function stageEmbeddedPostrustLauncher(
  targetPath = POSTRUST_LAUNCHER_TARGET,
  runId?: string,
  owner?: PrivilegedHelperOwner,
): StagedPrivilegedHelper {
  return stageEmbeddedPrivilegedHelper(POSTRUST_LAUNCHER, targetPath, runId, owner);
}

export function preparePostrustLauncherActivation(request: {
  staged: StagedPrivilegedHelper;
  targetPath?: string;
  runId?: string;
  owner?: PrivilegedHelperOwner;
  expectedPrevious: PostrustLauncherPreflight;
}): PreparedPostrustLauncherActivation {
  return prepareEmbeddedPrivilegedHelperActivation({
    helper: POSTRUST_LAUNCHER,
    staged: request.staged,
    ...(request.targetPath === undefined ? {} : { targetPath: request.targetPath }),
    ...(request.runId === undefined ? {} : { runId: request.runId }),
    ...(request.owner === undefined ? {} : { owner: request.owner }),
    expectedPrevious: request.expectedPrevious,
  });
}

export function activatePreparedPostrustLauncher(
  prepared: PreparedPostrustLauncherActivation,
  operations?: PostrustLauncherActivationOperations,
): PostrustLauncherActivationState {
  return activatePreparedEmbeddedPrivilegedHelper(prepared, operations);
}

export function verifyInstalledPostrustLauncher(
  targetPath = POSTRUST_LAUNCHER_TARGET,
  owner: PrivilegedHelperOwner = { uid: 0, gid: 0 },
): PrivilegedHelperIdentity {
  return verifyInstalledEmbeddedPrivilegedHelper(targetPath, owner, POSTRUST_LAUNCHER);
}

export function restorePostrustLauncher(
  state: PostrustLauncherActivationState,
  owner: PrivilegedHelperOwner = { uid: 0, gid: 0 },
): void {
  restoreEmbeddedPrivilegedHelper(state, owner, POSTRUST_LAUNCHER);
}

export function cleanupPostrustLauncherBackup(
  state: PostrustLauncherActivationState,
  owner: PrivilegedHelperOwner = {
    uid: state.previous?.uid ?? state.activatedIdentity.uid,
    gid: state.previous?.gid ?? state.activatedIdentity.gid,
  },
): void {
  cleanupEmbeddedPrivilegedHelperBackup(state, owner, POSTRUST_LAUNCHER);
}

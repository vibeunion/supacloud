import { shellService } from "./shell.service";

export type BranchCloneStrategy = "auto" | "pg_dump" | "zfs_clone" | "juicefs_clone";
export type EffectiveBranchCloneStrategy = "pg_dump" | "zfs_clone" | "juicefs_clone";

export interface BranchCloneCapabilities {
  pg_dump: boolean;
  schema_only: boolean;
  full_clone: boolean;
  zfs_clone_supported: boolean;
  juicefs_clone_supported: boolean;
  active_default_strategy: EffectiveBranchCloneStrategy;
  probed_at: string;
  note: string;
}

export interface CowCloneArtifact {
  backend: "zfs_clone" | "juicefs_clone";
  parent_ref: string;
  dataset?: string;
  snapshot?: string;
  mountpoint?: string;
  path?: string;
}

export class BranchCloneStrategyUnavailableError extends Error {
  constructor(strategy: string) {
    super(`Requested branch clone strategy '${strategy}' is not available on this host`);
    this.name = "BranchCloneStrategyUnavailableError";
  }
}

type CloneExecutor = (
  args: string[],
  timeoutMs?: number,
) => Promise<{ success: boolean; output: string; error?: string }>;

const defaultExecutor: CloneExecutor = (args, timeoutMs = 60_000) =>
  shellService.execute("cow_branch_manager.sh", args, timeoutMs);

let activeExecutor: CloneExecutor = defaultExecutor;
let cachedProbe: { expiresAt: number; capabilities: BranchCloneCapabilities } | null = null;

export function setBranchCloneExecutorForTests(executor?: CloneExecutor | null): void {
  activeExecutor = executor ?? defaultExecutor;
  cachedProbe = null;
}

function buildCapabilityNote(zfsSupported: boolean, juicefsSupported: boolean): string {
  if (zfsSupported || juicefsSupported) {
    const active = [
      zfsSupported ? "zfs_clone" : null,
      juicefsSupported ? "juicefs_clone" : null,
    ].filter(Boolean).join(", ");
    return `Host CoW backend ready (${active}); portable pg_dump/psql handles PostgreSQL catalog cloning.`;
  }
  return "CoW clones (zfs_clone / juicefs_clone) require Linux host ZFS/JuiceFS configuration; portable pg_dump/psql executes by default.";
}

function defaultCapabilities(): BranchCloneCapabilities {
  return {
    pg_dump: true,
    schema_only: true,
    full_clone: true,
    zfs_clone_supported: false,
    juicefs_clone_supported: false,
    active_default_strategy: "pg_dump",
    probed_at: new Date().toISOString(),
    note: buildCapabilityNote(false, false),
  };
}

export function getCachedBranchCloneCapabilities(): BranchCloneCapabilities {
  return cachedProbe?.capabilities ?? defaultCapabilities();
}

export async function probeBranchCloneCapabilities(
  options: { forceRefresh?: boolean } = {},
): Promise<BranchCloneCapabilities> {
  const now = Date.now();
  if (!options.forceRefresh && cachedProbe && now < cachedProbe.expiresAt) {
    return cachedProbe.capabilities;
  }

  let zfsSupported = false;
  let juicefsSupported = false;
  try {
    const result = await activeExecutor(["probe"], 5_000);
    if (result.success && result.output.trim()) {
      const parsed = JSON.parse(result.output.trim()) as {
        zfs_clone_supported?: unknown;
        juicefs_clone_supported?: unknown;
      };
      zfsSupported = parsed.zfs_clone_supported === true;
      juicefsSupported = parsed.juicefs_clone_supported === true;
    }
  } catch {
    // Fallback to portable pg_dump when host probe cannot run.
  }

  const activeDefault: EffectiveBranchCloneStrategy = zfsSupported
    ? "zfs_clone"
    : juicefsSupported
      ? "juicefs_clone"
      : "pg_dump";

  const capabilities: BranchCloneCapabilities = {
    pg_dump: true,
    schema_only: true,
    full_clone: true,
    zfs_clone_supported: zfsSupported,
    juicefs_clone_supported: juicefsSupported,
    active_default_strategy: activeDefault,
    probed_at: new Date(now).toISOString(),
    note: buildCapabilityNote(zfsSupported, juicefsSupported),
  };

  cachedProbe = {
    expiresAt: now + 30_000,
    capabilities,
  };
  return capabilities;
}

export function resolveEffectiveBranchCloneStrategy(
  requested: BranchCloneStrategy,
  dataMode: "schema_only" | "full_clone",
  capabilities: BranchCloneCapabilities,
): EffectiveBranchCloneStrategy {
  if (dataMode === "schema_only" || requested === "pg_dump") {
    return "pg_dump";
  }
  if (requested === "auto") {
    if (capabilities.zfs_clone_supported) return "zfs_clone";
    if (capabilities.juicefs_clone_supported) return "juicefs_clone";
    return "pg_dump";
  }
  if (requested === "zfs_clone") {
    if (!capabilities.zfs_clone_supported) throw new BranchCloneStrategyUnavailableError("zfs_clone");
    return "zfs_clone";
  }
  if (!capabilities.juicefs_clone_supported) throw new BranchCloneStrategyUnavailableError("juicefs_clone");
  return "juicefs_clone";
}

export async function executeCowStorageClone(
  strategy: "zfs_clone" | "juicefs_clone",
  parentRef: string,
  branchRef: string,
): Promise<CowCloneArtifact> {
  const res = await activeExecutor([strategy, parentRef, branchRef], 120_000);
  if (!res.success) {
    throw new Error(res.error || `CoW branch clone (${strategy}) failed`);
  }
  let parsed: Record<string, unknown> = {};
  try {
    parsed = res.output.trim() ? JSON.parse(res.output.trim()) as Record<string, unknown> : {};
  } catch {
    parsed = {};
  }
  return {
    backend: strategy,
    parent_ref: parentRef,
    ...(typeof parsed["dataset"] === "string" ? { dataset: parsed["dataset"] } : {}),
    ...(typeof parsed["snapshot"] === "string" ? { snapshot: parsed["snapshot"] } : {}),
    ...(typeof parsed["mountpoint"] === "string" ? { mountpoint: parsed["mountpoint"] } : {}),
    ...(typeof parsed["path"] === "string" ? { path: parsed["path"] } : {}),
  };
}

export async function cleanupCowStorageClone(
  artifact: unknown,
  branchRef: string,
): Promise<void> {
  if (!artifact || typeof artifact !== "object" || Array.isArray(artifact)) return;
  const record = artifact as Record<string, unknown>;
  if (record["backend"] === "zfs_clone") {
    const parentRef = typeof record["parent_ref"] === "string" ? record["parent_ref"] : "";
    await activeExecutor(parentRef ? ["zfs_destroy", branchRef, parentRef] : ["zfs_destroy", branchRef], 30_000);
    return;
  }
  if (record["backend"] === "juicefs_clone") {
    await activeExecutor(["juicefs_destroy", branchRef], 30_000);
  }
}

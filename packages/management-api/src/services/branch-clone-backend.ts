import { shellService } from "./shell.service";

export type BranchCloneStrategy = "auto" | "pg_dump" | "zfs_clone" | "juicefs_clone" | "pg18_file_copy";
export type EffectiveBranchCloneStrategy = "pg_dump" | "zfs_clone" | "juicefs_clone" | "pg18_file_copy";

export interface BranchCloneCapabilities {
  pg_dump: boolean;
  schema_only: boolean;
  full_clone: boolean;
  zfs_clone_supported: boolean;
  juicefs_clone_supported: boolean;
  pg18_file_copy_supported: boolean;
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
let activePgVersionProbe: (() => Promise<number | null>) | null = null;
let cachedProbe: { expiresAt: number; capabilities: BranchCloneCapabilities } | null = null;

export function setBranchCloneExecutorForTests(executor?: CloneExecutor | null): void {
  activeExecutor = executor ?? defaultExecutor;
  if (!executor) activePgVersionProbe = null;
  cachedProbe = null;
}

export function setPgVersionProbeForTests(probe?: (() => Promise<number | null>) | null): void {
  activePgVersionProbe = probe ?? null;
  cachedProbe = null;
}

async function defaultPgVersionProbe(): Promise<number | null> {
  if (activeExecutor !== defaultExecutor) {
    // Avoid hitting live DB during isolated shell executor unit tests unless explicitly probed.
    return null;
  }
  try {
    const { sql } = await import("../db");
    const rows = (await sql.unsafe("SHOW server_version_num")) as unknown as Array<{ server_version_num?: string | number }>;
    const num = Number(rows[0]?.server_version_num ?? 0);
    return Number.isFinite(num) && num > 0 ? num : null;
  } catch {
    return null;
  }
}

function buildCapabilityNote(zfsSupported: boolean, juicefsSupported: boolean, pg18FileCopySupported: boolean): string {
  if (zfsSupported || juicefsSupported || pg18FileCopySupported) {
    const active = [
      zfsSupported ? "zfs_clone" : null,
      juicefsSupported ? "juicefs_clone" : null,
      pg18FileCopySupported ? "pg18_file_copy" : null,
    ].filter(Boolean).join(", ");
    return `Host fast-clone backend ready (${active}); portable pg_dump/psql handles fallback cloning.`;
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
    pg18_file_copy_supported: false,
    active_default_strategy: "pg_dump",
    probed_at: new Date().toISOString(),
    note: buildCapabilityNote(false, false, false),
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

  const versionNum = await (activePgVersionProbe ?? defaultPgVersionProbe)();
  const pg18FileCopySupported = versionNum !== null && versionNum >= 150_000;

  const activeDefault: EffectiveBranchCloneStrategy = zfsSupported
    ? "zfs_clone"
    : juicefsSupported
      ? "juicefs_clone"
      : pg18FileCopySupported
        ? "pg18_file_copy"
        : "pg_dump";

  const capabilities: BranchCloneCapabilities = {
    pg_dump: true,
    schema_only: true,
    full_clone: true,
    zfs_clone_supported: zfsSupported,
    juicefs_clone_supported: juicefsSupported,
    pg18_file_copy_supported: pg18FileCopySupported,
    active_default_strategy: activeDefault,
    probed_at: new Date(now).toISOString(),
    note: buildCapabilityNote(zfsSupported, juicefsSupported, pg18FileCopySupported),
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
    if (capabilities.pg18_file_copy_supported) return "pg18_file_copy";
    return "pg_dump";
  }
  if (requested === "zfs_clone") {
    if (!capabilities.zfs_clone_supported) throw new BranchCloneStrategyUnavailableError("zfs_clone");
    return "zfs_clone";
  }
  if (requested === "pg18_file_copy") {
    if (!capabilities.pg18_file_copy_supported) throw new BranchCloneStrategyUnavailableError("pg18_file_copy");
    return "pg18_file_copy";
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

function quotePgIdent(identifier: string): string {
  if (!/^[A-Za-z_][A-Za-z0-9_$-]{0,62}$/.test(identifier)) {
    throw new TypeError(`Invalid PostgreSQL identifier for FILE_COPY: ${identifier}`);
  }
  return `"${identifier.replaceAll('"', '""')}"`;
}

/**
 * Deterministic PostgreSQL identifier (<= 63 bytes) for a project's quiesced
 * snapshot template database (`<parentDb>__tpl`), enabling PG18 `FILE_COPY`
 * branching even while the primary database serves live traffic.
 */
export function snapshotTemplateDbName(parentDbName: string): string {
  const suffix = "__tpl";
  const prefix = parentDbName.slice(0, 63 - suffix.length);
  const name = `${prefix}${suffix}`;
  quotePgIdent(name);
  return name;
}

export async function attemptPg18FileCopyClone(input: {
  sourceDb: string;
  targetDb: string;
  ownerRole: string;
  snapshotTemplateDb?: string | null;
  countTemplateActiveSessions?: () => Promise<number>;
  countActiveSessions: () => Promise<number>;
  executeCreateFromTemplate: (statement: string) => Promise<void>;
  fallbackClone: () => Promise<void>;
}): Promise<{ usedFileCopy: boolean; sourceUsed?: "source_db" | "snapshot_template"; fallbackReason?: string }> {
  const runCreate = async (templateDb: string): Promise<{ ok: true } | { ok: false; reason: string }> => {
    const sqlStmt = `CREATE DATABASE ${quotePgIdent(input.targetDb)} TEMPLATE ${quotePgIdent(templateDb)} OWNER ${quotePgIdent(input.ownerRole)} STRATEGY = FILE_COPY`;
    try {
      await input.executeCreateFromTemplate(sqlStmt);
      return { ok: true };
    } catch (error) {
      const record = error && typeof error === "object" ? (error as { code?: unknown }) : {};
      const msg = error instanceof Error ? error.message : String(error);
      const isBusy = record.code === "55006" || /being accessed by other users|object_in_use/i.test(msg);
      if (!isBusy) {
        throw error;
      }
      return { ok: false, reason: "pg_55006_source_in_use" };
    }
  };

  const activeSessions = await input.countActiveSessions();
  if (activeSessions === 0) {
    const res = await runCreate(input.sourceDb);
    if (res.ok) {
      return { usedFileCopy: true };
    }
    await input.fallbackClone();
    return {
      usedFileCopy: false,
      fallbackReason: res.reason,
    };
  }

  if (input.snapshotTemplateDb) {
    const templateSessions = input.countTemplateActiveSessions
      ? await input.countTemplateActiveSessions()
      : 0;
    if (templateSessions === 0) {
      try {
        const res = await runCreate(input.snapshotTemplateDb);
        if (res.ok) {
          return { usedFileCopy: true, sourceUsed: "snapshot_template" };
        }
        await input.fallbackClone();
        return {
          usedFileCopy: false,
          fallbackReason: `snapshot_template_file_copy_failed:${res.reason}`,
        };
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        await input.fallbackClone();
        return {
          usedFileCopy: false,
          fallbackReason: `snapshot_template_file_copy_failed:${msg}`,
        };
      }
    }
  }

  await input.fallbackClone();
  return {
    usedFileCopy: false,
    fallbackReason: `source_db_has_active_sessions:${activeSessions}`,
  };
}

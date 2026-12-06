import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { getPgBackRestStanza, isPitrEnabled } from "./backup.service";

export interface PitrBranchTarget {
  readonly target_time?: string;
  readonly target_lsn?: string;
  readonly target_name?: string;
}

export interface PitrBranchPlan {
  readonly parent_ref: string;
  readonly parent_db: string;
  readonly branch_name: string;
  readonly target_type: "time" | "lsn" | "name";
  readonly target_value: string;
  readonly pitr_enabled_on_host: boolean;
  readonly stanza: string;
  readonly staging_pgdata_dir: string;
  readonly restore_command: readonly string[];
  readonly dry_run: boolean;
  readonly note: string;
}

export class PitrBranchValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PitrBranchValidationError";
  }
}

export class PitrBranchUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PitrBranchUnavailableError";
  }
}

const LSN_PATTERN = /^[0-9A-Fa-f]{1,8}\/[0-9A-Fa-f]{1,8}$/;
const RESTORE_POINT_PATTERN = /^[A-Za-z0-9_.-]{1,64}$/;
const DB_NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_$-]{0,62}$/;
const BRANCH_NAME_PATTERN = /^[a-zA-Z0-9._-]{1,80}$/;

/**
 * Builds an isolated, non-destructive `pgbackrest` Point-in-Time Recovery restore
 * plan targeting an ephemeral branch staging directory (never mutating primary PGDATA).
 */
export function planPitrBranchRecovery(input: {
  readonly parentRef: string;
  readonly parentDb: string;
  readonly branchName: string;
  readonly target: PitrBranchTarget;
  readonly stagingBaseDir?: string;
  readonly dryRun?: boolean;
  readonly env?: Record<string, string | undefined>;
}): PitrBranchPlan {
  if (!DB_NAME_PATTERN.test(input.parentDb)) {
    throw new PitrBranchValidationError("Invalid parent PostgreSQL database identifier");
  }
  if (!BRANCH_NAME_PATTERN.test(input.parentRef) || input.parentRef.includes("..")) {
    throw new PitrBranchValidationError("Invalid parent project reference for PITR branch");
  }
  if (!BRANCH_NAME_PATTERN.test(input.branchName) || input.branchName.includes("..")) {
    throw new PitrBranchValidationError("Invalid branch name for PITR branch");
  }

  const timeVal = input.target.target_time?.trim();
  const lsnVal = input.target.target_lsn?.trim();
  const nameVal = input.target.target_name?.trim();
  const provided = [timeVal, lsnVal, nameVal].filter((v) => v && v.length > 0);
  if (provided.length !== 1) {
    throw new PitrBranchValidationError(
      "Specify exactly one PITR recovery target: target_time, target_lsn, or target_name",
    );
  }

  let targetType: "time" | "lsn" | "name";
  let targetValue: string;
  if (timeVal) {
    if (!Number.isFinite(Date.parse(timeVal))) {
      throw new PitrBranchValidationError("target_time must be a valid ISO-8601 timestamp");
    }
    targetType = "time";
    targetValue = new Date(timeVal).toISOString();
  } else if (lsnVal) {
    if (!LSN_PATTERN.test(lsnVal)) {
      throw new PitrBranchValidationError("target_lsn must match PostgreSQL LSN format (e.g. 0/16B4A80)");
    }
    targetType = "lsn";
    targetValue = lsnVal.toUpperCase();
  } else {
    if (!RESTORE_POINT_PATTERN.test(nameVal!)) {
      throw new PitrBranchValidationError("target_name may only contain [A-Za-z0-9_.-] (max 64 chars)");
    }
    targetType = "name";
    targetValue = nameVal!;
  }

  const env = input.env ?? process.env;
  const stanza = getPgBackRestStanza(env);
  const pitrEnabled = isPitrEnabled(env);
  const safeBase = input.stagingBaseDir ?? "/var/lib/postgresql/supacloud-pitr-branches";
  const stagingDir = join(safeBase, `${input.parentRef}-${input.branchName}`);

  const restoreCommand = [
    "pgbackrest",
    `--stanza=${stanza}`,
    `--pg1-path=${stagingDir}`,
    `--db-include=${input.parentDb}`,
    `--type=${targetType}`,
    `--target=${targetValue}`,
    "--target-action=promote",
    "--delta",
    "restore",
  ];

  return {
    parent_ref: input.parentRef,
    parent_db: input.parentDb,
    branch_name: input.branchName,
    target_type: targetType,
    target_value: targetValue,
    pitr_enabled_on_host: pitrEnabled,
    stanza,
    staging_pgdata_dir: stagingDir,
    restore_command: restoreCommand,
    dry_run: input.dryRun !== false,
    note: pitrEnabled
      ? "Host PITR WAL archiving is enabled; ready to materialize isolated branch clone."
      : "Host PITR WAL archiving (SUPACLOUD_PITR_ENABLED) is disabled; returning dry-run plan preview.",
  };
}

export interface PitrBranchRunnerResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

export async function executePitrBranchPlan(
  plan: PitrBranchPlan,
  options?: {
    readonly runner?: (command: readonly string[]) => Promise<PitrBranchRunnerResult>;
  },
): Promise<{
  readonly executed: boolean;
  readonly plan: PitrBranchPlan;
  readonly stdout?: string;
  readonly stderr?: string;
}> {
  if (plan.dry_run) {
    return { executed: false, plan };
  }
  if (!plan.pitr_enabled_on_host) {
    throw new PitrBranchUnavailableError(
      "PITR branching requires SUPACLOUD_PITR_ENABLED=true and pgBackRest WAL archive access on host",
    );
  }
  await mkdir(plan.staging_pgdata_dir, { recursive: true });
  const runner =
    options?.runner ??
    (async (command: readonly string[]): Promise<PitrBranchRunnerResult> => {
      const proc = Bun.spawn([...command], { stdout: "pipe", stderr: "pipe" });
      const [exitCode, stdout, stderr] = await Promise.all([
        proc.exited,
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
      ]);
      return { exitCode, stdout, stderr };
    });
  const result = await runner(plan.restore_command);
  if (result.exitCode !== 0) {
    throw new Error(
      `pgBackRest PITR restore failed (${result.exitCode}): ${result.stderr.trim() || result.stdout.trim()}`,
    );
  }
  return { executed: true, plan, stdout: result.stdout, stderr: result.stderr };
}

/**
 * Auto-Branching Service.
 *
 * When a Git push event arrives for a project's linked repository on a
 * non-base branch, this service automatically creates a preview branch.
 *
 * Configuration is stored per-project under projects.config.auto_branching:
 *   {
 *     enabled: boolean,
 *     git_url: string,          // The repository to watch
 *     base_branch: string,      // Branches pushed to base_branch do NOT create previews
 *     branch_prefix: string,    // Optional prefix for generated branch names
 *     exclude_patterns: string[] // Glob patterns for branches to skip (e.g. "dependabot/*")
 *   }
 */
import { projectRepository } from "../repositories/project.repository";
import { mergeProjectConfig, normalizeProjectConfig } from "../utils/project-config";
import { branchService, type BranchDataMode } from "./branch.service";
import { decryptSecretIfNeeded, encryptSecretIfNeeded } from "../utils/secret-crypto";
import { resolveProjectApiUrl, resolveProjectStudioUrl } from "../utils/project-routing";
import { postBranchPreviewPrComment } from "./git-pr-comment.service";
import {
  getCachedBranchCloneCapabilities,
  probeBranchCloneCapabilities,
  type BranchCloneStrategy,
} from "./branch-clone-backend";
import {
  applyPreviewSeeding,
  validatePreviewSeedSql,
  type PreviewSeedingConfig,
} from "./preview-seeding.service";
import { logger } from "../utils/logger";

export type { BranchCloneStrategy };

export interface AutoBranchingConfig {
  enabled: boolean;
  git_url: string;
  base_branch: string;
  branch_prefix: string;
  exclude_patterns: string[];
  pr_previews_enabled: boolean;
  cleanup_on_pr_close: boolean;
  preview_data_mode: BranchDataMode;
  clone_strategy: BranchCloneStrategy;
  post_pr_comments: boolean;
  preview_seeding?: PreviewSeedingConfig;
  webhook_secret?: string;
  git_token?: string;
}

export interface SanitizedAutoBranchingConfig extends Omit<AutoBranchingConfig, "webhook_secret" | "git_token"> {
  has_webhook_secret: boolean;
  has_git_token: boolean;
}

export interface PullRequestWebhookEvent {
  provider: "github" | "gitlab";
  action: "opened" | "reopened" | "synchronize" | "closed";
  gitUrl: string;
  branch: string;
  baseBranch?: string;
  commitSha: string;
  prNumber: number;
  prTitle?: string;
  prUrl?: string;
}

const DEFAULT_CONFIG: AutoBranchingConfig = {
  enabled: false,
  git_url: "",
  base_branch: "main",
  branch_prefix: "",
  exclude_patterns: [],
  pr_previews_enabled: true,
  cleanup_on_pr_close: true,
  preview_data_mode: "schema_only",
  clone_strategy: "auto",
  post_pr_comments: true,
};

function parseCloneStrategy(value: unknown): BranchCloneStrategy {
  if (value === "pg_dump" || value === "zfs_clone" || value === "juicefs_clone" || value === "pg18_file_copy") return value;
  return "auto";
}

export function readAutoBranchingConfig(
  projectConfig: unknown,
): AutoBranchingConfig {
  const cfg = normalizeProjectConfig(projectConfig);
  const raw = cfg.auto_branching as Record<string, unknown> | undefined;
  if (!raw) return { ...DEFAULT_CONFIG };
  return {
    enabled: raw.enabled === true,
    git_url: typeof raw.git_url === "string" ? raw.git_url : "",
    base_branch: typeof raw.base_branch === "string" && raw.base_branch ? raw.base_branch : "main",
    branch_prefix: typeof raw.branch_prefix === "string" ? raw.branch_prefix : "",
    exclude_patterns: Array.isArray(raw.exclude_patterns)
      ? raw.exclude_patterns.filter((p): p is string => typeof p === "string")
      : [],
    pr_previews_enabled: raw.pr_previews_enabled !== false,
    cleanup_on_pr_close: raw.cleanup_on_pr_close !== false,
    preview_data_mode: raw.preview_data_mode === "full_clone" ? "full_clone" : "schema_only",
    clone_strategy: parseCloneStrategy(raw.clone_strategy),
    post_pr_comments: raw.post_pr_comments !== false,
    ...(raw.preview_seeding && typeof raw.preview_seeding === "object"
      ? { preview_seeding: raw.preview_seeding as PreviewSeedingConfig }
      : {}),
    ...(typeof raw.webhook_secret === "string" && raw.webhook_secret ? { webhook_secret: raw.webhook_secret } : {}),
    ...(typeof raw.git_token === "string" && raw.git_token ? { git_token: decryptSecretIfNeeded(raw.git_token) } : {}),
  };
}

export function sanitizeAutoBranchingConfig(config: AutoBranchingConfig): SanitizedAutoBranchingConfig {
  const { webhook_secret, git_token, ...rest } = config;
  return {
    ...rest,
    has_webhook_secret: Boolean(webhook_secret && webhook_secret.length > 0),
    has_git_token: Boolean(git_token && git_token.length > 0),
  };
}

export function persistableAutoBranchingConfig(config: AutoBranchingConfig): AutoBranchingConfig {
  if (config.preview_seeding?.seed_sql) {
    validatePreviewSeedSql(config.preview_seeding.seed_sql);
  }
  return {
    ...config,
    ...(config.git_token ? { git_token: encryptSecretIfNeeded(config.git_token) } : {}),
  };
}

export function getBranchCloneCapabilities() {
  return getCachedBranchCloneCapabilities();
}

export { probeBranchCloneCapabilities };

async function saveAutoBranchingConfig(
  ref: string,
  config: AutoBranchingConfig,
): Promise<void> {
  const project = await projectRepository.findByRef(ref);
  if (!project) throw new Error("Project not found");
  await projectRepository.updateConfig(
    ref,
    mergeProjectConfig(project.config, { auto_branching: persistableAutoBranchingConfig(config) }),
  );
}

function isExcluded(branch: string, patterns: string[]): boolean {
  for (const pattern of patterns) {
    const regex = new RegExp(
      "^" + pattern.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*") + "$",
    );
    if (regex.test(branch)) return true;
  }
  return false;
}

export function shouldAutoBranch(
  config: AutoBranchingConfig,
  gitUrl: string,
  branch: string,
): boolean {
  if (!config.enabled || !config.git_url) return false;
  if (!gitUrl || gitUrl !== config.git_url) return false;
  if (branch === config.base_branch) return false;
  if (isExcluded(branch, config.exclude_patterns)) return false;
  return true;
}

export async function verifyProjectAutoBranchingWebhookSecret(
  gitUrl: string,
  verifyFn: (secret: string) => Promise<boolean>,
): Promise<Set<string>> {
  const verified = new Set<string>();
  if (!gitUrl) return verified;
  try {
    const { sql } = await import("../db");
    const rows = await sql`
      SELECT ref, config FROM projects
      WHERE deleted_at IS NULL AND status = 'active'
    `;
    for (const row of rows) {
      const ref = String((row as Record<string, unknown>).ref ?? "");
      const cfg = readAutoBranchingConfig((row as Record<string, unknown>).config);
      if (cfg.enabled && cfg.git_url === gitUrl && cfg.webhook_secret && await verifyFn(cfg.webhook_secret)) {
        verified.add(ref);
      }
    }
  } catch (err: unknown) {
    logger.debug("[auto-branching] secret check query failed", {
      error: err instanceof Error ? err.message : String(err),
    });
  }
  return verified;
}

export interface PullRequestPreviewResult {
  project_ref: string;
  branch_ref: string;
  action: "created" | "updated" | "deleted" | "skipped";
  pr_number: number;
  error?: string;
}

interface StoredBranchEntry {
  ref: string;
  name: string;
  parent_ref: string;
  status: "creating" | "active" | "deleting" | "error";
  created_at: string;
  updated_at?: string;
  data_mode?: BranchDataMode;
  clone_strategy?: BranchCloneStrategy;
  git_branch?: string;
  git_commit?: string;
  pr_number?: number;
  pr_title?: string;
  pr_url?: string;
  error?: string;
}

function readStoredBranches(config: Record<string, unknown>): StoredBranchEntry[] {
  return Array.isArray(config.branches) ? (config.branches as StoredBranchEntry[]) : [];
}

/** Pure PR branch planner extracted for deterministic unit testing and webhook execution. */
export function planPullRequestBranchName(config: AutoBranchingConfig, prNumber: number): string {
  const safePrefix = config.branch_prefix.replace(/[^a-zA-Z0-9._-]/g, "");
  return `${safePrefix}pr-${prNumber}`.slice(0, 80);
}

/**
 * Processes GitHub Pull Request / GitLab Merge Request events across linked
 * projects: creates previews on open/reopen, updates commit SHA on sync, and
 * deletes previews on close when `cleanup_on_pr_close` is enabled.
 */
export async function processAutoBranchingFromPullRequest(
  event: PullRequestWebhookEvent,
  options?: { verifiedProjectRefs?: ReadonlySet<string> },
): Promise<PullRequestPreviewResult[]> {
  const results: PullRequestPreviewResult[] = [];
  let projects: { ref: string; config: Record<string, unknown> }[] = [];
  try {
    const { sql } = await import("../db");
    const rows = await sql`
      SELECT ref, config FROM projects
      WHERE deleted_at IS NULL AND status = 'active'
    `;
    projects = rows.map((r: Record<string, unknown>) => ({
      ref: String(r.ref),
      config: normalizeProjectConfig(r.config),
    }));
  } catch (err: unknown) {
    logger.error("[auto-branching] failed to query projects for PR event", {
      error: err instanceof Error ? err.message : String(err),
    });
    return [];
  }

  for (const { ref, config } of projects) {
    if (options?.verifiedProjectRefs && !options.verifiedProjectRefs.has(ref)) continue;
    const autoConfig = readAutoBranchingConfig(config);
    if (!autoConfig.pr_previews_enabled) continue;
    if (!shouldAutoBranch(autoConfig, event.gitUrl, event.branch)) continue;

    const branchName = planPullRequestBranchName(autoConfig, event.prNumber);
    const existingBranches = readStoredBranches(config);
    const existing = existingBranches.find(
      (b) => b.pr_number === event.prNumber || b.name === branchName,
    );

    if (event.action === "closed") {
      if (!existing || !autoConfig.cleanup_on_pr_close) {
        results.push({ project_ref: ref, branch_ref: existing?.ref ?? "", action: "skipped", pr_number: event.prNumber });
        continue;
      }
      const marked = existingBranches.map((b) =>
        b.ref === existing.ref ? { ...b, status: "deleting" as const, updated_at: new Date().toISOString() } : b,
      );
      await projectRepository.updateConfig(ref, mergeProjectConfig(config, { branches: marked }));
      branchService
        .deleteBranch(existing.ref)
        .then(async () => {
          const current = await projectRepository.findByRef(ref);
          if (!current) return;
          const remaining = readStoredBranches(normalizeProjectConfig(current.config)).filter((b) => b.ref !== existing.ref);
          await projectRepository.updateConfig(ref, mergeProjectConfig(current.config, { branches: remaining }));
        })
        .catch(async (err: unknown) => {
          const message = err instanceof Error ? err.message : String(err);
          const current = await projectRepository.findByRef(ref);
          if (!current) return;
          const updated = readStoredBranches(normalizeProjectConfig(current.config)).map((b) =>
            b.ref === existing.ref ? { ...b, status: "error" as const, error: message } : b,
          );
          await projectRepository.updateConfig(ref, mergeProjectConfig(current.config, { branches: updated }));
        });
      results.push({ project_ref: ref, branch_ref: existing.ref, action: "deleted", pr_number: event.prNumber });
      continue;
    }

    if (event.action === "synchronize" && existing) {
      const updatedBranches = existingBranches.map((b) =>
        b.ref === existing.ref
          ? {
            ...b,
            git_commit: event.commitSha,
            ...(event.prTitle ? { pr_title: event.prTitle } : {}),
            ...(event.prUrl ? { pr_url: event.prUrl } : {}),
            updated_at: new Date().toISOString(),
          }
          : b,
      );
      await projectRepository.updateConfig(ref, mergeProjectConfig(config, { branches: updatedBranches }));
      results.push({ project_ref: ref, branch_ref: existing.ref, action: "updated", pr_number: event.prNumber });
      continue;
    }

    if (existing) {
      results.push({ project_ref: ref, branch_ref: existing.ref, action: "skipped", pr_number: event.prNumber });
      continue;
    }

    const branchRef = crypto.randomUUID().replace(/-/g, "").slice(0, 20);
    const now = new Date().toISOString();
    const record: StoredBranchEntry = {
      ref: branchRef,
      name: branchName,
      parent_ref: ref,
      status: "creating",
      created_at: now,
      updated_at: now,
      data_mode: autoConfig.preview_data_mode,
      clone_strategy: autoConfig.clone_strategy,
      git_branch: event.branch,
      git_commit: event.commitSha,
      pr_number: event.prNumber,
      ...(event.prTitle ? { pr_title: event.prTitle } : {}),
      ...(event.prUrl ? { pr_url: event.prUrl } : {}),
    };
    await projectRepository.updateConfig(
      ref,
      mergeProjectConfig(config, { branches: [...existingBranches, record] }),
    );
    branchService
      .createBranch({
        parentRef: ref,
        branchRef,
        name: branchName,
        dataMode: autoConfig.preview_data_mode,
        cloneStrategy: autoConfig.clone_strategy,
      })
      .then(async () => {
        if (autoConfig.preview_seeding?.enabled) {
          try {
            const branchRow = await projectRepository.findByRef(branchRef);
            if (branchRow?.db_name) {
              const { getProjectDb } = await import("../db");
              const branchDb = getProjectDb(branchRow.db_name);
              const seedRes = await applyPreviewSeeding({
                dbName: branchRow.db_name,
                config: autoConfig.preview_seeding,
                executeSql: async (stmt) => {
                  await branchDb.unsafe(stmt);
                },
              });
              logger.info(`[auto-branching] preview seeding applied to ${branchRef}`, seedRes);
            }
          } catch (seedErr: unknown) {
            logger.warn(`[auto-branching] preview seeding skipped for ${ref}/${branchRef}`, {
              error: seedErr instanceof Error ? seedErr.message : String(seedErr),
            });
          }
        }
        let commentUrl: string | undefined;
        if (autoConfig.post_pr_comments && autoConfig.git_token && event.prNumber) {
          try {
            const [schemaDiff, promotionPlan] = await Promise.all([
              branchService.getBranchSchemaDiff({ parentRef: ref, branchRef }).catch(() => null),
              branchService.planBranchPromotion({ parentRef: ref, branchRef }).catch(() => null),
            ]);
            const posted = await postBranchPreviewPrComment({
              gitUrl: autoConfig.git_url,
              token: autoConfig.git_token,
              prNumber: event.prNumber,
              comment: {
                parentRef: ref,
                branchRef,
                branchName,
                prNumber: event.prNumber,
                gitBranch: event.branch,
                gitCommit: event.commitSha,
                dataMode: autoConfig.preview_data_mode,
                cloneStrategy: autoConfig.clone_strategy,
                apiUrl: resolveProjectApiUrl(branchRef, undefined),
                studioUrl: resolveProjectStudioUrl(branchRef, undefined),
                schemaDiff,
                promotionPlan,
              },
            });
            commentUrl = posted.comment_url;
          } catch (err: unknown) {
            logger.warn(`[auto-branching] PR comment skipped for ${ref}/${branchRef}`, {
              error: err instanceof Error ? err.message : String(err),
            });
          }
        }
        const current = await projectRepository.findByRef(ref);
        if (!current) return;
        const updated = readStoredBranches(normalizeProjectConfig(current.config)).map((b) =>
          b.ref === branchRef
            ? {
                ...b,
                status: "active" as const,
                updated_at: new Date().toISOString(),
                ...(commentUrl ? { pr_comment_url: commentUrl } : {}),
              }
            : b,
        );
        await projectRepository.updateConfig(ref, mergeProjectConfig(current.config, { branches: updated }));
      })
      .catch(async (err: unknown) => {
        const message = err instanceof Error ? err.message : String(err);
        logger.error(`[auto-branching] failed for ${ref}/${branchName}`, { error: message });
        const current = await projectRepository.findByRef(ref);
        if (!current) return;
        const updated = readStoredBranches(normalizeProjectConfig(current.config)).map((b) =>
          b.ref === branchRef ? { ...b, status: "error" as const, error: message } : b,
        );
        await projectRepository.updateConfig(ref, mergeProjectConfig(current.config, { branches: updated }));
      });
    results.push({ project_ref: ref, branch_ref: branchRef, action: "created", pr_number: event.prNumber });
  }

  return results;
}

export async function processAutoBranchingFromPush(
  gitUrl: string,
  branch: string,
  commitSha: string,
): Promise<{ project_ref: string; branch_ref: string; created: boolean; error?: string }[]> {
  const results: { project_ref: string; branch_ref: string; created: boolean; error?: string }[] = [];

  let projects: { ref: string; config: Record<string, unknown> }[] = [];
  try {
    const { sql } = await import("../db");
    const rows = await sql`
      SELECT ref, config FROM projects
      WHERE deleted_at IS NULL AND status = 'active'
    `;
    projects = rows.map((r: Record<string, unknown>) => ({
      ref: String(r.ref),
      config: normalizeProjectConfig(r.config),
    }));
  } catch (err: unknown) {
    logger.error("[auto-branching] failed to query projects", {
      error: err instanceof Error ? err.message : String(err),
    });
    return [];
  }

  for (const { ref, config } of projects) {
    const autoConfig = readAutoBranchingConfig(config);
    if (!shouldAutoBranch(autoConfig, gitUrl, branch)) continue;

    const branchName = autoConfig.branch_prefix
      ? `${autoConfig.branch_prefix}${branch}`
      : branch;

    const existingBranches = readStoredBranches(config);
    if (existingBranches.some((b) => b.name === branchName)) {
      results.push({
        project_ref: ref,
        branch_ref: existingBranches.find((b) => b.name === branchName)!.ref,
        created: false,
      });
      continue;
    }

    const branchRef = crypto.randomUUID().replace(/-/g, "").slice(0, 20);
    try {
      const branches: StoredBranchEntry[] = [
        ...existingBranches,
        {
          ref: branchRef,
          name: branchName,
          parent_ref: ref,
          status: "creating",
          created_at: new Date().toISOString(),
          data_mode: autoConfig.preview_data_mode,
          clone_strategy: autoConfig.clone_strategy,
          git_branch: branch,
          git_commit: commitSha,
        },
      ];
      await saveAutoBranchingConfig(ref, autoConfig);
      await projectRepository.updateConfig(
        ref,
        mergeProjectConfig(config, { branches }),
      );

      branchService
        .createBranch({
          parentRef: ref,
          branchRef,
          name: branchName,
          dataMode: autoConfig.preview_data_mode,
          cloneStrategy: autoConfig.clone_strategy,
        })
        .then(async () => {
          const current = await projectRepository.findByRef(ref);
          if (!current) return;
          const cfg = normalizeProjectConfig(current.config);
          const updatedBranches = readStoredBranches(cfg).map((b) =>
            b.ref === branchRef ? { ...b, status: "active" as const } : b,
          );
          await projectRepository.updateConfig(
            ref,
            mergeProjectConfig(current.config, { branches: updatedBranches }),
          );
        })
        .catch(async (err: unknown) => {
          const message = err instanceof Error ? err.message : String(err);
          logger.error(`[auto-branching] failed for ${ref}/${branchName}`, { error: message });
          const current = await projectRepository.findByRef(ref);
          if (!current) return;
          const cfg = normalizeProjectConfig(current.config);
          const updatedBranches = readStoredBranches(cfg).map((b) =>
            b.ref === branchRef ? { ...b, status: "error" as const, error: message } : b,
          );
          await projectRepository.updateConfig(
            ref,
            mergeProjectConfig(current.config, { branches: updatedBranches }),
          );
        });

      results.push({
        project_ref: ref,
        branch_ref: branchRef,
        created: true,
      });
    } catch (err: unknown) {
      results.push({
        project_ref: ref,
        branch_ref: "",
        created: false,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  return results;
}

export { saveAutoBranchingConfig };

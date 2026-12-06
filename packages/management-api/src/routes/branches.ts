/**
 * Project Branching routes.
 *
 * A branch is a lightweight preview project cloned from a parent project's
 * database. Each branch gets its own ref, its own Postrust/GoTrue runtime,
 * and shares the parent's JWT/anon key so the same client SDK works against it.
 *
 * Branch metadata is stored under `projects.config.branches` on the parent and
 * the branch itself is a normal project row with `parent_ref` in its config.
 */
import { Elysia, status, t } from "elysia";
import * as authMiddleware from "../middleware/auth";
import { projectRepository } from "../repositories/project.repository";
import { mergeProjectConfig, normalizeProjectConfig } from "../utils/project-config";
import {
  BranchPromotionError,
  BranchReplacementError,
  branchService,
  type BranchDataMode,
} from "../services/branch.service";
import type { BranchCloneStrategy } from "../services/branch-clone-backend";
import {
  executePitrBranchPlan,
  PitrBranchUnavailableError,
  PitrBranchValidationError,
  planPitrBranchRecovery,
} from "../services/pitr-branch.service";
import { readAutoBranchingConfig } from "../services/auto-branching.service";
import { postBranchPreviewPrComment } from "../services/git-pr-comment.service";
import { resolveProjectApiUrl, resolveProjectStudioUrl } from "../utils/project-routing";
import { logger } from "../utils/logger";

export interface BranchRecord {
  ref: string;
  name: string;
  parent_ref: string;
  status: "creating" | "active" | "deleting" | "error";
  created_at: string;
  updated_at?: string;
  data_mode?: BranchDataMode;
  clone_strategy?: string;
  git_branch?: string;
  git_commit?: string;
  pr_number?: number;
  pr_title?: string;
  pr_url?: string;
  pr_comment_url?: string;
  error?: string;
}

function readBranches(projectConfig: unknown): BranchRecord[] {
  const cfg = normalizeProjectConfig(projectConfig as Record<string, unknown> | null | undefined);
  const raw = cfg.branches;
  if (!Array.isArray(raw)) return [];
  return raw.filter(
    (b): b is BranchRecord =>
      !!b && typeof b === "object" && typeof (b as BranchRecord).ref === "string",
  );
}

async function saveBranches(parentRef: string, branches: BranchRecord[]): Promise<void> {
  const project = await projectRepository.findByRef(parentRef);
  if (!project) throw new Error("Parent project not found");
  await projectRepository.updateConfig(
    parentRef,
    mergeProjectConfig(project.config, { branches }),
  );
}

export const branchRoutes = new Elysia({ prefix: "/v1/projects/:ref/branches" })
  .onBeforeHandle(async ({ params, request }) => {
    const authError = await authMiddleware.requireProjectOrAdminAuth(request, params.ref);
    if (authError) return status(authError.status, authError.body);
  })
  .get("", {
    detail: { tags: ["branches"], summary: "List project branches" },
  }, async ({ params }) => {
    const project = await projectRepository.findByRef(params.ref);
    if (!project) return status(404, { error: "Project not found" });
    const branches = readBranches(project.config);
    return { project_ref: params.ref, branches };
  })
  .post("", {
    body: t.Object({
      name: t.String(),
      data_mode: t.Optional(t.Union([t.Literal("schema_only"), t.Literal("full_clone")])),
      clone_strategy: t.Optional(t.Union([t.Literal("auto"), t.Literal("pg_dump"), t.Literal("zfs_clone"), t.Literal("juicefs_clone"), t.Literal("pg18_file_copy")])),
    }),
    detail: { tags: ["branches"], summary: "Create a preview branch" },
  }, async ({ params, body }) => {
    const input = body as { name: string; data_mode?: BranchDataMode; clone_strategy?: BranchCloneStrategy };
    if (!input.name?.trim()) {
      return status(400, { error: "Branch name is required" });
    }
    const name = input.name.trim().slice(0, 80);
    const dataMode = input.data_mode ?? "schema_only";
    const cloneStrategy = input.clone_strategy ?? "auto";
    if (!/^[a-zA-Z0-9._-]+$/.test(name)) {
      return status(400, { error: "Branch name may only contain letters, numbers, dots, dashes, underscores" });
    }

    const parent = await projectRepository.findByRef(params.ref);
    if (!parent) return status(404, { error: "Parent project not found" });

    // Reject creating a branch from a branch.
    const parentCfg = normalizeProjectConfig(parent.config);
    if (typeof parentCfg.parent_ref === "string" && parentCfg.parent_ref) {
      return status(400, { error: "Cannot create a branch from another branch; branch from the parent project instead" });
    }

    const existing = readBranches(parent.config);
    if (existing.some((b) => b.name === name)) {
      return status(409, { error: `A branch named '${name}' already exists` });
    }

    const branchRef = await import("crypto").then((m) => m.randomUUID().replace(/-/g, "").slice(0, 20));
    const now = new Date().toISOString();
    const record: BranchRecord = {
      ref: branchRef,
      name,
      parent_ref: params.ref,
      status: "creating",
      created_at: now,
      data_mode: dataMode,
      clone_strategy: cloneStrategy,
    };

    await saveBranches(params.ref, [...existing, record]);

    // Provision the branch asynchronously (DB clone + runtime).
    branchService
      .createBranch({ parentRef: params.ref, branchRef, name, dataMode, cloneStrategy })
      .then(async () => {
        const current = await projectRepository.findByRef(params.ref);
        if (!current) return;
        const branches = readBranches(current.config).map((b) =>
          b.ref === branchRef ? { ...b, status: "active" as const } : b,
        );
        await saveBranches(params.ref, branches);
      })
      .catch(async (err: unknown) => {
        const message = err instanceof Error ? err.message : String(err);
        logger.error(`[branches] failed to create branch ${branchRef}`, { error: message });
        const current = await projectRepository.findByRef(params.ref);
        if (!current) return;
        const branches = readBranches(current.config).map((b) =>
          b.ref === branchRef ? { ...b, status: "error" as const, error: message } : b,
        );
        await saveBranches(params.ref, branches);
      });

    return { created: true, project_ref: params.ref, branch: record };
  })
  .post("/snapshot-template", {
    detail: {
      tags: ["branches"],
      summary: "Build or refresh the quiesced snapshot template database for zero-downtime FILE_COPY branching",
    },
  }, async ({ params }) => {
    const parent = await projectRepository.findByRef(params.ref);
    if (!parent) return status(404, { error: "Parent project not found" });
    const parentCfg = normalizeProjectConfig(parent.config);
    if (typeof parentCfg.parent_ref === "string" && parentCfg.parent_ref) {
      return status(400, { error: "Snapshot templates can only be created on parent projects, not branches" });
    }
    try {
      const result = await branchService.refreshSnapshotTemplateDatabase(params.ref);
      return { refreshed: true, ...result };
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      logger.error(`[branches] failed to refresh snapshot template for ${params.ref}`, { error: message });
      return status(500, { error: message });
    }
  })
  .post("/pitr", {
    body: t.Object({
      branch_name: t.String(),
      target_time: t.Optional(t.String()),
      target_lsn: t.Optional(t.String()),
      target_name: t.Optional(t.String()),
      dry_run: t.Optional(t.Boolean()),
    }),
    detail: {
      tags: ["branches"],
      summary: "Plan or execute an isolated Point-in-Time Recovery (PITR) preview branch from WAL archives",
    },
  }, async ({ params, body }) => {
    const parent = await projectRepository.findByRef(params.ref);
    if (!parent) return status(404, { error: "Parent project not found" });
    const parentCfg = normalizeProjectConfig(parent.config);
    if (typeof parentCfg.parent_ref === "string" && parentCfg.parent_ref) {
      return status(400, { error: "PITR branches can only be planned from a parent project" });
    }
    try {
      const plan = planPitrBranchRecovery({
        parentRef: params.ref,
        parentDb: parent.db_name,
        branchName: body.branch_name.trim(),
        target: {
          target_time: body.target_time,
          target_lsn: body.target_lsn,
          target_name: body.target_name,
        },
        dryRun: body.dry_run !== false,
      });
      const result = await executePitrBranchPlan(plan);
      return result;
    } catch (err: unknown) {
      if (err instanceof PitrBranchValidationError) {
        return status(400, { error: err.message });
      }
      if (err instanceof PitrBranchUnavailableError) {
        return status(503, { error: err.message });
      }
      const message = err instanceof Error ? err.message : String(err);
      logger.error(`[branches] failed PITR branch plan for ${params.ref}`, { error: message });
      return status(500, { error: message });
    }
  })
  .delete("/:branchRef", {
    detail: { tags: ["branches"], summary: "Delete a preview branch" },
  }, async ({ params }) => {
    const parent = await projectRepository.findByRef(params.ref);
    if (!parent) return status(404, { error: "Parent project not found" });

    const branches = readBranches(parent.config);
    const target = branches.find((b) => b.ref === params.branchRef);
    if (!target) return status(404, { error: "Branch not found" });

    // Mark as deleting, then clean up asynchronously.
    const marked = branches.map((b) =>
      b.ref === params.branchRef ? { ...b, status: "deleting" as const } : b,
    );
    await saveBranches(params.ref, marked);

    branchService
      .deleteBranch(params.branchRef)
      .then(async () => {
        // Only remove metadata after successful cleanup.
        const current = await projectRepository.findByRef(params.ref);
        if (!current) return;
        const remaining = readBranches(current.config).filter((b) => b.ref !== params.branchRef);
        await saveBranches(params.ref, remaining);
      })
      .catch(async (err: unknown) => {
        const message = err instanceof Error ? err.message : String(err);
        logger.error(`[branches] failed to clean up branch ${params.branchRef}`, {
          error: message,
        });
        // On failure, mark as error and keep the record so it can be retried.
        const current = await projectRepository.findByRef(params.ref);
        if (!current) return;
        const updated = readBranches(current.config).map((b) =>
          b.ref === params.branchRef ? { ...b, status: "error" as const, error: message } : b,
        );
        await saveBranches(params.ref, updated);
      });

    return { deleted: true, project_ref: params.ref, branch_ref: params.branchRef };
  })
  .get("/:branchRef/schema-diff", {
    detail: { tags: ["branches"], summary: "Compare public schema and RLS policies between parent and branch" },
  }, async ({ params }) => {
    const parent = await projectRepository.findByRef(params.ref);
    if (!parent) return status(404, { error: "Parent project not found" });

    const branches = readBranches(parent.config);
    const target = branches.find((b) => b.ref === params.branchRef);
    if (!target) return status(404, { error: "Branch not found" });
    if (target.status !== "active") {
      return status(409, { error: "Branch must be active before computing schema diff", code: "branch_not_active" });
    }

    try {
      return await branchService.getBranchSchemaDiff({ parentRef: params.ref, branchRef: params.branchRef });
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      logger.error(`[branches] failed to diff branch ${params.branchRef}`, { error: message });
      return status(500, { error: message });
    }
  })
  .get("/:branchRef/preview-summary", {
    detail: { tags: ["branches"], summary: "Build full PR preview summary with URLs, schema diff, and promotion plan" },
  }, async ({ params }) => {
    const parent = await projectRepository.findByRef(params.ref);
    if (!parent) return status(404, { error: "Parent project not found" });

    const branches = readBranches(parent.config);
    const target = branches.find((b) => b.ref === params.branchRef);
    if (!target) return status(404, { error: "Branch not found" });

    const autoCfg = readAutoBranchingConfig(parent.config);
    const branchRow = target.status === "active"
      ? await projectRepository.findByRef(params.branchRef).catch(() => null)
      : null;

    let schema_diff = null;
    let schema_diff_error: string | null = null;
    let promotion_plan = null;
    let promotion_plan_error: string | null = null;

    if (target.status === "active") {
      try {
        schema_diff = await branchService.getBranchSchemaDiff({ parentRef: params.ref, branchRef: params.branchRef });
      } catch (err: unknown) {
        schema_diff_error = err instanceof Error ? err.message : String(err);
      }
      try {
        promotion_plan = await branchService.planBranchPromotion({ parentRef: params.ref, branchRef: params.branchRef });
      } catch (err: unknown) {
        promotion_plan_error = err instanceof Error ? err.message : String(err);
      }
    }

    return {
      project_ref: params.ref,
      branch: target,
      urls: {
        api: resolveProjectApiUrl(params.branchRef, branchRow?.config),
        studio: resolveProjectStudioUrl(params.branchRef, branchRow?.config),
      },
      schema_diff,
      schema_diff_error,
      promotion_plan,
      promotion_plan_error,
      pr_comment_ready: Boolean(autoCfg.git_url && autoCfg.git_token && target.pr_number),
    };
  })
  .post("/:branchRef/pr-comment", {
    detail: { tags: ["branches"], summary: "Post or refresh preview environment comment on the linked GitHub/GitLab PR" },
  }, async ({ params }) => {
    const parent = await projectRepository.findByRef(params.ref);
    if (!parent) return status(404, { error: "Parent project not found" });

    const branches = readBranches(parent.config);
    const target = branches.find((b) => b.ref === params.branchRef);
    if (!target) return status(404, { error: "Branch not found" });
    if (target.status !== "active") {
      return status(409, { error: "Branch must be active before posting a PR preview comment" });
    }
    if (!target.pr_number) {
      return status(400, { error: "Branch is not linked to a PR/MR number" });
    }

    const autoCfg = readAutoBranchingConfig(parent.config);
    if (!autoCfg.git_url || !autoCfg.git_token) {
      return status(400, { error: "Auto-branching git_url and git_token must be configured before posting PR comments" });
    }

    const branchRow = await projectRepository.findByRef(params.branchRef).catch(() => null);
    const [schemaDiff, promotionPlan] = await Promise.all([
      branchService.getBranchSchemaDiff({ parentRef: params.ref, branchRef: params.branchRef }).catch(() => null),
      branchService.planBranchPromotion({ parentRef: params.ref, branchRef: params.branchRef }).catch(() => null),
    ]);

    try {
      const posted = await postBranchPreviewPrComment({
        gitUrl: autoCfg.git_url,
        token: autoCfg.git_token,
        prNumber: target.pr_number,
        comment: {
          parentRef: params.ref,
          branchRef: params.branchRef,
          branchName: target.name,
          prNumber: target.pr_number,
          gitBranch: target.git_branch,
          gitCommit: target.git_commit,
          dataMode: target.data_mode,
          cloneStrategy: target.clone_strategy,
          apiUrl: resolveProjectApiUrl(params.branchRef, branchRow?.config),
          studioUrl: resolveProjectStudioUrl(params.branchRef, branchRow?.config),
          schemaDiff,
          promotionPlan,
        },
      });
      const updated = readBranches((await projectRepository.findByRef(params.ref))?.config ?? parent.config).map((b) =>
        b.ref === params.branchRef ? { ...b, pr_comment_url: posted.comment_url } : b,
      );
      await saveBranches(params.ref, updated);
      return { posted: true, ...posted };
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      return status(502, { error: message });
    }
  })
  .get("/:branchRef/promote/plan", {
    detail: { tags: ["branches"], summary: "Plan safe migration promotion from a preview branch" },
  }, async ({ params }) => {
    const parent = await projectRepository.findByRef(params.ref);
    if (!parent) return status(404, { error: "Parent project not found" });

    const branches = readBranches(parent.config);
    const target = branches.find((b) => b.ref === params.branchRef);
    if (!target) return status(404, { error: "Branch not found" });
    if (target.status !== "active") {
      return status(409, { error: "Branch must be active before promotion", code: "branch_not_active" });
    }

    try {
      return await branchService.planBranchPromotion({ parentRef: params.ref, branchRef: params.branchRef });
    } catch (err: unknown) {
      if (err instanceof BranchPromotionError) {
        return status(err.httpStatus, { error: err.message, code: err.code, plan: err.plan });
      }
      const message = err instanceof Error ? err.message : String(err);
      logger.error(`[branches] failed to plan branch promotion ${params.branchRef}`, { error: message });
      return status(500, { error: message });
    }
  })
  .post("/:branchRef/promote", {
    body: t.Optional(t.Object({
      mode: t.Optional(t.Union([t.Literal("migrations"), t.Literal("replace_database")])),
      plan_checksum: t.Optional(t.String({ minLength: 64, maxLength: 64 })),
      confirm_destructive: t.Optional(t.Boolean()),
      confirmation: t.Optional(t.String()),
    })),
    detail: { tags: ["branches"], summary: "Promote reviewed migrations or explicitly replace the parent database" },
  }, async ({ params, body, request }) => {
    const parent = await projectRepository.findByRef(params.ref);
    if (!parent) return status(404, { error: "Parent project not found" });

    const branches = readBranches(parent.config);
    const target = branches.find((b) => b.ref === params.branchRef);
    if (!target) return status(404, { error: "Branch not found" });
    if (target.status !== "active") {
      return status(409, { error: "Branch must be active before promotion", code: "branch_not_active" });
    }

    const input = (body ?? {}) as {
      mode?: "migrations" | "replace_database";
      plan_checksum?: string;
      confirm_destructive?: boolean;
      confirmation?: string;
    };
    const mode = input.mode ?? "migrations";

    if (mode === "replace_database") {
      const adminError = await authMiddleware.requireAdminAuth(request);
      if (adminError) return status(adminError.status, adminError.body);
      const expectedConfirmation = `REPLACE ${params.ref} WITH ${params.branchRef}`;
      if (input.confirmation !== expectedConfirmation) {
        return status(400, {
          error: `Whole-database replacement requires exact confirmation: ${expectedConfirmation}`,
          code: "replace_confirmation_required",
          expected_confirmation: expectedConfirmation,
        });
      }
      try {
        const result = await branchService.replaceParentDatabaseFromBranch({
          parentRef: params.ref,
          branchRef: params.branchRef,
        });
        return {
          promoted: true,
          mode,
          project_ref: params.ref,
          branch_ref: params.branchRef,
          backup_database: result.backupDatabase,
        };
      } catch (err: unknown) {
        if (err instanceof BranchReplacementError) {
          return status(err.httpStatus, {
            error: err.message,
            code: err.code,
            replacement_committed: err.replacementCommitted,
            backup_database: err.backupDatabase,
            recovery_required: err.recoveryRequired,
            recovery_database: err.recoveryDatabase,
          });
        }
        const message = err instanceof Error ? err.message : String(err);
        logger.error(`[branches] failed destructive database replacement ${params.branchRef}`, { error: message });
        return status(500, { error: message, code: "replace_database_failed" });
      }
    }

    if (!input.plan_checksum) {
      try {
        const plan = await branchService.planBranchPromotion({ parentRef: params.ref, branchRef: params.branchRef });
        return status(409, {
          error: "Review the migration promotion plan before applying it",
          code: "promotion_plan_required",
          plan,
        });
      } catch (err: unknown) {
        const message = err instanceof Error ? err.message : String(err);
        logger.error(`[branches] failed to build required promotion plan ${params.branchRef}`, { error: message });
        return status(500, { error: message, code: "promotion_plan_failed" });
      }
    }

    try {
      const result = await branchService.promoteBranch({
        parentRef: params.ref,
        branchRef: params.branchRef,
        expectedPlanChecksum: input.plan_checksum,
        confirmDestructive: input.confirm_destructive,
      });
      return {
        promoted: true,
        mode: "migrations" as const,
        project_ref: params.ref,
        branch_ref: params.branchRef,
        applied: result.applied,
        plan: result.plan,
        branch_data_copied: false,
      };
    } catch (err: unknown) {
      if (err instanceof BranchPromotionError) {
        return status(err.httpStatus, {
          error: err.message,
          code: err.code,
          plan: err.plan,
          applied: err.applied,
        });
      }
      const message = err instanceof Error ? err.message : String(err);
      logger.error(`[branches] failed to promote migrations from ${params.branchRef}`, { error: message });
      return status(500, { error: message, code: "promotion_failed" });
    }
  });

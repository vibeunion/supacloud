/**
 * Auto-Branching configuration routes.
 *
 * Lets project admins configure automatic creation of preview branches when
 * a Git push event matches the project's linked repository.
 *
 * Stored under projects.config.auto_branching.
 */
import { Elysia, status, t } from "elysia";
import * as authMiddleware from "../middleware/auth";
import { projectRepository } from "../repositories/project.repository";
import { mergeProjectConfig } from "../utils/project-config";
import {
  probeBranchCloneCapabilities,
  readAutoBranchingConfig,
  sanitizeAutoBranchingConfig,
  saveAutoBranchingConfig,
  type AutoBranchingConfig,
} from "../services/auto-branching.service";
import { PreviewSeedingValidationError } from "../services/preview-seeding.service";

export const autoBranchingRoutes = new Elysia({ prefix: "/v1/projects/:ref/auto-branching" })
  .onBeforeHandle(async ({ params, request }) => {
    const authError = await authMiddleware.requireProjectOrAdminAuth(request, params.ref);
    if (authError) return status(authError.status, authError.body);
  })

  // GET -> Read current auto-branching config
  .get("", {
    detail: { tags: ["auto-branching"], summary: "Get auto-branching configuration" },
  }, async ({ params }) => {
    const project = await projectRepository.findByRef(params.ref);
    if (!project) return status(404, { error: "Project not found" });
    const config = readAutoBranchingConfig(project.config);
    return {
      project_ref: params.ref,
      config: sanitizeAutoBranchingConfig(config),
      clone_capabilities: await probeBranchCloneCapabilities(),
    };
  })

  // PUT -> Update auto-branching config
  .put("", {
    body: t.Object({
      enabled: t.Optional(t.Boolean()),
      git_url: t.Optional(t.String()),
      base_branch: t.Optional(t.String()),
      branch_prefix: t.Optional(t.String()),
      exclude_patterns: t.Optional(t.Array(t.String())),
      pr_previews_enabled: t.Optional(t.Boolean()),
      cleanup_on_pr_close: t.Optional(t.Boolean()),
      preview_data_mode: t.Optional(t.Union([t.Literal("schema_only"), t.Literal("full_clone")])),
      clone_strategy: t.Optional(t.Union([t.Literal("auto"), t.Literal("pg_dump"), t.Literal("zfs_clone"), t.Literal("juicefs_clone"), t.Literal("pg18_file_copy")])),
      post_pr_comments: t.Optional(t.Boolean()),
      preview_seeding: t.Optional(t.Object({
        enabled: t.Boolean(),
        seed_sql: t.Optional(t.String()),
        anonymize_columns: t.Optional(t.Array(t.Object({
          schema: t.Optional(t.String()),
          table: t.String(),
          column: t.String(),
          strategy: t.Union([t.Literal("email_hash"), t.Literal("phone_mask"), t.Literal("redact"), t.Literal("nullify")]),
        }))),
      })),
      webhook_secret: t.Optional(t.String()),
      git_token: t.Optional(t.String()),
    }),
    detail: { tags: ["auto-branching"], summary: "Update auto-branching configuration" },
  }, async ({ params, body }) => {
    const input = body as Partial<AutoBranchingConfig>;
    const project = await projectRepository.findByRef(params.ref);
    if (!project) return status(404, { error: "Project not found" });

    const current = readAutoBranchingConfig(project.config);
    const nextSecret = input.webhook_secret === undefined
      ? current.webhook_secret
      : input.webhook_secret.trim() || undefined;
    const nextGitToken = input.git_token === undefined
      ? current.git_token
      : input.git_token.trim() || undefined;
    const updated: AutoBranchingConfig = {
      enabled: input.enabled ?? current.enabled,
      git_url: input.git_url ?? current.git_url,
      base_branch: input.base_branch ?? current.base_branch,
      branch_prefix: input.branch_prefix ?? current.branch_prefix,
      exclude_patterns: input.exclude_patterns ?? current.exclude_patterns,
      pr_previews_enabled: input.pr_previews_enabled ?? current.pr_previews_enabled,
      cleanup_on_pr_close: input.cleanup_on_pr_close ?? current.cleanup_on_pr_close,
      preview_data_mode: input.preview_data_mode ?? current.preview_data_mode,
      clone_strategy: input.clone_strategy ?? current.clone_strategy,
      post_pr_comments: input.post_pr_comments ?? current.post_pr_comments,
      ...(input.preview_seeding !== undefined
        ? { preview_seeding: input.preview_seeding }
        : current.preview_seeding
          ? { preview_seeding: current.preview_seeding }
          : {}),
      ...(nextSecret ? { webhook_secret: nextSecret } : {}),
      ...(nextGitToken ? { git_token: nextGitToken } : {}),
    };

    try {
      await saveAutoBranchingConfig(params.ref, updated);
    } catch (err: unknown) {
      if (err instanceof PreviewSeedingValidationError) {
        return status(400, { error: err.message });
      }
      throw err;
    }
    return {
      project_ref: params.ref,
      config: sanitizeAutoBranchingConfig(updated),
      clone_capabilities: await probeBranchCloneCapabilities(),
    };
  })

  // DELETE -> Disable auto-branching
  .delete("", {
    detail: { tags: ["auto-branching"], summary: "Disable auto-branching" },
  }, async ({ params }) => {
    const project = await projectRepository.findByRef(params.ref);
    if (!project) return status(404, { error: "Project not found" });
    await projectRepository.updateConfig(
      params.ref,
      mergeProjectConfig(project.config, { auto_branching: { enabled: false } }),
    );
    return { project_ref: params.ref, disabled: true };
  });

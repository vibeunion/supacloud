import { Elysia, status, t } from "elysia";
import * as authMiddleware from "../middleware/auth";
import {
  executeInSandbox,
  inspectSandboxReadiness,
  type SandboxExecReceipt,
  type SandboxExecRequest,
  type SandboxReadinessReport,
} from "../services/agent-sandbox.service";
import {
  InMemoryWorkbenchCheckpointStore,
  ProjectConfigWorkbenchCheckpointStore,
  WorkbenchCheckpointService,
  type CreateCheckpointDbBranch,
  type WorkbenchCheckpointStore,
} from "../services/workbench-checkpoint.service";
import {
  applyAgentWorkspaceEdits,
  captureAgentWorkspaceGitTree,
  listAgentWorkspaceFiles,
  readAgentWorkspaceFile,
  restoreAgentWorkspaceGitTree,
} from "../services/agent-workspace.service";
import { branchService } from "../services/branch.service";
import { projectRepository } from "../repositories/project.repository";
import { mergeProjectConfig, normalizeProjectConfig } from "../utils/project-config";
import { resolveProjectApiUrl } from "../utils/project-routing";

export type PreviewTelemetryKind =
  | "console_error"
  | "console_warn"
  | "runtime_exception"
  | "unhandled_rejection"
  | "network_error";

export interface PreviewTelemetryEvent {
  readonly id: string;
  readonly kind: PreviewTelemetryKind;
  readonly message: string;
  readonly stack?: string;
  readonly url?: string;
  readonly method?: string;
  readonly status?: number;
  readonly traceId?: string;
  readonly timestamp: string;
}

export interface AgentWorkbenchRouteDeps {
  authorize?: (request: Request, ref: string) => Promise<{ status: number; body: Record<string, unknown> } | null>;
  inspectSandbox?: () => Promise<SandboxReadinessReport>;
  runSandbox?: (request: SandboxExecRequest) => Promise<SandboxExecReceipt>;
  checkpointService?: WorkbenchCheckpointService;
  checkpointStore?: WorkbenchCheckpointStore;
  usePersistentStore?: boolean;
  workspacesRoot?: string;
  createDbBranch?: CreateCheckpointDbBranch;
}

const MAX_TELEMETRY_EVENTS = 100;
const MAX_FIELD_CHARS = 2048;

function redactTelemetryText(raw: string): string {
  return raw
    .replace(/Bearer\s+[A-Za-z0-9._-]+/gi, "Bearer [REDACTED]")
    .replace(/([?&](?:apikey|token|access_token|secret)=)[^&#\s]+/gi, "$1[REDACTED]")
    .replace(/eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g, "[REDACTED_JWT]")
    .slice(0, MAX_FIELD_CHARS);
}

async function defaultCreateDbBranch(input: {
  projectRef: string;
  checkpointId: string;
  label: string;
}): Promise<{ branchRef: string; cloneStrategy?: string; previewUrl?: string | null }> {
  const parent = await projectRepository.findByRef(input.projectRef);
  if (!parent) {
    throw new Error(`Parent project not found: ${input.projectRef}`);
  }
  const branchRef = crypto.randomUUID().replace(/-/g, "").slice(0, 20);
  const name = `cp-${input.checkpointId.replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 32)}`;
  await branchService.createBranch({
    parentRef: input.projectRef,
    branchRef,
    name,
    dataMode: "full_clone",
    cloneStrategy: "auto",
  });
  const cfg = normalizeProjectConfig(parent.config);
  const existingBranches = Array.isArray(cfg.branches) ? cfg.branches : [];
  await projectRepository.updateConfig(
    input.projectRef,
    mergeProjectConfig(parent.config, {
      branches: [
        ...existingBranches,
        {
          ref: branchRef,
          name,
          parent_ref: input.projectRef,
          status: "active",
          created_at: new Date().toISOString(),
          data_mode: "full_clone",
          clone_strategy: "auto",
        },
      ],
    }),
  );
  return {
    branchRef,
    cloneStrategy: "auto",
    previewUrl: resolveProjectApiUrl(branchRef, undefined),
  };
}

export function createAgentWorkbenchRoutes(deps: AgentWorkbenchRouteDeps = {}) {
  const authorize = deps.authorize ?? ((req, ref) => authMiddleware.requireProjectOrAdminAuth(req, ref));
  const inspectSandbox = deps.inspectSandbox ?? (() => inspectSandboxReadiness());
  const runSandbox = deps.runSandbox ?? ((req) => executeInSandbox(req));
  const checkpointStore =
    deps.checkpointStore
    ?? (deps.usePersistentStore
      ? new ProjectConfigWorkbenchCheckpointStore()
      : new InMemoryWorkbenchCheckpointStore());
  const checkpointService =
    deps.checkpointService
    ?? new WorkbenchCheckpointService(checkpointStore, {
      createDbBranch: deps.createDbBranch ?? defaultCreateDbBranch,
      restoreWorkspaceCode: async ({ projectRef, checkpoint }) => {
        await restoreAgentWorkspaceGitTree(projectRef, checkpoint.gitTreeSha, deps.workspacesRoot);
      },
    });
  const telemetryByProject = new Map<string, PreviewTelemetryEvent[]>();

  return new Elysia({ prefix: "/v1/projects/:ref/workbench" })
    .onBeforeHandle(async ({ params, request }) => {
      const authError = await authorize(request, params.ref);
      if (authError) return status(authError.status, authError.body);
    })
    .get("/status", {
      detail: { tags: ["applications"], summary: "Get AI workbench sandbox readiness, active checkpoint, and preview error count" },
    }, async ({ params }) => {
      const [sandbox, checkpoints] = await Promise.all([
        inspectSandbox(),
        checkpointService.list(params.ref),
      ]);
      const telemetry = telemetryByProject.get(params.ref) ?? [];
      return {
        project_ref: params.ref,
        sandbox,
        checkpoints_count: checkpoints.length,
        active_checkpoint: checkpoints.find((c) => c.status === "active") ?? null,
        telemetry_error_count: telemetry.length,
      };
    })
    .post("/sandbox/exec", {
      body: t.Object({
        workspace_dir: t.String(),
        command: t.Array(t.String(), { minItems: 1, maxItems: 64 }),
        allow_egress: t.Optional(t.Boolean()),
        cpu_limit: t.Optional(t.Number()),
        memory_mb: t.Optional(t.Number()),
        pids_limit: t.Optional(t.Number()),
        timeout_ms: t.Optional(t.Number()),
        env: t.Optional(t.Record(t.String(), t.String())),
      }),
      detail: { tags: ["applications"], summary: "Run build/test command inside strongly isolated sandbox (fails closed when disabled)" },
    }, async ({ params, body }) => {
      const readiness = await inspectSandbox();
      if (!readiness.ready) {
        return status(503, {
          error: readiness.reason ?? "Isolated agent sandbox is not ready",
          sandbox: readiness,
        });
      }
      try {
        const receipt = await runSandbox({
          projectRef: params.ref,
          workspaceDir: body.workspace_dir,
          command: body.command,
          allowEgress: body.allow_egress,
          cpuLimit: body.cpu_limit,
          memoryMb: body.memory_mb,
          pidsLimit: body.pids_limit,
          timeoutMs: body.timeout_ms,
          env: body.env,
        });
        return receipt;
      } catch (err) {
        return status(400, {
          error: err instanceof Error ? err.message : String(err),
        });
      }
    })
    .get("/files", {
      detail: { tags: ["applications"], summary: "List files in the project's agent Git workspace" },
    }, async ({ params }) => {
      try {
        const result = await listAgentWorkspaceFiles(params.ref, deps.workspacesRoot);
        return {
          project_ref: params.ref,
          files: result.files,
        };
      } catch (err) {
        return status(400, { error: err instanceof Error ? err.message : String(err) });
      }
    })
    .get("/files/content", {
      query: t.Object({ path: t.String() }),
      detail: { tags: ["applications"], summary: "Read a single file from the project's agent Git workspace" },
    }, async ({ params, query }) => {
      try {
        const file = await readAgentWorkspaceFile(params.ref, query.path, deps.workspacesRoot);
        return {
          project_ref: params.ref,
          ...file,
        };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (msg.includes("ENOENT") || msg.includes("no such file")) {
          return status(404, { error: `File not found: ${query.path}` });
        }
        return status(400, { error: msg });
      }
    })
    .post("/files/apply", {
      body: t.Object({
        edits: t.Array(
          t.Object({
            path: t.String(),
            content: t.String(),
          }),
          { minItems: 1, maxItems: 50 },
        ),
        label: t.Optional(t.String()),
        turn_id: t.Optional(t.String()),
        preview_url: t.Optional(t.Union([t.String(), t.Null()])),
        create_checkpoint: t.Optional(t.Boolean()),
        capture_db_branch: t.Optional(t.Boolean()),
      }),
      detail: { tags: ["applications"], summary: "Apply AI file edits into the project's Git workspace and optionally record a coupled checkpoint" },
    }, async ({ params, body }) => {
      try {
        const applied = await applyAgentWorkspaceEdits(
          params.ref,
          body.edits,
          body.label ? `chore(workbench): ${body.label}` : "chore(workbench): apply AI edits",
          deps.workspacesRoot,
        );
        let checkpoint = null;
        if (body.create_checkpoint !== false) {
          checkpoint = await checkpointService.create({
            projectRef: params.ref,
            label: body.label ?? `Apply ${applied.filesWritten.length} file edit(s)`,
            gitTreeSha: applied.gitTreeSha,
            gitCommitSha: applied.gitCommitSha,
            turnId: body.turn_id,
            filesChanged: applied.filesWritten,
            previewUrl: body.preview_url,
            captureDbBranch: body.capture_db_branch,
          });
        }
        return {
          project_ref: params.ref,
          files_written: applied.filesWritten,
          git_tree_sha: applied.gitTreeSha,
          git_commit_sha: applied.gitCommitSha,
          checkpoint,
        };
      } catch (err) {
        return status(400, { error: err instanceof Error ? err.message : String(err) });
      }
    })
    .get("/checkpoints", {
      detail: { tags: ["applications"], summary: "List coupled Code + DB workbench checkpoints" },
    }, async ({ params }) => {
      const checkpoints = await checkpointService.list(params.ref);
      return { project_ref: params.ref, checkpoints };
    })
    .post("/checkpoints", {
      body: t.Object({
        label: t.String(),
        git_tree_sha: t.Optional(t.String()),
        git_commit_sha: t.Optional(t.String()),
        turn_id: t.Optional(t.String()),
        files_changed: t.Optional(t.Array(t.String())),
        preview_url: t.Optional(t.Union([t.String(), t.Null()])),
        capture_db_branch: t.Optional(t.Boolean()),
      }),
      detail: { tags: ["applications"], summary: "Create a coupled Code + DB branch checkpoint" },
    }, async ({ params, body }) => {
      try {
        let gitTreeSha = body.git_tree_sha?.trim();
        let gitCommitSha = body.git_commit_sha?.trim();
        if (!gitTreeSha) {
          const captured = await captureAgentWorkspaceGitTree(params.ref, deps.workspacesRoot);
          gitTreeSha = captured.gitTreeSha;
          gitCommitSha = gitCommitSha || captured.gitCommitSha;
        }
        const checkpoint = await checkpointService.create({
          projectRef: params.ref,
          label: body.label,
          gitTreeSha,
          gitCommitSha,
          turnId: body.turn_id,
          filesChanged: body.files_changed,
          previewUrl: body.preview_url,
          captureDbBranch: body.capture_db_branch,
        });
        return { project_ref: params.ref, checkpoint };
      } catch (err) {
        return status(400, { error: err instanceof Error ? err.message : String(err) });
      }
    })
    .post("/checkpoints/:checkpointId/rollback", {
      body: t.Optional(t.Object({
        create_safety_checkpoint: t.Optional(t.Boolean()),
      })),
      detail: { tags: ["applications"], summary: "Rollback coupled Code + DB state to a previous checkpoint" },
    }, async ({ params, body }) => {
      try {
        return await checkpointService.rollback({
          projectRef: params.ref,
          checkpointId: params.checkpointId,
          createSafetyCheckpoint: body?.create_safety_checkpoint,
        });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (msg.includes("Checkpoint not found")) {
          return status(404, { error: msg });
        }
        return status(400, { error: msg });
      }
    })
    .get("/telemetry", {
      query: t.Object({ limit: t.Optional(t.String()) }),
      detail: { tags: ["applications"], summary: "List recent browser preview Console & Network error telemetry" },
    }, ({ params, query }) => {
      const list = telemetryByProject.get(params.ref) ?? [];
      const rawLimit = query.limit ? Number.parseInt(query.limit, 10) : 50;
      const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.min(rawLimit, MAX_TELEMETRY_EVENTS) : 50;
      return {
        project_ref: params.ref,
        total: list.length,
        events: list.slice(-limit).reverse(),
      };
    })
    .post("/telemetry", {
      body: t.Object({
        events: t.Array(
          t.Object({
            kind: t.Union([
              t.Literal("console_error"),
              t.Literal("console_warn"),
              t.Literal("runtime_exception"),
              t.Literal("unhandled_rejection"),
              t.Literal("network_error"),
            ]),
            message: t.String(),
            stack: t.Optional(t.String()),
            url: t.Optional(t.String()),
            method: t.Optional(t.String()),
            status: t.Optional(t.Number()),
            traceId: t.Optional(t.String()),
            timestamp: t.Optional(t.String()),
          }),
          { minItems: 1, maxItems: 50 },
        ),
      }),
      detail: { tags: ["applications"], summary: "Ingest browser live preview Console & Network errors" },
    }, ({ params, body }) => {
      const buffer = telemetryByProject.get(params.ref) ?? [];
      for (const item of body.events) {
        buffer.push({
          id: crypto.randomUUID(),
          kind: item.kind,
          message: redactTelemetryText(item.message),
          ...(item.stack ? { stack: redactTelemetryText(item.stack) } : {}),
          ...(item.url ? { url: redactTelemetryText(item.url) } : {}),
          ...(item.method ? { method: item.method.slice(0, 16) } : {}),
          ...(item.status !== undefined ? { status: item.status } : {}),
          ...(item.traceId ? { traceId: item.traceId.slice(0, 64) } : {}),
          timestamp: item.timestamp ?? new Date().toISOString(),
        });
      }
      const trimmed = buffer.slice(-MAX_TELEMETRY_EVENTS);
      telemetryByProject.set(params.ref, trimmed);
      return { accepted: body.events.length, total: trimmed.length };
    })
    .delete("/telemetry", {
      detail: { tags: ["applications"], summary: "Clear buffered preview telemetry events" },
    }, ({ params }) => {
      telemetryByProject.delete(params.ref);
      return { cleared: true };
    });
}

export const agentWorkbenchRoutes = createAgentWorkbenchRoutes({
  usePersistentStore: true,
});

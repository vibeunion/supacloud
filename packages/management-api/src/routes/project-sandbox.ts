import { Elysia, status, t } from "elysia";
import { config } from "../config";
import { requireProjectOrAdminAuth } from "../middleware/auth";
import {
  platformGovernanceService,
  type PlatformGovernanceService,
} from "../services/platform-governance.service";
import {
  tenantSandboxService,
  type SandboxLanguage,
  type TenantSandboxExecInput,
  type TenantSandboxService,
} from "../services/tenant-sandbox.service";
import { isAppError } from "../utils/errors";
import { verifyPlatformCapability } from "../utils/platform-capability";

export interface ProjectSandboxRoutesDependencies {
  service?: Pick<
    TenantSandboxService,
    "getStatus" | "execute" | "listExecutions" | "getExecution"
  >;
  governance?: Pick<PlatformGovernanceService, "guardExecution">;
  requireProject?: typeof requireProjectOrAdminAuth;
  capabilitySecret?: string;
}

const CAPABILITY_HEADER = "x-supacloud-capability";

const languageSchema = t.Union([
  t.Literal("python"),
  t.Literal("javascript"),
  t.Literal("typescript"),
  t.Literal("bash"),
]);

export function createProjectSandboxRoutes(dependencies: ProjectSandboxRoutesDependencies = {}) {
  const service = dependencies.service ?? tenantSandboxService;
  const governance = dependencies.governance ?? platformGovernanceService;
  const requireProject = dependencies.requireProject ?? requireProjectOrAdminAuth;
  const capabilitySecret = () => dependencies.capabilitySecret ?? config.platformCapabilitySecret;

  const authorize = async (request: Request, projectRef: string, allowCapability: boolean) => {
    if (allowCapability) {
      const capToken = request.headers.get(CAPABILITY_HEADER)?.trim();
      if (capToken) {
        const verified = verifyPlatformCapability(capabilitySecret(), capToken, {
          projectRef,
          scope: "sandbox",
        });
        if (verified.ok) return undefined;
        return { status: 401, body: { error: verified.error } };
      }
    }
    return await requireProject(request, projectRef);
  };

  const handleError = (error: unknown) => {
    if (isAppError(error)) return status(error.statusCode, error.toJSON());
    throw error;
  };

  return new Elysia({ prefix: "/v1/projects/:ref/sandbox" })
    .get("/status", {
      detail: { tags: ["sandbox"], summary: "Inspect isolated code execution sandbox readiness" },
    }, async ({ params, request }) => {
      const authError = await authorize(request, params.ref, true);
      if (authError) return status(authError.status, authError.body);
      try {
        return await service.getStatus(params.ref);
      } catch (error: unknown) {
        return handleError(error);
      }
    })
    .post("/exec", {
      body: t.Object({
        language: languageSchema,
        code: t.String({ minLength: 1 }),
        args: t.Optional(t.Array(t.String())),
        files: t.Optional(t.Array(t.Object({
          path: t.String({ minLength: 1 }),
          content: t.Optional(t.String()),
          content_base64: t.Optional(t.String()),
        }))),
        storage_inputs: t.Optional(t.Array(t.Object({
          bucket: t.String({ minLength: 1 }),
          path: t.String({ minLength: 1 }),
          dest_path: t.String({ minLength: 1 }),
        }))),
        storage_outputs: t.Optional(t.Array(t.Object({
          src_path: t.String({ minLength: 1 }),
          bucket: t.String({ minLength: 1 }),
          path: t.String({ minLength: 1 }),
          content_type: t.Optional(t.String()),
        }))),
        env: t.Optional(t.Record(t.String(), t.String())),
        allow_egress: t.Optional(t.Boolean()),
        cpu_limit: t.Optional(t.Number({ minimum: 0.25, maximum: 4 })),
        memory_mb: t.Optional(t.Integer({ minimum: 128, maximum: 4096 })),
        timeout_ms: t.Optional(t.Integer({ minimum: 1000, maximum: 180000 })),
        image: t.Optional(t.String({ minLength: 1 })),
      }, { additionalProperties: false }),
      detail: { tags: ["sandbox"], summary: "Execute untrusted code inside an isolated tenant sandbox" },
    }, async ({ params, request, body }) => {
      const authError = await authorize(request, params.ref, true);
      if (authError) return status(authError.status, authError.body);
      try {
        const input: TenantSandboxExecInput = {
          ...(body as unknown as Omit<TenantSandboxExecInput, "language">),
          language: body.language as SandboxLanguage,
        };
        return await governance.guardExecution(
          params.ref,
          "sandbox",
          () => service.execute(params.ref, input),
          { allowDbFallback: true },
        );
      } catch (error: unknown) {
        return handleError(error);
      }
    })
    .get("/executions", {
      query: t.Object({ limit: t.Optional(t.Numeric()) }),
      detail: { tags: ["sandbox"], summary: "List recent sandbox execution receipts" },
    }, async ({ params, request, query }) => {
      const authError = await authorize(request, params.ref, false);
      if (authError) return status(authError.status, authError.body);
      try {
        const executions = await service.listExecutions(
          params.ref,
          query.limit !== undefined ? Number(query.limit) : 30,
        );
        return { project_ref: params.ref, executions };
      } catch (error: unknown) {
        return handleError(error);
      }
    })
    .get("/executions/:execId", {
      detail: { tags: ["sandbox"], summary: "Get a sandbox execution receipt by ID" },
    }, async ({ params, request }) => {
      const authError = await authorize(request, params.ref, false);
      if (authError) return status(authError.status, authError.body);
      try {
        return await service.getExecution(params.ref, params.execId);
      } catch (error: unknown) {
        return handleError(error);
      }
    });
}

export const projectSandboxRoutes = createProjectSandboxRoutes();

import { Elysia, status, t } from "elysia";
import { config } from "../config";
import { requireProjectOrAdminAuth } from "../middleware/auth";
import {
  platformGovernanceService,
  type PlatformGovernanceService,
} from "../services/platform-governance.service";
import {
  projectMcpGatewayService,
  type McpToolTargetKind,
  type ProjectMcpGatewayService,
} from "../services/project-mcp-gateway.service";
import { isAppError } from "../utils/errors";
import { verifyPlatformCapability } from "../utils/platform-capability";

export interface ProjectMcpRoutesDependencies {
  service?: Pick<
    ProjectMcpGatewayService,
    "listTools" | "upsertTool" | "deleteTool" | "handleJsonRpc"
  >;
  governance?: Pick<PlatformGovernanceService, "guardExecution">;
  requireProject?: typeof requireProjectOrAdminAuth;
  capabilitySecret?: string;
}

const CAPABILITY_HEADER = "x-supacloud-capability";

export function createProjectMcpRoutes(dependencies: ProjectMcpRoutesDependencies = {}) {
  const service = dependencies.service ?? projectMcpGatewayService;
  const governance = dependencies.governance ?? platformGovernanceService;
  const requireProject = dependencies.requireProject ?? requireProjectOrAdminAuth;
  const capabilitySecret = () => dependencies.capabilitySecret ?? config.platformCapabilitySecret;

  const authorize = async (request: Request, projectRef: string, allowCapability: boolean) => {
    if (allowCapability) {
      const capToken = request.headers.get(CAPABILITY_HEADER)?.trim();
      if (capToken) {
        const verified = verifyPlatformCapability(capabilitySecret(), capToken, {
          projectRef,
          scope: "mcp",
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

  return new Elysia({ prefix: "/v1/projects/:ref/mcp" })
    .get("/tools", {
      detail: { tags: ["mcp", "ai"], summary: "List registered remote MCP tools for project" },
    }, async ({ params, request }) => {
      const authError = await authorize(request, params.ref, true);
      if (authError) return status(authError.status, authError.body);
      try {
        const tools = await service.listTools(params.ref);
        return { project_ref: params.ref, tools };
      } catch (error: unknown) {
        return handleError(error);
      }
    })
    .put("/tools/:toolName", {
      body: t.Object({
        description: t.Optional(t.String()),
        target_kind: t.Union([
          t.Literal("edge_function"),
          t.Literal("search_collection"),
          t.Literal("prompt"),
          t.Literal("sandbox"),
        ]),
        target_config: t.Optional(t.Record(t.String(), t.Unknown())),
        input_schema: t.Optional(t.Record(t.String(), t.Unknown())),
        enabled: t.Optional(t.Boolean()),
      }, { additionalProperties: false }),
      detail: { tags: ["mcp", "ai"], summary: "Register or update a remote MCP tool binding" },
    }, async ({ params, request, body }) => {
      const authError = await authorize(request, params.ref, false);
      if (authError) return status(authError.status, authError.body);
      try {
        return await service.upsertTool(params.ref, params.toolName, {
          ...body,
          target_kind: body.target_kind as McpToolTargetKind,
        });
      } catch (error: unknown) {
        return handleError(error);
      }
    })
    .delete("/tools/:toolName", {
      detail: { tags: ["mcp", "ai"], summary: "Delete a registered MCP tool" },
    }, async ({ params, request }) => {
      const authError = await authorize(request, params.ref, false);
      if (authError) return status(authError.status, authError.body);
      try {
        return await service.deleteTool(params.ref, params.toolName);
      } catch (error: unknown) {
        return handleError(error);
      }
    })
    .post("", {
      body: t.Object({
        jsonrpc: t.Optional(t.String()),
        id: t.Optional(t.Union([t.String(), t.Number(), t.Null()])),
        method: t.String({ minLength: 1 }),
        params: t.Optional(t.Record(t.String(), t.Unknown())),
      }, { additionalProperties: false }),
      detail: { tags: ["mcp", "ai"], summary: "Handle JSON-RPC 2.0 MCP initialize / tools/list / tools/call" },
    }, async ({ params, request, body }) => {
      const authError = await authorize(request, params.ref, true);
      if (authError) return status(authError.status, authError.body);
      try {
        if (body.method === "tools/call") {
          return await governance.guardExecution(
            params.ref,
            "mcp",
            () => service.handleJsonRpc(params.ref, body),
            { allowDbFallback: true },
          );
        }
        return await service.handleJsonRpc(params.ref, body);
      } catch (error: unknown) {
        return handleError(error);
      }
    });
}

export const projectMcpRoutes = createProjectMcpRoutes();

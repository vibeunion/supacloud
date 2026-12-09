import { Elysia, status, t } from "elysia";
import { config } from "../config";
import { requireProjectOrAdminAuth } from "../middleware/auth";
import {
  projectAiGatewayService,
  type ChatCompletionRequestInput,
  type EmbeddingsRequestInput,
  type ProjectAiGatewayConfigPatch,
  type ProjectAiGatewayService,
} from "../services/project-ai-gateway.service";
import {
  platformGovernanceService,
  type PlatformGovernanceService,
} from "../services/platform-governance.service";
import { isAppError } from "../utils/errors";
import { verifyPlatformCapability } from "../utils/platform-capability";

export interface ProjectAiRoutesDependencies {
  service?: Pick<
    ProjectAiGatewayService,
    "getConfigStatus" | "updateConfig" | "chatCompletions" | "embeddings" | "getUsageReport"
  > & Partial<Pick<
    ProjectAiGatewayService,
    | "clearSemanticCache"
    | "listPrompts"
    | "upsertPrompt"
    | "getPromptHistory"
    | "rollbackPrompt"
    | "deletePrompt"
    | "renderPrompt"
  >>;
  governance?: Pick<PlatformGovernanceService, "guardExecution">;
  requireProject?: typeof requireProjectOrAdminAuth;
  capabilitySecret?: string;
}

const CAPABILITY_HEADER = "x-supacloud-capability";

export function createProjectAiRoutes(dependencies: ProjectAiRoutesDependencies = {}) {
  const service = dependencies.service ?? projectAiGatewayService;
  const governance = dependencies.governance ?? platformGovernanceService;
  const requireProject = dependencies.requireProject ?? requireProjectOrAdminAuth;
  const capabilitySecret = () => dependencies.capabilitySecret ?? config.platformCapabilitySecret;

  const authorize = async (
    request: Request,
    projectRef: string,
    allowCapability: boolean,
  ) => {
    if (allowCapability) {
      const capToken = request.headers.get(CAPABILITY_HEADER)?.trim();
      if (capToken) {
        const verified = verifyPlatformCapability(capabilitySecret(), capToken, {
          projectRef,
          scope: "ai",
        });
        if (verified.ok) return undefined;
        return { status: 401, body: { error: verified.error } };
      }
    }
    return await requireProject(request, projectRef);
  };

  const handleError = (error: unknown) => {
    if (isAppError(error)) {
      return status(error.statusCode, error.toJSON());
    }
    throw error;
  };

  return new Elysia({ prefix: "/v1/projects/:ref/ai" })
    .get("/config", {
      detail: { tags: ["ai"], summary: "Get project AI Gateway config, budgets, providers, and usage" },
    }, async ({ params, request }) => {
      const authError = await authorize(request, params.ref, false);
      if (authError) return status(authError.status, authError.body);
      try {
        return await service.getConfigStatus(params.ref);
      } catch (error: unknown) {
        return handleError(error);
      }
    })
    .put("/config", {
      body: t.Object({
        enabled: t.Optional(t.Boolean()),
        default_provider: t.Optional(t.String({ minLength: 1 })),
        default_model: t.Optional(t.String({ minLength: 1 })),
        fallback_providers: t.Optional(t.Array(t.String())),
        allowed_models: t.Optional(t.Array(t.String())),
        rpm_limit: t.Optional(t.Integer({ minimum: 1, maximum: 10000 })),
        daily_token_budget: t.Optional(t.Union([t.Integer({ minimum: 0 }), t.Null()])),
        monthly_token_budget: t.Optional(t.Union([t.Integer({ minimum: 0 }), t.Null()])),
        daily_cost_microunits_budget: t.Optional(t.Union([t.Integer({ minimum: 0 }), t.Null()])),
        monthly_cost_microunits_budget: t.Optional(t.Union([t.Integer({ minimum: 0 }), t.Null()])),
        redact_pii: t.Optional(t.Boolean()),
        metering_feature_key: t.Optional(t.Union([t.String({ minLength: 1 }), t.Null()])),
        metering_enforce_entitlement: t.Optional(t.Boolean()),
        semantic_cache_enabled: t.Optional(t.Boolean()),
        semantic_cache_ttl_sec: t.Optional(t.Integer({ minimum: 10, maximum: 2592000 })),
        semantic_cache_threshold: t.Optional(t.Number({ minimum: 0.5, maximum: 0.999 })),
        providers: t.Optional(t.Record(t.String(), t.Union([t.Record(t.String(), t.Unknown()), t.Null()]))),
      }, { additionalProperties: false }),
      detail: { tags: ["ai"], summary: "Update project AI Gateway providers, budgets, and encrypted keys" },
    }, async ({ params, request, body }) => {
      const authError = await authorize(request, params.ref, false);
      if (authError) return status(authError.status, authError.body);
      try {
        return await service.updateConfig(params.ref, body as ProjectAiGatewayConfigPatch);
      } catch (error: unknown) {
        return handleError(error);
      }
    })
    .get("/usage", {
      query: t.Object({
        limit: t.Optional(t.Numeric()),
      }),
      detail: { tags: ["ai"], summary: "Get project AI Gateway daily/monthly usage summary and ledger entries" },
    }, async ({ params, request, query }) => {
      const authError = await authorize(request, params.ref, false);
      if (authError) return status(authError.status, authError.body);
      try {
        return await service.getUsageReport(
          params.ref,
          query.limit !== undefined ? Number(query.limit) : 100,
        );
      } catch (error: unknown) {
        return handleError(error);
      }
    })
    .post("/chat/completions", {
      body: t.Object({
        provider: t.Optional(t.String({ minLength: 1 })),
        model: t.Optional(t.String({ minLength: 1 })),
        messages: t.Array(t.Record(t.String(), t.Unknown()), { minItems: 1 }),
        stream: t.Optional(t.Boolean()),
        temperature: t.Optional(t.Number()),
        max_tokens: t.Optional(t.Integer({ minimum: 1 })),
        top_p: t.Optional(t.Number()),
      }, { additionalProperties: true }),
      detail: { tags: ["ai"], summary: "Invoke project AI Gateway chat completions (with SSE metering and budget guards)" },
    }, async ({ params, request, body }) => {
      const authError = await authorize(request, params.ref, true);
      if (authError) return status(authError.status, authError.body);
      try {
        const record = body as Record<string, unknown>;
        const { provider, model, messages, stream, temperature, max_tokens, top_p, subject_id, ...extra } = record;
        const headerSubject = request.headers.get("x-supacloud-subject-id")?.trim();
        const payload: ChatCompletionRequestInput = {
          provider: typeof provider === "string" ? provider : undefined,
          model: typeof model === "string" ? model : undefined,
          messages: messages as Array<Record<string, unknown>>,
          stream: typeof stream === "boolean" ? stream : undefined,
          temperature: typeof temperature === "number" ? temperature : undefined,
          max_tokens: typeof max_tokens === "number" ? max_tokens : undefined,
          top_p: typeof top_p === "number" ? top_p : undefined,
          subject_id: typeof subject_id === "string" && subject_id.trim() ? subject_id.trim() : headerSubject || undefined,
          cache_bypass: typeof extra["cache_bypass"] === "boolean" ? extra["cache_bypass"] : undefined,
          extra,
        };
        return await governance.guardExecution(
          params.ref,
          "ai",
          () => service.chatCompletions(params.ref, payload),
          { allowDbFallback: true },
        );
      } catch (error: unknown) {
        return handleError(error);
      }
    })
    .post("/embeddings", {
      body: t.Object({
        provider: t.Optional(t.String({ minLength: 1 })),
        model: t.Optional(t.String({ minLength: 1 })),
        input: t.Union([
          t.String({ minLength: 1 }),
          t.Array(t.String(), { minItems: 1 }),
          t.Array(t.Number(), { minItems: 1 }),
          t.Array(t.Array(t.Number()), { minItems: 1 }),
        ]),
        dimensions: t.Optional(t.Integer({ minimum: 1 })),
        encoding_format: t.Optional(t.String()),
        subject_id: t.Optional(t.String({ minLength: 1 })),
      }, { additionalProperties: false }),
      detail: { tags: ["ai"], summary: "Invoke project AI Gateway embeddings (with budget guards and metering)" },
    }, async ({ params, request, body }) => {
      const authError = await authorize(request, params.ref, true);
      if (authError) return status(authError.status, authError.body);
      try {
        const headerSubject = request.headers.get("x-supacloud-subject-id")?.trim();
        return await governance.guardExecution(
          params.ref,
          "ai",
          () => service.embeddings(params.ref, {
            ...(body as EmbeddingsRequestInput),
            subject_id: (body as { subject_id?: string }).subject_id ?? (headerSubject || undefined),
          }),
          { allowDbFallback: true },
        );
      } catch (error: unknown) {
        return handleError(error);
      }
    })
    .delete("/cache", {
      query: t.Object({ model: t.Optional(t.String()) }),
      detail: { tags: ["ai"], summary: "Clear AI Gateway semantic cache entries" },
    }, async ({ params, request, query }) => {
      const authError = await authorize(request, params.ref, false);
      if (authError) return status(authError.status, authError.body);
      try {
        const fn = service.clearSemanticCache?.bind(service)
          ?? projectAiGatewayService.clearSemanticCache.bind(projectAiGatewayService);
        return await fn(params.ref, query.model);
      } catch (error: unknown) {
        return handleError(error);
      }
    })
    .get("/prompts", {
      detail: { tags: ["ai"], summary: "List versioned AI prompts for project" },
    }, async ({ params, request }) => {
      const authError = await authorize(request, params.ref, true);
      if (authError) return status(authError.status, authError.body);
      try {
        const fn = service.listPrompts?.bind(service)
          ?? projectAiGatewayService.listPrompts.bind(projectAiGatewayService);
        const prompts = await fn(params.ref);
        return { project_ref: params.ref, prompts };
      } catch (error: unknown) {
        return handleError(error);
      }
    })
    .put("/prompts/:name", {
      body: t.Object({
        template: t.String({ minLength: 1 }),
        description: t.Optional(t.Union([t.String(), t.Null()])),
        system_prompt: t.Optional(t.Union([t.String(), t.Null()])),
        model_override: t.Optional(t.Union([t.String(), t.Null()])),
        variables: t.Optional(t.Array(t.String())),
        rollout_percentage: t.Optional(t.Integer({ minimum: 0, maximum: 100 })),
        canary_template: t.Optional(t.Union([t.String(), t.Null()])),
      }, { additionalProperties: false }),
      detail: { tags: ["ai"], summary: "Create or update a versioned AI prompt template" },
    }, async ({ params, request, body }) => {
      const authError = await authorize(request, params.ref, false);
      if (authError) return status(authError.status, authError.body);
      try {
        const fn = service.upsertPrompt?.bind(service)
          ?? projectAiGatewayService.upsertPrompt.bind(projectAiGatewayService);
        return await fn(params.ref, params.name, body);
      } catch (error: unknown) {
        return handleError(error);
      }
    })
    .get("/prompts/:name/history", {
      query: t.Object({ limit: t.Optional(t.Numeric()) }),
      detail: { tags: ["ai"], summary: "List version history for an AI prompt" },
    }, async ({ params, request, query }) => {
      const authError = await authorize(request, params.ref, false);
      if (authError) return status(authError.status, authError.body);
      try {
        const fn = service.getPromptHistory?.bind(service)
          ?? projectAiGatewayService.getPromptHistory.bind(projectAiGatewayService);
        const history = await fn(params.ref, params.name, query.limit !== undefined ? Number(query.limit) : 20);
        return { project_ref: params.ref, name: params.name, history };
      } catch (error: unknown) {
        return handleError(error);
      }
    })
    .post("/prompts/:name/rollback", {
      body: t.Object({ version: t.Integer({ minimum: 1 }) }, { additionalProperties: false }),
      detail: { tags: ["ai"], summary: "Rollback an AI prompt to a previous version" },
    }, async ({ params, request, body }) => {
      const authError = await authorize(request, params.ref, false);
      if (authError) return status(authError.status, authError.body);
      try {
        const fn = service.rollbackPrompt?.bind(service)
          ?? projectAiGatewayService.rollbackPrompt.bind(projectAiGatewayService);
        return await fn(params.ref, params.name, body.version);
      } catch (error: unknown) {
        return handleError(error);
      }
    })
    .post("/prompts/:name/render", {
      body: t.Object({
        variables: t.Optional(t.Record(t.String(), t.Unknown())),
        subject_key: t.Optional(t.String()),
      }, { additionalProperties: false }),
      detail: { tags: ["ai"], summary: "Render an AI prompt template with canary rollout evaluation" },
    }, async ({ params, request, body }) => {
      const authError = await authorize(request, params.ref, true);
      if (authError) return status(authError.status, authError.body);
      try {
        const fn = service.renderPrompt?.bind(service)
          ?? projectAiGatewayService.renderPrompt.bind(projectAiGatewayService);
        return await fn(params.ref, params.name, body.variables ?? {}, body.subject_key);
      } catch (error: unknown) {
        return handleError(error);
      }
    })
    .delete("/prompts/:name", {
      detail: { tags: ["ai"], summary: "Delete an AI prompt" },
    }, async ({ params, request }) => {
      const authError = await authorize(request, params.ref, false);
      if (authError) return status(authError.status, authError.body);
      try {
        const fn = service.deletePrompt?.bind(service)
          ?? projectAiGatewayService.deletePrompt.bind(projectAiGatewayService);
        return await fn(params.ref, params.name);
      } catch (error: unknown) {
        return handleError(error);
      }
    });
}

export const projectAiRoutes = createProjectAiRoutes();

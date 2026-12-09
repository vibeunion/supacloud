import { Elysia, status, t } from "elysia";
import { config } from "../config";
import { requireProjectOrAdminAuth } from "../middleware/auth";
import {
  platformGovernanceService,
  type PlatformGovernanceService,
} from "../services/platform-governance.service";
import {
  userConnectionsService,
  type BuiltinOAuthProviderKey,
  type UpsertOAuthProviderInput,
  type UserConnectionsService,
} from "../services/user-connections.service";
import { isAppError } from "../utils/errors";
import { verifyPlatformCapability } from "../utils/platform-capability";

export interface ProjectConnectionsRoutesDependencies {
  service?: Pick<
    UserConnectionsService,
    | "upsertProvider"
    | "listProviders"
    | "deleteProvider"
    | "startAuthorization"
    | "completeCallback"
    | "listConnections"
    | "getAccessToken"
    | "proxyRequest"
    | "revokeConnection"
  >;
  governance?: Pick<PlatformGovernanceService, "guardExecution">;
  requireProject?: typeof requireProjectOrAdminAuth;
  capabilitySecret?: string;
}

const CAPABILITY_HEADER = "x-supacloud-capability";

const providerKindSchema = t.Union([
  t.Literal("github"),
  t.Literal("google"),
  t.Literal("slack"),
  t.Literal("notion"),
  t.Literal("linear"),
  t.Literal("feishu"),
  t.Literal("dingtalk"),
  t.Literal("stripe_connect"),
  t.Literal("custom"),
]);

export function createProjectConnectionRoutes(dependencies: ProjectConnectionsRoutesDependencies = {}) {
  const service = dependencies.service ?? userConnectionsService;
  const governance = dependencies.governance ?? platformGovernanceService;
  const requireProject = dependencies.requireProject ?? requireProjectOrAdminAuth;
  const capabilitySecret = () => dependencies.capabilitySecret ?? config.platformCapabilitySecret;

  const authorize = async (request: Request, projectRef: string, allowCapability: boolean) => {
    if (allowCapability) {
      const capToken = request.headers.get(CAPABILITY_HEADER)?.trim();
      if (capToken) {
        const verified = verifyPlatformCapability(capabilitySecret(), capToken, {
          projectRef,
          scope: "connections",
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

  return new Elysia({ prefix: "/v1/projects/:ref/connections" })
    .get("/providers", {
      detail: { tags: ["connections"], summary: "List configured OAuth connection providers for end-users" },
    }, async ({ params, request }) => {
      const authError = await authorize(request, params.ref, false);
      if (authError) return status(authError.status, authError.body);
      try {
        const providers = await service.listProviders(params.ref);
        return { project_ref: params.ref, providers };
      } catch (error: unknown) {
        return handleError(error);
      }
    })
    .put("/providers/:providerKey", {
      body: t.Object({
        provider_kind: t.Optional(providerKindSchema),
        client_id: t.String({ minLength: 1 }),
        client_secret: t.Optional(t.String()),
        authorize_url: t.Optional(t.String()),
        token_url: t.Optional(t.String()),
        scopes: t.Optional(t.Array(t.String())),
        redirect_uri: t.Optional(t.Union([t.String(), t.Null()])),
        pkce_enabled: t.Optional(t.Boolean()),
      }, { additionalProperties: false }),
      detail: { tags: ["connections"], summary: "Register or update an end-user OAuth connection provider" },
    }, async ({ params, request, body }) => {
      const authError = await authorize(request, params.ref, false);
      if (authError) return status(authError.status, authError.body);
      try {
        const input: UpsertOAuthProviderInput = {
          ...(body as Omit<UpsertOAuthProviderInput, "provider_kind">),
          provider_kind: body.provider_kind as BuiltinOAuthProviderKey | undefined,
        };
        return await service.upsertProvider(params.ref, params.providerKey, input);
      } catch (error: unknown) {
        return handleError(error);
      }
    })
    .delete("/providers/:providerKey", {
      detail: { tags: ["connections"], summary: "Delete an OAuth connection provider" },
    }, async ({ params, request }) => {
      const authError = await authorize(request, params.ref, false);
      if (authError) return status(authError.status, authError.body);
      try {
        return await service.deleteProvider(params.ref, params.providerKey);
      } catch (error: unknown) {
        return handleError(error);
      }
    })
    .post("/authorize", {
      body: t.Object({
        user_id: t.String({ minLength: 1 }),
        provider_key: t.String({ minLength: 1 }),
        redirect_uri: t.Optional(t.String({ minLength: 1 })),
        scopes: t.Optional(t.Array(t.String())),
        state_ttl_sec: t.Optional(t.Integer({ minimum: 60, maximum: 3600 })),
        metadata: t.Optional(t.Record(t.String(), t.Unknown())),
      }, { additionalProperties: false }),
      detail: { tags: ["connections"], summary: "Start an OAuth + PKCE connection flow for an end-user" },
    }, async ({ params, request, body }) => {
      const authError = await authorize(request, params.ref, true);
      if (authError) return status(authError.status, authError.body);
      try {
        return await governance.guardExecution(
          params.ref,
          "connections",
          () => service.startAuthorization(params.ref, body),
          { allowDbFallback: true },
        );
      } catch (error: unknown) {
        return handleError(error);
      }
    })
    .post("/callback", {
      body: t.Object({
        state: t.String({ minLength: 1 }),
        code: t.String({ minLength: 1 }),
        external_account_id: t.Optional(t.String()),
      }, { additionalProperties: false }),
      detail: { tags: ["connections"], summary: "Exchange OAuth authorization code and store KMS-encrypted tokens" },
    }, async ({ params, request, body }) => {
      const authError = await authorize(request, params.ref, true);
      if (authError) return status(authError.status, authError.body);
      try {
        return await governance.guardExecution(
          params.ref,
          "connections",
          () => service.completeCallback(params.ref, body),
          { allowDbFallback: true },
        );
      } catch (error: unknown) {
        return handleError(error);
      }
    })
    .get("/", {
      query: t.Object({
        user_id: t.Optional(t.String()),
        provider_key: t.Optional(t.String()),
        limit: t.Optional(t.Numeric()),
      }),
      detail: { tags: ["connections"], summary: "List stored end-user OAuth connections" },
    }, async ({ params, request, query }) => {
      const authError = await authorize(request, params.ref, true);
      if (authError) return status(authError.status, authError.body);
      try {
        const connections = await service.listConnections(params.ref, {
          user_id: query.user_id,
          provider_key: query.provider_key,
          limit: query.limit !== undefined ? Number(query.limit) : undefined,
        });
        return { project_ref: params.ref, connections };
      } catch (error: unknown) {
        return handleError(error);
      }
    })
    .post("/token", {
      body: t.Object({
        user_id: t.String({ minLength: 1 }),
        provider_key: t.String({ minLength: 1 }),
        min_ttl_sec: t.Optional(t.Integer({ minimum: 0, maximum: 3600 })),
        force_refresh: t.Optional(t.Boolean()),
      }, { additionalProperties: false }),
      detail: { tags: ["connections"], summary: "Fetch (and safely lock-refresh) a short-lived user access token" },
    }, async ({ params, request, body }) => {
      const authError = await authorize(request, params.ref, true);
      if (authError) return status(authError.status, authError.body);
      try {
        return await governance.guardExecution(
          params.ref,
          "connections",
          () => service.getAccessToken(params.ref, body),
          { allowDbFallback: true },
        );
      } catch (error: unknown) {
        return handleError(error);
      }
    })
    .post("/proxy", {
      body: t.Object({
        user_id: t.String({ minLength: 1 }),
        provider_key: t.String({ minLength: 1 }),
        url: t.String({ minLength: 1 }),
        method: t.Optional(t.String()),
        headers: t.Optional(t.Record(t.String(), t.String())),
        body: t.Optional(t.Union([t.String(), t.Record(t.String(), t.Unknown()), t.Null()])),
      }, { additionalProperties: false }),
      detail: { tags: ["connections"], summary: "Proxy an authenticated third-party API request without exposing tokens" },
    }, async ({ params, request, body }) => {
      const authError = await authorize(request, params.ref, true);
      if (authError) return status(authError.status, authError.body);
      try {
        return await governance.guardExecution(
          params.ref,
          "connections",
          () => service.proxyRequest(params.ref, body),
          { allowDbFallback: true },
        );
      } catch (error: unknown) {
        return handleError(error);
      }
    })
    .delete("/:connectionId", {
      detail: { tags: ["connections"], summary: "Revoke an end-user OAuth connection" },
    }, async ({ params, request }) => {
      const authError = await authorize(request, params.ref, true);
      if (authError) return status(authError.status, authError.body);
      try {
        return await service.revokeConnection(params.ref, params.connectionId);
      } catch (error: unknown) {
        return handleError(error);
      }
    });
}

export const projectConnectionRoutes = createProjectConnectionRoutes();

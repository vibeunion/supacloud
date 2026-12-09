import { Elysia, status, t } from "elysia";
import { requireProjectOrAdminAuth } from "../middleware/auth";
import {
  edgeRoutingInternals,
  edgeRoutingPrimitivesService,
  type EdgeRoutingPrimitivesService,
} from "../services/edge-routing-primitives.service";
import { isAppError } from "../utils/errors";

export interface ProjectLinkRoutesDependencies {
  service?: Pick<
    EdgeRoutingPrimitivesService,
    | "listShortLinks"
    | "upsertShortLink"
    | "deleteShortLink"
    | "resolveShortLink"
    | "listRedirectRules"
    | "upsertRedirectRule"
    | "deleteRedirectRule"
    | "evaluateRedirect"
    | "purgeCache"
    | "listCachePurges"
  >;
  requireProject?: typeof requireProjectOrAdminAuth;
}

export function createProjectLinkRoutes(dependencies: ProjectLinkRoutesDependencies = {}) {
  const service = dependencies.service ?? edgeRoutingPrimitivesService;
  const requireProject = dependencies.requireProject ?? requireProjectOrAdminAuth;

  const handleError = (error: unknown) => {
    if (isAppError(error)) {
      return status(error.statusCode, error.toJSON());
    }
    throw error;
  };

  return new Elysia({ prefix: "/v1/projects/:ref" })
    .get("/geoip", {
      query: t.Object({ ip: t.Optional(t.String()) }),
      detail: { tags: ["routing", "geoip"], summary: "Resolve offline GeoIP metadata for client or explicit IP" },
    }, async ({ request, query }) => {
      try {
        const targetIp = query.ip?.trim() || edgeRoutingInternals.extractClientIp(request);
        return edgeRoutingInternals.lookupGeoIp(targetIp);
      } catch (error: unknown) {
        return handleError(error);
      }
    })
    .get("/links", {
      detail: { tags: ["routing", "links"], summary: "List managed short links for project" },
    }, async ({ params, request }) => {
      const authError = await requireProject(request, params.ref);
      if (authError) return status(authError.status, authError.body);
      try {
        const links = await service.listShortLinks(params.ref);
        return { project_ref: params.ref, links };
      } catch (error: unknown) {
        return handleError(error);
      }
    })
    .post("/links", {
      body: t.Object({
        slug: t.Optional(t.String({ minLength: 1, maxLength: 128 })),
        target_url: t.String({ minLength: 1, maxLength: 4096 }),
        status_code: t.Optional(t.Integer()),
        expires_at: t.Optional(t.Union([t.String(), t.Null()])),
        metadata: t.Optional(t.Record(t.String(), t.Unknown())),
      }, { additionalProperties: false }),
      detail: { tags: ["routing", "links"], summary: "Create or update a tracked short link" },
    }, async ({ params, request, body }) => {
      const authError = await requireProject(request, params.ref);
      if (authError) return status(authError.status, authError.body);
      try {
        return await service.upsertShortLink(params.ref, body);
      } catch (error: unknown) {
        return handleError(error);
      }
    })
    .delete("/links/:slug", {
      detail: { tags: ["routing", "links"], summary: "Delete a managed short link" },
    }, async ({ params, request }) => {
      const authError = await requireProject(request, params.ref);
      if (authError) return status(authError.status, authError.body);
      try {
        return await service.deleteShortLink(params.ref, params.slug);
      } catch (error: unknown) {
        return handleError(error);
      }
    })
    .get("/links/r/:slug", {
      detail: { tags: ["routing", "links"], summary: "Resolve a tracked short link and respond with HTTP redirect" },
    }, async ({ params }) => {
      try {
        const resolved = await service.resolveShortLink(params.ref, params.slug);
        return new Response(null, {
          status: resolved.status_code,
          headers: {
            location: resolved.target_url,
            "x-supacloud-short-link": resolved.slug,
            "cache-control": "no-store",
          },
        });
      } catch (error: unknown) {
        return handleError(error);
      }
    })
    .get("/redirects", {
      detail: { tags: ["routing", "redirects"], summary: "List managed URL redirect rules for project" },
    }, async ({ params, request }) => {
      const authError = await requireProject(request, params.ref);
      if (authError) return status(authError.status, authError.body);
      try {
        const rules = await service.listRedirectRules(params.ref);
        return { project_ref: params.ref, rules };
      } catch (error: unknown) {
        return handleError(error);
      }
    })
    .post("/redirects", {
      body: t.Object({
        id: t.Optional(t.String()),
        source_pattern: t.String({ minLength: 1, maxLength: 512 }),
        target_template: t.String({ minLength: 1, maxLength: 4096 }),
        status_code: t.Optional(t.Integer()),
        priority: t.Optional(t.Integer()),
        enabled: t.Optional(t.Boolean()),
      }, { additionalProperties: false }),
      detail: { tags: ["routing", "redirects"], summary: "Create or update a managed URL redirect rule" },
    }, async ({ params, request, body }) => {
      const authError = await requireProject(request, params.ref);
      if (authError) return status(authError.status, authError.body);
      try {
        return await service.upsertRedirectRule(params.ref, body);
      } catch (error: unknown) {
        return handleError(error);
      }
    })
    .delete("/redirects/:ruleId", {
      detail: { tags: ["routing", "redirects"], summary: "Delete a managed URL redirect rule" },
    }, async ({ params, request }) => {
      const authError = await requireProject(request, params.ref);
      if (authError) return status(authError.status, authError.body);
      try {
        return await service.deleteRedirectRule(params.ref, params.ruleId);
      } catch (error: unknown) {
        return handleError(error);
      }
    })
    .post("/redirects/match", {
      body: t.Object({
        path: t.String({ minLength: 1, maxLength: 2048 }),
      }, { additionalProperties: false }),
      detail: { tags: ["routing", "redirects"], summary: "Test a request path against configured redirect rules" },
    }, async ({ params, request, body }) => {
      const authError = await requireProject(request, params.ref);
      if (authError) return status(authError.status, authError.body);
      try {
        return await service.evaluateRedirect(params.ref, body.path);
      } catch (error: unknown) {
        return handleError(error);
      }
    })
    .post("/cache/purge", {
      body: t.Object({
        urls: t.Optional(t.Array(t.String())),
        prefixes: t.Optional(t.Array(t.String())),
        tags: t.Optional(t.Array(t.String())),
        purge_all: t.Optional(t.Boolean()),
        webhook_url: t.Optional(t.String()),
      }, { additionalProperties: false }),
      detail: { tags: ["routing", "cache"], summary: "Purge edge/CDN cache keys by URL, prefix, tag, or all" },
    }, async ({ params, request, body }) => {
      const authError = await requireProject(request, params.ref);
      if (authError) return status(authError.status, authError.body);
      try {
        return await service.purgeCache(params.ref, body);
      } catch (error: unknown) {
        return handleError(error);
      }
    })
    .get("/cache/purges", {
      query: t.Object({ limit: t.Optional(t.Numeric()) }),
      detail: { tags: ["routing", "cache"], summary: "List recent edge cache purge records" },
    }, async ({ params, request, query }) => {
      const authError = await requireProject(request, params.ref);
      if (authError) return status(authError.status, authError.body);
      try {
        const purges = await service.listCachePurges(
          params.ref,
          query.limit !== undefined ? Number(query.limit) : undefined,
        );
        return { project_ref: params.ref, purges };
      } catch (error: unknown) {
        return handleError(error);
      }
    });
}

export const projectLinkRoutes = createProjectLinkRoutes();

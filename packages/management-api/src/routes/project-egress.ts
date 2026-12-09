import { Elysia, status, t } from "elysia";
import { getAuthContext, requireProjectOrAdminAuth } from "../middleware/auth";
import { projectRepository } from "../repositories/project.repository";
import { resolveTrustedPrincipal } from "../services/bff-proof.service";
import { EgressPolicyError, egressProxyService } from "../services/egress-proxy.service";
import { EGRESS_CHANNELS, type EgressChannel } from "../utils/egress-policy";
import { isAppError } from "../utils/errors";

const channelSchema = t.Union(EGRESS_CHANNELS.map((c) => t.Literal(c)) as [
  ReturnType<typeof t.Literal<"edge_fetch">>,
  ...Array<ReturnType<typeof t.Literal<EgressChannel>>>,
]);

export const projectEgressRoutes = new Elysia({ prefix: "/v1/projects/:ref" })
  .get(
    "/egress-policy",
    {
      params: t.Object({ ref: t.String() }),
      detail: { tags: ["projects", "egress"], summary: "Get project outbound egress policy" },
    },
    async ({ params, request }) => {
      const authError = await requireProjectOrAdminAuth(request, params.ref);
      if (authError) return status(authError.status, authError.body);
      const project = await projectRepository.findByRef(params.ref);
      if (!project) return status(404, { code: "NOT_FOUND", message: "Project not found" });
      const policy = await egressProxyService.getPolicy(params.ref);
      return { project_ref: params.ref, policy };
    },
  )
  .put(
    "/egress-policy",
    {
      params: t.Object({ ref: t.String() }),
      body: t.Object({
        enabled: t.Optional(t.Boolean()),
        mode: t.Optional(t.Union([t.Literal("allowlist"), t.Literal("denylist_private_only")])),
        allowed_domains: t.Optional(t.Array(t.String({ maxLength: 255 }), { maxLength: 500 })),
        denied_domains: t.Optional(t.Array(t.String({ maxLength: 255 }), { maxLength: 500 })),
        allowed_ports: t.Optional(t.Array(t.Integer({ minimum: 1, maximum: 65535 }), { maxLength: 32 })),
        allow_private_addresses: t.Optional(t.Boolean()),
        timeout_ms: t.Optional(t.Integer({ minimum: 250, maximum: 60_000 })),
        max_response_bytes: t.Optional(t.Integer({ minimum: 1024, maximum: 16 * 1024 * 1024 })),
        max_concurrent_requests: t.Optional(t.Integer({ minimum: 1, maximum: 200 })),
        max_redirects: t.Optional(t.Integer({ minimum: 0, maximum: 10 })),
        channel_overrides: t.Optional(t.Record(t.String(), t.Unknown())),
      }),
      detail: { tags: ["projects", "egress"], summary: "Update project outbound egress policy" },
    },
    async ({ params, body, request }) => {
      const authError = await requireProjectOrAdminAuth(request, params.ref);
      if (authError) return status(authError.status, authError.body);
      const project = await projectRepository.findByRef(params.ref);
      if (!project) return status(404, { code: "NOT_FOUND", message: "Project not found" });
      let actor = "system";
      try {
        actor = (await resolveTrustedPrincipal(request, params.ref)).id;
      } catch (error: unknown) {
        if (isAppError(error)) return status(error.statusCode, error.toJSON());
      }
      try {
        const policy = await egressProxyService.upsertPolicy(params.ref, body, actor);
        return { project_ref: params.ref, policy };
      } catch (error: unknown) {
        return status(400, {
          code: "INVALID_EGRESS_POLICY",
          message: error instanceof Error ? error.message : String(error),
        });
      }
    },
  )
  .post(
    "/egress-policy/evaluate",
    {
      params: t.Object({ ref: t.String() }),
      body: t.Object({
        channel: channelSchema,
        url: t.String({ minLength: 1, maxLength: 4096 }),
      }),
      detail: { tags: ["projects", "egress"], summary: "Evaluate a target URL against project egress policy" },
    },
    async ({ params, body, request }) => {
      const authError = await requireProjectOrAdminAuth(request, params.ref);
      if (authError) return status(authError.status, authError.body);
      const project = await projectRepository.findByRef(params.ref);
      if (!project) return status(404, { code: "NOT_FOUND", message: "Project not found" });
      return egressProxyService.evaluateUrl(params.ref, body.channel, body.url);
    },
  )
  .get(
    "/egress-policy/audit",
    {
      params: t.Object({ ref: t.String() }),
      query: t.Object({
        channel: t.Optional(t.String()),
        decision: t.Optional(t.Union([t.Literal("allowed"), t.Literal("blocked")])),
        limit: t.Optional(t.String()),
      }),
      detail: { tags: ["projects", "egress"], summary: "Query outbound egress audit log" },
    },
    async ({ params, query, request }) => {
      const authError = await requireProjectOrAdminAuth(request, params.ref);
      if (authError) return status(authError.status, authError.body);
      const limit = query.limit ? Number.parseInt(query.limit, 10) : 50;
      const channel = (EGRESS_CHANNELS as readonly string[]).includes(query.channel ?? "")
        ? (query.channel as EgressChannel)
        : undefined;
      const items = await egressProxyService.listAuditLogs(params.ref, {
        channel,
        decision: query.decision,
        limit: Number.isFinite(limit) ? limit : 50,
      });
      return { project_ref: params.ref, items, total: items.length };
    },
  )
  .post(
    "/internal/egress/fetch",
    {
      params: t.Object({ ref: t.String() }),
      body: t.Object({
        channel: channelSchema,
        url: t.String({ minLength: 1, maxLength: 4096 }),
        method: t.Optional(t.String({ maxLength: 16 })),
        headers: t.Optional(t.Record(t.String(), t.String())),
        body: t.Optional(t.String({ maxLength: 1_048_576 })),
        timeout_ms: t.Optional(t.Integer({ minimum: 250, maximum: 60_000 })),
      }),
      detail: { tags: ["projects", "egress"], summary: "Internal unified outbound HTTP proxy endpoint" },
    },
    async ({ params, body, request }) => {
      const auth = await getAuthContext(request);
      if ("status" in auth) return status(auth.status, auth.body);
      if (auth.role !== "master") {
        return status(403, { code: "FORBIDDEN", message: "Master token required" });
      }
      try {
        const response = await egressProxyService.fetch(
          params.ref,
          body.channel,
          body.url,
          {
            method: body.method ?? "GET",
            headers: body.headers,
            body: body.body,
          },
          { timeoutMs: body.timeout_ms },
        );
        const text = await response.text();
        return {
          status: response.status,
          headers: Object.fromEntries(response.headers.entries()),
          body: text,
        };
      } catch (error: unknown) {
        if (error instanceof EgressPolicyError) {
          return status(error.statusCode, { code: error.code, message: error.message });
        }
        return status(502, {
          code: "EGRESS_FETCH_FAILED",
          message: error instanceof Error ? error.message : String(error),
        });
      }
    },
  );

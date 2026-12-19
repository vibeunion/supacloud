import { Elysia, status } from "elysia";
import { parseSubmitProjectReleaseInput } from "@supacloud/delivery/release-saga-contract";
import { getVerifiedRequestPrincipal, requireProjectOrAdminAuth } from "../middleware/auth";
import { isProjectMutationId } from "../services/project-mutation.service";
import {
  isCutoverQuiesced,
  rustOpsdService,
  type RegisterDevSessionPayload,
  type RustOpsdService,
} from "../services/rust-opsd.service";

const PROJECT_REF_PATTERN = /^[A-Za-z0-9_-]{1,20}$/;
const FUNCTION_SLUG_PATTERN = /^[a-z0-9][a-z0-9-]{0,62}$/;

function isProductionEnvironmentId(environmentId: string): boolean {
  const lower = environmentId.trim().toLowerCase();
  return (
    lower.length === 0
    || lower === "prod"
    || lower === "production"
    || lower.startsWith("prod-")
    || lower.startsWith("production-")
  );
}

function parseRegisterDevSessionBody(raw: unknown): RegisterDevSessionPayload {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("Dev session request body must be an object");
  }
  const rec = raw as Record<string, unknown>;
  const envId = typeof rec["environment_id"] === "string" ? rec["environment_id"].trim() : "";
  if (isProductionEnvironmentId(envId)) {
    throw new Error("Ephemeral dev sessions are forbidden for production environments");
  }
  const upstreamOrigin =
    typeof rec["upstream_origin"] === "string" ? rec["upstream_origin"].trim() : "";
  let parsedOrigin: URL;
  try {
    parsedOrigin = new URL(upstreamOrigin);
  } catch {
    throw new Error("upstream_origin must be a valid http:// or https:// URL");
  }
  if (parsedOrigin.protocol !== "http:" && parsedOrigin.protocol !== "https:") {
    throw new Error("upstream_origin must be an http:// or https:// URL");
  }
  if (parsedOrigin.username || parsedOrigin.password) {
    throw new Error("upstream_origin must not contain credentials");
  }
  if (
    (typeof rec["upstream_origin"] === "string" && upstreamOrigin !== parsedOrigin.origin)
    || parsedOrigin.pathname !== "/"
    || parsedOrigin.search
    || parsedOrigin.hash
  ) {
    throw new Error("upstream_origin must be an origin without path, query, or fragment");
  }
  const host = parsedOrigin.hostname.toLowerCase().replace(/\/$/, "");
  const blockedHost = host === "localhost"
    || host.endsWith(".localhost")
    || host.endsWith(".local")
    || host.endsWith(".internal")
    || host === "metadata.google.internal"
    || host === "instance-data";
  const ipv4 = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  const privateIpv4 = ipv4 !== null && (
    ipv4[1] === "10"
    || ipv4[1] === "127"
    || ipv4[1] === "0"
    || (ipv4[1] === "169" && ipv4[2] === "254")
    || (ipv4[1] === "172" && Number(ipv4[2]) >= 16 && Number(ipv4[2]) <= 31)
    || (ipv4[1] === "192" && ipv4[2] === "168")
    || (ipv4[1] === "100" && Number(ipv4[2]) >= 64 && Number(ipv4[2]) <= 127)
  );
  const privateIpv6 = host.startsWith("[::1]")
    || host.startsWith("[fc")
    || host.startsWith("[fd")
    || host.startsWith("[fe80:");
  if (blockedHost || privateIpv4 || privateIpv6) {
    throw new Error("upstream_origin must not target loopback, private, link-local, or metadata addresses");
  }
  let functionSlug: string | null | undefined;
  if (rec["function_slug"] !== undefined && rec["function_slug"] !== null) {
    if (
      typeof rec["function_slug"] !== "string"
      || !FUNCTION_SLUG_PATTERN.test(rec["function_slug"])
    ) {
      throw new Error("function_slug is invalid");
    }
    functionSlug = rec["function_slug"];
  }
  let ttlSeconds: number | undefined;
  if (rec["ttl_seconds"] !== undefined) {
    if (
      typeof rec["ttl_seconds"] !== "number"
      || !Number.isSafeInteger(rec["ttl_seconds"])
      || rec["ttl_seconds"] < 30
      || rec["ttl_seconds"] > 3600
    ) {
      throw new Error("ttl_seconds must be an integer between 30 and 3600");
    }
    ttlSeconds = rec["ttl_seconds"];
  }
  return {
    environment_id: envId,
    upstream_origin: parsedOrigin.origin,
    ...(functionSlug !== undefined ? { function_slug: functionSlug } : {}),
    ...(ttlSeconds !== undefined ? { ttl_seconds: ttlSeconds } : {}),
  };
}

export function createProjectReleaseRoutes(bridge: RustOpsdService = rustOpsdService) {
  return new Elysia({ prefix: "/v1/projects/:ref" })
    .post(
      "/releases",
      {
        beforeHandle: async ({ params, request }) => {
          if (!PROJECT_REF_PATTERN.test(params.ref)) {
            return status(400, { error: "Project ref is invalid" });
          }
          const authError = await requireProjectOrAdminAuth(request, params.ref);
          if (authError) return status(authError.status, authError.body);
          if (isCutoverQuiesced()) {
            return status(503, {
              error_code: "MAINTENANCE_CUTOVER_IN_PROGRESS",
              message: "Platform is quiesced for planned Rust opsd cutover",
            });
          }
        },
        detail: {
          tags: ["projects"],
          summary: "Execute atomic Release Saga v2 via Rust supacloud-opsd",
        },
      },
      async ({ params, body, request, set }) => {
        let parsedInput;
        try {
          parsedInput = parseSubmitProjectReleaseInput(body);
        } catch (err: unknown) {
          return status(400, {
            ok: false,
            error_code: "RELEASE_VALIDATION_FAILED",
            message: err instanceof Error ? err.message : String(err),
          });
        }
        if (parsedInput.scope.targetProjectRef !== params.ref) {
          return status(400, {
            ok: false,
            error_code: "PROJECT_REF_MISMATCH",
            message: "URL project ref does not match ReleaseScope.targetProjectRef",
          });
        }
        const verified = await getVerifiedRequestPrincipal(request);
        const principal = verified ?? { type: "project" as const, id: `project:${params.ref}` };
        const upstream = await bridge.submitProjectRelease(params.ref, parsedInput, principal);
        set.status = upstream.status;
        return upstream.body;
      },
    )
    .get(
      "/releases/:mutationId",
      {
        beforeHandle: async ({ params, request }) => {
          if (!PROJECT_REF_PATTERN.test(params.ref)) {
            return status(400, { error: "Project ref is invalid" });
          }
          const authError = await requireProjectOrAdminAuth(request, params.ref);
          if (authError) return status(authError.status, authError.body);
        },
        detail: {
          tags: ["projects"],
          summary: "Read Release Saga v2 checkpoint and receipt status from Rust supacloud-opsd",
        },
      },
      async ({ params, set }) => {
        if (!isProjectMutationId(params.mutationId)) {
          return status(400, { error: "mutationId must be a lowercase UUIDv4" });
        }
        const upstream = await bridge.getProjectReleaseStatus(params.ref, params.mutationId);
        set.status = upstream.status;
        return upstream.body;
      },
    )
    .post(
      "/releases/gc",
      {
        beforeHandle: async ({ params, request }) => {
          if (!PROJECT_REF_PATTERN.test(params.ref)) {
            return status(400, { error: "Project ref is invalid" });
          }
          const authError = await requireProjectOrAdminAuth(request, params.ref);
          if (authError) return status(authError.status, authError.body);
          if (isCutoverQuiesced()) {
            return status(503, {
              error_code: "MAINTENANCE_CUTOVER_IN_PROGRESS",
              message: "Platform is quiesced for planned Rust opsd cutover",
            });
          }
        },
        detail: {
          tags: ["projects"],
          summary: "Reclaim unreferenced function artifact generations via Rust supacloud-opsd",
        },
      },
      async ({ params, set }) => {
        const upstream = await bridge.gcProjectFunctionGenerations(params.ref);
        set.status = upstream.status;
        return upstream.body;
      },
    )
    .get(
      "/tail",
      {
        beforeHandle: async ({ params, request }) => {
          if (!PROJECT_REF_PATTERN.test(params.ref)) {
            return status(400, { error: "Project ref is invalid" });
          }
          const authError = await requireProjectOrAdminAuth(request, params.ref);
          if (authError) return status(authError.status, authError.body);
        },
        detail: {
          tags: ["projects"],
          summary: "Stream real-time function invocation telemetry SSE from Rust supacloud-data-gateway",
        },
      },
      async ({ params, request }) => {
        const url = new URL(request.url);
        const slugRaw = url.searchParams.get("slug")?.trim();
        if (slugRaw && !FUNCTION_SLUG_PATTERN.test(slugRaw)) {
          return status(400, { error: "slug filter is invalid" });
        }
        const minStatusRaw = url.searchParams.get("min_status")?.trim();
        let minStatus: number | undefined;
        if (minStatusRaw) {
          const parsed = Number.parseInt(minStatusRaw, 10);
          if (!Number.isSafeInteger(parsed) || parsed < 100 || parsed > 599) {
            return status(400, { error: "min_status must be between 100 and 599" });
          }
          minStatus = parsed;
        }
        return bridge.streamProjectTail(params.ref, {
          slug: slugRaw || undefined,
          minStatus,
        });
      },
    )
    .post(
      "/dev-sessions",
      {
        beforeHandle: async ({ params, request }) => {
          if (!PROJECT_REF_PATTERN.test(params.ref)) {
            return status(400, { error: "Project ref is invalid" });
          }
          const authError = await requireProjectOrAdminAuth(request, params.ref);
          if (authError) return status(authError.status, authError.body);
          if (isCutoverQuiesced()) {
            return status(503, {
              error_code: "MAINTENANCE_CUTOVER_IN_PROGRESS",
              message: "Platform is quiesced for planned Rust opsd cutover",
            });
          }
        },
        detail: {
          tags: ["projects"],
          summary: "Register SSH-free ephemeral dev --remote session on Rust supacloud-data-gateway",
        },
      },
      async ({ params, body, set }) => {
        let payload: RegisterDevSessionPayload;
        try {
          payload = parseRegisterDevSessionBody(body);
        } catch (err: unknown) {
          return status(400, {
            error_code: "DEV_SESSION_REJECTED",
            message: err instanceof Error ? err.message : String(err),
          });
        }
        const upstream = await bridge.createDevSession(params.ref, payload);
        set.status = upstream.status;
        return upstream.body;
      },
    )
    .post(
      "/dev-sessions/:sessionId/heartbeat",
      {
        beforeHandle: async ({ params, request }) => {
          if (!PROJECT_REF_PATTERN.test(params.ref)) {
            return status(400, { error: "Project ref is invalid" });
          }
          const authError = await requireProjectOrAdminAuth(request, params.ref);
          if (authError) return status(authError.status, authError.body);
        },
        detail: {
          tags: ["projects"],
          summary: "Renew TTL for an active SSH-free dev --remote session",
        },
      },
      async ({ params, set }) => {
        if (!isProjectMutationId(params.sessionId)) {
          return status(400, { error: "sessionId must be a lowercase UUIDv4" });
        }
        const upstream = await bridge.heartbeatDevSession(params.ref, params.sessionId);
        set.status = upstream.status;
        return upstream.body;
      },
    )
    .delete(
      "/dev-sessions/:sessionId",
      {
        beforeHandle: async ({ params, request }) => {
          if (!PROJECT_REF_PATTERN.test(params.ref)) {
            return status(400, { error: "Project ref is invalid" });
          }
          const authError = await requireProjectOrAdminAuth(request, params.ref);
          if (authError) return status(authError.status, authError.body);
        },
        detail: {
          tags: ["projects"],
          summary: "Revoke an SSH-free dev --remote session",
        },
      },
      async ({ params, set }) => {
        if (!isProjectMutationId(params.sessionId)) {
          return status(400, { error: "sessionId must be a lowercase UUIDv4" });
        }
        const upstream = await bridge.revokeDevSession(params.ref, params.sessionId);
        set.status = upstream.status;
        return upstream.body;
      },
    );
}

export const projectReleaseRoutes = createProjectReleaseRoutes();

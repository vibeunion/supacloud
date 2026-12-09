import { Elysia, status, t } from "elysia";
import { config } from "../config";
import { requireProjectOrAdminAuth } from "../middleware/auth";
import {
  distributedLockService,
  type DistributedLockService,
} from "../services/distributed-lock.service";
import { isAppError } from "../utils/errors";
import { verifyPlatformCapability } from "../utils/platform-capability";

export interface ProjectLockRoutesDependencies {
  service?: Pick<
    DistributedLockService,
    "acquire" | "renew" | "release" | "beginIdempotency" | "completeIdempotency" | "failIdempotency"
  >;
  requireProject?: typeof requireProjectOrAdminAuth;
  capabilitySecret?: string;
}

const CAPABILITY_HEADER = "x-supacloud-capability";

export function createProjectLockRoutes(dependencies: ProjectLockRoutesDependencies = {}) {
  const service = dependencies.service ?? distributedLockService;
  const requireProject = dependencies.requireProject ?? requireProjectOrAdminAuth;
  const capabilitySecret = () => dependencies.capabilitySecret ?? config.platformCapabilitySecret;

  const authorize = async (request: Request, projectRef: string) => {
    const capToken = request.headers.get(CAPABILITY_HEADER)?.trim();
    if (capToken) {
      const verified = verifyPlatformCapability(capabilitySecret(), capToken, {
        projectRef,
        scope: "locks",
      });
      if (verified.ok) return undefined;
      return { status: 401, body: { error: verified.error } };
    }
    return await requireProject(request, projectRef);
  };

  const handleError = (error: unknown) => {
    if (isAppError(error)) {
      return status(error.statusCode, error.toJSON());
    }
    throw error;
  };

  return new Elysia({ prefix: "/v1/projects/:ref" })
    .post("/locks/acquire", {
      body: t.Object({
        key: t.String({ minLength: 1, maxLength: 512 }),
        owner: t.Optional(t.String({ minLength: 1, maxLength: 256 })),
        ttl_ms: t.Optional(t.Integer({ minimum: 100, maximum: 3_600_000 })),
      }, { additionalProperties: false }),
      detail: { tags: ["locks"], summary: "Acquire a lease-based distributed lock with fencing token" },
    }, async ({ params, request, body }) => {
      const authError = await authorize(request, params.ref);
      if (authError) return status(authError.status, authError.body);
      try {
        return await service.acquire(params.ref, body);
      } catch (error: unknown) {
        return handleError(error);
      }
    })
    .post("/locks/renew", {
      body: t.Object({
        key: t.String({ minLength: 1, maxLength: 512 }),
        owner: t.String({ minLength: 1, maxLength: 256 }),
        ttl_ms: t.Optional(t.Integer({ minimum: 100, maximum: 3_600_000 })),
      }, { additionalProperties: false }),
      detail: { tags: ["locks"], summary: "Renew an owned distributed lock lease" },
    }, async ({ params, request, body }) => {
      const authError = await authorize(request, params.ref);
      if (authError) return status(authError.status, authError.body);
      try {
        return await service.renew(params.ref, body);
      } catch (error: unknown) {
        return handleError(error);
      }
    })
    .post("/locks/release", {
      body: t.Object({
        key: t.String({ minLength: 1, maxLength: 512 }),
        owner: t.String({ minLength: 1, maxLength: 256 }),
      }, { additionalProperties: false }),
      detail: { tags: ["locks"], summary: "Release an owned distributed lock" },
    }, async ({ params, request, body }) => {
      const authError = await authorize(request, params.ref);
      if (authError) return status(authError.status, authError.body);
      try {
        return await service.release(params.ref, body);
      } catch (error: unknown) {
        return handleError(error);
      }
    })
    .post("/idempotency/begin", {
      body: t.Object({
        key: t.String({ minLength: 1, maxLength: 512 }),
        request_hash: t.String({ minLength: 1, maxLength: 256 }),
        ttl_ms: t.Optional(t.Integer({ minimum: 100, maximum: 30 * 86_400_000 })),
      }, { additionalProperties: false }),
      detail: { tags: ["idempotency"], summary: "Begin or replay an idempotent operation barrier" },
    }, async ({ params, request, body }) => {
      const authError = await authorize(request, params.ref);
      if (authError) return status(authError.status, authError.body);
      try {
        return await service.beginIdempotency(params.ref, body);
      } catch (error: unknown) {
        return handleError(error);
      }
    })
    .post("/idempotency/complete", {
      body: t.Object({
        key: t.String({ minLength: 1, maxLength: 512 }),
        status_code: t.Integer({ minimum: 100, maximum: 599 }),
        headers: t.Optional(t.Record(t.String(), t.String())),
        body: t.Optional(t.Unknown()),
      }, { additionalProperties: false }),
      detail: { tags: ["idempotency"], summary: "Store completed response snapshot for an idempotency key" },
    }, async ({ params, request, body }) => {
      const authError = await authorize(request, params.ref);
      if (authError) return status(authError.status, authError.body);
      try {
        return await service.completeIdempotency(params.ref, body);
      } catch (error: unknown) {
        return handleError(error);
      }
    })
    .post("/idempotency/fail", {
      body: t.Object({
        key: t.String({ minLength: 1, maxLength: 512 }),
      }, { additionalProperties: false }),
      detail: { tags: ["idempotency"], summary: "Release an in-progress idempotency key on transient failure" },
    }, async ({ params, request, body }) => {
      const authError = await authorize(request, params.ref);
      if (authError) return status(authError.status, authError.body);
      try {
        return await service.failIdempotency(params.ref, body);
      } catch (error: unknown) {
        return handleError(error);
      }
    });
}

export const projectLockRoutes = createProjectLockRoutes();

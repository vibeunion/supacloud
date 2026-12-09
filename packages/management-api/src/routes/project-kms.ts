import { Elysia, status, t } from "elysia";
import { requireProjectOrAdminAuth } from "../middleware/auth";
import { projectRepository } from "../repositories/project.repository";
import { resolveTrustedPrincipal } from "../services/bff-proof.service";
import {
  requireCapability,
  type CollaboratorCapability,
} from "../services/project-collaborator.service";
import { kmsService } from "../services/kms.service";
import { KmsEnvelopeError } from "../utils/kms-envelope";
import { isAppError } from "../utils/errors";

type KmsAuthResult =
  | { ok: true; actor: string }
  | { ok: false; statusCode: number; body: Record<string, unknown> };

async function authorizeKms(
  request: Request,
  ref: string,
  capability: CollaboratorCapability,
): Promise<KmsAuthResult> {
  const authError = await requireProjectOrAdminAuth(request, ref);
  if (authError) return { ok: false, statusCode: authError.status, body: authError.body };
  const project = await projectRepository.findByRef(ref);
  if (!project) return { ok: false, statusCode: 404, body: { code: "NOT_FOUND", message: "Project not found" } };
  try {
    const actor = await resolveTrustedPrincipal(request, ref);
    await requireCapability(ref, actor, capability);
    return { ok: true, actor: actor.id };
  } catch (error: unknown) {
    if (isAppError(error)) return { ok: false, statusCode: error.statusCode, body: error.toJSON() };
    throw error;
  }
}

export const projectKmsRoutes = new Elysia({ prefix: "/v1/projects/:ref/kms" })
  .get(
    "/keys",
    {
      params: t.Object({ ref: t.String() }),
      detail: { tags: ["projects", "kms"], summary: "List KMS envelope keys for project" },
    },
    async ({ params, request }) => {
      const auth = await authorizeKms(request, params.ref, "security.read");
      if (!auth.ok) return status(auth.statusCode, auth.body);
      const items = await kmsService.listKeys(params.ref);
      return { project_ref: params.ref, items, total: items.length };
    },
  )
  .post(
    "/rotate",
    {
      params: t.Object({ ref: t.String() }),
      detail: { tags: ["projects", "kms"], summary: "Rotate project KMS key and rewrap stored secrets" },
    },
    async ({ params, request }) => {
      const auth = await authorizeKms(request, params.ref, "security.manage");
      if (!auth.ok) return status(auth.statusCode, auth.body);
      return kmsService.rotateProjectKey(params.ref, auth.actor);
    },
  )
  .post(
    "/encrypt",
    {
      params: t.Object({ ref: t.String() }),
      body: t.Object({
        plaintext: t.String({ minLength: 1, maxLength: 65_536 }),
        scope: t.Optional(t.String({ maxLength: 64 })),
        name: t.Optional(t.String({ maxLength: 128 })),
      }),
      detail: { tags: ["projects", "kms"], summary: "Seal plaintext using project KMS envelope encryption" },
    },
    async ({ params, body, request }) => {
      const auth = await authorizeKms(request, params.ref, "security.manage");
      if (!auth.ok) return status(auth.statusCode, auth.body);
      return kmsService.encrypt(
        body.plaintext,
        { projectRef: params.ref, scope: body.scope ?? "app-secret", name: body.name },
        { actor: auth.actor },
      );
    },
  )
  .post(
    "/decrypt",
    {
      params: t.Object({ ref: t.String() }),
      body: t.Object({
        ciphertext: t.String({ minLength: 1, maxLength: 131_072 }),
        scope: t.Optional(t.String({ maxLength: 64 })),
        name: t.Optional(t.String({ maxLength: 128 })),
      }),
      detail: { tags: ["projects", "kms"], summary: "Unseal KMS envelope ciphertext for project" },
    },
    async ({ params, body, request }) => {
      const auth = await authorizeKms(request, params.ref, "security.manage");
      if (!auth.ok) return status(auth.statusCode, auth.body);
      try {
        const plaintext = await kmsService.decrypt(
          body.ciphertext,
          { projectRef: params.ref, scope: body.scope ?? "app-secret", name: body.name },
          { actor: auth.actor },
        );
        return { plaintext };
      } catch (error: unknown) {
        if (error instanceof KmsEnvelopeError) {
          return status(error.statusCode, { code: error.code, message: error.message });
        }
        throw error;
      }
    },
  )
  .post(
    "/rewrap",
    {
      params: t.Object({ ref: t.String() }),
      body: t.Object({
        ciphertext: t.String({ minLength: 1, maxLength: 131_072 }),
        scope: t.Optional(t.String({ maxLength: 64 })),
        name: t.Optional(t.String({ maxLength: 128 })),
      }),
      detail: { tags: ["projects", "kms"], summary: "Rewrap envelope DEK onto active project KMS key" },
    },
    async ({ params, body, request }) => {
      const auth = await authorizeKms(request, params.ref, "security.manage");
      if (!auth.ok) return status(auth.statusCode, auth.body);
      try {
        return await kmsService.rewrap(
          body.ciphertext,
          { projectRef: params.ref, scope: body.scope ?? "app-secret", name: body.name },
          { actor: auth.actor },
        );
      } catch (error: unknown) {
        if (error instanceof KmsEnvelopeError) {
          return status(error.statusCode, { code: error.code, message: error.message });
        }
        throw error;
      }
    },
  )
  .get(
    "/audit",
    {
      params: t.Object({ ref: t.String() }),
      query: t.Object({ limit: t.Optional(t.String()) }),
      detail: { tags: ["projects", "kms"], summary: "List KMS envelope audit events" },
    },
    async ({ params, query, request }) => {
      const auth = await authorizeKms(request, params.ref, "security.read");
      if (!auth.ok) return status(auth.statusCode, auth.body);
      const limit = query.limit ? Number.parseInt(query.limit, 10) : 50;
      const items = await kmsService.listAuditLogs(
        params.ref,
        Number.isFinite(limit) ? limit : 50,
      );
      return { project_ref: params.ref, items, total: items.length };
    },
  );

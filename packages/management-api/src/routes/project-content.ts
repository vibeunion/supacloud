import { Elysia, status, t } from "elysia";
import { config } from "../config";
import { requireProjectOrAdminAuth } from "../middleware/auth";
import {
  contentExtractService,
  type ContentExtractService,
  type RenderOgCardInput,
} from "../services/content-extract.service";
import { isAppError } from "../utils/errors";
import { verifyPlatformCapability } from "../utils/platform-capability";

export interface ProjectContentRoutesDependencies {
  service?: Pick<ContentExtractService, "extractUrlToMarkdown" | "renderOgCard">;
  requireProject?: typeof requireProjectOrAdminAuth;
  capabilitySecret?: string;
}

const CAPABILITY_HEADER = "x-supacloud-capability";

export function createProjectContentRoutes(dependencies: ProjectContentRoutesDependencies = {}) {
  const service = dependencies.service ?? contentExtractService;
  const requireProject = dependencies.requireProject ?? requireProjectOrAdminAuth;
  const capabilitySecret = () => dependencies.capabilitySecret ?? config.platformCapabilitySecret;

  const authorize = async (request: Request, projectRef: string) => {
    const capToken = request.headers.get(CAPABILITY_HEADER)?.trim();
    if (capToken) {
      const verified = verifyPlatformCapability(capabilitySecret(), capToken, {
        projectRef,
        scope: "content",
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

  return new Elysia({ prefix: "/v1/projects/:ref/content" })
    .post("/extract", {
      body: t.Object({
        url: t.String({ minLength: 1, maxLength: 4096 }),
        max_chars: t.Optional(t.Integer({ minimum: 100, maximum: 200_000 })),
        include_links: t.Optional(t.Boolean()),
      }, { additionalProperties: false }),
      detail: { tags: ["content"], summary: "Fetch external page via egress policy and extract clean Markdown" },
    }, async ({ params, request, body }) => {
      const authError = await authorize(request, params.ref);
      if (authError) return status(authError.status, authError.body);
      try {
        return await service.extractUrlToMarkdown(params.ref, body);
      } catch (error: unknown) {
        return handleError(error);
      }
    })
    .post("/og-card", {
      body: t.Object({
        title: t.String({ minLength: 1, maxLength: 240 }),
        subtitle: t.Optional(t.String({ maxLength: 500 })),
        badge: t.Optional(t.String({ maxLength: 80 })),
        footer: t.Optional(t.String({ maxLength: 160 })),
        theme: t.Optional(t.Union([t.Literal("dark"), t.Literal("light"), t.Literal("gradient")])),
        accent_color: t.Optional(t.String()),
        width: t.Optional(t.Integer({ minimum: 200, maximum: 2400 })),
        height: t.Optional(t.Integer({ minimum: 200, maximum: 2400 })),
        format: t.Optional(t.Union([t.Literal("svg"), t.Literal("png"), t.Literal("webp")])),
        save_to_storage: t.Optional(t.Object({
          bucket: t.String({ minLength: 1 }),
          path: t.String({ minLength: 1 }),
        })),
        response_mode: t.Optional(t.Union([t.Literal("binary"), t.Literal("json")])),
      }, { additionalProperties: false }),
      detail: { tags: ["content"], summary: "Render dynamic OpenGraph SVG/PNG/WebP social share card" },
    }, async ({ params, request, body }) => {
      const authError = await authorize(request, params.ref);
      if (authError) return status(authError.status, authError.body);
      try {
        const result = await service.renderOgCard(params.ref, body as RenderOgCardInput);
        if (body.save_to_storage || body.response_mode === "json") {
          return {
            project_ref: result.project_ref,
            format: result.format,
            content_type: result.content_type,
            width: result.width,
            height: result.height,
            size_bytes: result.size_bytes,
            sha256: result.sha256,
            ...(result.storage ? { storage: result.storage } : {}),
            ...(body.response_mode === "json"
              ? { content_base64: Buffer.from(result.body).toString("base64") }
              : {}),
          };
        }
        return new Response(Buffer.from(result.body), {
          status: 200,
          headers: {
            "content-type": result.content_type,
            "x-supacloud-og-sha256": result.sha256,
            "cache-control": "public, max-age=3600",
          },
        });
      } catch (error: unknown) {
        return handleError(error);
      }
    });
}

export const projectContentRoutes = createProjectContentRoutes();

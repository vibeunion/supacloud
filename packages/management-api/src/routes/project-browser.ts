import { Elysia, status, t } from "elysia";
import { config } from "../config";
import { requireProjectOrAdminAuth } from "../middleware/auth";
import {
  browserRenderService,
  type BrowserPdfInput,
  type BrowserRenderService,
  type BrowserScrapeInput,
  type BrowserScreenshotInput,
} from "../services/browser-render.service";
import {
  platformGovernanceService,
  type PlatformGovernanceService,
} from "../services/platform-governance.service";
import { isAppError } from "../utils/errors";
import { verifyPlatformCapability } from "../utils/platform-capability";

export interface ProjectBrowserRoutesDependencies {
  service?: Pick<BrowserRenderService, "getPoolStatus" | "screenshot" | "pdf" | "scrape">;
  governance?: Pick<PlatformGovernanceService, "guardExecution">;
  requireProject?: typeof requireProjectOrAdminAuth;
  capabilitySecret?: string;
}

const CAPABILITY_HEADER = "x-supacloud-capability";

const waitUntilSchema = t.Union([t.Literal("load"), t.Literal("domcontentloaded"), t.Literal("networkidle")]);

export function createProjectBrowserRoutes(dependencies: ProjectBrowserRoutesDependencies = {}) {
  const service = dependencies.service ?? browserRenderService;
  const governance = dependencies.governance ?? platformGovernanceService;
  const requireProject = dependencies.requireProject ?? requireProjectOrAdminAuth;
  const capabilitySecret = () => dependencies.capabilitySecret ?? config.platformCapabilitySecret;

  const authorize = async (request: Request, projectRef: string, allowCapability: boolean) => {
    if (allowCapability) {
      const capToken = request.headers.get(CAPABILITY_HEADER)?.trim();
      if (capToken) {
        const verified = verifyPlatformCapability(capabilitySecret(), capToken, {
          projectRef,
          scope: "browser",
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

  return new Elysia({ prefix: "/v1/projects/:ref/browser" })
    .get("/status", {
      detail: { tags: ["browser"], summary: "Check headless browser pool availability and concurrency quotas" },
    }, async ({ params, request }) => {
      const authError = await authorize(request, params.ref, true);
      if (authError) return status(authError.status, authError.body);
      try {
        return await service.getPoolStatus(params.ref);
      } catch (error: unknown) {
        return handleError(error);
      }
    })
    .post("/screenshot", {
      body: t.Object({
        url: t.String({ minLength: 1, maxLength: 4096 }),
        wait_until: t.Optional(waitUntilSchema),
        wait_for_selector: t.Optional(t.String()),
        timeout_ms: t.Optional(t.Integer({ minimum: 1000, maximum: 45000 })),
        viewport_width: t.Optional(t.Integer({ minimum: 320, maximum: 2560 })),
        viewport_height: t.Optional(t.Integer({ minimum: 240, maximum: 2560 })),
        user_agent: t.Optional(t.String()),
        format: t.Optional(t.Union([t.Literal("png"), t.Literal("jpeg")])),
        quality: t.Optional(t.Integer({ minimum: 10, maximum: 100 })),
        full_page: t.Optional(t.Boolean()),
        save_to_storage: t.Optional(t.Object({ bucket: t.String({ minLength: 1 }), path: t.String({ minLength: 1 }) })),
        response_mode: t.Optional(t.Union([t.Literal("binary"), t.Literal("json")])),
      }, { additionalProperties: false }),
      detail: { tags: ["browser"], summary: "Render a web page via egress-checked Chromium pool and capture screenshot" },
    }, async ({ params, request, body }) => {
      const authError = await authorize(request, params.ref, true);
      if (authError) return status(authError.status, authError.body);
      try {
        const res = await governance.guardExecution(
          params.ref,
          "browser",
          () => service.screenshot(params.ref, body as BrowserScreenshotInput),
          { allowDbFallback: true },
        );
        if (body.save_to_storage || body.response_mode === "json") {
          return {
            project_ref: res.project_ref,
            url: res.url,
            title: res.title,
            content_type: res.content_type,
            size_bytes: res.size_bytes,
            sha256: res.sha256,
            ...(res.storage ? { storage: res.storage } : {}),
            ...(body.response_mode === "json" ? { content_base64: Buffer.from(res.body).toString("base64") } : {}),
          };
        }
        return new Response(Buffer.from(res.body), {
          status: 200,
          headers: {
            "content-type": res.content_type,
            "x-supacloud-sha256": res.sha256,
            "cache-control": "private, no-store",
          },
        });
      } catch (error: unknown) {
        return handleError(error);
      }
    })
    .post("/pdf", {
      body: t.Object({
        url: t.String({ minLength: 1, maxLength: 4096 }),
        wait_until: t.Optional(waitUntilSchema),
        wait_for_selector: t.Optional(t.String()),
        timeout_ms: t.Optional(t.Integer({ minimum: 1000, maximum: 45000 })),
        viewport_width: t.Optional(t.Integer({ minimum: 320, maximum: 2560 })),
        viewport_height: t.Optional(t.Integer({ minimum: 240, maximum: 2560 })),
        user_agent: t.Optional(t.String()),
        page_size: t.Optional(t.Union([t.Literal("A4"), t.Literal("Letter")])),
        landscape: t.Optional(t.Boolean()),
        print_background: t.Optional(t.Boolean()),
        save_to_storage: t.Optional(t.Object({ bucket: t.String({ minLength: 1 }), path: t.String({ minLength: 1 }) })),
        response_mode: t.Optional(t.Union([t.Literal("binary"), t.Literal("json")])),
      }, { additionalProperties: false }),
      detail: { tags: ["browser"], summary: "Render a web page via Chromium pool into high-fidelity PDF" },
    }, async ({ params, request, body }) => {
      const authError = await authorize(request, params.ref, true);
      if (authError) return status(authError.status, authError.body);
      try {
        const res = await governance.guardExecution(
          params.ref,
          "browser",
          () => service.pdf(params.ref, body as BrowserPdfInput),
          { allowDbFallback: true },
        );
        if (body.save_to_storage || body.response_mode === "json") {
          return {
            project_ref: res.project_ref,
            url: res.url,
            title: res.title,
            content_type: res.content_type,
            size_bytes: res.size_bytes,
            sha256: res.sha256,
            ...(res.storage ? { storage: res.storage } : {}),
            ...(body.response_mode === "json" ? { pdf_base64: Buffer.from(res.body).toString("base64") } : {}),
          };
        }
        return new Response(Buffer.from(res.body), {
          status: 200,
          headers: {
            "content-type": "application/pdf",
            "x-supacloud-sha256": res.sha256,
            "cache-control": "private, no-store",
          },
        });
      } catch (error: unknown) {
        return handleError(error);
      }
    })
    .post("/scrape", {
      body: t.Object({
        url: t.String({ minLength: 1, maxLength: 4096 }),
        wait_until: t.Optional(waitUntilSchema),
        wait_for_selector: t.Optional(t.String()),
        timeout_ms: t.Optional(t.Integer({ minimum: 1000, maximum: 45000 })),
        viewport_width: t.Optional(t.Integer({ minimum: 320, maximum: 2560 })),
        viewport_height: t.Optional(t.Integer({ minimum: 240, maximum: 2560 })),
        user_agent: t.Optional(t.String()),
        selectors: t.Optional(t.Record(t.String(), t.String())),
        max_chars: t.Optional(t.Integer({ minimum: 100, maximum: 200000 })),
        include_links: t.Optional(t.Boolean()),
      }, { additionalProperties: false }),
      detail: { tags: ["browser"], summary: "Render SPA page and extract Markdown plus CSS selector matches" },
    }, async ({ params, request, body }) => {
      const authError = await authorize(request, params.ref, true);
      if (authError) return status(authError.status, authError.body);
      try {
        return await governance.guardExecution(
          params.ref,
          "browser",
          () => service.scrape(params.ref, body as BrowserScrapeInput),
          { allowDbFallback: true },
        );
      } catch (error: unknown) {
        return handleError(error);
      }
    });
}

export const projectBrowserRoutes = createProjectBrowserRoutes();

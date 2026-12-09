import { Elysia, status, t } from "elysia";
import { config } from "../config";
import { requireProjectOrAdminAuth } from "../middleware/auth";
import {
  documentIngestService,
  type DocumentIngestService,
  type IngestDocumentInput,
  type ParseDocumentInput,
} from "../services/document-ingest.service";
import {
  documentRenderService,
  type DocumentFormat,
  type DocumentRenderService,
  type RenderDocumentInput,
} from "../services/document-render.service";
import {
  platformGovernanceService,
  type PlatformGovernanceService,
} from "../services/platform-governance.service";
import { isAppError } from "../utils/errors";
import { verifyPlatformCapability } from "../utils/platform-capability";

export interface ProjectDocumentRoutesDependencies {
  service?: Pick<
    DocumentRenderService,
    "getCapabilities" | "listTemplates" | "upsertTemplate" | "deleteTemplate" | "renderDocument"
  >;
  ingestService?: Pick<DocumentIngestService, "parse" | "ingest">;
  governance?: Pick<PlatformGovernanceService, "guardExecution">;
  requireProject?: typeof requireProjectOrAdminAuth;
  capabilitySecret?: string;
}

const CAPABILITY_HEADER = "x-supacloud-capability";

const formatSchema = t.Union([
  t.Literal("typst"),
  t.Literal("markdown"),
  t.Literal("html"),
  t.Literal("text"),
  t.Literal("invoice"),
]);

export function createProjectDocumentRoutes(dependencies: ProjectDocumentRoutesDependencies = {}) {
  const service = dependencies.service ?? documentRenderService;
  const ingestService = dependencies.ingestService ?? documentIngestService;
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
          scope: "documents",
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

  return new Elysia({ prefix: "/v1/projects/:ref/documents" })
    .get("/capabilities", {
      detail: { tags: ["documents"], summary: "Inspect native Typst and built-in PDF rendering capabilities" },
    }, async ({ params, request }) => {
      const authError = await authorize(request, params.ref, false);
      if (authError) return status(authError.status, authError.body);
      try {
        return await service.getCapabilities();
      } catch (error: unknown) {
        return handleError(error);
      }
    })
    .get("/templates", {
      detail: { tags: ["documents"], summary: "List stored document templates for project" },
    }, async ({ params, request }) => {
      const authError = await authorize(request, params.ref, false);
      if (authError) return status(authError.status, authError.body);
      try {
        const templates = await service.listTemplates(params.ref);
        return { project_ref: params.ref, templates };
      } catch (error: unknown) {
        return handleError(error);
      }
    })
    .put("/templates/:name", {
      body: t.Object({
        format: formatSchema,
        source: t.String({ minLength: 1 }),
        default_variables: t.Optional(t.Record(t.String(), t.Unknown())),
      }, { additionalProperties: false }),
      detail: { tags: ["documents"], summary: "Create or update a reusable document template" },
    }, async ({ params, request, body }) => {
      const authError = await authorize(request, params.ref, false);
      if (authError) return status(authError.status, authError.body);
      try {
        return await service.upsertTemplate(params.ref, params.name, {
          format: body.format as DocumentFormat,
          source: body.source,
          default_variables: body.default_variables,
        });
      } catch (error: unknown) {
        return handleError(error);
      }
    })
    .delete("/templates/:name", {
      detail: { tags: ["documents"], summary: "Delete a document template" },
    }, async ({ params, request }) => {
      const authError = await authorize(request, params.ref, false);
      if (authError) return status(authError.status, authError.body);
      try {
        return await service.deleteTemplate(params.ref, params.name);
      } catch (error: unknown) {
        return handleError(error);
      }
    })
    .post("/render", {
      body: t.Object({
        format: t.Optional(formatSchema),
        engine: t.Optional(t.Union([t.Literal("auto"), t.Literal("typst"), t.Literal("builtin")])),
        fallback_to_builtin: t.Optional(t.Boolean()),
        source: t.Optional(t.String()),
        template_name: t.Optional(t.String()),
        variables: t.Optional(t.Record(t.String(), t.Unknown())),
        invoice: t.Optional(t.Record(t.String(), t.Unknown())),
        title: t.Optional(t.String()),
        page_size: t.Optional(t.Union([t.Literal("a4"), t.Literal("letter")])),
        filename: t.Optional(t.String()),
        save_to_storage: t.Optional(t.Object({
          bucket: t.String({ minLength: 1 }),
          path: t.String({ minLength: 1 }),
        })),
        response_mode: t.Optional(t.Union([t.Literal("binary"), t.Literal("json")])),
      }, { additionalProperties: false }),
      detail: { tags: ["documents"], summary: "Render Typst/Markdown/HTML/Invoice to PDF" },
    }, async ({ params, request, body }) => {
      const authError = await authorize(request, params.ref, true);
      if (authError) return status(authError.status, authError.body);
      try {
        const result = await governance.guardExecution(
          params.ref,
          "documents",
          () => service.renderDocument(params.ref, body as unknown as RenderDocumentInput),
          { allowDbFallback: true },
        );
        if (body.save_to_storage || body.response_mode === "json") {
          return {
            project_ref: result.project_ref,
            engine: result.engine,
            format: result.format,
            filename: result.filename,
            pages: result.pages,
            size_bytes: result.size_bytes,
            sha256: result.sha256,
            ...(result.storage ? { storage: result.storage } : {}),
            ...(body.response_mode === "json"
              ? { pdf_base64: Buffer.from(result.pdf).toString("base64") }
              : {}),
          };
        }
        return new Response(Buffer.from(result.pdf), {
          status: 200,
          headers: {
            "content-type": "application/pdf",
            "content-disposition": `inline; filename="${result.filename}"`,
            "x-supacloud-document-engine": result.engine,
            "x-supacloud-document-pages": String(result.pages),
            "x-supacloud-document-sha256": result.sha256,
          },
        });
      } catch (error: unknown) {
        return handleError(error);
      }
    })
    .post("/parse", {
      body: t.Object({
        bucket: t.Optional(t.String({ minLength: 1 })),
        path: t.Optional(t.String({ minLength: 1 })),
        content_base64: t.Optional(t.String({ minLength: 1 })),
        filename: t.Optional(t.String()),
        content_type: t.Optional(t.String()),
        chunk_size: t.Optional(t.Integer({ minimum: 100, maximum: 8000 })),
        chunk_overlap: t.Optional(t.Integer({ minimum: 0, maximum: 4000 })),
        ocr_mode: t.Optional(t.Union([t.Literal("auto"), t.Literal("skip"), t.Literal("require")])),
      }, { additionalProperties: false }),
      detail: { tags: ["documents"], summary: "Parse PDF/DOCX/PPTX/HTML/Markdown into clean text and semantic chunks" },
    }, async ({ params, request, body }) => {
      const authError = await authorize(request, params.ref, true);
      if (authError) return status(authError.status, authError.body);
      try {
        return await ingestService.parse(params.ref, body as ParseDocumentInput);
      } catch (error: unknown) {
        return handleError(error);
      }
    })
    .post("/ingest", {
      body: t.Object({
        collection: t.String({ minLength: 1, maxLength: 63 }),
        source_id: t.Optional(t.String({ minLength: 1, maxLength: 256 })),
        bucket: t.Optional(t.String({ minLength: 1 })),
        path: t.Optional(t.String({ minLength: 1 })),
        content_base64: t.Optional(t.String({ minLength: 1 })),
        filename: t.Optional(t.String()),
        content_type: t.Optional(t.String()),
        chunk_size: t.Optional(t.Integer({ minimum: 100, maximum: 8000 })),
        chunk_overlap: t.Optional(t.Integer({ minimum: 0, maximum: 4000 })),
        ocr_mode: t.Optional(t.Union([t.Literal("auto"), t.Literal("skip"), t.Literal("require")])),
        metadata: t.Optional(t.Record(t.String(), t.Unknown())),
      }, { additionalProperties: false }),
      detail: { tags: ["documents"], summary: "Parse document and ingest semantic chunks into Hybrid Search collection" },
    }, async ({ params, request, body }) => {
      const authError = await authorize(request, params.ref, true);
      if (authError) return status(authError.status, authError.body);
      try {
        return await governance.guardExecution(
          params.ref,
          "documents",
          () => ingestService.ingest(params.ref, body as IngestDocumentInput),
          { allowDbFallback: true },
        );
      } catch (error: unknown) {
        return handleError(error);
      }
    });
}

export const projectDocumentRoutes = createProjectDocumentRoutes();

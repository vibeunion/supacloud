import { Elysia, status, t } from "elysia";
import { config } from "../config";
import { requireProjectOrAdminAuth } from "../middleware/auth";
import {
  tabularTransferService,
  type ExportTableInput,
  type ImportTableInput,
  type TabularTransferService,
} from "../services/tabular-transfer.service";
import { isAppError } from "../utils/errors";
import { verifyPlatformCapability } from "../utils/platform-capability";

export interface ProjectTabularRoutesDependencies {
  service?: Pick<
    TabularTransferService,
    "exportTable" | "importTable" | "listJobs" | "getJob"
  >;
  requireProject?: typeof requireProjectOrAdminAuth;
  capabilitySecret?: string;
}

const CAPABILITY_HEADER = "x-supacloud-capability";

export function createProjectTabularRoutes(dependencies: ProjectTabularRoutesDependencies = {}) {
  const service = dependencies.service ?? tabularTransferService;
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
          scope: "tabular",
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

  return new Elysia({ prefix: "/v1/projects/:ref/tabular" })
    .post("/export", {
      body: t.Object({
        schema: t.Optional(t.String()),
        table: t.String({ minLength: 1 }),
        columns: t.Optional(t.Array(t.String())),
        where_eq: t.Optional(t.Record(t.String(), t.Unknown())),
        format: t.Union([t.Literal("csv"), t.Literal("jsonl"), t.Literal("xlsx")]),
        limit: t.Optional(t.Integer({ minimum: 1, maximum: 100_000 })),
        bucket: t.String({ minLength: 1 }),
        path: t.String({ minLength: 1 }),
        sheet_name: t.Optional(t.String()),
        sanitize_formulas: t.Optional(t.Boolean()),
        async: t.Optional(t.Boolean()),
      }, { additionalProperties: false }),
      detail: { tags: ["tabular"], summary: "Export tenant table rows to CSV/JSONL/XLSX in project Storage" },
    }, async ({ params, request, body }) => {
      const authError = await authorize(request, params.ref, true);
      if (authError) return status(authError.status, authError.body);
      try {
        return await service.exportTable(params.ref, body as ExportTableInput);
      } catch (error: unknown) {
        return handleError(error);
      }
    })
    .post("/import", {
      body: t.Object({
        schema: t.Optional(t.String()),
        table: t.String({ minLength: 1 }),
        format: t.Union([t.Literal("csv"), t.Literal("jsonl")]),
        bucket: t.String({ minLength: 1 }),
        path: t.String({ minLength: 1 }),
        columns: t.Optional(t.Array(t.String())),
        dry_run: t.Optional(t.Boolean()),
        on_conflict: t.Optional(t.Union([t.Literal("error"), t.Literal("skip")])),
        async: t.Optional(t.Boolean()),
      }, { additionalProperties: false }),
      detail: { tags: ["tabular"], summary: "Import CSV/JSONL from project Storage into tenant table" },
    }, async ({ params, request, body }) => {
      const authError = await authorize(request, params.ref, true);
      if (authError) return status(authError.status, authError.body);
      try {
        return await service.importTable(params.ref, body as ImportTableInput);
      } catch (error: unknown) {
        return handleError(error);
      }
    })
    .get("/jobs", {
      query: t.Object({ limit: t.Optional(t.Numeric()) }),
      detail: { tags: ["tabular"], summary: "List tabular export/import jobs for project" },
    }, async ({ params, request, query }) => {
      const authError = await authorize(request, params.ref, false);
      if (authError) return status(authError.status, authError.body);
      try {
        const jobs = await service.listJobs(
          params.ref,
          query.limit !== undefined ? Number(query.limit) : 50,
        );
        return { project_ref: params.ref, jobs };
      } catch (error: unknown) {
        return handleError(error);
      }
    })
    .get("/jobs/:jobId", {
      detail: { tags: ["tabular"], summary: "Get status and summary of a tabular job" },
    }, async ({ params, request }) => {
      const authError = await authorize(request, params.ref, false);
      if (authError) return status(authError.status, authError.body);
      try {
        return await service.getJob(params.ref, params.jobId);
      } catch (error: unknown) {
        return handleError(error);
      }
    });
}

export const projectTabularRoutes = createProjectTabularRoutes();

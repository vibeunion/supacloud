import { Elysia, status, t } from "elysia";
import { config } from "../config";
import { requireProjectOrAdminAuth, verifyProjectJwt } from "../middleware/auth";
import {
  hybridSearchService,
  type HybridSearchAuthContext,
  type HybridSearchIndexSpec,
  type HybridSearchService,
  type IndexSearchDocumentInput,
  type QuerySearchCollectionInput,
  type UpsertSearchCollectionInput,
} from "../services/hybrid-search.service";
import { isAppError } from "../utils/errors";
import { verifyPlatformCapability } from "../utils/platform-capability";

export interface ProjectSearchRoutesDependencies {
  service?: HybridSearchService;
  requireProject?: typeof requireProjectOrAdminAuth;
  capabilitySecret?: string;
}

const CAPABILITY_HEADER = "x-supacloud-capability";

const TokenizerSchema = t.Union([
  t.Literal("auto"),
  t.Literal("chinese"),
  t.Literal("cjk_bigram"),
  t.Literal("simple"),
]);

async function extractRlsContext(request: Request, projectRef: string): Promise<HybridSearchAuthContext | undefined> {
  const authHeader = request.headers.get("authorization");
  if (!authHeader?.startsWith("Bearer ")) return undefined;
  const token = authHeader.slice(7).trim();
  if (!token) return undefined;
  const ctx = await verifyProjectJwt(token, projectRef);
  if (!ctx) return undefined;
  return {
    role: ctx.role,
    ...(ctx.sub ? { sub: ctx.sub } : {}),
  };
}

export function createProjectSearchRoutes(dependencies: ProjectSearchRoutesDependencies = {}) {
  const service = dependencies.service ?? hybridSearchService;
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
          scope: "search",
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

  return new Elysia({ prefix: "/v1/projects/:ref/search" })
    // ─── Declarative Hybrid Search Indexes (Item 5) ──────────────────────────
    .get(
      "/indexes",
      {
        params: t.Object({ ref: t.String() }),
        detail: { tags: ["search"], summary: "List declared hybrid search indexes for a project" },
      },
      async ({ params, request }) => {
        const authError = await authorize(request, params.ref, true);
        if (authError) return status(authError.status, authError.body);
        try {
          return { indexes: await service.listIndexes(params.ref) };
        } catch (error: unknown) {
          return handleError(error);
        }
      },
    )
    .post(
      "/indexes",
      {
        params: t.Object({ ref: t.String() }),
        body: t.Object({
          name: t.String({ minLength: 1, maxLength: 63 }),
          source_schema: t.Optional(t.String({ minLength: 1, maxLength: 63 })),
          source_table: t.Optional(t.Union([t.String({ minLength: 1, maxLength: 63 }), t.Null()])),
          id_column: t.Optional(t.String({ minLength: 1, maxLength: 63 })),
          content_columns: t.Optional(t.Array(t.String({ minLength: 1, maxLength: 63 }))),
          owner_column: t.Optional(t.Union([t.String({ minLength: 1, maxLength: 63 }), t.Null()])),
          metadata_columns: t.Optional(t.Array(t.String({ minLength: 1, maxLength: 63 }))),
          tokenizer: t.Optional(TokenizerSchema),
          embedding_model: t.Optional(t.Union([t.String({ minLength: 1 }), t.Null()])),
          embedding_dimensions: t.Optional(t.Integer({ minimum: 64, maximum: 4096 })),
          chunk_size: t.Optional(t.Integer({ minimum: 100, maximum: 8000 })),
          chunk_overlap: t.Optional(t.Integer({ minimum: 0, maximum: 4000 })),
          rrf_k: t.Optional(t.Integer({ minimum: 1, maximum: 1000 })),
          sync_mode: t.Optional(t.Union([t.Literal("async_pgmq"), t.Literal("manual")])),
        }),
        detail: { tags: ["search"], summary: "Create or update a declarative hybrid search index" },
      },
      async ({ params, body, request }) => {
        const authError = await authorize(request, params.ref, false);
        if (authError) return status(authError.status, authError.body);
        try {
          const index = await service.createIndex(params.ref, body as HybridSearchIndexSpec);
          return { index };
        } catch (error: unknown) {
          return handleError(error);
        }
      },
    )
    .get(
      "/indexes/:name",
      {
        params: t.Object({ ref: t.String(), name: t.String() }),
        detail: { tags: ["search"], summary: "Get hybrid search index definition" },
      },
      async ({ params, request }) => {
        const authError = await authorize(request, params.ref, true);
        if (authError) return status(authError.status, authError.body);
        try {
          return { index: await service.getIndex(params.ref, params.name) };
        } catch (error: unknown) {
          return handleError(error);
        }
      },
    )
    .delete(
      "/indexes/:name",
      {
        params: t.Object({ ref: t.String(), name: t.String() }),
        detail: { tags: ["search"], summary: "Delete a hybrid search index and its trigger" },
      },
      async ({ params, request }) => {
        const authError = await authorize(request, params.ref, false);
        if (authError) return status(authError.status, authError.body);
        try {
          return await service.deleteIndex(params.ref, params.name);
        } catch (error: unknown) {
          return handleError(error);
        }
      },
    )
    .get(
      "/indexes/:name/status",
      {
        params: t.Object({ ref: t.String(), name: t.String() }),
        detail: { tags: ["search"], summary: "Get hybrid search index staleness and sync status" },
      },
      async ({ params, request }) => {
        const authError = await authorize(request, params.ref, true);
        if (authError) return status(authError.status, authError.body);
        try {
          return await service.getIndexStatus(params.ref, params.name);
        } catch (error: unknown) {
          return handleError(error);
        }
      },
    )
    .post(
      "/indexes/:name/reindex",
      {
        params: t.Object({ ref: t.String(), name: t.String() }),
        detail: { tags: ["search"], summary: "Enqueue a full reindex of a hybrid search index" },
      },
      async ({ params, request }) => {
        const authError = await authorize(request, params.ref, false);
        if (authError) return status(authError.status, authError.body);
        try {
          return await service.reindexIndex(params.ref, params.name);
        } catch (error: unknown) {
          return handleError(error);
        }
      },
    )
    .post(
      "/indexes/:name/sync",
      {
        params: t.Object({ ref: t.String(), name: t.String() }),
        body: t.Optional(t.Object({ batch_size: t.Optional(t.Integer({ minimum: 1, maximum: 16 })) })),
        detail: { tags: ["search"], summary: "Run an on-demand embedding sync batch" },
      },
      async ({ params, body, request }) => {
        const authError = await authorize(request, params.ref, true);
        if (authError) return status(authError.status, authError.body);
        try {
          await service.getIndex(params.ref, params.name);
          return await service.syncBatchForProject(params.ref, {
            batchSize: body?.batch_size,
          });
        } catch (error: unknown) {
          return handleError(error);
        }
      },
    )
    .post(
      "/indexes/:name/documents",
      {
        params: t.Object({ ref: t.String(), name: t.String() }),
        body: t.Object({
          documents: t.Array(
            t.Object({
              source_id: t.String({ minLength: 1 }),
              content: t.String(),
              owner_id: t.Optional(t.Union([t.String(), t.Null()])),
              metadata: t.Optional(t.Record(t.String(), t.Unknown())),
            }),
            { minItems: 1, maxItems: 100 },
          ),
        }),
        detail: { tags: ["search"], summary: "Chunk and upsert documents into a hybrid search index" },
      },
      async ({ params, body, request }) => {
        const authError = await authorize(request, params.ref, true);
        if (authError) return status(authError.status, authError.body);
        try {
          return await service.upsertDocuments(params.ref, params.name, body.documents);
        } catch (error: unknown) {
          return handleError(error);
        }
      },
    )
    .post(
      "/indexes/:name/query",
      {
        params: t.Object({ ref: t.String(), name: t.String() }),
        body: t.Object({
          query: t.String({ minLength: 1 }),
          query_embedding: t.Optional(t.Array(t.Number())),
          use_vector: t.Optional(t.Boolean()),
          limit: t.Optional(t.Integer({ minimum: 1, maximum: 200 })),
          rrf_k: t.Optional(t.Integer({ minimum: 1, maximum: 1000 })),
          vector_weight: t.Optional(t.Number({ minimum: 0, maximum: 10 })),
          text_weight: t.Optional(t.Number({ minimum: 0, maximum: 10 })),
          trigram_weight: t.Optional(t.Number({ minimum: 0, maximum: 10 })),
          metadata_filter: t.Optional(t.Record(t.String(), t.Unknown())),
        }),
        detail: { tags: ["search"], summary: "Execute RLS-aware RRF hybrid search (vector + FTS + trigram)" },
      },
      async ({ params, request, body }) => {
        const authError = await authorize(request, params.ref, true);
        if (authError) return status(authError.status, authError.body);
        try {
          const authContext = await extractRlsContext(request, params.ref);
          return await service.queryHybrid(params.ref, params.name, body, authContext);
        } catch (error: unknown) {
          return handleError(error);
        }
      },
    )
    // ─── Stage 3 Collection Routes (@supacloud/js SearchClient) ──────────────
    .get(
      "/collections",
      {
        params: t.Object({ ref: t.String() }),
        detail: { tags: ["search"], summary: "List hybrid search collections for a project" },
      },
      async ({ params, request }) => {
        const authError = await authorize(request, params.ref, true);
        if (authError) return status(authError.status, authError.body);
        try {
          return {
            project_ref: params.ref,
            collections: await service.listCollections(params.ref),
          };
        } catch (error: unknown) {
          return handleError(error);
        }
      },
    )
    .post(
      "/collections",
      {
        params: t.Object({ ref: t.String() }),
        body: t.Object({
          name: t.String({ minLength: 1, maxLength: 63 }),
          source_schema: t.Optional(t.String({ minLength: 1, maxLength: 63 })),
          source_table: t.String({ minLength: 1, maxLength: 63 }),
          id_column: t.Optional(t.String({ minLength: 1, maxLength: 63 })),
          text_columns: t.Array(t.String({ minLength: 1, maxLength: 63 }), { minItems: 1 }),
          metadata_columns: t.Optional(t.Array(t.String({ minLength: 1, maxLength: 63 }))),
          embedding_provider: t.Optional(t.Union([t.String(), t.Null()])),
          embedding_model: t.Optional(t.String({ minLength: 1 })),
          dimensions: t.Optional(t.Integer({ minimum: 1, maximum: 4096 })),
          chunk_size: t.Optional(t.Integer({ minimum: 100, maximum: 8000 })),
          chunk_overlap: t.Optional(t.Integer({ minimum: 0, maximum: 4000 })),
          fts_config: t.Optional(t.String({ minLength: 1, maxLength: 63 })),
          rrf_k: t.Optional(t.Integer({ minimum: 1, maximum: 1000 })),
          vector_weight: t.Optional(t.Number({ minimum: 0, maximum: 10 })),
          lexical_weight: t.Optional(t.Number({ minimum: 0, maximum: 10 })),
          pgmq_queue: t.Optional(t.String({ minLength: 1, maxLength: 63 })),
        }),
        detail: { tags: ["search"], summary: "Create or update a hybrid search collection" },
      },
      async ({ params, body, request }) => {
        const authError = await authorize(request, params.ref, false);
        if (authError) return status(authError.status, authError.body);
        try {
          return await service.upsertCollection(params.ref, body as UpsertSearchCollectionInput);
        } catch (error: unknown) {
          return handleError(error);
        }
      },
    )
    .delete(
      "/collections/:name",
      {
        params: t.Object({ ref: t.String(), name: t.String() }),
        detail: { tags: ["search"], summary: "Delete a hybrid search collection" },
      },
      async ({ params, request }) => {
        const authError = await authorize(request, params.ref, false);
        if (authError) return status(authError.status, authError.body);
        try {
          return await service.deleteCollection(params.ref, params.name);
        } catch (error: unknown) {
          return handleError(error);
        }
      },
    )
    .post(
      "/collections/:name/provision",
      {
        params: t.Object({ ref: t.String(), name: t.String() }),
        body: t.Optional(t.Object({ apply: t.Optional(t.Boolean()) })),
        detail: { tags: ["search"], summary: "Generate or apply tenant SQL DDL for a search collection" },
      },
      async ({ params, body, request }) => {
        const authError = await authorize(request, params.ref, true);
        if (authError) return status(authError.status, authError.body);
        try {
          return await service.provisionCollection(params.ref, params.name, { apply: body?.apply });
        } catch (error: unknown) {
          return handleError(error);
        }
      },
    )
    .post(
      "/collections/:name/index",
      {
        params: t.Object({ ref: t.String(), name: t.String() }),
        body: t.Object({
          documents: t.Array(t.Record(t.String(), t.Unknown()), { minItems: 1, maxItems: 100 }),
        }),
        detail: { tags: ["search"], summary: "Chunk and embed documents into a search collection" },
      },
      async ({ params, body, request }) => {
        const authError = await authorize(request, params.ref, true);
        if (authError) return status(authError.status, authError.body);
        try {
          return await service.indexDocuments(
            params.ref,
            params.name,
            body.documents as unknown as IndexSearchDocumentInput[],
          );
        } catch (error: unknown) {
          return handleError(error);
        }
      },
    )
    .post(
      "/collections/:name/sync",
      {
        params: t.Object({ ref: t.String(), name: t.String() }),
        body: t.Optional(t.Object({ batch_size: t.Optional(t.Integer({ minimum: 1, maximum: 200 })) })),
        detail: { tags: ["search"], summary: "Drain PGMQ or sync_outbox events for a collection" },
      },
      async ({ params, body, request }) => {
        const authError = await authorize(request, params.ref, true);
        if (authError) return status(authError.status, authError.body);
        try {
          return await service.syncPendingOutbox(params.ref, params.name, body?.batch_size);
        } catch (error: unknown) {
          return handleError(error);
        }
      },
    )
    .post(
      "/collections/:name/query",
      {
        params: t.Object({ ref: t.String(), name: t.String() }),
        body: t.Object({
          query: t.Optional(t.String()),
          query_vector: t.Optional(t.Array(t.Number())),
          mode: t.Optional(t.Union([t.Literal("hybrid"), t.Literal("vector"), t.Literal("lexical")])),
          limit: t.Optional(t.Integer({ minimum: 1, maximum: 200 })),
          filter: t.Optional(t.Record(t.String(), t.Unknown())),
        }),
        detail: { tags: ["search"], summary: "Query a search collection via RRF hybrid search" },
      },
      async ({ params, body, request }) => {
        const authError = await authorize(request, params.ref, true);
        if (authError) return status(authError.status, authError.body);
        try {
          return await service.queryCollection(
            params.ref,
            params.name,
            body as QuerySearchCollectionInput,
          );
        } catch (error: unknown) {
          return handleError(error);
        }
      },
    );
}

export const projectSearchRoutes = createProjectSearchRoutes();

import { describe, expect, test } from "bun:test";
import type { SQL } from "bun";
import type { Project } from "../../src/db";
import { createProjectSearchRoutes } from "../../src/routes/project-search";
import {
  HybridSearchService,
  hybridSearchInternals,
} from "../../src/services/hybrid-search.service";
import { createPlatformCapability } from "../../src/utils/platform-capability";

function makeProject(): Project {
  return {
    id: "proj-search-1",
    ref: "tenant-search",
    organization_id: null,
    name: "Search Project",
    db_name: "supa_tenant_search",
    db_user: "supa_tenant_search",
    db_password: "pw",
    jwt_secret: "jwt",
    anon_key: "anon",
    service_role_key: "service",
    s3_bucket: "bucket",
    region: "local",
    status: "active",
    config: {},
    created_at: new Date("2026-01-01T00:00:00Z"),
    updated_at: new Date("2026-01-01T00:00:00Z"),
  };
}

describe("pgvector/PGMQ hybrid search sync layer", () => {
  test("chunks text with overlap, validates SQL identifiers, generates tenant DDL, and scores RRF", () => {
    const text = "Alpha paragraph.\n\n" + "Beta sentence here. ".repeat(15);
    const chunks = hybridSearchInternals.chunkDocumentText(text, 140, 20);
    expect(chunks.length).toBeGreaterThan(1);
    expect(chunks[0]?.contentHash).toHaveLength(64);

    expect(hybridSearchInternals.formatPgVectorLiteral([0.1, 0.2, 0.3])).toBe("[0.1,0.2,0.3]");
    expect(() => hybridSearchInternals.validateSqlIdentifier("bad;DROP TABLE", "table")).toThrow();

    const ddl = hybridSearchInternals.buildHybridSearchTenantSql({
      project_ref: "tenant-search",
      name: "kb_articles",
      source_schema: "public",
      source_table: "articles",
      id_column: "id",
      text_columns: ["title", "body"],
      metadata_columns: ["category"],
      embedding_provider: null,
      embedding_model: "text-embedding-3-small",
      dimensions: 3,
      chunk_size: 800,
      chunk_overlap: 120,
      fts_config: "english",
      rrf_k: 60,
      vector_weight: 1,
      lexical_weight: 1,
      pgmq_queue: "search_sync_kb_articles",
      created_at: "2026-01-01T00:00:00Z",
      updated_at: "2026-01-01T00:00:00Z",
    });
    expect(ddl).toContain("CREATE EXTENSION IF NOT EXISTS vector;");
    expect(ddl).toContain("USING GIN (content_tsv)");
    expect(ddl).toContain("USING hnsw (embedding vector_cosine_ops)");
    expect(ddl).toContain("pgmq.send('search_sync_kb_articles'");
    expect(ddl).toContain('ON "public"."articles"');

    const fused = hybridSearchInternals.mergeHybridRrfResults({
      vectorHits: [
        { source_id: "doc-1", chunk_index: 0, content: "one", metadata: {}, rank: 1 },
        { source_id: "doc-2", chunk_index: 0, content: "two", metadata: {}, rank: 2 },
      ],
      lexicalHits: [
        { source_id: "doc-2", chunk_index: 0, content: "two", metadata: {}, rank: 1 },
      ],
      rrfK: 60,
      limit: 5,
    });
    expect(fused[0]?.source_id).toBe("doc-2");
    expect(fused[0]?.vector_rank).toBe(2);
    expect(fused[0]?.lexical_rank).toBe(1);
  });

  test("indexes unchanged chunks idempotently, drains outbox sync, and executes hybrid search", async () => {
    const collections = new Map<string, Record<string, unknown>>();
    const storedChunks = new Map<string, { source_id: string; chunk_index: number; content: string; content_hash: string; metadata: Record<string, unknown>; vector: string }>();
    const outbox: Array<{ id: number; source_id: string; op: string }> = [
      { id: 1, source_id: "art-2", op: "INSERT" },
      { id: 2, source_id: "art-deleted", op: "DELETE" },
    ];
    let embedCalls = 0;

    const mgmtFn = async (strings: TemplateStringsArray, ...values: unknown[]): Promise<unknown[]> => {
      const query = strings.join("?");
      if (query.includes("INSERT INTO project_search_collections")) {
        const [
          project_ref,
          name,
          source_schema,
          source_table,
          id_column,
          textColsJson,
          metaColsJson,
          embedding_provider,
          embedding_model,
          dimensions,
          chunk_size,
          chunk_overlap,
          fts_config,
          rrf_k,
          vector_weight,
          lexical_weight,
          pgmq_queue,
        ] = values as [
          string,
          string,
          string,
          string,
          string,
          string,
          string,
          string | null,
          string,
          number,
          number,
          number,
          string,
          number,
          number,
          number,
          string,
        ];
        const row = {
          project_ref,
          name,
          source_schema,
          source_table,
          id_column,
          text_columns: JSON.parse(textColsJson),
          metadata_columns: JSON.parse(metaColsJson),
          embedding_provider,
          embedding_model,
          dimensions,
          chunk_size,
          chunk_overlap,
          fts_config,
          rrf_k,
          vector_weight,
          lexical_weight,
          pgmq_queue,
          created_at: "2026-01-01T00:00:00.000Z",
          updated_at: "2026-01-01T00:00:00.000Z",
        };
        collections.set(name, row);
        return [row];
      }
      if (query.includes("FROM project_search_collections") && query.includes("AND name =")) {
        const [, name] = values as [string, string];
        const found = collections.get(name);
        return found ? [found] : [];
      }
      if (query.includes("FROM project_search_collections")) {
        return [...collections.values()];
      }
      return [];
    };

    const tenantSql = {
      unsafe: async (statement: string, params: unknown[] = []): Promise<unknown[]> => {
        if (statement.includes("SELECT to_regprocedure('pgmq.read")) {
          return [{ ready: false }];
        }
        if (statement.includes("DELETE FROM supacloud_search.sync_outbox")) {
          const ackId = Number(params[0]);
          const idx = outbox.findIndex((o) => o.id === ackId);
          if (idx >= 0) outbox.splice(idx, 1);
          return [];
        }
        if (statement.includes("FROM supacloud_search.sync_outbox")) {
          return outbox.slice();
        }
        if (statement.includes('FROM "public"."articles"')) {
          return params[0] === "art-2"
            ? [{ id: "art-2", title: "Edge Sync", body: "Hybrid pgvector and PGMQ sync guide", category: "docs" }]
            : [];
        }
        if (statement.startsWith("SELECT chunk_index, content_hash")) {
          const sourceId = String(params[0]);
          return [...storedChunks.values()].filter((c) => c.source_id === sourceId);
        }
        if (statement.startsWith("INSERT INTO supacloud_search")) {
          const [source_id, chunk_index, content, content_hash, metaJson, vector] = params as [
            string,
            number,
            string,
            string,
            string,
            string,
          ];
          storedChunks.set(`${source_id}:${chunk_index}`, {
            source_id,
            chunk_index,
            content,
            content_hash,
            metadata: JSON.parse(metaJson) as Record<string, unknown>,
            vector,
          });
          return [];
        }
        if (statement.startsWith("DELETE FROM supacloud_search.\"chunks_")) {
          const sourceId = String(params[0]);
          const minIdx = params.length > 1 ? Number(params[1]) : 0;
          for (const [key, entry] of [...storedChunks.entries()]) {
            if (entry.source_id === sourceId && entry.chunk_index >= minIdx) {
              storedChunks.delete(key);
            }
          }
          return [];
        }
        if (statement.includes("embedding <=>")) {
          return [...storedChunks.values()].map((c) => ({ ...c, distance: 0.1 }));
        }
        if (statement.includes("ts_rank_cd")) {
          return [...storedChunks.values()].map((c) => ({ ...c, lexical_score: 0.9 }));
        }
        return [];
      },
    } as unknown as SQL;

    const service = new HybridSearchService({
      db: Object.assign(mgmtFn, { unsafe: async () => [] }) as unknown as SQL,
      findProject: async () => makeProject(),
      getTenantDb: async () => tenantSql,
      embedTexts: async ({ texts }) => {
        embedCalls += texts.length;
        return texts.map(() => [0.1, 0.2, 0.3]);
      },
    });

    await service.upsertCollection("tenant-search", {
      name: "articles",
      source_table: "articles",
      text_columns: ["title", "body"],
      metadata_columns: ["category"],
      dimensions: 3,
    });

    const idx1 = await service.indexDocuments("tenant-search", "articles", [
      { source_id: "art-1", content: "Pgvector search engine guide", metadata: { category: "db" } },
    ]);
    expect(idx1.embedded_chunks).toBe(1);
    expect(embedCalls).toBe(1);

    // Same content hash skips embedding API call
    const idx2 = await service.indexDocuments("tenant-search", "articles", [
      { source_id: "art-1", content: "Pgvector search engine guide", metadata: { category: "db" } },
    ]);
    expect(idx2.skipped_chunks).toBe(1);
    expect(embedCalls).toBe(1);

    const syncRes = await service.syncPendingOutbox("tenant-search", "articles", 10);
    expect(syncRes.processed).toBe(2);
    expect(syncRes.indexed_documents).toBe(1);
    expect(syncRes.deleted_documents).toBe(1);
    expect(outbox.length).toBe(0);

    const routes = createProjectSearchRoutes({
      service,
      capabilitySecret: "search-cap-secret",
      requireProject: async () => ({ status: 401, body: { error: "Unauthorized" } }),
    });
    const searchToken = createPlatformCapability("search-cap-secret", {
      projectRef: "tenant-search",
      subject: "fn-search",
      scopes: ["search"],
      ttlMs: 60_000,
    });
    const queryRes = await routes.handle(new Request("http://localhost/v1/projects/tenant-search/search/collections/articles/query", {
      method: "POST",
      headers: { "content-type": "application/json", "x-supacloud-capability": searchToken },
      body: JSON.stringify({ query: "pgvector", mode: "hybrid", limit: 5 }),
    }));
    expect(queryRes.status).toBe(200);
    const body = await queryRes.json() as { results: Array<{ source_id: string }> };
    expect(body.results.length).toBe(2);
  });
});

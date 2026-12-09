import { describe, expect, it } from "bun:test";
import { SQL_MODULES } from "../../src/db/sql-modules";
import {
  assertSafeIdentifier,
  HybridSearchService,
} from "../../src/services/hybrid-search.service";
import { chunkDocumentText, tokenizeCjkBigrams } from "../../src/utils/text-chunker";

describe("text-chunker and Chinese bigram tokenization", () => {
  it("tokenizes Chinese, mixed CJK/English, and ASCII text into bigrams and words", () => {
    const cjk = tokenizeCjkBigrams("混合检索与向量索引");
    expect(cjk).toContain("混");
    expect(cjk).toContain("混合");
    expect(cjk).toContain("合检");
    expect(cjk).toContain("检索");
    expect(cjk).toContain("向量");

    const mixed = tokenizeCjkBigrams("SupaCloud 混合Search 2026");
    expect(mixed).toContain("supacloud");
    expect(mixed).toContain("混合");
    expect(mixed).toContain("search");
    expect(mixed).toContain("2026");
  });

  it("chunks long multi-paragraph Chinese/ASCII documents deterministically with overlap", () => {
    const para = "第一段关于PostgreSQL全文检索与中文分词的实现。".repeat(12);
    const chunks = chunkDocumentText(para, { chunkSize: 150, chunkOverlap: 30 });
    expect(chunks.length).toBeGreaterThan(2);
    expect(chunks[0]?.index).toBe(0);
    expect(chunks[1]?.index).toBe(1);
    expect(chunks[0]?.contentHash).toMatch(/^[0-9a-f]{64}$/);
    expect(chunks[0]?.content.length).toBeLessThanOrEqual(155);
  });
});

describe("search-public.sql contract", () => {
  it("defines RLS-protected documents, CJK bigram tokenizer, PGMQ trigger, and SECURITY INVOKER RRF RPC", () => {
    const sql = SQL_MODULES["search-public"];
    expect(sql).toContain("CREATE SCHEMA IF NOT EXISTS supacloud_search");
    expect(sql).toContain("ENABLE ROW LEVEL SECURITY");
    expect(sql).toContain("auth.role() = 'service_role' OR owner_id IS NULL OR owner_id = auth.uid()");
    expect(sql).toContain("supacloud_search.cjk_bigram_tokenize");
    expect(sql).toContain("supacloud_search.enqueue_source_change");
    expect(sql).toContain("supacloud_internal_search_sync");
    expect(sql).toContain("public.supacloud_hybrid_search");
    expect(sql).toContain("SECURITY INVOKER");
  });
});

describe("HybridSearchService", () => {
  it("validates SQL identifiers to prevent injection", () => {
    expect(assertSafeIdentifier("table", "articles_v2")).toBe("articles_v2");
    expect(() => assertSafeIdentifier("table", "articles; DROP TABLE auth.users;--")).toThrow();
    expect(() => assertSafeIdentifier("col", "1bad")).toThrow();
  });

  it("creates table-backed indexes, upserts chunks, syncs vectors with stale guard, monitors staleness, and runs RLS queries", async () => {
    const executedUnsafe: string[] = [];
    const indexStore = new Map<string, Record<string, unknown>>();
    const docStore = new Map<string, Record<string, unknown>>();
    const roleStatements: string[] = [];
    const claimsSet: string[] = [];

    const mockTenantDb = Object.assign(
      ((strings: TemplateStringsArray, ...values: unknown[]) => {
        const q = strings.join(" ");
        if (q.includes("FROM pg_extension")) {
          return Promise.resolve([{ extname: "pg_trgm" }]);
        }
        if (q.includes("pg_ts_config")) {
          return Promise.resolve([{ has_chinese: false }]);
        }
        if (q.includes("INSERT INTO supacloud_search.indexes")) {
          const rec: Record<string, unknown> = {
            name: values[0],
            source_schema: values[1],
            source_table: values[2],
            id_column: values[3],
            content_columns: values[4],
            owner_column: values[5],
            metadata_columns: values[6],
            tokenizer: values[7],
            embedding_model: values[8],
            embedding_dimensions: values[9],
            chunk_size: values[10],
            chunk_overlap: values[11],
            rrf_k: values[12],
            sync_mode: values[13],
            trigger_installed: values[14],
            created_at: new Date().toISOString(),
            updated_at: new Date().toISOString(),
          };
          indexStore.set(String(values[0]), rec);
          return Promise.resolve([rec]);
        }
        if (q.includes("SELECT * FROM supacloud_search.indexes WHERE name =")) {
          const found = indexStore.get(String(values[0]));
          return Promise.resolve(found ? [found] : []);
        }
        if (q.includes("INSERT INTO supacloud_search.documents")) {
          const key = `${values[0]}:${values[1]}:${values[2]}`;
          const rec: Record<string, unknown> = {
            id: `00000000-0000-4000-8000-00000000000${docStore.size + 1}`,
            index_name: values[0],
            source_id: values[1],
            chunk_index: values[2],
            owner_id: values[3],
            content: values[4],
            content_hash: values[5],
            metadata: JSON.parse(String(values[6])),
            embedding: null,
            embedding_model: null,
            stale: true,
            updated_at: new Date(Date.now() - 12_000).toISOString(),
          };
          docStore.set(key, rec);
          return Promise.resolve([rec]);
        }
        if (q.includes("FROM supacloud_search.documents d") && q.includes("WHERE d.stale = TRUE")) {
          const stale = Array.from(docStore.values())
            .filter((d) => d.stale === true)
            .map((d) => ({
              id: d.id,
              index_name: d.index_name,
              content: d.content,
              content_hash: d.content_hash,
              embedding_model: "text-embedding-3-small",
            }));
          return Promise.resolve(stale);
        }
        if (q.includes("UPDATE supacloud_search.documents") && q.includes("WHERE id =")) {
          const docId = String(values[2]);
          const expectedHash = String(values[3]);
          const matched = Array.from(docStore.values()).find(
            (d) => d.id === docId && d.content_hash === expectedHash,
          );
          if (!matched) return Promise.resolve([]);
          matched.embedding = values[0];
          matched.embedding_model = values[1];
          matched.stale = false;
          matched.indexed_at = new Date().toISOString();
          return Promise.resolve([{ id: docId }]);
        }
        if (q.includes("COUNT(*)::int AS total_chunks")) {
          const rows = Array.from(docStore.values()).filter((d) => d.index_name === values[0]);
          const staleRows = rows.filter((d) => d.stale === true);
          return Promise.resolve([
            {
              total_chunks: rows.length,
              stale_chunks: staleRows.length,
              indexed_chunks: rows.length - staleRows.length,
              oldest_stale_at: staleRows[0]?.updated_at ?? null,
            },
          ]);
        }
        if (q.includes("set_config('request.jwt.claims'")) {
          claimsSet.push(String(values[0]));
          return Promise.resolve([]);
        }
        if (q.includes("FROM public.supacloud_hybrid_search")) {
          return Promise.resolve([
            {
              id: "00000000-0000-4000-8000-000000000001",
              source_id: "doc-1",
              chunk_index: 0,
              content: "混合检索与中文分词说明",
              metadata: { category: "docs" },
              rrf_score: 0.032,
              vector_rank: values[2] ? 1 : null,
              text_rank: 1,
              trigram_rank: 2,
            },
          ]);
        }
        return Promise.resolve([]);
      }) as unknown as import("bun").SQL,
      {
        unsafe: async (statement: string) => {
          if (statement.startsWith("SET LOCAL ROLE")) {
            roleStatements.push(statement);
          } else {
            executedUnsafe.push(statement);
          }
          return [];
        },
        begin: async (fn: (tx: unknown) => Promise<unknown>) => {
          return await fn(mockTenantDb);
        },
      },
    );

    let embedderAvailable = true;
    const service = new HybridSearchService({
      getTenantDb: async () => mockTenantDb,
      getProjectConfig: async () => ({}),
      updateProjectConfig: async () => {},
      now: () => Date.now(),
      embedTexts: async (_ref, texts) => {
        if (!embedderAvailable) return null;
        return {
          model: "text-embedding-3-small",
          embeddings: texts.map(() => [0.1, 0.2, 0.3]),
        };
      },
    });

    const created = await service.createIndex("proj-1", {
      name: "docs_idx",
      source_table: "articles",
      content_columns: ["title", "body"],
      owner_column: "user_id",
    });
    expect(created.tokenizer).toBe("cjk_bigram");
    expect(created.trigger_installed).toBe(true);
    expect(executedUnsafe.some((s) => s.includes("CREATE TRIGGER \"supacloud_search_sync_docs_idx_trg\""))).toBe(true);

    const upserted = await service.upsertDocuments("proj-1", "docs_idx", [
      {
        source_id: "doc-1",
        owner_id: "99999999-9999-4999-8999-999999999999",
        content: "混合检索与中文分词说明",
        metadata: { category: "docs" },
      },
    ]);
    expect(upserted.chunks_upserted).toBe(1);

    const statusBefore = await service.getIndexStatus("proj-1", "docs_idx");
    expect(statusBefore.stale_chunks).toBe(1);
    expect(statusBefore.staleness_seconds).toBeGreaterThanOrEqual(10);

    const synced = await service.syncBatchForProject("proj-1");
    expect(synced.synced).toBe(1);
    expect(synced.skippedNoEmbedder).toBe(0);

    const statusAfter = await service.getIndexStatus("proj-1", "docs_idx");
    expect(statusAfter.stale_chunks).toBe(0);
    expect(statusAfter.indexed_chunks).toBe(1);

    // RLS user context execution + vector ranking
    const rlsResult = await service.queryHybrid(
      "proj-1",
      "docs_idx",
      { query: "中文分词" },
      { role: "authenticated", sub: "99999999-9999-4999-8999-999999999999" },
    );
    expect(roleStatements).toEqual(["SET LOCAL ROLE authenticated"]);
    expect(claimsSet[0]).toContain("99999999-9999-4999-8999-999999999999");
    expect(rlsResult.vector_fallback).toBe(false);
    expect(rlsResult.hits[0]?.vector_rank).toBe(1);

    // Graceful fallback to FTS + trigram when embedder unavailable
    embedderAvailable = false;
    const fallbackResult = await service.queryHybrid("proj-1", "docs_idx", { query: "中文分词" });
    expect(fallbackResult.vector_fallback).toBe(true);
    expect(fallbackResult.hits[0]?.vector_rank).toBeNull();
    expect(fallbackResult.hits[0]?.text_rank).toBe(1);
  });
});

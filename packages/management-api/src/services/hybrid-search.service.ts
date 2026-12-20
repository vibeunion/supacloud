import type { SQL } from "bun";
import { getProjectDb, resolveDbName, sql as defaultMgmtSql, type Project } from "../db";
import { SQL_MODULES } from "../db/sql-modules";
import { projectRepository } from "../repositories/project.repository";
import { NotFoundError, ValidationError } from "../utils/errors";
import { logger } from "../utils/logger";
import { normalizeProjectConfig } from "../utils/project-config";
import { chunkDocumentText } from "../utils/text-chunker";
import { generateEmbeddingsForTexts } from "./ai-embeddings";
import { getPlatformSetting } from "./platform-settings.service";
import { projectAiGatewayService } from "./project-ai-gateway.service";
import { fuseHybridRrfWithRust } from "./rust-rrf-fusion";

const SAFE_IDENTIFIER_RE = /^[a-z_][a-z0-9_]{0,62}$/;
const ALLOWED_JWT_ROLES = new Set(["anon", "authenticated", "service_role"]);

export type HybridTokenizerMode = "auto" | "chinese" | "cjk_bigram" | "simple";

export interface HybridSearchIndexSpec {
  name: string;
  source_schema?: string;
  source_table?: string | null;
  id_column?: string;
  content_columns?: string[];
  owner_column?: string | null;
  metadata_columns?: string[];
  tokenizer?: HybridTokenizerMode;
  embedding_model?: string | null;
  embedding_dimensions?: number;
  chunk_size?: number;
  chunk_overlap?: number;
  rrf_k?: number;
  sync_mode?: "async_pgmq" | "manual";
}

export interface HybridSearchIndexRecord {
  name: string;
  source_schema: string;
  source_table: string | null;
  id_column: string;
  content_columns: string[];
  owner_column: string | null;
  metadata_columns: string[];
  tokenizer: string;
  embedding_model: string | null;
  embedding_dimensions: number;
  chunk_size: number;
  chunk_overlap: number;
  rrf_k: number;
  sync_mode: string;
  trigger_installed: boolean;
  created_at: string;
  updated_at: string;
}

export interface HybridSearchDocumentInput {
  source_id: string;
  content: string;
  owner_id?: string | null;
  metadata?: Record<string, unknown>;
}

export interface HybridSearchQueryInput {
  query: string;
  query_embedding?: number[];
  use_vector?: boolean;
  limit?: number;
  rrf_k?: number;
  vector_weight?: number;
  text_weight?: number;
  trigram_weight?: number;
  metadata_filter?: Record<string, unknown>;
}

export interface HybridSearchHit {
  id: string;
  source_id: string;
  chunk_index: number;
  content: string;
  metadata: Record<string, unknown>;
  rrf_score: number;
  vector_rank: number | null;
  text_rank: number | null;
  trigram_rank: number | null;
}

export interface HybridSearchIndexStatus {
  index_name: string;
  total_chunks: number;
  stale_chunks: number;
  indexed_chunks: number;
  oldest_stale_at: string | null;
  staleness_seconds: number;
  tokenizer: string;
  pgmq_queue_depth: number | null;
}

export interface HybridSearchAuthContext {
  role?: string;
  sub?: string;
  claims?: Record<string, unknown>;
}

// ─── Stage 3 Collection Contract Types ────────────────────────────────────────

export interface SearchCollectionRecord {
  project_ref: string;
  name: string;
  source_schema: string;
  source_table: string;
  id_column: string;
  text_columns: string[];
  metadata_columns: string[];
  embedding_provider: string | null;
  embedding_model: string;
  dimensions: number;
  chunk_size: number;
  chunk_overlap: number;
  fts_config: string;
  rrf_k: number;
  vector_weight: number;
  lexical_weight: number;
  pgmq_queue: string;
  created_at: string;
  updated_at: string;
}

export interface UpsertSearchCollectionInput {
  name: string;
  source_schema?: string;
  source_table: string;
  id_column?: string;
  text_columns: string[];
  metadata_columns?: string[];
  embedding_provider?: string | null;
  embedding_model?: string;
  dimensions?: number;
  chunk_size?: number;
  chunk_overlap?: number;
  fts_config?: string;
  rrf_k?: number;
  vector_weight?: number;
  lexical_weight?: number;
  pgmq_queue?: string;
}

export interface IndexSearchDocumentInput {
  source_id: string;
  content?: string;
  fields?: Record<string, unknown>;
  metadata?: Record<string, unknown>;
  delete?: boolean;
}

export interface QuerySearchCollectionInput {
  query?: string;
  query_vector?: number[];
  mode?: "hybrid" | "vector" | "lexical";
  limit?: number;
  filter?: Record<string, unknown>;
}

export type LegacyEmbedTextsFn = (
  projectRef: string,
  texts: string[],
  model?: string | null,
) => Promise<{ embeddings: number[][]; model: string } | null>;

export type CollectionEmbedTextsFn = (input: {
  projectRef: string;
  texts: string[];
  model?: string | null;
  provider?: string | null;
}) => Promise<number[][]>;

export interface HybridSearchDeps {
  db?: SQL;
  findProject?: (projectRef: string) => Promise<Project | null>;
  getTenantDb?: (projectRef: string) => Promise<SQL>;
  embedTexts?: LegacyEmbedTextsFn | CollectionEmbedTextsFn;
  getProjectConfig?: (projectRef: string) => Promise<Record<string, unknown> | null>;
  updateProjectConfig?: (projectRef: string, config: Record<string, unknown>) => Promise<void>;
  now?: () => number;
}

export function assertSafeIdentifier(label: string, value: string): string {
  const normalized = value.trim().toLowerCase();
  if (!SAFE_IDENTIFIER_RE.test(normalized)) {
    throw new ValidationError(`Invalid SQL identifier for ${label}: ${value}`);
  }
  return normalized;
}

function validateSqlIdentifier(value: string, label = "identifier"): string {
  return assertSafeIdentifier(label, value);
}

function formatPgVector(vec: number[]): string {
  const safe = vec.map((v) => (Number.isFinite(v) ? v : 0));
  return `[${safe.join(",")}]`;
}

function buildHybridSearchTenantSql(collection: SearchCollectionRecord): string {
  const name = validateSqlIdentifier(collection.name, "collection_name");
  const sourceSchema = validateSqlIdentifier(collection.source_schema, "source_schema");
  const sourceTable = validateSqlIdentifier(collection.source_table, "source_table");
  const idColumn = validateSqlIdentifier(collection.id_column, "id_column");
  const ftsConfig = validateSqlIdentifier(collection.fts_config || "simple", "fts_config");
  const pgmqQueue = validateSqlIdentifier(collection.pgmq_queue, "pgmq_queue");
  const dims = Math.max(1, Math.min(4096, Math.floor(collection.dimensions)));
  const chunkTable = `chunks_${name}`;
  const triggerFn = `enqueue_sync_${name}`;
  const triggerName = `supacloud_search_${name}_sync_trg`;

  return [
    "CREATE SCHEMA IF NOT EXISTS supacloud_search;",
    "CREATE EXTENSION IF NOT EXISTS vector;",
    "CREATE EXTENSION IF NOT EXISTS pg_trgm;",
    `CREATE TABLE IF NOT EXISTS supacloud_search."${chunkTable}" (`,
    "  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),",
    "  source_id TEXT NOT NULL,",
    "  chunk_index INTEGER NOT NULL DEFAULT 0,",
    "  content TEXT NOT NULL,",
    "  content_hash TEXT NOT NULL,",
    "  metadata JSONB NOT NULL DEFAULT '{}'::jsonb,",
    `  embedding vector(${dims}),`,
    "  content_tsv TSVECTOR,",
    "  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),",
    "  UNIQUE (source_id, chunk_index)",
    ");",
    `CREATE INDEX IF NOT EXISTS "idx_${chunkTable}_fts" ON supacloud_search."${chunkTable}" USING GIN (content_tsv);`,
    `CREATE INDEX IF NOT EXISTS "idx_${chunkTable}_vec" ON supacloud_search."${chunkTable}" USING hnsw (embedding vector_cosine_ops);`,
    "CREATE TABLE IF NOT EXISTS supacloud_search.sync_outbox (",
    "  id BIGSERIAL PRIMARY KEY,",
    "  collection_name TEXT NOT NULL,",
    "  source_id TEXT NOT NULL,",
    "  op TEXT NOT NULL,",
    "  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()",
    ");",
    `CREATE OR REPLACE FUNCTION supacloud_search."${triggerFn}"()`,
    "RETURNS TRIGGER LANGUAGE plpgsql SECURITY DEFINER AS $$",
    "DECLARE",
    "  v_source_id TEXT;",
    "BEGIN",
    `  v_source_id := (CASE WHEN TG_OP = 'DELETE' THEN to_jsonb(OLD) ELSE to_jsonb(NEW) END) ->> '${idColumn}';`,
    "  IF v_source_id IS NULL THEN",
    "    RETURN CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;",
    "  END IF;",
    "  IF to_regprocedure('pgmq.send(text,jsonb)') IS NOT NULL THEN",
    "    BEGIN",
    `      PERFORM pgmq.send('${pgmqQueue}', jsonb_build_object('collection', '${name}', 'source_id', v_source_id, 'op', TG_OP));`,
    "    EXCEPTION WHEN OTHERS THEN",
    `      INSERT INTO supacloud_search.sync_outbox (collection_name, source_id, op) VALUES ('${name}', v_source_id, TG_OP);`,
    "    END;",
    "  ELSE",
    `    INSERT INTO supacloud_search.sync_outbox (collection_name, source_id, op) VALUES ('${name}', v_source_id, TG_OP);`,
    "  END IF;",
    "  RETURN CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;",
    "END;",
    "$$;",
    `DROP TRIGGER IF EXISTS "${triggerName}" ON "${sourceSchema}"."${sourceTable}";`,
    `CREATE TRIGGER "${triggerName}"`,
    `AFTER INSERT OR UPDATE OR DELETE ON "${sourceSchema}"."${sourceTable}"`,
    `FOR EACH ROW EXECUTE FUNCTION supacloud_search."${triggerFn}"();`,
    `-- FTS config: ${ftsConfig}`,
  ].join("\n");
}

interface RrfInputHit {
  source_id: string;
  chunk_index: number;
  content: string;
  metadata?: Record<string, unknown>;
  rank: number;
}

function mergeHybridRrfResults(input: {
  vectorHits: RrfInputHit[];
  lexicalHits: RrfInputHit[];
  rrfK?: number;
  vectorWeight?: number;
  lexicalWeight?: number;
  limit?: number;
}): Array<{
  source_id: string;
  chunk_index: number;
  content: string;
  metadata: Record<string, unknown>;
  rrf_score: number;
  vector_rank: number | null;
  lexical_rank: number | null;
}> {
  const k = Math.max(1, input.rrfK ?? 60);
  const vWeight = input.vectorWeight ?? 1.0;
  const lWeight = input.lexicalWeight ?? 1.0;
  const limit = Math.max(1, input.limit ?? 20);

  const merged = new Map<
    string,
    {
      source_id: string;
      chunk_index: number;
      content: string;
      metadata: Record<string, unknown>;
      rrf_score: number;
      vector_rank: number | null;
      lexical_rank: number | null;
    }
  >();

  for (const hit of input.vectorHits) {
    const key = `${hit.source_id}:${hit.chunk_index}`;
    const score = vWeight / (k + hit.rank);
    const existing = merged.get(key);
    if (existing) {
      existing.rrf_score += score;
      existing.vector_rank = hit.rank;
    } else {
      merged.set(key, {
        source_id: hit.source_id,
        chunk_index: hit.chunk_index,
        content: hit.content,
        metadata: hit.metadata ?? {},
        rrf_score: score,
        vector_rank: hit.rank,
        lexical_rank: null,
      });
    }
  }

  for (const hit of input.lexicalHits) {
    const key = `${hit.source_id}:${hit.chunk_index}`;
    const score = lWeight / (k + hit.rank);
    const existing = merged.get(key);
    if (existing) {
      existing.rrf_score += score;
      existing.lexical_rank = hit.rank;
    } else {
      merged.set(key, {
        source_id: hit.source_id,
        chunk_index: hit.chunk_index,
        content: hit.content,
        metadata: hit.metadata ?? {},
        rrf_score: score,
        vector_rank: null,
        lexical_rank: hit.rank,
      });
    }
  }

  return Array.from(merged.values())
    .sort((a, b) => b.rrf_score - a.rrf_score)
    .slice(0, limit);
}

export const hybridSearchInternals = {
  chunkDocumentText(text: string, chunkSize?: number, chunkOverlap?: number) {
    return chunkDocumentText(text, { chunkSize, chunkOverlap });
  },
  formatPgVectorLiteral: formatPgVector,
  validateSqlIdentifier,
  buildHybridSearchTenantSql,
  mergeHybridRrfResults,
};

function parseJsonObj(val: unknown): Record<string, unknown> {
  if (!val) return {};
  if (typeof val === "string") {
    try {
      const parsed = JSON.parse(val);
      return parsed && typeof parsed === "object" && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : {};
    } catch {
      return {};
    }
  }
  return typeof val === "object" && !Array.isArray(val) ? (val as Record<string, unknown>) : {};
}

function parseTextArray(val: unknown): string[] {
  if (Array.isArray(val)) return val.map(String);
  if (typeof val === "string") {
    if (val.startsWith("[")) {
      try {
        const parsed = JSON.parse(val);
        if (Array.isArray(parsed)) return parsed.map(String);
      } catch {
        // Fall through
      }
    }
    if (val.startsWith("{") && val.endsWith("}")) {
      const inner = val.slice(1, -1);
      return inner ? inner.split(",").map((s) => s.replace(/^"|"$/g, "")) : [];
    }
  }
  return [];
}

function mapIndexRow(row: Record<string, unknown>): HybridSearchIndexRecord {
  return {
    name: String(row.name),
    source_schema: String(row.source_schema ?? "public"),
    source_table: row.source_table != null ? String(row.source_table) : null,
    id_column: String(row.id_column ?? "id"),
    content_columns: parseTextArray(row.content_columns),
    owner_column: row.owner_column != null ? String(row.owner_column) : null,
    metadata_columns: parseTextArray(row.metadata_columns),
    tokenizer: String(row.tokenizer ?? "auto"),
    embedding_model: row.embedding_model != null ? String(row.embedding_model) : null,
    embedding_dimensions: Number(row.embedding_dimensions ?? 1536),
    chunk_size: Number(row.chunk_size ?? 800),
    chunk_overlap: Number(row.chunk_overlap ?? 120),
    rrf_k: Number(row.rrf_k ?? 60),
    sync_mode: String(row.sync_mode ?? "async_pgmq"),
    trigger_installed: Boolean(row.trigger_installed),
    created_at: row.created_at ? new Date(String(row.created_at)).toISOString() : new Date().toISOString(),
    updated_at: row.updated_at ? new Date(String(row.updated_at)).toISOString() : new Date().toISOString(),
  };
}

function mapCollectionRow(row: Record<string, unknown>): SearchCollectionRecord {
  return {
    project_ref: String(row.project_ref),
    name: String(row.name),
    source_schema: String(row.source_schema ?? "public"),
    source_table: String(row.source_table),
    id_column: String(row.id_column ?? "id"),
    text_columns: parseTextArray(row.text_columns),
    metadata_columns: parseTextArray(row.metadata_columns),
    embedding_provider: row.embedding_provider != null ? String(row.embedding_provider) : null,
    embedding_model: String(row.embedding_model ?? "text-embedding-3-small"),
    dimensions: Number(row.dimensions ?? 1536),
    chunk_size: Number(row.chunk_size ?? 800),
    chunk_overlap: Number(row.chunk_overlap ?? 120),
    fts_config: String(row.fts_config ?? "simple"),
    rrf_k: Number(row.rrf_k ?? 60),
    vector_weight: Number(row.vector_weight ?? 1),
    lexical_weight: Number(row.lexical_weight ?? 1),
    pgmq_queue: String(row.pgmq_queue ?? `search_sync_${row.name}`),
    created_at: row.created_at ? new Date(String(row.created_at)).toISOString() : new Date().toISOString(),
    updated_at: row.updated_at ? new Date(String(row.updated_at)).toISOString() : new Date().toISOString(),
  };
}

export class HybridSearchService {
  private readonly schemaEnsured = new Set<string>();
  private collectionSchemaReady = false;

  constructor(private readonly deps: HybridSearchDeps = {}) {}

  private get mgmtDb(): SQL {
    return this.deps.db ?? defaultMgmtSql;
  }

  private async getProjectOrThrow(projectRef: string): Promise<Project> {
    const project = this.deps.findProject
      ? await this.deps.findProject(projectRef)
      : await projectRepository.findByRef(projectRef);
    if (!project) {
      throw new NotFoundError(`Project '${projectRef}' not found`);
    }
    return project;
  }

  private async tenantDb(projectRef: string): Promise<SQL> {
    if (this.deps.getTenantDb) {
      return await this.deps.getTenantDb(projectRef);
    }
    const dbName = await resolveDbName(projectRef);
    return getProjectDb(dbName);
  }

  private async markProjectSearchEnabled(projectRef: string, enabled: boolean): Promise<void> {
    try {
      const current = this.deps.getProjectConfig
        ? await this.deps.getProjectConfig(projectRef)
        : normalizeProjectConfig((await projectRepository.findByRef(projectRef))?.config);
      if (!current) return;
      if (Boolean(current.hybrid_search_enabled) === enabled) return;
      const merged = { ...current, hybrid_search_enabled: enabled };
      if (this.deps.updateProjectConfig) {
        await this.deps.updateProjectConfig(projectRef, merged);
      } else {
        await projectRepository.updateConfig(projectRef, merged);
      }
    } catch {
      // Non-fatal in mock-DB unit tests
    }
  }

  async ensureTenantSearchSchema(projectRef: string): Promise<void> {
    if (this.schemaEnsured.has(projectRef)) return;
    const db = await this.tenantDb(projectRef);
    try {
      await db.unsafe(SQL_MODULES["search-public"]);
      try {
        await db`SELECT pgmq.create('supacloud_internal_search_sync')`;
      } catch {
        // PGMQ optional in stripped environments; stale rows still drive sync
      }
      this.schemaEnsured.add(projectRef);
    } catch (error: unknown) {
      this.schemaEnsured.delete(projectRef);
      throw error;
    }
  }

  async detectChineseTokenizer(db: SQL): Promise<{
    configured: "chinese" | "cjk_bigram";
    installed_extensions: string[];
  }> {
    try {
      const exts = await db`
        SELECT extname FROM pg_extension WHERE extname IN ('zhparser', 'pg_jieba', 'pg_bigm', 'pg_trgm')
      ` as Array<{ extname: string }>;
      const [tsCfg] = await db`
        SELECT EXISTS (SELECT 1 FROM pg_ts_config WHERE cfgname = 'chinese') AS has_chinese
      ` as Array<{ has_chinese: boolean }>;
      return {
        configured: tsCfg?.has_chinese ? "chinese" : "cjk_bigram",
        installed_extensions: exts.map((row) => row.extname),
      };
    } catch {
      return { configured: "cjk_bigram", installed_extensions: [] };
    }
  }

  private async defaultEmbedTexts(
    projectRef: string,
    texts: string[],
    preferredModel?: string | null,
  ): Promise<{ embeddings: number[][]; model: string } | null> {
    if (texts.length === 0) return { embeddings: [], model: preferredModel || "" };

    try {
      const gwStatus = await projectAiGatewayService.getConfigStatus(projectRef);
      if (gwStatus.config.enabled && Object.keys(gwStatus.config.providers).length > 0) {
        const res = await projectAiGatewayService.embeddings(projectRef, {
          input: texts,
          ...(preferredModel ? { model: preferredModel } : {}),
        });
        if (res.ok) {
          const payload = (await res.json()) as {
            model?: string;
            data?: Array<{ embedding: number[] }>;
          };
          if (Array.isArray(payload.data) && payload.data.length === texts.length) {
            return {
              embeddings: payload.data.map((d) => d.embedding),
              model: payload.model ?? preferredModel ?? gwStatus.config.default_model,
            };
          }
        }
      }
    } catch {
      // Fall through to platform AI settings
    }

    try {
      const [apiBase, apiKey, embeddingModel] = await Promise.all([
        getPlatformSetting("ai_api_base"),
        getPlatformSetting("ai_api_key"),
        getPlatformSetting("ai_embedding_model"),
      ]);
      if (!apiBase?.trim() || !apiKey?.trim() || (!embeddingModel?.trim() && !preferredModel?.trim())) {
        return null;
      }
      const res = await generateEmbeddingsForTexts(texts, {
        apiBase,
        apiKey,
        embeddingModel: preferredModel?.trim() || embeddingModel!.trim(),
      });
      if (res.ok) {
        return { embeddings: res.embeddings, model: res.model };
      }
    } catch {
      // No embedder available
    }
    return null;
  }

  private async embed(
    projectRef: string,
    texts: string[],
    model?: string | null,
    provider?: string | null,
  ): Promise<{ embeddings: number[][]; model: string } | null> {
    if (this.deps.embedTexts) {
      if (this.deps.embedTexts.length === 1) {
        const fn = this.deps.embedTexts as CollectionEmbedTextsFn;
        const vectors = await fn({ projectRef, texts, model, provider });
        return { embeddings: vectors, model: model ?? "text-embedding-3-small" };
      }
      const fn = this.deps.embedTexts as LegacyEmbedTextsFn;
      return await fn(projectRef, texts, model);
    }
    return await this.defaultEmbedTexts(projectRef, texts, model);
  }

  // ─── Declarative Hybrid Search Indexes (Item 5) ───────────────────────────────

  async createIndex(projectRef: string, spec: HybridSearchIndexSpec): Promise<HybridSearchIndexRecord> {
    const name = assertSafeIdentifier("index_name", spec.name);
    const sourceSchema = assertSafeIdentifier("source_schema", spec.source_schema ?? "public");
    const sourceTable = spec.source_table ? assertSafeIdentifier("source_table", spec.source_table) : null;
    const idColumn = assertSafeIdentifier("id_column", spec.id_column ?? "id");
    const contentColumns = (spec.content_columns ?? []).map((col) => assertSafeIdentifier("content_column", col));
    const ownerColumn = spec.owner_column ? assertSafeIdentifier("owner_column", spec.owner_column) : null;
    const metadataColumns = (spec.metadata_columns ?? []).map((col) => assertSafeIdentifier("metadata_column", col));

    if (sourceTable && contentColumns.length === 0) {
      throw new ValidationError("content_columns must contain at least one column when source_table is specified");
    }

    await this.ensureTenantSearchSchema(projectRef);
    const db = await this.tenantDb(projectRef);
    const detectedTokenizer = await this.detectChineseTokenizer(db);
    const tokenizer = !spec.tokenizer || spec.tokenizer === "auto"
      ? detectedTokenizer.configured
      : spec.tokenizer;

    const chunkSize = Math.max(100, Math.min(8_000, Math.floor(spec.chunk_size ?? 800)));
    const chunkOverlap = Math.max(0, Math.min(Math.floor(chunkSize / 2), Math.floor(spec.chunk_overlap ?? 120)));
    const dimensions = Math.max(64, Math.min(4096, Math.floor(spec.embedding_dimensions ?? 1536)));
    const rrfK = Math.max(1, Math.min(1000, Math.floor(spec.rrf_k ?? 60)));
    const syncMode = spec.sync_mode ?? "async_pgmq";

    let triggerInstalled = false;
    if (sourceTable && syncMode === "async_pgmq") {
      const triggerName = `supacloud_search_sync_${name}_trg`;
      await db.unsafe(`
        DROP TRIGGER IF EXISTS "${triggerName}" ON "${sourceSchema}"."${sourceTable}";
        CREATE TRIGGER "${triggerName}"
        AFTER INSERT OR UPDATE OR DELETE ON "${sourceSchema}"."${sourceTable}"
        FOR EACH ROW
        EXECUTE FUNCTION supacloud_search.enqueue_source_change('${name}', '${idColumn}');
      `);
      triggerInstalled = true;
    }

    const [row] = await db`
      INSERT INTO supacloud_search.indexes (
        name, source_schema, source_table, id_column, content_columns,
        owner_column, metadata_columns, tokenizer, embedding_model,
        embedding_dimensions, chunk_size, chunk_overlap, rrf_k, sync_mode, trigger_installed
      ) VALUES (
        ${name}, ${sourceSchema}, ${sourceTable}, ${idColumn}, ${contentColumns},
        ${ownerColumn}, ${metadataColumns}, ${tokenizer}, ${spec.embedding_model ?? null},
        ${dimensions}, ${chunkSize}, ${chunkOverlap}, ${rrfK}, ${syncMode}, ${triggerInstalled}
      )
      ON CONFLICT (name) DO UPDATE SET
        source_schema = EXCLUDED.source_schema,
        source_table = EXCLUDED.source_table,
        id_column = EXCLUDED.id_column,
        content_columns = EXCLUDED.content_columns,
        owner_column = EXCLUDED.owner_column,
        metadata_columns = EXCLUDED.metadata_columns,
        tokenizer = EXCLUDED.tokenizer,
        embedding_model = EXCLUDED.embedding_model,
        embedding_dimensions = EXCLUDED.embedding_dimensions,
        chunk_size = EXCLUDED.chunk_size,
        chunk_overlap = EXCLUDED.chunk_overlap,
        rrf_k = EXCLUDED.rrf_k,
        sync_mode = EXCLUDED.sync_mode,
        trigger_installed = EXCLUDED.trigger_installed,
        updated_at = NOW()
      RETURNING *
    `;

    await this.markProjectSearchEnabled(projectRef, true);
    return mapIndexRow(row as Record<string, unknown>);
  }

  async listIndexes(projectRef: string): Promise<HybridSearchIndexRecord[]> {
    await this.ensureTenantSearchSchema(projectRef);
    const db = await this.tenantDb(projectRef);
    const rows = await db`SELECT * FROM supacloud_search.indexes ORDER BY created_at DESC`;
    return (rows as Record<string, unknown>[]).map(mapIndexRow);
  }

  async getIndex(projectRef: string, indexName: string): Promise<HybridSearchIndexRecord> {
    const safeName = assertSafeIdentifier("index_name", indexName);
    await this.ensureTenantSearchSchema(projectRef);
    const db = await this.tenantDb(projectRef);
    const [row] = await db`SELECT * FROM supacloud_search.indexes WHERE name = ${safeName}`;
    if (!row) throw new NotFoundError(`Hybrid search index '${safeName}' not found`);
    return mapIndexRow(row as Record<string, unknown>);
  }

  async deleteIndex(projectRef: string, indexName: string): Promise<{ deleted: boolean }> {
    const existing = await this.getIndex(projectRef, indexName);
    const db = await this.tenantDb(projectRef);
    if (existing.trigger_installed && existing.source_table) {
      const safeSchema = assertSafeIdentifier("source_schema", existing.source_schema);
      const safeTable = assertSafeIdentifier("source_table", existing.source_table);
      const triggerName = `supacloud_search_sync_${existing.name}_trg`;
      await db.unsafe(`DROP TRIGGER IF EXISTS "${triggerName}" ON "${safeSchema}"."${safeTable}"`).catch(() => {});
    }
    await db`DELETE FROM supacloud_search.indexes WHERE name = ${existing.name}`;
    return { deleted: true };
  }

  async upsertDocuments(
    projectRef: string,
    indexName: string,
    docs: HybridSearchDocumentInput[],
  ): Promise<{ chunks_upserted: number }> {
    const idx = await this.getIndex(projectRef, indexName);
    const db = await this.tenantDb(projectRef);
    let chunksUpserted = 0;

    for (const doc of docs) {
      const sourceId = String(doc.source_id);
      if (!sourceId) continue;
      const chunks = chunkDocumentText(doc.content ?? "", {
        chunkSize: idx.chunk_size,
        chunkOverlap: idx.chunk_overlap,
      });

      if (chunks.length === 0) {
        await db`
          DELETE FROM supacloud_search.documents
          WHERE index_name = ${idx.name} AND source_id = ${sourceId}
        `;
        continue;
      }

      for (const chunk of chunks) {
        await db`
          INSERT INTO supacloud_search.documents (
            index_name, source_id, chunk_index, owner_id, content, content_hash,
            metadata, search_text, stale, updated_at
          ) VALUES (
            ${idx.name},
            ${sourceId},
            ${chunk.index},
            ${doc.owner_id ?? null}::uuid,
            ${chunk.content},
            ${chunk.contentHash},
            ${JSON.stringify(doc.metadata ?? {})}::text::jsonb,
            supacloud_search.build_tsvector(${chunk.content}, ${idx.tokenizer}),
            TRUE,
            NOW()
          )
          ON CONFLICT (index_name, source_id, chunk_index) DO UPDATE SET
            owner_id = EXCLUDED.owner_id,
            content = EXCLUDED.content,
            content_hash = EXCLUDED.content_hash,
            metadata = EXCLUDED.metadata,
            search_text = EXCLUDED.search_text,
            stale = (
              supacloud_search.documents.content_hash IS DISTINCT FROM EXCLUDED.content_hash
              OR supacloud_search.documents.embedding IS NULL
            ),
            updated_at = NOW()
        `;
        chunksUpserted += 1;
      }

      await db`
        DELETE FROM supacloud_search.documents
        WHERE index_name = ${idx.name}
          AND source_id = ${sourceId}
          AND chunk_index >= ${chunks.length}
      `;
    }

    await this.markProjectSearchEnabled(projectRef, true);
    return { chunks_upserted: chunksUpserted };
  }

  private async pullSourceRow(
    db: SQL,
    idx: HybridSearchIndexRecord,
    sourceId: string,
  ): Promise<HybridSearchDocumentInput | null> {
    if (!idx.source_table || idx.content_columns.length === 0) return null;
    const safeSchema = assertSafeIdentifier("source_schema", idx.source_schema);
    const safeTable = assertSafeIdentifier("source_table", idx.source_table);
    const safeId = assertSafeIdentifier("id_column", idx.id_column);
    const safeCols = [
      safeId,
      ...idx.content_columns.map((c) => assertSafeIdentifier("content_column", c)),
      ...(idx.owner_column ? [assertSafeIdentifier("owner_column", idx.owner_column)] : []),
      ...idx.metadata_columns.map((c) => assertSafeIdentifier("metadata_column", c)),
    ];
    const uniqueCols = Array.from(new Set(safeCols)).map((c) => `"${c}"`).join(", ");
    const rows = await db.unsafe(
      `SELECT ${uniqueCols} FROM "${safeSchema}"."${safeTable}" WHERE "${safeId}"::text = $1 LIMIT 1`,
      [sourceId],
    ) as Record<string, unknown>[];
    const row = rows[0];
    if (!row) return null;

    const textParts = idx.content_columns
      .map((col) => row[col])
      .filter((v) => v != null && String(v).trim().length > 0)
      .map((v) => String(v));
    const metadata: Record<string, unknown> = {};
    for (const metaCol of idx.metadata_columns) {
      if (row[metaCol] !== undefined) metadata[metaCol] = row[metaCol];
    }
    return {
      source_id: String(row[idx.id_column]),
      content: textParts.join("\n\n"),
      owner_id: idx.owner_column && row[idx.owner_column] != null ? String(row[idx.owner_column]) : null,
      metadata,
    };
  }

  async reindexIndex(projectRef: string, indexName: string): Promise<{ queued_documents: number; chunks_upserted: number }> {
    const idx = await this.getIndex(projectRef, indexName);
    const db = await this.tenantDb(projectRef);

    if (!idx.source_table) {
      const updated = await db`
        UPDATE supacloud_search.documents
        SET stale = TRUE, updated_at = NOW()
        WHERE index_name = ${idx.name}
        RETURNING id
      ` as Array<{ id: string }>;
      await this.markProjectSearchEnabled(projectRef, true);
      return { queued_documents: updated.length, chunks_upserted: 0 };
    }

    const safeSchema = assertSafeIdentifier("source_schema", idx.source_schema);
    const safeTable = assertSafeIdentifier("source_table", idx.source_table);
    const safeId = assertSafeIdentifier("id_column", idx.id_column);
    const rows = await db.unsafe(
      `SELECT "${safeId}"::text AS source_id FROM "${safeSchema}"."${safeTable}" ORDER BY "${safeId}" LIMIT 5000`,
    ) as Array<{ source_id: string }>;

    let totalChunks = 0;
    for (const row of rows) {
      const doc = await this.pullSourceRow(db, idx, row.source_id);
      if (doc) {
        const res = await this.upsertDocuments(projectRef, idx.name, [doc]);
        totalChunks += res.chunks_upserted;
      }
    }
    await this.markProjectSearchEnabled(projectRef, true);
    return { queued_documents: rows.length, chunks_upserted: totalChunks };
  }

  async syncBatchForProject(
    projectRef: string,
    options: { batchSize?: number } = {},
  ): Promise<{ synced: number; skippedNoEmbedder: number; processedQueueEvents: number }> {
    await this.ensureTenantSearchSchema(projectRef);
    const db = await this.tenantDb(projectRef);
    const batchSize = Math.max(1, Math.min(16, options.batchSize ?? 16));
    let processedQueueEvents = 0;

    try {
      const pgmqRows = await db`
        SELECT msg_id, message FROM pgmq.read('supacloud_internal_search_sync', 30, ${batchSize})
      ` as Array<{ msg_id: number; message: Record<string, unknown> | string }>;
      for (const msg of pgmqRows) {
        const payload = parseJsonObj(msg.message);
        const indexName = typeof payload.index_name === "string" ? payload.index_name : "";
        const sourceId = typeof payload.source_id === "string" ? payload.source_id : "";
        const op = typeof payload.op === "string" ? payload.op : "";
        if (indexName && sourceId) {
          try {
            if (op === "DELETE") {
              await db`
                DELETE FROM supacloud_search.documents
                WHERE index_name = ${indexName} AND source_id = ${sourceId}
              `;
            } else {
              const idx = await this.getIndex(projectRef, indexName).catch(() => null);
              if (idx?.source_table) {
                const doc = await this.pullSourceRow(db, idx, sourceId);
                if (doc) {
                  await this.upsertDocuments(projectRef, indexName, [doc]);
                } else {
                  await db`
                    DELETE FROM supacloud_search.documents
                    WHERE index_name = ${indexName} AND source_id = ${sourceId}
                  `;
                }
              }
            }
          } catch (innerErr: unknown) {
            logger.debug("[HybridSearch] Failed to process PGMQ change event", {
              projectRef,
              indexName,
              sourceId,
              error: innerErr instanceof Error ? innerErr.message : String(innerErr),
            });
          }
        }
        await db`SELECT pgmq.delete('supacloud_internal_search_sync', ${msg.msg_id})`.catch(() => {});
        processedQueueEvents += 1;
      }
    } catch {
      // PGMQ optional in test/minimal databases
    }

    const staleRows = await db`
      SELECT d.id, d.index_name, d.content, d.content_hash, i.embedding_model
      FROM supacloud_search.documents d
      JOIN supacloud_search.indexes i ON i.name = d.index_name
      WHERE d.stale = TRUE
      ORDER BY d.updated_at ASC
      LIMIT ${batchSize}
    ` as Array<{
      id: string;
      index_name: string;
      content: string;
      content_hash: string;
      embedding_model: string | null;
    }>;

    if (staleRows.length === 0) {
      return { synced: 0, skippedNoEmbedder: 0, processedQueueEvents };
    }

    const preferredModel = staleRows[0]?.embedding_model ?? null;
    const embedded = await this.embed(
      projectRef,
      staleRows.map((row) => row.content),
      preferredModel,
    );

    if (!embedded || embedded.embeddings.length !== staleRows.length) {
      return {
        synced: 0,
        skippedNoEmbedder: staleRows.length,
        processedQueueEvents,
      };
    }

    let synced = 0;
    for (let i = 0; i < staleRows.length; i += 1) {
      const row = staleRows[i]!;
      const vec = embedded.embeddings[i]!;
      const vecLiteral = formatPgVector(vec);
      const updated = await db`
        UPDATE supacloud_search.documents
        SET embedding = ${vecLiteral}::vector,
            embedding_model = ${embedded.model},
            stale = FALSE,
            indexed_at = NOW()
        WHERE id = ${row.id}::uuid
          AND content_hash = ${row.content_hash}
        RETURNING id
      ` as Array<{ id: string }>;
      if (updated.length > 0) synced += 1;
    }

    return { synced, skippedNoEmbedder: 0, processedQueueEvents };
  }

  async getIndexStatus(projectRef: string, indexName: string): Promise<HybridSearchIndexStatus> {
    const idx = await this.getIndex(projectRef, indexName);
    const db = await this.tenantDb(projectRef);
    const [stats] = await db`
      SELECT
        COUNT(*)::int AS total_chunks,
        COUNT(*) FILTER (WHERE stale = TRUE)::int AS stale_chunks,
        COUNT(*) FILTER (WHERE stale = FALSE)::int AS indexed_chunks,
        MIN(updated_at) FILTER (WHERE stale = TRUE) AS oldest_stale_at
      FROM supacloud_search.documents
      WHERE index_name = ${idx.name}
    ` as Array<{
      total_chunks: number;
      stale_chunks: number;
      indexed_chunks: number;
      oldest_stale_at: string | Date | null;
    }>;

    let queueDepth: number | null = null;
    try {
      const [qRow] = await db`
        SELECT queue_length FROM pgmq.metrics('supacloud_internal_search_sync')
      ` as Array<{ queue_length: number }>;
      if (qRow?.queue_length !== undefined) queueDepth = Number(qRow.queue_length);
    } catch {
      queueDepth = null;
    }

    const nowMs = this.deps.now ? this.deps.now() : Date.now();
    const oldestStaleIso = stats?.oldest_stale_at
      ? new Date(String(stats.oldest_stale_at)).toISOString()
      : null;
    const stalenessSeconds = oldestStaleIso
      ? Math.max(0, Math.floor((nowMs - Date.parse(oldestStaleIso)) / 1000))
      : 0;

    return {
      index_name: idx.name,
      total_chunks: Number(stats?.total_chunks ?? 0),
      stale_chunks: Number(stats?.stale_chunks ?? 0),
      indexed_chunks: Number(stats?.indexed_chunks ?? 0),
      oldest_stale_at: oldestStaleIso,
      staleness_seconds: stalenessSeconds,
      tokenizer: idx.tokenizer,
      pgmq_queue_depth: queueDepth,
    };
  }

  async queryHybrid(
    projectRef: string,
    indexName: string,
    input: HybridSearchQueryInput,
    authContext?: HybridSearchAuthContext,
  ): Promise<{
    hits: HybridSearchHit[];
    vector_fallback: boolean;
    tokenizer: string;
  }> {
    if (!input.query || !input.query.trim()) {
      throw new ValidationError("query must not be empty");
    }
    const idx = await this.getIndex(projectRef, indexName);
    const db = await this.tenantDb(projectRef);

    let queryVector: number[] | null = Array.isArray(input.query_embedding) && input.query_embedding.length > 0
      ? input.query_embedding
      : null;
    let vectorFallback = false;

    if (!queryVector && input.use_vector !== false) {
      const embedded = await this.embed(projectRef, [input.query], idx.embedding_model);
      if (embedded && embedded.embeddings[0] && embedded.embeddings[0].length > 0) {
        queryVector = embedded.embeddings[0];
      } else {
        vectorFallback = true;
      }
    }

    const vectorParam = queryVector ? formatPgVector(queryVector) : null;
    const matchCount = Math.max(1, Math.min(200, Math.floor(input.limit ?? 20)));
    const rrfK = Math.max(1, Math.min(1000, Math.floor(input.rrf_k ?? idx.rrf_k)));
    const vectorWeight = input.vector_weight ?? 1.0;
    const textWeight = input.text_weight ?? 1.0;
    const trigramWeight = input.trigram_weight ?? 0.5;
    const metadataFilterJson = JSON.stringify(input.metadata_filter ?? {});

    const runQuery = async (executor: SQL) => {
      if (authContext?.role) {
        const safeRole = ALLOWED_JWT_ROLES.has(authContext.role) ? authContext.role : "anon";
        const claimsPayload = JSON.stringify({
          ...(authContext.claims ?? {}),
          role: safeRole,
          ...(authContext.sub ? { sub: authContext.sub } : {}),
        });
        await executor.unsafe(`SET LOCAL ROLE ${safeRole}`);
        await executor`
          SELECT
            set_config('request.jwt.claims', ${claimsPayload}, true),
            set_config('request.jwt.claim.role', ${safeRole}, true),
            set_config('request.jwt.claim.sub', ${authContext.sub ?? ""}, true)
        `;
      }
      return await executor`
        SELECT
          id,
          source_id,
          chunk_index,
          content,
          metadata,
          rrf_score,
          vector_rank,
          text_rank,
          trigram_rank
        FROM public.supacloud_hybrid_search(
          ${idx.name},
          ${input.query},
          ${vectorParam},
          ${matchCount},
          ${rrfK},
          ${vectorWeight},
          ${textWeight},
          ${trigramWeight},
          ${metadataFilterJson}::jsonb
        )
      ` as Record<string, unknown>[];
    };

    let rows: Record<string, unknown>[];
    if (authContext?.role && typeof (db as { begin?: unknown }).begin === "function") {
      rows = await db.begin(async (tx) => await runQuery(tx as unknown as SQL));
    } else {
      rows = await runQuery(db);
    }

    const hits: HybridSearchHit[] = rows.map((r) => ({
      id: String(r.id),
      source_id: String(r.source_id),
      chunk_index: Number(r.chunk_index ?? 0),
      content: String(r.content ?? ""),
      metadata: parseJsonObj(r.metadata),
      rrf_score: Number(r.rrf_score ?? 0),
      vector_rank: r.vector_rank != null ? Number(r.vector_rank) : null,
      text_rank: r.text_rank != null ? Number(r.text_rank) : null,
      trigram_rank: r.trigram_rank != null ? Number(r.trigram_rank) : null,
    }));

    return {
      hits,
      vector_fallback: vectorFallback,
      tokenizer: idx.tokenizer,
    };
  }

  // ─── Stage 3 Collection Contract (compatible with @supacloud/js SearchClient) ─

  private async ensureCollectionSchema(): Promise<void> {
    if (this.collectionSchemaReady) return;
    await this.mgmtDb.unsafe(`
      CREATE TABLE IF NOT EXISTS project_search_collections (
        project_ref VARCHAR(50) NOT NULL,
        name VARCHAR(64) NOT NULL,
        source_schema VARCHAR(64) NOT NULL DEFAULT 'public',
        source_table VARCHAR(64) NOT NULL,
        id_column VARCHAR(64) NOT NULL DEFAULT 'id',
        text_columns JSONB NOT NULL DEFAULT '[]'::jsonb,
        metadata_columns JSONB NOT NULL DEFAULT '[]'::jsonb,
        embedding_provider VARCHAR(64),
        embedding_model TEXT NOT NULL DEFAULT 'text-embedding-3-small',
        dimensions INTEGER NOT NULL DEFAULT 1536,
        chunk_size INTEGER NOT NULL DEFAULT 800,
        chunk_overlap INTEGER NOT NULL DEFAULT 120,
        fts_config VARCHAR(64) NOT NULL DEFAULT 'simple',
        rrf_k INTEGER NOT NULL DEFAULT 60,
        vector_weight DOUBLE PRECISION NOT NULL DEFAULT 1.0,
        lexical_weight DOUBLE PRECISION NOT NULL DEFAULT 1.0,
        pgmq_queue VARCHAR(128) NOT NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        PRIMARY KEY (project_ref, name)
      )
    `);
    this.collectionSchemaReady = true;
  }

  async listCollections(projectRef: string): Promise<SearchCollectionRecord[]> {
    await this.getProjectOrThrow(projectRef);
    await this.ensureCollectionSchema();
    const rows = await this.mgmtDb`
      SELECT * FROM project_search_collections
      WHERE project_ref = ${projectRef}
      ORDER BY created_at DESC
    ` as Record<string, unknown>[];
    return rows.map(mapCollectionRow);
  }

  async getCollection(projectRef: string, name: string): Promise<SearchCollectionRecord> {
    await this.getProjectOrThrow(projectRef);
    await this.ensureCollectionSchema();
    const safeName = assertSafeIdentifier("collection_name", name);
    const [row] = await this.mgmtDb`
      SELECT * FROM project_search_collections
      WHERE project_ref = ${projectRef} AND name = ${safeName}
    ` as Record<string, unknown>[];
    if (!row) {
      throw new NotFoundError(`Search collection '${safeName}' not found`);
    }
    return mapCollectionRow(row);
  }

  async upsertCollection(
    projectRef: string,
    input: UpsertSearchCollectionInput,
  ): Promise<SearchCollectionRecord> {
    await this.getProjectOrThrow(projectRef);
    await this.ensureCollectionSchema();

    const name = assertSafeIdentifier("collection_name", input.name);
    const sourceSchema = assertSafeIdentifier("source_schema", input.source_schema ?? "public");
    const sourceTable = assertSafeIdentifier("source_table", input.source_table);
    const idColumn = assertSafeIdentifier("id_column", input.id_column ?? "id");
    const textColumns = input.text_columns.map((c) => assertSafeIdentifier("text_column", c));
    const metadataColumns = (input.metadata_columns ?? []).map((c) => assertSafeIdentifier("metadata_column", c));
    if (textColumns.length === 0) {
      throw new ValidationError("text_columns must not be empty");
    }
    const ftsConfig = assertSafeIdentifier("fts_config", input.fts_config ?? "simple");
    const pgmqQueue = assertSafeIdentifier("pgmq_queue", input.pgmq_queue ?? `search_sync_${name}`);
    const embeddingProvider = input.embedding_provider ?? null;
    const embeddingModel = input.embedding_model ?? "text-embedding-3-small";
    const dimensions = Math.max(1, Math.min(4096, Math.floor(input.dimensions ?? 1536)));
    const chunkSize = Math.max(100, Math.min(8_000, Math.floor(input.chunk_size ?? 800)));
    const chunkOverlap = Math.max(0, Math.min(Math.floor(chunkSize / 2), Math.floor(input.chunk_overlap ?? 120)));
    const rrfK = Math.max(1, Math.min(1000, Math.floor(input.rrf_k ?? 60)));
    const vectorWeight = input.vector_weight ?? 1.0;
    const lexicalWeight = input.lexical_weight ?? 1.0;

    const [row] = await this.mgmtDb`
      INSERT INTO project_search_collections (
        project_ref, name, source_schema, source_table, id_column,
        text_columns, metadata_columns, embedding_provider, embedding_model,
        dimensions, chunk_size, chunk_overlap, fts_config, rrf_k,
        vector_weight, lexical_weight, pgmq_queue
      ) VALUES (
        ${projectRef},
        ${name},
        ${sourceSchema},
        ${sourceTable},
        ${idColumn},
        ${JSON.stringify(textColumns)}::text::jsonb,
        ${JSON.stringify(metadataColumns)}::text::jsonb,
        ${embeddingProvider},
        ${embeddingModel},
        ${dimensions},
        ${chunkSize},
        ${chunkOverlap},
        ${ftsConfig},
        ${rrfK},
        ${vectorWeight},
        ${lexicalWeight},
        ${pgmqQueue}
      )
      ON CONFLICT (project_ref, name) DO UPDATE SET
        source_schema = EXCLUDED.source_schema,
        source_table = EXCLUDED.source_table,
        id_column = EXCLUDED.id_column,
        text_columns = EXCLUDED.text_columns,
        metadata_columns = EXCLUDED.metadata_columns,
        embedding_provider = EXCLUDED.embedding_provider,
        embedding_model = EXCLUDED.embedding_model,
        dimensions = EXCLUDED.dimensions,
        chunk_size = EXCLUDED.chunk_size,
        chunk_overlap = EXCLUDED.chunk_overlap,
        fts_config = EXCLUDED.fts_config,
        rrf_k = EXCLUDED.rrf_k,
        vector_weight = EXCLUDED.vector_weight,
        lexical_weight = EXCLUDED.lexical_weight,
        pgmq_queue = EXCLUDED.pgmq_queue,
        updated_at = NOW()
      RETURNING *
    ` as Record<string, unknown>[];

    return mapCollectionRow(row!);
  }

  async deleteCollection(projectRef: string, name: string): Promise<{ deleted: boolean }> {
    const col = await this.getCollection(projectRef, name);
    await this.mgmtDb`
      DELETE FROM project_search_collections
      WHERE project_ref = ${projectRef} AND name = ${col.name}
    `;
    return { deleted: true };
  }

  async provisionCollection(
    projectRef: string,
    name: string,
    options: { apply?: boolean } = {},
  ): Promise<{ collection: SearchCollectionRecord; sql: string; applied: boolean }> {
    const collection = await this.getCollection(projectRef, name);
    const ddl = buildHybridSearchTenantSql(collection);
    if (options.apply) {
      const db = await this.tenantDb(projectRef);
      await db.unsafe(ddl);
      return { collection, sql: ddl, applied: true };
    }
    return { collection, sql: ddl, applied: false };
  }

  async indexDocuments(
    projectRef: string,
    name: string,
    documents: IndexSearchDocumentInput[],
  ): Promise<{
    collection: string;
    embedded_chunks: number;
    skipped_chunks: number;
    deleted_documents: number;
  }> {
    const collection = await this.getCollection(projectRef, name);
    const db = await this.tenantDb(projectRef);
    const chunkTable = `chunks_${collection.name}`;

    let embeddedChunks = 0;
    let skippedChunks = 0;
    let deletedDocuments = 0;

    for (const doc of documents) {
      const sourceId = String(doc.source_id);
      if (!sourceId) continue;

      if (doc.delete) {
        await db.unsafe(`DELETE FROM supacloud_search."${chunkTable}" WHERE source_id = $1`, [sourceId]);
        deletedDocuments += 1;
        continue;
      }

      const rawText = typeof doc.content === "string" && doc.content.length > 0
        ? doc.content
        : collection.text_columns
            .map((c) => doc.fields?.[c])
            .filter((v) => v != null && String(v).trim().length > 0)
            .map(String)
            .join("\n\n");

      const chunks = chunkDocumentText(rawText, {
        chunkSize: collection.chunk_size,
        chunkOverlap: collection.chunk_overlap,
      });

      const existingRows = await db.unsafe(
        `SELECT chunk_index, content_hash FROM supacloud_search."${chunkTable}" WHERE source_id = $1`,
        [sourceId],
      ) as Array<{ chunk_index: number; content_hash: string }>;
      const existingByIndex = new Map(existingRows.map((r) => [Number(r.chunk_index), String(r.content_hash)]));

      const toEmbed = chunks.filter((c) => existingByIndex.get(c.index) !== c.contentHash);
      skippedChunks += chunks.length - toEmbed.length;

      if (toEmbed.length > 0) {
        const embedded = await this.embed(
          projectRef,
          toEmbed.map((c) => c.content),
          collection.embedding_model,
          collection.embedding_provider,
        );
        if (!embedded || embedded.embeddings.length !== toEmbed.length) {
          throw new ValidationError("Embedding provider unavailable or returned unexpected vector count");
        }
        const metaJson = JSON.stringify(doc.metadata ?? {});
        for (let i = 0; i < toEmbed.length; i += 1) {
          const chunk = toEmbed[i]!;
          const vecLiteral = formatPgVector(embedded.embeddings[i]!);
          await db.unsafe(
            `INSERT INTO supacloud_search."${chunkTable}" (source_id, chunk_index, content, content_hash, metadata, embedding, content_tsv)
             VALUES ($1, $2, $3, $4, $5::jsonb, $6::vector, to_tsvector('${collection.fts_config}', $3))
             ON CONFLICT (source_id, chunk_index) DO UPDATE SET
               content = EXCLUDED.content,
               content_hash = EXCLUDED.content_hash,
               metadata = EXCLUDED.metadata,
               embedding = EXCLUDED.embedding,
               content_tsv = EXCLUDED.content_tsv,
               updated_at = NOW()`,
            [sourceId, chunk.index, chunk.content, chunk.contentHash, metaJson, vecLiteral],
          );
          embeddedChunks += 1;
        }
      }

      await db.unsafe(
        `DELETE FROM supacloud_search."${chunkTable}" WHERE source_id = $1 AND chunk_index >= $2`,
        [sourceId, chunks.length],
      );
    }

    return {
      collection: collection.name,
      embedded_chunks: embeddedChunks,
      skipped_chunks: skippedChunks,
      deleted_documents: deletedDocuments,
    };
  }

  async syncPendingOutbox(
    projectRef: string,
    name: string,
    batchSize = 20,
  ): Promise<{ processed: number; indexed_documents: number; deleted_documents: number }> {
    const collection = await this.getCollection(projectRef, name);
    const db = await this.tenantDb(projectRef);
    const safeLimit = Math.max(1, Math.min(200, Math.floor(batchSize)));

    const pgmqCheck = await db.unsafe(
      "SELECT to_regprocedure('pgmq.read(text,integer,integer)') IS NOT NULL AS ready",
    ) as Array<{ ready?: boolean }>;
    const pgmqReady = Boolean(pgmqCheck[0]?.ready);

    let processed = 0;
    let indexedDocuments = 0;
    let deletedDocuments = 0;

    const handleEvent = async (sourceId: string, op: string) => {
      if (op.toUpperCase() === "DELETE") {
        await this.indexDocuments(projectRef, collection.name, [{ source_id: sourceId, delete: true }]);
        deletedDocuments += 1;
        return;
      }
      const cols = Array.from(
        new Set([collection.id_column, ...collection.text_columns, ...collection.metadata_columns]),
      )
        .map((c) => `"${assertSafeIdentifier("col", c)}"`)
        .join(", ");
      const rows = await db.unsafe(
        `SELECT ${cols} FROM "${collection.source_schema}"."${collection.source_table}" WHERE "${collection.id_column}"::text = $1 LIMIT 1`,
        [sourceId],
      ) as Record<string, unknown>[];
      const row = rows[0];
      if (!row) {
        await this.indexDocuments(projectRef, collection.name, [{ source_id: sourceId, delete: true }]);
        deletedDocuments += 1;
        return;
      }
      const fields: Record<string, unknown> = {};
      for (const tc of collection.text_columns) fields[tc] = row[tc];
      const metadata: Record<string, unknown> = {};
      for (const mc of collection.metadata_columns) {
        if (row[mc] !== undefined) metadata[mc] = row[mc];
      }
      await this.indexDocuments(projectRef, collection.name, [{ source_id: sourceId, fields, metadata }]);
      indexedDocuments += 1;
    };

    if (pgmqReady) {
      const msgs = await db.unsafe(
        `SELECT msg_id, message FROM pgmq.read('${collection.pgmq_queue}', 30, $1)`,
        [safeLimit],
      ) as Array<{ msg_id: number; message: unknown }>;
      for (const msg of msgs) {
        const payload = parseJsonObj(msg.message);
        const sourceId = typeof payload.source_id === "string" ? payload.source_id : "";
        const op = typeof payload.op === "string" ? payload.op : "UPDATE";
        if (sourceId) await handleEvent(sourceId, op);
        await db.unsafe(`SELECT pgmq.delete('${collection.pgmq_queue}', $1)`, [msg.msg_id]);
        processed += 1;
      }
      return { processed, indexed_documents: indexedDocuments, deleted_documents: deletedDocuments };
    }

    const outboxRows = await db.unsafe(
      "SELECT id, source_id, op FROM supacloud_search.sync_outbox WHERE collection_name = $1 ORDER BY id ASC LIMIT $2",
      [collection.name, safeLimit],
    ) as Array<{ id: number; source_id: string; op: string }>;
    for (const row of outboxRows) {
      await handleEvent(String(row.source_id), String(row.op));
      await db.unsafe("DELETE FROM supacloud_search.sync_outbox WHERE id = $1", [row.id]);
      processed += 1;
    }
    return { processed, indexed_documents: indexedDocuments, deleted_documents: deletedDocuments };
  }

  async queryCollection(
    projectRef: string,
    name: string,
    input: QuerySearchCollectionInput,
  ): Promise<{
    collection: string;
    mode: "hybrid" | "vector" | "lexical";
    results: Array<{
      source_id: string;
      chunk_index: number;
      content: string;
      metadata: Record<string, unknown>;
      rrf_score: number;
      vector_rank: number | null;
      lexical_rank: number | null;
    }>;
  }> {
    const collection = await this.getCollection(projectRef, name);
    const db = await this.tenantDb(projectRef);
    const mode = input.mode ?? "hybrid";
    const limit = Math.max(1, Math.min(200, Math.floor(input.limit ?? 20)));
    const chunkTable = `chunks_${collection.name}`;

    let vectorHits: RrfInputHit[] = [];
    if (mode === "hybrid" || mode === "vector") {
      let queryVec = Array.isArray(input.query_vector) && input.query_vector.length > 0
        ? input.query_vector
        : null;
      if (!queryVec && input.query?.trim()) {
        const embedded = await this.embed(
          projectRef,
          [input.query],
          collection.embedding_model,
          collection.embedding_provider,
        );
        queryVec = embedded?.embeddings[0] ?? null;
      }
      if (queryVec) {
        const rows = await db.unsafe(
          `SELECT source_id, chunk_index, content, metadata, (embedding <=> $1::vector) AS distance
           FROM supacloud_search."${chunkTable}"
           ORDER BY embedding <=> $1::vector ASC
           LIMIT $2`,
          [formatPgVector(queryVec), limit * 3],
        ) as Array<Record<string, unknown>>;
        vectorHits = rows.map((r, i) => ({
          source_id: String(r.source_id),
          chunk_index: Number(r.chunk_index ?? 0),
          content: String(r.content ?? ""),
          metadata: parseJsonObj(r.metadata),
          rank: i + 1,
        }));
      }
    }

    let lexicalHits: RrfInputHit[] = [];
    if ((mode === "hybrid" || mode === "lexical") && input.query?.trim()) {
      const rows = await db.unsafe(
        `SELECT source_id, chunk_index, content, metadata,
                ts_rank_cd(content_tsv, plainto_tsquery('${collection.fts_config}', $1)) AS lexical_score
         FROM supacloud_search."${chunkTable}"
         WHERE content_tsv @@ plainto_tsquery('${collection.fts_config}', $1)
         ORDER BY lexical_score DESC
         LIMIT $2`,
        [input.query, limit * 3],
      ) as Array<Record<string, unknown>>;
      lexicalHits = rows.map((r, i) => ({
        source_id: String(r.source_id),
        chunk_index: Number(r.chunk_index ?? 0),
        content: String(r.content ?? ""),
        metadata: parseJsonObj(r.metadata),
        rank: i + 1,
      }));
    }

    const rrfInput = {
      vectorHits,
      lexicalHits,
      rrfK: collection.rrf_k,
      vectorWeight: collection.vector_weight,
      lexicalWeight: collection.lexical_weight,
      limit,
    };
    const results = (await fuseHybridRrfWithRust(rrfInput)) ?? mergeHybridRrfResults(rrfInput);

    return {
      collection: collection.name,
      mode,
      results,
    };
  }
}

export const hybridSearchService = new HybridSearchService();

CREATE SCHEMA IF NOT EXISTS supacloud_search;

DO $$
BEGIN
  CREATE EXTENSION IF NOT EXISTS pg_trgm;
EXCEPTION WHEN OTHERS THEN
  NULL;
END
$$;

DO $$
BEGIN
  CREATE EXTENSION IF NOT EXISTS vector;
EXCEPTION WHEN OTHERS THEN
  NULL;
END
$$;

CREATE TABLE IF NOT EXISTS supacloud_search.indexes (
  name TEXT PRIMARY KEY,
  source_schema TEXT NOT NULL DEFAULT 'public',
  source_table TEXT,
  id_column TEXT DEFAULT 'id',
  content_columns TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
  owner_column TEXT,
  metadata_columns TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
  tokenizer TEXT NOT NULL DEFAULT 'auto',
  embedding_model TEXT,
  embedding_dimensions INTEGER NOT NULL DEFAULT 1536,
  chunk_size INTEGER NOT NULL DEFAULT 800,
  chunk_overlap INTEGER NOT NULL DEFAULT 120,
  rrf_k INTEGER NOT NULL DEFAULT 60,
  sync_mode TEXT NOT NULL DEFAULT 'async_pgmq',
  trigger_installed BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS supacloud_search.documents (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  index_name TEXT NOT NULL REFERENCES supacloud_search.indexes(name) ON DELETE CASCADE,
  source_id TEXT NOT NULL,
  chunk_index INTEGER NOT NULL DEFAULT 0,
  owner_id UUID,
  content TEXT NOT NULL,
  content_hash TEXT NOT NULL,
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
  search_text TSVECTOR,
  embedding_model TEXT,
  stale BOOLEAN NOT NULL DEFAULT TRUE,
  indexed_at TIMESTAMPTZ,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (index_name, source_id, chunk_index)
);

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_type WHERE typname = 'vector') THEN
    IF NOT EXISTS (
      SELECT 1 FROM information_schema.columns
      WHERE table_schema = 'supacloud_search'
        AND table_name = 'documents'
        AND column_name = 'embedding'
    ) THEN
      ALTER TABLE supacloud_search.documents ADD COLUMN embedding vector;
    END IF;
  ELSE
    IF NOT EXISTS (
      SELECT 1 FROM information_schema.columns
      WHERE table_schema = 'supacloud_search'
        AND table_name = 'documents'
        AND column_name = 'embedding'
    ) THEN
      ALTER TABLE supacloud_search.documents ADD COLUMN embedding DOUBLE PRECISION[];
    END IF;
  END IF;
END
$$;

ALTER TABLE supacloud_search.documents ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS supacloud_search_documents_rls ON supacloud_search.documents;
CREATE POLICY supacloud_search_documents_rls
  ON supacloud_search.documents
  FOR SELECT
  USING (auth.role() = 'service_role' OR owner_id IS NULL OR owner_id = auth.uid());

CREATE INDEX IF NOT EXISTS supacloud_search_documents_fts_idx
  ON supacloud_search.documents USING GIN (search_text);

CREATE INDEX IF NOT EXISTS supacloud_search_documents_stale_idx
  ON supacloud_search.documents (index_name, stale, updated_at ASC);

CREATE INDEX IF NOT EXISTS supacloud_search_documents_source_idx
  ON supacloud_search.documents (index_name, source_id);

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_opclass WHERE opcname = 'gin_trgm_ops') THEN
    EXECUTE 'CREATE INDEX IF NOT EXISTS supacloud_search_documents_trgm_idx ON supacloud_search.documents USING GIN (content gin_trgm_ops)';
  END IF;
END
$$;

CREATE OR REPLACE FUNCTION supacloud_search.cjk_bigram_tokenize(input TEXT)
RETURNS TEXT
LANGUAGE plpgsql
IMMUTABLE
AS $$
DECLARE
  chars TEXT[];
  len INT;
  i INT;
  ch TEXT;
  next_ch TEXT;
  cjk_run TEXT := '';
  latin_buf TEXT := '';
  tokens TEXT[] := ARRAY[]::TEXT[];
  j INT;
BEGIN
  IF input IS NULL OR btrim(input) = '' THEN
    RETURN '';
  END IF;
  chars := string_to_array(lower(input), NULL);
  len := COALESCE(array_length(chars, 1), 0);
  FOR i IN 1..len LOOP
    ch := chars[i];
    IF ch ~ '[\u4E00-\u9FFF\u3400-\u4DBF]' THEN
      IF latin_buf <> '' THEN
        tokens := array_append(tokens, latin_buf);
        latin_buf := '';
      END IF;
      tokens := array_append(tokens, ch);
      IF i < len THEN
        next_ch := chars[i + 1];
        IF next_ch ~ '[\u4E00-\u9FFF\u3400-\u4DBF]' THEN
          tokens := array_append(tokens, ch || next_ch);
        END IF;
      END IF;
    ELSIF ch ~ '[a-z0-9_]' THEN
      latin_buf := latin_buf || ch;
    ELSE
      IF latin_buf <> '' THEN
        tokens := array_append(tokens, latin_buf);
        latin_buf := '';
      END IF;
    END IF;
  END LOOP;
  IF latin_buf <> '' THEN
    tokens := array_append(tokens, latin_buf);
  END IF;
  RETURN array_to_string(tokens, ' ');
END
$$;

CREATE OR REPLACE FUNCTION supacloud_search.build_tsvector(
  input TEXT,
  tokenizer TEXT DEFAULT 'auto'
)
RETURNS TSVECTOR
LANGUAGE plpgsql
STABLE
AS $$
DECLARE
  has_chinese_cfg BOOLEAN := FALSE;
BEGIN
  IF input IS NULL OR btrim(input) = '' THEN
    RETURN ''::tsvector;
  END IF;
  IF tokenizer IN ('auto', 'chinese', 'zhparser', 'pg_jieba') THEN
    SELECT EXISTS (SELECT 1 FROM pg_ts_config WHERE cfgname = 'chinese') INTO has_chinese_cfg;
    IF has_chinese_cfg THEN
      RETURN to_tsvector('chinese'::regconfig, input) || to_tsvector('simple', supacloud_search.cjk_bigram_tokenize(input));
    END IF;
  END IF;
  RETURN to_tsvector('simple', supacloud_search.cjk_bigram_tokenize(input));
END
$$;

CREATE OR REPLACE FUNCTION supacloud_search.build_tsquery(
  query TEXT,
  tokenizer TEXT DEFAULT 'auto'
)
RETURNS TSQUERY
LANGUAGE plpgsql
STABLE
AS $$
DECLARE
  has_chinese_cfg BOOLEAN := FALSE;
BEGIN
  IF query IS NULL OR btrim(query) = '' THEN
    RETURN plainto_tsquery('simple', '');
  END IF;
  IF tokenizer IN ('auto', 'chinese', 'zhparser', 'pg_jieba') THEN
    SELECT EXISTS (SELECT 1 FROM pg_ts_config WHERE cfgname = 'chinese') INTO has_chinese_cfg;
    IF has_chinese_cfg THEN
      RETURN plainto_tsquery('chinese'::regconfig, query);
    END IF;
  END IF;
  RETURN plainto_tsquery('simple', supacloud_search.cjk_bigram_tokenize(query));
END
$$;

CREATE OR REPLACE FUNCTION supacloud_search.enqueue_source_change()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
AS $$
DECLARE
  v_index_name TEXT := TG_ARGV[0];
  v_id_column TEXT := COALESCE(NULLIF(TG_ARGV[1], ''), 'id');
  v_row JSONB;
  v_source_id TEXT;
BEGIN
  v_row := CASE WHEN TG_OP = 'DELETE' THEN to_jsonb(OLD) ELSE to_jsonb(NEW) END;
  v_source_id := v_row ->> v_id_column;
  IF v_source_id IS NULL THEN
    RETURN CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
  END IF;

  IF TG_OP = 'DELETE' THEN
    DELETE FROM supacloud_search.documents
    WHERE index_name = v_index_name AND source_id = v_source_id;
  ELSE
    UPDATE supacloud_search.documents
    SET stale = TRUE, updated_at = NOW()
    WHERE index_name = v_index_name AND source_id = v_source_id;
  END IF;

  IF to_regprocedure('pgmq.send(text,jsonb)') IS NOT NULL THEN
    BEGIN
      PERFORM pgmq.send(
        'supacloud_internal_search_sync',
        jsonb_build_object(
          'index_name', v_index_name,
          'source_id', v_source_id,
          'op', TG_OP,
          'enqueued_at', NOW()
        )
      );
    EXCEPTION WHEN OTHERS THEN
      NULL;
    END;
  END IF;

  RETURN CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
END
$$;

CREATE OR REPLACE FUNCTION public.supacloud_hybrid_search(
  p_index_name TEXT,
  p_query_text TEXT,
  p_query_embedding TEXT DEFAULT NULL,
  p_match_count INT DEFAULT 20,
  p_rrf_k INT DEFAULT 60,
  p_vector_weight DOUBLE PRECISION DEFAULT 1.0,
  p_text_weight DOUBLE PRECISION DEFAULT 1.0,
  p_trigram_weight DOUBLE PRECISION DEFAULT 0.5,
  p_metadata_filter JSONB DEFAULT '{}'::jsonb
)
RETURNS TABLE (
  id UUID,
  source_id TEXT,
  chunk_index INT,
  content TEXT,
  metadata JSONB,
  rrf_score DOUBLE PRECISION,
  vector_rank INT,
  text_rank INT,
  trigram_rank INT
)
LANGUAGE plpgsql
STABLE
SECURITY INVOKER
AS $$
DECLARE
  v_tokenizer TEXT := 'auto';
  v_limit INT := GREATEST(1, LEAST(COALESCE(p_match_count, 20), 200));
  v_k INT := GREATEST(1, COALESCE(p_rrf_k, 60));
  v_tsq TSQUERY;
  v_has_vector_type BOOLEAN := FALSE;
  v_has_trgm BOOLEAN := FALSE;
BEGIN
  SELECT COALESCE(idx.tokenizer, 'auto')
  INTO v_tokenizer
  FROM supacloud_search.indexes idx
  WHERE idx.name = p_index_name;

  v_tsq := supacloud_search.build_tsquery(p_query_text, v_tokenizer);
  SELECT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'vector') INTO v_has_vector_type;
  SELECT to_regprocedure('similarity(text,text)') IS NOT NULL INTO v_has_trgm;

  RETURN QUERY
  WITH base AS (
    SELECT
      d.id,
      d.source_id,
      d.chunk_index,
      d.content,
      d.metadata,
      d.search_text,
      d.embedding::text AS embedding_text
    FROM supacloud_search.documents d
    WHERE d.index_name = p_index_name
      AND (
        p_metadata_filter IS NULL
        OR p_metadata_filter = '{}'::jsonb
        OR d.metadata @> p_metadata_filter
      )
  ),
  vec_hits AS (
    SELECT
      b.id,
      ROW_NUMBER() OVER (
        ORDER BY
          CASE
            WHEN p_query_embedding IS NOT NULL AND v_has_vector_type AND b.embedding_text IS NOT NULL
            THEN (b.embedding_text::vector <=> p_query_embedding::vector)
            ELSE 999999.0
          END ASC
      )::INT AS rk
    FROM base b
    WHERE p_query_embedding IS NOT NULL AND v_has_vector_type AND b.embedding_text IS NOT NULL
    LIMIT v_limit * 3
  ),
  fts_hits AS (
    SELECT
      b.id,
      ROW_NUMBER() OVER (ORDER BY ts_rank_cd(b.search_text, v_tsq) DESC)::INT AS rk
    FROM base b
    WHERE p_query_text IS NOT NULL
      AND btrim(p_query_text) <> ''
      AND b.search_text @@ v_tsq
    LIMIT v_limit * 3
  ),
  trgm_hits AS (
    SELECT
      b.id,
      ROW_NUMBER() OVER (
        ORDER BY CASE WHEN v_has_trgm THEN similarity(b.content, p_query_text) ELSE 0.0 END DESC
      )::INT AS rk
    FROM base b
    WHERE v_has_trgm
      AND p_query_text IS NOT NULL
      AND btrim(p_query_text) <> ''
      AND similarity(b.content, p_query_text) > 0.08
    LIMIT v_limit * 3
  ),
  fused AS (
    SELECT
      b.id,
      b.source_id,
      b.chunk_index,
      b.content,
      b.metadata,
      (
        COALESCE(p_vector_weight / (v_k + vh.rk), 0.0)
        + COALESCE(p_text_weight / (v_k + fh.rk), 0.0)
        + COALESCE(p_trigram_weight / (v_k + th.rk), 0.0)
      )::DOUBLE PRECISION AS score,
      vh.rk AS v_rk,
      fh.rk AS f_rk,
      th.rk AS t_rk
    FROM base b
    LEFT JOIN vec_hits vh ON vh.id = b.id
    LEFT JOIN fts_hits fh ON fh.id = b.id
    LEFT JOIN trgm_hits th ON th.id = b.id
    WHERE vh.rk IS NOT NULL OR fh.rk IS NOT NULL OR th.rk IS NOT NULL
  )
  SELECT
    fused.id,
    fused.source_id,
    fused.chunk_index,
    fused.content,
    fused.metadata,
    fused.score AS rrf_score,
    fused.v_rk AS vector_rank,
    fused.f_rk AS text_rank,
    fused.t_rk AS trigram_rank
  FROM fused
  ORDER BY fused.score DESC
  LIMIT v_limit;
END
$$;

GRANT USAGE ON SCHEMA supacloud_search TO anon, authenticated, service_role;
GRANT SELECT ON supacloud_search.indexes TO anon, authenticated, service_role;
GRANT SELECT ON supacloud_search.documents TO anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION supacloud_search.cjk_bigram_tokenize(TEXT) TO anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION supacloud_search.build_tsvector(TEXT, TEXT) TO anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION supacloud_search.build_tsquery(TEXT, TEXT) TO anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.supacloud_hybrid_search(
  TEXT, TEXT, TEXT, INT, INT, DOUBLE PRECISION, DOUBLE PRECISION, DOUBLE PRECISION, JSONB
) TO anon, authenticated, service_role;

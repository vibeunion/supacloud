export interface QueryTab {
  id: string;
  name: string;
  sql: string;
  results: Record<string, unknown>[] | null;
  error: string | null;
  explainResults: Record<string, unknown>[] | null;
  command: string | null;
  statementCount: number | null;
  rowCount: number | null;
  durationMs: number | null;
  notebookTitle: string;
}

export const SQL_TEMPLATES = [
    {
      id: "rls-table",
      labelKey: "SqlEditor.template_rls_table",
      sql: `-- Starter table with Row Level Security (RLS)
CREATE TABLE IF NOT EXISTS public.items (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL DEFAULT auth.uid(),
  title text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE public.items ENABLE ROW LEVEL SECURITY;

CREATE POLICY "items_select_own" ON public.items
  FOR SELECT TO authenticated
  USING (auth.uid() = user_id);

CREATE POLICY "items_insert_own" ON public.items
  FOR INSERT TO authenticated
  WITH CHECK (auth.uid() = user_id);`,
    },
    {
      id: "active-queries",
      labelKey: "SqlEditor.template_active_queries",
      sql: `SELECT pid, usename, state, wait_event_type, wait_event,
       now() - query_start AS duration, left(query, 240) AS query
FROM pg_stat_activity
WHERE datname = current_database()
  AND pid <> pg_backend_pid()
ORDER BY query_start ASC NULLS LAST;`,
    },
    {
      id: "table-sizes",
      labelKey: "SqlEditor.template_table_sizes",
      sql: `SELECT schemaname, relname AS table_name,
       n_live_tup AS estimated_rows,
       pg_size_pretty(pg_total_relation_size(relid)) AS total_size,
       pg_size_pretty(pg_indexes_size(relid)) AS index_size
FROM pg_stat_user_tables
ORDER BY pg_total_relation_size(relid) DESC
LIMIT 30;`,
    },
    {
      id: "slow-queries",
      labelKey: "SqlEditor.template_slow_queries",
      sql: `SELECT calls,
       round(total_exec_time::numeric, 2) AS total_ms,
       round(mean_exec_time::numeric, 2) AS mean_ms,
       rows,
       left(query, 200) AS query
FROM pg_stat_statements
ORDER BY mean_exec_time DESC
LIMIT 20;`,
    },
    {
      id: "extensions",
      labelKey: "SqlEditor.template_extensions",
      sql: `SELECT name, default_version, installed_version, comment
FROM pg_available_extensions
WHERE installed_version IS NOT NULL
ORDER BY name;`,
    },
  ] as const;

export type SqlAiPreset = "generate" | "fix_error" | "rls_policy" | "suggest_indexes";

export interface SqlAiMessage {
  readonly role: "system" | "user" | "assistant";
  readonly content: string;
}

export interface BuildSqlAssistantInput {
  readonly preset: SqlAiPreset;
  readonly prompt: string;
  readonly currentSql: string;
  readonly lastError?: string | null;
  readonly schemaSummary?: string;
}

const PRESET_INSTRUCTIONS: Record<SqlAiPreset, string> = {
  generate:
    "Write clean, production-ready PostgreSQL 18 SQL satisfying the user request. Prefer parameterized/safe DDL and explicit schema qualification (e.g. public.table).",
  fix_error:
    "Diagnose the PostgreSQL error against the provided SQL, briefly explain the root cause, and provide the corrected SQL inside a ```sql code block.",
  rls_policy:
    "Author or audit PostgreSQL Row Level Security (RLS) policies for Supabase/Postrust roles (`anon`, `authenticated`, `service_role`) using `auth.uid()` / `auth.jwt()`. Also note any recommended B-tree indexes for predicate columns.",
  suggest_indexes:
    "Analyze the provided SQL or table schema and recommend `CREATE INDEX CONCURRENTLY IF NOT EXISTS ...` statements targeting WHERE, JOIN, ORDER BY, and RLS filter predicates.",
};

export function buildSqlAssistantMessages(input: BuildSqlAssistantInput): SqlAiMessage[] {
  const systemParts = [
    "You are SupaCloud SQL & RLS Assistant for PostgreSQL 18 (Postrust + GoTrue).",
    PRESET_INSTRUCTIONS[input.preset],
    "Always wrap runnable SQL in a single ```sql ... ``` fenced block.",
  ];

  const userParts: string[] = [];
  if (input.schemaSummary?.trim()) {
    userParts.push(`Schema context:\n${input.schemaSummary.trim()}`);
  }
  if (input.currentSql.trim()) {
    userParts.push(`Current editor SQL:\n\`\`\`sql\n${input.currentSql.trim()}\n\`\`\``);
  }
  if (input.lastError?.trim()) {
    userParts.push(`Last execution error:\n${input.lastError.trim()}`);
  }
  if (input.prompt.trim()) {
    userParts.push(`Task:\n${input.prompt.trim()}`);
  }

  return [
    { role: "system", content: systemParts.join(" ") },
    { role: "user", content: userParts.join("\n\n") || PRESET_INSTRUCTIONS[input.preset] },
  ];
}

export function extractSqlFromAiResponse(text: string): string {
  const sqlFence = text.match(/```(?:sql|postgresql|postgres)?\s*\r?\n([\s\S]*?)```/i);
  if (sqlFence?.[1]?.trim()) {
    return sqlFence[1].trim();
  }
  return text.trim();
}

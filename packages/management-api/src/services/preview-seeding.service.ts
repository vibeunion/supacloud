export type PiiAnonymizeStrategy = "email_hash" | "phone_mask" | "redact" | "nullify";

export interface PreviewPiiColumnRule {
  readonly schema?: string;
  readonly table: string;
  readonly column: string;
  readonly strategy: PiiAnonymizeStrategy;
}

export interface PreviewSeedingConfig {
  readonly enabled: boolean;
  readonly seed_sql?: string;
  readonly anonymize_columns?: readonly PreviewPiiColumnRule[];
}

export class PreviewSeedingValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PreviewSeedingValidationError";
  }
}

const PG_IDENT_PATTERN = /^[A-Za-z_][A-Za-z0-9_$-]{0,62}$/;
const MAX_SEED_SQL_BYTES = 64 * 1024;
const FORBIDDEN_SEED_PATTERNS: readonly RegExp[] = [
  /\bALTER\s+SYSTEM\b/i,
  /\b(?:CREATE|ALTER|DROP)\s+ROLE\b/i,
  /\b(?:CREATE|ALTER|DROP)\s+USER\b/i,
  /\bDROP\s+DATABASE\b/i,
  /\bCOPY\b[\s\S]*\bPROGRAM\b/i,
  /\bpg_read_file\b/i,
  /\bpg_read_binary_file\b/i,
  /\bpg_execute_server_program\b/i,
];

function quoteIdent(id: string): string {
  if (!PG_IDENT_PATTERN.test(id)) {
    throw new PreviewSeedingValidationError(`Invalid PostgreSQL identifier in preview seeding rule: "${id}"`);
  }
  return `"${id.replaceAll('"', '""')}"`;
}

export function validatePreviewSeedSql(sqlText: string): string {
  const trimmed = sqlText.trim();
  if (!trimmed) return "";
  if (Buffer.byteLength(trimmed, "utf8") > MAX_SEED_SQL_BYTES) {
    throw new PreviewSeedingValidationError(`Preview seed SQL exceeds ${MAX_SEED_SQL_BYTES} bytes limit`);
  }
  for (const pattern of FORBIDDEN_SEED_PATTERNS) {
    if (pattern.test(trimmed)) {
      throw new PreviewSeedingValidationError(
        `Preview seed SQL contains forbidden privileged statement matching ${pattern.source}`,
      );
    }
  }
  return trimmed;
}

/**
 * Generates deterministic PostgreSQL anonymization SQL statements for PII columns
 * inside ephemeral PR preview databases so cloned production snapshots never expose real user PII.
 */
export function buildAnonymizationSql(rules: readonly PreviewPiiColumnRule[]): string[] {
  const statements: string[] = [];
  for (const rule of rules) {
    const schema = quoteIdent(rule.schema?.trim() || "public");
    const table = quoteIdent(rule.table.trim());
    const col = quoteIdent(rule.column.trim());
    let expr: string;
    switch (rule.strategy) {
      case "email_hash":
        expr = `CASE WHEN ${col} IS NULL THEN NULL ELSE 'anon-' || substr(md5(${col}::text), 1, 10) || '@preview.local' END`;
        break;
      case "phone_mask":
        expr = `CASE WHEN ${col} IS NULL THEN NULL ELSE regexp_replace(${col}::text, '.(?=.{4})', '*', 'g') END`;
        break;
      case "redact":
        expr = `'[REDACTED_PREVIEW]'`;
        break;
      case "nullify":
        expr = `NULL`;
        break;
    }
    statements.push(`UPDATE ${schema}.${table} SET ${col} = ${expr};`);
  }
  return statements;
}

export async function applyPreviewSeeding(input: {
  readonly dbName: string;
  readonly config: PreviewSeedingConfig;
  readonly executeSql: (statement: string) => Promise<void>;
}): Promise<{
  readonly applied: boolean;
  readonly anonymizedColumns: number;
  readonly executedSeedSql: boolean;
}> {
  if (!input.config.enabled) {
    return { applied: false, anonymizedColumns: 0, executedSeedSql: false };
  }

  const anonymizeStatements = buildAnonymizationSql(input.config.anonymize_columns ?? []);
  const seedSql = input.config.seed_sql ? validatePreviewSeedSql(input.config.seed_sql) : "";

  for (const stmt of anonymizeStatements) {
    await input.executeSql(stmt);
  }
  if (seedSql) {
    await input.executeSql(seedSql);
  }

  return {
    applied: true,
    anonymizedColumns: anonymizeStatements.length,
    executedSeedSql: Boolean(seedSql),
  };
}

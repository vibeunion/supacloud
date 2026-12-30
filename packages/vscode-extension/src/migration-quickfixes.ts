export interface MigrationTextRange {
  readonly start: { readonly line: number; readonly character: number };
  readonly end: { readonly line: number; readonly character: number };
}

export interface PlatformMigrationQuickFix {
  readonly code:
    | "SC_MIGRATE_OPENAPI_JSON"
    | "SC_MIGRATE_PROJECT_REF_HEADER"
    | "SC_MIGRATE_RETIRED_STORAGE_ROUTE"
    | "SC_MIGRATE_RETIRED_DATABASE_SQL_ROUTE";
  readonly message: string;
  readonly title: string;
  readonly range: MigrationTextRange;
  readonly replacement: string;
}

function lineOffsetsOf(source: string): number[] {
  const offsets = [0];
  for (let i = 0; i < source.length; i += 1) {
    if (source[i] === "\n") offsets.push(i + 1);
  }
  return offsets;
}

function offsetToPosition(offsets: readonly number[], offset: number): { line: number; character: number } {
  let lo = 0;
  let hi = offsets.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    if (offsets[mid]! <= offset) {
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  const line = Math.max(0, hi);
  return { line, character: offset - offsets[line]! };
}

export function rangesOverlap(a: MigrationTextRange, b: MigrationTextRange): boolean {
  const aEndsBeforeB =
    a.end.line < b.start.line
    || (a.end.line === b.start.line && a.end.character < b.start.character);
  const bEndsBeforeA =
    b.end.line < a.start.line
    || (b.end.line === a.start.line && b.end.character < a.start.character);
  return !aEndsBeforeB && !bEndsBeforeA;
}

/**
 * Scans TypeScript/JavaScript source text for deprecated or retired SupaCloud
 * platform symbols/headers/routes and produces deterministic Quick Fix edits:
 * 1. `OPENAPI_JSON` -> `serializeOpenApiDocument()` (or `serializeOpenApiDocument` in import specifiers)
 * 2. `"x-project-ref"` -> `"x-supacloud-project-ref"`
 * 3. `"/v1/storage/..."` -> `"/storage/v1/..."`
 * 4. `"/v1/projects/<ref>/database/sql"` -> `"/v1/projects/<ref>/database/query"`
 */
export function findPlatformMigrationFixes(sourceText: string): PlatformMigrationQuickFix[] {
  if (!sourceText) return [];
  const offsets = lineOffsetsOf(sourceText);
  const fixes: PlatformMigrationQuickFix[] = [];

  const toRange = (startOffset: number, endOffset: number): MigrationTextRange => ({
    start: offsetToPosition(offsets, startOffset),
    end: offsetToPosition(offsets, endOffset),
  });

  // 1. OPENAPI_JSON -> serializeOpenApiDocument() (or named import symbol inside `import { ... }`)
  const openApiRegex = /\bOPENAPI_JSON\b/g;
  for (let match = openApiRegex.exec(sourceText); match !== null; match = openApiRegex.exec(sourceText)) {
    const start = match.index;
    const end = start + match[0].length;
    const pos = offsetToPosition(offsets, start);
    const lineStart = offsets[pos.line]!;
    const lineEnd = pos.line + 1 < offsets.length ? offsets[pos.line + 1]! : sourceText.length;
    const lineText = sourceText.slice(lineStart, lineEnd);
    const isImportOrExport = /^\s*(?:import|export)\b/.test(lineText) && /\{[^}]*\bOPENAPI_JSON\b/.test(lineText);
    const replacement = isImportOrExport ? "serializeOpenApiDocument" : "serializeOpenApiDocument()";
    fixes.push({
      code: "SC_MIGRATE_OPENAPI_JSON",
      message: "OPENAPI_JSON is deprecated; call serializeOpenApiDocument() from generated/openapi.ts instead.",
      title: `Replace OPENAPI_JSON with ${replacement}`,
      range: toRange(start, end),
      replacement,
    });
  }

  // 2. Quoted x-project-ref header -> x-supacloud-project-ref
  const headerRegex = /(["'`])x-project-ref\1/gi;
  for (let match = headerRegex.exec(sourceText); match !== null; match = headerRegex.exec(sourceText)) {
    const quote = match[1]!;
    const innerStart = match.index + quote.length;
    const innerEnd = innerStart + "x-project-ref".length;
    fixes.push({
      code: "SC_MIGRATE_PROJECT_REF_HEADER",
      message: "Legacy header 'x-project-ref' is retired after cutover; use 'x-supacloud-project-ref'.",
      title: "Migrate 'x-project-ref' to 'x-supacloud-project-ref'",
      range: toRange(innerStart, innerEnd),
      replacement: "x-supacloud-project-ref",
    });
  }

  // 3. Retired control-plane /v1/storage/... route -> canonical data-plane /storage/v1/...
  const storageRouteRegex = /(["'`])([^"'`\r\n]*?)\/v1\/storage(\/[^"'`\r\n]*?)?\1/g;
  for (let match = storageRouteRegex.exec(sourceText); match !== null; match = storageRouteRegex.exec(sourceText)) {
    const quote = match[1]!;
    const prefix = match[2] ?? "";
    const segStart = match.index + quote.length + prefix.length;
    const segEnd = segStart + "/v1/storage".length;
    fixes.push({
      code: "SC_MIGRATE_RETIRED_STORAGE_ROUTE",
      message: "Control-plane '/v1/storage/*' proxy is retired; route directly to data-plane '/storage/v1/*'.",
      title: "Migrate retired '/v1/storage' route to '/storage/v1'",
      range: toRange(segStart, segEnd),
      replacement: "/storage/v1",
    });
  }

  // 4. Retired /v1/projects/<ref>/database/sql route -> /v1/projects/<ref>/database/query
  const dbSqlRouteRegex = /\/v1\/projects\/([^/"'`\s]+)\/database\/sql\b/g;
  for (let match = dbSqlRouteRegex.exec(sourceText); match !== null; match = dbSqlRouteRegex.exec(sourceText)) {
    const full = match[0];
    const suffixOffset = full.lastIndexOf("/sql");
    const sqlStart = match.index + suffixOffset;
    const sqlEnd = sqlStart + "/sql".length;
    fixes.push({
      code: "SC_MIGRATE_RETIRED_DATABASE_SQL_ROUTE",
      message: "Control-plane '/v1/projects/{ref}/database/sql' is retired; use '/v1/projects/{ref}/database/query'.",
      title: "Migrate retired '/database/sql' endpoint to '/database/query'",
      range: toRange(sqlStart, sqlEnd),
      replacement: "/query",
    });
  }

  return fixes.sort(
    (a, b) =>
      a.range.start.line - b.range.start.line
      || a.range.start.character - b.range.start.character,
  );
}

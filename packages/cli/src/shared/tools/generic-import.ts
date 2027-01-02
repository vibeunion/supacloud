import { existsSync, readFileSync, statSync } from "node:fs";
import { basename } from "node:path";

export type GenericImportSource = "mysql" | "csv" | "sql";

export interface MigrationImportIssue {
  severity: "warning" | "error";
  code: string;
  message: string;
  table?: string;
  row?: number;
  column?: string;
}

export interface MigrationImportReport {
  source: GenericImportSource;
  tables: number;
  rows_validated: number;
  rows_valid: number;
  rows_rejected: number;
  insert_statements_skipped?: number;
  issues: MigrationImportIssue[];
}

export interface GenericImportFile {
  file: string;
  name: string;
  sql: string;
  source: "mysql-ddl" | "csv-import" | "sql";
}

export interface GenericImportResult {
  files: GenericImportFile[];
  warnings: string[];
  errors: MigrationImportIssue[];
  report: MigrationImportReport;
}

type ColumnType =
  | "text"
  | "varchar"
  | "integer"
  | "bigint"
  | "smallint"
  | "numeric"
  | "boolean"
  | "uuid"
  | "date"
  | "timestamp"
  | "timestamptz"
  | "jsonb";

interface CsvColumnMapping {
  source: string;
  target: string;
  type: ColumnType;
  required: boolean;
  primaryKey: boolean;
  maxLength?: number;
}

interface CsvMapping {
  schema: string;
  table: string;
  nullValue: string;
  columns: CsvColumnMapping[];
  inferred: boolean;
}

const MAX_ISSUES = 200;
const IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]*$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function addIssue(issues: MigrationImportIssue[], issue: MigrationImportIssue): void {
  if (issues.length < MAX_ISSUES) {
    issues.push(issue);
  } else {
    // Keep the bounded report, but never let earlier warnings hide the first error.
    if (issue.severity === "error" && !issues.some((entry) => entry.severity === "error")) {
      issues[MAX_ISSUES - 1] = issue;
    }
    if (issues.length === MAX_ISSUES) {
      issues.push({
        severity: "warning",
        code: "issues_truncated",
        message: "Additional import validation issues were truncated.",
      });
    }
  }
}

export function formatMigrationIssue(issue: MigrationImportIssue): string {
  const location = [
    issue.table ? `table ${issue.table}` : "",
    issue.row !== undefined ? `row ${issue.row}` : "",
    issue.column ? `column ${issue.column}` : "",
  ].filter(Boolean).join(" ");
  return `${location ? `${location}: ` : ""}${issue.message} [${issue.code}]`;
}

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function quoteIdent(value: string): string {
  return `"${value}"`;
}

function quoteSqlString(value: string): string {
  const escaped = value.replace(/'/g, "''");
  return value.includes("\\") ? `E'${escaped.replace(/\\/g, "\\\\")}'` : `'${escaped}'`;
}

function readTextFile(path: string): { text?: string; error?: string } {
  if (!existsSync(path) || !statSync(path).isFile()) {
    return { error: `Input file not found: ${path}` };
  }
  try {
    return { text: readFileSync(path, "utf8") };
  } catch (error) {
    return { error: `Failed to read input file: ${error instanceof Error ? error.message : String(error)}` };
  }
}

function finish(
  source: GenericImportSource,
  files: GenericImportFile[],
  issues: MigrationImportIssue[],
  counts: Omit<MigrationImportReport, "source" | "issues">,
): GenericImportResult {
  const errors = issues.filter((issue) => issue.severity === "error");
  const warnings = issues
    .filter((issue) => issue.severity === "warning")
    .map(formatMigrationIssue);
  const report: MigrationImportReport = { source, ...counts, issues };
  return {
    files: errors.length > 0 ? [] : files,
    warnings,
    errors,
    report,
  };
}

function normalizeIdentifier(source: string, fallback: string): string {
  const normalized = source
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_]+/g, "_")
    .replace(/^_+|_+$/g, "");
  if (!normalized) return fallback;
  return /^[0-9]/.test(normalized) ? `_${normalized}` : normalized;
}

function normalizeColumnType(raw: unknown): ColumnType | null {
  if (typeof raw !== "string") return null;
  const value = raw.trim().toLowerCase();
  switch (value) {
    case "text":
      return "text";
    case "varchar":
      return "varchar";
    case "int":
    case "integer":
      return "integer";
    case "bigint":
      return "bigint";
    case "smallint":
      return "smallint";
    case "decimal":
    case "numeric":
      return "numeric";
    case "bool":
    case "boolean":
      return "boolean";
    case "uuid":
      return "uuid";
    case "date":
      return "date";
    case "timestamp":
      return "timestamp";
    case "timestamptz":
    case "timestamp with time zone":
      return "timestamptz";
    case "json":
    case "jsonb":
      return "jsonb";
    default:
      return null;
  }
}

function sqlTypeFor(column: CsvColumnMapping): string {
  if (column.type === "varchar" && column.maxLength !== undefined) {
    return `varchar(${column.maxLength})`;
  }
  if (column.type === "timestamptz") return "timestamp with time zone";
  return column.type;
}

interface ParsedCsvRow {
  cells: string[];
  quoted: boolean;
}

function parseCsv(text: string): { rows: ParsedCsvRow[]; error?: string } {
  const input = text.startsWith("\uFEFF") ? text.slice(1) : text;
  const rows: ParsedCsvRow[] = [];
  let row: string[] = [];
  let field = "";
  let inQuotes = false;
  let afterClosingQuote = false;
  let rowQuoted = false;
  for (let index = 0; index < input.length; index += 1) {
    const char = input[index] ?? "";
    if (inQuotes) {
      if (char === "\"") {
        if (input[index + 1] === "\"") {
          field += "\"";
          index += 1;
        } else {
          inQuotes = false;
          afterClosingQuote = true;
        }
      } else {
        field += char;
      }
      continue;
    }
    if (char === "\"" && field.length === 0 && !afterClosingQuote) {
      inQuotes = true;
      rowQuoted = true;
    } else if (char === ",") {
      row.push(field);
      field = "";
      afterClosingQuote = false;
    } else if (char === "\r" || char === "\n") {
      if (char === "\r" && input[index + 1] === "\n") index += 1;
      row.push(field);
      field = "";
      rows.push({ cells: row, quoted: rowQuoted });
      row = [];
      afterClosingQuote = false;
      rowQuoted = false;
    } else if (afterClosingQuote) {
      return { rows: [], error: "CSV input has unexpected characters after a closing quote." };
    } else {
      field += char;
    }
  }
  if (inQuotes) return { rows: [], error: "CSV input has an unterminated quoted field." };
  if (field.length > 0 || row.length > 0 || rowQuoted) {
    row.push(field);
    rows.push({ cells: row, quoted: rowQuoted });
  }
  return { rows };
}

function parseCsvMapping(
  raw: unknown,
  headers: string[],
  fallbackTable: string,
  issues: MigrationImportIssue[],
): CsvMapping | null {
  const inferredColumns = (): CsvColumnMapping[] => {
    const used = new Set<string>();
    return headers.map((header, index) => {
      let target = normalizeIdentifier(header, `column_${index + 1}`);
      let suffix = 1;
      while (used.has(target)) {
        suffix += 1;
        target = `${normalizeIdentifier(header, `column_${index + 1}`)}_${suffix}`;
      }
      used.add(target);
      return {
        source: header,
        target,
        type: "text",
        required: false,
        primaryKey: false,
      };
    });
  };
  if (raw === undefined) {
    addIssue(issues, {
      severity: "warning",
      code: "inferred_mapping",
      message: "No mapping file supplied; inferred text columns from CSV headers.",
    });
    return {
      schema: "public",
      table: normalizeIdentifier(fallbackTable, "imported_table"),
      nullValue: "",
      columns: inferredColumns(),
      inferred: true,
    };
  }
  const mapping = record(raw);
  if (!mapping) {
    addIssue(issues, {
      severity: "error",
      code: "invalid_mapping",
      message: "CSV mapping file must contain a JSON object.",
    });
    return null;
  }
  const schemaRaw = typeof mapping["schema"] === "string" ? mapping["schema"].trim() : "public";
  const tableRaw = typeof mapping["table"] === "string" ? mapping["table"].trim() : fallbackTable;
  if (!IDENTIFIER.test(schemaRaw) || !IDENTIFIER.test(tableRaw)) {
    addIssue(issues, {
      severity: "error",
      code: "invalid_identifier",
      message: "Mapping schema and table must be valid PostgreSQL identifiers.",
    });
    return null;
  }
  const nullValue = typeof mapping["null_value"] === "string" ? mapping["null_value"] : "";
  const rawColumns = mapping["columns"];
  if (rawColumns !== undefined && !Array.isArray(rawColumns)) {
    addIssue(issues, {
      severity: "error",
      code: "invalid_mapping",
      message: "Mapping columns must be an array.",
    });
    return null;
  }
  if (rawColumns === undefined) {
    addIssue(issues, {
      severity: "warning",
      code: "inferred_mapping",
      message: "No mapping columns supplied; inferred text columns from CSV headers.",
    });
    return {
      schema: schemaRaw,
      table: tableRaw,
      nullValue,
      columns: inferredColumns(),
      inferred: true,
    };
  }
  const headerSet = new Set(headers);
  const usedTargets = new Set<string>();
  const columns: CsvColumnMapping[] = [];
  const entries = rawColumns;
  for (const entry of entries) {
    const item = record(entry);
    if (!item) {
      addIssue(issues, {
        severity: "error",
        code: "invalid_mapping",
        message: "Each mapping column must be an object.",
      });
      return null;
    }
    const source = typeof item["source"] === "string" ? item["source"] : "";
    const target = typeof item["target"] === "string" ? item["target"] : source;
    if (!source || !item["target"]) {
      addIssue(issues, {
        severity: "error",
        code: "invalid_mapping",
        message: "Mapping columns require both source and target names.",
      });
      return null;
    }
    if (!headerSet.has(source)) {
      addIssue(issues, {
        severity: "error",
        code: "missing_source_column",
        message: `Mapped source column '${source}' is not present in the CSV header.`,
        column: source,
      });
      continue;
    }
    if (!IDENTIFIER.test(target)) {
      addIssue(issues, {
        severity: "error",
        code: "invalid_identifier",
        message: `Target column '${target}' must be a valid PostgreSQL identifier.`,
        column: target,
      });
      continue;
    }
    if (usedTargets.has(target)) {
      addIssue(issues, {
        severity: "error",
        code: "duplicate_target_column",
        message: `Target column '${target}' is mapped more than once.`,
        column: target,
      });
      continue;
    }
    usedTargets.add(target);
    const type = normalizeColumnType(item["type"] ?? "text");
    if (!type) {
      addIssue(issues, {
        severity: "error",
        code: "unsupported_column_type",
        message: `Unsupported target column type '${String(item["type"] ?? "")}'.`,
        column: target,
      });
      continue;
    }
    const maxLengthRaw = item["max_length"];
    let maxLength: number | undefined;
    if (maxLengthRaw !== undefined) {
      if (typeof maxLengthRaw !== "number" || !Number.isInteger(maxLengthRaw) || maxLengthRaw <= 0) {
        addIssue(issues, {
          severity: "error",
          code: "invalid_max_length",
          message: "max_length must be a positive integer.",
          column: target,
        });
        continue;
      }
      maxLength = maxLengthRaw;
    }
    columns.push({
      source,
      target,
      type,
      required: item["required"] === true,
      primaryKey: item["primary_key"] === true,
      ...(maxLength !== undefined ? { maxLength } : {}),
    });
  }
  if (columns.length === 0 && issues.every((issue) => issue.severity !== "error")) {
    addIssue(issues, {
      severity: "error",
      code: "empty_mapping",
      message: "Mapping does not contain any usable columns.",
    });
  }
  return {
    schema: schemaRaw,
    table: tableRaw,
    nullValue,
    columns,
    inferred: false,
  };
}

function isValidDate(value: string): boolean {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const date = new Date(Date.UTC(year, month - 1, day));
  return date.getUTCFullYear() === year
    && date.getUTCMonth() === month - 1
    && date.getUTCDate() === day;
}

function isValidTimestamp(value: string): boolean {
  const match = /^(\d{4}-\d{2}-\d{2})[ T](\d{2}):(\d{2})(?::(\d{2})(?:\.\d{1,6})?)?(?:Z|([+-])(\d{2})(?::?(\d{2}))?)?$/.exec(value);
  if (!match?.[1] || !match[2] || !match[3]) return false;
  if (!isValidDate(match[1])) return false;
  const hour = Number(match[2]);
  const minute = Number(match[3]);
  const second = match[4] !== undefined ? Number(match[4]) : 0;
  if (hour > 23 || minute > 59 || second > 59) return false;
  if (match[6] !== undefined) {
    const tzHour = Number(match[6]);
    const tzMinute = match[7] !== undefined ? Number(match[7]) : 0;
    if (tzHour > 23 || tzMinute > 59) return false;
  }
  return true;
}

function formatCellValue(
  column: CsvColumnMapping,
  rawValue: string,
  nullValue: string,
  issues: MigrationImportIssue[],
  table: string,
  rowNumber: number,
): { literal?: string; failed: boolean } {
  if (rawValue === nullValue) {
    if (column.required) {
      addIssue(issues, {
        severity: "error",
        code: "missing_required",
        message: "Required column value is empty.",
        table,
        row: rowNumber,
        column: column.target,
      });
      return { failed: true };
    }
    return { literal: "NULL", failed: false };
  }
  if (rawValue.includes("\u0000")) {
    addIssue(issues, {
      severity: "error",
      code: "invalid_text",
      message: "Value contains a NUL byte that PostgreSQL text types cannot store.",
      table,
      row: rowNumber,
      column: column.target,
    });
    return { failed: true };
  }
  if (column.maxLength !== undefined && [...rawValue].length > column.maxLength) {
    addIssue(issues, {
      severity: "error",
      code: "value_too_long",
      message: `Value exceeds max_length ${column.maxLength}.`,
      table,
      row: rowNumber,
      column: column.target,
    });
    return { failed: true };
  }
  const value = rawValue;
  const trimmed = rawValue.trim();
  const invalid = (code: string, message: string): { failed: true } => {
    addIssue(issues, {
      severity: "error",
      code,
      message,
      table,
      row: rowNumber,
      column: column.target,
    });
    return { failed: true };
  };
  switch (column.type) {
    case "text":
    case "varchar":
      return { literal: quoteSqlString(value), failed: false };
    case "smallint":
    case "integer":
    case "bigint": {
      if (!/^[+-]?\d+$/.test(trimmed)) return invalid("invalid_integer", "Value is not a valid integer.");
      const number = BigInt(trimmed);
      const min = column.type === "smallint" ? -32768n : column.type === "integer" ? -2147483648n : -9223372036854775808n;
      const max = column.type === "smallint" ? 32767n : column.type === "integer" ? 2147483647n : 9223372036854775807n;
      if (number < min || number > max) return invalid("integer_out_of_range", `Value is outside the ${column.type} range.`);
      return { literal: number.toString(), failed: false };
    }
    case "numeric":
      if (!/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/.test(trimmed)) {
        return invalid("invalid_numeric", "Value is not a valid numeric literal.");
      }
      return { literal: trimmed, failed: false };
    case "boolean": {
      const lowered = trimmed.toLowerCase();
      if (["true", "t", "yes", "y", "1"].includes(lowered)) return { literal: "TRUE", failed: false };
      if (["false", "f", "no", "n", "0"].includes(lowered)) return { literal: "FALSE", failed: false };
      return invalid("invalid_boolean", "Value is not a recognized boolean.");
    }
    case "uuid":
      if (!UUID.test(trimmed)) return invalid("invalid_uuid", "Value is not a valid UUID.");
      return { literal: quoteSqlString(trimmed), failed: false };
    case "date":
      if (!isValidDate(trimmed)) return invalid("invalid_date", "Value is not a valid YYYY-MM-DD date.");
      return { literal: quoteSqlString(trimmed), failed: false };
    case "timestamp":
    case "timestamptz": {
      if (!isValidTimestamp(trimmed)) {
        return invalid("invalid_timestamp", "Value is not a valid ISO-8601 timestamp.");
      }
      return { literal: quoteSqlString(trimmed), failed: false };
    }
    case "jsonb":
      try {
        JSON.parse(trimmed);
      } catch {
        return invalid("invalid_json", "Value is not valid JSON.");
      }
      return { literal: quoteSqlString(trimmed), failed: false };
  }
}

function planCsvImport(
  importFile: string,
  mappingFile: string | undefined,
  issues: MigrationImportIssue[],
): { files: GenericImportFile[]; counts: Omit<MigrationImportReport, "source" | "issues"> } {
  const input = readTextFile(importFile);
  if (input.error !== undefined || input.text === undefined) {
    addIssue(issues, { severity: "error", code: "read_failed", message: input.error ?? "Failed to read CSV input." });
    return { files: [], counts: { tables: 0, rows_validated: 0, rows_valid: 0, rows_rejected: 0 } };
  }
  const parsed = parseCsv(input.text);
  if (parsed.error !== undefined) {
    addIssue(issues, { severity: "error", code: "invalid_csv", message: parsed.error });
    return { files: [], counts: { tables: 0, rows_validated: 0, rows_valid: 0, rows_rejected: 0 } };
  }
  if (parsed.rows.length === 0) {
    addIssue(issues, { severity: "error", code: "empty_csv", message: "CSV input is empty." });
    return { files: [], counts: { tables: 0, rows_validated: 0, rows_valid: 0, rows_rejected: 0 } };
  }
  const headers = parsed.rows[0]?.cells ?? [];
  const seenHeaders = new Set<string>();
  for (let headerIndex = 0; headerIndex < headers.length; headerIndex += 1) {
    const header = headers[headerIndex] ?? "";
    if (!header.trim()) {
      addIssue(issues, {
        severity: "error",
        code: "empty_header",
        message: `CSV header at column ${headerIndex + 1} is empty.`,
      });
    } else if (seenHeaders.has(header)) {
      addIssue(issues, {
        severity: "error",
        code: "duplicate_header",
        message: `CSV header at column ${headerIndex + 1} duplicates an earlier header.`,
      });
    }
    seenHeaders.add(header);
  }
  let mappingInput: unknown;
  if (mappingFile !== undefined) {
    const mappingText = readTextFile(mappingFile);
    if (mappingText.error !== undefined || mappingText.text === undefined) {
      addIssue(issues, { severity: "error", code: "read_failed", message: mappingText.error ?? "Failed to read mapping file." });
      return { files: [], counts: { tables: 0, rows_validated: 0, rows_valid: 0, rows_rejected: 0 } };
    }
    try {
      mappingInput = JSON.parse(mappingText.text) as unknown;
    } catch {
      addIssue(issues, { severity: "error", code: "invalid_mapping", message: "Mapping file is not valid JSON." });
      return { files: [], counts: { tables: 0, rows_validated: 0, rows_valid: 0, rows_rejected: 0 } };
    }
  }
  const fallbackTable = basename(importFile).replace(/\.csv$/i, "");
  const mapping = parseCsvMapping(mappingInput, headers, fallbackTable, issues);
  if (!mapping || mapping.columns.length === 0) {
    return { files: [], counts: { tables: 0, rows_validated: 0, rows_valid: 0, rows_rejected: 0 } };
  }
  const sourceIndexes = new Map<string, number>();
  headers.forEach((header, index) => {
    if (!sourceIndexes.has(header)) sourceIndexes.set(header, index);
  });
  const insertRows: string[][] = [];
  let rowsValidated = 0;
  let rowsValid = 0;
  let rowsRejected = 0;
  for (let index = 1; index < parsed.rows.length; index += 1) {
    const parsedRow = parsed.rows[index];
    if (!parsedRow) continue;
    const row = parsedRow.cells;
    if (!parsedRow.quoted && (row.length === 0 || (row.length === 1 && row[0] === ""))) continue;
    const rowNumber = index + 1;
    rowsValidated += 1;
    if (row.length !== headers.length) {
      addIssue(issues, {
        severity: "error",
        code: "column_count_mismatch",
        message: `CSV row has ${row.length} columns; expected ${headers.length}.`,
        table: mapping.table,
        row: rowNumber,
      });
      rowsRejected += 1;
      continue;
    }
    let rowFailed = false;
    const values: string[] = [];
    for (const column of mapping.columns) {
      const sourceIndex = sourceIndexes.get(column.source);
      if (sourceIndex === undefined) {
        rowFailed = true;
        break;
      }
      const formatted = formatCellValue(
        column,
        row[sourceIndex] ?? "",
        mapping.nullValue,
        issues,
        mapping.table,
        rowNumber,
      );
      if (formatted.failed) {
        rowFailed = true;
      } else if (formatted.literal !== undefined) {
        values.push(formatted.literal);
      }
    }
    if (rowFailed) {
      rowsRejected += 1;
    } else {
      rowsValid += 1;
      insertRows.push(values);
    }
  }
  const counts = {
    tables: 1,
    rows_validated: rowsValidated,
    rows_valid: rowsValid,
    rows_rejected: rowsRejected,
  };
  if (rowsValidated === 0) {
    addIssue(issues, { severity: "warning", code: "no_data_rows", message: "CSV contains a header but no data rows.", table: mapping.table });
  }
  if (issues.some((issue) => issue.severity === "error")) {
    return { files: [], counts };
  }
  const target = `${quoteIdent(mapping.schema)}.${quoteIdent(mapping.table)}`;
  const columnNames = mapping.columns.map((column) => quoteIdent(column.target));
  const definitions = mapping.columns.map((column) => {
    const parts = [quoteIdent(column.target), sqlTypeFor(column)];
    if (column.required || column.primaryKey) parts.push("NOT NULL");
    return `  ${parts.join(" ")}`;
  });
  const primaryKeys = mapping.columns.filter((column) => column.primaryKey).map((column) => quoteIdent(column.target));
  if (primaryKeys.length > 0) definitions.push(`  PRIMARY KEY (${primaryKeys.join(", ")})`);
  const lines = [
    "-- Generated by SupaCloud migration_import (csv). Review before applying.",
    `CREATE TABLE IF NOT EXISTS ${target} (`,
    `${definitions.join(",\n")}`,
    ");",
    "",
  ];
  for (const row of insertRows) {
    lines.push(`INSERT INTO ${target} (${columnNames.join(", ")}) VALUES (${row.join(", ")});`);
  }
  const file = `000000000001_import_${mapping.table}.sql`;
  return {
    files: [{ file, name: `import_${mapping.table}`, sql: `${lines.join("\n")}\n`, source: "csv-import" }],
    counts,
  };
}

function stripSqlComments(sql: string): string {
  let out = "";
  let quote: "'" | "\"" | "`" | null = null;
  for (let index = 0; index < sql.length; index += 1) {
    const char = sql[index] ?? "";
    const next = sql[index + 1] ?? "";
    if (quote) {
      out += char;
      if (char === "\\" && quote !== "`") {
        const escaped = sql[index + 1];
        if (escaped !== undefined) {
          out += escaped;
          index += 1;
        }
      } else if (char === quote) {
        quote = null;
      }
      continue;
    }
    if (char === "'" || char === "\"" || char === "`") {
      quote = char;
      out += char;
      continue;
    }
    if (char === "-" && next === "-") {
      while (index < sql.length && sql[index] !== "\n") index += 1;
      out += "\n";
      continue;
    }
    if (char === "#") {
      while (index < sql.length && sql[index] !== "\n") index += 1;
      out += "\n";
      continue;
    }
    if (char === "/" && next === "*") {
      index += 2;
      while (index < sql.length && !(sql[index] === "*" && sql[index + 1] === "/")) index += 1;
      index += 1;
      out += " ";
      continue;
    }
    out += char;
  }
  return out;
}

function parseIdentifierAt(sql: string, start: number): { name: string; end: number } | null {
  let index = start;
  while (index < sql.length && /\s/.test(sql[index] ?? "")) index += 1;
  const opener = sql[index];
  if (opener === "`" || opener === "\"") {
    let name = "";
    index += 1;
    while (index < sql.length) {
      const char = sql[index] ?? "";
      if (char === opener) {
        if (sql[index + 1] === opener) {
          name += opener;
          index += 2;
          continue;
        }
        index += 1;
        break;
      }
      name += char;
      index += 1;
    }
    return name ? { name, end: index } : null;
  }
  const match = /^[A-Za-z_][A-Za-z0-9_$]*/.exec(sql.slice(index));
  return match ? { name: match[0], end: index + match[0].length } : null;
}

function extractBalancedParens(text: string, openIndex: number): { content: string; end: number } | null {
  if (text[openIndex] !== "(") return null;
  let depth = 1;
  let quote: "'" | "\"" | "`" | null = null;
  let cursor = openIndex + 1;
  while (cursor < text.length && depth > 0) {
    const char = text[cursor] ?? "";
    if (quote) {
      if (char === "\\" && quote !== "`") {
        cursor += 1;
      } else if (char === quote) {
        if (text[cursor + 1] === quote) {
          cursor += 1;
        } else {
          quote = null;
        }
      }
    } else if (char === "'" || char === "\"" || char === "`") {
      quote = char;
    } else if (char === "(") {
      depth += 1;
    } else if (char === ")") {
      depth -= 1;
    }
    cursor += 1;
  }
  if (depth !== 0) return null;
  return { content: text.slice(openIndex + 1, cursor - 1), end: cursor };
}

function parseMysqlTableName(sql: string, start: number): { table?: string; end: number; qualified: boolean } {
  let cursor = start;
  while (cursor < sql.length && /\s/.test(sql[cursor] ?? "")) cursor += 1;
  const first = parseIdentifierAt(sql, cursor);
  if (!first) return { end: cursor, qualified: false };
  let name = first.name;
  let qualified = false;
  cursor = first.end;
  while (cursor < sql.length && /\s/.test(sql[cursor] ?? "")) cursor += 1;
  if (sql[cursor] === ".") {
    qualified = true;
    const second = parseIdentifierAt(sql, cursor + 1);
    if (!second) return { end: cursor + 1, qualified };
    name = second.name;
    cursor = second.end;
  }
  return { table: name, end: cursor, qualified };
}

function splitTopLevel(body: string): string[] {
  const items: string[] = [];
  let start = 0;
  let depth = 0;
  let quote: "'" | "\"" | "`" | null = null;
  for (let index = 0; index < body.length; index += 1) {
    const char = body[index] ?? "";
    if (quote) {
      if (char === "\\" && quote !== "`") {
        index += 1;
      } else if (char === quote) {
        if (body[index + 1] === quote) {
          index += 1;
        } else {
          quote = null;
        }
      }
      continue;
    }
    if (char === "'" || char === "\"" || char === "`") {
      quote = char;
    } else if (char === "(") {
      depth += 1;
    } else if (char === ")") {
      depth = Math.max(0, depth - 1);
    } else if (char === "," && depth === 0) {
      items.push(body.slice(start, index).trim());
      start = index + 1;
    }
  }
  const tail = body.slice(start).trim();
  if (tail) items.push(tail);
  return items;
}

function parseMysqlColumnList(raw: string): { columns: string[]; prefixesIgnored: boolean } | null {
  const columns: string[] = [];
  let prefixesIgnored = false;
  for (const segment of splitTopLevel(raw)) {
    let value = segment.trim().replace(/\s+(?:ASC|DESC)$/i, "").trim();
    if (/\(\s*\d+\s*\)$/.test(value)) {
      prefixesIgnored = true;
      value = value.replace(/\(\s*\d+\s*\)$/, "").trim();
    }
    const parsed = parseIdentifierAt(value, 0);
    if (!parsed || parsed.end !== value.length || !IDENTIFIER.test(parsed.name)) return null;
    columns.push(parsed.name);
  }
  return columns.length > 0 ? { columns, prefixesIgnored } : null;
}

function skipOptionalUsingClause(text: string, start: number): number {
  const rest = text.slice(start);
  const usingMatch = /^\s*USING\s+(?:BTREE|HASH|RTREE|[A-Za-z_][A-Za-z0-9_]*)\s*/i.exec(rest);
  return usingMatch ? start + usingMatch[0].length : start;
}

function parseOptionalIndexName(text: string, start: number): { name?: string; end: number } {
  let cursor = start;
  while (cursor < text.length && /\s/.test(text[cursor] ?? "")) cursor += 1;
  if (text[cursor] === "(") return { end: cursor };
  const parsed = parseIdentifierAt(text, cursor);
  if (!parsed || parsed.name.toUpperCase() === "USING") return { end: cursor };
  return { name: parsed.name, end: parsed.end };
}

function unescapeMysqlString(raw: string): string {
  const quote = raw[0] ?? "'";
  const inner = raw.slice(1, raw.endsWith(quote) ? -1 : undefined);
  let out = "";
  for (let index = 0; index < inner.length; index += 1) {
    const char = inner[index] ?? "";
    if (char === "\\") {
      const next = inner[index + 1];
      if (next === undefined) break;
      index += 1;
      out += next === "n" ? "\n" : next === "r" ? "\r" : next === "t" ? "\t" : next === "0" ? "\u0000" : next;
    } else if (char === quote && inner[index + 1] === quote) {
      out += quote;
      index += 1;
    } else {
      out += char;
    }
  }
  return out;
}

function convertMysqlDefault(
  rawDefault: string,
  targetType: string,
  issues: MigrationImportIssue[],
  table: string,
  column: string,
): string | undefined {
  const value = rawDefault.trim();
  const upper = value.toUpperCase();
  if (/^CURRENT_TIMESTAMP(?:\(\d*\))?$/.test(upper) || upper === "NOW()") return "CURRENT_TIMESTAMP";
  if (upper === "NULL") return "NULL";
  if (targetType === "boolean") {
    if (value === "0" || value === "'0'" || upper === "B'0'" || upper === "FALSE") return "FALSE";
    if (value === "1" || value === "'1'" || upper === "B'1'" || upper === "TRUE") return "TRUE";
  }
  if (/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)$/.test(value)) return value;
  if ((value.startsWith("'") && value.endsWith("'")) || (value.startsWith("\"") && value.endsWith("\""))) {
    const decoded = unescapeMysqlString(value);
    if (decoded.includes("\u0000")) return undefined;
    return quoteSqlString(decoded);
  }
  addIssue(issues, {
    severity: "warning",
    code: "mysql_default_omitted",
    message: "MySQL column default expression could not be translated and was omitted.",
    table,
    column,
  });
  return undefined;
}

function mapMysqlType(
  rawType: string,
  rawArgs: string | undefined,
  issues: MigrationImportIssue[],
  table: string,
  column: string,
): string | null {
  const type = rawType.toLowerCase();
  const args = rawArgs?.trim();
  const integerArgs = args && /^\d+$/.test(args) ? args : undefined;
  switch (type) {
    case "bool":
    case "boolean":
      return "boolean";
    case "tinyint":
      return integerArgs === "1" ? "boolean" : "smallint";
    case "int1":
    case "int2":
    case "smallint":
      return "smallint";
    case "mediumint":
    case "int":
    case "int4":
    case "integer":
      return "integer";
    case "int8":
    case "bigint":
      return "bigint";
    case "decimal":
    case "numeric": {
      if (args && /^\d+(?:\s*,\s*\d+)?$/.test(args)) return `numeric(${args.replace(/\s+/g, "")})`;
      return "numeric";
    }
    case "float":
    case "float4":
      return "real";
    case "double":
    case "double precision":
    case "float8":
    case "real":
      return "double precision";
    case "varchar":
    case "character varying":
    case "national varchar":
    case "nvarchar":
    case "char":
    case "national char":
    case "nchar": {
      if (args && !/^\d+$/.test(args)) {
        addIssue(issues, {
          severity: "error",
          code: "invalid_mysql_type",
          message: `MySQL ${rawType} has invalid length modifiers.`,
          table,
          column,
        });
        return null;
      }
      const pgType = type.includes("char") && !type.includes("var") ? "char" : "varchar";
      return `${pgType}${args ? `(${args})` : ""}`;
    }
    case "tinytext":
    case "text":
    case "mediumtext":
    case "longtext":
    case "long varchar":
      return "text";
    case "tinyblob":
    case "blob":
    case "mediumblob":
    case "longblob":
    case "binary":
    case "varbinary":
      return "bytea";
    case "date":
      return "date";
    case "datetime":
    case "timestamp":
    case "time": {
      const pgType = type === "time" ? "time" : "timestamp";
      if (args !== undefined && args !== "") {
        if (!/^[0-6]$/.test(args)) {
          addIssue(issues, {
            severity: "error",
            code: "invalid_mysql_type",
            message: `MySQL ${rawType} has invalid fractional-seconds precision.`,
            table,
            column,
          });
          return null;
        }
        return `${pgType}(${args})`;
      }
      return pgType;
    }
    case "year":
      return "smallint";
    case "json":
      return "jsonb";
    case "enum":
    case "set":
      addIssue(issues, {
        severity: "warning",
        code: "mysql_enum_as_text",
        message: `MySQL ${rawType} was mapped to text; add a CHECK constraint if the value set must be enforced.`,
        table,
        column,
      });
      return "text";
    case "bit":
      return integerArgs === "1" ? "boolean" : "bit varying";
    default:
      addIssue(issues, {
        severity: "error",
        code: "unsupported_mysql_type",
        message: `MySQL column type '${rawType}' is not supported by the offline planner.`,
        table,
        column,
      });
      return null;
  }
}

function parseMysqlForeignKeyActions(tail: string): { sql: string; hasUnexpected: boolean } {
  let cursor = 0;
  const actions: string[] = [];
  while (cursor < tail.length) {
    while (cursor < tail.length && /\s/.test(tail[cursor] ?? "")) cursor += 1;
    if (cursor >= tail.length) break;
    const matchMatch = /^MATCH\s+(?:FULL|PARTIAL|SIMPLE)\b/i.exec(tail.slice(cursor));
    if (matchMatch) {
      actions.push(matchMatch[0].replace(/\s+/g, " ").toUpperCase());
      cursor += matchMatch[0].length;
      continue;
    }
    const onMatch = /^ON\s+(DELETE|UPDATE)\s+(SET\s+NULL|SET\s+DEFAULT|NO\s+ACTION|CASCADE|RESTRICT)\b/i.exec(tail.slice(cursor));
    if (onMatch?.[1] && onMatch[2]) {
      actions.push(`ON ${onMatch[1].toUpperCase()} ${onMatch[2].replace(/\s+/g, " ").toUpperCase()}`);
      cursor += onMatch[0].length;
      continue;
    }
    return { sql: actions.length > 0 ? ` ${actions.join(" ")}` : "", hasUnexpected: true };
  }
  return { sql: actions.length > 0 ? ` ${actions.join(" ")}` : "", hasUnexpected: false };
}

function planMysqlImport(
  importFile: string,
  issues: MigrationImportIssue[],
): { files: GenericImportFile[]; counts: Omit<MigrationImportReport, "source" | "issues"> } {
  const input = readTextFile(importFile);
  if (input.error !== undefined || input.text === undefined) {
    addIssue(issues, { severity: "error", code: "read_failed", message: input.error ?? "Failed to read MySQL input." });
    return { files: [], counts: { tables: 0, rows_validated: 0, rows_valid: 0, rows_rejected: 0 } };
  }
  const sql = stripSqlComments(input.text);
  const insertCount = (sql.match(/\bINSERT\s+INTO\b/gi) ?? []).length;
  const createScanPattern = /CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?/gi;
  const usedRelationNames = new Set<string>();
  let scanMatch: RegExpExecArray | null;
  while ((scanMatch = createScanPattern.exec(sql)) !== null) {
    const scanned = parseMysqlTableName(sql, scanMatch.index + scanMatch[0].length);
    if (scanned.table && IDENTIFIER.test(scanned.table)) {
      usedRelationNames.add(scanned.table.toLowerCase());
    }
  }
  const allocateIndexName = (table: string, rawName: string, cols: string[]): { name: string; renamed: boolean } => {
    const hasValidRaw = IDENTIFIER.test(rawName);
    if (hasValidRaw && !usedRelationNames.has(rawName.toLowerCase())) {
      usedRelationNames.add(rawName.toLowerCase());
      return { name: rawName, renamed: false };
    }
    const base = hasValidRaw
      ? normalizeIdentifier(`${table}_${rawName}`, "idx")
      : normalizeIdentifier(`${table}_${cols.join("_")}_idx`, "idx");
    let candidate = base;
    let suffix = 1;
    while (usedRelationNames.has(candidate.toLowerCase())) {
      suffix += 1;
      candidate = `${base}_${suffix}`;
    }
    usedRelationNames.add(candidate.toLowerCase());
    return { name: candidate, renamed: hasValidRaw };
  };
  const createPattern = /CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?/gi;
  const tablesSql: string[] = [];
  let tableCount = 0;
  let match: RegExpExecArray | null;
  while ((match = createPattern.exec(sql)) !== null) {
    const parsedName = parseMysqlTableName(sql, match.index + match[0].length);
    if (!parsedName.table || !IDENTIFIER.test(parsedName.table)) {
      addIssue(issues, {
        severity: "error",
        code: "invalid_table_name",
        message: "MySQL CREATE TABLE has an unsupported or invalid table name.",
      });
      break;
    }
    const table = parsedName.table;
    if (parsedName.qualified) {
      addIssue(issues, {
        severity: "warning",
        code: "mysql_database_prefix_stripped",
        message: "MySQL database qualifier on the table name was dropped; the table is mapped to schema public.",
        table,
      });
    }
    let cursor = parsedName.end;
    while (cursor < sql.length && /\s/.test(sql[cursor] ?? "")) cursor += 1;
    if (sql[cursor] !== "(") {
      addIssue(issues, {
        severity: "error",
        code: "invalid_create_table",
        message: "MySQL CREATE TABLE is missing its column definition body.",
        table,
      });
      break;
    }
    const tableBody = extractBalancedParens(sql, cursor);
    if (!tableBody) {
      addIssue(issues, {
        severity: "error",
        code: "invalid_create_table",
        message: "MySQL CREATE TABLE has unbalanced parentheses.",
        table,
      });
      break;
    }
    const body = tableBody.content;
    cursor = tableBody.end;
    let statementEnd = cursor;
    let optionsQuote: "'" | "\"" | "`" | null = null;
    while (statementEnd < sql.length) {
      const char = sql[statementEnd] ?? "";
      if (optionsQuote) {
        if (char === "\\" && optionsQuote !== "`") {
          statementEnd += 1;
        } else if (char === optionsQuote) {
          optionsQuote = null;
        }
      } else if (char === "'" || char === "\"" || char === "`") {
        optionsQuote = char;
      } else if (char === ";") {
        break;
      }
      statementEnd += 1;
    }
    const options = sql.slice(cursor, statementEnd).trim();
    if (options) {
      addIssue(issues, {
        severity: "warning",
        code: "mysql_table_options_stripped",
        message: "MySQL table options (ENGINE/CHARSET/COLLATE/COMMENT) were stripped.",
        table,
      });
    }
    tableCount += 1;
    const columnDefs: string[] = [];
    const constraintDefs: string[] = [];
    const indexes: string[] = [];
    const columns = new Set<string>();
    for (const item of splitTopLevel(body)) {
      if (!item) continue;
      if (/^(?:PRIMARY\s+KEY|UNIQUE|KEY|INDEX|FULLTEXT|SPATIAL|CONSTRAINT|FOREIGN\s+KEY|CHECK)\b/i.test(item)) {
        let constraintName: string | undefined;
        let rest = item;
        const constraintKeyword = /^CONSTRAINT\b\s*/i.exec(rest);
        if (constraintKeyword) {
          const afterKeyword = rest.slice(constraintKeyword[0].length);
          const maybeName = parseIdentifierAt(afterKeyword, 0);
          if (maybeName && !/^(?:PRIMARY|UNIQUE|FOREIGN|CHECK)$/i.test(maybeName.name)) {
            if (!IDENTIFIER.test(maybeName.name)) {
              addIssue(issues, {
                severity: "error",
                code: "invalid_constraint",
                message: "Constraint name cannot be mapped to a safe PostgreSQL identifier.",
                table,
              });
              continue;
            }
            constraintName = maybeName.name;
            rest = afterKeyword.slice(maybeName.end).trimStart();
          } else {
            rest = afterKeyword;
          }
        }
        if (/^(?:FULLTEXT|SPATIAL)\b/i.test(rest)) {
          addIssue(issues, {
            severity: "warning",
            code: "mysql_index_skipped",
            message: "FULLTEXT/SPATIAL index was skipped and requires manual review.",
            table,
          });
          continue;
        }
        if (/^CHECK\b\s*\(/i.test(rest)) {
          addIssue(issues, {
            severity: "warning",
            code: "mysql_check_constraint_skipped",
            message: "CHECK constraint was skipped and requires manual PostgreSQL review.",
            table,
          });
          continue;
        }
        const primaryKeyword = /^PRIMARY\s+KEY\b/i.exec(rest);
        if (primaryKeyword) {
          let pCursor = skipOptionalUsingClause(rest, primaryKeyword[0].length);
          while (pCursor < rest.length && /\s/.test(rest[pCursor] ?? "")) pCursor += 1;
          const parens = extractBalancedParens(rest, pCursor);
          const parsed = parens ? parseMysqlColumnList(parens.content) : null;
          if (!parsed) {
            addIssue(issues, { severity: "error", code: "invalid_index", message: "Primary key columns could not be parsed.", table });
          } else {
            if (parsed.prefixesIgnored) {
              addIssue(issues, { severity: "warning", code: "mysql_index_prefix_ignored", message: "Index prefix lengths were ignored.", table });
            }
            const prefix = constraintName ? `CONSTRAINT ${quoteIdent(constraintName)} ` : "";
            constraintDefs.push(`${prefix}PRIMARY KEY (${parsed.columns.map(quoteIdent).join(", ")})`);
          }
          continue;
        }
        const uniqueKeyword = /^UNIQUE\b(?:\s+(?:KEY|INDEX)\b)?/i.exec(rest);
        if (uniqueKeyword) {
          const optName = parseOptionalIndexName(rest, uniqueKeyword[0].length);
          let uCursor = skipOptionalUsingClause(rest, optName.end);
          while (uCursor < rest.length && /\s/.test(rest[uCursor] ?? "")) uCursor += 1;
          const parens = extractBalancedParens(rest, uCursor);
          const parsed = parens ? parseMysqlColumnList(parens.content) : null;
          if (!parsed) {
            addIssue(issues, { severity: "error", code: "invalid_index", message: "Unique index columns could not be parsed.", table });
          } else {
            if (parsed.prefixesIgnored) {
              addIssue(issues, { severity: "warning", code: "mysql_index_prefix_ignored", message: "Index prefix lengths were ignored.", table });
            }
            const effectiveName = constraintName ?? optName.name;
            const prefix = effectiveName && IDENTIFIER.test(effectiveName) ? `CONSTRAINT ${quoteIdent(effectiveName)} ` : "";
            constraintDefs.push(`${prefix}UNIQUE (${parsed.columns.map(quoteIdent).join(", ")})`);
          }
          continue;
        }
        const indexKeyword = !constraintKeyword ? /^(?:KEY|INDEX)\b/i.exec(rest) : null;
        if (indexKeyword) {
          const optName = parseOptionalIndexName(rest, indexKeyword[0].length);
          let iCursor = skipOptionalUsingClause(rest, optName.end);
          while (iCursor < rest.length && /\s/.test(rest[iCursor] ?? "")) iCursor += 1;
          const parens = extractBalancedParens(rest, iCursor);
          const parsed = parens ? parseMysqlColumnList(parens.content) : null;
          if (!parsed) {
            addIssue(issues, { severity: "error", code: "invalid_index", message: "Index columns could not be parsed.", table });
            continue;
          }
          if (parsed.prefixesIgnored) {
            addIssue(issues, { severity: "warning", code: "mysql_index_prefix_ignored", message: "Index prefix lengths were ignored.", table });
          }
          const allocated = allocateIndexName(table, optName.name ?? "", parsed.columns);
          if (allocated.renamed) {
            addIssue(issues, {
              severity: "warning",
              code: "mysql_index_renamed",
              message: `Index '${optName.name}' collided in schema public and was renamed to '${allocated.name}'.`,
              table,
            });
          }
          indexes.push(`CREATE INDEX ${quoteIdent(allocated.name)} ON ${quoteIdent("public")}.${quoteIdent(table)} (${parsed.columns.map(quoteIdent).join(", ")});`);
          continue;
        }
        const fkKeyword = /^FOREIGN\s+KEY\b/i.exec(rest);
        if (fkKeyword) {
          const optFkName = parseOptionalIndexName(rest, fkKeyword[0].length);
          let fkCursor = optFkName.end;
          while (fkCursor < rest.length && /\s/.test(rest[fkCursor] ?? "")) fkCursor += 1;
          const localParens = extractBalancedParens(rest, fkCursor);
          const localCols = localParens ? parseMysqlColumnList(localParens.content) : null;
          if (!localParens || !localCols) {
            addIssue(issues, { severity: "error", code: "invalid_constraint", message: "Foreign key local columns could not be parsed.", table });
            continue;
          }
          const refMatch = /^\s*REFERENCES\s+/i.exec(rest.slice(localParens.end));
          if (!refMatch) {
            addIssue(issues, { severity: "error", code: "invalid_constraint", message: "Foreign key constraint is missing REFERENCES clause.", table });
            continue;
          }
          const refStart = localParens.end + refMatch[0].length;
          const refTableParsed = parseMysqlTableName(rest, refStart);
          if (!refTableParsed.table || !IDENTIFIER.test(refTableParsed.table)) {
            addIssue(issues, { severity: "error", code: "invalid_constraint", message: "Foreign key references an unsupported table name.", table });
            continue;
          }
          if (refTableParsed.qualified) {
            addIssue(issues, {
              severity: "warning",
              code: "mysql_database_prefix_stripped",
              message: "MySQL database qualifier on a foreign key reference was dropped.",
              table,
            });
          }
          let refCursor = refTableParsed.end;
          while (refCursor < rest.length && /\s/.test(rest[refCursor] ?? "")) refCursor += 1;
          const refParens = extractBalancedParens(rest, refCursor);
          const refCols = refParens ? parseMysqlColumnList(refParens.content) : null;
          if (!refParens || !refCols) {
            addIssue(issues, { severity: "error", code: "invalid_constraint", message: "Foreign key referenced columns could not be parsed.", table });
            continue;
          }
          const actions = parseMysqlForeignKeyActions(rest.slice(refParens.end));
          if (actions.hasUnexpected) {
            addIssue(issues, {
              severity: "warning",
              code: "mysql_foreign_key_review",
              message: "Foreign key trailing clauses were omitted; verify referenced table/schema names and delete/update actions.",
              table,
            });
          } else {
            addIssue(issues, {
              severity: "warning",
              code: "mysql_foreign_key_review",
              message: "Foreign key references were converted syntactically; verify referenced table/schema names and delete actions.",
              table,
            });
          }
          const prefix = constraintName ? `CONSTRAINT ${quoteIdent(constraintName)} ` : "";
          constraintDefs.push(
            `${prefix}FOREIGN KEY (${localCols.columns.map(quoteIdent).join(", ")}) REFERENCES ${quoteIdent(refTableParsed.table)} (${refCols.columns.map(quoteIdent).join(", ")})${actions.sql}`,
          );
          continue;
        }
        addIssue(issues, { severity: "warning", code: "mysql_constraint_skipped", message: "Unsupported table constraint/index was skipped.", table });
        continue;
      }
      const nameParsed = parseIdentifierAt(item, 0);
      if (!nameParsed) {
        addIssue(issues, { severity: "error", code: "invalid_column_definition", message: "MySQL column definition could not be parsed.", table });
        continue;
      }
      const columnName = nameParsed.name;
      if (!IDENTIFIER.test(columnName)) {
        addIssue(issues, {
          severity: "error",
          code: "invalid_identifier",
          message: "MySQL column name cannot be mapped to a safe PostgreSQL identifier.",
          table,
          ...(columnName ? { column: columnName } : {}),
        });
        continue;
      }
      if (columns.has(columnName)) {
        addIssue(issues, { severity: "error", code: "duplicate_column", message: "MySQL table defines the same column more than once.", table, column: columnName });
        continue;
      }
      const afterName = item.slice(nameParsed.end).trimStart();
      const typeMatch = /^(double\s+precision|character\s+varying|national\s+varchar|national\s+char|long\s+varchar|[A-Za-z][A-Za-z0-9_]*)/i.exec(afterName);
      if (!typeMatch?.[1]) {
        addIssue(issues, { severity: "error", code: "invalid_column_definition", message: "MySQL column definition could not be parsed.", table, column: columnName });
        continue;
      }
      const rawType = typeMatch[1].replace(/\s+/g, " ");
      let attrStart = typeMatch[0].length;
      while (attrStart < afterName.length && /\s/.test(afterName[attrStart] ?? "")) attrStart += 1;
      let rawArgs: string | undefined;
      if (afterName[attrStart] === "(") {
        const typeParens = extractBalancedParens(afterName, attrStart);
        if (!typeParens) {
          addIssue(issues, { severity: "error", code: "invalid_column_definition", message: "MySQL column type has unbalanced parentheses.", table, column: columnName });
          continue;
        }
        rawArgs = typeParens.content;
        attrStart = typeParens.end;
      }
      const mappedType = mapMysqlType(rawType, rawArgs, issues, table, columnName);
      if (!mappedType) continue;
      let attrs = afterName.slice(attrStart);
      attrs = attrs.replace(/COMMENT\s+'(?:\\.|''|[^'])*'/gi, " ");
      attrs = attrs.replace(/\b(?:CHARACTER\s+SET|CHARSET)\s+[A-Za-z0-9_]+/gi, " ");
      attrs = attrs.replace(/\bCOLLATE\s+[A-Za-z0-9_]+/gi, " ");
      attrs = attrs.replace(/\bON\s+UPDATE\s+(?:CURRENT_TIMESTAMP(?:\(\d*\))?|NOW\(\))/gi, " ");
      let unsigned = false;
      if (/\bUNSIGNED\b/i.test(attrs)) {
        unsigned = true;
        attrs = attrs.replace(/\bUNSIGNED\b/gi, " ");
      }
      attrs = attrs.replace(/\bZEROFILL\b/gi, " ");
      if (unsigned) {
        addIssue(issues, {
          severity: "warning",
          code: "mysql_unsigned_type",
          message: "MySQL UNSIGNED modifier was dropped; add a CHECK constraint if non-negative values are required.",
          table,
          column: columnName,
        });
      }
      const autoIncrement = /\bAUTO_INCREMENT\b/i.test(attrs);
      if (autoIncrement) attrs = attrs.replace(/\bAUTO_INCREMENT\b/gi, " ");
      const inlinePrimary = /\bPRIMARY\s+KEY\b/i.test(attrs);
      if (inlinePrimary) attrs = attrs.replace(/\bPRIMARY\s+KEY\b/gi, " ");
      const inlineUnique = /\bUNIQUE\b/i.test(attrs);
      if (inlineUnique) attrs = attrs.replace(/\bUNIQUE\b/gi, " ");
      let notNull = false;
      if (/\bNOT\s+NULL\b/i.test(attrs)) {
        notNull = true;
        attrs = attrs.replace(/\bNOT\s+NULL\b/gi, " ");
      } else {
        attrs = attrs.replace(/\bNULL\b/gi, " ");
      }
      let defaultSql: string | undefined;
      const defaultMatch = /\bDEFAULT\s+([bB]'[01]+'|[xX]'[0-9A-Fa-f]+'|'(?:\\.|''|[^'])*'|"(?:\\.|""|[^"])*"|[A-Za-z0-9_+\-.()]+)/i.exec(attrs);
      if (defaultMatch?.[1]) {
        defaultSql = convertMysqlDefault(defaultMatch[1], mappedType, issues, table, columnName);
        attrs = attrs.replace(defaultMatch[0], " ");
      }
      if (attrs.replace(/[\s(),]/g, "")) {
        addIssue(issues, {
          severity: "warning",
          code: "mysql_column_attribute_ignored",
          message: "Unsupported MySQL column attribute was ignored; review the column definition manually.",
          table,
          column: columnName,
        });
      }
      columns.add(columnName);
      const parts = [quoteIdent(columnName), mappedType];
      if (notNull || inlinePrimary || autoIncrement) parts.push("NOT NULL");
      if (!autoIncrement && defaultSql !== undefined) parts.push(`DEFAULT ${defaultSql}`);
      if (autoIncrement) parts.push("GENERATED BY DEFAULT AS IDENTITY");
      if (inlinePrimary) parts.push("PRIMARY KEY");
      if (inlineUnique) parts.push("UNIQUE");
      columnDefs.push(`  ${parts.join(" ")}`);
    }
    if (columnDefs.length === 0) {
      addIssue(issues, { severity: "error", code: "empty_create_table", message: "MySQL table has no supported columns.", table });
      continue;
    }
    const allDefs = [...columnDefs, ...constraintDefs.map((def) => `  ${def}`)];
    const lines = [
      `CREATE TABLE IF NOT EXISTS ${quoteIdent("public")}.${quoteIdent(table)} (`,
      allDefs.join(",\n"),
      ");",
      ...indexes,
    ];
    tablesSql.push(lines.join("\n"));
  }
  if (tableCount === 0) {
    addIssue(issues, {
      severity: "error",
      code: "no_create_table",
      message: "No MySQL CREATE TABLE statement was found in the SQL dump.",
    });
  }
  if (insertCount > 0) {
    addIssue(issues, {
      severity: "warning",
      code: "mysql_inserts_skipped",
      message: `${insertCount} MySQL INSERT statement(s) were skipped; export data as CSV and use import_source=csv for validated INSERT generation.`,
    });
  }
  const counts = {
    tables: tableCount,
    rows_validated: 0,
    rows_valid: 0,
    rows_rejected: 0,
    insert_statements_skipped: insertCount,
  };
  if (issues.some((issue) => issue.severity === "error")) {
    return { files: [], counts };
  }
  const header = "-- Generated by SupaCloud migration_import (mysql DDL). Review before applying.\n";
  return {
    files: [{
      file: "000000000001_import_mysql_schema.sql",
      name: "import_mysql_schema",
      sql: `${header}${tablesSql.join("\n\n")}\n`,
      source: "mysql-ddl",
    }],
    counts,
  };
}

function planSqlImport(
  importFile: string,
  issues: MigrationImportIssue[],
): { files: GenericImportFile[]; counts: Omit<MigrationImportReport, "source" | "issues"> } {
  const input = readTextFile(importFile);
  if (input.error !== undefined || input.text === undefined) {
    addIssue(issues, { severity: "error", code: "read_failed", message: input.error ?? "Failed to read SQL input." });
    return { files: [], counts: { tables: 0, rows_validated: 0, rows_valid: 0, rows_rejected: 0 } };
  }
  if (!input.text.trim()) {
    addIssue(issues, { severity: "error", code: "empty_sql", message: "SQL input is empty." });
    return { files: [], counts: { tables: 0, rows_validated: 0, rows_valid: 0, rows_rejected: 0 } };
  }
  addIssue(issues, {
    severity: "warning",
    code: "sql_copied_for_review",
    message: "SQL input was copied verbatim into the migration plan; review it before applying.",
  });
  const base = basename(importFile).replace(/\.sql$/i, "");
  const safeBase = /^[A-Za-z0-9_][A-Za-z0-9_.-]*$/.test(base) && !base.includes("..") && base.length > 0
    ? base
    : "imported_sql";
  const file = `${safeBase}.sql`;
  return {
    files: [{ file, name: safeBase, sql: input.text, source: "sql" }],
    counts: { tables: 0, rows_validated: 0, rows_valid: 0, rows_rejected: 0 },
  };
}

export function planGenericImport(input: {
  source: GenericImportSource;
  importFile?: string;
  mappingFile?: string;
}): GenericImportResult {
  const issues: MigrationImportIssue[] = [];
  if (!input.importFile) {
    addIssue(issues, {
      severity: "error",
      code: "missing_input_file",
      message: `import_source=${input.source} requires an import_file path.`,
    });
    return finish(input.source, [], issues, { tables: 0, rows_validated: 0, rows_valid: 0, rows_rejected: 0 });
  }
  const planned = input.source === "csv"
    ? planCsvImport(input.importFile, input.mappingFile, issues)
    : input.source === "mysql"
      ? planMysqlImport(input.importFile, issues)
      : planSqlImport(input.importFile, issues);
  return finish(input.source, planned.files, issues, planned.counts);
}

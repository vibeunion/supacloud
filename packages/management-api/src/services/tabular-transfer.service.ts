import { randomUUID } from "node:crypto";
import type { SQL } from "bun";
import { getProjectDb, resolveDbName, sql, type Project } from "../db";
import { projectRepository } from "../repositories/project.repository";
import { sanitizeStorageTarget } from "./document-render.service";
import { inspectMediaSecurity } from "./media-security-pipeline.service";
import { StorageService } from "./storage.service";
import { AppError, NotFoundError, ValidationError } from "../utils/errors";

const SQL_IDENTIFIER_PATTERN = /^[a-zA-Z_][a-zA-Z0-9_]{0,62}$/;

function validateSqlIdentifier(value: string, label: string): string {
  const trimmed = value.trim();
  if (!SQL_IDENTIFIER_PATTERN.test(trimmed)) {
    throw new ValidationError(`Invalid SQL identifier for ${label}: '${value}'`);
  }
  return trimmed;
}

export const TABULAR_EXPORT_FORMATS = ["csv", "jsonl", "xlsx"] as const;
export type TabularExportFormat = (typeof TABULAR_EXPORT_FORMATS)[number];
export type TabularImportFormat = "csv" | "jsonl";

export interface TabularJobRecord {
  id: string;
  project_ref: string;
  direction: "export" | "import";
  format: TabularExportFormat;
  schema_name: string;
  table_name: string;
  status: "queued" | "running" | "succeeded" | "failed";
  storage_bucket: string;
  storage_path: string;
  row_count: number;
  error_count: number;
  errors: Array<Record<string, unknown>>;
  options: Record<string, unknown>;
  error_message: string | null;
  created_at: string;
  updated_at: string;
  completed_at: string | null;
}

export interface ExportTableInput {
  schema?: string;
  table: string;
  columns?: string[];
  where_eq?: Record<string, unknown>;
  format: TabularExportFormat;
  limit?: number;
  bucket: string;
  path: string;
  sheet_name?: string;
  sanitize_formulas?: boolean;
  async?: boolean;
}

export interface ImportTableInput {
  schema?: string;
  table: string;
  format: TabularImportFormat;
  bucket: string;
  path: string;
  columns?: string[];
  dry_run?: boolean;
  on_conflict?: "error" | "skip";
  async?: boolean;
}

function sanitizeCsvFormula(text: string): string {
  if (/^[=+\-@\t\r]/.test(text)) {
    return `'${text}`;
  }
  return text;
}

function formatCsvCell(value: unknown, sanitizeFormulas: boolean): string {
  if (value === null || value === undefined) return "";
  let str = typeof value === "object" ? JSON.stringify(value) : String(value);
  if (sanitizeFormulas) {
    str = sanitizeCsvFormula(str);
  }
  if (/[",\r\n]/.test(str)) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

export function serializeCsv(
  headers: readonly string[],
  rows: ReadonlyArray<Record<string, unknown>>,
  options: { sanitizeFormulas?: boolean } = {},
): string {
  const sanitize = options.sanitizeFormulas !== false;
  const lines: string[] = [
    headers.map((h) => formatCsvCell(h, sanitize)).join(","),
  ];
  for (const row of rows) {
    lines.push(headers.map((h) => formatCsvCell(row[h], sanitize)).join(","));
  }
  return `${lines.join("\r\n")}\r\n`;
}

export function parseCsv(rawText: string): { headers: string[]; rows: Array<Record<string, string>> } {
  const text = rawText.startsWith("\uFEFF") ? rawText.slice(1) : rawText;
  const parsedRows: string[][] = [];
  let currentRow: string[] = [];
  let currentField = "";
  let inQuotes = false;

  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]!;
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          currentField += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        currentField += ch;
      }
      continue;
    }

    if (ch === '"') {
      inQuotes = true;
    } else if (ch === ",") {
      currentRow.push(currentField);
      currentField = "";
    } else if (ch === "\r") {
      if (text[i + 1] === "\n") i += 1;
      currentRow.push(currentField);
      parsedRows.push(currentRow);
      currentRow = [];
      currentField = "";
    } else if (ch === "\n") {
      currentRow.push(currentField);
      parsedRows.push(currentRow);
      currentRow = [];
      currentField = "";
    } else {
      currentField += ch;
    }
  }

  if (currentField.length > 0 || currentRow.length > 0) {
    currentRow.push(currentField);
    parsedRows.push(currentRow);
  }

  const nonEmpty = parsedRows.filter((row) => row.length > 1 || (row.length === 1 && row[0] !== ""));
  if (nonEmpty.length === 0) {
    return { headers: [], rows: [] };
  }
  const headers = nonEmpty[0]!.map((h) => h.trim());
  const rows: Array<Record<string, string>> = [];
  for (let i = 1; i < nonEmpty.length; i += 1) {
    const line = nonEmpty[i]!;
    const obj: Record<string, string> = {};
    for (let c = 0; c < headers.length; c += 1) {
      const header = headers[c];
      if (!header) continue;
      obj[header] = line[c] ?? "";
    }
    rows.push(obj);
  }
  return { headers, rows };
}

export function serializeJsonl(rows: ReadonlyArray<Record<string, unknown>>): string {
  if (rows.length === 0) return "";
  return `${rows.map((r) => JSON.stringify(r)).join("\n")}\n`;
}

export function parseJsonl(rawText: string): Array<Record<string, unknown>> {
  const rows: Array<Record<string, unknown>> = [];
  for (const rawLine of rawText.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const parsed = JSON.parse(line) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new ValidationError("Each JSONL line must be a JSON object");
    }
    rows.push(parsed as Record<string, unknown>);
  }
  return rows;
}

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let c = i;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.byteLength; i += 1) {
    crc = CRC32_TABLE[(crc ^ bytes[i]!) & 0xff]! ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function buildZipStore(entries: ReadonlyArray<{ name: string; data: Uint8Array }>): Uint8Array {
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, "utf8");
    const dataBuf = Buffer.from(entry.data);
    const sum = crc32(dataBuf);

    const localHeader = Buffer.alloc(30 + nameBuf.length);
    localHeader.writeUInt32LE(0x04034b50, 0);
    localHeader.writeUInt16LE(20, 4);
    localHeader.writeUInt16LE(0x0800, 6); // UTF-8 filename flag
    localHeader.writeUInt16LE(0, 8); // STORE
    localHeader.writeUInt16LE(0, 10);
    localHeader.writeUInt16LE(0, 12);
    localHeader.writeUInt32LE(sum, 14);
    localHeader.writeUInt32LE(dataBuf.length, 18);
    localHeader.writeUInt32LE(dataBuf.length, 22);
    localHeader.writeUInt16LE(nameBuf.length, 26);
    localHeader.writeUInt16LE(0, 28);
    nameBuf.copy(localHeader, 30);

    const centralHeader = Buffer.alloc(46 + nameBuf.length);
    centralHeader.writeUInt32LE(0x02014b50, 0);
    centralHeader.writeUInt16LE(20, 4);
    centralHeader.writeUInt16LE(20, 6);
    centralHeader.writeUInt16LE(0x0800, 8);
    centralHeader.writeUInt16LE(0, 10); // STORE
    centralHeader.writeUInt16LE(0, 12);
    centralHeader.writeUInt16LE(0, 14);
    centralHeader.writeUInt32LE(sum, 16);
    centralHeader.writeUInt32LE(dataBuf.length, 20);
    centralHeader.writeUInt32LE(dataBuf.length, 24);
    centralHeader.writeUInt16LE(nameBuf.length, 28);
    centralHeader.writeUInt16LE(0, 30);
    centralHeader.writeUInt16LE(0, 32);
    centralHeader.writeUInt16LE(0, 34);
    centralHeader.writeUInt16LE(0, 36);
    centralHeader.writeUInt32LE(0, 38);
    centralHeader.writeUInt32LE(offset, 42);
    nameBuf.copy(centralHeader, 46);

    localParts.push(localHeader, dataBuf);
    centralParts.push(centralHeader);
    offset += localHeader.length + dataBuf.length;
  }

  const centralSize = centralParts.reduce((acc, part) => acc + part.length, 0);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralSize, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return new Uint8Array(Buffer.concat([...localParts, ...centralParts, eocd]));
}

function escapeXml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function columnLetters(indexZeroBased: number): string {
  let n = indexZeroBased + 1;
  let result = "";
  while (n > 0) {
    const rem = (n - 1) % 26;
    result = String.fromCharCode(65 + rem) + result;
    n = Math.floor((n - 1) / 26);
  }
  return result;
}

export function buildMinimalXlsx(
  sheetName: string,
  headers: readonly string[],
  rows: ReadonlyArray<Record<string, unknown>>,
): Uint8Array {
  const safeSheet = escapeXml((sheetName || "Export").replace(/[\\/*?:[\]]/g, "_").slice(0, 31));
  const rowXml: string[] = [];

  const emitCell = (colIdx: number, rowNum: number, rawValue: unknown): string => {
    const ref = `${columnLetters(colIdx)}${rowNum}`;
    if (typeof rawValue === "number" && Number.isFinite(rawValue)) {
      return `<c r="${ref}" t="n"><v>${rawValue}</v></c>`;
    }
    if (typeof rawValue === "boolean") {
      return `<c r="${ref}" t="b"><v>${rawValue ? 1 : 0}</v></c>`;
    }
    if (rawValue === null || rawValue === undefined) {
      return `<c r="${ref}" t="inlineStr"><is><t></t></is></c>`;
    }
    const str = typeof rawValue === "object" ? JSON.stringify(rawValue) : String(rawValue);
    return `<c r="${ref}" t="inlineStr"><is><t>${escapeXml(str)}</t></is></c>`;
  };

  rowXml.push(
    `<row r="1">${headers.map((h, colIdx) => emitCell(colIdx, 1, h)).join("")}</row>`,
  );
  for (let r = 0; r < rows.length; r += 1) {
    const rowNum = r + 2;
    const record = rows[r]!;
    rowXml.push(
      `<row r="${rowNum}">${headers.map((h, colIdx) => emitCell(colIdx, rowNum, record[h])).join("")}</row>`,
    );
  }

  const sheetXml =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
    + '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">'
    + `<sheetData>${rowXml.join("")}</sheetData>`
    + "</worksheet>";

  const contentTypesXml =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
    + '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">'
    + '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>'
    + '<Default Extension="xml" ContentType="application/xml"/>'
    + '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>'
    + '<Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>'
    + "</Types>";

  const rootRelsXml =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
    + '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
    + '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>'
    + "</Relationships>";

  const workbookXml =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
    + '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">'
    + `<sheets><sheet name="${safeSheet}" sheetId="1" r:id="rId1"/></sheets>`
    + "</workbook>";

  const workbookRelsXml =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
    + '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
    + '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>'
    + "</Relationships>";

  const enc = new TextEncoder();
  return buildZipStore([
    { name: "[Content_Types].xml", data: enc.encode(contentTypesXml) },
    { name: "_rels/.rels", data: enc.encode(rootRelsXml) },
    { name: "xl/workbook.xml", data: enc.encode(workbookXml) },
    { name: "xl/_rels/workbook.xml.rels", data: enc.encode(workbookRelsXml) },
    { name: "xl/worksheets/sheet1.xml", data: enc.encode(sheetXml) },
  ]);
}

export interface TabularTransferDependencies {
  db?: SQL;
  findProject?: (ref: string) => Promise<Project | null>;
  getTenantDb?: (projectRef: string) => Promise<SQL>;
  uploadToStorage?: (projectRef: string, bucket: string, path: string, data: Uint8Array, contentType: string) => Promise<boolean>;
  downloadFromStorage?: (projectRef: string, bucket: string, path: string) => Promise<{ bytes: Uint8Array; contentType?: string }>;
}

export class TabularTransferService {
  private readonly schemaReadyByDb = new WeakMap<object, Promise<void>>();
  private readonly deps: TabularTransferDependencies;

  constructor(deps: TabularTransferDependencies = {}) {
    this.deps = deps;
  }

  private get db(): SQL {
    return this.deps.db ?? sql;
  }

  private async getProjectOrThrow(projectRef: string): Promise<Project> {
    const project = this.deps.findProject
      ? await this.deps.findProject(projectRef)
      : await projectRepository.findByRef(projectRef);
    if (!project) throw new NotFoundError("Project", projectRef);
    return project;
  }

  private async tenantDb(projectRef: string): Promise<SQL> {
    if (this.deps.getTenantDb) return await this.deps.getTenantDb(projectRef);
    return getProjectDb(await resolveDbName(projectRef));
  }

  async ensureSchema(): Promise<void> {
    const existing = this.schemaReadyByDb.get(this.db);
    if (existing) {
      await existing;
      return;
    }
    const init = this.db.unsafe(`
      CREATE TABLE IF NOT EXISTS project_tabular_jobs (
        id text PRIMARY KEY,
        project_ref text NOT NULL,
        direction text NOT NULL CHECK (direction IN ('export', 'import')),
        format text NOT NULL CHECK (format IN ('csv', 'jsonl', 'xlsx')),
        schema_name text NOT NULL,
        table_name text NOT NULL,
        status text NOT NULL CHECK (status IN ('queued', 'running', 'succeeded', 'failed')),
        storage_bucket text NOT NULL,
        storage_path text NOT NULL,
        row_count integer NOT NULL DEFAULT 0,
        error_count integer NOT NULL DEFAULT 0,
        errors jsonb NOT NULL DEFAULT '[]'::jsonb,
        options jsonb NOT NULL DEFAULT '{}'::jsonb,
        error_message text,
        created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
        updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
        completed_at timestamptz
      );
      CREATE INDEX IF NOT EXISTS idx_proj_tabular_jobs_lookup
        ON project_tabular_jobs (project_ref, created_at DESC);
    `).then(() => undefined).catch((error: unknown) => {
      this.schemaReadyByDb.delete(this.db);
      throw error;
    });
    this.schemaReadyByDb.set(this.db, init);
    await init;
  }

  private mapJob(row: Record<string, unknown>): TabularJobRecord {
    return {
      id: String(row["id"]),
      project_ref: String(row["project_ref"]),
      direction: row["direction"] as "export" | "import",
      format: row["format"] as TabularExportFormat,
      schema_name: String(row["schema_name"]),
      table_name: String(row["table_name"]),
      status: row["status"] as TabularJobRecord["status"],
      storage_bucket: String(row["storage_bucket"]),
      storage_path: String(row["storage_path"]),
      row_count: Number(row["row_count"] ?? 0),
      error_count: Number(row["error_count"] ?? 0),
      errors: Array.isArray(row["errors"]) ? (row["errors"] as Array<Record<string, unknown>>) : [],
      options: (row["options"] as Record<string, unknown>) ?? {},
      error_message: typeof row["error_message"] === "string" ? row["error_message"] : null,
      created_at: new Date(row["created_at"] as string | number | Date).toISOString(),
      updated_at: new Date(row["updated_at"] as string | number | Date).toISOString(),
      completed_at: row["completed_at"]
        ? new Date(row["completed_at"] as string | number | Date).toISOString()
        : null,
    };
  }

  private async uploadFile(
    projectRef: string,
    bucket: string,
    path: string,
    data: Uint8Array,
    contentType: string,
  ): Promise<void> {
    const ok = this.deps.uploadToStorage
      ? await this.deps.uploadToStorage(projectRef, bucket, path, data, contentType)
      : await StorageService.uploadFile(projectRef, bucket, path, Buffer.from(data), contentType);
    if (!ok) throw new AppError("Failed to upload tabular file to project storage", 502, "STORAGE_UPLOAD_FAILED");
  }

  private async downloadFile(projectRef: string, bucket: string, path: string): Promise<{ bytes: Uint8Array; contentType?: string }> {
    if (this.deps.downloadFromStorage) {
      return await this.deps.downloadFromStorage(projectRef, bucket, path);
    }
    const response = await StorageService.getDownloadResponse(projectRef, bucket, path);
    if (!response || !response.ok) {
      throw new NotFoundError("Storage object", `${bucket}/${path}`);
    }
    return {
      bytes: new Uint8Array(await response.arrayBuffer()),
      contentType: response.headers.get("content-type") ?? undefined,
    };
  }

  async exportTable(projectRef: string, input: ExportTableInput): Promise<TabularJobRecord> {
    await this.getProjectOrThrow(projectRef);
    await this.ensureSchema();

    if (!TABULAR_EXPORT_FORMATS.includes(input.format)) {
      throw new ValidationError(`Unsupported export format: ${input.format}`);
    }
    const schemaName = validateSqlIdentifier(input.schema ?? "public", "schema");
    const tableName = validateSqlIdentifier(input.table, "table");
    const target = sanitizeStorageTarget(input.bucket, input.path);

    if (input.async) {
      const jobId = `tab_${randomUUID().replace(/-/g, "")}`;
      const inserted = await this.db`
        INSERT INTO project_tabular_jobs (
          id, project_ref, direction, format, schema_name, table_name, status,
          storage_bucket, storage_path, row_count, error_count, errors, options
        )
        VALUES (
          ${jobId}, ${projectRef}, 'export', ${input.format}, ${schemaName}, ${tableName}, 'queued',
          ${target.bucket}, ${target.path}, 0, 0, '[]'::jsonb,
          ${JSON.stringify({ queued_input: { ...input, async: false } })}::text::jsonb
        )
        RETURNING *
      `;
      return this.mapJob((inserted[0] as Record<string, unknown>) ?? {});
    }

    const limit = Math.max(1, Math.min(100_000, Math.trunc(input.limit ?? 10_000)));
    const selectedCols = input.columns && input.columns.length > 0
      ? input.columns.map((c) => `"${validateSqlIdentifier(c, "columns")}"`).join(", ")
      : "*";

    const whereClauses: string[] = [];
    const params: unknown[] = [];
    if (input.where_eq) {
      for (const [col, val] of Object.entries(input.where_eq)) {
        const validCol = validateSqlIdentifier(col, "where_eq");
        params.push(val);
        whereClauses.push(`"${validCol}" = $${params.length}`);
      }
    }
    params.push(limit);

    const sqlText = `SELECT ${selectedCols} FROM "${schemaName}"."${tableName}"`
      + (whereClauses.length > 0 ? ` WHERE ${whereClauses.join(" AND ")}` : "")
      + ` LIMIT $${params.length}`;

    const tenant = await this.tenantDb(projectRef);
    const rows = (await tenant.unsafe(sqlText, params)) as Array<Record<string, unknown>>;
    const headers = input.columns && input.columns.length > 0
      ? input.columns.map((c) => validateSqlIdentifier(c, "columns"))
      : rows[0]
        ? Object.keys(rows[0])
        : [];

    let payload: Uint8Array;
    let contentType: string;
    if (input.format === "csv") {
      payload = new TextEncoder().encode(
        serializeCsv(headers, rows, { sanitizeFormulas: input.sanitize_formulas }),
      );
      contentType = "text/csv; charset=utf-8";
    } else if (input.format === "jsonl") {
      payload = new TextEncoder().encode(serializeJsonl(rows));
      contentType = "application/x-ndjson; charset=utf-8";
    } else {
      payload = buildMinimalXlsx(input.sheet_name ?? tableName, headers, rows);
      contentType = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
    }

    await this.uploadFile(projectRef, target.bucket, target.path, payload, contentType);

    const jobId = `tab_${randomUUID().replace(/-/g, "")}`;
    const inserted = await this.db`
      INSERT INTO project_tabular_jobs (
        id, project_ref, direction, format, schema_name, table_name, status,
        storage_bucket, storage_path, row_count, error_count, errors, options, completed_at
      )
      VALUES (
        ${jobId}, ${projectRef}, 'export', ${input.format}, ${schemaName}, ${tableName}, 'succeeded',
        ${target.bucket}, ${target.path}, ${rows.length}, 0, '[]'::jsonb,
        ${JSON.stringify({ size_bytes: payload.byteLength })}::text::jsonb, NOW()
      )
      RETURNING *
    `;
    return this.mapJob((inserted[0] as Record<string, unknown>) ?? {});
  }

  async importTable(projectRef: string, input: ImportTableInput): Promise<TabularJobRecord> {
    await this.getProjectOrThrow(projectRef);
    await this.ensureSchema();

    if (input.format !== "csv" && input.format !== "jsonl") {
      throw new ValidationError("Import currently supports 'csv' and 'jsonl'");
    }
    const schemaName = validateSqlIdentifier(input.schema ?? "public", "schema");
    const tableName = validateSqlIdentifier(input.table, "table");
    const target = sanitizeStorageTarget(input.bucket, input.path);

    if (input.async) {
      const jobId = `tab_${randomUUID().replace(/-/g, "")}`;
      const inserted = await this.db`
        INSERT INTO project_tabular_jobs (
          id, project_ref, direction, format, schema_name, table_name, status,
          storage_bucket, storage_path, row_count, error_count, errors, options
        )
        VALUES (
          ${jobId}, ${projectRef}, 'import', ${input.format}, ${schemaName}, ${tableName}, 'queued',
          ${target.bucket}, ${target.path}, 0, 0, '[]'::jsonb,
          ${JSON.stringify({ queued_input: { ...input, async: false } })}::text::jsonb
        )
        RETURNING *
      `;
      return this.mapJob((inserted[0] as Record<string, unknown>) ?? {});
    }

    const downloaded = await this.downloadFile(projectRef, target.bucket, target.path);
    const scan = await inspectMediaSecurity({
      bytes: downloaded.bytes,
      declaredContentType: downloaded.contentType ?? (input.format === "csv" ? "text/csv" : "text/plain"),
      filename: target.path,
    });
    if (scan.verdict === "quarantined" || scan.verdict === "infected") {
      throw new AppError("Import file failed security inspection", 422, "TABULAR_SECURITY_BLOCKED");
    }

    const rawText = new TextDecoder("utf-8").decode(downloaded.bytes);
    let importRows: Array<Record<string, unknown>> = [];
    let columns: string[] = [];

    if (input.format === "csv") {
      const parsed = parseCsv(rawText);
      columns = (input.columns && input.columns.length > 0 ? input.columns : parsed.headers).map((col) =>
        validateSqlIdentifier(col, "columns"),
      );
      importRows = parsed.rows;
    } else {
      importRows = parseJsonl(rawText);
      const inferred = importRows[0] ? Object.keys(importRows[0]) : [];
      columns = (input.columns && input.columns.length > 0 ? input.columns : inferred).map((col) =>
        validateSqlIdentifier(col, "columns"),
      );
    }

    if (columns.length === 0) {
      throw new ValidationError("Import file contains no columns");
    }

    const errors: Array<Record<string, unknown>> = [];
    let insertedCount = 0;

    if (input.dry_run) {
      insertedCount = importRows.length;
    } else {
      const tenant = await this.tenantDb(projectRef);
      const quotedCols = columns.map((c) => `"${c}"`).join(", ");
      const placeholders = columns.map((_c, idx) => `$${idx + 1}`).join(", ");
      const conflictSuffix = input.on_conflict === "skip" ? " ON CONFLICT DO NOTHING" : "";
      const insertSql = `INSERT INTO "${schemaName}"."${tableName}" (${quotedCols}) VALUES (${placeholders})${conflictSuffix}`;

      for (let i = 0; i < importRows.length; i += 1) {
        const row = importRows[i]!;
        const values = columns.map((col) => (row[col] === "" ? null : row[col] ?? null));
        try {
          await tenant.unsafe(insertSql, values);
          insertedCount += 1;
        } catch (err: unknown) {
          errors.push({
            row: i + 1,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }
    }

    const jobId = `tab_${randomUUID().replace(/-/g, "")}`;
    const inserted = await this.db`
      INSERT INTO project_tabular_jobs (
        id, project_ref, direction, format, schema_name, table_name, status,
        storage_bucket, storage_path, row_count, error_count, errors, options, completed_at
      )
      VALUES (
        ${jobId}, ${projectRef}, 'import', ${input.format}, ${schemaName}, ${tableName},
        ${errors.length > 0 && insertedCount === 0 ? "failed" : "succeeded"},
        ${target.bucket}, ${target.path}, ${insertedCount}, ${errors.length},
        ${JSON.stringify(errors.slice(0, 100))}::text::jsonb,
        ${JSON.stringify({ dry_run: Boolean(input.dry_run) })}::text::jsonb, NOW()
      )
      RETURNING *
    `;
    return this.mapJob((inserted[0] as Record<string, unknown>) ?? {});
  }

  async listJobs(projectRef: string, limit = 50): Promise<TabularJobRecord[]> {
    await this.getProjectOrThrow(projectRef);
    await this.ensureSchema();
    const bounded = Math.max(1, Math.min(200, Math.trunc(limit)));
    const rows = await this.db`
      SELECT * FROM project_tabular_jobs
      WHERE project_ref = ${projectRef}
      ORDER BY created_at DESC
      LIMIT ${bounded}
    `;
    return (rows as unknown as Array<Record<string, unknown>>).map((r) => this.mapJob(r));
  }

  async getJob(projectRef: string, jobId: string): Promise<TabularJobRecord> {
    await this.getProjectOrThrow(projectRef);
    await this.ensureSchema();
    const rows = await this.db`
      SELECT * FROM project_tabular_jobs
      WHERE project_ref = ${projectRef} AND id = ${jobId}
      LIMIT 1
    `;
    const row = rows[0] as Record<string, unknown> | undefined;
    if (!row) throw new NotFoundError("Tabular job", jobId);
    return this.mapJob(row);
  }

  async claimNextQueuedJobs(limit = 4): Promise<TabularJobRecord[]> {
    await this.ensureSchema();
    const bounded = Math.max(1, Math.min(20, Math.trunc(limit)));
    const rows = await this.db`
      SELECT * FROM project_tabular_jobs
      WHERE status = 'queued'
      ORDER BY created_at ASC
      LIMIT ${bounded}
    `;
    return (rows as unknown as Array<Record<string, unknown>>).map((r) => this.mapJob(r));
  }

  async processQueuedJob(job: TabularJobRecord): Promise<TabularJobRecord> {
    await this.ensureSchema();
    await this.db`
      UPDATE project_tabular_jobs
      SET status = 'running', updated_at = NOW()
      WHERE project_ref = ${job.project_ref} AND id = ${job.id}
    `;
    try {
      const queuedInput = job.options?.["queued_input"] as Record<string, unknown> | undefined;
      if (!queuedInput) {
        throw new ValidationError("Queued tabular job missing serialized queued_input");
      }
      const completed = job.direction === "export"
        ? await this.exportTable(job.project_ref, { ...(queuedInput as unknown as ExportTableInput), async: false })
        : await this.importTable(job.project_ref, { ...(queuedInput as unknown as ImportTableInput), async: false });
      const rows = await this.db`
        UPDATE project_tabular_jobs
        SET status = ${completed.status},
            row_count = ${completed.row_count},
            error_count = ${completed.error_count},
            errors = ${JSON.stringify(completed.errors)}::text::jsonb,
            updated_at = NOW(),
            completed_at = NOW()
        WHERE project_ref = ${job.project_ref} AND id = ${job.id}
        RETURNING *
      `;
      return rows[0] ? this.mapJob(rows[0] as Record<string, unknown>) : completed;
    } catch (error: unknown) {
      const msg = error instanceof Error ? error.message : String(error);
      await this.db`
        UPDATE project_tabular_jobs
        SET status = 'failed',
            error_message = ${msg.slice(0, 1000)},
            updated_at = NOW(),
            completed_at = NOW()
        WHERE project_ref = ${job.project_ref} AND id = ${job.id}
      `.catch(() => undefined);
      throw error;
    }
  }
}

export const tabularTransferService = new TabularTransferService();

export const tabularTransferInternals = {
  sanitizeCsvFormula,
  serializeCsv,
  parseCsv,
  serializeJsonl,
  parseJsonl,
  buildMinimalXlsx,
};

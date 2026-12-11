import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SQL } from "bun";
import { sql, type Project } from "../db";
import { projectRepository } from "../repositories/project.repository";
import { StorageService } from "./storage.service";
import { AppError, NotFoundError, ValidationError } from "../utils/errors";

export const DOCUMENT_FORMATS = ["typst", "markdown", "html", "text", "invoice"] as const;
export type DocumentFormat = (typeof DOCUMENT_FORMATS)[number];

export const DOCUMENT_ENGINES = ["auto", "typst", "builtin"] as const;
export type DocumentEngine = (typeof DOCUMENT_ENGINES)[number];

const MAX_SOURCE_BYTES = 256 * 1024;
const MAX_PDF_BYTES = 16 * 1024 * 1024;
const TYPST_TIMEOUT_MS = 15_000;
const TEMPLATE_NAME_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/;
const BUCKET_PATTERN = /^[a-z0-9][a-z0-9._-]{1,62}$/;

export interface DocumentInvoiceLineItem {
  description: string;
  quantity: number;
  unit_price: number;
  currency?: string;
}

export interface DocumentInvoiceInput {
  invoice_number: string;
  issue_date?: string;
  due_date?: string;
  currency?: string;
  from: { name: string; address?: string; email?: string };
  to: { name: string; address?: string; email?: string };
  items: DocumentInvoiceLineItem[];
  tax_rate?: number;
  notes?: string;
}

export interface RenderDocumentInput {
  format?: DocumentFormat;
  engine?: DocumentEngine;
  fallback_to_builtin?: boolean;
  source?: string;
  template_name?: string;
  variables?: Record<string, unknown>;
  invoice?: DocumentInvoiceInput;
  title?: string;
  page_size?: "a4" | "letter";
  filename?: string;
  save_to_storage?: {
    bucket: string;
    path: string;
  };
  response_mode?: "binary" | "json";
}

export interface RenderDocumentResult {
  project_ref: string;
  engine: "typst" | "builtin";
  format: DocumentFormat;
  filename: string;
  pages: number;
  size_bytes: number;
  sha256: string;
  storage?: {
    bucket: string;
    path: string;
    uploaded: boolean;
  };
  pdf: Uint8Array;
}

export interface DocumentTemplateRecord {
  project_ref: string;
  name: string;
  format: DocumentFormat;
  source: string;
  default_variables: Record<string, unknown>;
  updated_at: string;
}

export interface TypstCapabilityStatus {
  available: boolean;
  binary: string;
  version: string | null;
}

export function sanitizeStorageTarget(bucket: string, path: string): { bucket: string; path: string } {
  const cleanBucket = bucket.trim();
  const cleanPath = path.trim().replace(/^\/+/, "");
  if (!BUCKET_PATTERN.test(cleanBucket)) {
    throw new ValidationError("Invalid destination storage bucket name");
  }
  if (
    !cleanPath
    || cleanPath.length > 512
    || cleanPath.includes("..")
    || cleanPath.includes("\\")
    || /[\0\r\n]/.test(cleanPath)
  ) {
    throw new ValidationError("Invalid destination storage object path");
  }
  return { bucket: cleanBucket, path: cleanPath };
}

function lookupPathValue(obj: Record<string, unknown>, path: string): unknown {
  const segments = path.split(".");
  let current: unknown = obj;
  for (const segment of segments) {
    if (!current || typeof current !== "object" || Array.isArray(current)) return undefined;
    current = (current as Record<string, unknown>)[segment];
  }
  return current;
}

export function interpolateTemplate(source: string, variables: Record<string, unknown> = {}): string {
  return source.replace(/\{\{\s*([a-zA-Z0-9_.-]+)\s*\}\}/g, (_match, key: string) => {
    const value = lookupPathValue(variables, key);
    if (value === undefined || value === null) return "";
    if (typeof value === "object") return JSON.stringify(value);
    return String(value);
  });
}

export function stripHtmlToStructuredText(html: string): string {
  const cleaned = html
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, "")
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, "")
    .replace(/<h1\b[^>]*>([\s\S]*?)<\/h1>/gi, "\n# $1\n")
    .replace(/<h2\b[^>]*>([\s\S]*?)<\/h2>/gi, "\n## $1\n")
    .replace(/<h[3-6]\b[^>]*>([\s\S]*?)<\/h[3-6]>/gi, "\n### $1\n")
    .replace(/<hr\b[^>]*\/?>/gi, "\n---\n")
    .replace(/<li\b[^>]*>([\s\S]*?)<\/li>/gi, "\n- $1\n")
    .replace(/<(?:p|div|tr|section|article)\b[^>]*>/gi, "\n")
    .replace(/<br\b[^>]*\/?>/gi, "\n")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'");
  return cleaned
    .split(/\r?\n/)
    .map((line) => line.replace(/[ \t]+/g, " ").trim())
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

export function stripTypstToStructuredText(typstSource: string): string {
  return typstSource
    .split(/\r?\n/)
    .filter((line) => !/^\s*#(?:set|show|import|include|let)\b/.test(line))
    .map((line) => {
      if (/^\s*=\s+/.test(line)) return `# ${line.replace(/^\s*=\s+/, "")}`;
      if (/^\s*==\s+/.test(line)) return `## ${line.replace(/^\s*==\s+/, "")}`;
      if (/^\s*===\s+/.test(line)) return `### ${line.replace(/^\s*===\s+/, "")}`;
      if (/^\s*#\w+\(/.test(line)) return "";
      return line.replace(/\*([^*]+)\*/g, "$1").replace(/_([^_]+)_/g, "$1");
    })
    .filter((line, idx, arr) => line !== "" || (idx > 0 && arr[idx - 1] !== ""))
    .join("\n")
    .trim();
}

export function buildInvoiceMarkdown(invoice: DocumentInvoiceInput): string {
  if (!invoice.invoice_number || !invoice.from?.name || !invoice.to?.name || !Array.isArray(invoice.items)) {
    throw new ValidationError("Invoice requires invoice_number, from.name, to.name, and items");
  }
  const currency = invoice.currency ?? "USD";
  const lines: string[] = [
    `# INVOICE ${invoice.invoice_number}`,
    invoice.issue_date ? `Issue Date: ${invoice.issue_date}` : "",
    invoice.due_date ? `Due Date: ${invoice.due_date}` : "",
    "---",
    `## From: ${invoice.from.name}`,
    invoice.from.address ?? "",
    invoice.from.email ?? "",
    `## Bill To: ${invoice.to.name}`,
    invoice.to.address ?? "",
    invoice.to.email ?? "",
    "---",
    "## Line Items",
  ].filter(Boolean);

  let subtotal = 0;
  for (const item of invoice.items) {
    const qty = Number.isFinite(item.quantity) ? item.quantity : 0;
    const price = Number.isFinite(item.unit_price) ? item.unit_price : 0;
    const amount = qty * price;
    subtotal += amount;
    lines.push(`- ${item.description} (${qty} x ${price.toFixed(2)} ${item.currency ?? currency}) = ${amount.toFixed(2)} ${item.currency ?? currency}`);
  }
  const taxRate = typeof invoice.tax_rate === "number" && Number.isFinite(invoice.tax_rate) ? invoice.tax_rate : 0;
  const tax = subtotal * taxRate;
  const total = subtotal + tax;
  lines.push("---");
  lines.push(`Subtotal: ${subtotal.toFixed(2)} ${currency}`);
  if (taxRate > 0) {
    lines.push(`Tax (${(taxRate * 100).toFixed(2)}%): ${tax.toFixed(2)} ${currency}`);
  }
  lines.push(`Total: ${total.toFixed(2)} ${currency}`);
  if (invoice.notes) {
    lines.push("---", `Notes: ${invoice.notes}`);
  }
  return lines.join("\n");
}

function toPdfSafeAscii(value: string): string {
  let out = "";
  for (const ch of value) {
    const code = ch.charCodeAt(0);
    if (code >= 32 && code <= 126) {
      if (ch === "\\" || ch === "(" || ch === ")") out += `\\${ch}`;
      else out += ch;
    } else if (code === 9) {
      out += "  ";
    } else {
      out += "?";
    }
  }
  return out;
}

interface PdfLine {
  text: string;
  font: "F1" | "F2";
  size: number;
  leading: number;
  rule?: boolean;
}

function layoutDocumentLines(rawText: string, title?: string, maxCols = 84): PdfLine[] {
  const result: PdfLine[] = [];
  if (title?.trim()) {
    result.push({ text: title.trim(), font: "F2", size: 16, leading: 24 });
    result.push({ text: "", font: "F1", size: 11, leading: 10, rule: true });
  }
  for (const rawLine of rawText.split(/\r?\n/)) {
    const trimmed = rawLine.trimEnd();
    if (!trimmed) {
      result.push({ text: "", font: "F1", size: 11, leading: 10 });
      continue;
    }
    if (/^---+$/.test(trimmed.trim())) {
      result.push({ text: "", font: "F1", size: 11, leading: 12, rule: true });
      continue;
    }
    let font: "F1" | "F2" = "F1";
    let size = 11;
    let leading = 15;
    let text = trimmed;
    if (trimmed.startsWith("### ")) {
      font = "F2";
      size = 12;
      leading = 18;
      text = trimmed.slice(4).trim();
    } else if (trimmed.startsWith("## ")) {
      font = "F2";
      size = 14;
      leading = 20;
      text = trimmed.slice(3).trim();
    } else if (trimmed.startsWith("# ")) {
      font = "F2";
      size = 16;
      leading = 24;
      text = trimmed.slice(2).trim();
    }

    const colLimit = Math.max(36, Math.floor((maxCols * 11) / size));
    let remaining = text;
    while (remaining.length > colLimit) {
      let splitAt = remaining.lastIndexOf(" ", colLimit);
      if (splitAt <= 0) splitAt = colLimit;
      result.push({ text: remaining.slice(0, splitAt).trimEnd(), font, size, leading });
      remaining = remaining.slice(splitAt).trimStart();
    }
    result.push({ text: remaining, font, size, leading });
  }
  if (result.length === 0) {
    result.push({ text: "", font: "F1", size: 11, leading: 15 });
  }
  return result;
}

export function renderBuiltinPdf(input: {
  text: string;
  title?: string;
  pageSize?: "a4" | "letter";
}): { pdf: Uint8Array; pages: number } {
  const isLetter = input.pageSize === "letter";
  const pageWidth = isLetter ? 612 : 595;
  const pageHeight = isLetter ? 792 : 842;
  const marginX = 50;
  const topY = pageHeight - 54;
  const bottomY = 50;

  const lines = layoutDocumentLines(input.text, input.title, isLetter ? 86 : 82);
  const pageStreams: string[] = [];
  let currentOps: string[] = [];
  let cursorY = topY;

  const flushPage = () => {
    pageStreams.push(currentOps.join("\n"));
    currentOps = [];
    cursorY = topY;
  };

  for (const line of lines) {
    if (cursorY - line.leading < bottomY && currentOps.length > 0) {
      flushPage();
    }
    if (line.rule) {
      const ruleY = cursorY - 4;
      currentOps.push(`0.8 w ${marginX} ${ruleY} m ${pageWidth - marginX} ${ruleY} l S`);
      cursorY -= line.leading;
      continue;
    }
    if (line.text.length > 0) {
      currentOps.push(`BT /${line.font} ${line.size} Tf 1 0 0 1 ${marginX} ${cursorY} Tm (${toPdfSafeAscii(line.text)}) Tj ET`);
    }
    cursorY -= line.leading;
  }
  if (currentOps.length > 0 || pageStreams.length === 0) {
    flushPage();
  }

  const objects: string[] = [];
  const addObject = (body: string): number => {
    objects.push(body);
    return objects.length;
  };

  const catalogId = addObject("");
  const pagesId = addObject("");
  const fontRegularId = addObject("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>");
  const fontBoldId = addObject("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold >>");

  const pageIds: number[] = [];
  for (const stream of pageStreams) {
    const byteLength = Buffer.byteLength(stream, "latin1");
    const contentId = addObject(`<< /Length ${byteLength} >>\nstream\n${stream}\nendstream`);
    const pageId = addObject(
      `<< /Type /Page /Parent ${pagesId} 0 R /MediaBox [0 0 ${pageWidth} ${pageHeight}] `
      + `/Resources << /Font << /F1 ${fontRegularId} 0 R /F2 ${fontBoldId} 0 R >> >> /Contents ${contentId} 0 R >>`,
    );
    pageIds.push(pageId);
  }

  objects[catalogId - 1] = `<< /Type /Catalog /Pages ${pagesId} 0 R >>`;
  objects[pagesId - 1] = `<< /Type /Pages /Kids [${pageIds.map((id) => `${id} 0 R`).join(" ")}] /Count ${pageIds.length} >>`;

  const chunks: string[] = ["%PDF-1.4\n"];
  const offsets: number[] = [0];
  let cursorOffset = Buffer.byteLength(chunks[0]!, "latin1");

  for (let i = 0; i < objects.length; i += 1) {
    offsets.push(cursorOffset);
    const entry = `${i + 1} 0 obj\n${objects[i]}\nendobj\n`;
    chunks.push(entry);
    cursorOffset += Buffer.byteLength(entry, "latin1");
  }

  const xrefOffset = cursorOffset;
  chunks.push(`xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`);
  for (let i = 1; i <= objects.length; i += 1) {
    chunks.push(`${String(offsets[i]).padStart(10, "0")} 00000 n \n`);
  }
  chunks.push(
    `trailer\n<< /Size ${objects.length + 1} /Root ${catalogId} 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`,
  );

  return {
    pdf: new Uint8Array(Buffer.from(chunks.join(""), "latin1")),
    pages: pageStreams.length,
  };
}

export function countPdfPages(bytes: Uint8Array): number {
  const ascii = Buffer.from(bytes).toString("latin1");
  const matches = ascii.match(/\/Type\s*\/Page\b/g);
  return matches ? Math.max(1, matches.length) : 1;
}

const typstProbeCache = new Map<string, TypstCapabilityStatus>();

export async function detectTypstCapability(
  binary = process.env.SUPACLOUD_TYPST_BIN?.trim() || "typst",
): Promise<TypstCapabilityStatus> {
  const cached = typstProbeCache.get(binary);
  if (cached) return cached;
  try {
    const proc = Bun.spawn([binary, "--version"], {
      stdout: "pipe",
      stderr: "pipe",
    });
    const stdout = await new Response(proc.stdout).text();
    const exitCode = await proc.exited;
    const status: TypstCapabilityStatus = {
      available: exitCode === 0,
      binary,
      version: exitCode === 0 ? stdout.trim() || null : null,
    };
    typstProbeCache.set(binary, status);
    return status;
  } catch {
    const status: TypstCapabilityStatus = { available: false, binary, version: null };
    typstProbeCache.set(binary, status);
    return status;
  }
}

export interface DocumentRenderDependencies {
  db?: SQL;
  findProject?: (ref: string) => Promise<Project | null>;
  uploadToStorage?: (projectRef: string, bucket: string, path: string, pdf: Uint8Array) => Promise<boolean>;
  probeTypst?: (binary?: string) => Promise<TypstCapabilityStatus>;
  compileTypst?: (input: {
    binary: string;
    source: string;
    variables: Record<string, unknown>;
  }) => Promise<Uint8Array>;
}

async function defaultCompileTypst(input: {
  binary: string;
  source: string;
  variables: Record<string, unknown>;
}): Promise<Uint8Array> {
  if (/^\s*#(?:import|include)\s+["'](?:\.\.|\/)/m.test(input.source)) {
    throw new ValidationError("Typst source cannot import or include paths outside the isolated template root");
  }
  const workDir = await mkdtemp(join(tmpdir(), "supacloud-typst-"));
  try {
    const sourcePath = join(workDir, "input.typ");
    const outputPath = join(workDir, "output.pdf");
    await writeFile(sourcePath, input.source, "utf8");
    const proc = Bun.spawn(
      [
        input.binary,
        "compile",
        "--root",
        workDir,
        "--input",
        `data=${JSON.stringify(input.variables)}`,
        sourcePath,
        outputPath,
      ],
      { stdout: "pipe", stderr: "pipe" },
    );
    const timer = setTimeout(() => {
      try {
        proc.kill();
      } catch {
        // Ignore already exited
      }
    }, TYPST_TIMEOUT_MS);
    const exitCode = await proc.exited;
    clearTimeout(timer);
    if (exitCode !== 0) {
      const stderr = await new Response(proc.stderr).text();
      throw new AppError(`Typst compilation failed: ${stderr.trim() || `exit ${exitCode}`}`, 422, "DOCUMENT_RENDER_FAILED");
    }
    const info = await stat(outputPath);
    if (info.size > MAX_PDF_BYTES) {
      throw new AppError("Rendered PDF exceeded 16MB safety limit", 413, "DOCUMENT_TOO_LARGE");
    }
    return new Uint8Array(await readFile(outputPath));
  } finally {
    await rm(workDir, { recursive: true, force: true }).catch(() => undefined);
  }
}

export class DocumentRenderService {
  private readonly schemaReadyByDb = new WeakMap<object, Promise<void>>();
  private readonly deps: DocumentRenderDependencies;

  constructor(deps: DocumentRenderDependencies = {}) {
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

  async ensureSchema(): Promise<void> {
    const existing = this.schemaReadyByDb.get(this.db);
    if (existing) {
      await existing;
      return;
    }
    const init = this.db.unsafe(`
      CREATE TABLE IF NOT EXISTS project_document_templates (
        project_ref text NOT NULL,
        name text NOT NULL,
        format text NOT NULL CHECK (format IN ('typst', 'markdown', 'html', 'text', 'invoice')),
        source text NOT NULL,
        default_variables jsonb NOT NULL DEFAULT '{}'::jsonb,
        updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
        PRIMARY KEY (project_ref, name)
      );
    `).then(() => undefined).catch((error: unknown) => {
      this.schemaReadyByDb.delete(this.db);
      throw error;
    });
    this.schemaReadyByDb.set(this.db, init);
    await init;
  }

  async getCapabilities(): Promise<{
    engines: DocumentEngine[];
    formats: DocumentFormat[];
    typst: TypstCapabilityStatus;
  }> {
    const typst = this.deps.probeTypst
      ? await this.deps.probeTypst()
      : await detectTypstCapability();
    return {
      engines: [...DOCUMENT_ENGINES],
      formats: [...DOCUMENT_FORMATS],
      typst,
    };
  }

  async listTemplates(projectRef: string): Promise<DocumentTemplateRecord[]> {
    await this.getProjectOrThrow(projectRef);
    await this.ensureSchema();
    const rows = await this.db`
      SELECT project_ref, name, format, source, default_variables, updated_at
      FROM project_document_templates
      WHERE project_ref = ${projectRef}
      ORDER BY name ASC
    `;
    return (rows as unknown as Array<Record<string, unknown>>).map((row) => ({
      project_ref: String(row["project_ref"]),
      name: String(row["name"]),
      format: row["format"] as DocumentFormat,
      source: String(row["source"]),
      default_variables: (row["default_variables"] as Record<string, unknown>) ?? {},
      updated_at: new Date(row["updated_at"] as string | number | Date).toISOString(),
    }));
  }

  async upsertTemplate(
    projectRef: string,
    name: string,
    input: { format: DocumentFormat; source: string; default_variables?: Record<string, unknown> },
  ): Promise<DocumentTemplateRecord> {
    await this.getProjectOrThrow(projectRef);
    if (!TEMPLATE_NAME_PATTERN.test(name)) {
      throw new ValidationError("Invalid template name");
    }
    if (!DOCUMENT_FORMATS.includes(input.format)) {
      throw new ValidationError(`Unsupported document format: ${input.format}`);
    }
    if (Buffer.byteLength(input.source, "utf8") > MAX_SOURCE_BYTES) {
      throw new ValidationError("Template source exceeds 256KB limit");
    }
    await this.ensureSchema();
    const rows = await this.db`
      INSERT INTO project_document_templates (project_ref, name, format, source, default_variables, updated_at)
      VALUES (
        ${projectRef},
        ${name},
        ${input.format},
        ${input.source},
        ${JSON.stringify(input.default_variables ?? {})}::text::jsonb,
        NOW()
      )
      ON CONFLICT (project_ref, name)
      DO UPDATE SET
        format = EXCLUDED.format,
        source = EXCLUDED.source,
        default_variables = EXCLUDED.default_variables,
        updated_at = NOW()
      RETURNING project_ref, name, format, source, default_variables, updated_at
    `;
    const row = (rows[0] as Record<string, unknown>) ?? {};
    return {
      project_ref: String(row["project_ref"]),
      name: String(row["name"]),
      format: row["format"] as DocumentFormat,
      source: String(row["source"]),
      default_variables: (row["default_variables"] as Record<string, unknown>) ?? {},
      updated_at: new Date(row["updated_at"] as string | number | Date).toISOString(),
    };
  }

  async deleteTemplate(projectRef: string, name: string): Promise<{ deleted: boolean }> {
    await this.getProjectOrThrow(projectRef);
    await this.ensureSchema();
    const rows = await this.db`
      DELETE FROM project_document_templates
      WHERE project_ref = ${projectRef} AND name = ${name}
      RETURNING name
    `;
    return { deleted: rows.length > 0 };
  }

  private async getTemplate(projectRef: string, name: string): Promise<DocumentTemplateRecord> {
    await this.ensureSchema();
    const rows = await this.db`
      SELECT project_ref, name, format, source, default_variables, updated_at
      FROM project_document_templates
      WHERE project_ref = ${projectRef} AND name = ${name}
      LIMIT 1
    `;
    const row = rows[0] as Record<string, unknown> | undefined;
    if (!row) throw new NotFoundError("Document template", name);
    return {
      project_ref: String(row["project_ref"]),
      name: String(row["name"]),
      format: row["format"] as DocumentFormat,
      source: String(row["source"]),
      default_variables: (row["default_variables"] as Record<string, unknown>) ?? {},
      updated_at: new Date(row["updated_at"] as string | number | Date).toISOString(),
    };
  }

  async renderDocument(projectRef: string, input: RenderDocumentInput): Promise<RenderDocumentResult> {
    await this.getProjectOrThrow(projectRef);

    let format: DocumentFormat = input.format ?? (input.invoice ? "invoice" : "markdown");
    let rawSource = input.source ?? "";
    let mergedVariables: Record<string, unknown> = { ...(input.variables ?? {}) };

    if (input.template_name) {
      const tpl = await this.getTemplate(projectRef, input.template_name);
      format = input.format ?? tpl.format;
      rawSource = input.source ?? tpl.source;
      mergedVariables = { ...tpl.default_variables, ...mergedVariables };
    }

    if (format !== "invoice" && !rawSource.trim()) {
      throw new ValidationError("Document render requires non-empty source or template_name");
    }
    if (rawSource && Buffer.byteLength(rawSource, "utf8") > MAX_SOURCE_BYTES) {
      throw new ValidationError("Document source exceeds 256KB limit");
    }

    const interpolated = rawSource ? interpolateTemplate(rawSource, mergedVariables) : "";
    const engineChoice: DocumentEngine = input.engine ?? "auto";
    const typstCapability = this.deps.probeTypst
      ? await this.deps.probeTypst()
      : await detectTypstCapability();

    let chosenEngine: "typst" | "builtin";
    if (engineChoice === "builtin") {
      chosenEngine = "builtin";
    } else if (engineChoice === "typst") {
      if (!typstCapability.available) {
        if (input.fallback_to_builtin === false) {
          throw new AppError("Typst binary is unavailable on this host", 503, "TYPST_UNAVAILABLE");
        }
        chosenEngine = "builtin";
      } else {
        chosenEngine = "typst";
      }
    } else {
      chosenEngine = format === "typst" && typstCapability.available ? "typst" : "builtin";
    }

    let pdfBytes: Uint8Array;
    let pages: number;

    if (chosenEngine === "typst") {
      const typstInputSource = format === "typst"
        ? interpolated
        : format === "invoice"
          ? buildInvoiceMarkdown(input.invoice!)
          : format === "html"
            ? stripHtmlToStructuredText(interpolated)
            : interpolated;
      const compiler = this.deps.compileTypst ?? defaultCompileTypst;
      pdfBytes = await compiler({
        binary: typstCapability.binary,
        source: typstInputSource,
        variables: mergedVariables,
      });
      pages = countPdfPages(pdfBytes);
    } else {
      let structuredText: string;
      if (format === "invoice") {
        if (!input.invoice) throw new ValidationError("format='invoice' requires invoice payload");
        structuredText = buildInvoiceMarkdown(input.invoice);
      } else if (format === "html") {
        structuredText = stripHtmlToStructuredText(interpolated);
      } else if (format === "typst") {
        structuredText = stripTypstToStructuredText(interpolated);
      } else {
        structuredText = interpolated;
      }
      const rendered = renderBuiltinPdf({
        text: structuredText,
        title: input.title,
        pageSize: input.page_size,
      });
      pdfBytes = rendered.pdf;
      pages = rendered.pages;
    }

    const sha256 = createHash("sha256").update(pdfBytes).digest("hex");
    const safeFilename = (input.filename?.trim() || "document.pdf").replace(/[^\w.-]+/g, "_");

    let storageResult: RenderDocumentResult["storage"];
    if (input.save_to_storage) {
      const target = sanitizeStorageTarget(input.save_to_storage.bucket, input.save_to_storage.path);
      const uploaded = this.deps.uploadToStorage
        ? await this.deps.uploadToStorage(projectRef, target.bucket, target.path, pdfBytes)
        : await StorageService.uploadFile(
            projectRef,
            target.bucket,
            target.path,
            Buffer.from(pdfBytes),
            "application/pdf",
          );
      if (!uploaded) {
        throw new AppError("Failed to upload rendered PDF to project storage", 502, "STORAGE_UPLOAD_FAILED");
      }
      storageResult = { bucket: target.bucket, path: target.path, uploaded: true };
    }

    return {
      project_ref: projectRef,
      engine: chosenEngine,
      format,
      filename: safeFilename.endsWith(".pdf") ? safeFilename : `${safeFilename}.pdf`,
      pages,
      size_bytes: pdfBytes.byteLength,
      sha256,
      ...(storageResult ? { storage: storageResult } : {}),
      pdf: pdfBytes,
    };
  }
}

export const documentRenderService = new DocumentRenderService();

export const documentRenderInternals = {
  interpolateTemplate,
  stripHtmlToStructuredText,
  stripTypstToStructuredText,
  buildInvoiceMarkdown,
  renderBuiltinPdf,
  countPdfPages,
  sanitizeStorageTarget,
};

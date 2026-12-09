import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { extname, join } from "node:path";
import { inflateRawSync, inflateSync } from "node:zlib";
import type { Project } from "../db";
import { projectRepository } from "../repositories/project.repository";
import { extractHtmlContent } from "./content-extract.service";
import { sanitizeStorageTarget } from "./document-render.service";
import {
  hybridSearchService,
  type IndexSearchDocumentInput,
} from "./hybrid-search.service";
import { runPdfMetaTransform } from "./image-transform.service";
import { detectMagicMime } from "./media-security-pipeline.service";
import { StorageService } from "./storage.service";
import { AppError, NotFoundError, ValidationError } from "../utils/errors";
import { chunkDocumentText, type DocumentChunk } from "../utils/text-chunker";

export type DocumentIngestFormat =
  | "markdown"
  | "text"
  | "html"
  | "docx"
  | "pptx"
  | "pdf"
  | "image";

export type DocumentOcrMode = "auto" | "skip" | "require";

export interface ParseDocumentInput {
  bucket?: string;
  path?: string;
  content_base64?: string;
  filename?: string;
  content_type?: string;
  chunk_size?: number;
  chunk_overlap?: number;
  ocr_mode?: DocumentOcrMode;
}

export interface ParsedDocumentResult {
  project_ref: string;
  filename: string | null;
  detected_mime: string;
  format: DocumentIngestFormat;
  text: string;
  chunks: DocumentChunk[];
  word_count: number;
  char_count: number;
  sha256: string;
  metadata: Record<string, unknown>;
}

export interface IngestDocumentInput extends ParseDocumentInput {
  collection: string;
  source_id?: string;
  metadata?: Record<string, unknown>;
}

export interface IngestDocumentResult extends ParsedDocumentResult {
  collection: string;
  source_id: string;
  embedded_chunks: number;
  skipped_chunks: number;
}

const configuredMaxDocBytes = Number(process.env.SUPACLOUD_DOCUMENT_INGEST_MAX_BYTES);
const DEFAULT_MAX_DOC_BYTES =
  Number.isSafeInteger(configuredMaxDocBytes) && configuredMaxDocBytes >= 1024 * 1024
    ? Math.min(512 * 1024 * 1024, configuredMaxDocBytes)
    : 128 * 1024 * 1024;
const configuredMaxExpandedZipBytes = Number(process.env.SUPACLOUD_DOCUMENT_INGEST_MAX_EXPANDED_BYTES);
const DEFAULT_MAX_ZIP_EXPANDED_BYTES =
  Number.isSafeInteger(configuredMaxExpandedZipBytes) && configuredMaxExpandedZipBytes >= 1024 * 1024
    ? Math.min(256 * 1024 * 1024, configuredMaxExpandedZipBytes)
    : 64 * 1024 * 1024;

function decodeXmlEntities(text: string): string {
  return text
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, "&")
    .replace(/&#(\d+);/g, (_m, dec: string) => {
      const code = Number.parseInt(dec, 10);
      return Number.isFinite(code) && code > 0 ? String.fromCodePoint(code) : "";
    })
    .replace(/&#x([0-9a-fA-F]+);/g, (_m, hex: string) => {
      const code = Number.parseInt(hex, 16);
      return Number.isFinite(code) && code > 0 ? String.fromCodePoint(code) : "";
    });
}

function readZipUint16LE(buf: Uint8Array, offset: number): number {
  return buf[offset]! | (buf[offset + 1]! << 8);
}

function readZipUint32LE(buf: Uint8Array, offset: number): number {
  return (
    buf[offset]!
    | (buf[offset + 1]! << 8)
    | (buf[offset + 2]! << 16)
    | (buf[offset + 3]! << 24)
  ) >>> 0;
}

interface ZipArchiveEntry {
  name: string;
  data: Uint8Array;
}

interface ZipCentralDirectoryEntry {
  name: string;
  method: number;
  compressedSize: number;
  uncompressedSize: number;
  localHeaderOffset: number;
}

function findZipEocdOffset(zipBytes: Uint8Array): number {
  const minOffset = Math.max(0, zipBytes.byteLength - 65_557);
  for (let i = zipBytes.byteLength - 22; i >= minOffset; i -= 1) {
    if (
      zipBytes[i] === 0x50
      && zipBytes[i + 1] === 0x4b
      && zipBytes[i + 2] === 0x05
      && zipBytes[i + 3] === 0x06
    ) {
      return i;
    }
  }
  return -1;
}

function parseZipCentralDirectoryEntries(
  cdBytes: Uint8Array,
  cdOffsetBase = 0,
): ZipCentralDirectoryEntry[] {
  const entries: ZipCentralDirectoryEntry[] = [];
  let cursor = 0;
  while (cursor + 46 <= cdBytes.byteLength) {
    if (
      cdBytes[cursor] !== 0x50
      || cdBytes[cursor + 1] !== 0x4b
      || cdBytes[cursor + 2] !== 0x01
      || cdBytes[cursor + 3] !== 0x02
    ) {
      break;
    }
    const method = readZipUint16LE(cdBytes, cursor + 10);
    const compressedSize = readZipUint32LE(cdBytes, cursor + 20);
    const uncompressedSize = readZipUint32LE(cdBytes, cursor + 24);
    const nameLen = readZipUint16LE(cdBytes, cursor + 28);
    const extraLen = readZipUint16LE(cdBytes, cursor + 30);
    const commentLen = readZipUint16LE(cdBytes, cursor + 32);
    const localHeaderOffset = readZipUint32LE(cdBytes, cursor + 42);
    const nameStart = cursor + 46;
    const nextCursor = nameStart + nameLen + extraLen + commentLen;
    if (nextCursor > cdBytes.byteLength) break;
    const name = Buffer.from(cdBytes.subarray(nameStart, nameStart + nameLen)).toString("utf8");
    if (localHeaderOffset >= cdOffsetBase || cdOffsetBase === 0) {
      entries.push({ name, method, compressedSize, uncompressedSize, localHeaderOffset });
    }
    cursor = nextCursor;
  }
  return entries;
}

function inflateZipSlice(
  entryName: string,
  method: number,
  rawSlice: Uint8Array,
  remainingBudget: number,
): Uint8Array {
  if (method === 0) return rawSlice;
  if (method === 8) {
    try {
      return new Uint8Array(inflateRawSync(rawSlice, { maxOutputLength: remainingBudget }));
    } catch (err: unknown) {
      throw new AppError(
        `Failed to inflate OOXML entry '${entryName}': ${err instanceof Error ? err.message : String(err)}`,
        422,
        "DOCUMENT_ARCHIVE_CORRUPT",
      );
    }
  }
  return new Uint8Array();
}

export function extractZipEntries(
  zipBytes: Uint8Array,
  pathFilter: (entryName: string) => boolean,
  maxExpandedBytes = DEFAULT_MAX_ZIP_EXPANDED_BYTES,
): ZipArchiveEntry[] {
  const entries: ZipArchiveEntry[] = [];
  let totalExpanded = 0;

  // Prefer Central Directory via EOCD so Word/PowerPoint flags&0x08 data descriptors work accurately and large embedded media is skipped in O(1).
  const eocdOffset = findZipEocdOffset(zipBytes);
  if (eocdOffset >= 0 && eocdOffset + 22 <= zipBytes.byteLength) {
    const cdSize = readZipUint32LE(zipBytes, eocdOffset + 12);
    const cdOffset = readZipUint32LE(zipBytes, eocdOffset + 16);
    if (cdOffset + cdSize <= eocdOffset) {
      const cdEntries = parseZipCentralDirectoryEntries(zipBytes.subarray(cdOffset, cdOffset + cdSize));
      for (const cd of cdEntries) {
        if (!pathFilter(cd.name)) continue;
        if (cd.uncompressedSize > maxExpandedBytes || totalExpanded + cd.uncompressedSize > maxExpandedBytes) {
          throw new AppError(
            `Document ZIP expansion exceeds limit (${maxExpandedBytes} bytes)`,
            422,
            "DOCUMENT_ZIP_BOMB_DETECTED",
          );
        }
        const lh = cd.localHeaderOffset;
        if (lh + 30 > zipBytes.byteLength) continue;
        if (
          zipBytes[lh] !== 0x50
          || zipBytes[lh + 1] !== 0x4b
          || zipBytes[lh + 2] !== 0x03
          || zipBytes[lh + 3] !== 0x04
        ) {
          continue;
        }
        const nameLen = readZipUint16LE(zipBytes, lh + 26);
        const extraLen = readZipUint16LE(zipBytes, lh + 28);
        const dataStart = lh + 30 + nameLen + extraLen;
        const dataEnd = dataStart + cd.compressedSize;
        if (dataEnd > zipBytes.byteLength) continue;
        const inflated = inflateZipSlice(
          cd.name,
          cd.method,
          zipBytes.subarray(dataStart, dataEnd),
          maxExpandedBytes - totalExpanded,
        );
        totalExpanded += inflated.byteLength;
        if (totalExpanded > maxExpandedBytes) {
          throw new AppError(
            `Document ZIP expansion exceeds limit (${maxExpandedBytes} bytes)`,
            422,
            "DOCUMENT_ZIP_BOMB_DETECTED",
          );
        }
        entries.push({ name: cd.name, data: inflated });
      }
      return entries;
    }
  }

  let cursor = 0;
  while (cursor + 30 <= zipBytes.byteLength) {
    if (
      zipBytes[cursor] !== 0x50
      || zipBytes[cursor + 1] !== 0x4b
      || zipBytes[cursor + 2] !== 0x03
      || zipBytes[cursor + 3] !== 0x04
    ) {
      break;
    }

    const flags = readZipUint16LE(zipBytes, cursor + 6);
    const method = readZipUint16LE(zipBytes, cursor + 8);
    const compressedSize = readZipUint32LE(zipBytes, cursor + 18);
    const uncompressedSize = readZipUint32LE(zipBytes, cursor + 22);
    const nameLen = readZipUint16LE(zipBytes, cursor + 26);
    const extraLen = readZipUint16LE(zipBytes, cursor + 28);

    const nameStart = cursor + 30;
    const dataStart = nameStart + nameLen + extraLen;
    if (dataStart > zipBytes.byteLength) break;

    const entryName = Buffer.from(zipBytes.subarray(nameStart, nameStart + nameLen)).toString("utf8");
    const hasDataDescriptor = (flags & 0x08) !== 0;

    let dataEnd = dataStart + compressedSize;
    if (hasDataDescriptor && compressedSize === 0) {
      // Find next local header / central directory signature as bounded fallback
      let scan = dataStart;
      while (scan + 4 <= zipBytes.byteLength) {
        if (
          zipBytes[scan] === 0x50
          && zipBytes[scan + 1] === 0x4b
          && ((zipBytes[scan + 2] === 0x03 && zipBytes[scan + 3] === 0x04)
            || (zipBytes[scan + 2] === 0x01 && zipBytes[scan + 3] === 0x02))
        ) {
          break;
        }
        scan += 1;
      }
      dataEnd = scan;
    }
    if (dataEnd > zipBytes.byteLength) break;

    if (pathFilter(entryName)) {
      if (uncompressedSize > maxExpandedBytes || totalExpanded + uncompressedSize > maxExpandedBytes) {
        throw new AppError(
          `Document ZIP expansion exceeds limit (${maxExpandedBytes} bytes)`,
          422,
          "DOCUMENT_ZIP_BOMB_DETECTED",
        );
      }

      const rawSlice = zipBytes.subarray(dataStart, dataEnd);
      const inflated = inflateZipSlice(
        entryName,
        method,
        rawSlice,
        maxExpandedBytes - totalExpanded,
      );

      totalExpanded += inflated.byteLength;
      if (totalExpanded > maxExpandedBytes) {
        throw new AppError(
          `Document ZIP expansion exceeds limit (${maxExpandedBytes} bytes)`,
          422,
          "DOCUMENT_ZIP_BOMB_DETECTED",
        );
      }
      entries.push({ name: entryName, data: inflated });
    }

    cursor = dataEnd;
    if (hasDataDescriptor && cursor + 16 <= zipBytes.byteLength && readZipUint32LE(zipBytes, cursor) === 0x08074b50) {
      cursor += 16;
    }
  }

  return entries;
}

export async function extractZipEntriesFromRangeUrl(
  sourceUrl: string,
  pathFilter: (entryName: string) => boolean,
  maxExpandedBytes = DEFAULT_MAX_ZIP_EXPANDED_BYTES,
  fetchImpl: typeof fetch = globalThis.fetch.bind(globalThis),
): Promise<ZipArchiveEntry[] | null> {
  const headRes = await fetchImpl(sourceUrl, {
    method: "HEAD",
    signal: AbortSignal.timeout(10_000),
  }).catch(() => null);
  const contentLengthHeader = headRes?.ok ? headRes.headers.get("content-length") : null;
  const totalSize = contentLengthHeader ? Number(contentLengthHeader) : NaN;
  if (!Number.isFinite(totalSize) || totalSize < 22) return null;

  const fetchRange = async (start: number, endInclusive: number): Promise<Uint8Array | null> => {
    const res = await fetchImpl(sourceUrl, {
      method: "GET",
      headers: { Range: `bytes=${start}-${endInclusive}` },
      signal: AbortSignal.timeout(15_000),
    });
    if (res.status !== 206 && res.status !== 200) {
      await res.body?.cancel();
      return null;
    }
    return new Uint8Array(await res.arrayBuffer());
  };

  const tailLen = Math.min(totalSize, 65_557);
  const tailStart = totalSize - tailLen;
  const tailBytes = await fetchRange(tailStart, totalSize - 1);
  if (!tailBytes) return null;

  const relEocd = findZipEocdOffset(tailBytes);
  if (relEocd < 0 || relEocd + 22 > tailBytes.byteLength) return null;
  const cdSize = readZipUint32LE(tailBytes, relEocd + 12);
  const cdOffset = readZipUint32LE(tailBytes, relEocd + 16);
  const absEocd = tailStart + relEocd;
  if (cdOffset + cdSize > absEocd || cdSize > maxExpandedBytes) return null;

  let cdBytes: Uint8Array;
  if (cdOffset >= tailStart) {
    const relStart = cdOffset - tailStart;
    cdBytes = tailBytes.subarray(relStart, relStart + cdSize);
  } else {
    const fetchedCd = await fetchRange(cdOffset, cdOffset + cdSize - 1);
    if (!fetchedCd) return null;
    cdBytes = fetchedCd;
  }

  const cdEntries = parseZipCentralDirectoryEntries(cdBytes);
  const matching = cdEntries.filter((cd) => pathFilter(cd.name));
  const entries: ZipArchiveEntry[] = [];
  let totalExpanded = 0;

  for (const cd of matching) {
    if (cd.uncompressedSize > maxExpandedBytes || totalExpanded + cd.uncompressedSize > maxExpandedBytes) {
      throw new AppError(
        `Document ZIP expansion exceeds limit (${maxExpandedBytes} bytes)`,
        422,
        "DOCUMENT_ZIP_BOMB_DETECTED",
      );
    }
    const maxSpanEnd = Math.min(totalSize - 1, cd.localHeaderOffset + 30 + 1024 + cd.compressedSize + 64);
    const localSlice = await fetchRange(cd.localHeaderOffset, maxSpanEnd);
    if (!localSlice || localSlice.byteLength < 30) continue;
    if (
      localSlice[0] !== 0x50
      || localSlice[1] !== 0x4b
      || localSlice[2] !== 0x03
      || localSlice[3] !== 0x04
    ) {
      continue;
    }
    const nameLen = readZipUint16LE(localSlice, 26);
    const extraLen = readZipUint16LE(localSlice, 28);
    const dataStart = 30 + nameLen + extraLen;
    const dataEnd = dataStart + cd.compressedSize;
    if (dataEnd > localSlice.byteLength) continue;
    const inflated = inflateZipSlice(
      cd.name,
      cd.method,
      localSlice.subarray(dataStart, dataEnd),
      maxExpandedBytes - totalExpanded,
    );
    totalExpanded += inflated.byteLength;
    if (totalExpanded > maxExpandedBytes) {
      throw new AppError(
        `Document ZIP expansion exceeds limit (${maxExpandedBytes} bytes)`,
        422,
        "DOCUMENT_ZIP_BOMB_DETECTED",
      );
    }
    entries.push({ name: cd.name, data: inflated });
  }

  return entries;
}

function extractTextFromXmlMarkup(xmlText: string): string {
  const withBreaks = xmlText
    .replace(/<\/(?:w:p|w:tr|a:p|p|div|tr)>/gi, "\n")
    .replace(/<(?:w:tab|a:tab|w:br|a:br)\b[^>]*\/?>/gi, " ")
    .replace(/<[^>]+>/g, "");

  return decodeXmlEntities(withBreaks)
    .split(/\r?\n/)
    .map((line) => line.replace(/[ \t]+/g, " ").trim())
    .filter(Boolean)
    .join("\n");
}

export function extractTextFromDocxBytes(
  zipBytes: Uint8Array,
  maxExpandedBytes = DEFAULT_MAX_ZIP_EXPANDED_BYTES,
): { text: string; parts: number } {
  const entries = extractZipEntries(
    zipBytes,
    (name) => /^word\/(?:document|header\d*|footer\d*|footnotes|endnotes)\.xml$/i.test(name),
    maxExpandedBytes,
  );
  if (entries.length === 0) {
    throw new AppError("DOCX archive does not contain word/document.xml", 422, "DOCUMENT_INVALID_DOCX");
  }
  entries.sort((a, b) => a.name.localeCompare(b.name));
  const sections = entries
    .map((entry) => extractTextFromXmlMarkup(Buffer.from(entry.data).toString("utf8")))
    .filter(Boolean);
  return { text: sections.join("\n\n"), parts: entries.length };
}

export function extractTextFromPptxBytes(
  zipBytes: Uint8Array,
  maxExpandedBytes = DEFAULT_MAX_ZIP_EXPANDED_BYTES,
): { text: string; slides: number } {
  const entries = extractZipEntries(
    zipBytes,
    (name) => /^ppt\/slides\/slide\d+\.xml$/i.test(name),
    maxExpandedBytes,
  );
  if (entries.length === 0) {
    throw new AppError("PPTX archive does not contain slide XML entries", 422, "DOCUMENT_INVALID_PPTX");
  }
  const slideNum = (name: string): number => {
    const match = /slide(\d+)\.xml$/i.exec(name);
    return match?.[1] ? Number.parseInt(match[1], 10) : 0;
  };
  entries.sort((a, b) => slideNum(a.name) - slideNum(b.name));
  const slides = entries.map((entry, idx) => {
    const content = extractTextFromXmlMarkup(Buffer.from(entry.data).toString("utf8"));
    return content ? `## Slide ${slideNum(entry.name) || idx + 1}\n${content}` : "";
  }).filter(Boolean);
  return { text: slides.join("\n\n"), slides: entries.length };
}

function unescapePdfLiteral(literal: string): string {
  return literal
    .replace(/\\([()\\])/g, "$1")
    .replace(/\\n/g, "\n")
    .replace(/\\r/g, "\r")
    .replace(/\\t/g, "\t")
    .replace(/\\b/g, "\b")
    .replace(/\\f/g, "\f")
    .replace(/\\([0-7]{1,3})/g, (_m, oct: string) => String.fromCharCode(Number.parseInt(oct, 8)));
}

function extractPdfStringsFromStream(content: string): string[] {
  const segments: string[] = [];
  const tjPattern = /\(((?:\\.|[^\\()])*)\)\s*(?:Tj|'|")/g;
  let match: RegExpExecArray | null = null;
  while ((match = tjPattern.exec(content)) !== null) {
    const decoded = unescapePdfLiteral(match[1] ?? "").trim();
    if (decoded) segments.push(decoded);
  }

  const tjArrayPattern = /\[((?:[^[\]]|\((?:\\.|[^\\()])*\))*)\]\s*TJ/g;
  while ((match = tjArrayPattern.exec(content)) !== null) {
    const inner = match[1] ?? "";
    const parts: string[] = [];
    const innerLit = /\(((?:\\.|[^\\()])*)\)/g;
    let litMatch: RegExpExecArray | null = null;
    while ((litMatch = innerLit.exec(inner)) !== null) {
      parts.push(unescapePdfLiteral(litMatch[1] ?? ""));
    }
    const joined = parts.join("").trim();
    if (joined) segments.push(joined);
  }
  return segments;
}

export function extractTextFromPdfBytes(pdfBytes: Uint8Array): { text: string; pagesEstimate: number } {
  const latin = Buffer.from(pdfBytes).toString("latin1");
  const pagesEstimate = Math.max(1, (latin.match(/\/Type\s*\/Page\b/g) ?? []).length);
  const collected: string[] = [];

  const streamRegex = /<<([\s\S]*?)>>\s*stream\r?\n([\s\S]*?)\r?\nendstream/g;
  let match: RegExpExecArray | null = null;
  while ((match = streamRegex.exec(latin)) !== null) {
    const dict = match[1] ?? "";
    const rawStream = Buffer.from(match[2] ?? "", "latin1");
    let streamText = "";
    if (/\/Filter\b[^>]*\/FlateDecode/i.test(dict)) {
      try {
        streamText = inflateSync(rawStream, { maxOutputLength: DEFAULT_MAX_ZIP_EXPANDED_BYTES }).toString("utf8");
      } catch {
        continue;
      }
    } else {
      streamText = rawStream.toString("utf8");
    }
    if (streamText.includes("Tj") || streamText.includes("TJ")) {
      collected.push(...extractPdfStringsFromStream(streamText));
    }
  }

  if (collected.length === 0) {
    collected.push(...extractPdfStringsFromStream(latin));
  }

  return {
    text: collected.join("\n").replace(/\n{3,}/g, "\n\n").trim(),
    pagesEstimate,
  };
}

function inferFormat(filename: string | null, detectedMime: string, declaredMime?: string): DocumentIngestFormat {
  const ext = filename ? extname(filename).toLowerCase() : "";
  if (ext === ".docx" || declaredMime === "application/vnd.openxmlformats-officedocument.wordprocessingml.document") {
    return "docx";
  }
  if (ext === ".pptx" || declaredMime === "application/vnd.openxmlformats-officedocument.presentationml.presentation") {
    return "pptx";
  }
  if (ext === ".pdf" || detectedMime === "application/pdf" || declaredMime === "application/pdf") {
    return "pdf";
  }
  if (ext === ".html" || ext === ".htm" || declaredMime?.includes("text/html")) {
    return "html";
  }
  if (ext === ".md" || ext === ".markdown" || declaredMime?.includes("text/markdown")) {
    return "markdown";
  }
  if (detectedMime.startsWith("image/") || declaredMime?.startsWith("image/")) {
    return "image";
  }
  return "text";
}

export async function runDefaultPdftotext(pdfBytes: Uint8Array): Promise<string | null> {
  const dir = await mkdtemp(join(tmpdir(), "supacloud-pdftotext-"));
  const filePath = join(dir, "input.pdf");
  try {
    await writeFile(filePath, pdfBytes);
    const bin = process.env.SUPACLOUD_PDFTOTEXT_BIN?.trim() || "pdftotext";
    const proc = Bun.spawn([bin, "-layout", filePath, "-"], {
      stdout: "pipe",
      stderr: "pipe",
    });
    const exitCode = await proc.exited;
    if (exitCode !== 0) return null;
    const out = await new Response(proc.stdout).text();
    return out.trim() || null;
  } catch {
    return null;
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
}

export interface DocumentIngestDependencies {
  findProject?: (ref: string) => Promise<Project | null>;
  downloadObject?: (
    projectRef: string,
    bucket: string,
    path: string,
  ) => Promise<{ bytes: Uint8Array; contentType?: string }>;
  pdftotextRunner?: (pdfBytes: Uint8Array) => Promise<string | null>;
  pdfMetaInspector?: (pdfBytes: Uint8Array) => Promise<{ pages: number } | null>;
  getInternalSourceUrl?: (projectRef: string, bucket: string, path: string) => Promise<string | undefined>;
  fetchRange?: typeof fetch;
  ocrExtractor?: (input: {
    projectRef: string;
    bytes: Uint8Array;
    mimeType: string;
    filename: string | null;
  }) => Promise<string | null>;
  indexDocuments?: (
    projectRef: string,
    collection: string,
    documents: IndexSearchDocumentInput[],
  ) => Promise<{ embedded_chunks: number; skipped_chunks: number }>;
  maxDocBytes?: number;
}

export class DocumentIngestService {
  private readonly deps: DocumentIngestDependencies;

  constructor(deps: DocumentIngestDependencies = {}) {
    this.deps = deps;
  }

  private async inspectPdfPages(bytes: Uint8Array): Promise<number | null> {
    if (this.deps.pdfMetaInspector) {
      const inspected = await this.deps.pdfMetaInspector(bytes).catch(() => null);
      return inspected && Number.isInteger(inspected.pages) && inspected.pages >= 1
        ? inspected.pages
        : null;
    }
    try {
      const res = await runPdfMetaTransform(bytes);
      if (!res.ok) {
        await res.body?.cancel();
        return null;
      }
      const data = (await res.json()) as { pages?: unknown };
      return typeof data.pages === "number" && Number.isInteger(data.pages) && data.pages >= 1
        ? data.pages
        : null;
    } catch {
      return null;
    }
  }

  private async getProjectOrThrow(projectRef: string): Promise<Project> {
    const project = this.deps.findProject
      ? await this.deps.findProject(projectRef)
      : await projectRepository.findByRef(projectRef);
    if (!project) throw new NotFoundError("Project", projectRef);
    return project;
  }

  private async resolveInputBytes(
    projectRef: string,
    input: ParseDocumentInput,
  ): Promise<
    | { mode: "bytes"; bytes: Uint8Array; filename: string | null; contentType?: string }
    | { mode: "range"; sourceUrl: string; format: "docx" | "pptx"; filename: string; contentType?: string; byteLength?: number }
  > {
    const maxBytes = this.deps.maxDocBytes ?? DEFAULT_MAX_DOC_BYTES;
    if (input.bucket && input.path) {
      const target = sanitizeStorageTarget(input.bucket, input.path);
      const effectiveName = input.filename ?? target.path;
      const ext = extname(effectiveName).toLowerCase();
      const isOoxmlRangeCandidate = ext === ".docx" || ext === ".pptx";

      const tryRangeFallback = async (byteLength?: number, contentType?: string) => {
        if (!isOoxmlRangeCandidate) return null;
        const resolver = this.deps.getInternalSourceUrl ?? StorageService.getInternalSourceUrl;
        const sourceUrl = await resolver(projectRef, target.bucket, target.path).catch(() => undefined);
        if (!sourceUrl) return null;
        return {
          mode: "range" as const,
          sourceUrl,
          format: (ext === ".pptx" ? "pptx" : "docx") as "docx" | "pptx",
          filename: effectiveName,
          contentType,
          byteLength,
        };
      };

      if (this.deps.downloadObject) {
        const res = await this.deps.downloadObject(projectRef, target.bucket, target.path);
        if (res.bytes.byteLength > maxBytes) {
          const rangeFallback = await tryRangeFallback(res.bytes.byteLength, input.content_type ?? res.contentType);
          if (rangeFallback) return rangeFallback;
          throw new ValidationError(`Document exceeds max size (${maxBytes} bytes)`);
        }
        return {
          mode: "bytes",
          bytes: res.bytes,
          filename: effectiveName,
          contentType: input.content_type ?? res.contentType,
        };
      }
      const downloaded = await StorageService.getDownloadResponse(projectRef, target.bucket, target.path);
      if (!downloaded || !downloaded.ok) {
        throw new NotFoundError("Storage object", `${target.bucket}/${target.path}`);
      }
      const declaredSize = Number(downloaded.headers.get("content-length"));
      if (Number.isFinite(declaredSize) && declaredSize > maxBytes) {
        const rangeFallback = await tryRangeFallback(
          declaredSize,
          input.content_type ?? downloaded.headers.get("content-type") ?? undefined,
        );
        await downloaded.body?.cancel();
        if (rangeFallback) return rangeFallback;
        throw new ValidationError(`Document exceeds max size (${maxBytes} bytes)`);
      }
      const bytes = new Uint8Array(await downloaded.arrayBuffer());
      if (bytes.byteLength > maxBytes) {
        const rangeFallback = await tryRangeFallback(
          bytes.byteLength,
          input.content_type ?? downloaded.headers.get("content-type") ?? undefined,
        );
        if (rangeFallback) return rangeFallback;
        throw new ValidationError(`Document exceeds max size (${maxBytes} bytes)`);
      }
      return {
        mode: "bytes",
        bytes,
        filename: effectiveName,
        contentType: input.content_type ?? downloaded.headers.get("content-type") ?? undefined,
      };
    }

    if (input.content_base64) {
      const bytes = new Uint8Array(Buffer.from(input.content_base64, "base64"));
      if (bytes.byteLength === 0) {
        throw new ValidationError("Document content_base64 decoded to empty bytes");
      }
      if (bytes.byteLength > maxBytes) {
        throw new ValidationError(`Document exceeds max size (${maxBytes} bytes)`);
      }
      return {
        mode: "bytes",
        bytes,
        filename: input.filename ?? null,
        contentType: input.content_type,
      };
    }

    throw new ValidationError("parse requires either (bucket + path) or content_base64");
  }

  async parse(projectRef: string, input: ParseDocumentInput): Promise<ParsedDocumentResult> {
    await this.getProjectOrThrow(projectRef);
    const resolved = await this.resolveInputBytes(projectRef, input);
    const ocrMode: DocumentOcrMode = input.ocr_mode ?? "auto";

    if (resolved.mode === "range") {
      const filter = resolved.format === "docx"
        ? (name: string) => /^word\/(?:document|header\d*|footer\d*|footnotes|endnotes)\.xml$/i.test(name)
        : (name: string) => /^ppt\/slides\/slide\d+\.xml$/i.test(name);
      const entries = await extractZipEntriesFromRangeUrl(
        resolved.sourceUrl,
        filter,
        DEFAULT_MAX_ZIP_EXPANDED_BYTES,
        this.deps.fetchRange,
      );
      if (!entries || entries.length === 0) {
        throw new AppError(
          resolved.format === "docx"
            ? "DOCX archive does not contain word/document.xml"
            : "PPTX archive does not contain slide XML entries",
          422,
          resolved.format === "docx" ? "DOCUMENT_INVALID_DOCX" : "DOCUMENT_INVALID_PPTX",
        );
      }
      let text = "";
      const metadata: Record<string, unknown> = {
        byte_length: resolved.byteLength ?? 0,
        ocr_mode: ocrMode,
        extraction_mode: "zip_range_cd",
      };
      if (resolved.format === "docx") {
        entries.sort((a, b) => a.name.localeCompare(b.name));
        text = entries
          .map((e) => extractTextFromXmlMarkup(Buffer.from(e.data).toString("utf8")))
          .filter(Boolean)
          .join("\n\n");
        metadata["docx_parts"] = entries.length;
      } else {
        const slideNum = (name: string): number => {
          const m = /slide(\d+)\.xml$/i.exec(name);
          return m?.[1] ? Number.parseInt(m[1], 10) : 0;
        };
        entries.sort((a, b) => slideNum(a.name) - slideNum(b.name));
        text = entries
          .map((e, idx) => {
            const content = extractTextFromXmlMarkup(Buffer.from(e.data).toString("utf8"));
            return content ? `## Slide ${slideNum(e.name) || idx + 1}\n${content}` : "";
          })
          .filter(Boolean)
          .join("\n\n");
        metadata["pptx_slides"] = entries.length;
      }
      if (resolved.contentType) {
        metadata["declared_mime"] = resolved.contentType;
      }
      const chunks = chunkDocumentText(text, {
        chunkSize: input.chunk_size,
        chunkOverlap: input.chunk_overlap,
      });
      const wordCount = text ? text.split(/\s+/).filter(Boolean).length : 0;
      const sha256 = createHash("sha256").update(text).digest("hex");
      return {
        project_ref: projectRef,
        filename: resolved.filename,
        detected_mime: "application/zip",
        format: resolved.format,
        text,
        chunks,
        word_count: wordCount,
        char_count: text.length,
        sha256,
        metadata,
      };
    }

    const { bytes, filename, contentType } = resolved;
    const detectedMime = detectMagicMime(bytes);
    const format = inferFormat(filename, detectedMime, contentType);
    const sha256 = createHash("sha256").update(bytes).digest("hex");

    let text = "";
    const metadata: Record<string, unknown> = {
      byte_length: bytes.byteLength,
      ocr_mode: ocrMode,
    };

    if (format === "docx") {
      const extracted = extractTextFromDocxBytes(bytes);
      text = extracted.text;
      metadata["docx_parts"] = extracted.parts;
    } else if (format === "pptx") {
      const extracted = extractTextFromPptxBytes(bytes);
      text = extracted.text;
      metadata["pptx_slides"] = extracted.slides;
    } else if (format === "pdf") {
      const [nativePdf, inspectedPages] = await Promise.all([
        Promise.resolve(extractTextFromPdfBytes(bytes)),
        this.inspectPdfPages(bytes),
      ]);
      text = nativePdf.text;
      metadata["pages_estimate"] = nativePdf.pagesEstimate;
      metadata["pages"] = inspectedPages ?? nativePdf.pagesEstimate;
      if (!text) {
        const pdftotext = this.deps.pdftotextRunner ?? runDefaultPdftotext;
        const fallback = await pdftotext(bytes);
        if (fallback) {
          text = fallback;
          metadata["pdf_extractor"] = "pdftotext";
        }
      } else {
        metadata["pdf_extractor"] = "builtin";
      }
      if (!text && ocrMode !== "skip" && this.deps.ocrExtractor) {
        const ocrText = await this.deps.ocrExtractor({
          projectRef,
          bytes,
          mimeType: "application/pdf",
          filename,
        });
        if (ocrText) {
          text = ocrText;
          metadata["ocr_status"] = "applied";
        }
      }
    } else if (format === "html") {
      const html = Buffer.from(bytes).toString("utf8");
      const parsedHtml = extractHtmlContent(html, `https://local.supacloud/${filename ?? "document.html"}`);
      text = [parsedHtml.title ? `# ${parsedHtml.title}` : "", parsedHtml.markdown].filter(Boolean).join("\n\n");
      metadata["html_title"] = parsedHtml.title;
    } else if (format === "image") {
      if (ocrMode === "skip") {
        metadata["ocr_status"] = "skipped";
      } else if (this.deps.ocrExtractor) {
        const ocrText = await this.deps.ocrExtractor({
          projectRef,
          bytes,
          mimeType: detectedMime !== "application/octet-stream" ? detectedMime : (contentType ?? "image/png"),
          filename,
        });
        text = ocrText?.trim() ?? "";
        metadata["ocr_status"] = text ? "applied" : "empty";
      } else if (ocrMode === "require") {
        throw new AppError(
          "Image OCR requires a configured OCR extractor or Vision provider",
          503,
          "OCR_UNCONFIGURED",
        );
      } else {
        metadata["ocr_status"] = "unconfigured";
      }
    } else {
      text = Buffer.from(bytes).toString("utf8").replace(/\r\n/g, "\n").trim();
    }

    const chunks = chunkDocumentText(text, {
      chunkSize: input.chunk_size,
      chunkOverlap: input.chunk_overlap,
    });
    const wordCount = text ? text.split(/\s+/).filter(Boolean).length : 0;

    return {
      project_ref: projectRef,
      filename,
      detected_mime: detectedMime,
      format,
      text,
      chunks,
      word_count: wordCount,
      char_count: text.length,
      sha256,
      metadata,
    };
  }

  async ingest(projectRef: string, input: IngestDocumentInput): Promise<IngestDocumentResult> {
    const collection = input.collection?.trim();
    if (!collection) {
      throw new ValidationError("ingest requires a target search collection name");
    }
    const parsed = await this.parse(projectRef, input);
    const sourceId = input.source_id?.trim()
      || (input.bucket && input.path ? `${input.bucket}/${input.path}` : `doc_${randomUUID().slice(0, 12)}`);

    const mergedMeta: Record<string, unknown> = {
      ...(input.metadata ?? {}),
      filename: parsed.filename,
      format: parsed.format,
      detected_mime: parsed.detected_mime,
      sha256: parsed.sha256,
    };

    if (!parsed.text.trim()) {
      return {
        ...parsed,
        collection,
        source_id: sourceId,
        embedded_chunks: 0,
        skipped_chunks: 0,
      };
    }

    const docPayload: IndexSearchDocumentInput[] = [
      {
        source_id: sourceId,
        content: parsed.text,
        metadata: mergedMeta,
      },
    ];

    const indexResult = this.deps.indexDocuments
      ? await this.deps.indexDocuments(projectRef, collection, docPayload)
      : await hybridSearchService.indexDocuments(projectRef, collection, docPayload);

    return {
      ...parsed,
      collection,
      source_id: sourceId,
      embedded_chunks: indexResult.embedded_chunks,
      skipped_chunks: indexResult.skipped_chunks,
    };
  }
}

export const documentIngestService = new DocumentIngestService();

export const documentIngestInternals = {
  extractZipEntries,
  extractTextFromDocxBytes,
  extractTextFromPptxBytes,
  extractTextFromPdfBytes,
};

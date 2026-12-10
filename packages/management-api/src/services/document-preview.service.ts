import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { AppError } from "../utils/errors";

const DEFAULT_TIMEOUT_MS = 30_000;
const MAX_INPUT_BYTES = 64 * 1024 * 1024;
const MAX_OUTPUT_BYTES = 64 * 1024 * 1024;

export const DOCUMENT_PREVIEW_ENGINE = "docxide-pdf" as const;

export interface DocumentPreviewConversion {
  readonly bytes: Uint8Array;
  readonly engine: typeof DOCUMENT_PREVIEW_ENGINE;
}

export interface DocumentPreviewConverterOptions {
  readonly binary?: string;
  readonly fontDirs?: string[];
  readonly timeoutMs?: number;
  readonly maxInputBytes?: number;
  readonly maxOutputBytes?: number;
}

function invalidConfiguration(message: string): AppError {
  return new AppError(message, 503, "DOCUMENT_PREVIEW_CONFIG_INVALID");
}

function normalizeBinary(value: string | undefined): string | null {
  const trimmed = value?.trim();
  if (!trimmed) return null;
  if (!isAbsolute(trimmed)) throw invalidConfiguration("Document preview binary must be an absolute path");
  return trimmed;
}

function normalizeFontDirs(value: string | undefined): string[] {
  if (!value?.trim()) return [];
  return value
    .split(value.includes(";") ? ";" : ":")
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0)
    .map((entry) => {
      if (!isAbsolute(entry)) throw invalidConfiguration("Document preview font directories must be absolute paths");
      return entry;
    });
}

function positiveInteger(value: number | undefined, fallback: number, name: string): number {
  const resolved = value ?? fallback;
  if (!Number.isSafeInteger(resolved) || resolved < 1) {
    throw invalidConfiguration(`${name} must be a positive integer`);
  }
  return resolved;
}

export function isPdfBytes(bytes: Uint8Array): boolean {
  return bytes.byteLength >= 5
    && bytes[0] === 0x25
    && bytes[1] === 0x50
    && bytes[2] === 0x44
    && bytes[3] === 0x46
    && bytes[4] === 0x2d;
}

export function isDocxObjectPath(path: string): boolean {
  return /\.docx$/i.test(path);
}

/**
 * Converts a DOCX to PDF with an explicitly configured, operator-installed
 * `docxide-pdf` binary. No engine is auto-detected and no shell is involved.
 */
export class DocumentPreviewConverter {
  readonly enabled: boolean;
  private readonly binary: string | null;
  private readonly fontDirs: string[];
  private readonly timeoutMs: number;
  private readonly maxInputBytes: number;
  private readonly maxOutputBytes: number;

  constructor(options: DocumentPreviewConverterOptions = {}) {
    this.binary = normalizeBinary(options.binary);
    this.fontDirs = normalizeFontDirs(options.fontDirs?.join(":"));
    this.timeoutMs = positiveInteger(options.timeoutMs, DEFAULT_TIMEOUT_MS, "Document preview timeout");
    this.maxInputBytes = positiveInteger(options.maxInputBytes, MAX_INPUT_BYTES, "Document preview input limit");
    this.maxOutputBytes = positiveInteger(options.maxOutputBytes, MAX_OUTPUT_BYTES, "Document preview output limit");
    this.enabled = this.binary !== null;
  }

  async convertDocx(bytes: Uint8Array, signal?: AbortSignal): Promise<DocumentPreviewConversion> {
    if (!this.binary) {
      throw new AppError("Document preview engine is not configured", 501, "DOCUMENT_PREVIEW_UNAVAILABLE");
    }
    if (bytes.byteLength === 0) {
      throw new AppError("Document is empty", 400, "DOCUMENT_PREVIEW_INPUT_INVALID");
    }
    if (bytes.byteLength > this.maxInputBytes) {
      throw new AppError("Document exceeds the preview size limit", 413, "DOCUMENT_PREVIEW_INPUT_TOO_LARGE");
    }
    signal?.throwIfAborted();

    const workDir = await mkdtemp(join(tmpdir(), "supacloud-docx-preview-"));
    try {
      const inputPath = join(workDir, "input.docx");
      const outputPath = join(workDir, "output.pdf");
      await writeFile(inputPath, bytes);

      const args = [
        ...this.fontDirs.flatMap((directory) => ["--fonts", directory]),
        "--fast-compression",
        inputPath,
        outputPath,
      ];
      const proc = Bun.spawn([this.binary, ...args], {
        stdin: "ignore",
        stdout: "ignore",
        stderr: "pipe",
      });
      const stderr = new Response(proc.stderr).text();
      const timer = setTimeout(() => {
        try {
          proc.kill();
        } catch {
          // The process already exited.
        }
      }, this.timeoutMs);
      const abort = () => {
        try {
          proc.kill();
        } catch {
          // The process already exited.
        }
      };
      signal?.addEventListener("abort", abort, { once: true });

      try {
        const exitCode = await proc.exited;
        signal?.throwIfAborted();
        if (exitCode !== 0) {
          throw new AppError(
            "Document preview conversion failed",
            422,
            "DOCUMENT_PREVIEW_FAILED",
          );
        }
      } finally {
        clearTimeout(timer);
        signal?.removeEventListener("abort", abort);
        void stderr.catch(() => undefined);
      }

      const output = await stat(outputPath).catch(() => null);
      if (!output) {
        throw new AppError("Document preview produced no output", 502, "DOCUMENT_PREVIEW_OUTPUT_INVALID");
      }
      if (output.size > this.maxOutputBytes) {
        throw new AppError("Document preview output exceeded the size limit", 413, "DOCUMENT_PREVIEW_OUTPUT_TOO_LARGE");
      }
      const pdf = new Uint8Array(await readFile(outputPath));
      if (!isPdfBytes(pdf)) {
        throw new AppError("Document preview produced an invalid PDF", 502, "DOCUMENT_PREVIEW_OUTPUT_INVALID");
      }
      return { bytes: pdf, engine: DOCUMENT_PREVIEW_ENGINE };
    } finally {
      await rm(workDir, { recursive: true, force: true }).catch(() => undefined);
    }
  }
}

export function createDocumentPreviewConverterFromEnvironment(
  environment: Record<string, string | undefined>,
): DocumentPreviewConverter {
  return new DocumentPreviewConverter({
    binary: environment["SUPACLOUD_DOCUMENT_PREVIEW_BIN"],
    fontDirs: normalizeFontDirs(environment["SUPACLOUD_DOCUMENT_PREVIEW_FONT_DIRS"]),
  });
}

let defaultConverter: DocumentPreviewConverter | null = null;

export function getDocumentPreviewConverter(): DocumentPreviewConverter {
  defaultConverter ??= createDocumentPreviewConverterFromEnvironment(process.env);
  return defaultConverter;
}

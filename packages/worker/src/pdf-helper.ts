import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, extname, join } from "node:path";

const MAX_INPUT_BYTES = 500 * 1024 * 1024;
const MAX_OUTPUT_BYTES = 500 * 1024 * 1024;
const MAX_EXTRACT_STDOUT_BYTES = 16 * 1024 * 1024;
const MAX_EXTRACT_CHARS = 20_000_000;
const DEFAULT_TIMEOUT_MS = 120_000;
const PDF_MAGIC = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d]);
const PNG_MAGIC = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const PAGE_RANGE_REGEX = /^[1-9][0-9]*(?:-[1-9][0-9]*)?(?:,[1-9][0-9]*(?:-[1-9][0-9]*)?)*$/;

export type PdfHelperErrorCode =
  | "PDF_HELPER_DISABLED"
  | "PDF_HELPER_CONFIG_INVALID"
  | "PDF_HELPER_FORBIDDEN"
  | "PDF_HELPER_INPUT_INVALID"
  | "PDF_HELPER_SPEC_INVALID"
  | "PDF_HELPER_UNSUPPORTED_FORMAT"
  | "PDF_HELPER_CHECKSUM_MISMATCH"
  | "PDF_HELPER_INPUT_TOO_LARGE"
  | "PDF_HELPER_OUTPUT_TOO_LARGE"
  | "PDF_HELPER_BUSY"
  | "PDF_HELPER_TIMEOUT"
  | "PDF_HELPER_CANCELLED"
  | "PDF_HELPER_ENGINE_UNAVAILABLE"
  | "PDF_HELPER_FAILED"
  | "PDF_HELPER_OUTPUT_INVALID";

export class PdfHelperError extends Error {
  constructor(readonly code: PdfHelperErrorCode, readonly retryable = false) {
    super(code);
    this.name = "PdfHelperError";
  }
}

export interface PdfArtifactInput {
  readonly projectRef: string;
  readonly renderProfile: string;
  readonly filename: string;
  readonly mimeType: string;
  readonly sha256: string;
  readonly bytes: Uint8Array;
}

export interface PdfInfoResult {
  readonly pageCount: number;
  readonly version: string;
  readonly encrypted: boolean;
  readonly hasXmpMetadata: boolean;
  readonly infoKeys: readonly string[];
  readonly sha256: string;
  readonly engine: "pdf-helper";
}

export interface PdfMergeInput {
  readonly projectRef: string;
  readonly renderProfile: string;
  readonly outputFilename: string;
  readonly inputs: readonly PdfArtifactInput[];
}

export interface PdfMergeResult {
  readonly projectRef: string;
  readonly renderProfile: string;
  readonly filename: string;
  readonly mimeType: "application/pdf";
  readonly bytes: Uint8Array;
  readonly sourceSha256s: readonly string[];
  readonly sha256: string;
  readonly inputCount: number;
  readonly pageCount: number;
  readonly engine: "pdf-helper";
}

export interface PdfSplitInput extends PdfArtifactInput {
  readonly pages: string;
  readonly outputFilename?: string;
}

export interface PdfSplitResult {
  readonly projectRef: string;
  readonly renderProfile: string;
  readonly filename: string;
  readonly mimeType: "application/pdf";
  readonly bytes: Uint8Array;
  readonly sourceSha256: string;
  readonly sha256: string;
  readonly sourcePageCount: number;
  readonly pageCount: number;
  readonly pages: readonly number[];
  readonly engine: "pdf-helper";
}

export interface PdfWatermarkInput extends PdfArtifactInput {
  readonly text: string;
  readonly opacity?: number;
  readonly angle?: number;
  readonly fontSize?: number;
  readonly tile?: boolean;
  readonly fontPath?: string;
}

export interface PdfWatermarkResult {
  readonly projectRef: string;
  readonly renderProfile: string;
  readonly filename: string;
  readonly mimeType: "application/pdf";
  readonly bytes: Uint8Array;
  readonly sourceSha256: string;
  readonly sha256: string;
  readonly pageCount: number;
  readonly mode: "vector-ascii" | "font-overlay";
  readonly tiled: boolean;
  readonly engine: "pdf-helper";
}

export interface PdfScrubInput extends PdfArtifactInput {
  readonly removeAnnotations?: boolean;
}

export interface PdfScrubReport {
  readonly pageCount: number;
  readonly infoKeysRemoved: readonly string[];
  readonly xmpRemoved: boolean;
  readonly annotationsRemoved: number;
}

export interface PdfScrubResult {
  readonly projectRef: string;
  readonly renderProfile: string;
  readonly filename: string;
  readonly mimeType: "application/pdf";
  readonly bytes: Uint8Array;
  readonly sourceSha256: string;
  readonly sha256: string;
  readonly report: PdfScrubReport;
  readonly engine: "pdf-helper";
}

export interface PdfExtractInput extends PdfArtifactInput {
  readonly pages?: string;
  readonly maxChars?: number;
}

export interface PdfExtractedPage {
  readonly page: number;
  readonly text: string;
}

export interface PdfExtractResult {
  readonly pageCount: number;
  readonly truncated: boolean;
  readonly pages: readonly PdfExtractedPage[];
  readonly text: string;
  readonly sha256: string;
  readonly engine: "pdf-helper";
}

export interface PdfThumbnailInput extends PdfArtifactInput {
  readonly page?: number;
  readonly dpi?: number;
  readonly maxWidth?: number;
}

export interface PdfThumbnailResult {
  readonly projectRef: string;
  readonly renderProfile: string;
  readonly filename: string;
  readonly mimeType: "image/png";
  readonly bytes: Uint8Array;
  readonly sourceSha256: string;
  readonly sha256: string;
  readonly page: number;
  readonly width: number;
  readonly height: number;
  readonly renderEngine: "hayro" | "pdfium";
  readonly engine: "pdf-helper";
}

export type PdfHelperCommandRunner = (
  args: readonly string[],
  maxStdoutBytes: number,
  signal: AbortSignal,
) => Promise<string>;

export interface PdfHelper {
  readonly enabled: boolean;
  readonly maxInputBytes?: number;
  readonly maxOutputBytes?: number;
  info(input: PdfArtifactInput, signal?: AbortSignal): Promise<PdfInfoResult>;
  merge(input: PdfMergeInput, signal?: AbortSignal): Promise<PdfMergeResult>;
  split(input: PdfSplitInput, signal?: AbortSignal): Promise<PdfSplitResult>;
  watermark(input: PdfWatermarkInput, signal?: AbortSignal): Promise<PdfWatermarkResult>;
  scrub(input: PdfScrubInput, signal?: AbortSignal): Promise<PdfScrubResult>;
  extract(input: PdfExtractInput, signal?: AbortSignal): Promise<PdfExtractResult>;
  thumbnail(input: PdfThumbnailInput, signal?: AbortSignal): Promise<PdfThumbnailResult>;
}

export interface PdfHelperOptions {
  readonly enabled?: boolean;
  readonly projectRef?: string;
  readonly renderProfile?: string;
  readonly executable?: string;
  readonly tempRoot?: string;
  readonly maxInputBytes?: number;
  readonly maxOutputBytes?: number;
  readonly timeoutMs?: number;
  readonly maxConcurrent?: number;
  readonly runner?: PdfHelperCommandRunner;
}

function configError(): never {
  throw new PdfHelperError("PDF_HELPER_CONFIG_INVALID");
}

function specError(): never {
  throw new PdfHelperError("PDF_HELPER_SPEC_INVALID");
}

function integer(value: number | undefined, fallback: number, max: number): number {
  const result = value ?? fallback;
  if (!Number.isSafeInteger(result) || result < 1 || result > max) configError();
  return result;
}

function validIdentity(value: string | undefined, pattern: RegExp): value is string {
  return typeof value === "string" && pattern.test(value);
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value) as object | null;
  return proto === Object.prototype || proto === null;
}

function startsWith(bytes: Uint8Array, magic: Uint8Array): boolean {
  if (bytes.byteLength < magic.byteLength) return false;
  return magic.every((value, index) => bytes[index] === value);
}

function validateFilename(filename: string, expectedExt?: string): string {
  if (typeof filename !== "string" || filename.trim() !== filename
    || filename.length === 0 || filename.length > 200
    || /[\u0000-\u001f\u007f/\\]/.test(filename)) {
    throw new PdfHelperError("PDF_HELPER_INPUT_INVALID");
  }
  if (expectedExt && extname(filename).slice(1).toLowerCase() !== expectedExt) {
    throw new PdfHelperError("PDF_HELPER_UNSUPPORTED_FORMAT");
  }
  return filename;
}

function abortError(signal: AbortSignal): PdfHelperError {
  return signal.reason instanceof PdfHelperError
    ? signal.reason
    : new PdfHelperError("PDF_HELPER_CANCELLED");
}

function checkAbort(signal: AbortSignal): void {
  if (signal.aborted) throw abortError(signal);
}

function abortable<T>(pending: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const abort = () => {
      signal.removeEventListener("abort", abort);
      reject(abortError(signal));
    };
    signal.addEventListener("abort", abort, { once: true });
    pending.then(
      value => { signal.removeEventListener("abort", abort); resolve(value); },
      error => { signal.removeEventListener("abort", abort); reject(error); },
    );
    if (signal.aborted) abort();
  });
}

async function readBoundedStdout(
  stream: ReadableStream<Uint8Array>,
  maxBytes: number,
  signal: AbortSignal,
): Promise<string> {
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      checkAbort(signal);
      const part = await reader.read();
      if (part.done) break;
      total += part.value.byteLength;
      if (total > maxBytes) {
        throw new PdfHelperError("PDF_HELPER_OUTPUT_INVALID", true);
      }
      chunks.push(part.value);
    }
  } finally {
    reader.releaseLock();
  }
  const combined = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(combined);
}

async function defaultCommandRunner(
  executable: string,
  args: readonly string[],
  maxStdoutBytes: number,
  signal: AbortSignal,
): Promise<string> {
  if (typeof Bun === "undefined") {
    throw new PdfHelperError("PDF_HELPER_ENGINE_UNAVAILABLE", true);
  }
  const child = Bun.spawn({
    cmd: [executable, ...args],
    stdin: "ignore",
    stdout: "pipe",
    stderr: "ignore",
  });
  const abort = () => child.kill();
  if (signal.aborted) {
    child.kill();
    throw abortError(signal);
  }
  signal.addEventListener("abort", abort, { once: true });
  try {
    const [exitCode, stdout] = await Promise.all([
      child.exited,
      readBoundedStdout(child.stdout, maxStdoutBytes, signal),
    ]);
    checkAbort(signal);
    if (exitCode !== 0) {
      throw new PdfHelperError("PDF_HELPER_FAILED", true);
    }
    return stdout;
  } catch (error) {
    if (signal.aborted) throw abortError(signal);
    if (error instanceof PdfHelperError) throw error;
    throw new PdfHelperError("PDF_HELPER_ENGINE_UNAVAILABLE", true);
  } finally {
    signal.removeEventListener("abort", abort);
  }
}

async function runDeadline<T>(
  operation: (signal: AbortSignal) => Promise<T>,
  timeoutMs: number,
  callerSignal?: AbortSignal,
): Promise<T> {
  const controller = new AbortController();
  const cancel = () => controller.abort(new PdfHelperError("PDF_HELPER_CANCELLED"));
  if (callerSignal?.aborted) {
    controller.abort(abortError(callerSignal));
  } else {
    callerSignal?.addEventListener("abort", cancel, { once: true });
  }
  const timer = setTimeout(
    () => controller.abort(new PdfHelperError("PDF_HELPER_TIMEOUT", true)),
    timeoutMs,
  );
  const pending = Promise.resolve().then(() => operation(controller.signal));
  try {
    const result = await abortable(pending, controller.signal);
    checkAbort(controller.signal);
    return result;
  } catch (error) {
    if (controller.signal.aborted) throw abortError(controller.signal);
    if (error instanceof PdfHelperError) throw error;
    throw new PdfHelperError("PDF_HELPER_FAILED", true);
  } finally {
    clearTimeout(timer);
    callerSignal?.removeEventListener("abort", cancel);
  }
}

function parseJsonRecord(stdout: string): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    throw new PdfHelperError("PDF_HELPER_OUTPUT_INVALID", true);
  }
  if (!isPlainRecord(parsed)) {
    throw new PdfHelperError("PDF_HELPER_OUTPUT_INVALID", true);
  }
  return parsed;
}

function disabledPdfHelper(): PdfHelper {
  const fail = async (): Promise<never> => {
    throw new PdfHelperError("PDF_HELPER_DISABLED");
  };
  return Object.freeze({
    enabled: false,
    info: fail,
    merge: fail,
    split: fail,
    watermark: fail,
    scrub: fail,
    extract: fail,
    thumbnail: fail,
  });
}

/** Default-off, project-bound worker adapter for `supacloud-pdf-helper`. */
export function createPdfHelper(options: PdfHelperOptions = {}): PdfHelper {
  if (options.enabled !== undefined && typeof options.enabled !== "boolean") configError();
  if (options.enabled !== true) return disabledPdfHelper();
  if (!validIdentity(options.projectRef, /^[a-z0-9][a-z0-9-]{0,99}$/)
    || !validIdentity(options.renderProfile, /^[A-Za-z0-9][A-Za-z0-9._-]{0,119}$/)) {
    configError();
  }
  if (options.runner === undefined
    && (typeof options.executable !== "string" || options.executable.trim() !== options.executable
      || options.executable.length === 0 || options.executable.length > 4096)) {
    configError();
  }
  if (options.tempRoot !== undefined
    && (typeof options.tempRoot !== "string" || options.tempRoot.length === 0 || !options.tempRoot.startsWith("/"))) {
    configError();
  }

  const maxInputBytes = integer(options.maxInputBytes, MAX_INPUT_BYTES, MAX_INPUT_BYTES);
  const maxOutputBytes = integer(options.maxOutputBytes, MAX_OUTPUT_BYTES, MAX_OUTPUT_BYTES);
  const timeoutMs = integer(options.timeoutMs, DEFAULT_TIMEOUT_MS, DEFAULT_TIMEOUT_MS);
  const maxConcurrent = integer(options.maxConcurrent, 1, 4);
  const projectRef = options.projectRef;
  const renderProfile = options.renderProfile;

  const runner: PdfHelperCommandRunner = options.runner ?? ((args, maxStdoutBytes, signal) => {
    if (typeof options.executable !== "string" || options.executable.length === 0) {
      throw new PdfHelperError("PDF_HELPER_ENGINE_UNAVAILABLE", true);
    }
    return defaultCommandRunner(options.executable, args, maxStdoutBytes, signal);
  });
  if (typeof runner !== "function") configError();

  let active = 0;

  function verifyPdfInput(input: PdfArtifactInput, callerSignal?: AbortSignal): Uint8Array {
    if (!input || input.projectRef !== projectRef || input.renderProfile !== renderProfile) {
      throw new PdfHelperError("PDF_HELPER_FORBIDDEN");
    }
    if (callerSignal) checkAbort(callerSignal);
    validateFilename(input.filename, "pdf");
    if (input.mimeType !== "application/pdf") {
      throw new PdfHelperError("PDF_HELPER_UNSUPPORTED_FORMAT");
    }
    if (!(input.bytes instanceof Uint8Array) || input.bytes.byteLength < PDF_MAGIC.byteLength
      || typeof input.sha256 !== "string" || !/^[0-9a-f]{64}$/.test(input.sha256)) {
      throw new PdfHelperError("PDF_HELPER_INPUT_INVALID");
    }
    if (input.bytes.byteLength > maxInputBytes) {
      throw new PdfHelperError("PDF_HELPER_INPUT_TOO_LARGE");
    }
    const bytes = new Uint8Array(input.bytes);
    if (!startsWith(bytes, PDF_MAGIC)) {
      throw new PdfHelperError("PDF_HELPER_INPUT_INVALID");
    }
    if (createHash("sha256").update(bytes).digest("hex") !== input.sha256) {
      throw new PdfHelperError("PDF_HELPER_CHECKSUM_MISMATCH");
    }
    return bytes;
  }

  async function readVerifiedOutput(outputPath: string, magic: Uint8Array): Promise<Uint8Array> {
    const info = await stat(outputPath).catch(() => null);
    if (!info?.isFile()) throw new PdfHelperError("PDF_HELPER_OUTPUT_INVALID");
    if (info.size > maxOutputBytes) throw new PdfHelperError("PDF_HELPER_OUTPUT_TOO_LARGE");
    const output = new Uint8Array(await readFile(outputPath));
    if (output.byteLength === 0 || output.byteLength > maxOutputBytes || !startsWith(output, magic)) {
      throw new PdfHelperError("PDF_HELPER_OUTPUT_INVALID");
    }
    return output;
  }

  async function withSlot<T>(prefix: string, fn: (directory: string) => Promise<T>): Promise<T> {
    if (active >= maxConcurrent) throw new PdfHelperError("PDF_HELPER_BUSY", true);
    active++;
    let directory: string | undefined;
    try {
      directory = await mkdtemp(join(options.tempRoot ?? tmpdir(), prefix));
      return await fn(directory);
    } catch (error) {
      if (error instanceof PdfHelperError) throw error;
      throw new PdfHelperError("PDF_HELPER_FAILED", true);
    } finally {
      if (directory) await rm(directory, { recursive: true, force: true }).catch(() => {});
      active--;
    }
  }

  return Object.freeze({
    enabled: true,
    maxInputBytes,
    maxOutputBytes,

    async info(input: PdfArtifactInput, callerSignal?: AbortSignal): Promise<PdfInfoResult> {
      const bytes = verifyPdfInput(input, callerSignal);
      return withSlot("supacloud-pdf-info-", async directory => {
        if (callerSignal) checkAbort(callerSignal);
        const inputPath = join(directory, "input.pdf");
        await writeFile(inputPath, bytes, { mode: 0o600 });
        const stdout = await runDeadline(
          signal => runner(["info", "--input", inputPath], 256 * 1024, signal),
          timeoutMs,
          callerSignal,
        );
        const parsed = parseJsonRecord(stdout);
        if (typeof parsed["pageCount"] !== "number"
          || typeof parsed["version"] !== "string"
          || typeof parsed["encrypted"] !== "boolean"
          || typeof parsed["hasXmpMetadata"] !== "boolean"
          || !Array.isArray(parsed["infoKeys"])) {
          throw new PdfHelperError("PDF_HELPER_OUTPUT_INVALID", true);
        }
        const infoKeys = parsed["infoKeys"].map(item => {
          if (typeof item !== "string") throw new PdfHelperError("PDF_HELPER_OUTPUT_INVALID", true);
          return item;
        });
        return {
          pageCount: parsed["pageCount"],
          version: parsed["version"],
          encrypted: parsed["encrypted"],
          hasXmpMetadata: parsed["hasXmpMetadata"],
          infoKeys,
          sha256: input.sha256,
          engine: "pdf-helper",
        };
      });
    },

    async merge(input: PdfMergeInput, callerSignal?: AbortSignal): Promise<PdfMergeResult> {
      if (!input || input.projectRef !== projectRef || input.renderProfile !== renderProfile) {
        throw new PdfHelperError("PDF_HELPER_FORBIDDEN");
      }
      if (callerSignal) checkAbort(callerSignal);
      validateFilename(input.outputFilename, "pdf");
      if (!Array.isArray(input.inputs) || input.inputs.length < 2) specError();

      let totalBytes = 0;
      const verifiedInputs = input.inputs.map(item => {
        const bytes = verifyPdfInput(item, callerSignal);
        totalBytes += bytes.byteLength;
        return { bytes, sha256: item.sha256 };
      });
      if (totalBytes > maxInputBytes) {
        throw new PdfHelperError("PDF_HELPER_INPUT_TOO_LARGE");
      }

      return withSlot("supacloud-pdf-merge-", async directory => {
        if (callerSignal) checkAbort(callerSignal);
        const args: string[] = ["merge"];
        for (let i = 0; i < verifiedInputs.length; i++) {
          const path = join(directory, `part-${i}.pdf`);
          await writeFile(path, verifiedInputs[i]!.bytes, { mode: 0o600 });
          args.push("--input", path);
        }
        const outputPath = join(directory, "merged.pdf");
        args.push("--output", outputPath);

        const stdout = await runDeadline(
          signal => runner(args, 256 * 1024, signal),
          timeoutMs,
          callerSignal,
        );
        const parsed = parseJsonRecord(stdout);
        if (typeof parsed["inputCount"] !== "number" || typeof parsed["pageCount"] !== "number") {
          throw new PdfHelperError("PDF_HELPER_OUTPUT_INVALID", true);
        }
        const output = await readVerifiedOutput(outputPath, PDF_MAGIC);
        return {
          projectRef,
          renderProfile,
          filename: input.outputFilename,
          mimeType: "application/pdf",
          bytes: output,
          sourceSha256s: verifiedInputs.map(v => v.sha256),
          sha256: createHash("sha256").update(output).digest("hex"),
          inputCount: parsed["inputCount"],
          pageCount: parsed["pageCount"],
          engine: "pdf-helper",
        };
      });
    },

    async split(input: PdfSplitInput, callerSignal?: AbortSignal): Promise<PdfSplitResult> {
      const bytes = verifyPdfInput(input, callerSignal);
      if (typeof input.pages !== "string" || !PAGE_RANGE_REGEX.test(input.pages.trim())) specError();
      const outputName = input.outputFilename ? validateFilename(input.outputFilename, "pdf") : undefined;

      return withSlot("supacloud-pdf-split-", async directory => {
        if (callerSignal) checkAbort(callerSignal);
        const inputPath = join(directory, "input.pdf");
        const outputPath = join(directory, "split.pdf");
        await writeFile(inputPath, bytes, { mode: 0o600 });
        const stdout = await runDeadline(
          signal => runner(["split", "--input", inputPath, "--pages", input.pages.trim(), "--output", outputPath], 256 * 1024, signal),
          timeoutMs,
          callerSignal,
        );
        const parsed = parseJsonRecord(stdout);
        if (typeof parsed["sourcePageCount"] !== "number"
          || typeof parsed["pageCount"] !== "number"
          || !Array.isArray(parsed["pages"])) {
          throw new PdfHelperError("PDF_HELPER_OUTPUT_INVALID", true);
        }
        const pages = parsed["pages"].map(p => {
          if (typeof p !== "number") throw new PdfHelperError("PDF_HELPER_OUTPUT_INVALID", true);
          return p;
        });
        const output = await readVerifiedOutput(outputPath, PDF_MAGIC);
        const base = basename(input.filename, extname(input.filename));
        return {
          projectRef,
          renderProfile,
          filename: outputName ?? `${base}.split.pdf`,
          mimeType: "application/pdf",
          bytes: output,
          sourceSha256: input.sha256,
          sha256: createHash("sha256").update(output).digest("hex"),
          sourcePageCount: parsed["sourcePageCount"],
          pageCount: parsed["pageCount"],
          pages,
          engine: "pdf-helper",
        };
      });
    },

    async watermark(input: PdfWatermarkInput, callerSignal?: AbortSignal): Promise<PdfWatermarkResult> {
      const bytes = verifyPdfInput(input, callerSignal);
      if (typeof input.text !== "string" || input.text.trim().length === 0 || input.text.length > 500) specError();
      if (input.opacity !== undefined && (typeof input.opacity !== "number" || !Number.isFinite(input.opacity)
        || input.opacity < 0.01 || input.opacity > 1.0)) specError();
      if (input.angle !== undefined && (typeof input.angle !== "number" || !Number.isFinite(input.angle)
        || input.angle < -180 || input.angle > 180)) specError();
      if (input.fontSize !== undefined && (typeof input.fontSize !== "number" || !Number.isFinite(input.fontSize)
        || input.fontSize < 6 || input.fontSize > 200)) specError();
      if (input.tile !== undefined && typeof input.tile !== "boolean") specError();
      if (input.fontPath !== undefined
        && (typeof input.fontPath !== "string" || !input.fontPath.startsWith("/") || input.fontPath.length > 4096)) {
        specError();
      }
      if (input.fontPath === undefined && !/^[\x00-\x7f]+$/.test(input.text)) {
        specError();
      }

      return withSlot("supacloud-pdf-wm-", async directory => {
        if (callerSignal) checkAbort(callerSignal);
        const inputPath = join(directory, "input.pdf");
        const outputPath = join(directory, "watermarked.pdf");
        await writeFile(inputPath, bytes, { mode: 0o600 });
        const args: string[] = [
          "watermark",
          "--input", inputPath,
          "--output", outputPath,
          "--text", input.text,
        ];
        if (input.opacity !== undefined) args.push("--opacity", String(input.opacity));
        if (input.angle !== undefined) args.push("--angle", String(input.angle));
        if (input.fontSize !== undefined) args.push("--font-size", String(input.fontSize));
        if (input.tile === true) args.push("--tile");
        if (input.fontPath !== undefined) args.push("--font", input.fontPath);

        const stdout = await runDeadline(
          signal => runner(args, 256 * 1024, signal),
          timeoutMs,
          callerSignal,
        );
        const parsed = parseJsonRecord(stdout);
        const mode = parsed["mode"];
        if (typeof parsed["pageCount"] !== "number"
          || (mode !== "vector-ascii" && mode !== "font-overlay")
          || typeof parsed["tiled"] !== "boolean") {
          throw new PdfHelperError("PDF_HELPER_OUTPUT_INVALID", true);
        }
        const output = await readVerifiedOutput(outputPath, PDF_MAGIC);
        return {
          projectRef,
          renderProfile,
          filename: input.filename,
          mimeType: "application/pdf",
          bytes: output,
          sourceSha256: input.sha256,
          sha256: createHash("sha256").update(output).digest("hex"),
          pageCount: parsed["pageCount"],
          mode,
          tiled: parsed["tiled"],
          engine: "pdf-helper",
        };
      });
    },

    async scrub(input: PdfScrubInput, callerSignal?: AbortSignal): Promise<PdfScrubResult> {
      const bytes = verifyPdfInput(input, callerSignal);
      if (input.removeAnnotations !== undefined && typeof input.removeAnnotations !== "boolean") specError();

      return withSlot("supacloud-pdf-scrub-", async directory => {
        if (callerSignal) checkAbort(callerSignal);
        const inputPath = join(directory, "input.pdf");
        const outputPath = join(directory, "scrubbed.pdf");
        await writeFile(inputPath, bytes, { mode: 0o600 });
        const args = ["scrub", "--input", inputPath, "--output", outputPath];
        if (input.removeAnnotations === true) args.push("--remove-annotations");

        const stdout = await runDeadline(
          signal => runner(args, 256 * 1024, signal),
          timeoutMs,
          callerSignal,
        );
        const parsed = parseJsonRecord(stdout);
        if (typeof parsed["pageCount"] !== "number"
          || !Array.isArray(parsed["infoKeysRemoved"])
          || typeof parsed["xmpRemoved"] !== "boolean"
          || typeof parsed["annotationsRemoved"] !== "number") {
          throw new PdfHelperError("PDF_HELPER_OUTPUT_INVALID", true);
        }
        const infoKeysRemoved = parsed["infoKeysRemoved"].map(item => {
          if (typeof item !== "string") throw new PdfHelperError("PDF_HELPER_OUTPUT_INVALID", true);
          return item;
        });
        const output = await readVerifiedOutput(outputPath, PDF_MAGIC);
        return {
          projectRef,
          renderProfile,
          filename: input.filename,
          mimeType: "application/pdf",
          bytes: output,
          sourceSha256: input.sha256,
          sha256: createHash("sha256").update(output).digest("hex"),
          report: {
            pageCount: parsed["pageCount"],
            infoKeysRemoved,
            xmpRemoved: parsed["xmpRemoved"],
            annotationsRemoved: parsed["annotationsRemoved"],
          },
          engine: "pdf-helper",
        };
      });
    },

    async extract(input: PdfExtractInput, callerSignal?: AbortSignal): Promise<PdfExtractResult> {
      const bytes = verifyPdfInput(input, callerSignal);
      if (input.pages !== undefined && (typeof input.pages !== "string" || !PAGE_RANGE_REGEX.test(input.pages.trim()))) {
        specError();
      }
      if (input.maxChars !== undefined
        && (typeof input.maxChars !== "number" || !Number.isSafeInteger(input.maxChars)
          || input.maxChars < 1 || input.maxChars > MAX_EXTRACT_CHARS)) {
        specError();
      }

      return withSlot("supacloud-pdf-ext-", async directory => {
        if (callerSignal) checkAbort(callerSignal);
        const inputPath = join(directory, "input.pdf");
        await writeFile(inputPath, bytes, { mode: 0o600 });
        const args = ["extract", "--input", inputPath];
        if (input.pages !== undefined) args.push("--pages", input.pages.trim());
        if (input.maxChars !== undefined) args.push("--max-chars", String(input.maxChars));

        const stdout = await runDeadline(
          signal => runner(args, MAX_EXTRACT_STDOUT_BYTES, signal),
          timeoutMs,
          callerSignal,
        );
        const parsed = parseJsonRecord(stdout);
        if (typeof parsed["pageCount"] !== "number"
          || typeof parsed["truncated"] !== "boolean"
          || !Array.isArray(parsed["pages"])
          || typeof parsed["text"] !== "string") {
          throw new PdfHelperError("PDF_HELPER_OUTPUT_INVALID", true);
        }
        const pages: PdfExtractedPage[] = parsed["pages"].map(rawPage => {
          if (!isPlainRecord(rawPage) || typeof rawPage["page"] !== "number" || typeof rawPage["text"] !== "string") {
            throw new PdfHelperError("PDF_HELPER_OUTPUT_INVALID", true);
          }
          return { page: rawPage["page"], text: rawPage["text"] };
        });
        return {
          pageCount: parsed["pageCount"],
          truncated: parsed["truncated"],
          pages,
          text: parsed["text"],
          sha256: input.sha256,
          engine: "pdf-helper",
        };
      });
    },

    async thumbnail(input: PdfThumbnailInput, callerSignal?: AbortSignal): Promise<PdfThumbnailResult> {
      const bytes = verifyPdfInput(input, callerSignal);
      const page = input.page ?? 1;
      const dpi = input.dpi ?? 150;
      const maxWidth = input.maxWidth ?? 800;
      if (!Number.isSafeInteger(page) || page < 1) specError();
      if (!Number.isSafeInteger(dpi) || dpi < 36 || dpi > 600) specError();
      if (!Number.isSafeInteger(maxWidth) || maxWidth < 16 || maxWidth > 4096) specError();

      return withSlot("supacloud-pdf-thumb-", async directory => {
        if (callerSignal) checkAbort(callerSignal);
        const inputPath = join(directory, "input.pdf");
        const outputPath = join(directory, "thumb.png");
        await writeFile(inputPath, bytes, { mode: 0o600 });
        const args = [
          "thumbnail",
          "--input", inputPath,
          "--output", outputPath,
          "--page", String(page),
          "--dpi", String(dpi),
          "--max-width", String(maxWidth),
        ];

        const stdout = await runDeadline(
          signal => runner(args, 256 * 1024, signal),
          timeoutMs,
          callerSignal,
        );
        const parsed = parseJsonRecord(stdout);
        const renderEngine = parsed["engine"];
        if (typeof parsed["page"] !== "number"
          || typeof parsed["width"] !== "number"
          || typeof parsed["height"] !== "number"
          || (renderEngine !== "hayro" && renderEngine !== "pdfium")) {
          throw new PdfHelperError("PDF_HELPER_OUTPUT_INVALID", true);
        }
        const output = await readVerifiedOutput(outputPath, PNG_MAGIC);
        const base = basename(input.filename, extname(input.filename));
        return {
          projectRef,
          renderProfile,
          filename: `${base}-p${parsed["page"]}.png`,
          mimeType: "image/png",
          bytes: output,
          sourceSha256: input.sha256,
          sha256: createHash("sha256").update(output).digest("hex"),
          page: parsed["page"],
          width: parsed["width"],
          height: parsed["height"],
          renderEngine,
          engine: "pdf-helper",
        };
      });
    },
  });
}

export function createPdfHelperFromEnvironment(
  environment: Readonly<Record<string, string | undefined>>,
): PdfHelper {
  const enabled = environment["SUPACLOUD_PDF_HELPER_ENABLED"];
  if (enabled !== undefined && enabled !== "false" && enabled !== "true") configError();
  if (enabled !== "true") return disabledPdfHelper();
  if (environment["SUPACLOUD_PDF_HELPER_ENGINE"] !== "pdf-helper") configError();

  function byteLimit(name: string, fallback: number): number {
    const value = environment[name];
    if (value === undefined) return fallback;
    if (!/^[1-9][0-9]*$/.test(value)) configError();
    return integer(Number(value), fallback, fallback);
  }
  function timeout(name: string, fallback: number): number {
    const value = environment[name];
    if (value === undefined) return fallback;
    if (!/^[1-9][0-9]*$/.test(value)) configError();
    return integer(Number(value), fallback, DEFAULT_TIMEOUT_MS);
  }

  return createPdfHelper({
    enabled: true,
    projectRef: environment["SUPACLOUD_PROJECT_REF"] ?? "",
    renderProfile: environment["SUPACLOUD_PDF_HELPER_RENDER_PROFILE"] ?? "",
    executable: environment["SUPACLOUD_PDF_HELPER_BIN"] ?? "",
    maxInputBytes: byteLimit("SUPACLOUD_PDF_HELPER_MAX_INPUT_BYTES", MAX_INPUT_BYTES),
    maxOutputBytes: byteLimit("SUPACLOUD_PDF_HELPER_MAX_OUTPUT_BYTES", MAX_OUTPUT_BYTES),
    timeoutMs: timeout("SUPACLOUD_PDF_HELPER_TIMEOUT_MS", DEFAULT_TIMEOUT_MS),
    ...(environment["SUPACLOUD_PDF_HELPER_TEMP_ROOT"] === undefined ? {}
      : { tempRoot: environment["SUPACLOUD_PDF_HELPER_TEMP_ROOT"] }),
    ...(environment["SUPACLOUD_PDF_HELPER_MAX_CONCURRENT"] === undefined ? {}
      : {
        maxConcurrent: integer(
          Number(environment["SUPACLOUD_PDF_HELPER_MAX_CONCURRENT"]),
          1,
          4,
        ),
      }),
  });
}

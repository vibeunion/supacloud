import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, extname, join } from "node:path";

const MAX_INPUT_BYTES = 500 * 1024 * 1024;
const MAX_OUTPUT_BYTES = 500 * 1024 * 1024;
const MAX_SPEC_BYTES = 10 * 1024 * 1024;
const MAX_SPEC_WITH_IMAGES_BYTES = 20 * 1024 * 1024;
const MAX_IMAGE_BYTES = 16 * 1024 * 1024;
const MAX_VALIDATE_STDOUT_BYTES = 256 * 1024;
const DEFAULT_TIMEOUT_MS = 120_000;
const OOXML_MAGIC = new Uint8Array([0x50, 0x4b, 0x03, 0x04]);
const PNG_MAGIC = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const JPEG_MAGIC = new Uint8Array([0xff, 0xd8, 0xff]);
const CELL_REF_REGEX = /^[A-Z]{1,3}[1-9][0-9]{0,6}$/;
const NUMBER_REGEX = /^[+-]?(?:[0-9]+(?:\.[0-9]+)?|\.[0-9]+)(?:[eE][+-]?[0-9]+)?$/;
const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);

const FORMATS = {
  docx: {
    mimeType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  },
  xlsx: {
    mimeType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  },
  pptx: {
    mimeType: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  },
} as const;

export type OpenXmlDocumentFormat = keyof typeof FORMATS;

export type OpenXmlTemplateErrorCode =
  | "OPENXML_TEMPLATE_DISABLED"
  | "OPENXML_TEMPLATE_CONFIG_INVALID"
  | "OPENXML_TEMPLATE_FORBIDDEN"
  | "OPENXML_TEMPLATE_INPUT_INVALID"
  | "OPENXML_TEMPLATE_SPEC_INVALID"
  | "OPENXML_TEMPLATE_UNSUPPORTED_FORMAT"
  | "OPENXML_TEMPLATE_CHECKSUM_MISMATCH"
  | "OPENXML_TEMPLATE_INPUT_TOO_LARGE"
  | "OPENXML_TEMPLATE_OUTPUT_TOO_LARGE"
  | "OPENXML_TEMPLATE_BUSY"
  | "OPENXML_TEMPLATE_TIMEOUT"
  | "OPENXML_TEMPLATE_CANCELLED"
  | "OPENXML_TEMPLATE_ENGINE_UNAVAILABLE"
  | "OPENXML_TEMPLATE_FAILED"
  | "OPENXML_TEMPLATE_OUTPUT_INVALID";

export class OpenXmlTemplateError extends Error {
  constructor(readonly code: OpenXmlTemplateErrorCode, readonly retryable = false) {
    super(code);
    this.name = "OpenXmlTemplateError";
  }
}

export interface OpenXmlTableSpec {
  readonly anchor: string;
  readonly rows: readonly Readonly<Record<string, string>>[];
}

export interface OpenXmlCellSpec {
  readonly sheet?: string;
  readonly cell: string;
  readonly value: string;
  readonly type?: "string" | "number" | "boolean";
}

export interface OpenXmlDocxCellSpec {
  readonly tableIndex?: number;
  readonly rowIndex: number;
  readonly cellIndex: number;
  readonly value: string;
  readonly mode?: "replace" | "append";
}

export interface OpenXmlImageSpec {
  readonly target: "docx-anchor" | "docx-cell" | "xlsx-cell";
  readonly dataBase64: string;
  readonly mimeType: "image/png" | "image/jpeg";
  readonly widthPx: number;
  readonly heightPx: number;
  readonly altText?: string;
  readonly anchor?: string;
  readonly tableIndex?: number;
  readonly rowIndex?: number;
  readonly cellIndex?: number;
  readonly sheet?: string;
  readonly cell?: string;
  readonly toCell?: string;
}

export interface OpenXmlTemplateSpec {
  readonly textReplacements?: Readonly<Record<string, string>>;
  readonly tables?: readonly OpenXmlTableSpec[];
  readonly cells?: readonly OpenXmlCellSpec[];
  readonly docxCells?: readonly OpenXmlDocxCellSpec[];
  readonly images?: readonly OpenXmlImageSpec[];
}

export interface OpenXmlTemplateInput {
  readonly projectRef: string;
  readonly renderProfile: string;
  readonly filename: string;
  readonly mimeType: string;
  readonly sha256: string;
  readonly bytes: Uint8Array;
  readonly spec: OpenXmlTemplateSpec;
}

export interface OpenXmlTemplateResult {
  readonly projectRef: string;
  readonly renderProfile: string;
  readonly filename: string;
  readonly mimeType: string;
  readonly bytes: Uint8Array;
  readonly sourceSha256: string;
  readonly sha256: string;
  readonly engine: "openxml-sdk";
  readonly format: OpenXmlDocumentFormat;
}

export interface OpenXmlValidateInput {
  readonly projectRef: string;
  readonly renderProfile: string;
  readonly filename: string;
  readonly mimeType: string;
  readonly sha256: string;
  readonly bytes: Uint8Array;
}

export interface OpenXmlValidateError {
  readonly path: string;
  readonly part: string;
  readonly description: string;
  readonly id: string;
}

export interface OpenXmlValidateResult {
  readonly valid: boolean;
  readonly format: OpenXmlDocumentFormat;
  readonly errorCount: number;
  readonly errors: readonly OpenXmlValidateError[];
  readonly sha256: string;
  readonly engine: "openxml-sdk";
}

export type OpenXmlTemplateRunner = (
  inputPath: string,
  specPath: string,
  outputPath: string,
  signal: AbortSignal,
) => Promise<void>;

export type OpenXmlValidateRunner = (
  inputPath: string,
  signal: AbortSignal,
) => Promise<{
  readonly valid: boolean;
  readonly format: string;
  readonly errorCount: number;
  readonly errors: readonly OpenXmlValidateError[];
}>;

export interface OpenXmlTemplateProcessor {
  readonly enabled: boolean;
  readonly maxInputBytes?: number;
  readonly maxOutputBytes?: number;
  process(input: OpenXmlTemplateInput, signal?: AbortSignal): Promise<OpenXmlTemplateResult>;
  validate(input: OpenXmlValidateInput, signal?: AbortSignal): Promise<OpenXmlValidateResult>;
}

export interface OpenXmlTemplateProcessorOptions {
  readonly enabled?: boolean;
  readonly projectRef?: string;
  readonly renderProfile?: string;
  readonly executable?: string;
  readonly tempRoot?: string;
  readonly maxInputBytes?: number;
  readonly maxOutputBytes?: number;
  readonly timeoutMs?: number;
  readonly maxConcurrent?: number;
  readonly runner?: OpenXmlTemplateRunner;
  readonly validateRunner?: OpenXmlValidateRunner;
}

function configError(): never {
  throw new OpenXmlTemplateError("OPENXML_TEMPLATE_CONFIG_INVALID");
}

function specError(): never {
  throw new OpenXmlTemplateError("OPENXML_TEMPLATE_SPEC_INVALID");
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

function assertAllowedKeys(obj: Record<string, unknown>, allowed: ReadonlySet<string>): void {
  for (const key of Object.getOwnPropertyNames(obj)) {
    if (FORBIDDEN_KEYS.has(key) || !allowed.has(key)) specError();
  }
}

function normalizeStringMap(value: unknown): Record<string, string> {
  if (!isPlainRecord(value)) specError();
  const normalized: Record<string, string> = {};
  for (const key of Object.getOwnPropertyNames(value)) {
    if (FORBIDDEN_KEYS.has(key) || key.length === 0) specError();
    const entry = value[key];
    if (typeof entry !== "string") specError();
    normalized[key] = entry;
  }
  return normalized;
}

function startsWith(bytes: Uint8Array, magic: Uint8Array): boolean {
  if (bytes.byteLength < magic.byteLength) return false;
  return magic.every((value, index) => bytes[index] === value);
}

function decodeBase64AndCheckImage(dataBase64: string, mimeType: "image/png" | "image/jpeg"): void {
  const trimmed = dataBase64.trim();
  if (trimmed.length === 0 || trimmed !== dataBase64 || !/^[A-Za-z0-9+/]+={0,2}$/.test(trimmed) || trimmed.length % 4 !== 0) {
    specError();
  }
  const decoded = Uint8Array.from(Buffer.from(trimmed, "base64"));
  if (decoded.byteLength === 0 || decoded.byteLength > MAX_IMAGE_BYTES) {
    specError();
  }
  if (mimeType === "image/png" && !startsWith(decoded, PNG_MAGIC)) specError();
  if (mimeType === "image/jpeg" && !startsWith(decoded, JPEG_MAGIC)) specError();
}

function isNonNegativeInt(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function validateAndSerializeSpec(spec: unknown): Uint8Array {
  if (!isPlainRecord(spec)) specError();
  assertAllowedKeys(spec, new Set(["textReplacements", "tables", "cells", "docxCells", "images"]));

  const normalized: {
    textReplacements?: Record<string, string>;
    tables?: { anchor: string; rows: Record<string, string>[] }[];
    cells?: { sheet?: string; cell: string; value: string; type?: "string" | "number" | "boolean" }[];
    docxCells?: {
      tableIndex?: number;
      rowIndex: number;
      cellIndex: number;
      value: string;
      mode?: "replace" | "append";
    }[];
    images?: OpenXmlImageSpec[];
  } = {};

  if (spec["textReplacements"] !== undefined) {
    normalized.textReplacements = normalizeStringMap(spec["textReplacements"]);
  }

  if (spec["tables"] !== undefined) {
    const rawTables = spec["tables"];
    if (!Array.isArray(rawTables)) specError();
    const tables: { anchor: string; rows: Record<string, string>[] }[] = [];
    for (const rawTable of rawTables) {
      if (!isPlainRecord(rawTable)) specError();
      assertAllowedKeys(rawTable, new Set(["anchor", "rows"]));
      const anchor = rawTable["anchor"];
      const rawRows = rawTable["rows"];
      if (typeof anchor !== "string" || anchor.length === 0 || !Array.isArray(rawRows)) specError();
      const rows = rawRows.map(row => normalizeStringMap(row));
      tables.push({ anchor, rows });
    }
    normalized.tables = tables;
  }

  if (spec["cells"] !== undefined) {
    const rawCells = spec["cells"];
    if (!Array.isArray(rawCells)) specError();
    const cells: {
      sheet?: string;
      cell: string;
      value: string;
      type?: "string" | "number" | "boolean";
    }[] = [];
    for (const rawCell of rawCells) {
      if (!isPlainRecord(rawCell)) specError();
      assertAllowedKeys(rawCell, new Set(["sheet", "cell", "value", "type"]));
      const cell = rawCell["cell"];
      const value = rawCell["value"];
      const sheet = rawCell["sheet"];
      const type = rawCell["type"];
      if (typeof cell !== "string" || !CELL_REF_REGEX.test(cell) || typeof value !== "string") {
        specError();
      }
      if (sheet !== undefined && (typeof sheet !== "string" || sheet.length === 0 || sheet.length > 200)) {
        specError();
      }
      if (type !== undefined && type !== "string" && type !== "number" && type !== "boolean") {
        specError();
      }
      if (type === "number" && !NUMBER_REGEX.test(value)) specError();
      if (type === "boolean" && value !== "true" && value !== "false" && value !== "1" && value !== "0") {
        specError();
      }
      cells.push({
        ...(sheet === undefined ? {} : { sheet }),
        cell,
        value,
        ...(type === undefined ? {} : { type }),
      });
    }
    normalized.cells = cells;
  }

  if (spec["docxCells"] !== undefined) {
    const rawDocxCells = spec["docxCells"];
    if (!Array.isArray(rawDocxCells)) specError();
    const docxCells: NonNullable<typeof normalized.docxCells> = [];
    for (const rawCell of rawDocxCells) {
      if (!isPlainRecord(rawCell)) specError();
      assertAllowedKeys(rawCell, new Set(["tableIndex", "rowIndex", "cellIndex", "value", "mode"]));
      const tableIndex = rawCell["tableIndex"];
      const rowIndex = rawCell["rowIndex"];
      const cellIndex = rawCell["cellIndex"];
      const value = rawCell["value"];
      const mode = rawCell["mode"];
      if (tableIndex !== undefined && !isNonNegativeInt(tableIndex)) specError();
      if (!isNonNegativeInt(rowIndex) || !isNonNegativeInt(cellIndex) || typeof value !== "string") {
        specError();
      }
      if (mode !== undefined && mode !== "replace" && mode !== "append") specError();
      docxCells.push({
        ...(tableIndex === undefined ? {} : { tableIndex }),
        rowIndex,
        cellIndex,
        value,
        ...(mode === undefined ? {} : { mode }),
      });
    }
    normalized.docxCells = docxCells;
  }

  if (spec["images"] !== undefined) {
    const rawImages = spec["images"];
    if (!Array.isArray(rawImages)) specError();
    const images: OpenXmlImageSpec[] = [];
    for (const rawImage of rawImages) {
      if (!isPlainRecord(rawImage)) specError();
      assertAllowedKeys(
        rawImage,
        new Set([
          "target",
          "dataBase64",
          "mimeType",
          "widthPx",
          "heightPx",
          "altText",
          "anchor",
          "tableIndex",
          "rowIndex",
          "cellIndex",
          "sheet",
          "cell",
          "toCell",
        ]),
      );
      const target = rawImage["target"];
      const dataBase64 = rawImage["dataBase64"];
      const mimeType = rawImage["mimeType"];
      const widthPx = rawImage["widthPx"];
      const heightPx = rawImage["heightPx"];
      const altText = rawImage["altText"];
      if (
        (target !== "docx-anchor" && target !== "docx-cell" && target !== "xlsx-cell")
        || typeof dataBase64 !== "string"
        || (mimeType !== "image/png" && mimeType !== "image/jpeg")
        || typeof widthPx !== "number" || !Number.isSafeInteger(widthPx) || widthPx < 1 || widthPx > 10_000
        || typeof heightPx !== "number" || !Number.isSafeInteger(heightPx) || heightPx < 1 || heightPx > 10_000
      ) {
        specError();
      }
      if (altText !== undefined && (typeof altText !== "string" || altText.length > 500)) {
        specError();
      }
      decodeBase64AndCheckImage(dataBase64, mimeType);

      if (target === "docx-anchor") {
        const anchor = rawImage["anchor"];
        if (typeof anchor !== "string" || anchor.length === 0 || anchor.length > 200) specError();
        images.push({
          target,
          dataBase64,
          mimeType,
          widthPx,
          heightPx,
          anchor,
          ...(altText === undefined ? {} : { altText }),
        });
      } else if (target === "docx-cell") {
        const tableIndex = rawImage["tableIndex"];
        const rowIndex = rawImage["rowIndex"];
        const cellIndex = rawImage["cellIndex"];
        if (tableIndex !== undefined && !isNonNegativeInt(tableIndex)) specError();
        if (!isNonNegativeInt(rowIndex) || !isNonNegativeInt(cellIndex)) specError();
        images.push({
          target,
          dataBase64,
          mimeType,
          widthPx,
          heightPx,
          ...(tableIndex === undefined ? {} : { tableIndex }),
          rowIndex,
          cellIndex,
          ...(altText === undefined ? {} : { altText }),
        });
      } else {
        const sheet = rawImage["sheet"];
        const cell = rawImage["cell"];
        const toCell = rawImage["toCell"];
        if (sheet !== undefined && (typeof sheet !== "string" || sheet.length === 0 || sheet.length > 200)) {
          specError();
        }
        if (typeof cell !== "string" || !CELL_REF_REGEX.test(cell)) specError();
        if (toCell !== undefined && (typeof toCell !== "string" || !CELL_REF_REGEX.test(toCell))) {
          specError();
        }
        images.push({
          target,
          dataBase64,
          mimeType,
          widthPx,
          heightPx,
          ...(sheet === undefined ? {} : { sheet }),
          cell,
          ...(toCell === undefined ? {} : { toCell }),
          ...(altText === undefined ? {} : { altText }),
        });
      }
    }
    normalized.images = images;
  }

  const encoded = new TextEncoder().encode(JSON.stringify(normalized));
  const limit = normalized.images && normalized.images.length > 0
    ? MAX_SPEC_WITH_IMAGES_BYTES
    : MAX_SPEC_BYTES;
  if (encoded.byteLength > limit) {
    throw new OpenXmlTemplateError("OPENXML_TEMPLATE_SPEC_INVALID");
  }
  return encoded;
}

function formatOf(input: { filename: string; mimeType: string }): OpenXmlDocumentFormat {
  if (typeof input.filename !== "string" || input.filename.trim() !== input.filename
    || input.filename.length > 200 || /[\u0000-\u001f\u007f/\\]/.test(input.filename)) {
    throw new OpenXmlTemplateError("OPENXML_TEMPLATE_INPUT_INVALID");
  }
  const extension = extname(input.filename).slice(1).toLowerCase();
  if (extension !== "docx" && extension !== "xlsx" && extension !== "pptx") {
    throw new OpenXmlTemplateError("OPENXML_TEMPLATE_UNSUPPORTED_FORMAT");
  }
  if (input.mimeType !== FORMATS[extension].mimeType) {
    throw new OpenXmlTemplateError("OPENXML_TEMPLATE_UNSUPPORTED_FORMAT");
  }
  return extension;
}

function abortError(signal: AbortSignal): OpenXmlTemplateError {
  return signal.reason instanceof OpenXmlTemplateError
    ? signal.reason
    : new OpenXmlTemplateError("OPENXML_TEMPLATE_CANCELLED");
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
      if (total > MAX_VALIDATE_STDOUT_BYTES) {
        throw new OpenXmlTemplateError("OPENXML_TEMPLATE_OUTPUT_INVALID", true);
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

async function defaultRunner(
  executable: string,
  inputPath: string,
  specPath: string,
  outputPath: string,
  signal: AbortSignal,
): Promise<void> {
  if (typeof Bun === "undefined") {
    throw new OpenXmlTemplateError("OPENXML_TEMPLATE_ENGINE_UNAVAILABLE", true);
  }
  const child = Bun.spawn({
    cmd: [executable, "fill", "--input", inputPath, "--spec", specPath, "--output", outputPath],
    stdin: "ignore",
    stdout: "ignore",
    stderr: "ignore",
  });
  const abort = () => child.kill();
  if (signal.aborted) {
    child.kill();
    throw abortError(signal);
  }
  signal.addEventListener("abort", abort, { once: true });
  try {
    const exitCode = await child.exited;
    checkAbort(signal);
    if (exitCode !== 0) throw new OpenXmlTemplateError("OPENXML_TEMPLATE_FAILED", true);
  } catch (error) {
    if (signal.aborted) throw abortError(signal);
    if (error instanceof OpenXmlTemplateError) throw error;
    throw new OpenXmlTemplateError("OPENXML_TEMPLATE_ENGINE_UNAVAILABLE", true);
  } finally {
    signal.removeEventListener("abort", abort);
  }
}

async function defaultValidateRunner(
  executable: string,
  inputPath: string,
  signal: AbortSignal,
): Promise<{
  readonly valid: boolean;
  readonly format: string;
  readonly errorCount: number;
  readonly errors: readonly OpenXmlValidateError[];
}> {
  if (typeof Bun === "undefined") {
    throw new OpenXmlTemplateError("OPENXML_TEMPLATE_ENGINE_UNAVAILABLE", true);
  }
  const child = Bun.spawn({
    cmd: [executable, "validate", "--input", inputPath],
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
      readBoundedStdout(child.stdout, signal),
    ]);
    checkAbort(signal);
    if (exitCode !== 0 && exitCode !== 1) {
      throw new OpenXmlTemplateError("OPENXML_TEMPLATE_FAILED", true);
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(stdout);
    } catch {
      throw new OpenXmlTemplateError("OPENXML_TEMPLATE_OUTPUT_INVALID", true);
    }
    if (!isPlainRecord(parsed) || typeof parsed["valid"] !== "boolean" || typeof parsed["format"] !== "string"
      || typeof parsed["errorCount"] !== "number" || !Array.isArray(parsed["errors"])) {
      throw new OpenXmlTemplateError("OPENXML_TEMPLATE_OUTPUT_INVALID", true);
    }
    const errors: OpenXmlValidateError[] = [];
    for (const item of parsed["errors"]) {
      if (!isPlainRecord(item)) continue;
      errors.push({
        path: typeof item["path"] === "string" ? item["path"] : "",
        part: typeof item["part"] === "string" ? item["part"] : "",
        description: typeof item["description"] === "string" ? item["description"] : "",
        id: typeof item["id"] === "string" ? item["id"] : "",
      });
    }
    return {
      valid: parsed["valid"],
      format: parsed["format"],
      errorCount: parsed["errorCount"],
      errors,
    };
  } catch (error) {
    if (signal.aborted) throw abortError(signal);
    if (error instanceof OpenXmlTemplateError) throw error;
    throw new OpenXmlTemplateError("OPENXML_TEMPLATE_ENGINE_UNAVAILABLE", true);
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
  const cancel = () => controller.abort(new OpenXmlTemplateError("OPENXML_TEMPLATE_CANCELLED"));
  if (callerSignal?.aborted) {
    controller.abort(abortError(callerSignal));
  } else {
    callerSignal?.addEventListener("abort", cancel, { once: true });
  }
  const timer = setTimeout(
    () => controller.abort(new OpenXmlTemplateError("OPENXML_TEMPLATE_TIMEOUT", true)),
    timeoutMs,
  );
  const pending = Promise.resolve().then(() => operation(controller.signal));
  try {
    const result = await abortable(pending, controller.signal);
    checkAbort(controller.signal);
    return result;
  } catch (error) {
    if (controller.signal.aborted) throw abortError(controller.signal);
    if (error instanceof OpenXmlTemplateError) throw error;
    throw new OpenXmlTemplateError("OPENXML_TEMPLATE_FAILED", true);
  } finally {
    clearTimeout(timer);
    callerSignal?.removeEventListener("abort", cancel);
  }
}

function disabledProcessor(): OpenXmlTemplateProcessor {
  return Object.freeze({
    enabled: false,
    async process(): Promise<OpenXmlTemplateResult> {
      throw new OpenXmlTemplateError("OPENXML_TEMPLATE_DISABLED");
    },
    async validate(): Promise<OpenXmlValidateResult> {
      throw new OpenXmlTemplateError("OPENXML_TEMPLATE_DISABLED");
    },
  });
}

/** Default-off, project-bound adapter for Open XML SDK template processing and schema validation. */
export function createOpenXmlTemplateProcessor(
  options: OpenXmlTemplateProcessorOptions = {},
): OpenXmlTemplateProcessor {
  if (options.enabled !== undefined && typeof options.enabled !== "boolean") configError();
  if (options.enabled !== true) return disabledProcessor();
  if (!validIdentity(options.projectRef, /^[a-z0-9][a-z0-9-]{0,99}$/)
    || !validIdentity(options.renderProfile, /^[A-Za-z0-9][A-Za-z0-9._-]{0,119}$/)) {
    configError();
  }
  if (options.runner === undefined && options.validateRunner === undefined
    && (typeof options.executable !== "string" || options.executable.trim() !== options.executable
      || options.executable.length === 0 || options.executable.length > 4096)) configError();
  if (options.tempRoot !== undefined
    && (typeof options.tempRoot !== "string" || options.tempRoot.length === 0 || !options.tempRoot.startsWith("/"))) {
    configError();
  }
  const maxInputBytes = integer(options.maxInputBytes, MAX_INPUT_BYTES, MAX_INPUT_BYTES);
  const maxOutputBytes = integer(options.maxOutputBytes, MAX_OUTPUT_BYTES, MAX_OUTPUT_BYTES);
  const timeoutMs = integer(options.timeoutMs, DEFAULT_TIMEOUT_MS, DEFAULT_TIMEOUT_MS);
  const maxConcurrent = integer(options.maxConcurrent, 1, 4);
  const runner: OpenXmlTemplateRunner = options.runner ?? ((inputPath, specPath, outputPath, signal) => {
    if (typeof options.executable !== "string" || options.executable.length === 0) {
      throw new OpenXmlTemplateError("OPENXML_TEMPLATE_ENGINE_UNAVAILABLE", true);
    }
    return defaultRunner(options.executable, inputPath, specPath, outputPath, signal);
  });
  const validateRunner: OpenXmlValidateRunner = options.validateRunner ?? ((inputPath, signal) => {
    if (typeof options.executable !== "string" || options.executable.length === 0) {
      throw new OpenXmlTemplateError("OPENXML_TEMPLATE_ENGINE_UNAVAILABLE", true);
    }
    return defaultValidateRunner(options.executable, inputPath, signal);
  });
  if (typeof runner !== "function" || typeof validateRunner !== "function") configError();
  let active = 0;

  return Object.freeze({
    enabled: true,
    maxInputBytes,
    maxOutputBytes,
    async process(input: OpenXmlTemplateInput, callerSignal?: AbortSignal): Promise<OpenXmlTemplateResult> {
      if (!input || input.projectRef !== options.projectRef || input.renderProfile !== options.renderProfile) {
        throw new OpenXmlTemplateError("OPENXML_TEMPLATE_FORBIDDEN");
      }
      if (callerSignal) checkAbort(callerSignal);
      const format = formatOf(input);
      if (!(input.bytes instanceof Uint8Array) || input.bytes.byteLength < OOXML_MAGIC.byteLength
        || typeof input.sha256 !== "string" || !/^[0-9a-f]{64}$/.test(input.sha256)) {
        throw new OpenXmlTemplateError("OPENXML_TEMPLATE_INPUT_INVALID");
      }
      if (input.bytes.byteLength > maxInputBytes) {
        throw new OpenXmlTemplateError("OPENXML_TEMPLATE_INPUT_TOO_LARGE");
      }
      const specBytes = validateAndSerializeSpec(input.spec);
      if (active >= maxConcurrent) throw new OpenXmlTemplateError("OPENXML_TEMPLATE_BUSY", true);
      active++;
      let directory: string | undefined;
      try {
        const bytes = new Uint8Array(input.bytes);
        if (!startsWith(bytes, OOXML_MAGIC)) {
          throw new OpenXmlTemplateError("OPENXML_TEMPLATE_INPUT_INVALID");
        }
        if (createHash("sha256").update(bytes).digest("hex") !== input.sha256) {
          throw new OpenXmlTemplateError("OPENXML_TEMPLATE_CHECKSUM_MISMATCH");
        }
        if (callerSignal) checkAbort(callerSignal);
        directory = await mkdtemp(join(options.tempRoot ?? tmpdir(), "supacloud-openxml-"));
        const inputPath = join(directory, `source.${format}`);
        const specPath = join(directory, "spec.json");
        const outputPath = join(directory, `result.${format}`);
        await writeFile(inputPath, bytes, { mode: 0o600 });
        await writeFile(specPath, specBytes, { mode: 0o600 });
        await runDeadline(
          signal => runner(inputPath, specPath, outputPath, signal),
          timeoutMs,
          callerSignal,
        );
        const outputInfo = await stat(outputPath).catch(() => null);
        if (!outputInfo?.isFile()) throw new OpenXmlTemplateError("OPENXML_TEMPLATE_OUTPUT_INVALID");
        if (outputInfo.size > maxOutputBytes) {
          throw new OpenXmlTemplateError("OPENXML_TEMPLATE_OUTPUT_TOO_LARGE");
        }
        const output = new Uint8Array(await readFile(outputPath));
        if (output.byteLength === 0 || output.byteLength > maxOutputBytes || !startsWith(output, OOXML_MAGIC)) {
          throw new OpenXmlTemplateError("OPENXML_TEMPLATE_OUTPUT_INVALID");
        }
        const sourceName = basename(input.filename, extname(input.filename));
        return {
          projectRef: options.projectRef,
          renderProfile: options.renderProfile,
          filename: `${sourceName}.${format}`,
          mimeType: FORMATS[format].mimeType,
          bytes: output,
          sourceSha256: input.sha256,
          sha256: createHash("sha256").update(output).digest("hex"),
          engine: "openxml-sdk",
          format,
        };
      } catch (error) {
        if (error instanceof OpenXmlTemplateError) throw error;
        throw new OpenXmlTemplateError("OPENXML_TEMPLATE_FAILED", true);
      } finally {
        if (directory) await rm(directory, { recursive: true, force: true }).catch(() => {});
        active--;
      }
    },

    async validate(input: OpenXmlValidateInput, callerSignal?: AbortSignal): Promise<OpenXmlValidateResult> {
      if (!input || input.projectRef !== options.projectRef || input.renderProfile !== options.renderProfile) {
        throw new OpenXmlTemplateError("OPENXML_TEMPLATE_FORBIDDEN");
      }
      if (callerSignal) checkAbort(callerSignal);
      const format = formatOf(input);
      if (!(input.bytes instanceof Uint8Array) || input.bytes.byteLength < OOXML_MAGIC.byteLength
        || typeof input.sha256 !== "string" || !/^[0-9a-f]{64}$/.test(input.sha256)) {
        throw new OpenXmlTemplateError("OPENXML_TEMPLATE_INPUT_INVALID");
      }
      if (input.bytes.byteLength > maxInputBytes) {
        throw new OpenXmlTemplateError("OPENXML_TEMPLATE_INPUT_TOO_LARGE");
      }
      if (active >= maxConcurrent) throw new OpenXmlTemplateError("OPENXML_TEMPLATE_BUSY", true);
      active++;
      let directory: string | undefined;
      try {
        const bytes = new Uint8Array(input.bytes);
        if (!startsWith(bytes, OOXML_MAGIC)) {
          throw new OpenXmlTemplateError("OPENXML_TEMPLATE_INPUT_INVALID");
        }
        if (createHash("sha256").update(bytes).digest("hex") !== input.sha256) {
          throw new OpenXmlTemplateError("OPENXML_TEMPLATE_CHECKSUM_MISMATCH");
        }
        if (callerSignal) checkAbort(callerSignal);
        directory = await mkdtemp(join(options.tempRoot ?? tmpdir(), "supacloud-openxml-val-"));
        const inputPath = join(directory, `target.${format}`);
        await writeFile(inputPath, bytes, { mode: 0o600 });
        const raw = await runDeadline(
          signal => validateRunner(inputPath, signal),
          timeoutMs,
          callerSignal,
        );
        return {
          valid: raw.valid,
          format,
          errorCount: raw.errorCount,
          errors: raw.errors,
          sha256: input.sha256,
          engine: "openxml-sdk",
        };
      } catch (error) {
        if (error instanceof OpenXmlTemplateError) throw error;
        throw new OpenXmlTemplateError("OPENXML_TEMPLATE_FAILED", true);
      } finally {
        if (directory) await rm(directory, { recursive: true, force: true }).catch(() => {});
        active--;
      }
    },
  });
}

export function createOpenXmlTemplateProcessorFromEnvironment(
  environment: Readonly<Record<string, string | undefined>>,
): OpenXmlTemplateProcessor {
  const enabled = environment["SUPACLOUD_OPENXML_TEMPLATE_ENABLED"];
  if (enabled !== undefined && enabled !== "false" && enabled !== "true") configError();
  if (enabled !== "true") return disabledProcessor();
  if (environment["SUPACLOUD_OPENXML_TEMPLATE_ENGINE"] !== "openxml-sdk") configError();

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

  return createOpenXmlTemplateProcessor({
    enabled: true,
    projectRef: environment["SUPACLOUD_PROJECT_REF"] ?? "",
    renderProfile: environment["SUPACLOUD_OPENXML_TEMPLATE_RENDER_PROFILE"] ?? "",
    executable: environment["SUPACLOUD_OPENXML_TEMPLATE_BIN"] ?? "",
    maxInputBytes: byteLimit("SUPACLOUD_OPENXML_TEMPLATE_MAX_INPUT_BYTES", MAX_INPUT_BYTES),
    maxOutputBytes: byteLimit("SUPACLOUD_OPENXML_TEMPLATE_MAX_OUTPUT_BYTES", MAX_OUTPUT_BYTES),
    timeoutMs: timeout("SUPACLOUD_OPENXML_TEMPLATE_TIMEOUT_MS", DEFAULT_TIMEOUT_MS),
    ...(environment["SUPACLOUD_OPENXML_TEMPLATE_TEMP_ROOT"] === undefined ? {}
      : { tempRoot: environment["SUPACLOUD_OPENXML_TEMPLATE_TEMP_ROOT"] }),
    ...(environment["SUPACLOUD_OPENXML_TEMPLATE_MAX_CONCURRENT"] === undefined ? {}
      : {
        maxConcurrent: integer(
          Number(environment["SUPACLOUD_OPENXML_TEMPLATE_MAX_CONCURRENT"]),
          1,
          4,
        ),
      }),
  });
}

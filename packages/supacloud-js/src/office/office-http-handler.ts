import { createHash, timingSafeEqual } from "node:crypto";
import { extname } from "node:path";
import {
  OfficeConversionError,
  type LegacyOfficeFormat,
  type OfficeConverter,
} from "./office-conversion.js";

const DEFAULT_MAX_INPUT_BYTES = 50 * 1024 * 1024;
const LEGACY_MAGIC = new Uint8Array([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]);

const INPUT_MIME_BY_EXT: Record<LegacyOfficeFormat, string> = {
  doc: "application/msword",
  xls: "application/vnd.ms-excel",
  ppt: "application/vnd.ms-powerpoint",
};

export interface OfficeConversionHttpHandlerOptions {
  readonly converter: OfficeConverter;
  readonly projectRef: string;
  readonly renderProfile: string;
  readonly bearerToken?: string;
  readonly maxInputBytes?: number;
  readonly allowedFormats?: readonly LegacyOfficeFormat[];
}

function jsonError(status: number, code: string, message: string): Response {
  return new Response(JSON.stringify({ error: code, message }), {
    status,
    headers: { "content-type": "application/json; charset=utf-8" },
  });
}

function tokensEqual(expected: string, provided: string): boolean {
  const expectedDigest = createHash("sha256").update(expected, "utf8").digest();
  const providedDigest = createHash("sha256").update(provided, "utf8").digest();
  return timingSafeEqual(expectedDigest, providedDigest);
}

function sanitizeFilename(raw: string): string {
  const base = raw.split(/[/\\]/).pop()?.trim() ?? "";
  if (!base || base.length > 200 || /[\u0000-\u001f\u007f]/.test(base)) {
    return "";
  }
  return base;
}

/**
 * Creates a bounded internal HTTP handler (`POST` multipart `file`) around an `OfficeConverter`.
 * Suitable for Worker-hosted synchronous `.doc -> .docx` preview endpoints.
 */
export function createOfficeConversionHttpHandler(
  options: OfficeConversionHttpHandlerOptions,
): (request: Request) => Promise<Response> {
  const maxInputBytes = options.maxInputBytes ?? DEFAULT_MAX_INPUT_BYTES;
  const allowedFormats = new Set<LegacyOfficeFormat>(options.allowedFormats ?? ["doc", "xls", "ppt"]);

  return async (request: Request): Promise<Response> => {
    if (request.method !== "POST") {
      return jsonError(405, "METHOD_NOT_ALLOWED", "Only POST multipart conversion is supported.");
    }

    if (options.bearerToken) {
      const authHeader = request.headers.get("authorization") ?? "";
      const match = /^Bearer\s+(\S+)$/i.exec(authHeader.trim());
      if (!match?.[1] || !tokensEqual(options.bearerToken, match[1])) {
        return jsonError(401, "UNAUTHORIZED", "Invalid or missing conversion bearer token.");
      }
    }

    if (!options.converter.enabled) {
      return jsonError(503, "OFFICE_CONVERSION_DISABLED", "Office conversion is disabled.");
    }

    const contentLengthHeader = request.headers.get("content-length");
    if (contentLengthHeader && /^[0-9]+$/.test(contentLengthHeader)) {
      if (Number(contentLengthHeader) > maxInputBytes + 1024 * 1024) {
        return jsonError(413, "OFFICE_CONVERSION_INPUT_TOO_LARGE", "Request exceeds input byte limit.");
      }
    }

    let form: FormData;
    try {
      form = await request.formData();
    } catch {
      return jsonError(400, "INVALID_MULTIPART", "Expected multipart/form-data payload.");
    }

    const uploaded = form.get("file");
    if (!uploaded || typeof uploaded === "string" || typeof uploaded.arrayBuffer !== "function") {
      return jsonError(400, "MISSING_FILE", "Multipart form field 'file' is required.");
    }

    const filename = sanitizeFilename(uploaded.name || "input.doc");
    if (!filename) {
      return jsonError(422, "OFFICE_CONVERSION_INPUT_INVALID", "Invalid filename.");
    }
    const ext = extname(filename).slice(1).toLowerCase() as LegacyOfficeFormat;
    if (!allowedFormats.has(ext)) {
      return jsonError(415, "OFFICE_CONVERSION_UNSUPPORTED_FORMAT", "Unsupported legacy Office format.");
    }

    const bytes = new Uint8Array(await uploaded.arrayBuffer());
    if (bytes.byteLength < LEGACY_MAGIC.byteLength) {
      return jsonError(422, "OFFICE_CONVERSION_INPUT_INVALID", "Input is not a valid legacy Office file.");
    }
    if (bytes.byteLength > maxInputBytes) {
      return jsonError(413, "OFFICE_CONVERSION_INPUT_TOO_LARGE", "Input file exceeds byte limit.");
    }
    if (!LEGACY_MAGIC.every((b, idx) => bytes[idx] === b)) {
      return jsonError(422, "OFFICE_CONVERSION_INPUT_INVALID", "Input header does not match OLE Compound File.");
    }

    const sha256 = createHash("sha256").update(bytes).digest("hex");
    try {
      const converted = await options.converter.convert({
        projectRef: options.projectRef,
        renderProfile: options.renderProfile,
        filename,
        mimeType: INPUT_MIME_BY_EXT[ext],
        sha256,
        bytes,
      }, request.signal);

      return new Response(Buffer.from(converted.bytes), {
        status: 200,
        headers: {
          "content-type": converted.mimeType,
          "content-disposition": `attachment; filename="${encodeURIComponent(converted.filename)}"`,
          "x-supacloud-source-sha256": converted.sourceSha256,
          "x-supacloud-output-sha256": converted.sha256,
        },
      });
    } catch (error) {
      if (error instanceof OfficeConversionError) {
        if (error.code === "OFFICE_CONVERSION_BUSY") {
          return jsonError(429, error.code, "Converter capacity reached.");
        }
        if (error.code === "OFFICE_CONVERSION_TIMEOUT") {
          return jsonError(504, error.code, "Conversion timed out.");
        }
        if (error.code === "OFFICE_CONVERSION_DISABLED" || error.code === "OFFICE_CONVERSION_ENGINE_UNAVAILABLE") {
          return jsonError(503, error.code, "Conversion engine unavailable.");
        }
        if (error.code === "OFFICE_CONVERSION_INPUT_TOO_LARGE") {
          return jsonError(413, error.code, "Input exceeds limit.");
        }
        return jsonError(422, error.code, "Legacy Office conversion failed.");
      }
      return jsonError(500, "OFFICE_CONVERSION_FAILED", "Unexpected conversion error.");
    }
  };
}

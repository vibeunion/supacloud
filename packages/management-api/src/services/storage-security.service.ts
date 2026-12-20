import { createConnection, type Socket } from "node:net";
import {
  storageSecurityRustService,
  type StorageSecurityRustService,
} from "./storage-security-rust.service";

export type DetectedFileType = {
  mime: string;
  ext: string;
  category: "image" | "video" | "audio" | "document" | "archive" | "executable" | "script";
  dangerous: boolean;
};

export type UploadSecurityCheckResult = {
  safe: boolean;
  detected: DetectedFileType | null;
  reason?: string;
  code?: string;
};

export type ClamAvScanResult = {
  status: "clean" | "infected" | "unavailable" | "error";
  engine: "clamav";
  signature?: string;
  durationMs: number;
  error?: string;
};

function matchesPrefix(bytes: Uint8Array, hexOrBytes: readonly number[], offset = 0): boolean {
  if (bytes.length < offset + hexOrBytes.length) return false;
  for (let i = 0; i < hexOrBytes.length; i += 1) {
    if (bytes[offset + i] !== hexOrBytes[i]) return false;
  }
  return true;
}

function asciiSlice(bytes: Uint8Array, start: number, end: number): string {
  if (bytes.length < end) return "";
  return Buffer.from(bytes.subarray(start, end)).toString("ascii");
}

export function detectMagicFileType(bytes: Uint8Array): DetectedFileType | null {
  if (bytes.length === 0) return null;

  // Executables / scripts (dangerous)
  if (matchesPrefix(bytes, [0x7f, 0x45, 0x4c, 0x46])) {
    return { mime: "application/x-elf", ext: "elf", category: "executable", dangerous: true };
  }
  if (matchesPrefix(bytes, [0x4d, 0x5a])) {
    return { mime: "application/vnd.microsoft.portable-executable", ext: "exe", category: "executable", dangerous: true };
  }
  if (
    matchesPrefix(bytes, [0xfe, 0xed, 0xfa, 0xce])
    || matchesPrefix(bytes, [0xfe, 0xed, 0xfa, 0xcf])
    || matchesPrefix(bytes, [0xce, 0xfa, 0xed, 0xfe])
    || matchesPrefix(bytes, [0xcf, 0xfa, 0xed, 0xfe])
  ) {
    return { mime: "application/x-mach-binary", ext: "macho", category: "executable", dangerous: true };
  }
  if (matchesPrefix(bytes, [0x00, 0x61, 0x73, 0x6d])) {
    return { mime: "application/wasm", ext: "wasm", category: "executable", dangerous: true };
  }
  if (matchesPrefix(bytes, [0x23, 0x21])) {
    return { mime: "text/x-shellscript", ext: "sh", category: "script", dangerous: true };
  }

  // Images
  if (matchesPrefix(bytes, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) {
    return { mime: "image/png", ext: "png", category: "image", dangerous: false };
  }
  if (matchesPrefix(bytes, [0xff, 0xd8, 0xff])) {
    return { mime: "image/jpeg", ext: "jpg", category: "image", dangerous: false };
  }
  if (asciiSlice(bytes, 0, 6) === "GIF87a" || asciiSlice(bytes, 0, 6) === "GIF89a") {
    return { mime: "image/gif", ext: "gif", category: "image", dangerous: false };
  }
  if (matchesPrefix(bytes, [0x42, 0x4d])) {
    return { mime: "image/bmp", ext: "bmp", category: "image", dangerous: false };
  }
  if (matchesPrefix(bytes, [0x00, 0x00, 0x01, 0x00])) {
    return { mime: "image/x-icon", ext: "ico", category: "image", dangerous: false };
  }
  if (matchesPrefix(bytes, [0x49, 0x49, 0x2a, 0x00]) || matchesPrefix(bytes, [0x4d, 0x4d, 0x00, 0x2a])) {
    return { mime: "image/tiff", ext: "tiff", category: "image", dangerous: false };
  }

  // RIFF container (WebP / AVI / WAV)
  if (asciiSlice(bytes, 0, 4) === "RIFF" && bytes.length >= 12) {
    const fourcc = asciiSlice(bytes, 8, 12);
    if (fourcc === "WEBP") return { mime: "image/webp", ext: "webp", category: "image", dangerous: false };
    if (fourcc === "AVI ") return { mime: "video/x-msvideo", ext: "avi", category: "video", dangerous: false };
    if (fourcc === "WAVE") return { mime: "audio/wav", ext: "wav", category: "audio", dangerous: false };
  }

  // ISO BMFF (AVIF / HEIC / MP4 / MOV)
  if (asciiSlice(bytes, 4, 8) === "ftyp" && bytes.length >= 12) {
    const brand = asciiSlice(bytes, 8, 12);
    if (brand === "avif" || brand === "avis") {
      return { mime: "image/avif", ext: "avif", category: "image", dangerous: false };
    }
    if (brand === "heic" || brand === "heix" || brand === "mif1") {
      return { mime: "image/heic", ext: "heic", category: "image", dangerous: false };
    }
    if (["isom", "iso2", "mp41", "mp42", "M4V ", "avc1", "qt  "].includes(brand)) {
      return { mime: brand === "qt  " ? "video/quicktime" : "video/mp4", ext: brand === "qt  " ? "mov" : "mp4", category: "video", dangerous: false };
    }
  }

  // Matroska / WebM
  if (matchesPrefix(bytes, [0x1a, 0x45, 0xdf, 0xa3])) {
    const head = Buffer.from(bytes.subarray(0, Math.min(bytes.length, 64))).toString("latin1");
    if (head.includes("webm")) {
      return { mime: "video/webm", ext: "webm", category: "video", dangerous: false };
    }
    return { mime: "video/x-matroska", ext: "mkv", category: "video", dangerous: false };
  }

  // Audio
  if (asciiSlice(bytes, 0, 3) === "ID3" || matchesPrefix(bytes, [0xff, 0xfb]) || matchesPrefix(bytes, [0xff, 0xf3]) || matchesPrefix(bytes, [0xff, 0xf2])) {
    return { mime: "audio/mpeg", ext: "mp3", category: "audio", dangerous: false };
  }
  if (asciiSlice(bytes, 0, 4) === "OggS") {
    return { mime: "audio/ogg", ext: "ogg", category: "audio", dangerous: false };
  }
  if (asciiSlice(bytes, 0, 4) === "fLaC") {
    return { mime: "audio/flac", ext: "flac", category: "audio", dangerous: false };
  }

  // Documents & archives
  if (asciiSlice(bytes, 0, 5) === "%PDF-") {
    return { mime: "application/pdf", ext: "pdf", category: "document", dangerous: false };
  }
  if (matchesPrefix(bytes, [0x50, 0x4b, 0x03, 0x04])) {
    return { mime: "application/zip", ext: "zip", category: "archive", dangerous: false };
  }
  if (matchesPrefix(bytes, [0x1f, 0x8b])) {
    return { mime: "application/gzip", ext: "gz", category: "archive", dangerous: false };
  }

  // SVG (text sniff on first 2 KiB)
  const textHead = Buffer.from(bytes.subarray(0, Math.min(bytes.length, 2048))).toString("utf8").trimStart().toLowerCase();
  if (textHead.startsWith("<svg") || (textHead.startsWith("<?xml") && textHead.includes("<svg"))) {
    return { mime: "image/svg+xml", ext: "svg", category: "image", dangerous: false };
  }

  return null;
}

function normalizeMime(mime: string | null | undefined): string {
  if (!mime) return "";
  const base = mime.split(";", 1)[0]?.trim().toLowerCase() ?? "";
  if (base === "image/jpg") return "image/jpeg";
  if (base === "video/x-m4v") return "video/mp4";
  return base;
}

const ALLOWED_DECLARED_EXECUTABLE_MIMES = new Set([
  "application/wasm",
  "application/x-executable",
  "application/x-sh",
]);

const ZIP_COMPATIBLE_MIMES = new Set([
  "application/zip",
  "application/x-zip-compressed",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  "application/epub+zip",
  "application/java-archive",
]);

const SVG_XSS_PATTERNS = [
  /<script\b/i,
  /\bon[a-z]+\s*=/i,
  /javascript\s*:/i,
  /<foreignobject\b/i,
  /data\s*:\s*text\/html/i,
];

export function hasDangerousSvgContent(bytes: Uint8Array): boolean {
  const sample = Buffer.from(bytes.subarray(0, Math.min(bytes.length, 512 * 1024))).toString("utf8");
  return SVG_XSS_PATTERNS.some((pattern) => pattern.test(sample));
}

export function validateUploadSecurity(
  bytes: Uint8Array,
  declaredMime: string | null | undefined,
  options: { strictMagicBytes?: boolean; blockSvgScripts?: boolean } = {},
): UploadSecurityCheckResult {
  const strictMagic = options.strictMagicBytes ?? true;
  const blockSvg = options.blockSvgScripts ?? true;
  const detected = detectMagicFileType(bytes);
  const declared = normalizeMime(declaredMime);

  if (detected?.dangerous) {
    if (!declared || !["application/wasm", "application/x-executable", "application/x-sh"].includes(declared)) {
      return {
        safe: false,
        detected,
        code: "dangerous_executable_upload",
        reason: `Executable or script payload (${detected.mime}) cannot masquerade as ${declared || "unknown"}`,
      };
    }
  }

  if (detected?.mime === "image/svg+xml" && blockSvg && hasDangerousSvgContent(bytes)) {
    return {
      safe: false,
      detected,
      code: "svg_active_script_blocked",
      reason: "SVG upload contains active script or event-handler payload",
    };
  }

  if (strictMagic && detected && declared && declared !== "application/octet-stream") {
    const detectedMime = normalizeMime(detected.mime);
    const compatibleZip = detectedMime === "application/zip" && ZIP_COMPATIBLE_MIMES.has(declared);
    if (!compatibleZip && detectedMime !== declared) {
      return {
        safe: false,
        detected,
        code: "magic_mime_mismatch",
        reason: `Declared MIME (${declared}) does not match detected file signature (${detectedMime})`,
      };
    }
  }

  return { safe: true, detected };
}

const DETECTED_TYPE_BY_MIME: Readonly<Record<string, DetectedFileType>> = {
  "application/x-elf": { mime: "application/x-elf", ext: "elf", category: "executable", dangerous: true },
  "application/x-dosexec": { mime: "application/vnd.microsoft.portable-executable", ext: "exe", category: "executable", dangerous: true },
  "application/vnd.microsoft.portable-executable": { mime: "application/vnd.microsoft.portable-executable", ext: "exe", category: "executable", dangerous: true },
  "application/x-msdownload": { mime: "application/vnd.microsoft.portable-executable", ext: "exe", category: "executable", dangerous: true },
  "application/x-mach-binary": { mime: "application/x-mach-binary", ext: "macho", category: "executable", dangerous: true },
  "application/wasm": { mime: "application/wasm", ext: "wasm", category: "executable", dangerous: true },
  "text/x-shellscript": { mime: "text/x-shellscript", ext: "sh", category: "script", dangerous: true },
  "image/png": { mime: "image/png", ext: "png", category: "image", dangerous: false },
  "image/jpeg": { mime: "image/jpeg", ext: "jpg", category: "image", dangerous: false },
  "image/gif": { mime: "image/gif", ext: "gif", category: "image", dangerous: false },
  "image/bmp": { mime: "image/bmp", ext: "bmp", category: "image", dangerous: false },
  "image/tiff": { mime: "image/tiff", ext: "tiff", category: "image", dangerous: false },
  "image/webp": { mime: "image/webp", ext: "webp", category: "image", dangerous: false },
  "image/avif": { mime: "image/avif", ext: "avif", category: "image", dangerous: false },
  "image/heic": { mime: "image/heic", ext: "heic", category: "image", dangerous: false },
  "image/svg+xml": { mime: "image/svg+xml", ext: "svg", category: "image", dangerous: false },
  "application/pdf": { mime: "application/pdf", ext: "pdf", category: "document", dangerous: false },
  "application/zip": { mime: "application/zip", ext: "zip", category: "archive", dangerous: false },
  "application/gzip": { mime: "application/gzip", ext: "gz", category: "archive", dangerous: false },
  "video/mp4": { mime: "video/mp4", ext: "mp4", category: "video", dangerous: false },
  "video/webm": { mime: "video/webm", ext: "webm", category: "video", dangerous: false },
  "audio/wav": { mime: "audio/wav", ext: "wav", category: "audio", dangerous: false },
  "text/plain": { mime: "text/plain", ext: "txt", category: "document", dangerous: false },
  "text/html": { mime: "text/html", ext: "html", category: "document", dangerous: false },
};

export function detectedFileTypeFromMime(mime: string): DetectedFileType {
  const normalized = normalizeMime(mime);
  const known = DETECTED_TYPE_BY_MIME[normalized];
  if (known) return known;
  const slash = normalized.indexOf("/");
  const ext = slash >= 0 ? normalized.slice(slash + 1) : normalized;
  return { mime: normalized, ext, category: "document", dangerous: false };
}

/**
 * Runs magic-byte/MIME/SVG inspection through the Rust data-gateway kernel,
 * falling back to the local implementation when the bridge is unconfigured or
 * unavailable. The remote report is normalized to the same result contract as
 * `validateUploadSecurity`.
 */
export async function validateUploadSecurityWithRust(
  bytes: Uint8Array,
  declaredMime: string | null | undefined,
  options: { strictMagicBytes?: boolean; blockSvgScripts?: boolean } = {},
  client: Pick<StorageSecurityRustService, "isConfigured" | "inspectMedia"> = storageSecurityRustService,
): Promise<UploadSecurityCheckResult> {
  if (!client.isConfigured()) {
    return validateUploadSecurity(bytes, declaredMime, options);
  }
  let report;
  try {
    const sample = bytes.subarray(0, Math.min(bytes.length, 512 * 1024));
    report = await client.inspectMedia(declaredMime ?? "", sample);
  } catch {
    return validateUploadSecurity(bytes, declaredMime, options);
  }

  const detected = report.detected_mime ? detectedFileTypeFromMime(report.detected_mime) : null;
  const detectedMime = detected?.mime ?? null;
  const declared = normalizeMime(declaredMime);
  const strictMagic = options.strictMagicBytes ?? true;
  const blockSvg = options.blockSvgScripts ?? true;
  const reasons = new Set(report.reasons);
  const svgBlocked = reasons.has("svg_active_content_blocked");
  const executableBlocked = reasons.has("executable_binary_blocked");
  const declaredExecutableAllowed = ALLOWED_DECLARED_EXECUTABLE_MIMES.has(declared);

  if ((executableBlocked && !declaredExecutableAllowed) || (svgBlocked && blockSvg)) {
    const svgOnly = svgBlocked && !executableBlocked;
    return {
      safe: false,
      detected,
      code: svgOnly ? "svg_active_script_blocked" : "dangerous_executable_upload",
      reason: svgOnly
        ? "SVG upload contains active script or event-handler payload"
        : `Executable or script payload (${detected?.mime ?? "unknown"}) is not permitted`,
    };
  }
  if (strictMagic && detected && declared && declared !== "application/octet-stream") {
    const compatibleZip = detectedMime === "application/zip" && ZIP_COMPATIBLE_MIMES.has(declared);
    if (!compatibleZip && detectedMime !== declared) {
      return {
        safe: false,
        detected,
        code: "magic_mime_mismatch",
        reason: `Declared MIME (${declared}) does not match detected file signature (${detectedMime ?? "unknown"})`,
      };
    }
  }
  if (
    report.risk === "blocked" &&
    !(svgBlocked && !blockSvg) &&
    !(executableBlocked && declaredExecutableAllowed)
  ) {
    return {
      safe: false,
      detected,
      code: "upload_security_blocked",
      reason: `Upload payload (${detected?.mime ?? "unknown"}) was blocked by the storage security kernel`,
    };
  }
  return { safe: true, detected };
}

export type ClamdTransportOptions = {
  host?: string;
  port?: number;
  socketPath?: string;
  timeoutMs?: number;
  connectImpl?: () => Socket;
};

export async function scanWithClamd(
  bytes: Uint8Array,
  options: ClamdTransportOptions = {},
): Promise<ClamAvScanResult> {
  const startedAt = Date.now();
  const timeoutMs = options.timeoutMs ?? 10_000;
  const host = options.host ?? process.env.CLAMAV_HOST;
  const port = options.port ?? (process.env.CLAMAV_PORT ? Number.parseInt(process.env.CLAMAV_PORT, 10) : 3310);
  const socketPath = options.socketPath ?? process.env.CLAMAV_SOCKET;

  if (!options.connectImpl && !host && !socketPath) {
    return {
      status: "unavailable",
      engine: "clamav",
      durationMs: Date.now() - startedAt,
      error: "ClamAV endpoint is not configured",
    };
  }

  return new Promise<ClamAvScanResult>((resolve) => {
    let settled = false;
    const chunks: Buffer[] = [];
    let socket: Socket;

    try {
      socket = options.connectImpl
        ? options.connectImpl()
        : socketPath
          ? createConnection(socketPath)
          : createConnection({ host: host!, port });
    } catch (error: unknown) {
      resolve({
        status: "unavailable",
        engine: "clamav",
        durationMs: Date.now() - startedAt,
        error: error instanceof Error ? error.message : String(error),
      });
      return;
    }

    const finish = (result: ClamAvScanResult) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(result);
    };

    const timer = setTimeout(() => {
      finish({
        status: "error",
        engine: "clamav",
        durationMs: Date.now() - startedAt,
        error: "ClamAV scan timed out",
      });
    }, timeoutMs);

    socket.on("connect", () => {
      socket.write("zINSTREAM\0");
      const chunkSize = 64 * 1024;
      for (let offset = 0; offset < bytes.length; offset += chunkSize) {
        const slice = bytes.subarray(offset, Math.min(bytes.length, offset + chunkSize));
        const lenBuf = Buffer.allocUnsafe(4);
        lenBuf.writeUInt32BE(slice.length, 0);
        socket.write(lenBuf);
        socket.write(slice);
      }
      const zeroBuf = Buffer.alloc(4, 0);
      socket.write(zeroBuf);
    });

    socket.on("data", (data) => {
      chunks.push(Buffer.from(data));
    });

    socket.on("end", () => {
      clearTimeout(timer);
      const reply = Buffer.concat(chunks).toString("utf8").replace(/\0/g, "").trim();
      if (reply.endsWith("OK")) {
        finish({ status: "clean", engine: "clamav", durationMs: Date.now() - startedAt });
        return;
      }
      const foundMatch = reply.match(/^stream:\s*(.+?)\s+FOUND$/i);
      if (foundMatch) {
        finish({
          status: "infected",
          engine: "clamav",
          signature: foundMatch[1],
          durationMs: Date.now() - startedAt,
        });
        return;
      }
      finish({
        status: "error",
        engine: "clamav",
        durationMs: Date.now() - startedAt,
        error: reply || "Unexpected clamd response",
      });
    });

    socket.on("error", (error) => {
      clearTimeout(timer);
      finish({
        status: "unavailable",
        engine: "clamav",
        durationMs: Date.now() - startedAt,
        error: error.message,
      });
    });
  });
}

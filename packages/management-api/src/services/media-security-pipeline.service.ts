import { createHash, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SQL } from "bun";
import { sql, type Project } from "../db";
import { projectRepository } from "../repositories/project.repository";
import { countPdfPages, sanitizeStorageTarget } from "./document-render.service";
import { buildImageTransformRequest, imageTransformOutputContentType, runPdfPageTransform } from "./image-transform.service";
import { egressProxyService, EgressPolicyError } from "./egress-proxy.service";
import { hybridSearchService } from "./hybrid-search.service";
import { normalizeProjectAiGatewayConfig } from "./project-ai-gateway.service";
import { readManagedControlSecret } from "./project-control-secrets.service";
import { StorageService } from "./storage.service";
import { AppError, NotFoundError, ValidationError } from "../utils/errors";
import { normalizeProjectConfig } from "../utils/project-config";

function resolveMediaBinary(envVar: string, fallbackName: string, bundledRel: string): string {
  const explicit = process.env[envVar]?.trim();
  if (explicit) return explicit;
  const bundleDir = (process.env.SUPACLOUD_MEDIA_TOOLS_DIR?.trim() || "/opt/supacloud/media-tools").replace(/\/+$/, "");
  const bundledPath = join(bundleDir, bundledRel);
  if (existsSync(bundledPath)) return bundledPath;
  return fallbackName;
}

export const MEDIA_PIPELINE_OPERATIONS = [
  "scan",
  "strip_exif",
  "pdf_preview",
  "video_poster",
  "video_transcode",
  "media_probe",
  "audio_transcode",
  "video_hls",
  "audio_transcribe",
] as const;
export type MediaPipelineOperationType = (typeof MEDIA_PIPELINE_OPERATIONS)[number];

export type MediaSecurityVerdict = "clean" | "suspicious" | "quarantined" | "infected";
export type MediaJobStatus = "queued" | "running" | "succeeded" | "quarantined" | "failed";

export interface MediaSecurityFinding {
  rule: string;
  severity: "info" | "warn" | "high" | "critical";
  detail: string;
}

export interface MediaSecurityScanResult {
  verdict: MediaSecurityVerdict;
  detected_mime: string;
  declared_mime: string | null;
  sha256: string;
  size_bytes: number;
  findings: MediaSecurityFinding[];
  clamd_signature?: string;
}

export interface MediaPipelineOperation {
  type: MediaPipelineOperationType;
  target_bucket?: string;
  target_path?: string;
  page?: number;
  dpi?: number;
  width?: number;
  height?: number;
  timestamp_sec?: number;
  format?: "mp4" | "webm" | "webp" | "png" | "jpg";
  audio_format?: "mp3" | "aac" | "opus" | "wav";
  bitrate_kbps?: number;
  sample_rate?: number;
  channels?: number;
  hls_segment_seconds?: number;
  language?: string;
  model?: string;
  search_collection?: string;
}

export interface SubmitMediaPipelineJobInput {
  bucket: string;
  path: string;
  declared_content_type?: string;
  operations?: MediaPipelineOperation[];
  idempotency_key?: string;
  process_immediately?: boolean;
}

export interface MediaPipelineJobRecord {
  id: string;
  project_ref: string;
  source_bucket: string;
  source_path: string;
  operations: MediaPipelineOperation[];
  status: MediaJobStatus;
  scan_verdict: MediaSecurityVerdict | null;
  scan_findings: MediaSecurityFinding[];
  outputs: Array<Record<string, unknown>>;
  error_message: string | null;
  attempt: number;
  idempotency_key: string | null;
  created_at: string;
  updated_at: string;
  completed_at: string | null;
}

const configuredMaxZipBytes = Number(process.env.SUPACLOUD_MEDIA_MAX_ZIP_EXPANDED_BYTES);
const DEFAULT_MAX_ZIP_EXPANDED_BYTES =
  Number.isSafeInteger(configuredMaxZipBytes) && configuredMaxZipBytes >= 1024 * 1024
    ? configuredMaxZipBytes
    : 2 * 1024 * 1024 * 1024;
const EXECUTABLE_MIMES = new Set([
  "application/x-elf",
  "application/x-msdownload",
  "application/x-mach-binary",
  "text/x-shellscript",
]);

function startsWithBytes(bytes: Uint8Array, prefix: readonly number[], offset = 0): boolean {
  if (bytes.byteLength < offset + prefix.length) return false;
  for (let i = 0; i < prefix.length; i += 1) {
    if (bytes[offset + i] !== prefix[i]) return false;
  }
  return true;
}

function asciiSlice(bytes: Uint8Array, start: number, end: number): string {
  return Buffer.from(bytes.subarray(start, end)).toString("ascii");
}

export function detectMagicMime(bytes: Uint8Array): string {
  if (bytes.byteLength === 0) return "application/octet-stream";
  if (startsWithBytes(bytes, [0x7f, 0x45, 0x4c, 0x46])) return "application/x-elf";
  if (startsWithBytes(bytes, [0x4d, 0x5a])) return "application/x-msdownload";
  if (
    startsWithBytes(bytes, [0xfe, 0xed, 0xfa, 0xce])
    || startsWithBytes(bytes, [0xfe, 0xed, 0xfa, 0xcf])
    || startsWithBytes(bytes, [0xce, 0xfa, 0xed, 0xfe])
    || startsWithBytes(bytes, [0xcf, 0xfa, 0xed, 0xfe])
  ) {
    return "application/x-mach-binary";
  }
  if (startsWithBytes(bytes, [0x23, 0x21])) return "text/x-shellscript";
  if (asciiSlice(bytes, 0, 5) === "%PDF-") return "application/pdf";
  if (startsWithBytes(bytes, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return "image/png";
  if (startsWithBytes(bytes, [0xff, 0xd8, 0xff])) return "image/jpeg";
  if (asciiSlice(bytes, 0, 6) === "GIF87a" || asciiSlice(bytes, 0, 6) === "GIF89a") return "image/gif";
  if (asciiSlice(bytes, 0, 4) === "RIFF" && asciiSlice(bytes, 8, 12) === "WEBP") return "image/webp";
  if (bytes.byteLength >= 12 && asciiSlice(bytes, 4, 8) === "ftyp") return "video/mp4";
  if (startsWithBytes(bytes, [0x1a, 0x45, 0xdf, 0xa3])) return "video/webm";
  if (startsWithBytes(bytes, [0x50, 0x4b, 0x03, 0x04]) || startsWithBytes(bytes, [0x50, 0x4b, 0x05, 0x06])) {
    return "application/zip";
  }
  if (startsWithBytes(bytes, [0x1f, 0x8b, 0x08])) return "application/gzip";

  const headText = Buffer.from(bytes.subarray(0, Math.min(bytes.byteLength, 1024))).toString("utf8").trimStart();
  if (/^(?:<\?xml[^>]*>\s*)?(?:<!doctype\s+svg[^>]*>\s*)?<svg[\s>]/i.test(headText)) {
    return "image/svg+xml";
  }
  if (/^[\t\r\n\x20-\x7e]+$/.test(headText)) {
    return "text/plain";
  }
  return "application/octet-stream";
}

function findZipEocdOffset(bytes: Uint8Array): number {
  const minOffset = Math.max(0, bytes.byteLength - 65_557);
  for (let i = bytes.byteLength - 22; i >= minOffset; i -= 1) {
    if (
      bytes[i] === 0x50
      && bytes[i + 1] === 0x4b
      && bytes[i + 2] === 0x05
      && bytes[i + 3] === 0x06
    ) {
      return i;
    }
  }
  return -1;
}

export function inspectZipBomb(
  bytes: Uint8Array,
  maxExpandedBytes = DEFAULT_MAX_ZIP_EXPANDED_BYTES,
): MediaSecurityFinding[] {
  const findings: MediaSecurityFinding[] = [];
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let totalUncompressed = 0;
  let totalCompressed = 0;
  let entryCount = 0;

  // Prefer End-of-Central-Directory (EOCD) jump so huge archives don't false-match PK\x01\x02 inside media payloads.
  const eocdOffset = findZipEocdOffset(bytes);
  if (eocdOffset >= 0 && eocdOffset + 22 <= bytes.byteLength) {
    const cdSize = view.getUint32(eocdOffset + 12, true);
    const cdOffset = view.getUint32(eocdOffset + 16, true);
    if (cdOffset + cdSize <= eocdOffset) {
      let cursor = cdOffset;
      const cdEnd = cdOffset + cdSize;
      while (cursor + 46 <= cdEnd) {
        if (
          bytes[cursor] !== 0x50
          || bytes[cursor + 1] !== 0x4b
          || bytes[cursor + 2] !== 0x01
          || bytes[cursor + 3] !== 0x02
        ) {
          break;
        }
        const compressed = view.getUint32(cursor + 20, true);
        const uncompressed = view.getUint32(cursor + 24, true);
        const nameLen = view.getUint16(cursor + 28, true);
        const extraLen = view.getUint16(cursor + 30, true);
        const commentLen = view.getUint16(cursor + 32, true);
        totalCompressed += compressed;
        totalUncompressed += uncompressed;
        entryCount += 1;
        cursor += 46 + nameLen + extraLen + commentLen;
      }
    }
  }

  if (entryCount === 0) {
    // Fallback for truncated buffers / test fixtures without EOCD
    for (let i = 0; i <= bytes.byteLength - 46; i += 1) {
      if (bytes[i] === 0x50 && bytes[i + 1] === 0x4b && bytes[i + 2] === 0x01 && bytes[i + 3] === 0x02) {
        const compressed = view.getUint32(i + 20, true);
        const uncompressed = view.getUint32(i + 24, true);
        totalCompressed += compressed;
        totalUncompressed += uncompressed;
        entryCount += 1;
      }
    }
  }

  if (entryCount === 0) {
    for (let i = 0; i <= bytes.byteLength - 30; i += 1) {
      if (bytes[i] === 0x50 && bytes[i + 1] === 0x4b && bytes[i + 2] === 0x03 && bytes[i + 3] === 0x04) {
        const compressed = view.getUint32(i + 18, true);
        const uncompressed = view.getUint32(i + 22, true);
        totalCompressed += compressed;
        totalUncompressed += uncompressed;
        entryCount += 1;
      }
    }
  }

  if (totalUncompressed > maxExpandedBytes) {
    findings.push({
      rule: "zip_bomb_size",
      severity: "critical",
      detail: `Archive uncompressed total ${totalUncompressed} bytes exceeds limit ${maxExpandedBytes}`,
    });
  }
  const effectiveCompressed = Math.max(totalCompressed, bytes.byteLength);
  const ratio = effectiveCompressed > 0 ? totalUncompressed / effectiveCompressed : 0;
  if (
    (totalUncompressed > 1024 * 1024 && ratio > 100)
    || (totalUncompressed > 100 * 1024 * 1024 && ratio > 20)
  ) {
    findings.push({
      rule: "zip_bomb_ratio",
      severity: "critical",
      detail: `Archive compression ratio ${Math.round(ratio)}:1 exceeds safe limit`,
    });
  }
  return findings;
}

export function inspectSvgSafety(bytes: Uint8Array): MediaSecurityFinding[] {
  const text = Buffer.from(bytes).toString("utf8");
  const findings: MediaSecurityFinding[] = [];
  if (/<script\b/i.test(text)) {
    findings.push({ rule: "svg_script_tag", severity: "critical", detail: "SVG contains <script> tag" });
  }
  if (/\son[a-z]+\s*=/i.test(text)) {
    findings.push({ rule: "svg_event_handler", severity: "critical", detail: "SVG contains inline on* handler" });
  }
  if (/javascript:/i.test(text)) {
    findings.push({ rule: "svg_javascript_uri", severity: "critical", detail: "SVG contains javascript: URI" });
  }
  if (/<foreignObject\b/i.test(text)) {
    findings.push({ rule: "svg_foreign_object", severity: "high", detail: "SVG contains <foreignObject>" });
  }
  if (/<!ENTITY\b/i.test(text)) {
    findings.push({ rule: "svg_xxe_entity", severity: "critical", detail: "SVG XML contains <!ENTITY> declaration" });
  }
  return findings;
}

export async function scanBufferWithClamd(
  bytes: Uint8Array,
  options: { host: string; port?: number; timeoutMs?: number },
): Promise<{ clean: boolean; signature?: string }> {
  const port = options.port ?? 3310;
  const timeoutMs = options.timeoutMs ?? 10_000;
  return await new Promise((resolve, reject) => {
    const socket = net.connect({ host: options.host, port });
    let reply = "";
    const timer = setTimeout(() => {
      socket.destroy(new Error("clamd scan timed out"));
    }, timeoutMs);

    const cleanup = () => clearTimeout(timer);
    socket.on("error", (err) => {
      cleanup();
      reject(err);
    });
    socket.on("data", (chunk) => {
      reply += chunk.toString("utf8");
    });
    socket.on("end", () => {
      cleanup();
      const trimmed = reply.replace(/\0+$/, "").trim();
      if (trimmed.endsWith("OK")) {
        resolve({ clean: true });
        return;
      }
      const match = /^stream:\s*(.+?)\s+FOUND$/i.exec(trimmed);
      if (match?.[1]) {
        resolve({ clean: false, signature: match[1] });
        return;
      }
      reject(new Error(`Unexpected clamd response: ${trimmed || "empty"}`));
    });
    socket.on("connect", () => {
      socket.write("zINSTREAM\0");
      const chunkSize = 64 * 1024;
      for (let offset = 0; offset < bytes.byteLength; offset += chunkSize) {
        const slice = bytes.subarray(offset, Math.min(offset + chunkSize, bytes.byteLength));
        const lenBuf = Buffer.allocUnsafe(4);
        lenBuf.writeUInt32BE(slice.byteLength, 0);
        socket.write(lenBuf);
        socket.write(slice);
      }
      const endBuf = Buffer.alloc(4);
      socket.write(endBuf);
    });
  });
}

function isMimeCompatible(declared: string, detected: string): boolean {
  const cleanDeclared = declared.split(";")[0]?.trim().toLowerCase() ?? "";
  if (!cleanDeclared || cleanDeclared === "application/octet-stream") return true;
  if (cleanDeclared === detected) return true;
  if (cleanDeclared === "image/jpg" && detected === "image/jpeg") return true;
  if (cleanDeclared.startsWith("text/") && detected === "text/plain") return true;
  if (
    ["application/vnd.openxmlformats-officedocument.wordprocessingml.document", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", "application/epub+zip"].includes(cleanDeclared)
    && detected === "application/zip"
  ) {
    return true;
  }
  return false;
}

export async function inspectMediaSecurity(input: {
  bytes: Uint8Array;
  declaredContentType?: string | null;
  filename?: string | null;
  maxZipExpandedBytes?: number;
  clamdScanner?: (bytes: Uint8Array) => Promise<{ clean: boolean; signature?: string }>;
}): Promise<MediaSecurityScanResult> {
  const detectedMime = detectMagicMime(input.bytes);
  const declaredMime = input.declaredContentType?.split(";")[0]?.trim().toLowerCase() || null;
  const sha256 = createHash("sha256").update(input.bytes).digest("hex");
  const findings: MediaSecurityFinding[] = [];
  let verdict: MediaSecurityVerdict = "clean";
  let clamdSignature: string | undefined;

  if (EXECUTABLE_MIMES.has(detectedMime)) {
    findings.push({
      rule: "executable_binary_blocked",
      severity: "critical",
      detail: `Blocked executable payload (${detectedMime})`,
    });
    verdict = "quarantined";
  }

  if (declaredMime && !isMimeCompatible(declaredMime, detectedMime)) {
    findings.push({
      rule: "mime_spoofing_mismatch",
      severity: "critical",
      detail: `Declared MIME '${declaredMime}' conflicts with detected magic MIME '${detectedMime}'`,
    });
    verdict = "quarantined";
  }

  if (detectedMime === "image/svg+xml" || declaredMime === "image/svg+xml" || input.filename?.toLowerCase().endsWith(".svg")) {
    const svgFindings = inspectSvgSafety(input.bytes);
    findings.push(...svgFindings);
    if (svgFindings.length > 0) verdict = "quarantined";
  }

  if (detectedMime === "application/zip") {
    const zipFindings = inspectZipBomb(input.bytes, input.maxZipExpandedBytes);
    findings.push(...zipFindings);
    if (zipFindings.length > 0) verdict = "quarantined";
  }

  const clamdHost = process.env.SUPACLOUD_CLAMD_HOST?.trim();
  const scanner = input.clamdScanner ?? (clamdHost
    ? (bytes: Uint8Array) =>
        scanBufferWithClamd(bytes, {
          host: clamdHost,
          port: Number(process.env.SUPACLOUD_CLAMD_PORT || "3310"),
        })
    : undefined);

  if (scanner) {
    const clamdRes = await scanner(input.bytes);
    if (!clamdRes.clean) {
      clamdSignature = clamdRes.signature;
      findings.push({
        rule: "clamav_malware_detected",
        severity: "critical",
        detail: `ClamAV detected signature: ${clamdRes.signature ?? "UNKNOWN"}`,
      });
      verdict = "infected";
    }
  }

  return {
    verdict,
    detected_mime: detectedMime,
    declared_mime: declaredMime,
    sha256,
    size_bytes: input.bytes.byteLength,
    findings,
    ...(clamdSignature ? { clamd_signature: clamdSignature } : {}),
  };
}

export function stripImageMetadata(bytes: Uint8Array, mime?: string): { bytes: Uint8Array; strippedSegments: number } {
  const effectiveMime = mime ?? detectMagicMime(bytes);
  if (effectiveMime === "image/png" && startsWithBytes(bytes, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) {
    const kept: Uint8Array[] = [bytes.subarray(0, 8)];
    let offset = 8;
    let strippedSegments = 0;
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    while (offset + 12 <= bytes.byteLength) {
      const length = view.getUint32(offset, false);
      const chunkTotal = 12 + length;
      if (offset + chunkTotal > bytes.byteLength) break;
      const chunkType = asciiSlice(bytes, offset + 4, offset + 8);
      if (chunkType === "eXIf" || chunkType === "tEXt" || chunkType === "iTXt" || chunkType === "zTXt") {
        strippedSegments += 1;
      } else {
        kept.push(bytes.subarray(offset, offset + chunkTotal));
      }
      offset += chunkTotal;
      if (chunkType === "IEND") break;
    }
    return { bytes: new Uint8Array(Buffer.concat(kept)), strippedSegments };
  }

  if (effectiveMime === "image/jpeg" && startsWithBytes(bytes, [0xff, 0xd8])) {
    const kept: Uint8Array[] = [bytes.subarray(0, 2)];
    let offset = 2;
    let strippedSegments = 0;
    while (offset + 4 <= bytes.byteLength) {
      if (bytes[offset] !== 0xff) break;
      const marker = bytes[offset + 1]!;
      // SOS (FF DA) or EOI (FF D9): keep rest of stream intact
      if (marker === 0xda || marker === 0xd9) {
        kept.push(bytes.subarray(offset));
        offset = bytes.byteLength;
        break;
      }
      // Standalone markers (RSTn, TEM)
      if ((marker >= 0xd0 && marker <= 0xd7) || marker === 0x01) {
        kept.push(bytes.subarray(offset, offset + 2));
        offset += 2;
        continue;
      }
      const segmentLen = ((bytes[offset + 2] ?? 0) << 8) | (bytes[offset + 3] ?? 0);
      if (segmentLen < 2 || offset + 2 + segmentLen > bytes.byteLength) break;
      const segmentEnd = offset + 2 + segmentLen;
      // Strip APP1 (EXIF/XMP), APP13 (IPTC/Photoshop), COM (comment)
      if (marker === 0xe1 || marker === 0xed || marker === 0xfe) {
        strippedSegments += 1;
      } else {
        kept.push(bytes.subarray(offset, segmentEnd));
      }
      offset = segmentEnd;
    }
    if (offset < bytes.byteLength) {
      kept.push(bytes.subarray(offset));
    }
    return { bytes: new Uint8Array(Buffer.concat(kept)), strippedSegments };
  }

  return { bytes, strippedSegments: 0 };
}

async function runFfmpegOperation(input: {
  sourceBytes: Uint8Array;
  operation: MediaPipelineOperation;
  ffmpegBin: string;
}): Promise<{ bytes: Uint8Array; contentType: string }> {
  const workDir = await mkdtemp(join(tmpdir(), "supacloud-media-"));
  try {
    const inPath = join(workDir, "input.bin");
    const targetExt = input.operation.type === "video_poster"
      ? (input.operation.format === "png" || input.operation.format === "jpg" || input.operation.format === "webp"
          ? input.operation.format
          : "webp")
      : (input.operation.format === "webm" ? "webm" : "mp4");
    const outPath = join(workDir, `output.${targetExt}`);
    await writeFile(inPath, input.sourceBytes);

    const scaleWidth = typeof input.operation.width === "number" && input.operation.width > 0
      ? Math.trunc(input.operation.width)
      : null;
    const scaleHeight = typeof input.operation.height === "number" && input.operation.height > 0
      ? Math.trunc(input.operation.height)
      : null;
    const posterScaleArgs = scaleWidth || scaleHeight
      ? ["-vf", `scale=${scaleWidth ?? -1}:${scaleHeight ?? -1}:force_original_aspect_ratio=decrease`]
      : [];

    const args = input.operation.type === "video_poster"
      ? [
          input.ffmpegBin,
          "-y",
          "-ss",
          String(input.operation.timestamp_sec ?? 1),
          "-i",
          inPath,
          "-vframes",
          "1",
          ...posterScaleArgs,
          outPath,
        ]
      : [
          input.ffmpegBin,
          "-y",
          "-i",
          inPath,
          "-movflags",
          "+faststart",
          outPath,
        ];

    const proc = Bun.spawn(args, { stdout: "pipe", stderr: "pipe" });
    const exitCode = await proc.exited;
    if (exitCode !== 0) {
      const stderr = await new Response(proc.stderr).text();
      throw new AppError(`ffmpeg processing failed: ${stderr.trim() || `exit ${exitCode}`}`, 502, "MEDIA_FFMPEG_FAILED");
    }
    const bytes = new Uint8Array(await readFile(outPath));
    const contentType = targetExt === "png"
      ? "image/png"
      : targetExt === "jpg"
        ? "image/jpeg"
        : targetExt === "webp"
          ? "image/webp"
          : targetExt === "webm"
            ? "video/webm"
            : "video/mp4";
    return { bytes, contentType };
  } finally {
    await rm(workDir, { recursive: true, force: true }).catch(() => undefined);
  }
}

async function runFfprobeOperation(input: {
  sourceBytes: Uint8Array;
  ffprobeBin: string;
}): Promise<Record<string, unknown>> {
  const workDir = await mkdtemp(join(tmpdir(), "supacloud-ffprobe-"));
  try {
    const inPath = join(workDir, "input.bin");
    await writeFile(inPath, input.sourceBytes);
    const proc = Bun.spawn(
      [input.ffprobeBin, "-v", "quiet", "-print_format", "json", "-show_format", "-show_streams", inPath],
      { stdout: "pipe", stderr: "pipe" },
    );
    const exitCode = await proc.exited;
    if (exitCode !== 0) {
      const stderr = await new Response(proc.stderr).text();
      throw new AppError(`ffprobe failed: ${stderr.trim() || `exit ${exitCode}`}`, 502, "MEDIA_FFPROBE_FAILED");
    }
    const raw = await new Response(proc.stdout).text();
    const parsed = JSON.parse(raw || "{}") as Record<string, unknown>;
    return parsed;
  } finally {
    await rm(workDir, { recursive: true, force: true }).catch(() => undefined);
  }
}

async function runAudioTranscodeOperation(input: {
  sourceBytes: Uint8Array;
  operation: MediaPipelineOperation;
  ffmpegBin: string;
}): Promise<{ bytes: Uint8Array; contentType: string; ext: string }> {
  const workDir = await mkdtemp(join(tmpdir(), "supacloud-audio-"));
  try {
    const inPath = join(workDir, "input.bin");
    const fmt = input.operation.audio_format ?? "mp3";
    const ext = fmt === "aac" ? "m4a" : fmt === "opus" ? "ogg" : fmt;
    const outPath = join(workDir, `output.${ext}`);
    await writeFile(inPath, input.sourceBytes);

    const args = [input.ffmpegBin, "-y", "-i", inPath, "-vn"];
    if (input.operation.bitrate_kbps) {
      args.push("-b:a", `${Math.max(24, Math.min(512, Math.trunc(input.operation.bitrate_kbps)))}k`);
    }
    if (input.operation.sample_rate) {
      args.push("-ar", String(Math.max(8_000, Math.min(96_000, Math.trunc(input.operation.sample_rate)))));
    }
    if (input.operation.channels) {
      args.push("-ac", String(Math.max(1, Math.min(8, Math.trunc(input.operation.channels)))));
    }
    args.push(outPath);

    const proc = Bun.spawn(args, { stdout: "pipe", stderr: "pipe" });
    const exitCode = await proc.exited;
    if (exitCode !== 0) {
      const stderr = await new Response(proc.stderr).text();
      throw new AppError(`ffmpeg audio transcode failed: ${stderr.trim() || `exit ${exitCode}`}`, 502, "MEDIA_FFMPEG_FAILED");
    }
    const bytes = new Uint8Array(await readFile(outPath));
    const contentType = fmt === "mp3"
      ? "audio/mpeg"
      : fmt === "aac"
        ? "audio/mp4"
        : fmt === "opus"
          ? "audio/ogg"
          : "audio/wav";
    return { bytes, contentType, ext };
  } finally {
    await rm(workDir, { recursive: true, force: true }).catch(() => undefined);
  }
}

async function runVideoHlsOperation(input: {
  sourceBytes: Uint8Array;
  operation: MediaPipelineOperation;
  ffmpegBin: string;
}): Promise<{
  playlist: { filename: string; bytes: Uint8Array; contentType: string };
  segments: Array<{ filename: string; bytes: Uint8Array; contentType: string }>;
}> {
  const workDir = await mkdtemp(join(tmpdir(), "supacloud-hls-"));
  try {
    const inPath = join(workDir, "input.bin");
    const segSec = Math.max(1, Math.min(30, Math.trunc(input.operation.hls_segment_seconds ?? 6)));
    const playlistPath = join(workDir, "index.m3u8");
    const segPattern = join(workDir, "seg_%03d.ts");
    await writeFile(inPath, input.sourceBytes);

    const proc = Bun.spawn(
      [
        input.ffmpegBin,
        "-y",
        "-i",
        inPath,
        "-c:v",
        "libx264",
        "-preset",
        "veryfast",
        "-c:a",
        "aac",
        "-f",
        "hls",
        "-hls_time",
        String(segSec),
        "-hls_playlist_type",
        "vod",
        "-hls_segment_filename",
        segPattern,
        playlistPath,
      ],
      { stdout: "pipe", stderr: "pipe" },
    );
    const exitCode = await proc.exited;
    if (exitCode !== 0) {
      const stderr = await new Response(proc.stderr).text();
      throw new AppError(`ffmpeg HLS packaging failed: ${stderr.trim() || `exit ${exitCode}`}`, 502, "MEDIA_FFMPEG_FAILED");
    }

    const files = await readdir(workDir);
    const playlistBytes = new Uint8Array(await readFile(playlistPath));
    const segments: Array<{ filename: string; bytes: Uint8Array; contentType: string }> = [];
    for (const file of files.sort()) {
      if (file.endsWith(".ts")) {
        segments.push({
          filename: file,
          bytes: new Uint8Array(await readFile(join(workDir, file))),
          contentType: "video/mp2t",
        });
      }
    }
    return {
      playlist: { filename: "index.m3u8", bytes: playlistBytes, contentType: "application/vnd.apple.mpegurl" },
      segments,
    };
  } finally {
    await rm(workDir, { recursive: true, force: true }).catch(() => undefined);
  }
}

export interface MediaSttResult {
  text: string;
  language?: string | null;
  duration_seconds?: number | null;
  segments?: Array<Record<string, unknown>>;
  model: string;
}

export interface PdfPreviewResult {
  bytes: Uint8Array;
  contentType: string;
  totalPages?: number;
}

export async function runPdfPreviewOperation(input: {
  bytes: Uint8Array;
  page: number;
  dpi: number;
  format: "png" | "webp" | "jpg";
  width?: number;
  height?: number;
}): Promise<PdfPreviewResult> {
  const normalizedFormat = input.format === "jpg" ? "jpeg" : input.format;
  const transformRequest = buildImageTransformRequest({
    format: normalizedFormat,
    ...(input.width !== undefined ? { width: input.width } : {}),
    ...(input.height !== undefined ? { height: input.height } : {}),
    ...(input.width !== undefined || input.height !== undefined ? { resize: "contain" } : {}),
  });
  const res = await runPdfPageTransform(input.bytes, input.page, input.dpi, transformRequest);
  if (!res.ok) {
    const errText = await res.text().catch(() => "");
    throw new AppError(
      `PDF preview rendering failed: ${errText || `status ${res.status}`}`,
      res.status >= 400 && res.status < 500 ? res.status : 502,
      "MEDIA_PDF_PREVIEW_FAILED",
    );
  }
  const bytes = new Uint8Array(await res.arrayBuffer());
  const rawPageCount = Number(res.headers.get("x-pdf-page-count") || "");
  const totalPages = Number.isInteger(rawPageCount) && rawPageCount >= 1 ? rawPageCount : undefined;
  const contentType = imageTransformOutputContentType(res, transformRequest, `image/${normalizedFormat}`)
    || `image/${normalizedFormat}`;
  return { bytes, contentType, totalPages };
}

export interface MediaSecurityPipelineDependencies {
  db?: SQL;
  findProject?: (ref: string) => Promise<Project | null>;
  downloadFromStorage?: (projectRef: string, bucket: string, path: string) => Promise<{ bytes: Uint8Array; contentType?: string }>;
  uploadToStorage?: (projectRef: string, bucket: string, path: string, data: Uint8Array, contentType: string) => Promise<boolean>;
  clamdScanner?: (bytes: Uint8Array) => Promise<{ clean: boolean; signature?: string }>;
  ffmpegRunner?: typeof runFfmpegOperation;
  ffprobeRunner?: typeof runFfprobeOperation;
  audioTranscodeRunner?: typeof runAudioTranscodeOperation;
  hlsRunner?: typeof runVideoHlsOperation;
  pdfPreviewRunner?: (input: {
    bytes: Uint8Array;
    page: number;
    dpi: number;
    format: "png" | "webp" | "jpg";
    width?: number;
    height?: number;
  }) => Promise<PdfPreviewResult>;
  sttRunner?: (input: {
    projectRef: string;
    bytes: Uint8Array;
    filename: string;
    language?: string;
    model?: string;
  }) => Promise<MediaSttResult>;
  searchIngestRunner?: (
    projectRef: string,
    collection: string,
    sourceId: string,
    text: string,
    metadata: Record<string, unknown>,
  ) => Promise<void>;
  enqueuePgmq?: (jobId: string, projectRef: string) => Promise<void>;
}

export class MediaSecurityPipelineService {
  private readonly schemaReadyByDb = new WeakMap<object, Promise<void>>();
  private readonly deps: MediaSecurityPipelineDependencies;

  constructor(deps: MediaSecurityPipelineDependencies = {}) {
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
      CREATE TABLE IF NOT EXISTS project_media_pipeline_jobs (
        id text PRIMARY KEY,
        project_ref text NOT NULL,
        source_bucket text NOT NULL,
        source_path text NOT NULL,
        operations jsonb NOT NULL DEFAULT '[]'::jsonb,
        status text NOT NULL CHECK (status IN ('queued', 'running', 'succeeded', 'quarantined', 'failed')),
        scan_verdict text,
        scan_findings jsonb NOT NULL DEFAULT '[]'::jsonb,
        outputs jsonb NOT NULL DEFAULT '[]'::jsonb,
        error_message text,
        attempt integer NOT NULL DEFAULT 0,
        idempotency_key text,
        created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
        updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
        completed_at timestamptz
      );
      CREATE UNIQUE INDEX IF NOT EXISTS idx_proj_media_jobs_idempotency
        ON project_media_pipeline_jobs (project_ref, idempotency_key)
        WHERE idempotency_key IS NOT NULL;
      CREATE INDEX IF NOT EXISTS idx_proj_media_jobs_project_created
        ON project_media_pipeline_jobs (project_ref, created_at DESC);
    `).then(() => undefined).catch((error: unknown) => {
      this.schemaReadyByDb.delete(this.db);
      throw error;
    });
    this.schemaReadyByDb.set(this.db, init);
    await init;
  }

  private mapJobRow(row: Record<string, unknown>): MediaPipelineJobRecord {
    return {
      id: String(row["id"]),
      project_ref: String(row["project_ref"]),
      source_bucket: String(row["source_bucket"]),
      source_path: String(row["source_path"]),
      operations: Array.isArray(row["operations"]) ? (row["operations"] as MediaPipelineOperation[]) : [],
      status: row["status"] as MediaJobStatus,
      scan_verdict: (row["scan_verdict"] as MediaSecurityVerdict | null) ?? null,
      scan_findings: Array.isArray(row["scan_findings"]) ? (row["scan_findings"] as MediaSecurityFinding[]) : [],
      outputs: Array.isArray(row["outputs"]) ? (row["outputs"] as Array<Record<string, unknown>>) : [],
      error_message: typeof row["error_message"] === "string" ? row["error_message"] : null,
      attempt: Number(row["attempt"] ?? 0),
      idempotency_key: typeof row["idempotency_key"] === "string" ? row["idempotency_key"] : null,
      created_at: new Date(row["created_at"] as string | number | Date).toISOString(),
      updated_at: new Date(row["updated_at"] as string | number | Date).toISOString(),
      completed_at: row["completed_at"]
        ? new Date(row["completed_at"] as string | number | Date).toISOString()
        : null,
    };
  }

  private async downloadObject(projectRef: string, bucket: string, path: string): Promise<{ bytes: Uint8Array; contentType?: string }> {
    if (this.deps.downloadFromStorage) {
      return await this.deps.downloadFromStorage(projectRef, bucket, path);
    }
    const response = await StorageService.getDownloadResponse(projectRef, bucket, path);
    if (!response || !response.ok) {
      throw new NotFoundError("Storage object", `${bucket}/${path}`);
    }
    const buf = new Uint8Array(await response.arrayBuffer());
    return {
      bytes: buf,
      contentType: response.headers.get("content-type") ?? undefined,
    };
  }

  private async uploadObject(
    projectRef: string,
    bucket: string,
    path: string,
    data: Uint8Array,
    contentType: string,
  ): Promise<boolean> {
    if (this.deps.uploadToStorage) {
      return await this.deps.uploadToStorage(projectRef, bucket, path, data, contentType);
    }
    return await StorageService.uploadFile(projectRef, bucket, path, Buffer.from(data), contentType);
  }

  private async bestEffortEnqueuePgmq(jobId: string, projectRef: string): Promise<void> {
    if (this.deps.enqueuePgmq) {
      await this.deps.enqueuePgmq(jobId, projectRef);
      return;
    }
    try {
      await this.db`
        SELECT CASE
          WHEN to_regprocedure('pgmq.send(text,jsonb)') IS NOT NULL
          THEN pgmq.send('supacloud_media_jobs', ${JSON.stringify({ job_id: jobId, project_ref: projectRef })}::text::jsonb)
          ELSE NULL
        END
      `;
    } catch {
      // Optional PGMQ best-effort dispatch; DB job row remains source of truth
    }
  }

  async scanDirect(
    projectRef: string,
    input: {
      bucket?: string;
      path?: string;
      content_base64?: string;
      declared_content_type?: string;
      filename?: string;
    },
  ): Promise<MediaSecurityScanResult> {
    await this.getProjectOrThrow(projectRef);
    let bytes: Uint8Array;
    let declared = input.declared_content_type;
    if (input.bucket && input.path) {
      const target = sanitizeStorageTarget(input.bucket, input.path);
      const downloaded = await this.downloadObject(projectRef, target.bucket, target.path);
      bytes = downloaded.bytes;
      declared = declared ?? downloaded.contentType;
    } else if (input.content_base64) {
      bytes = new Uint8Array(Buffer.from(input.content_base64, "base64"));
    } else {
      throw new ValidationError("scan requires either (bucket + path) or content_base64");
    }

    return await inspectMediaSecurity({
      bytes,
      declaredContentType: declared,
      filename: input.filename ?? input.path ?? null,
      clamdScanner: this.deps.clamdScanner,
    });
  }

  async submitJob(projectRef: string, input: SubmitMediaPipelineJobInput): Promise<MediaPipelineJobRecord> {
    await this.getProjectOrThrow(projectRef);
    await this.ensureSchema();
    const target = sanitizeStorageTarget(input.bucket, input.path);
    const operations: MediaPipelineOperation[] = input.operations && input.operations.length > 0
      ? input.operations
      : [{ type: "scan" }];

    for (const op of operations) {
      if (!MEDIA_PIPELINE_OPERATIONS.includes(op.type)) {
        throw new ValidationError(`Unsupported media pipeline operation: ${op.type}`);
      }
      if (op.target_bucket && op.target_path) {
        sanitizeStorageTarget(op.target_bucket, op.target_path);
      }
    }

    const idempotencyKey = input.idempotency_key?.trim() || null;
    if (idempotencyKey) {
      const existing = await this.db`
        SELECT * FROM project_media_pipeline_jobs
        WHERE project_ref = ${projectRef} AND idempotency_key = ${idempotencyKey}
        LIMIT 1
      `;
      if (existing[0]) {
        return this.mapJobRow(existing[0] as Record<string, unknown>);
      }
    }

    const jobId = `mjob_${randomUUID().replace(/-/g, "")}`;
    const rows = await this.db`
      INSERT INTO project_media_pipeline_jobs (
        id, project_ref, source_bucket, source_path, operations, status, idempotency_key
      )
      VALUES (
        ${jobId},
        ${projectRef},
        ${target.bucket},
        ${target.path},
        ${JSON.stringify(operations)}::text::jsonb,
        'queued',
        ${idempotencyKey}
      )
      RETURNING *
    `;
    const created = this.mapJobRow((rows[0] as Record<string, unknown>) ?? {});
    await this.bestEffortEnqueuePgmq(jobId, projectRef);

    if (input.process_immediately) {
      return await this.processJob(projectRef, jobId, input.declared_content_type);
    }
    return created;
  }

  async getJob(projectRef: string, jobId: string): Promise<MediaPipelineJobRecord> {
    await this.getProjectOrThrow(projectRef);
    await this.ensureSchema();
    const rows = await this.db`
      SELECT * FROM project_media_pipeline_jobs
      WHERE project_ref = ${projectRef} AND id = ${jobId}
      LIMIT 1
    `;
    const row = rows[0] as Record<string, unknown> | undefined;
    if (!row) throw new NotFoundError("Media pipeline job", jobId);
    return this.mapJobRow(row);
  }

  async listJobs(projectRef: string, limit = 50): Promise<MediaPipelineJobRecord[]> {
    await this.getProjectOrThrow(projectRef);
    await this.ensureSchema();
    const bounded = Math.min(Math.max(Math.trunc(limit), 1), 200);
    const rows = await this.db`
      SELECT * FROM project_media_pipeline_jobs
      WHERE project_ref = ${projectRef}
      ORDER BY created_at DESC
      LIMIT ${bounded}
    `;
    return (rows as unknown as Array<Record<string, unknown>>).map((row) => this.mapJobRow(row));
  }

  async processJob(
    projectRef: string,
    jobId: string,
    declaredContentType?: string,
  ): Promise<MediaPipelineJobRecord> {
    const job = await this.getJob(projectRef, jobId);
    await this.db`
      UPDATE project_media_pipeline_jobs
      SET status = 'running', attempt = attempt + 1, updated_at = NOW()
      WHERE project_ref = ${projectRef} AND id = ${jobId}
    `;

    try {
      const downloaded = await this.downloadObject(projectRef, job.source_bucket, job.source_path);
      let scanVerdict: MediaSecurityVerdict | null = job.scan_verdict;
      let scanFindings: MediaSecurityFinding[] = job.scan_findings;
      const outputs: Array<Record<string, unknown>> = [];

      for (const op of job.operations) {
        if (op.type === "scan") {
          const scan = await inspectMediaSecurity({
            bytes: downloaded.bytes,
            declaredContentType: declaredContentType ?? downloaded.contentType,
            filename: job.source_path,
            clamdScanner: this.deps.clamdScanner,
          });
          scanVerdict = scan.verdict;
          scanFindings = scan.findings;
          if (scan.verdict === "quarantined" || scan.verdict === "infected") {
            const rows = await this.db`
              UPDATE project_media_pipeline_jobs
              SET status = 'quarantined',
                  scan_verdict = ${scan.verdict},
                  scan_findings = ${JSON.stringify(scan.findings)}::text::jsonb,
                  outputs = ${JSON.stringify(outputs)}::text::jsonb,
                  updated_at = NOW(),
                  completed_at = NOW()
              WHERE project_ref = ${projectRef} AND id = ${jobId}
              RETURNING *
            `;
            return this.mapJobRow((rows[0] as Record<string, unknown>) ?? {});
          }
          outputs.push({
            operation: "scan",
            verdict: scan.verdict,
            detected_mime: scan.detected_mime,
            sha256: scan.sha256,
          });
          continue;
        }

        if (op.type === "strip_exif") {
          const detected = detectMagicMime(downloaded.bytes);
          const stripped = stripImageMetadata(downloaded.bytes, detected);
          const destBucket = op.target_bucket ?? job.source_bucket;
          const destPath = op.target_path ?? `${job.source_path}.clean`;
          const target = sanitizeStorageTarget(destBucket, destPath);
          await this.uploadObject(projectRef, target.bucket, target.path, stripped.bytes, detected);
          outputs.push({
            operation: "strip_exif",
            bucket: target.bucket,
            path: target.path,
            stripped_segments: stripped.strippedSegments,
            size_bytes: stripped.bytes.byteLength,
          });
          continue;
        }

        if (op.type === "pdf_preview") {
          const page = Math.max(1, Math.trunc(op.page ?? 1));
          const dpi = Math.min(600, Math.max(36, Math.trunc(op.dpi ?? 150)));
          const format: "png" | "webp" | "jpg" =
            op.format === "png" || op.format === "jpg" || op.format === "webp"
              ? op.format
              : "webp";
          const pdfRunner = this.deps.pdfPreviewRunner ?? runPdfPreviewOperation;
          const rendered = await pdfRunner({
            bytes: downloaded.bytes,
            page,
            dpi,
            format,
            width: op.width,
            height: op.height,
          });
          const destBucket = op.target_bucket ?? job.source_bucket;
          const destPath = op.target_path ?? `${job.source_path}.page-${page}.${format}`;
          const target = sanitizeStorageTarget(destBucket, destPath);
          await this.uploadObject(projectRef, target.bucket, target.path, rendered.bytes, rendered.contentType);
          outputs.push({
            operation: "pdf_preview",
            bucket: target.bucket,
            path: target.path,
            content_type: rendered.contentType,
            size_bytes: rendered.bytes.byteLength,
            pages: rendered.totalPages ?? countPdfPages(downloaded.bytes),
            page,
            dpi,
            detected_mime: detectMagicMime(downloaded.bytes),
          });
          continue;
        }

        if (op.type === "video_poster" || op.type === "video_transcode") {
          const ffmpegRunner = this.deps.ffmpegRunner ?? runFfmpegOperation;
          const ffmpegBin = resolveMediaBinary("SUPACLOUD_FFMPEG_BIN", "ffmpeg", "bin/ffmpeg");
          const rendered = await ffmpegRunner({
            sourceBytes: downloaded.bytes,
            operation: op,
            ffmpegBin,
          });
          const destBucket = op.target_bucket ?? job.source_bucket;
          const posterExt = op.format === "png" || op.format === "jpg" || op.format === "webp" ? op.format : "webp";
          const videoExt = op.format === "webm" ? "webm" : "mp4";
          const defaultSuffix = op.type === "video_poster" ? `.poster.${posterExt}` : `.transcoded.${videoExt}`;
          const destPath = op.target_path ?? `${job.source_path}${defaultSuffix}`;
          const target = sanitizeStorageTarget(destBucket, destPath);
          await this.uploadObject(projectRef, target.bucket, target.path, rendered.bytes, rendered.contentType);
          outputs.push({
            operation: op.type,
            bucket: target.bucket,
            path: target.path,
            content_type: rendered.contentType,
            size_bytes: rendered.bytes.byteLength,
          });
          continue;
        }

        if (op.type === "media_probe") {
          const ffprobeRunner = this.deps.ffprobeRunner ?? runFfprobeOperation;
          const ffprobeBin = resolveMediaBinary("SUPACLOUD_FFPROBE_BIN", "ffprobe", "bin/ffprobe");
          const probe = await ffprobeRunner({ sourceBytes: downloaded.bytes, ffprobeBin });
          outputs.push({
            operation: "media_probe",
            format: probe["format"] ?? {},
            streams: Array.isArray(probe["streams"]) ? probe["streams"] : [],
          });
          continue;
        }

        if (op.type === "audio_transcode") {
          const audioRunner = this.deps.audioTranscodeRunner ?? runAudioTranscodeOperation;
          const ffmpegBin = resolveMediaBinary("SUPACLOUD_FFMPEG_BIN", "ffmpeg", "bin/ffmpeg");
          const rendered = await audioRunner({
            sourceBytes: downloaded.bytes,
            operation: op,
            ffmpegBin,
          });
          const destBucket = op.target_bucket ?? job.source_bucket;
          const destPath = op.target_path ?? `${job.source_path}.${rendered.ext}`;
          const target = sanitizeStorageTarget(destBucket, destPath);
          await this.uploadObject(projectRef, target.bucket, target.path, rendered.bytes, rendered.contentType);
          outputs.push({
            operation: "audio_transcode",
            bucket: target.bucket,
            path: target.path,
            content_type: rendered.contentType,
            size_bytes: rendered.bytes.byteLength,
          });
          continue;
        }

        if (op.type === "video_hls") {
          const hlsRunner = this.deps.hlsRunner ?? runVideoHlsOperation;
          const ffmpegBin = resolveMediaBinary("SUPACLOUD_FFMPEG_BIN", "ffmpeg", "bin/ffmpeg");
          const packaged = await hlsRunner({
            sourceBytes: downloaded.bytes,
            operation: op,
            ffmpegBin,
          });
          const destBucket = op.target_bucket ?? job.source_bucket;
          const basePrefix = (op.target_path ?? `${job.source_path}.hls`).replace(/\/+$/, "");
          const playlistTarget = sanitizeStorageTarget(destBucket, `${basePrefix}/${packaged.playlist.filename}`);
          await this.uploadObject(
            projectRef,
            playlistTarget.bucket,
            playlistTarget.path,
            packaged.playlist.bytes,
            packaged.playlist.contentType,
          );
          const segmentPaths: string[] = [];
          for (const seg of packaged.segments) {
            const segTarget = sanitizeStorageTarget(destBucket, `${basePrefix}/${seg.filename}`);
            await this.uploadObject(projectRef, segTarget.bucket, segTarget.path, seg.bytes, seg.contentType);
            segmentPaths.push(segTarget.path);
          }
          outputs.push({
            operation: "video_hls",
            bucket: playlistTarget.bucket,
            playlist_path: playlistTarget.path,
            segment_count: segmentPaths.length,
            segments: segmentPaths,
          });
          continue;
        }

        if (op.type === "audio_transcribe") {
          const sttResult = this.deps.sttRunner
            ? await this.deps.sttRunner({
                projectRef,
                bytes: downloaded.bytes,
                filename: job.source_path,
                language: op.language,
                model: op.model,
              })
            : await this.runDefaultStt(projectRef, {
                bytes: downloaded.bytes,
                filename: job.source_path,
                language: op.language,
                model: op.model,
              });

          let savedTarget: { bucket: string; path: string } | undefined;
          if (op.target_bucket || op.target_path) {
            const target = sanitizeStorageTarget(
              op.target_bucket ?? job.source_bucket,
              op.target_path ?? `${job.source_path}.transcript.json`,
            );
            const payload = Buffer.from(JSON.stringify(sttResult, null, 2), "utf8");
            await this.uploadObject(projectRef, target.bucket, target.path, payload, "application/json");
            savedTarget = { bucket: target.bucket, path: target.path };
          }

          if (op.search_collection && sttResult.text.trim()) {
            const sourceId = `${job.source_bucket}/${job.source_path}`;
            const meta = {
              media_job_id: job.id,
              source_bucket: job.source_bucket,
              source_path: job.source_path,
              language: sttResult.language ?? null,
              model: sttResult.model,
            };
            if (this.deps.searchIngestRunner) {
              await this.deps.searchIngestRunner(projectRef, op.search_collection, sourceId, sttResult.text, meta);
            } else {
              await hybridSearchService.indexDocuments(projectRef, op.search_collection, [
                { source_id: sourceId, content: sttResult.text, metadata: meta },
              ]);
            }
          }

          outputs.push({
            operation: "audio_transcribe",
            model: sttResult.model,
            language: sttResult.language ?? null,
            char_count: sttResult.text.length,
            text: sttResult.text,
            ...(savedTarget ? { storage: savedTarget } : {}),
            ...(op.search_collection ? { search_collection: op.search_collection } : {}),
          });
        }
      }

      const rows = await this.db`
        UPDATE project_media_pipeline_jobs
        SET status = 'succeeded',
            scan_verdict = ${scanVerdict},
            scan_findings = ${JSON.stringify(scanFindings)}::text::jsonb,
            outputs = ${JSON.stringify(outputs)}::text::jsonb,
            updated_at = NOW(),
            completed_at = NOW()
        WHERE project_ref = ${projectRef} AND id = ${jobId}
        RETURNING *
      `;
      return this.mapJobRow((rows[0] as Record<string, unknown>) ?? {});
    } catch (error: unknown) {
      const msg = error instanceof Error ? error.message : String(error);
      await this.db`
        UPDATE project_media_pipeline_jobs
        SET status = 'failed',
            error_message = ${msg},
            updated_at = NOW(),
            completed_at = NOW()
        WHERE project_ref = ${projectRef} AND id = ${jobId}
      `.catch(() => undefined);
      throw error;
    }
  }

  private async runDefaultStt(
    projectRef: string,
    input: { bytes: Uint8Array; filename: string; language?: string; model?: string },
  ): Promise<MediaSttResult> {
    const project = await this.getProjectOrThrow(projectRef);
    const aiConfig = normalizeProjectAiGatewayConfig(normalizeProjectConfig(project.config)["ai_gateway"]);
    const provider = aiConfig.providers[aiConfig.default_provider];
    if (!aiConfig.enabled || !provider) {
      throw new AppError("AI Gateway STT provider is not configured on this project", 400, "MEDIA_STT_UNCONFIGURED");
    }
    const apiKey = await readManagedControlSecret(this.db, {
      projectRef,
      scope: "ai-provider",
      name: provider.secret_name,
    });
    if (!apiKey) {
      throw new AppError(`AI provider '${provider.name}' secret missing for STT`, 400, "MEDIA_STT_KEY_MISSING");
    }
    const model = input.model?.trim() || "whisper-1";
    const form = new FormData();
    form.append("model", model);
    if (input.language) form.append("language", input.language);
    form.append(
      "file",
      new Blob([Buffer.from(input.bytes)], { type: detectMagicMime(input.bytes) }),
      input.filename.split("/").pop() || "audio.bin",
    );

    const url = `${provider.base_url.replace(/\/+$/, "")}/audio/transcriptions`;
    let res: Response;
    try {
      res = await egressProxyService.fetch(
        projectRef,
        "ai_gateway",
        url,
        {
          method: "POST",
          headers: { authorization: `Bearer ${apiKey}` },
          body: form,
        },
        { timeoutMs: 60_000 },
      );
    } catch (error: unknown) {
      if (error instanceof EgressPolicyError) {
        throw new AppError(error.message, error.statusCode, error.code);
      }
      throw error;
    }
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      throw new AppError(`Upstream STT failed (${res.status}): ${text.slice(0, 300)}`, 502, "MEDIA_STT_FAILED");
    }
    const parsed = (await res.json()) as Record<string, unknown>;
    return {
      text: typeof parsed["text"] === "string" ? parsed["text"] : "",
      language: typeof parsed["language"] === "string" ? parsed["language"] : (input.language ?? null),
      duration_seconds: typeof parsed["duration"] === "number" ? parsed["duration"] : null,
      segments: Array.isArray(parsed["segments"]) ? (parsed["segments"] as Array<Record<string, unknown>>) : undefined,
      model,
    };
  }

  async claimNextQueuedJobs(limit = 4): Promise<Array<{ project_ref: string; id: string }>> {
    await this.ensureSchema();
    const safeLimit = Math.max(1, Math.min(20, Math.trunc(limit)));
    const rows = await this.db`
      SELECT project_ref, id
      FROM project_media_pipeline_jobs
      WHERE status = 'queued'
      ORDER BY created_at ASC
      LIMIT ${safeLimit}
    `;
    return (rows as unknown as Array<Record<string, unknown>>).map((row) => ({
      project_ref: String(row["project_ref"]),
      id: String(row["id"]),
    }));
  }
}

export const mediaSecurityPipelineService = new MediaSecurityPipelineService();

export const mediaPipelineInternals = {
  detectMagicMime,
  inspectZipBomb,
  inspectSvgSafety,
  inspectMediaSecurity,
  stripImageMetadata,
  scanBufferWithClamd,
};

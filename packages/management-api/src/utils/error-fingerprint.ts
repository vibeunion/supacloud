import { createHash } from "node:crypto";
import { redactAuditText, redactAuditValue } from "../services/audit.service";

export type StackFrame = {
  filename: string;
  function: string;
  line: number | null;
  col: number | null;
  in_app: boolean;
};

const UUID_RE = /\b[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\b/gi;
const HEX_RE = /\b0x[0-9a-f]{4,}\b|\b[0-9a-f]{24,}\b/gi;
const ISO_TS_RE = /\b\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z?\b/g;
const EMAIL_RE = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g;
const IP_RE = /\b\d{1,3}(?:\.\d{1,3}){3}\b/g;
const NUM_RE = /\b\d{2,}\b/g;

export function normalizeErrorMessage(raw: string): string {
  return redactAuditText(raw)
    .replace(UUID_RE, "<uuid>")
    .replace(ISO_TS_RE, "<ts>")
    .replace(EMAIL_RE, "<email>")
    .replace(IP_RE, "<ip>")
    .replace(HEX_RE, "<hex>")
    .replace(NUM_RE, "<num>")
    .replace(/\s+/g, " ")
    .trim();
}

function isLibraryFrame(filename: string): boolean {
  return filename.includes("node_modules")
    || filename.startsWith("node:")
    || filename.startsWith("bun:")
    || filename.includes("internal/");
}

export function parseStackFrames(stack: string | null | undefined, maxFrames = 32): StackFrame[] {
  if (!stack || typeof stack !== "string") return [];
  const frames: StackFrame[] = [];
  const lines = stack.split(/\r?\n/);
  for (const rawLine of lines) {
    if (frames.length >= maxFrames) break;
    const line = rawLine.trim();
    // Match V8/Bun stack lines:
    //   at fnName (/path/file.ts:12:34)
    //   at /path/file.ts:12:34
    //   fnName@https://host/bundle.js:12:34
    let match = line.match(/^at\s+(?:async\s+)?(.+?)\s+\((.+?):(\d+):(\d+)\)$/);
    if (match) {
      const filename = redactAuditText(match[2]);
      frames.push({
        function: match[1],
        filename,
        line: Number.parseInt(match[3], 10),
        col: Number.parseInt(match[4], 10),
        in_app: !isLibraryFrame(filename),
      });
      continue;
    }
    match = line.match(/^at\s+(?:async\s+)?(.+?):(\d+):(\d+)$/);
    if (match) {
      const filename = redactAuditText(match[1]);
      frames.push({
        function: "<anonymous>",
        filename,
        line: Number.parseInt(match[2], 10),
        col: Number.parseInt(match[3], 10),
        in_app: !isLibraryFrame(filename),
      });
      continue;
    }
    match = line.match(/^([^@\s]+)@(.+?):(\d+):(\d+)$/);
    if (match) {
      const filename = redactAuditText(match[2]);
      frames.push({
        function: match[1] || "<anonymous>",
        filename,
        line: Number.parseInt(match[3], 10),
        col: Number.parseInt(match[4], 10),
        in_app: !isLibraryFrame(filename),
      });
    }
  }
  return frames;
}

export function computeErrorFingerprint(input: {
  source: string;
  service: string;
  errorType: string;
  message: string;
  frames: StackFrame[];
}): {
  fingerprint: string;
  title: string;
  culprit: string;
  normalizedMessage: string;
} {
  const normalizedMessage = normalizeErrorMessage(input.message);
  const inAppFrames = input.frames.filter((frame) => frame.in_app);
  const selectedFrames = (inAppFrames.length > 0 ? inAppFrames : input.frames).slice(0, 3);
  const frameSignature = selectedFrames
    .map((f) => `${f.filename}:${f.function}:${f.line ?? 0}`)
    .join("|");

  const basis = frameSignature
    ? `${input.source}|${input.service}|${input.errorType}|${frameSignature}`
    : `${input.source}|${input.service}|${input.errorType}|${normalizedMessage}`;

  const fingerprint = createHash("sha256").update(basis, "utf8").digest("hex");
  const safeMsg = redactAuditText(input.message).slice(0, 160);
  const title = `${input.errorType}: ${safeMsg}`.slice(0, 200);
  const topFrame = selectedFrames[0];
  const culprit = topFrame
    ? `${topFrame.function} (${topFrame.filename}${topFrame.line ? `:${topFrame.line}` : ""})`
    : input.service;

  return {
    fingerprint,
    title,
    culprit: culprit.slice(0, 200),
    normalizedMessage,
  };
}

export function sanitizeErrorContext(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  return redactAuditValue(value) as Record<string, unknown>;
}

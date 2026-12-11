import { createHash, createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import type { SQL } from "bun";
import { sql, type Project } from "../db";
import { projectRepository } from "../repositories/project.repository";
import { sanitizeStorageTarget } from "./document-render.service";
import {
  inspectMediaSecurity,
  type MediaSecurityScanResult,
} from "./media-security-pipeline.service";
import {
  readManagedControlSecret,
  storeManagedControlSecret,
} from "./project-control-secrets.service";
import { StorageService } from "./storage.service";
import { AuthError, NotFoundError, ValidationError } from "../utils/errors";

export type EmailAuthOutcome = "pass" | "fail" | "softfail" | "neutral" | "none" | "unknown";

export interface EmailAuthResults {
  spf: EmailAuthOutcome;
  dkim: EmailAuthOutcome;
  dmarc: EmailAuthOutcome;
  raw?: string;
}

export interface ParsedEmailAttachment {
  filename: string;
  content_type: string;
  content_id: string | null;
  content_bytes: Uint8Array;
  size_bytes: number;
  sha256: string;
}

export interface ParsedInboundEmail {
  message_id: string | null;
  in_reply_to: string | null;
  from_address: string;
  to_addresses: string[];
  cc_addresses: string[];
  subject: string;
  date: string | null;
  text_body: string | null;
  html_body: string | null;
  headers: Record<string, string>;
  auth_results: EmailAuthResults;
  attachments: ParsedEmailAttachment[];
}

export interface StoredAttachmentReceipt {
  filename: string;
  content_type: string;
  size_bytes: number;
  sha256: string;
  storage_bucket: string;
  storage_path: string | null;
  quarantined: boolean;
  scan_verdict: MediaSecurityScanResult["verdict"] | "skipped";
  findings: MediaSecurityScanResult["findings"];
}

export interface InboundEmailRouteRecord {
  id: string;
  project_ref: string;
  route_name: string;
  recipient_pattern: string;
  target_function: string | null;
  storage_bucket: string;
  scan_attachments: boolean;
  require_dmarc_pass: boolean;
  allowed_senders: string[];
  blocked_senders: string[];
  signing_secret_name: string | null;
  enabled: boolean;
  created_at: string;
  updated_at: string;
}

export interface InboundEmailRecord {
  id: string;
  project_ref: string;
  route_id: string | null;
  route_name: string | null;
  message_id: string | null;
  from_address: string;
  to_addresses: string[];
  subject: string;
  auth_results: EmailAuthResults;
  text_body: string | null;
  html_body: string | null;
  attachments: StoredAttachmentReceipt[];
  headers: Record<string, string>;
  status: "queued" | "dispatched" | "quarantined" | "rejected" | "failed";
  target_function: string | null;
  response_status: number | null;
  error_message: string | null;
  received_at: string;
  dispatched_at: string | null;
  updated_at: string;
}

export interface UpsertInboundEmailRouteInput {
  route_name: string;
  recipient_pattern: string;
  target_function?: string | null;
  storage_bucket?: string;
  scan_attachments?: boolean;
  require_dmarc_pass?: boolean;
  allowed_senders?: string[];
  blocked_senders?: string[];
  signing_secret?: string;
  signing_secret_name?: string | null;
  enabled?: boolean;
}

export interface IngestInboundEmailInput {
  raw_mime?: string;
  from?: string;
  to?: string | string[];
  subject?: string;
  text?: string;
  html?: string;
  headers?: Record<string, string>;
  attachments?: Array<{
    filename: string;
    content_type?: string;
    content_base64: string;
    content_id?: string | null;
  }>;
  signature?: string;
  route_name?: string;
  dispatch_immediately?: boolean;
}

export interface InboundEmailDependencies {
  db?: SQL;
  findProject?: (ref: string) => Promise<Project | null>;
  readSecret?: (projectRef: string, scope: "inbound-email", name: string) => Promise<string | null>;
  writeSecret?: (projectRef: string, scope: "inbound-email", name: string, value: string) => Promise<void>;
  uploadStorage?: (
    projectRef: string,
    bucket: string,
    path: string,
    data: Uint8Array,
    contentType: string,
  ) => Promise<boolean>;
  scanBytes?: (input: {
    bytes: Uint8Array;
    declaredContentType?: string | null;
    filename?: string;
  }) => Promise<MediaSecurityScanResult>;
  invokeFunction?: (
    projectRef: string,
    functionName: string,
    payload: Record<string, unknown>,
    emailId: string,
  ) => Promise<{ ok: boolean; status: number; error?: string }>;
  edgeFunctionBaseUrl?: string;
  now?: () => number;
}

const ROUTE_NAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;

export function decodeRfc2047Words(input: string): string {
  return input.replace(/=\?([^?]+)\?([BQ])\?([^?]*)\?=/gi, (_match, _charset: string, enc: string, text: string) => {
    try {
      if (enc.toUpperCase() === "B") {
        return Buffer.from(text, "base64").toString("utf8");
      }
      // Quoted-printable in RFC 2047 maps '_' to space
      const bytes = decodeQuotedPrintable(text.replace(/_/g, " "));
      return Buffer.from(bytes).toString("utf8");
    } catch {
      return text;
    }
  });
}

export function decodeQuotedPrintable(input: string): Uint8Array {
  const unfolded = input.replace(/=\r?\n/g, "");
  const out: number[] = [];
  for (let i = 0; i < unfolded.length; i += 1) {
    if (
      unfolded[i] === "="
      && i + 2 < unfolded.length
      && /^[0-9a-fA-F]{2}$/.test(unfolded.slice(i + 1, i + 3))
    ) {
      out.push(Number.parseInt(unfolded.slice(i + 1, i + 3), 16));
      i += 2;
    } else {
      const charCode = unfolded.charCodeAt(i);
      if (charCode < 0x80) {
        out.push(charCode);
      } else {
        const utf8 = Buffer.from(unfolded[i]!, "utf8");
        for (const b of utf8) out.push(b);
      }
    }
  }
  return new Uint8Array(out);
}

function parseHeaderBlock(rawHeaders: string): Record<string, string> {
  const unfolded = rawHeaders.replace(/\r?\n[ \t]+/g, " ");
  const headers: Record<string, string> = {};
  for (const line of unfolded.split(/\r?\n/)) {
    const colonIdx = line.indexOf(":");
    if (colonIdx <= 0) continue;
    const key = line.slice(0, colonIdx).trim().toLowerCase();
    const rawVal = line.slice(colonIdx + 1).trim();
    const decoded = decodeRfc2047Words(rawVal);
    headers[key] = headers[key] ? `${headers[key]}, ${decoded}` : decoded;
  }
  return headers;
}

function splitHeaderAndBody(rawPart: string): { rawHeaders: string; body: string } {
  const crlfIdx = rawPart.indexOf("\r\n\r\n");
  const lfIdx = rawPart.indexOf("\n\n");
  if (crlfIdx !== -1 && (lfIdx === -1 || crlfIdx < lfIdx)) {
    return {
      rawHeaders: rawPart.slice(0, crlfIdx),
      body: rawPart.slice(crlfIdx + 4),
    };
  }
  if (lfIdx !== -1) {
    return {
      rawHeaders: rawPart.slice(0, lfIdx),
      body: rawPart.slice(lfIdx + 2),
    };
  }
  return { rawHeaders: rawPart, body: "" };
}

function parseContentTypeParams(contentTypeHeader: string | undefined): {
  mimeType: string;
  boundary: string | null;
  name: string | null;
  charset: string;
} {
  if (!contentTypeHeader) {
    return { mimeType: "text/plain", boundary: null, name: null, charset: "utf-8" };
  }
  const parts = contentTypeHeader.split(";").map((p) => p.trim());
  const mimeType = (parts[0] || "text/plain").toLowerCase();
  let boundary: string | null = null;
  let name: string | null = null;
  let charset = "utf-8";

  for (const part of parts.slice(1)) {
    const eqIdx = part.indexOf("=");
    if (eqIdx <= 0) continue;
    const key = part.slice(0, eqIdx).trim().toLowerCase();
    let val = part.slice(eqIdx + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    if (key === "boundary") boundary = val;
    if (key === "name" || key === "filename") name = decodeRfc2047Words(val);
    if (key === "charset") charset = val.toLowerCase();
  }
  return { mimeType, boundary, name, charset };
}

function extractDispositionFilename(dispositionHeader: string | undefined): {
  isAttachment: boolean;
  filename: string | null;
} {
  if (!dispositionHeader) return { isAttachment: false, filename: null };
  const lower = dispositionHeader.toLowerCase();
  const isAttachment = lower.startsWith("attachment") || lower.includes("filename=");
  const filenameMatch = /filename\*?=(?:utf-8''|")?([^";\r\n]+)"?/i.exec(dispositionHeader);
  const filename = filenameMatch?.[1]
    ? decodeRfc2047Words(decodeURIComponentSafe(filenameMatch[1].trim()))
    : null;
  return { isAttachment, filename };
}

function decodeURIComponentSafe(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function decodeEmailAddresses(raw: string | undefined): string[] {
  if (!raw) return [];
  const results: string[] = [];
  for (const segment of raw.split(",")) {
    const trimmed = segment.trim();
    if (!trimmed) continue;
    const angleMatch = /<([^>]+)>/.exec(trimmed);
    const email = (angleMatch?.[1] ?? trimmed).trim().toLowerCase();
    if (email && email.includes("@")) {
      results.push(email);
    }
  }
  return [...new Set(results)];
}

function normalizeEmailOutcome(raw: string | undefined): EmailAuthOutcome {
  const v = raw?.trim().toLowerCase();
  if (v === "pass" || v === "fail" || v === "softfail" || v === "neutral" || v === "none") {
    return v;
  }
  return "unknown";
}

export function parseEmailAuthResults(
  authHeader: string | undefined,
  receivedSpfHeader?: string,
): EmailAuthResults {
  const combined = authHeader ?? "";
  const spfMatch = /\bspf=([a-z]+)/i.exec(combined);
  const dkimMatch = /\bdkim=([a-z]+)/i.exec(combined);
  const dmarcMatch = /\bdmarc=([a-z]+)/i.exec(combined);
  let spf = normalizeEmailOutcome(spfMatch?.[1]);
  if (spf === "unknown" && receivedSpfHeader) {
    const rspf = /^\s*([a-z]+)/i.exec(receivedSpfHeader);
    spf = normalizeEmailOutcome(rspf?.[1]);
  }
  return {
    spf,
    dkim: normalizeEmailOutcome(dkimMatch?.[1]),
    dmarc: normalizeEmailOutcome(dmarcMatch?.[1]),
    ...(combined ? { raw: combined.slice(0, 500) } : {}),
  };
}

function decodePartTransferBytes(body: string, encodingHeader: string | undefined): Uint8Array {
  const encoding = (encodingHeader ?? "7bit").trim().toLowerCase();
  if (encoding === "base64") {
    const cleaned = body.replace(/\s+/g, "");
    return new Uint8Array(Buffer.from(cleaned, "base64"));
  }
  if (encoding === "quoted-printable") {
    return decodeQuotedPrintable(body);
  }
  return new Uint8Array(Buffer.from(body, "utf8"));
}

function splitMultipartBody(body: string, boundary: string): string[] {
  const marker = `--${boundary}`;
  const segments = body.split(marker);
  const parts: string[] = [];
  for (let i = 1; i < segments.length; i += 1) {
    let seg = segments[i]!;
    if (seg.startsWith("--")) break; // closing boundary `--boundary--`
    if (seg.startsWith("\r\n")) seg = seg.slice(2);
    else if (seg.startsWith("\n")) seg = seg.slice(1);
    if (seg.endsWith("\r\n")) seg = seg.slice(0, -2);
    else if (seg.endsWith("\n")) seg = seg.slice(0, -1);
    if (seg.length > 0) parts.push(seg);
  }
  return parts;
}

export function parseRawMimeEmail(raw: string | Uint8Array): ParsedInboundEmail {
  const text = typeof raw === "string" ? raw : Buffer.from(raw).toString("utf8");
  const { rawHeaders, body } = splitHeaderAndBody(text);
  const headers = parseHeaderBlock(rawHeaders);

  const fromList = decodeEmailAddresses(headers["from"]);
  const fromAddress = fromList[0] ?? (headers["from"]?.trim().toLowerCase() || "unknown@invalid");
  const toAddresses = decodeEmailAddresses(headers["to"] ?? headers["delivered-to"]);
  const ccAddresses = decodeEmailAddresses(headers["cc"]);
  const subject = headers["subject"] ?? "";
  const messageId = headers["message-id"] ?? null;
  const inReplyTo = headers["in-reply-to"] ?? null;
  const date = headers["date"] ?? null;
  const authResults = parseEmailAuthResults(headers["authentication-results"], headers["received-spf"]);

  let textBody: string | null = null;
  let htmlBody: string | null = null;
  const attachments: ParsedEmailAttachment[] = [];

  const visitPart = (partHeaders: Record<string, string>, partBody: string, depth: number): void => {
    if (depth > 8) return;
    const ct = parseContentTypeParams(partHeaders["content-type"]);
    if (ct.mimeType.startsWith("multipart/") && ct.boundary) {
      const childSegments = splitMultipartBody(partBody, ct.boundary);
      for (const seg of childSegments) {
        const split = splitHeaderAndBody(seg);
        const childHeaders = parseHeaderBlock(split.rawHeaders);
        visitPart(childHeaders, split.body, depth + 1);
      }
      return;
    }

    const disp = extractDispositionFilename(partHeaders["content-disposition"]);
    const filename = disp.filename ?? ct.name;
    const decodedBytes = decodePartTransferBytes(partBody, partHeaders["content-transfer-encoding"]);

    if (disp.isAttachment || (filename && !ct.mimeType.startsWith("text/"))) {
      const safeFilename = filename || `attachment-${attachments.length + 1}.bin`;
      attachments.push({
        filename: safeFilename,
        content_type: ct.mimeType,
        content_id: partHeaders["content-id"]?.replace(/^<|>$/g, "") ?? null,
        content_bytes: decodedBytes,
        size_bytes: decodedBytes.byteLength,
        sha256: createHash("sha256").update(decodedBytes).digest("hex"),
      });
      return;
    }

    const partText = Buffer.from(decodedBytes).toString("utf8");
    if (ct.mimeType === "text/plain" && textBody === null) {
      textBody = partText;
    } else if (ct.mimeType === "text/html" && htmlBody === null) {
      htmlBody = partText;
    } else if (ct.mimeType.startsWith("text/") && textBody === null && htmlBody === null) {
      textBody = partText;
    }
  };

  visitPart(headers, body, 0);

  return {
    message_id: messageId,
    in_reply_to: inReplyTo,
    from_address: fromAddress,
    to_addresses: toAddresses,
    cc_addresses: ccAddresses,
    subject,
    date,
    text_body: textBody,
    html_body: htmlBody,
    headers,
    auth_results: authResults,
    attachments,
  };
}

export function matchesRecipientPattern(pattern: string, recipients: readonly string[]): boolean {
  const cleanPattern = pattern.trim().toLowerCase();
  if (!cleanPattern) return false;
  if (cleanPattern === "*") return true;
  if (cleanPattern.startsWith("*@")) {
    const domain = cleanPattern.slice(2);
    return recipients.some((addr) => addr.toLowerCase().endsWith(`@${domain}`));
  }
  return recipients.some((addr) => addr.toLowerCase() === cleanPattern);
}

function matchesSenderRule(patterns: readonly string[], sender: string): boolean {
  const cleanSender = sender.trim().toLowerCase();
  for (const raw of patterns) {
    const p = raw.trim().toLowerCase();
    if (!p) continue;
    if (p === "*") return true;
    if (p.startsWith("*@") && cleanSender.endsWith(`@${p.slice(2)}`)) return true;
    if (p === cleanSender) return true;
  }
  return false;
}

function verifyEmailHmacSignature(secret: string, rawPayload: string, signature: string | undefined): boolean {
  if (!signature) return false;
  const trimmed = signature.trim();
  const provided = trimmed.startsWith("sha256=") ? trimmed.slice("sha256=".length) : trimmed;
  const expectedHex = createHmac("sha256", secret).update(rawPayload).digest("hex");
  const expectedB64 = createHmac("sha256", secret).update(rawPayload).digest("base64");

  if (/^[a-fA-F0-9]+$/.test(provided) && provided.length === expectedHex.length) {
    return timingSafeEqual(Buffer.from(expectedHex, "hex"), Buffer.from(provided.toLowerCase(), "hex"));
  }
  const a = Buffer.from(expectedB64, "utf8");
  const b = Buffer.from(provided, "utf8");
  return a.length === b.length && timingSafeEqual(a, b);
}

function parseJsonField<T>(raw: unknown, fallback: T): T {
  if (raw === null || raw === undefined) return fallback;
  if (typeof raw === "string") {
    try {
      return JSON.parse(raw) as T;
    } catch {
      return fallback;
    }
  }
  return raw as T;
}

export class InboundEmailService {
  private readonly schemaReadyByDb = new WeakMap<object, Promise<void>>();
  private readonly deps: InboundEmailDependencies;

  constructor(deps: InboundEmailDependencies = {}) {
    this.deps = deps;
  }

  private get db(): SQL {
    return this.deps.db ?? sql;
  }

  private nowMs(): number {
    return this.deps.now ? this.deps.now() : Date.now();
  }

  private async getProjectOrThrow(projectRef: string): Promise<Project> {
    const project = this.deps.findProject
      ? await this.deps.findProject(projectRef)
      : await projectRepository.findByRef(projectRef);
    if (!project) throw new NotFoundError("Project", projectRef);
    return project;
  }

  async ensureSchema(): Promise<void> {
    const dbKey = this.db as object;
    const cached = this.schemaReadyByDb.get(dbKey);
    if (cached) return cached;

    const init = (async () => {
      await this.db`
        CREATE TABLE IF NOT EXISTS project_inbound_email_routes (
          id UUID PRIMARY KEY,
          project_ref TEXT NOT NULL,
          route_name TEXT NOT NULL,
          recipient_pattern TEXT NOT NULL,
          target_function TEXT,
          storage_bucket TEXT NOT NULL DEFAULT 'inbound-mail',
          scan_attachments BOOLEAN NOT NULL DEFAULT true,
          require_dmarc_pass BOOLEAN NOT NULL DEFAULT false,
          allowed_senders JSONB NOT NULL DEFAULT '[]'::jsonb,
          blocked_senders JSONB NOT NULL DEFAULT '[]'::jsonb,
          signing_secret_name TEXT,
          enabled BOOLEAN NOT NULL DEFAULT true,
          created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          UNIQUE (project_ref, route_name)
        )
      `;
      await this.db`
        CREATE TABLE IF NOT EXISTS project_inbound_emails (
          id UUID PRIMARY KEY,
          project_ref TEXT NOT NULL,
          route_id UUID,
          route_name TEXT,
          message_id TEXT,
          from_address TEXT NOT NULL,
          to_addresses JSONB NOT NULL DEFAULT '[]'::jsonb,
          subject TEXT NOT NULL DEFAULT '',
          auth_results JSONB NOT NULL DEFAULT '{}'::jsonb,
          text_body TEXT,
          html_body TEXT,
          attachments JSONB NOT NULL DEFAULT '[]'::jsonb,
          headers JSONB NOT NULL DEFAULT '{}'::jsonb,
          status TEXT NOT NULL DEFAULT 'queued',
          target_function TEXT,
          response_status INTEGER,
          error_message TEXT,
          received_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          dispatched_at TIMESTAMPTZ,
          updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        )
      `;
      await this.db`
        CREATE INDEX IF NOT EXISTS idx_project_inbound_emails_proj_status
        ON project_inbound_emails (project_ref, status, received_at DESC)
      `;
    })().catch((err) => {
      this.schemaReadyByDb.delete(dbKey);
      throw err;
    });

    this.schemaReadyByDb.set(dbKey, init);
    return init;
  }

  private mapRoute(row: Record<string, unknown>): InboundEmailRouteRecord {
    return {
      id: String(row["id"]),
      project_ref: String(row["project_ref"]),
      route_name: String(row["route_name"]),
      recipient_pattern: String(row["recipient_pattern"]),
      target_function: typeof row["target_function"] === "string" ? row["target_function"] : null,
      storage_bucket: String(row["storage_bucket"] || "inbound-mail"),
      scan_attachments: row["scan_attachments"] !== false,
      require_dmarc_pass: Boolean(row["require_dmarc_pass"]),
      allowed_senders: parseJsonField<string[]>(row["allowed_senders"], []),
      blocked_senders: parseJsonField<string[]>(row["blocked_senders"], []),
      signing_secret_name: typeof row["signing_secret_name"] === "string" ? row["signing_secret_name"] : null,
      enabled: row["enabled"] !== false,
      created_at: new Date(row["created_at"] as string | number | Date).toISOString(),
      updated_at: new Date(row["updated_at"] as string | number | Date).toISOString(),
    };
  }

  private mapEmail(row: Record<string, unknown>): InboundEmailRecord {
    return {
      id: String(row["id"]),
      project_ref: String(row["project_ref"]),
      route_id: typeof row["route_id"] === "string" ? row["route_id"] : null,
      route_name: typeof row["route_name"] === "string" ? row["route_name"] : null,
      message_id: typeof row["message_id"] === "string" ? row["message_id"] : null,
      from_address: String(row["from_address"]),
      to_addresses: parseJsonField<string[]>(row["to_addresses"], []),
      subject: String(row["subject"] ?? ""),
      auth_results: parseJsonField<EmailAuthResults>(row["auth_results"], {
        spf: "unknown",
        dkim: "unknown",
        dmarc: "unknown",
      }),
      text_body: typeof row["text_body"] === "string" ? row["text_body"] : null,
      html_body: typeof row["html_body"] === "string" ? row["html_body"] : null,
      attachments: parseJsonField<StoredAttachmentReceipt[]>(row["attachments"], []),
      headers: parseJsonField<Record<string, string>>(row["headers"], {}),
      status: String(row["status"]) as InboundEmailRecord["status"],
      target_function: typeof row["target_function"] === "string" ? row["target_function"] : null,
      response_status: typeof row["response_status"] === "number" ? row["response_status"] : null,
      error_message: typeof row["error_message"] === "string" ? row["error_message"] : null,
      received_at: new Date(row["received_at"] as string | number | Date).toISOString(),
      dispatched_at: row["dispatched_at"]
        ? new Date(row["dispatched_at"] as string | number | Date).toISOString()
        : null,
      updated_at: new Date(row["updated_at"] as string | number | Date).toISOString(),
    };
  }

  private async uploadAttachment(
    projectRef: string,
    bucket: string,
    path: string,
    data: Uint8Array,
    contentType: string,
  ): Promise<boolean> {
    if (this.deps.uploadStorage) {
      return await this.deps.uploadStorage(projectRef, bucket, path, data, contentType);
    }
    return await StorageService.uploadFile(projectRef, bucket, path, data, contentType);
  }

  private async readSigningSecret(projectRef: string, secretName: string): Promise<string | null> {
    if (this.deps.readSecret) {
      return await this.deps.readSecret(projectRef, "inbound-email", secretName);
    }
    return await readManagedControlSecret(this.db, {
      projectRef,
      scope: "inbound-email",
      name: secretName,
    });
  }

  async listRoutes(projectRef: string): Promise<InboundEmailRouteRecord[]> {
    await this.getProjectOrThrow(projectRef);
    await this.ensureSchema();
    const rows = await this.db`
      SELECT * FROM project_inbound_email_routes
      WHERE project_ref = ${projectRef}
      ORDER BY route_name ASC
    `;
    return (rows as unknown as Array<Record<string, unknown>>).map((row) => this.mapRoute(row));
  }

  async upsertRoute(
    projectRef: string,
    input: UpsertInboundEmailRouteInput,
  ): Promise<InboundEmailRouteRecord> {
    await this.getProjectOrThrow(projectRef);
    await this.ensureSchema();

    const routeName = input.route_name?.trim();
    if (!routeName || !ROUTE_NAME_RE.test(routeName)) {
      throw new ValidationError("route_name must match ^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$");
    }
    const recipientPattern = input.recipient_pattern?.trim().toLowerCase();
    if (!recipientPattern || (recipientPattern !== "*" && !recipientPattern.includes("@"))) {
      throw new ValidationError("recipient_pattern must be '*', '*@domain', or an email address");
    }

    let secretName = input.signing_secret_name ?? null;
    if (input.signing_secret && input.signing_secret.trim().length > 0) {
      secretName = secretName || `email-route-${routeName.toLowerCase().replace(/[^a-z0-9_-]/g, "-")}`;
      if (this.deps.writeSecret) {
        await this.deps.writeSecret(projectRef, "inbound-email", secretName, input.signing_secret.trim());
      } else {
        await storeManagedControlSecret(this.db, {
          projectRef,
          scope: "inbound-email",
          name: secretName,
          secretValue: input.signing_secret.trim(),
        });
      }
    }

    const storageBucket = input.storage_bucket?.trim() || "inbound-mail";
    const allowedSenders = (input.allowed_senders ?? []).map((s) => s.trim().toLowerCase()).filter(Boolean);
    const blockedSenders = (input.blocked_senders ?? []).map((s) => s.trim().toLowerCase()).filter(Boolean);
    const id = randomUUID();

    const rows = await this.db`
      INSERT INTO project_inbound_email_routes (
        id, project_ref, route_name, recipient_pattern, target_function,
        storage_bucket, scan_attachments, require_dmarc_pass,
        allowed_senders, blocked_senders, signing_secret_name, enabled, updated_at
      )
      VALUES (
        ${id}, ${projectRef}, ${routeName}, ${recipientPattern}, ${input.target_function?.trim() || null},
        ${storageBucket}, ${input.scan_attachments !== false}, ${Boolean(input.require_dmarc_pass)},
        ${JSON.stringify(allowedSenders)}::text::jsonb, ${JSON.stringify(blockedSenders)}::text::jsonb,
        ${secretName}, ${input.enabled !== false}, NOW()
      )
      ON CONFLICT (project_ref, route_name)
      DO UPDATE SET
        recipient_pattern = EXCLUDED.recipient_pattern,
        target_function = EXCLUDED.target_function,
        storage_bucket = EXCLUDED.storage_bucket,
        scan_attachments = EXCLUDED.scan_attachments,
        require_dmarc_pass = EXCLUDED.require_dmarc_pass,
        allowed_senders = EXCLUDED.allowed_senders,
        blocked_senders = EXCLUDED.blocked_senders,
        signing_secret_name = COALESCE(EXCLUDED.signing_secret_name, project_inbound_email_routes.signing_secret_name),
        enabled = EXCLUDED.enabled,
        updated_at = NOW()
      RETURNING *
    `;

    return this.mapRoute((rows[0] as Record<string, unknown>) ?? {});
  }

  async deleteRoute(projectRef: string, routeName: string): Promise<{ deleted: true; route_name: string }> {
    await this.getProjectOrThrow(projectRef);
    await this.ensureSchema();
    const rows = await this.db`
      DELETE FROM project_inbound_email_routes
      WHERE project_ref = ${projectRef} AND route_name = ${routeName}
      RETURNING route_name
    `;
    if (rows.length === 0) throw new NotFoundError("Inbound email route", routeName);
    return { deleted: true, route_name: routeName };
  }

  async ingestEmail(projectRef: string, input: IngestInboundEmailInput): Promise<InboundEmailRecord> {
    await this.getProjectOrThrow(projectRef);
    await this.ensureSchema();

    let parsed: ParsedInboundEmail;
    if (typeof input.raw_mime === "string" && input.raw_mime.trim().length > 0) {
      parsed = parseRawMimeEmail(input.raw_mime);
    } else {
      const normalizedHeaders: Record<string, string> = {};
      if (input.headers) {
        for (const [k, v] of Object.entries(input.headers)) {
          normalizedHeaders[k.toLowerCase()] = v;
        }
      }
      const toList = Array.isArray(input.to)
        ? input.to.map((v) => v.trim().toLowerCase()).filter(Boolean)
        : typeof input.to === "string"
          ? decodeEmailAddresses(input.to)
          : [];
      const parsedAttachments: ParsedEmailAttachment[] = (input.attachments ?? []).map((att) => {
        const bytes = new Uint8Array(Buffer.from(att.content_base64, "base64"));
        return {
          filename: att.filename || "attachment.bin",
          content_type: att.content_type || "application/octet-stream",
          content_id: att.content_id ?? null,
          content_bytes: bytes,
          size_bytes: bytes.byteLength,
          sha256: createHash("sha256").update(bytes).digest("hex"),
        };
      });
      parsed = {
        message_id: normalizedHeaders["message-id"] ?? null,
        in_reply_to: normalizedHeaders["in-reply-to"] ?? null,
        from_address: (input.from ?? normalizedHeaders["from"] ?? "unknown@invalid").trim().toLowerCase(),
        to_addresses: toList,
        cc_addresses: [],
        subject: input.subject ?? normalizedHeaders["subject"] ?? "",
        date: normalizedHeaders["date"] ?? null,
        text_body: input.text ?? null,
        html_body: input.html ?? null,
        headers: normalizedHeaders,
        auth_results: parseEmailAuthResults(
          normalizedHeaders["authentication-results"],
          normalizedHeaders["received-spf"],
        ),
        attachments: parsedAttachments,
      };
    }

    const routes = (await this.listRoutes(projectRef)).filter((r) => r.enabled);
    let matchedRoute: InboundEmailRouteRecord | null = null;
    if (input.route_name) {
      matchedRoute = routes.find((r) => r.route_name === input.route_name) ?? null;
    } else {
      // Prefer more specific patterns (exact > *@domain > *)
      const exact = routes.find((r) => !r.recipient_pattern.startsWith("*") && matchesRecipientPattern(r.recipient_pattern, parsed.to_addresses));
      const domain = routes.find((r) => r.recipient_pattern.startsWith("*@") && matchesRecipientPattern(r.recipient_pattern, parsed.to_addresses));
      const wildcard = routes.find((r) => r.recipient_pattern === "*");
      matchedRoute = exact ?? domain ?? wildcard ?? null;
    }

    if (matchedRoute?.signing_secret_name) {
      const secret = await this.readSigningSecret(projectRef, matchedRoute.signing_secret_name);
      if (secret) {
        const signBody = input.raw_mime ?? JSON.stringify({
          from: parsed.from_address,
          to: parsed.to_addresses,
          subject: parsed.subject,
        });
        if (!verifyEmailHmacSignature(secret, signBody, input.signature)) {
          throw new AuthError("Invalid inbound email HMAC signature", "INVALID_INBOUND_EMAIL_SIGNATURE");
        }
      }
    }

    const emailId = randomUUID();
    let initialStatus: InboundEmailRecord["status"] = "queued";
    let rejectReason: string | null = null;

    if (matchedRoute) {
      if (
        matchedRoute.blocked_senders.length > 0
        && matchesSenderRule(matchedRoute.blocked_senders, parsed.from_address)
      ) {
        initialStatus = "rejected";
        rejectReason = `Sender '${parsed.from_address}' is blocked by route '${matchedRoute.route_name}'`;
      } else if (
        matchedRoute.allowed_senders.length > 0
        && !matchesSenderRule(matchedRoute.allowed_senders, parsed.from_address)
      ) {
        initialStatus = "rejected";
        rejectReason = `Sender '${parsed.from_address}' is not in allowed_senders for route '${matchedRoute.route_name}'`;
      } else if (matchedRoute.require_dmarc_pass && parsed.auth_results.dmarc !== "pass") {
        initialStatus = "rejected";
        rejectReason = `DMARC verification required by route '${matchedRoute.route_name}' (observed: ${parsed.auth_results.dmarc})`;
      }
    }

    const bucket = matchedRoute?.storage_bucket || "inbound-mail";
    const scanEnabled = matchedRoute ? matchedRoute.scan_attachments : true;
    const attachmentReceipts: StoredAttachmentReceipt[] = [];

    if (initialStatus !== "rejected") {
      for (let i = 0; i < parsed.attachments.length; i += 1) {
        const att = parsed.attachments[i]!;
        let quarantined = false;
        let scanVerdict: StoredAttachmentReceipt["scan_verdict"] = "skipped";
        let findings: MediaSecurityScanResult["findings"] = [];

        if (scanEnabled) {
          const scanResult = await (this.deps.scanBytes ?? inspectMediaSecurity)({
            bytes: att.content_bytes,
            declaredContentType: att.content_type,
            filename: att.filename,
          });
          scanVerdict = scanResult.verdict;
          findings = scanResult.findings;
          if (scanResult.verdict === "quarantined" || scanResult.verdict === "infected") {
            quarantined = true;
            initialStatus = "quarantined";
            if (!rejectReason) {
              rejectReason = `Attachment '${att.filename}' quarantined (${scanResult.verdict})`;
            }
          }
        }

        const safeFileName = att.filename.replace(/[^a-zA-Z0-9._-]/g, "_");
        const relativePath = quarantined
          ? `_quarantine/${emailId}/${i + 1}-${safeFileName}`
          : `inbound-email/${emailId}/${i + 1}-${safeFileName}`;
        const sanitized = sanitizeStorageTarget(bucket, relativePath);
        await this.uploadAttachment(
          projectRef,
          sanitized.bucket,
          sanitized.path,
          att.content_bytes,
          att.content_type,
        );

        attachmentReceipts.push({
          filename: att.filename,
          content_type: att.content_type,
          size_bytes: att.size_bytes,
          sha256: att.sha256,
          storage_bucket: sanitized.bucket,
          storage_path: sanitized.path,
          quarantined,
          scan_verdict: scanVerdict,
          findings,
        });
      }
    }

    const targetFunction = matchedRoute?.target_function ?? null;
    const rows = await this.db`
      INSERT INTO project_inbound_emails (
        id, project_ref, route_id, route_name, message_id, from_address, to_addresses,
        subject, auth_results, text_body, html_body, attachments, headers,
        status, target_function, error_message, updated_at
      )
      VALUES (
        ${emailId},
        ${projectRef},
        ${matchedRoute?.id ?? null},
        ${matchedRoute?.route_name ?? null},
        ${parsed.message_id},
        ${parsed.from_address},
        ${JSON.stringify(parsed.to_addresses)}::text::jsonb,
        ${parsed.subject},
        ${JSON.stringify(parsed.auth_results)}::text::jsonb,
        ${parsed.text_body},
        ${parsed.html_body},
        ${JSON.stringify(attachmentReceipts)}::text::jsonb,
        ${JSON.stringify(parsed.headers)}::text::jsonb,
        ${initialStatus},
        ${targetFunction},
        ${rejectReason},
        NOW()
      )
      RETURNING *
    `;

    const saved = this.mapEmail((rows[0] as Record<string, unknown>) ?? {});
    if (
      saved.status === "queued"
      && targetFunction
      && input.dispatch_immediately !== false
    ) {
      return await this.dispatchEmailRecord(saved);
    }
    return saved;
  }

  private async dispatchEmailRecord(email: InboundEmailRecord): Promise<InboundEmailRecord> {
    if (!email.target_function) {
      const rows = await this.db`
        UPDATE project_inbound_emails
        SET status = 'dispatched', dispatched_at = NOW(), updated_at = NOW()
        WHERE project_ref = ${email.project_ref} AND id = ${email.id}
        RETURNING *
      `;
      return rows[0] ? this.mapEmail(rows[0] as Record<string, unknown>) : email;
    }

    const payload: Record<string, unknown> = {
      email_id: email.id,
      project_ref: email.project_ref,
      route_name: email.route_name,
      message_id: email.message_id,
      from: email.from_address,
      to: email.to_addresses,
      subject: email.subject,
      auth_results: email.auth_results,
      text: email.text_body,
      html: email.html_body,
      attachments: email.attachments,
      headers: email.headers,
      received_at: email.received_at,
    };

    try {
      let result: { ok: boolean; status: number; error?: string };
      if (this.deps.invokeFunction) {
        result = await this.deps.invokeFunction(
          email.project_ref,
          email.target_function,
          payload,
          email.id,
        );
      } else {
        const baseUrl = (
          this.deps.edgeFunctionBaseUrl
          ?? process.env.EDGE_RUNTIME_URL?.trim()
          ?? "http://127.0.0.1:9000"
        ).replace(/\/+$/, "");
        const targetUrl = `${baseUrl}/${encodeURIComponent(email.project_ref)}/${encodeURIComponent(email.target_function)}`;
        const res = await fetch(targetUrl, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-supacloud-inbound-email-id": email.id,
            ...(email.route_name ? { "x-supacloud-inbound-email-route": email.route_name } : {}),
          },
          body: JSON.stringify(payload),
          signal: AbortSignal.timeout(15_000),
        });
        result = {
          ok: res.ok,
          status: res.status,
          ...(res.ok ? {} : { error: `Target function returned HTTP ${res.status}` }),
        };
      }

      if (!result.ok) {
        const rows = await this.db`
          UPDATE project_inbound_emails
          SET status = 'failed',
              response_status = ${result.status},
              error_message = ${(result.error || `HTTP ${result.status}`).slice(0, 500)},
              updated_at = NOW()
          WHERE project_ref = ${email.project_ref} AND id = ${email.id}
          RETURNING *
        `;
        return rows[0] ? this.mapEmail(rows[0] as Record<string, unknown>) : email;
      }

      const rows = await this.db`
        UPDATE project_inbound_emails
        SET status = 'dispatched',
            response_status = ${result.status},
            error_message = NULL,
            dispatched_at = NOW(),
            updated_at = NOW()
        WHERE project_ref = ${email.project_ref} AND id = ${email.id}
        RETURNING *
      `;
      return rows[0] ? this.mapEmail(rows[0] as Record<string, unknown>) : email;
    } catch (error: unknown) {
      const msg = error instanceof Error ? error.message : String(error);
      const rows = await this.db`
        UPDATE project_inbound_emails
        SET status = 'failed',
            response_status = 502,
            error_message = ${msg.slice(0, 500)},
            updated_at = NOW()
        WHERE project_ref = ${email.project_ref} AND id = ${email.id}
        RETURNING *
      `;
      return rows[0] ? this.mapEmail(rows[0] as Record<string, unknown>) : email;
    }
  }

  async listEmails(
    projectRef: string,
    options: { status?: string; limit?: number } = {},
  ): Promise<InboundEmailRecord[]> {
    await this.getProjectOrThrow(projectRef);
    await this.ensureSchema();
    const bounded = Math.max(1, Math.min(200, Math.trunc(options.limit ?? 50)));
    const rows = options.status?.trim()
      ? await this.db`
          SELECT * FROM project_inbound_emails
          WHERE project_ref = ${projectRef} AND status = ${options.status.trim()}
          ORDER BY received_at DESC
          LIMIT ${bounded}
        `
      : await this.db`
          SELECT * FROM project_inbound_emails
          WHERE project_ref = ${projectRef}
          ORDER BY received_at DESC
          LIMIT ${bounded}
        `;
    return (rows as unknown as Array<Record<string, unknown>>).map((row) => this.mapEmail(row));
  }

  async getEmail(projectRef: string, emailId: string): Promise<InboundEmailRecord> {
    await this.getProjectOrThrow(projectRef);
    await this.ensureSchema();
    const rows = await this.db`
      SELECT * FROM project_inbound_emails
      WHERE project_ref = ${projectRef} AND id = ${emailId}
      LIMIT 1
    `;
    const row = rows[0] as Record<string, unknown> | undefined;
    if (!row) throw new NotFoundError("Inbound email", emailId);
    return this.mapEmail(row);
  }

  async replayEmail(projectRef: string, emailId: string): Promise<InboundEmailRecord> {
    const existing = await this.getEmail(projectRef, emailId);
    const rows = await this.db`
      UPDATE project_inbound_emails
      SET status = 'queued', error_message = NULL, updated_at = NOW()
      WHERE project_ref = ${projectRef} AND id = ${emailId}
      RETURNING *
    `;
    const queued = rows[0] ? this.mapEmail(rows[0] as Record<string, unknown>) : existing;
    if (queued.target_function) {
      return await this.dispatchEmailRecord(queued);
    }
    return queued;
  }

  async claimQueuedEmails(limit = 10): Promise<InboundEmailRecord[]> {
    await this.ensureSchema();
    const bounded = Math.max(1, Math.min(50, Math.trunc(limit)));
    const rows = await this.db`
      SELECT * FROM project_inbound_emails
      WHERE status = 'queued'
        AND target_function IS NOT NULL
        AND target_function != ''
      ORDER BY received_at ASC
      LIMIT ${bounded}
    `;
    return (rows as unknown as Array<Record<string, unknown>>).map((row) => this.mapEmail(row));
  }

  async dispatchQueuedEmail(email: InboundEmailRecord): Promise<{ dispatched: boolean; status: number }> {
    const updated = await this.dispatchEmailRecord(email);
    return {
      dispatched: updated.status === "dispatched",
      status: updated.response_status ?? (updated.status === "dispatched" ? 200 : 502),
    };
  }
}

export const inboundEmailService = new InboundEmailService();

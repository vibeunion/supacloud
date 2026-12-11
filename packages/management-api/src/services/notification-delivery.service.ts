import { createHmac, createPrivateKey, createSign, randomUUID } from "node:crypto";
import net from "node:net";
import tls from "node:tls";
import type { SQL } from "bun";
import { sql, type Project } from "../db";
import { projectRepository } from "../repositories/project.repository";
import { egressProxyService, EgressPolicyError } from "./egress-proxy.service";
import { buildNotificationEventEnvelope, type UnifiedEventEnvelope } from "./event-envelope";
import {
  projectControlSecretsService,
  readManagedControlSecret,
} from "./project-control-secrets.service";
import { buildTencentSmsAuthorization } from "./tencent-sms.service";
import { AppError, NotFoundError, ValidationError } from "../utils/errors";
import { normalizeProjectConfig } from "../utils/project-config";

export const NOTIFICATION_MODES = ["live", "dev_inbox"] as const;
export type NotificationMode = (typeof NOTIFICATION_MODES)[number];

export const EMAIL_PROVIDERS = ["dev_inbox", "resend", "smtp", "webhook"] as const;
export type NotificationEmailProvider = (typeof EMAIL_PROVIDERS)[number];

export const SMS_PROVIDERS = ["dev_inbox", "tencent_cloud", "aliyun", "webhook"] as const;
export type NotificationSmsProvider = (typeof SMS_PROVIDERS)[number];

export const PUSH_PROVIDERS = ["dev_inbox", "web_push", "apns", "fcm", "webhook"] as const;
export type NotificationPushProvider = (typeof PUSH_PROVIDERS)[number];

export const PUSH_PLATFORMS = ["web_push", "apns", "fcm"] as const;
export type PushPlatform = (typeof PUSH_PLATFORMS)[number];

export type NotificationChannel = "email" | "sms" | "push";

export const DEFAULT_PER_MINUTE_LIMIT = 60;
export const DEFAULT_RECIPIENT_PER_HOUR_LIMIT = 20;

const EMAIL_PATTERN = /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/;
const E164_PHONE_PATTERN = /^\+[1-9]\d{7,14}$/;
const HEADER_CONTROL_PATTERN = /[\r\n\0]/;

export interface NotificationEmailConfig {
  provider: NotificationEmailProvider;
  from: string;
  reply_to?: string;
  webhook_url?: string;
  smtp_host?: string;
  smtp_port?: number;
  smtp_secure?: boolean;
  smtp_user?: string;
}

export interface NotificationSmsConfig {
  provider: NotificationSmsProvider;
  region: string;
  sign_name: string;
  template_id: string;
  sms_sdk_app_id: string;
  webhook_url?: string;
}

export interface NotificationPushConfig {
  provider: NotificationPushProvider;
  vapid_subject?: string;
  vapid_public_key?: string;
  apns_key_id?: string;
  apns_team_id?: string;
  apns_bundle_id?: string;
  apns_sandbox?: boolean;
  fcm_project_id?: string;
  webhook_url?: string;
}

export interface ProjectNotificationConfig {
  mode: NotificationMode;
  dev_inbox_enabled: boolean;
  per_minute_limit: number;
  recipient_per_hour_limit: number;
  email: NotificationEmailConfig;
  sms: NotificationSmsConfig;
  push: NotificationPushConfig;
}

export interface ProjectNotificationConfigPatch {
  mode?: NotificationMode;
  dev_inbox_enabled?: boolean;
  per_minute_limit?: number;
  recipient_per_hour_limit?: number;
  email?: Partial<NotificationEmailConfig> & {
    api_key?: string;
    smtp_password?: string;
    webhook_secret?: string;
  };
  sms?: Partial<NotificationSmsConfig> & {
    tencent_secret_id?: string;
    tencent_secret_key?: string;
    aliyun_access_key_id?: string;
    aliyun_access_key_secret?: string;
    webhook_secret?: string;
  };
  push?: Partial<NotificationPushConfig> & {
    vapid_private_key?: string;
    apns_private_key?: string;
    fcm_access_token?: string;
    webhook_secret?: string;
  };
}

export interface ProjectNotificationConfigStatus {
  project_ref: string;
  config: ProjectNotificationConfig;
  is_preview: boolean;
  effective_mode: NotificationMode;
  secrets: {
    email_api_key_configured: boolean;
    smtp_password_configured: boolean;
    email_webhook_secret_configured: boolean;
    tencent_secret_id_configured: boolean;
    tencent_secret_key_configured: boolean;
    aliyun_access_key_id_configured: boolean;
    aliyun_access_key_secret_configured: boolean;
    sms_webhook_secret_configured: boolean;
    push_vapid_private_key_configured: boolean;
    push_apns_private_key_configured: boolean;
    push_fcm_access_token_configured: boolean;
    push_webhook_secret_configured: boolean;
  };
}

export interface NotificationPushDeviceRecord {
  id: string;
  project_ref: string;
  user_id: string | null;
  platform: PushPlatform;
  token: string;
  endpoint: string | null;
  p256dh: string | null;
  auth_secret: string | null;
  metadata: Record<string, unknown>;
  last_seen_at: string;
  revoked_at: string | null;
  created_at: string;
}

export interface RegisterPushDeviceInput {
  user_id?: string | null;
  platform: PushPlatform;
  token: string;
  endpoint?: string | null;
  p256dh?: string | null;
  auth_secret?: string | null;
  metadata?: Record<string, unknown>;
}

export interface SendPushNotificationInput {
  to_user_id?: string;
  device_ids?: string[];
  tokens?: string[];
  platform?: PushPlatform;
  title: string;
  body: string;
  data?: Record<string, unknown>;
  badge?: number;
  sound?: string;
  url?: string;
  ttl_seconds?: number;
  urgency?: "very-low" | "low" | "normal" | "high";
  idempotency_key?: string;
  metadata?: Record<string, unknown>;
}

export interface SendEmailNotificationInput {
  to: string | string[];
  subject: string;
  text?: string;
  html?: string;
  from?: string;
  reply_to?: string;
  headers?: Record<string, string>;
  idempotency_key?: string;
  metadata?: Record<string, unknown>;
}

export interface SendSmsNotificationInput {
  to: string;
  template_id?: string;
  template_params?: Record<string, string> | string[];
  message?: string;
  code?: string;
  sign_name?: string;
  idempotency_key?: string;
  metadata?: Record<string, unknown>;
}

export interface NotificationDeliveryReceipt {
  notification_id: string;
  project_ref: string;
  channel: NotificationChannel;
  provider: string;
  recipient: string;
  mode: NotificationMode;
  status: "succeeded" | "failed" | "intercepted" | "queued" | "cancelled";
  intercepted_to_dev_inbox: boolean;
  idempotent_replay: boolean;
  provider_message_id: string | null;
  inbox_id: string | null;
  created_at: string;
  push_summary?: {
    targeted: number;
    succeeded: number;
    failed: number;
    revoked_tokens: string[];
  };
}

export interface NotificationInboxItem {
  id: string;
  project_ref: string;
  channel: NotificationChannel;
  recipient: string;
  sender: string | null;
  subject: string | null;
  text_body: string | null;
  html_body: string | null;
  template_id: string | null;
  template_params: unknown;
  headers: Record<string, unknown>;
  metadata: Record<string, unknown>;
  created_at: string;
}

export interface NotificationDeliveryRecord {
  id: string;
  project_ref: string;
  channel: NotificationChannel;
  provider: string;
  recipient: string;
  subject: string | null;
  template_id: string | null;
  status: "succeeded" | "failed" | "intercepted" | "queued" | "cancelled";
  mode: NotificationMode;
  idempotency_key: string | null;
  provider_message_id: string | null;
  error_message: string | null;
  metadata: Record<string, unknown>;
  created_at: string;
}

type RecordValue = Record<string, unknown>;

function asRecord(value: unknown): RecordValue {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as RecordValue)
    : {};
}

function asTrimmedString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function clampPositiveInt(value: unknown, fallback: number, min: number, max: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  const truncated = Math.trunc(value);
  if (truncated < min) return min;
  if (truncated > max) return max;
  return truncated;
}

export function validateEmailAddress(email: string): string {
  const trimmed = email.trim();
  if (!trimmed || HEADER_CONTROL_PATTERN.test(trimmed) || !EMAIL_PATTERN.test(trimmed) || trimmed.length > 320) {
    throw new ValidationError(`Invalid email address: ${email}`);
  }
  return trimmed;
}

export function validateE164Phone(phone: string): string {
  const trimmed = phone.trim();
  if (!E164_PHONE_PATTERN.test(trimmed)) {
    throw new ValidationError("Phone number must use E.164 format (e.g. +8613800138000)");
  }
  return trimmed;
}

function sanitizeHeaderValue(value: string, label: string): string {
  if (HEADER_CONTROL_PATTERN.test(value)) {
    throw new ValidationError(`Notification ${label} must not contain CR/LF/NUL characters`);
  }
  return value.trim();
}

export function isPreviewProjectConfig(projectConfig: Record<string, unknown>): boolean {
  if (projectConfig["is_preview"] === true) return true;
  const parentRef = asTrimmedString(projectConfig["branch_parent_ref"]);
  return Boolean(parentRef);
}

export function normalizeProjectNotificationConfig(raw: unknown): ProjectNotificationConfig {
  const record = asRecord(raw);
  const emailRecord = asRecord(record["email"]);
  const smsRecord = asRecord(record["sms"]);
  const pushRecord = asRecord(record["push"]);

  const mode: NotificationMode = record["mode"] === "live" ? "live" : "dev_inbox";
  const devInboxEnabled = typeof record["dev_inbox_enabled"] === "boolean"
    ? record["dev_inbox_enabled"]
    : mode === "dev_inbox";

  const rawEmailProvider = asTrimmedString(emailRecord["provider"]);
  const emailProvider: NotificationEmailProvider = EMAIL_PROVIDERS.includes(
    rawEmailProvider as NotificationEmailProvider,
  )
    ? (rawEmailProvider as NotificationEmailProvider)
    : "dev_inbox";

  const rawSmsProvider = asTrimmedString(smsRecord["provider"]);
  const smsProvider: NotificationSmsProvider = SMS_PROVIDERS.includes(
    rawSmsProvider as NotificationSmsProvider,
  )
    ? (rawSmsProvider as NotificationSmsProvider)
    : "dev_inbox";

  const rawPushProvider = asTrimmedString(pushRecord["provider"]);
  const pushProvider: NotificationPushProvider = PUSH_PROVIDERS.includes(
    rawPushProvider as NotificationPushProvider,
  )
    ? (rawPushProvider as NotificationPushProvider)
    : "dev_inbox";

  const smtpPort = typeof emailRecord["smtp_port"] === "number" && Number.isInteger(emailRecord["smtp_port"])
    ? emailRecord["smtp_port"]
    : undefined;

  return {
    mode,
    dev_inbox_enabled: devInboxEnabled,
    per_minute_limit: clampPositiveInt(record["per_minute_limit"], DEFAULT_PER_MINUTE_LIMIT, 1, 10_000),
    recipient_per_hour_limit: clampPositiveInt(
      record["recipient_per_hour_limit"],
      DEFAULT_RECIPIENT_PER_HOUR_LIMIT,
      1,
      5_000,
    ),
    email: {
      provider: emailProvider,
      from: asTrimmedString(emailRecord["from"]) ?? "noreply@localhost.invalid",
      ...(asTrimmedString(emailRecord["reply_to"]) ? { reply_to: asTrimmedString(emailRecord["reply_to"]) } : {}),
      ...(asTrimmedString(emailRecord["webhook_url"]) ? { webhook_url: asTrimmedString(emailRecord["webhook_url"]) } : {}),
      ...(asTrimmedString(emailRecord["smtp_host"]) ? { smtp_host: asTrimmedString(emailRecord["smtp_host"]) } : {}),
      ...(smtpPort !== undefined && smtpPort > 0 && smtpPort <= 65535 ? { smtp_port: smtpPort } : {}),
      ...(typeof emailRecord["smtp_secure"] === "boolean" ? { smtp_secure: emailRecord["smtp_secure"] } : {}),
      ...(asTrimmedString(emailRecord["smtp_user"]) ? { smtp_user: asTrimmedString(emailRecord["smtp_user"]) } : {}),
    },
    sms: {
      provider: smsProvider,
      region: asTrimmedString(smsRecord["region"]) ?? "ap-guangzhou",
      sign_name: asTrimmedString(smsRecord["sign_name"]) ?? "",
      template_id: asTrimmedString(smsRecord["template_id"]) ?? "",
      sms_sdk_app_id: asTrimmedString(smsRecord["sms_sdk_app_id"]) ?? "",
      ...(asTrimmedString(smsRecord["webhook_url"]) ? { webhook_url: asTrimmedString(smsRecord["webhook_url"]) } : {}),
    },
    push: {
      provider: pushProvider,
      ...(asTrimmedString(pushRecord["vapid_subject"]) ? { vapid_subject: asTrimmedString(pushRecord["vapid_subject"]) } : {}),
      ...(asTrimmedString(pushRecord["vapid_public_key"]) ? { vapid_public_key: asTrimmedString(pushRecord["vapid_public_key"]) } : {}),
      ...(asTrimmedString(pushRecord["apns_key_id"]) ? { apns_key_id: asTrimmedString(pushRecord["apns_key_id"]) } : {}),
      ...(asTrimmedString(pushRecord["apns_team_id"]) ? { apns_team_id: asTrimmedString(pushRecord["apns_team_id"]) } : {}),
      ...(asTrimmedString(pushRecord["apns_bundle_id"]) ? { apns_bundle_id: asTrimmedString(pushRecord["apns_bundle_id"]) } : {}),
      ...(typeof pushRecord["apns_sandbox"] === "boolean" ? { apns_sandbox: pushRecord["apns_sandbox"] } : {}),
      ...(asTrimmedString(pushRecord["fcm_project_id"]) ? { fcm_project_id: asTrimmedString(pushRecord["fcm_project_id"]) } : {}),
      ...(asTrimmedString(pushRecord["webhook_url"]) ? { webhook_url: asTrimmedString(pushRecord["webhook_url"]) } : {}),
    },
  };
}

export function shouldInterceptToDevInbox(input: {
  config: ProjectNotificationConfig;
  channel: NotificationChannel;
  projectConfig?: Record<string, unknown>;
}): boolean {
  if (input.config.mode === "dev_inbox") return true;
  if (input.config.dev_inbox_enabled) return true;
  if (input.projectConfig && isPreviewProjectConfig(input.projectConfig)) return true;
  if (input.channel === "email" && input.config.email.provider === "dev_inbox") return true;
  if (input.channel === "sms" && input.config.sms.provider === "dev_inbox") return true;
  if (input.channel === "push" && input.config.push.provider === "dev_inbox") return true;
  return false;
}

export function signEs256Jwt(input: {
  header: Record<string, unknown>;
  payload: Record<string, unknown>;
  privateKeyPem: string;
}): string {
  const key = createPrivateKey(input.privateKeyPem);
  const encodedHeader = Buffer.from(JSON.stringify(input.header), "utf8").toString("base64url");
  const encodedPayload = Buffer.from(JSON.stringify(input.payload), "utf8").toString("base64url");
  const signingInput = `${encodedHeader}.${encodedPayload}`;
  const sig = createSign("SHA256")
    .update(signingInput)
    .sign({ key, dsaEncoding: "ieee-p1363" });
  return `${signingInput}.${sig.toString("base64url")}`;
}

export function buildVapidJwt(input: {
  endpointUrl: string;
  subject: string;
  privateKeyPem: string;
  expSeconds?: number;
  nowMs?: number;
}): string {
  const parsed = new URL(input.endpointUrl);
  const aud = `${parsed.protocol}//${parsed.host}`;
  const nowSec = Math.floor((input.nowMs ?? Date.now()) / 1000);
  const exp = nowSec + Math.min(86_400, Math.max(60, Math.trunc(input.expSeconds ?? 43_200)));
  return signEs256Jwt({
    header: { typ: "JWT", alg: "ES256" },
    payload: { aud, exp, sub: input.subject },
    privateKeyPem: input.privateKeyPem,
  });
}

export function buildApnsJwt(input: {
  keyId: string;
  teamId: string;
  privateKeyPem: string;
  nowMs?: number;
}): string {
  const iat = Math.floor((input.nowMs ?? Date.now()) / 1000);
  return signEs256Jwt({
    header: { alg: "ES256", kid: input.keyId },
    payload: { iss: input.teamId, iat },
    privateKeyPem: input.privateKeyPem,
  });
}

function aliyunPercentEncode(value: string): string {
  return encodeURIComponent(value)
    .replace(/\+/g, "%20")
    .replace(/\*/g, "%2A")
    .replace(/%7E/g, "~");
}

export function buildAliyunSmsSignedParams(input: {
  accessKeyId: string;
  accessKeySecret: string;
  phoneNumber: string;
  signName: string;
  templateCode: string;
  templateParamJson?: string;
  timestampIso: string;
  nonce: string;
}): URLSearchParams {
  const params: Record<string, string> = {
    AccessKeyId: input.accessKeyId,
    Action: "SendSms",
    Format: "JSON",
    PhoneNumbers: input.phoneNumber,
    RegionId: "cn-hangzhou",
    SignName: input.signName,
    SignatureMethod: "HMAC-SHA1",
    SignatureNonce: input.nonce,
    SignatureVersion: "1.0",
    TemplateCode: input.templateCode,
    Timestamp: input.timestampIso,
    Version: "2017-05-25",
  };
  if (input.templateParamJson) {
    params["TemplateParam"] = input.templateParamJson;
  }

  const canonicalQuery = Object.keys(params)
    .sort()
    .map((key) => `${aliyunPercentEncode(key)}=${aliyunPercentEncode(params[key] ?? "")}`)
    .join("&");

  const stringToSign = `POST&${aliyunPercentEncode("/")}&${aliyunPercentEncode(canonicalQuery)}`;
  const signature = createHmac("sha1", `${input.accessKeySecret}&`)
    .update(stringToSign)
    .digest("base64");

  const search = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    search.set(k, v);
  }
  search.set("Signature", signature);
  return search;
}

export function formatEmailMimeMessage(input: {
  from: string;
  to: string[];
  replyTo?: string;
  subject: string;
  text?: string;
  html?: string;
  headers?: Record<string, string>;
}): string {
  const lines: string[] = [
    `From: ${sanitizeHeaderValue(input.from, "from")}`,
    `To: ${input.to.map((addr) => sanitizeHeaderValue(addr, "to")).join(", ")}`,
    `Subject: ${sanitizeHeaderValue(input.subject, "subject")}`,
    `Date: ${new Date().toUTCString()}`,
    "MIME-Version: 1.0",
  ];
  if (input.replyTo) {
    lines.push(`Reply-To: ${sanitizeHeaderValue(input.replyTo, "reply_to")}`);
  }
  if (input.headers) {
    for (const [key, val] of Object.entries(input.headers)) {
      const safeKey = sanitizeHeaderValue(key, "header name");
      const safeVal = sanitizeHeaderValue(val, `header '${safeKey}'`);
      if (!["from", "to", "subject", "reply-to", "mime-version", "content-type"].includes(safeKey.toLowerCase())) {
        lines.push(`${safeKey}: ${safeVal}`);
      }
    }
  }

  if (input.html && input.text) {
    const boundary = `supacloud-${randomUUID()}`;
    lines.push(`Content-Type: multipart/alternative; boundary="${boundary}"`, "", `--${boundary}`);
    lines.push("Content-Type: text/plain; charset=utf-8", "", input.text, `--${boundary}`);
    lines.push("Content-Type: text/html; charset=utf-8", "", input.html, `--${boundary}--`, "");
  } else if (input.html) {
    lines.push("Content-Type: text/html; charset=utf-8", "", input.html, "");
  } else {
    lines.push("Content-Type: text/plain; charset=utf-8", "", input.text ?? "", "");
  }

  // Dot-stuff lines beginning with "." per RFC 5321
  return lines
    .join("\r\n")
    .replace(/(^|\r\n)\./g, "$1..");
}

async function readSmtpResponse(socket: net.Socket | tls.TLSSocket): Promise<{ code: number; message: string }> {
  return await new Promise((resolve, reject) => {
    let buffer = "";
    const cleanup = () => {
      socket.off("data", onData);
      socket.off("error", onError);
      socket.off("close", onClose);
    };
    const onError = (err: Error) => {
      cleanup();
      reject(err);
    };
    const onClose = () => {
      cleanup();
      reject(new Error("SMTP connection closed unexpectedly"));
    };
    const onData = (chunk: Buffer) => {
      buffer += chunk.toString("utf8");
      const lines = buffer.split("\r\n").filter(Boolean);
      const last = lines[lines.length - 1];
      if (!last) return;
      if (/^\d{3} /.test(last)) {
        cleanup();
        resolve({ code: Number(last.slice(0, 3)), message: buffer.trim() });
      }
    };
    socket.on("data", onData);
    socket.on("error", onError);
    socket.on("close", onClose);
  });
}

async function sendSmtpCommand(
  socket: net.Socket | tls.TLSSocket,
  command: string,
  expectedCodes: number[],
): Promise<string> {
  socket.write(`${command}\r\n`);
  const reply = await readSmtpResponse(socket);
  if (!expectedCodes.includes(reply.code)) {
    throw new AppError(`SMTP command rejected (${reply.code}): ${reply.message}`, 502, "NOTIFICATION_PROVIDER_ERROR");
  }
  return reply.message;
}

async function defaultSmtpSender(input: {
  host: string;
  port: number;
  secure: boolean;
  user?: string;
  password?: string;
  from: string;
  to: string[];
  rawMessage: string;
}): Promise<{ messageId: string }> {
  const socket: net.Socket | tls.TLSSocket = input.secure
    ? tls.connect({ host: input.host, port: input.port, servername: input.host })
    : net.connect({ host: input.host, port: input.port });

  socket.setTimeout(10_000, () => {
    socket.destroy(new Error("SMTP request timed out"));
  });

  try {
    const greeting = await readSmtpResponse(socket);
    if (greeting.code !== 220) {
      throw new AppError(`SMTP greeting failed: ${greeting.message}`, 502, "NOTIFICATION_PROVIDER_ERROR");
    }
    await sendSmtpCommand(socket, "EHLO supacloud.local", [250]);

    if (input.user && input.password) {
      await sendSmtpCommand(socket, "AUTH LOGIN", [334]);
      await sendSmtpCommand(socket, Buffer.from(input.user, "utf8").toString("base64"), [334]);
      await sendSmtpCommand(socket, Buffer.from(input.password, "utf8").toString("base64"), [235]);
    }

    await sendSmtpCommand(socket, `MAIL FROM:<${validateEmailAddress(input.from)}>`, [250]);
    for (const recipient of input.to) {
      await sendSmtpCommand(socket, `RCPT TO:<${validateEmailAddress(recipient)}>`, [250, 251]);
    }
    await sendSmtpCommand(socket, "DATA", [354]);
    const dataReply = await sendSmtpCommand(socket, `${input.rawMessage}\r\n.`, [250]);
    await sendSmtpCommand(socket, "QUIT", [221]).catch(() => undefined);
    return { messageId: dataReply };
  } finally {
    if (!socket.destroyed) socket.end();
  }
}

export interface NotificationDeliveryDependencies {
  db?: SQL;
  findProject?: (ref: string) => Promise<Project | null>;
  updateProjectConfig?: (ref: string, config: Record<string, unknown>) => Promise<Project | null>;
  upsertSecret?: (projectRef: string, name: string, value: string) => Promise<unknown>;
  readSecret?: (projectRef: string, name: string) => Promise<string | null>;
  hasSecret?: (projectRef: string, name: string) => Promise<boolean>;
  evaluateEgress?: (projectRef: string, url: string) => Promise<{ url: string; bypassAllowed: boolean }>;
  egressFetch?: (
    projectRef: string,
    url: string,
    init?: RequestInit,
  ) => Promise<{ status: number; headers: Record<string, string>; bodyText: string }>;
  smtpSender?: typeof defaultSmtpSender;
  publishRealtime?: (
    projectRef: string,
    topic: string,
    event: string,
    payload: Record<string, unknown>,
  ) => Promise<void>;
  now?: () => number;
}

export class NotificationDeliveryService {
  private schemaReady: Promise<void> | null = null;
  private readonly deps: NotificationDeliveryDependencies;

  constructor(deps: NotificationDeliveryDependencies = {}) {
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

  private async upsertSecret(projectRef: string, name: string, value: string): Promise<void> {
    if (this.deps.upsertSecret) {
      await this.deps.upsertSecret(projectRef, name, value);
      return;
    }
    await projectControlSecretsService.upsert(projectRef, "notification", name, value);
  }

  private async readSecret(projectRef: string, name: string): Promise<string | null> {
    if (this.deps.readSecret) {
      return await this.deps.readSecret(projectRef, name);
    }
    return await readManagedControlSecret(this.db, {
      projectRef,
      scope: "notification",
      name,
    });
  }

  private async hasSecret(projectRef: string, name: string): Promise<boolean> {
    if (this.deps.hasSecret) {
      return await this.deps.hasSecret(projectRef, name);
    }
    const status = await projectControlSecretsService.getStatus(projectRef, "notification", name);
    return status.configured;
  }

  private async egressFetch(
    projectRef: string,
    url: string,
    init: RequestInit,
  ): Promise<{ status: number; headers: Record<string, string>; bodyText: string }> {
    if (this.deps.egressFetch) {
      return await this.deps.egressFetch(projectRef, url, init);
    }
    try {
      const response = await egressProxyService.fetch(projectRef, "notification", url, init, {
        timeoutMs: 10_000,
      });
      const headers: Record<string, string> = {};
      response.headers.forEach((value, key) => {
        headers[key] = value;
      });
      return {
        status: response.status,
        headers,
        bodyText: await response.text(),
      };
    } catch (error: unknown) {
      if (error instanceof EgressPolicyError) {
        throw new AppError(error.message, error.statusCode, error.code);
      }
      throw error;
    }
  }

  async ensureSchema(): Promise<void> {
    if (this.schemaReady) {
      await this.schemaReady;
      return;
    }
    this.schemaReady = this.db.unsafe(`
      CREATE TABLE IF NOT EXISTS project_notification_deliveries (
        id text PRIMARY KEY,
        project_ref text NOT NULL,
        channel text NOT NULL CHECK (channel IN ('email', 'sms', 'push')),
        provider text NOT NULL,
        recipient text NOT NULL,
        subject text,
        template_id text,
        status text NOT NULL CHECK (status IN ('succeeded', 'failed', 'intercepted', 'queued', 'cancelled')),
        mode text NOT NULL CHECK (mode IN ('live', 'dev_inbox')),
        idempotency_key text,
        provider_message_id text,
        error_message text,
        metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
        created_at timestamptz NOT NULL DEFAULT clock_timestamp()
      );
      ALTER TABLE project_notification_deliveries
        DROP CONSTRAINT IF EXISTS project_notification_deliveries_channel_check;
      ALTER TABLE project_notification_deliveries
        ADD CONSTRAINT project_notification_deliveries_channel_check
        CHECK (channel IN ('email', 'sms', 'push'));
      CREATE UNIQUE INDEX IF NOT EXISTS idx_proj_notif_deliveries_idempotency
        ON project_notification_deliveries (project_ref, channel, idempotency_key)
        WHERE idempotency_key IS NOT NULL;
      CREATE INDEX IF NOT EXISTS idx_proj_notif_deliveries_rate
        ON project_notification_deliveries (project_ref, created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_proj_notif_deliveries_recipient_rate
        ON project_notification_deliveries (project_ref, recipient, created_at DESC);

      CREATE TABLE IF NOT EXISTS project_notification_inbox (
        id text PRIMARY KEY,
        project_ref text NOT NULL,
        channel text NOT NULL CHECK (channel IN ('email', 'sms', 'push')),
        recipient text NOT NULL,
        sender text,
        subject text,
        text_body text,
        html_body text,
        template_id text,
        template_params jsonb,
        headers jsonb NOT NULL DEFAULT '{}'::jsonb,
        metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
        created_at timestamptz NOT NULL DEFAULT clock_timestamp()
      );
      ALTER TABLE project_notification_inbox
        DROP CONSTRAINT IF EXISTS project_notification_inbox_channel_check;
      ALTER TABLE project_notification_inbox
        ADD CONSTRAINT project_notification_inbox_channel_check
        CHECK (channel IN ('email', 'sms', 'push'));
      CREATE INDEX IF NOT EXISTS idx_proj_notif_inbox_lookup
        ON project_notification_inbox (project_ref, created_at DESC);

      CREATE TABLE IF NOT EXISTS project_notification_devices (
        id text PRIMARY KEY,
        project_ref text NOT NULL,
        user_id text,
        platform text NOT NULL CHECK (platform IN ('web_push', 'apns', 'fcm')),
        token text NOT NULL,
        endpoint text,
        p256dh text,
        auth_secret text,
        metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
        last_seen_at timestamptz NOT NULL DEFAULT clock_timestamp(),
        revoked_at timestamptz,
        created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
        UNIQUE (project_ref, platform, token)
      );
      CREATE INDEX IF NOT EXISTS idx_proj_notif_devices_user
        ON project_notification_devices (project_ref, user_id, revoked_at);

      CREATE TABLE IF NOT EXISTS project_in_app_notifications (
        id text PRIMARY KEY,
        project_ref text NOT NULL,
        user_id text NOT NULL,
        topic text NOT NULL DEFAULT 'general',
        title text NOT NULL,
        body text NOT NULL,
        action_url text,
        dedupe_key text,
        metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
        read_at timestamptz,
        archived_at timestamptz,
        created_at timestamptz NOT NULL DEFAULT clock_timestamp()
      );
      CREATE UNIQUE INDEX IF NOT EXISTS idx_proj_inapp_dedupe
        ON project_in_app_notifications (project_ref, user_id, dedupe_key)
        WHERE dedupe_key IS NOT NULL;
      CREATE INDEX IF NOT EXISTS idx_proj_inapp_user_feed
        ON project_in_app_notifications (project_ref, user_id, archived_at, created_at DESC);

      CREATE TABLE IF NOT EXISTS project_notification_preferences (
        project_ref text NOT NULL,
        user_id text NOT NULL,
        in_app_enabled boolean NOT NULL DEFAULT true,
        email_enabled boolean NOT NULL DEFAULT true,
        sms_enabled boolean NOT NULL DEFAULT true,
        push_enabled boolean NOT NULL DEFAULT true,
        quiet_hours_start text,
        quiet_hours_end text,
        quiet_timezone_offset_min integer NOT NULL DEFAULT 0,
        muted_topics jsonb NOT NULL DEFAULT '[]'::jsonb,
        updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
        PRIMARY KEY (project_ref, user_id)
      );

      CREATE TABLE IF NOT EXISTS project_notification_escalations (
        id text PRIMARY KEY,
        project_ref text NOT NULL,
        notification_id text NOT NULL,
        user_id text NOT NULL,
        target_channels jsonb NOT NULL DEFAULT '[]'::jsonb,
        email text,
        phone text,
        subject text,
        status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'triggered', 'cancelled', 'failed')),
        error_message text,
        trigger_at timestamptz NOT NULL,
        processed_at timestamptz,
        created_at timestamptz NOT NULL DEFAULT clock_timestamp()
      );
      CREATE INDEX IF NOT EXISTS idx_proj_notif_escalations_due
        ON project_notification_escalations (status, trigger_at ASC)
        WHERE status = 'pending';
    `).then(() => undefined).catch((error: unknown) => {
      this.schemaReady = null;
      throw error;
    });
    await this.schemaReady;
  }

  async getConfig(projectRef: string): Promise<ProjectNotificationConfigStatus> {
    const project = await this.getProjectOrThrow(projectRef);
    const projectConfig = normalizeProjectConfig(project.config);
    const config = normalizeProjectNotificationConfig(projectConfig["notifications"]);
    const isPreview = isPreviewProjectConfig(projectConfig);

    const [
      emailApiKeyConfigured,
      smtpPasswordConfigured,
      emailWebhookSecretConfigured,
      tencentSecretIdConfigured,
      tencentSecretKeyConfigured,
      aliyunAccessKeyIdConfigured,
      aliyunAccessKeySecretConfigured,
      smsWebhookSecretConfigured,
      pushVapidPrivateKeyConfigured,
      pushApnsPrivateKeyConfigured,
      pushFcmAccessTokenConfigured,
      pushWebhookSecretConfigured,
    ] = await Promise.all([
      this.hasSecret(projectRef, "email_api_key"),
      this.hasSecret(projectRef, "smtp_password"),
      this.hasSecret(projectRef, "email_webhook_secret"),
      this.hasSecret(projectRef, "tencent_secret_id"),
      this.hasSecret(projectRef, "tencent_secret_key"),
      this.hasSecret(projectRef, "aliyun_access_key_id"),
      this.hasSecret(projectRef, "aliyun_access_key_secret"),
      this.hasSecret(projectRef, "sms_webhook_secret"),
      this.hasSecret(projectRef, "push_vapid_private_key"),
      this.hasSecret(projectRef, "push_apns_private_key"),
      this.hasSecret(projectRef, "push_fcm_access_token"),
      this.hasSecret(projectRef, "push_webhook_secret"),
    ]);

    return {
      project_ref: projectRef,
      config,
      is_preview: isPreview,
      effective_mode: isPreview || config.dev_inbox_enabled || config.mode === "dev_inbox"
        ? "dev_inbox"
        : "live",
      secrets: {
        email_api_key_configured: emailApiKeyConfigured,
        smtp_password_configured: smtpPasswordConfigured,
        email_webhook_secret_configured: emailWebhookSecretConfigured,
        tencent_secret_id_configured: tencentSecretIdConfigured,
        tencent_secret_key_configured: tencentSecretKeyConfigured,
        aliyun_access_key_id_configured: aliyunAccessKeyIdConfigured,
        aliyun_access_key_secret_configured: aliyunAccessKeySecretConfigured,
        sms_webhook_secret_configured: smsWebhookSecretConfigured,
        push_vapid_private_key_configured: pushVapidPrivateKeyConfigured,
        push_apns_private_key_configured: pushApnsPrivateKeyConfigured,
        push_fcm_access_token_configured: pushFcmAccessTokenConfigured,
        push_webhook_secret_configured: pushWebhookSecretConfigured,
      },
    };
  }

  async updateConfig(
    projectRef: string,
    patch: ProjectNotificationConfigPatch,
  ): Promise<ProjectNotificationConfigStatus> {
    const project = await this.getProjectOrThrow(projectRef);
    const existingProjectConfig = normalizeProjectConfig(project.config);
    const current = normalizeProjectNotificationConfig(existingProjectConfig["notifications"]);

    const nextMode: NotificationMode = patch.mode ?? current.mode;
    const nextDevInbox = patch.dev_inbox_enabled ?? (
      patch.mode !== undefined ? patch.mode === "dev_inbox" : current.dev_inbox_enabled
    );

    const emailPatch = patch.email ?? {};
    const smsPatch = patch.sms ?? {};
    const pushPatch = patch.push ?? {};

    const nextConfig = normalizeProjectNotificationConfig({
      mode: nextMode,
      dev_inbox_enabled: nextDevInbox,
      per_minute_limit: patch.per_minute_limit ?? current.per_minute_limit,
      recipient_per_hour_limit: patch.recipient_per_hour_limit ?? current.recipient_per_hour_limit,
      email: {
        ...current.email,
        ...(emailPatch.provider !== undefined ? { provider: emailPatch.provider } : {}),
        ...(emailPatch.from !== undefined ? { from: validateEmailAddress(emailPatch.from) } : {}),
        ...(emailPatch.reply_to !== undefined
          ? { reply_to: emailPatch.reply_to ? validateEmailAddress(emailPatch.reply_to) : undefined }
          : {}),
        ...(emailPatch.webhook_url !== undefined ? { webhook_url: emailPatch.webhook_url } : {}),
        ...(emailPatch.smtp_host !== undefined ? { smtp_host: emailPatch.smtp_host } : {}),
        ...(emailPatch.smtp_port !== undefined ? { smtp_port: emailPatch.smtp_port } : {}),
        ...(emailPatch.smtp_secure !== undefined ? { smtp_secure: emailPatch.smtp_secure } : {}),
        ...(emailPatch.smtp_user !== undefined ? { smtp_user: emailPatch.smtp_user } : {}),
      },
      sms: {
        ...current.sms,
        ...(smsPatch.provider !== undefined ? { provider: smsPatch.provider } : {}),
        ...(smsPatch.region !== undefined ? { region: smsPatch.region } : {}),
        ...(smsPatch.sign_name !== undefined ? { sign_name: smsPatch.sign_name } : {}),
        ...(smsPatch.template_id !== undefined ? { template_id: smsPatch.template_id } : {}),
        ...(smsPatch.sms_sdk_app_id !== undefined ? { sms_sdk_app_id: smsPatch.sms_sdk_app_id } : {}),
        ...(smsPatch.webhook_url !== undefined ? { webhook_url: smsPatch.webhook_url } : {}),
      },
      push: {
        ...current.push,
        ...(pushPatch.provider !== undefined ? { provider: pushPatch.provider } : {}),
        ...(pushPatch.vapid_subject !== undefined ? { vapid_subject: pushPatch.vapid_subject } : {}),
        ...(pushPatch.vapid_public_key !== undefined ? { vapid_public_key: pushPatch.vapid_public_key } : {}),
        ...(pushPatch.apns_key_id !== undefined ? { apns_key_id: pushPatch.apns_key_id } : {}),
        ...(pushPatch.apns_team_id !== undefined ? { apns_team_id: pushPatch.apns_team_id } : {}),
        ...(pushPatch.apns_bundle_id !== undefined ? { apns_bundle_id: pushPatch.apns_bundle_id } : {}),
        ...(pushPatch.apns_sandbox !== undefined ? { apns_sandbox: pushPatch.apns_sandbox } : {}),
        ...(pushPatch.fcm_project_id !== undefined ? { fcm_project_id: pushPatch.fcm_project_id } : {}),
        ...(pushPatch.webhook_url !== undefined ? { webhook_url: pushPatch.webhook_url } : {}),
      },
    });

    const mergedProjectConfig = {
      ...existingProjectConfig,
      notifications: nextConfig,
    };

    if (this.deps.updateProjectConfig) {
      await this.deps.updateProjectConfig(projectRef, mergedProjectConfig);
    } else {
      await projectRepository.updateConfig(projectRef, mergedProjectConfig);
    }

    const secretWrites: Array<[string, string | undefined]> = [
      ["email_api_key", emailPatch.api_key],
      ["smtp_password", emailPatch.smtp_password],
      ["email_webhook_secret", emailPatch.webhook_secret],
      ["tencent_secret_id", smsPatch.tencent_secret_id],
      ["tencent_secret_key", smsPatch.tencent_secret_key],
      ["aliyun_access_key_id", smsPatch.aliyun_access_key_id],
      ["aliyun_access_key_secret", smsPatch.aliyun_access_key_secret],
      ["sms_webhook_secret", smsPatch.webhook_secret],
      ["push_vapid_private_key", pushPatch.vapid_private_key],
      ["push_apns_private_key", pushPatch.apns_private_key],
      ["push_fcm_access_token", pushPatch.fcm_access_token],
      ["push_webhook_secret", pushPatch.webhook_secret],
    ];
    for (const [secretName, secretValue] of secretWrites) {
      if (typeof secretValue === "string" && secretValue.trim().length > 0) {
        await this.upsertSecret(projectRef, secretName, secretValue.trim());
      }
    }

    return await this.getConfig(projectRef);
  }

  private async findByIdempotency(
    projectRef: string,
    channel: NotificationChannel,
    idempotencyKey?: string,
  ): Promise<NotificationDeliveryReceipt | null> {
    if (!idempotencyKey) return null;
    const rows = await this.db`
      SELECT id, project_ref, channel, provider, recipient, status, mode, provider_message_id, metadata, created_at
      FROM project_notification_deliveries
      WHERE project_ref = ${projectRef}
        AND channel = ${channel}
        AND idempotency_key = ${idempotencyKey}
      LIMIT 1
    `;
    const row = rows[0] as Record<string, unknown> | undefined;
    if (!row) return null;
    const meta = asRecord(row["metadata"]);
    return {
      notification_id: String(row["id"]),
      project_ref: String(row["project_ref"]),
      channel: row["channel"] as NotificationChannel,
      provider: String(row["provider"]),
      recipient: String(row["recipient"]),
      mode: row["mode"] as NotificationMode,
      status: row["status"] as NotificationDeliveryReceipt["status"],
      intercepted_to_dev_inbox: row["mode"] === "dev_inbox",
      idempotent_replay: true,
      provider_message_id: typeof row["provider_message_id"] === "string" ? row["provider_message_id"] : null,
      inbox_id: typeof meta["inbox_id"] === "string" ? meta["inbox_id"] : null,
      created_at: new Date(row["created_at"] as string | number | Date).toISOString(),
    };
  }

  private async checkRateLimits(
    projectRef: string,
    recipient: string,
    config: ProjectNotificationConfig,
  ): Promise<void> {
    const nowMs = this.deps.now ? this.deps.now() : Date.now();
    const minuteCutoff = new Date(nowMs - 60_000).toISOString();
    const hourCutoff = new Date(nowMs - 3_600_000).toISOString();

    const [projectCountRow] = await this.db`
      SELECT COUNT(*)::int AS count
      FROM project_notification_deliveries
      WHERE project_ref = ${projectRef}
        AND created_at >= ${minuteCutoff}::timestamptz
        AND status IN ('succeeded', 'intercepted', 'queued')
    `;
    if (Number(projectCountRow?.count ?? 0) >= config.per_minute_limit) {
      throw new AppError(
        `Notification rate limit exceeded (${config.per_minute_limit}/minute per project)`,
        429,
        "NOTIFICATION_RATE_LIMITED",
      );
    }

    const [recipientCountRow] = await this.db`
      SELECT COUNT(*)::int AS count
      FROM project_notification_deliveries
      WHERE project_ref = ${projectRef}
        AND recipient = ${recipient}
        AND created_at >= ${hourCutoff}::timestamptz
        AND status IN ('succeeded', 'intercepted', 'queued')
    `;
    if (Number(recipientCountRow?.count ?? 0) >= config.recipient_per_hour_limit) {
      throw new AppError(
        `Notification recipient cooldown exceeded (${config.recipient_per_hour_limit}/hour for ${recipient})`,
        429,
        "NOTIFICATION_RECIPIENT_RATE_LIMITED",
      );
    }
  }

  private async recordDelivery(input: {
    id: string;
    projectRef: string;
    channel: NotificationChannel;
    provider: string;
    recipient: string;
    subject: string | null;
    templateId: string | null;
    status: "succeeded" | "failed" | "intercepted" | "queued" | "cancelled";
    mode: NotificationMode;
    idempotencyKey?: string;
    providerMessageId?: string | null;
    errorMessage?: string | null;
    metadata?: Record<string, unknown>;
  }): Promise<string> {
    const createdAt = new Date(this.deps.now ? this.deps.now() : Date.now()).toISOString();
    await this.db`
      INSERT INTO project_notification_deliveries (
        id, project_ref, channel, provider, recipient, subject, template_id,
        status, mode, idempotency_key, provider_message_id, error_message, metadata, created_at
      )
      VALUES (
        ${input.id},
        ${input.projectRef},
        ${input.channel},
        ${input.provider},
        ${input.recipient},
        ${input.subject},
        ${input.templateId},
        ${input.status},
        ${input.mode},
        ${input.idempotencyKey ?? null},
        ${input.providerMessageId ?? null},
        ${input.errorMessage ?? null},
        ${JSON.stringify(input.metadata ?? {})}::text::jsonb,
        ${createdAt}::timestamptz
      )
    `;
    return createdAt;
  }

  private async writeDevInbox(input: {
    inboxId: string;
    projectRef: string;
    channel: NotificationChannel;
    recipient: string;
    sender: string | null;
    subject: string | null;
    textBody: string | null;
    htmlBody: string | null;
    templateId: string | null;
    templateParams?: unknown;
    headers?: Record<string, string>;
    metadata?: Record<string, unknown>;
  }): Promise<void> {
    const createdAt = new Date(this.deps.now ? this.deps.now() : Date.now()).toISOString();
    await this.db`
      INSERT INTO project_notification_inbox (
        id, project_ref, channel, recipient, sender, subject, text_body, html_body,
        template_id, template_params, headers, metadata, created_at
      )
      VALUES (
        ${input.inboxId},
        ${input.projectRef},
        ${input.channel},
        ${input.recipient},
        ${input.sender},
        ${input.subject},
        ${input.textBody},
        ${input.htmlBody},
        ${input.templateId},
        ${input.templateParams === undefined ? null : JSON.stringify(input.templateParams)}::text::jsonb,
        ${JSON.stringify(input.headers ?? {})}::text::jsonb,
        ${JSON.stringify(input.metadata ?? {})}::text::jsonb,
        ${createdAt}::timestamptz
      )
    `;
  }

  async sendEmail(projectRef: string, input: SendEmailNotificationInput): Promise<NotificationDeliveryReceipt> {
    await this.ensureSchema();
    const project = await this.getProjectOrThrow(projectRef);
    const projectConfig = normalizeProjectConfig(project.config);
    const config = normalizeProjectNotificationConfig(projectConfig["notifications"]);

    const recipientsRaw = Array.isArray(input.to) ? input.to : [input.to];
    if (recipientsRaw.length === 0 || recipientsRaw.length > 50) {
      throw new ValidationError("Email recipients must contain between 1 and 50 addresses");
    }
    const recipients = recipientsRaw.map(validateEmailAddress);
    const subject = sanitizeHeaderValue(input.subject ?? "", "subject");
    if (!subject) throw new ValidationError("Email subject is required");
    if (!asTrimmedString(input.text) && !asTrimmedString(input.html)) {
      throw new ValidationError("Email notification requires either text or html body");
    }

    const from = validateEmailAddress(input.from ?? config.email.from);
    const replyTo = input.reply_to
      ? validateEmailAddress(input.reply_to)
      : config.email.reply_to
        ? validateEmailAddress(config.email.reply_to)
        : undefined;
    const primaryRecipient = recipients.join(",");
    const idempotencyKey = asTrimmedString(input.idempotency_key);

    const existing = await this.findByIdempotency(projectRef, "email", idempotencyKey);
    if (existing) return existing;

    await this.checkRateLimits(projectRef, primaryRecipient, config);

    const notificationId = `notif_${randomUUID().replace(/-/g, "")}`;
    const intercept = shouldInterceptToDevInbox({
      config,
      channel: "email",
      projectConfig,
    });

    if (intercept) {
      const inboxId = `inbox_${randomUUID().replace(/-/g, "")}`;
      await this.writeDevInbox({
        inboxId,
        projectRef,
        channel: "email",
        recipient: primaryRecipient,
        sender: from,
        subject,
        textBody: input.text ?? null,
        htmlBody: input.html ?? null,
        templateId: null,
        headers: input.headers,
        metadata: input.metadata,
      });
      const createdAt = await this.recordDelivery({
        id: notificationId,
        projectRef,
        channel: "email",
        provider: "dev_inbox",
        recipient: primaryRecipient,
        subject,
        templateId: null,
        status: "intercepted",
        mode: "dev_inbox",
        idempotencyKey,
        metadata: {
          inbox_id: inboxId,
          ...(input.metadata ?? {}),
        },
      });
      return {
        notification_id: notificationId,
        project_ref: projectRef,
        channel: "email",
        provider: "dev_inbox",
        recipient: primaryRecipient,
        mode: "dev_inbox",
        status: "intercepted",
        intercepted_to_dev_inbox: true,
        idempotent_replay: false,
        provider_message_id: null,
        inbox_id: inboxId,
        created_at: createdAt,
      };
    }

    const provider = config.email.provider;
    try {
      const providerMessageId = await this.dispatchLiveEmail({
        projectRef,
        provider,
        config: config.email,
        from,
        to: recipients,
        replyTo,
        subject,
        text: input.text,
        html: input.html,
        headers: input.headers,
      });
      const createdAt = await this.recordDelivery({
        id: notificationId,
        projectRef,
        channel: "email",
        provider,
        recipient: primaryRecipient,
        subject,
        templateId: null,
        status: "succeeded",
        mode: "live",
        idempotencyKey,
        providerMessageId,
        metadata: input.metadata,
      });
      return {
        notification_id: notificationId,
        project_ref: projectRef,
        channel: "email",
        provider,
        recipient: primaryRecipient,
        mode: "live",
        status: "succeeded",
        intercepted_to_dev_inbox: false,
        idempotent_replay: false,
        provider_message_id: providerMessageId,
        inbox_id: null,
        created_at: createdAt,
      };
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : String(error);
      await this.recordDelivery({
        id: notificationId,
        projectRef,
        channel: "email",
        provider,
        recipient: primaryRecipient,
        subject,
        templateId: null,
        status: "failed",
        mode: "live",
        idempotencyKey,
        errorMessage: message,
        metadata: input.metadata,
      }).catch(() => undefined);
      if (error instanceof AppError) throw error;
      throw new AppError(`Email delivery failed: ${message}`, 502, "NOTIFICATION_DELIVERY_FAILED");
    }
  }

  private async dispatchLiveEmail(input: {
    projectRef: string;
    provider: NotificationEmailProvider;
    config: NotificationEmailConfig;
    from: string;
    to: string[];
    replyTo?: string;
    subject: string;
    text?: string;
    html?: string;
    headers?: Record<string, string>;
  }): Promise<string | null> {
    if (input.provider === "resend") {
      const apiKey = await this.readSecret(input.projectRef, "email_api_key");
      if (!apiKey) {
        throw new AppError("Resend email API key secret is not configured", 400, "NOTIFICATION_CONFIG_ERROR");
      }
      const response = await this.egressFetch(input.projectRef, "https://api.resend.com/emails", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${apiKey}`,
        },
        body: JSON.stringify({
          from: input.from,
          to: input.to,
          ...(input.replyTo ? { reply_to: input.replyTo } : {}),
          subject: input.subject,
          ...(input.text ? { text: input.text } : {}),
          ...(input.html ? { html: input.html } : {}),
          ...(input.headers ? { headers: input.headers } : {}),
        }),
      });
      if (response.status < 200 || response.status >= 300) {
        throw new AppError(`Resend API error (${response.status}): ${response.bodyText.slice(0, 300)}`, 502, "NOTIFICATION_PROVIDER_ERROR");
      }
      try {
        const parsed = JSON.parse(response.bodyText) as RecordValue;
        return typeof parsed["id"] === "string" ? parsed["id"] : null;
      } catch {
        return null;
      }
    }

    if (input.provider === "webhook") {
      const webhookUrl = input.config.webhook_url;
      if (!webhookUrl) {
        throw new AppError("Notification email webhook_url is not configured", 400, "NOTIFICATION_CONFIG_ERROR");
      }
      const webhookSecret = await this.readSecret(input.projectRef, "email_webhook_secret");
      const payload = JSON.stringify({
        channel: "email",
        from: input.from,
        to: input.to,
        reply_to: input.replyTo,
        subject: input.subject,
        text: input.text,
        html: input.html,
        headers: input.headers,
      });
      const headers: Record<string, string> = { "content-type": "application/json" };
      if (webhookSecret) {
        headers["x-supacloud-signature-256"] = `sha256=${createHmac("sha256", webhookSecret).update(payload).digest("hex")}`;
      }
      const response = await this.egressFetch(input.projectRef, webhookUrl, {
        method: "POST",
        headers,
        body: payload,
      });
      if (response.status < 200 || response.status >= 300) {
        throw new AppError(`Email webhook error (${response.status})`, 502, "NOTIFICATION_PROVIDER_ERROR");
      }
      try {
        const parsed = JSON.parse(response.bodyText) as RecordValue;
        return typeof parsed["id"] === "string" ? parsed["id"] : null;
      } catch {
        return null;
      }
    }

    if (input.provider === "smtp") {
      const host = input.config.smtp_host;
      const port = input.config.smtp_port ?? (input.config.smtp_secure === false ? 25 : 465);
      if (!host) {
        throw new AppError("SMTP host is not configured", 400, "NOTIFICATION_CONFIG_ERROR");
      }
      const smtpUrl = `https://${host}:${port}`;
      if (this.deps.evaluateEgress) {
        await this.deps.evaluateEgress(input.projectRef, smtpUrl);
      } else {
        const decision = await egressProxyService.evaluateUrl(input.projectRef, "notification", smtpUrl);
        if (!decision.allowed) {
          throw new AppError(decision.reason, 403, decision.code);
        }
      }
      const password = await this.readSecret(input.projectRef, "smtp_password");
      const rawMessage = formatEmailMimeMessage({
        from: input.from,
        to: input.to,
        replyTo: input.replyTo,
        subject: input.subject,
        text: input.text,
        html: input.html,
        headers: input.headers,
      });
      const sender = this.deps.smtpSender ?? defaultSmtpSender;
      const res = await sender({
        host,
        port,
        secure: input.config.smtp_secure ?? port === 465,
        user: input.config.smtp_user,
        password: password ?? undefined,
        from: input.from,
        to: input.to,
        rawMessage,
      });
      return res.messageId;
    }

    throw new AppError(`Unsupported email provider: ${input.provider}`, 400, "NOTIFICATION_CONFIG_ERROR");
  }

  async sendSms(projectRef: string, input: SendSmsNotificationInput): Promise<NotificationDeliveryReceipt> {
    await this.ensureSchema();
    const project = await this.getProjectOrThrow(projectRef);
    const projectConfig = normalizeProjectConfig(project.config);
    const config = normalizeProjectNotificationConfig(projectConfig["notifications"]);

    const recipient = validateE164Phone(input.to);
    const templateId = asTrimmedString(input.template_id) ?? (config.sms.template_id || null);
    const idempotencyKey = asTrimmedString(input.idempotency_key);

    const existing = await this.findByIdempotency(projectRef, "sms", idempotencyKey);
    if (existing) return existing;

    await this.checkRateLimits(projectRef, recipient, config);

    const notificationId = `notif_${randomUUID().replace(/-/g, "")}`;
    const intercept = shouldInterceptToDevInbox({
      config,
      channel: "sms",
      projectConfig,
    });

    const smsBodyText = input.message
      ?? (input.code ? `OTP: ${input.code}` : null)
      ?? (input.template_params ? JSON.stringify(input.template_params) : null);

    if (intercept) {
      const inboxId = `inbox_${randomUUID().replace(/-/g, "")}`;
      await this.writeDevInbox({
        inboxId,
        projectRef,
        channel: "sms",
        recipient,
        sender: asTrimmedString(input.sign_name) ?? (config.sms.sign_name || null),
        subject: null,
        textBody: smsBodyText,
        htmlBody: null,
        templateId,
        templateParams: input.template_params ?? (input.code ? { code: input.code } : undefined),
        metadata: input.metadata,
      });
      const createdAt = await this.recordDelivery({
        id: notificationId,
        projectRef,
        channel: "sms",
        provider: "dev_inbox",
        recipient,
        subject: null,
        templateId,
        status: "intercepted",
        mode: "dev_inbox",
        idempotencyKey,
        metadata: {
          inbox_id: inboxId,
          ...(input.metadata ?? {}),
        },
      });
      return {
        notification_id: notificationId,
        project_ref: projectRef,
        channel: "sms",
        provider: "dev_inbox",
        recipient,
        mode: "dev_inbox",
        status: "intercepted",
        intercepted_to_dev_inbox: true,
        idempotent_replay: false,
        provider_message_id: null,
        inbox_id: inboxId,
        created_at: createdAt,
      };
    }

    const provider = config.sms.provider;
    try {
      const providerMessageId = await this.dispatchLiveSms({
        projectRef,
        provider,
        config: config.sms,
        recipient,
        templateId: templateId ?? "",
        signName: asTrimmedString(input.sign_name) ?? config.sms.sign_name,
        templateParams: input.template_params,
        code: input.code,
        message: input.message,
      });
      const createdAt = await this.recordDelivery({
        id: notificationId,
        projectRef,
        channel: "sms",
        provider,
        recipient,
        subject: null,
        templateId,
        status: "succeeded",
        mode: "live",
        idempotencyKey,
        providerMessageId,
        metadata: input.metadata,
      });
      return {
        notification_id: notificationId,
        project_ref: projectRef,
        channel: "sms",
        provider,
        recipient,
        mode: "live",
        status: "succeeded",
        intercepted_to_dev_inbox: false,
        idempotent_replay: false,
        provider_message_id: providerMessageId,
        inbox_id: null,
        created_at: createdAt,
      };
    } catch (error: unknown) {
      const errorMessage = error instanceof Error ? error.message : String(error);
      await this.recordDelivery({
        id: notificationId,
        projectRef,
        channel: "sms",
        provider,
        recipient,
        subject: null,
        templateId,
        status: "failed",
        mode: "live",
        idempotencyKey,
        errorMessage,
        metadata: input.metadata,
      }).catch(() => undefined);
      if (error instanceof AppError) throw error;
      throw new AppError(`SMS delivery failed: ${errorMessage}`, 502, "NOTIFICATION_DELIVERY_FAILED");
    }
  }

  private async dispatchLiveSms(input: {
    projectRef: string;
    provider: NotificationSmsProvider;
    config: NotificationSmsConfig;
    recipient: string;
    templateId: string;
    signName: string;
    templateParams?: Record<string, string> | string[];
    code?: string;
    message?: string;
  }): Promise<string | null> {
    if (input.provider === "tencent_cloud") {
      const [secretId, secretKey] = await Promise.all([
        this.readSecret(input.projectRef, "tencent_secret_id"),
        this.readSecret(input.projectRef, "tencent_secret_key"),
      ]);
      if (!secretId || !secretKey || !input.config.sms_sdk_app_id || !input.signName || !input.templateId) {
        throw new AppError("Tencent Cloud SMS config or secrets are incomplete", 400, "NOTIFICATION_CONFIG_ERROR");
      }
      const templateParamSet = Array.isArray(input.templateParams)
        ? input.templateParams.map(String)
        : input.templateParams
          ? Object.values(input.templateParams).map(String)
          : input.code
            ? [input.code]
            : [];
      const payload = JSON.stringify({
        SmsSdkAppId: input.config.sms_sdk_app_id,
        SignName: input.signName,
        TemplateId: input.templateId,
        ...(templateParamSet.length > 0 ? { TemplateParamSet: templateParamSet } : {}),
        PhoneNumberSet: [input.recipient],
      });
      const timestamp = Math.floor((this.deps.now ? this.deps.now() : Date.now()) / 1000);
      const signed = buildTencentSmsAuthorization({
        secretId,
        secretKey,
        payload,
        timestamp,
      });
      signed.headers["X-TC-Region"] = input.config.region;
      signed.headers["Authorization"] = signed.authorization;

      const response = await this.egressFetch(input.projectRef, "https://sms.tencentcloudapi.com/", {
        method: "POST",
        headers: signed.headers,
        body: payload,
      });
      let parsed: RecordValue = {};
      try {
        parsed = asRecord(JSON.parse(response.bodyText));
      } catch {
        parsed = {};
      }
      const data = asRecord(parsed["Response"]);
      const errorObj = asRecord(data["Error"]);
      const statuses = Array.isArray(data["SendStatusSet"]) ? data["SendStatusSet"] : [];
      const firstStatus = statuses[0] ? asRecord(statuses[0]) : {};
      if (
        response.status < 200
        || response.status >= 300
        || Object.keys(errorObj).length > 0
        || (statuses.length > 0 && firstStatus["Code"] !== "Ok")
      ) {
        throw new AppError("Tencent Cloud SMS provider rejected request", 502, "NOTIFICATION_PROVIDER_ERROR");
      }
      return typeof data["RequestId"] === "string" ? data["RequestId"] : null;
    }

    if (input.provider === "aliyun") {
      const [accessKeyId, accessKeySecret] = await Promise.all([
        this.readSecret(input.projectRef, "aliyun_access_key_id"),
        this.readSecret(input.projectRef, "aliyun_access_key_secret"),
      ]);
      if (!accessKeyId || !accessKeySecret || !input.signName || !input.templateId) {
        throw new AppError("Aliyun SMS config or secrets are incomplete", 400, "NOTIFICATION_CONFIG_ERROR");
      }
      const paramObject = Array.isArray(input.templateParams)
        ? Object.fromEntries(input.templateParams.map((v, idx) => [`param${idx + 1}`, v]))
        : input.templateParams
          ?? (input.code ? { code: input.code } : undefined);
      const form = buildAliyunSmsSignedParams({
        accessKeyId,
        accessKeySecret,
        phoneNumber: input.recipient,
        signName: input.signName,
        templateCode: input.templateId,
        templateParamJson: paramObject ? JSON.stringify(paramObject) : undefined,
        timestampIso: new Date(this.deps.now ? this.deps.now() : Date.now()).toISOString().replace(/\.\d{3}Z$/, "Z"),
        nonce: randomUUID(),
      });
      const response = await this.egressFetch(input.projectRef, "https://dysmsapi.aliyuncs.com/", {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: form.toString(),
      });
      let parsed: RecordValue = {};
      try {
        parsed = asRecord(JSON.parse(response.bodyText));
      } catch {
        parsed = {};
      }
      if (response.status < 200 || response.status >= 300 || parsed["Code"] !== "OK") {
        throw new AppError(
          `Aliyun SMS provider rejected request (${String(parsed["Code"] ?? response.status)})`,
          502,
          "NOTIFICATION_PROVIDER_ERROR",
        );
      }
      return typeof parsed["BizId"] === "string" ? parsed["BizId"] : null;
    }

    if (input.provider === "webhook") {
      const webhookUrl = input.config.webhook_url;
      if (!webhookUrl) {
        throw new AppError("Notification SMS webhook_url is not configured", 400, "NOTIFICATION_CONFIG_ERROR");
      }
      const webhookSecret = await this.readSecret(input.projectRef, "sms_webhook_secret");
      const payload = JSON.stringify({
        channel: "sms",
        to: input.recipient,
        sign_name: input.signName,
        template_id: input.templateId,
        template_params: input.templateParams,
        code: input.code,
        message: input.message,
      });
      const headers: Record<string, string> = { "content-type": "application/json" };
      if (webhookSecret) {
        headers["x-supacloud-signature-256"] = `sha256=${createHmac("sha256", webhookSecret).update(payload).digest("hex")}`;
      }
      const response = await this.egressFetch(input.projectRef, webhookUrl, {
        method: "POST",
        headers,
        body: payload,
      });
      if (response.status < 200 || response.status >= 300) {
        throw new AppError(`SMS webhook error (${response.status})`, 502, "NOTIFICATION_PROVIDER_ERROR");
      }
      try {
        const parsed = asRecord(JSON.parse(response.bodyText));
        return typeof parsed["id"] === "string" ? parsed["id"] : null;
      } catch {
        return null;
      }
    }

    throw new AppError(`Unsupported SMS provider: ${input.provider}`, 400, "NOTIFICATION_CONFIG_ERROR");
  }

  private mapDeviceRow(row: Record<string, unknown>): NotificationPushDeviceRecord {
    return {
      id: String(row["id"]),
      project_ref: String(row["project_ref"]),
      user_id: typeof row["user_id"] === "string" ? row["user_id"] : null,
      platform: row["platform"] as PushPlatform,
      token: String(row["token"]),
      endpoint: typeof row["endpoint"] === "string" ? row["endpoint"] : null,
      p256dh: typeof row["p256dh"] === "string" ? row["p256dh"] : null,
      auth_secret: typeof row["auth_secret"] === "string" ? row["auth_secret"] : null,
      metadata: asRecord(row["metadata"]),
      last_seen_at: new Date(row["last_seen_at"] as string | number | Date).toISOString(),
      revoked_at: row["revoked_at"] ? new Date(row["revoked_at"] as string | number | Date).toISOString() : null,
      created_at: new Date(row["created_at"] as string | number | Date).toISOString(),
    };
  }

  async registerDevice(
    projectRef: string,
    input: RegisterPushDeviceInput,
  ): Promise<NotificationPushDeviceRecord> {
    await this.ensureSchema();
    await this.getProjectOrThrow(projectRef);
    if (!PUSH_PLATFORMS.includes(input.platform)) {
      throw new ValidationError(`Unsupported push platform: ${input.platform}`);
    }
    const token = asTrimmedString(input.token);
    if (!token) {
      throw new ValidationError("Push device registration requires non-empty token");
    }
    if (input.platform === "web_push" && !asTrimmedString(input.endpoint) && !token.startsWith("https://")) {
      throw new ValidationError("web_push device requires an HTTPS endpoint or URL token");
    }
    const deviceId = `pdev_${randomUUID().replace(/-/g, "")}`;
    const endpoint = asTrimmedString(input.endpoint)
      ?? (input.platform === "web_push" ? token : null);
    const rows = await this.db`
      INSERT INTO project_notification_devices (
        id, project_ref, user_id, platform, token, endpoint, p256dh, auth_secret,
        metadata, last_seen_at, revoked_at
      )
      VALUES (
        ${deviceId},
        ${projectRef},
        ${asTrimmedString(input.user_id) ?? null},
        ${input.platform},
        ${token},
        ${endpoint},
        ${asTrimmedString(input.p256dh) ?? null},
        ${asTrimmedString(input.auth_secret) ?? null},
        ${JSON.stringify(input.metadata ?? {})}::text::jsonb,
        NOW(),
        NULL
      )
      ON CONFLICT (project_ref, platform, token)
      DO UPDATE SET
        user_id = COALESCE(EXCLUDED.user_id, project_notification_devices.user_id),
        endpoint = COALESCE(EXCLUDED.endpoint, project_notification_devices.endpoint),
        p256dh = COALESCE(EXCLUDED.p256dh, project_notification_devices.p256dh),
        auth_secret = COALESCE(EXCLUDED.auth_secret, project_notification_devices.auth_secret),
        metadata = EXCLUDED.metadata,
        last_seen_at = NOW(),
        revoked_at = NULL
      RETURNING *
    `;
    return this.mapDeviceRow((rows[0] as Record<string, unknown>) ?? {});
  }

  async listDevices(
    projectRef: string,
    options: { user_id?: string; include_revoked?: boolean; limit?: number } = {},
  ): Promise<NotificationPushDeviceRecord[]> {
    await this.ensureSchema();
    await this.getProjectOrThrow(projectRef);
    const limit = clampPositiveInt(options.limit, 100, 1, 500);
    const rows = await this.db`
      SELECT *
      FROM project_notification_devices
      WHERE project_ref = ${projectRef}
        AND (${options.user_id ?? null}::text IS NULL OR user_id = ${options.user_id ?? null})
        AND (${Boolean(options.include_revoked)}::boolean OR revoked_at IS NULL)
      ORDER BY last_seen_at DESC
      LIMIT ${limit}
    `;
    return (rows as unknown as Array<Record<string, unknown>>).map((row) => this.mapDeviceRow(row));
  }

  async unregisterDevice(projectRef: string, deviceId: string): Promise<{ deleted: boolean }> {
    await this.ensureSchema();
    await this.getProjectOrThrow(projectRef);
    const rows = await this.db`
      DELETE FROM project_notification_devices
      WHERE project_ref = ${projectRef} AND id = ${deviceId}
      RETURNING id
    `;
    return { deleted: rows.length > 0 };
  }

  private async markDeviceRevoked(projectRef: string, token: string): Promise<void> {
    await this.db`
      UPDATE project_notification_devices
      SET revoked_at = NOW()
      WHERE project_ref = ${projectRef} AND token = ${token}
    `.catch(() => undefined);
  }

  async sendPush(projectRef: string, input: SendPushNotificationInput): Promise<NotificationDeliveryReceipt> {
    await this.ensureSchema();
    const project = await this.getProjectOrThrow(projectRef);
    const projectConfig = normalizeProjectConfig(project.config);
    const config = normalizeProjectNotificationConfig(projectConfig["notifications"]);

    const title = sanitizeHeaderValue(input.title ?? "", "title");
    const bodyText = asTrimmedString(input.body);
    if (!title || !bodyText) {
      throw new ValidationError("Push notification requires non-empty title and body");
    }

    const targets: Array<{ platform: PushPlatform; token: string; endpoint: string | null }> = [];
    if (Array.isArray(input.tokens) && input.tokens.length > 0) {
      const platform = input.platform ?? (config.push.provider === "apns" ? "apns" : config.push.provider === "fcm" ? "fcm" : "web_push");
      for (const rawToken of input.tokens) {
        const t = asTrimmedString(rawToken);
        if (t) targets.push({ platform, token: t, endpoint: platform === "web_push" ? t : null });
      }
    }

    if (asTrimmedString(input.to_user_id)) {
      const devices = await this.listDevices(projectRef, { user_id: asTrimmedString(input.to_user_id) });
      for (const dev of devices) {
        if (!input.platform || dev.platform === input.platform) {
          targets.push({ platform: dev.platform, token: dev.token, endpoint: dev.endpoint });
        }
      }
    } else if (Array.isArray(input.device_ids) && input.device_ids.length > 0) {
      const devices = await this.listDevices(projectRef, { limit: 500 });
      const wanted = new Set(input.device_ids);
      for (const dev of devices) {
        if (wanted.has(dev.id)) {
          targets.push({ platform: dev.platform, token: dev.token, endpoint: dev.endpoint });
        }
      }
    }

    const dedupedTargets = [...new Map(targets.map((t) => [`${t.platform}:${t.token}`, t])).values()];
    if (dedupedTargets.length === 0) {
      throw new ValidationError("Push notification found no active target tokens or devices");
    }

    const recipientLabel = asTrimmedString(input.to_user_id)
      ?? dedupedTargets.map((t) => t.token.slice(0, 24)).join(",");
    const idempotencyKey = asTrimmedString(input.idempotency_key);
    const existing = await this.findByIdempotency(projectRef, "push", idempotencyKey);
    if (existing) return existing;

    await this.checkRateLimits(projectRef, recipientLabel, config);

    const notificationId = `notif_${randomUUID().replace(/-/g, "")}`;
    const intercept = shouldInterceptToDevInbox({
      config,
      channel: "push",
      projectConfig,
    });

    if (intercept) {
      const inboxId = `inbox_${randomUUID().replace(/-/g, "")}`;
      await this.writeDevInbox({
        inboxId,
        projectRef,
        channel: "push",
        recipient: recipientLabel,
        sender: config.push.provider,
        subject: title,
        textBody: bodyText,
        htmlBody: null,
        templateId: null,
        templateParams: { targets: dedupedTargets, data: input.data ?? {} },
        headers: {},
        metadata: { ...(input.metadata ?? {}), inbox_id: inboxId, targeted: dedupedTargets.length },
      });
      const createdAt = await this.recordDelivery({
        id: notificationId,
        projectRef,
        channel: "push",
        provider: "dev_inbox",
        recipient: recipientLabel,
        subject: title,
        templateId: null,
        status: "intercepted",
        mode: "dev_inbox",
        idempotencyKey,
        providerMessageId: inboxId,
        metadata: { ...(input.metadata ?? {}), inbox_id: inboxId, targeted: dedupedTargets.length },
      });
      return {
        notification_id: notificationId,
        project_ref: projectRef,
        channel: "push",
        provider: "dev_inbox",
        recipient: recipientLabel,
        mode: "dev_inbox",
        status: "intercepted",
        intercepted_to_dev_inbox: true,
        idempotent_replay: false,
        provider_message_id: inboxId,
        inbox_id: inboxId,
        created_at: createdAt,
        push_summary: {
          targeted: dedupedTargets.length,
          succeeded: dedupedTargets.length,
          failed: 0,
          revoked_tokens: [],
        },
      };
    }

    const revokedTokens: string[] = [];
    let succeededCount = 0;
    let failedCount = 0;
    let lastProviderId: string | null = null;
    let lastError: string | null = null;

    for (const target of dedupedTargets) {
      try {
        const delivery = await this.dispatchPushTarget({
          projectRef,
          config: config.push,
          target,
          input,
        });
        succeededCount += 1;
        if (delivery.messageId) lastProviderId = delivery.messageId;
      } catch (err: unknown) {
        failedCount += 1;
        lastError = err instanceof Error ? err.message : String(err);
        if (err instanceof AppError && err.code === "PUSH_TOKEN_STALE") {
          revokedTokens.push(target.token);
          await this.markDeviceRevoked(projectRef, target.token);
        }
      }
    }

    if (succeededCount === 0) {
      await this.recordDelivery({
        id: notificationId,
        projectRef,
        channel: "push",
        provider: config.push.provider,
        recipient: recipientLabel,
        subject: title,
        templateId: null,
        status: "failed",
        mode: "live",
        idempotencyKey,
        errorMessage: lastError ?? "All push targets failed",
        metadata: { ...(input.metadata ?? {}), revoked_tokens: revokedTokens },
      });
      throw new AppError(lastError ?? "Push delivery failed for all targets", 502, "NOTIFICATION_PROVIDER_ERROR");
    }

    const createdAt = await this.recordDelivery({
      id: notificationId,
      projectRef,
      channel: "push",
      provider: config.push.provider,
      recipient: recipientLabel,
      subject: title,
      templateId: null,
      status: "succeeded",
      mode: "live",
      idempotencyKey,
      providerMessageId: lastProviderId,
      metadata: {
        ...(input.metadata ?? {}),
        targeted: dedupedTargets.length,
        succeeded: succeededCount,
        failed: failedCount,
        revoked_tokens: revokedTokens,
      },
    });

    return {
      notification_id: notificationId,
      project_ref: projectRef,
      channel: "push",
      provider: config.push.provider,
      recipient: recipientLabel,
      mode: "live",
      status: "succeeded",
      intercepted_to_dev_inbox: false,
      idempotent_replay: false,
      provider_message_id: lastProviderId,
      inbox_id: null,
      created_at: createdAt,
      push_summary: {
        targeted: dedupedTargets.length,
        succeeded: succeededCount,
        failed: failedCount,
        revoked_tokens: revokedTokens,
      },
    };
  }

  private async dispatchPushTarget(input: {
    projectRef: string;
    config: NotificationPushConfig;
    target: { platform: PushPlatform; token: string; endpoint: string | null };
    input: SendPushNotificationInput;
  }): Promise<{ messageId: string | null }> {
    const effectiveProvider = input.config.provider;
    const ttl = Math.max(0, Math.min(2_419_200, Math.trunc(input.input.ttl_seconds ?? 86_400)));

    if (effectiveProvider === "webhook") {
      if (!input.config.webhook_url) {
        throw new AppError("Push webhook_url is not configured", 400, "NOTIFICATION_CONFIG_ERROR");
      }
      const webhookSecret = await this.readSecret(input.projectRef, "push_webhook_secret");
      const payload = JSON.stringify({
        channel: "push",
        platform: input.target.platform,
        token: input.target.token,
        title: input.input.title,
        body: input.input.body,
        data: input.input.data ?? {},
        url: input.input.url,
        badge: input.input.badge,
      });
      const headers: Record<string, string> = { "content-type": "application/json" };
      if (webhookSecret) {
        headers["x-supacloud-signature-256"] = `sha256=${createHmac("sha256", webhookSecret).update(payload).digest("hex")}`;
      }
      const res = await this.egressFetch(input.projectRef, input.config.webhook_url, {
        method: "POST",
        headers,
        body: payload,
      });
      if (res.status === 410 || res.status === 404) {
        throw new AppError(`Push webhook reported stale token (${res.status})`, 410, "PUSH_TOKEN_STALE");
      }
      if (res.status < 200 || res.status >= 300) {
        throw new AppError(`Push webhook error (${res.status})`, 502, "NOTIFICATION_PROVIDER_ERROR");
      }
      return { messageId: null };
    }

    if (effectiveProvider === "web_push" || input.target.platform === "web_push") {
      const endpointUrl = input.target.endpoint ?? input.target.token;
      const vapidPrivateKey = await this.readSecret(input.projectRef, "push_vapid_private_key");
      const vapidPublicKey = input.config.vapid_public_key;
      const subject = input.config.vapid_subject ?? "mailto:noreply@supacloud.local";
      if (!vapidPrivateKey || !vapidPublicKey) {
        throw new AppError("Web Push VAPID public/private key is not configured", 400, "NOTIFICATION_CONFIG_ERROR");
      }
      const jwt = buildVapidJwt({
        endpointUrl,
        subject,
        privateKeyPem: vapidPrivateKey,
        nowMs: this.deps.now ? this.deps.now() : undefined,
      });
      const res = await this.egressFetch(input.projectRef, endpointUrl, {
        method: "POST",
        headers: {
          authorization: `vapid t=${jwt}, k=${vapidPublicKey}`,
          ttl: String(ttl),
          urgency: input.input.urgency ?? "normal",
          "content-type": "application/json",
        },
        body: JSON.stringify({
          title: input.input.title,
          body: input.input.body,
          url: input.input.url,
          data: input.input.data ?? {},
        }),
      });
      if (res.status === 404 || res.status === 410) {
        throw new AppError(`Web Push subscription expired (${res.status})`, 410, "PUSH_TOKEN_STALE");
      }
      if (res.status < 200 || res.status >= 300) {
        throw new AppError(`Web Push rejected (${res.status})`, 502, "NOTIFICATION_PROVIDER_ERROR");
      }
      return { messageId: res.headers["location"] ?? null };
    }

    if (effectiveProvider === "apns" || input.target.platform === "apns") {
      const privateKeyPem = await this.readSecret(input.projectRef, "push_apns_private_key");
      if (!privateKeyPem || !input.config.apns_key_id || !input.config.apns_team_id || !input.config.apns_bundle_id) {
        throw new AppError("APNs config or .p8 key is incomplete", 400, "NOTIFICATION_CONFIG_ERROR");
      }
      const jwt = buildApnsJwt({
        keyId: input.config.apns_key_id,
        teamId: input.config.apns_team_id,
        privateKeyPem,
        nowMs: this.deps.now ? this.deps.now() : undefined,
      });
      const host = input.config.apns_sandbox
        ? "https://api.sandbox.push.apple.com"
        : "https://api.push.apple.com";
      const res = await this.egressFetch(input.projectRef, `${host}/3/device/${encodeURIComponent(input.target.token)}`, {
        method: "POST",
        headers: {
          authorization: `bearer ${jwt}`,
          "apns-topic": input.config.apns_bundle_id,
          "apns-push-type": "alert",
          "content-type": "application/json",
        },
        body: JSON.stringify({
          aps: {
            alert: { title: input.input.title, body: input.input.body },
            ...(input.input.badge !== undefined ? { badge: input.input.badge } : {}),
            ...(input.input.sound ? { sound: input.input.sound } : {}),
          },
          ...(input.input.data ?? {}),
        }),
      });
      if (res.status === 410 || (res.status === 400 && /BadDeviceToken|Unregistered/i.test(res.bodyText))) {
        throw new AppError(`APNs token invalid or unregistered (${res.status})`, 410, "PUSH_TOKEN_STALE");
      }
      if (res.status < 200 || res.status >= 300) {
        throw new AppError(`APNs error (${res.status})`, 502, "NOTIFICATION_PROVIDER_ERROR");
      }
      return { messageId: res.headers["apns-id"] ?? null };
    }

    if (effectiveProvider === "fcm" || input.target.platform === "fcm") {
      const fcmToken = await this.readSecret(input.projectRef, "push_fcm_access_token");
      if (!fcmToken || !input.config.fcm_project_id) {
        throw new AppError("FCM project_id or OAuth access token is not configured", 400, "NOTIFICATION_CONFIG_ERROR");
      }
      const res = await this.egressFetch(
        input.projectRef,
        `https://fcm.googleapis.com/v1/projects/${encodeURIComponent(input.config.fcm_project_id)}/messages:send`,
        {
          method: "POST",
          headers: {
            authorization: `Bearer ${fcmToken}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({
            message: {
              token: input.target.token,
              notification: { title: input.input.title, body: input.input.body },
              ...(input.input.data ? { data: Object.fromEntries(Object.entries(input.input.data).map(([k, v]) => [k, String(v)])) } : {}),
            },
          }),
        },
      );
      if (res.status === 404 || /UNREGISTERED|NOT_FOUND/i.test(res.bodyText)) {
        throw new AppError(`FCM registration token unregistered (${res.status})`, 404, "PUSH_TOKEN_STALE");
      }
      if (res.status < 200 || res.status >= 300) {
        throw new AppError(`FCM error (${res.status})`, 502, "NOTIFICATION_PROVIDER_ERROR");
      }
      try {
        const parsed = asRecord(JSON.parse(res.bodyText));
        return { messageId: typeof parsed["name"] === "string" ? parsed["name"] : null };
      } catch {
        return { messageId: null };
      }
    }

    throw new AppError(`Unsupported Push provider: ${effectiveProvider}`, 400, "NOTIFICATION_CONFIG_ERROR");
  }

  async listInbox(
    projectRef: string,
    options: { channel?: NotificationChannel; recipient?: string; limit?: number } = {},
  ): Promise<NotificationInboxItem[]> {
    await this.ensureSchema();
    await this.getProjectOrThrow(projectRef);
    const limit = clampPositiveInt(options.limit, 50, 1, 200);
    const rows = await this.db`
      SELECT id, project_ref, channel, recipient, sender, subject, text_body, html_body,
             template_id, template_params, headers, metadata, created_at
      FROM project_notification_inbox
      WHERE project_ref = ${projectRef}
        AND (${options.channel ?? null}::text IS NULL OR channel = ${options.channel ?? null})
        AND (${options.recipient ?? null}::text IS NULL OR recipient = ${options.recipient ?? null})
      ORDER BY created_at DESC
      LIMIT ${limit}
    `;
    return (rows as unknown as Array<Record<string, unknown>>).map((row) => ({
      id: String(row["id"]),
      project_ref: String(row["project_ref"]),
      channel: row["channel"] as NotificationChannel,
      recipient: String(row["recipient"]),
      sender: typeof row["sender"] === "string" ? row["sender"] : null,
      subject: typeof row["subject"] === "string" ? row["subject"] : null,
      text_body: typeof row["text_body"] === "string" ? row["text_body"] : null,
      html_body: typeof row["html_body"] === "string" ? row["html_body"] : null,
      template_id: typeof row["template_id"] === "string" ? row["template_id"] : null,
      template_params: row["template_params"] ?? null,
      headers: asRecord(row["headers"]),
      metadata: asRecord(row["metadata"]),
      created_at: new Date(row["created_at"] as string | number | Date).toISOString(),
    }));
  }

  async clearInbox(
    projectRef: string,
    options: { channel?: NotificationChannel } = {},
  ): Promise<{ deleted: number }> {
    await this.ensureSchema();
    await this.getProjectOrThrow(projectRef);
    const rows = await this.db`
      DELETE FROM project_notification_inbox
      WHERE project_ref = ${projectRef}
        AND (${options.channel ?? null}::text IS NULL OR channel = ${options.channel ?? null})
      RETURNING id
    `;
    return { deleted: rows.length };
  }

  async listDeliveries(
    projectRef: string,
    options: { channel?: NotificationChannel; limit?: number } = {},
  ): Promise<NotificationDeliveryRecord[]> {
    await this.ensureSchema();
    await this.getProjectOrThrow(projectRef);
    const limit = clampPositiveInt(options.limit, 50, 1, 200);
    const rows = await this.db`
      SELECT id, project_ref, channel, provider, recipient, subject, template_id,
             status, mode, idempotency_key, provider_message_id, error_message, metadata, created_at
      FROM project_notification_deliveries
      WHERE project_ref = ${projectRef}
        AND (${options.channel ?? null}::text IS NULL OR channel = ${options.channel ?? null})
      ORDER BY created_at DESC
      LIMIT ${limit}
    `;
    return (rows as unknown as Array<Record<string, unknown>>).map((row) => ({
      id: String(row["id"]),
      project_ref: String(row["project_ref"]),
      channel: row["channel"] as NotificationChannel,
      provider: String(row["provider"]),
      recipient: String(row["recipient"]),
      subject: typeof row["subject"] === "string" ? row["subject"] : null,
      template_id: typeof row["template_id"] === "string" ? row["template_id"] : null,
      status: row["status"] as NotificationDeliveryRecord["status"],
      mode: row["mode"] as NotificationMode,
      idempotency_key: typeof row["idempotency_key"] === "string" ? row["idempotency_key"] : null,
      provider_message_id: typeof row["provider_message_id"] === "string" ? row["provider_message_id"] : null,
      error_message: typeof row["error_message"] === "string" ? row["error_message"] : null,
      metadata: asRecord(row["metadata"]),
      created_at: new Date(row["created_at"] as string | number | Date).toISOString(),
    }));
  }

  async listEvents(projectRef: string, limit = 50): Promise<UnifiedEventEnvelope[]> {
    const deliveries = await this.listDeliveries(projectRef, { limit });
    return deliveries.map((row) =>
      buildNotificationEventEnvelope({
        notificationId: row.id,
        projectRef: row.project_ref,
        channel: row.channel,
        provider: row.provider,
        status: row.status === "intercepted" ? "succeeded" : row.status,
        occurredAt: row.created_at,
        idempotencyKey: row.idempotency_key,
        lastError: row.error_message,
        data: {
          mode: row.mode,
          intercepted: row.status === "intercepted",
          recipient: row.recipient,
          subject: row.subject,
          template_id: row.template_id,
          provider_message_id: row.provider_message_id,
        },
      }),
    );
  }

  private mapInAppRow(row: Record<string, unknown>) {
    return {
      id: String(row["id"]),
      project_ref: String(row["project_ref"]),
      user_id: String(row["user_id"]),
      topic: String(row["topic"] ?? "general"),
      title: String(row["title"]),
      body: String(row["body"]),
      action_url: typeof row["action_url"] === "string" ? row["action_url"] : null,
      dedupe_key: typeof row["dedupe_key"] === "string" ? row["dedupe_key"] : null,
      metadata: asRecord(row["metadata"]),
      read_at: row["read_at"] ? new Date(row["read_at"] as string | number | Date).toISOString() : null,
      archived_at: row["archived_at"] ? new Date(row["archived_at"] as string | number | Date).toISOString() : null,
      created_at: new Date((row["created_at"] as string | number | Date) ?? Date.now()).toISOString(),
    };
  }

  async getPreference(projectRef: string, userId: string): Promise<{
    project_ref: string;
    user_id: string;
    in_app_enabled: boolean;
    email_enabled: boolean;
    sms_enabled: boolean;
    push_enabled: boolean;
    quiet_hours_start: string | null;
    quiet_hours_end: string | null;
    quiet_timezone_offset_min: number;
    muted_topics: string[];
  }> {
    await this.getProjectOrThrow(projectRef);
    await this.ensureSchema();
    const uid = userId.trim();
    if (!uid) throw new ValidationError("user_id is required");
    const rows = await this.db`
      SELECT * FROM project_notification_preferences
      WHERE project_ref = ${projectRef} AND user_id = ${uid}
      LIMIT 1
    `;
    const row = rows[0] as Record<string, unknown> | undefined;
    return {
      project_ref: projectRef,
      user_id: uid,
      in_app_enabled: row ? Boolean(row["in_app_enabled"]) : true,
      email_enabled: row ? Boolean(row["email_enabled"]) : true,
      sms_enabled: row ? Boolean(row["sms_enabled"]) : true,
      push_enabled: row ? Boolean(row["push_enabled"]) : true,
      quiet_hours_start: typeof row?.["quiet_hours_start"] === "string" ? row["quiet_hours_start"] : null,
      quiet_hours_end: typeof row?.["quiet_hours_end"] === "string" ? row["quiet_hours_end"] : null,
      quiet_timezone_offset_min: Number(row?.["quiet_timezone_offset_min"] ?? 0),
      muted_topics: Array.isArray(row?.["muted_topics"]) ? (row["muted_topics"] as string[]) : [],
    };
  }

  async updatePreference(
    projectRef: string,
    userId: string,
    patch: {
      in_app_enabled?: boolean;
      email_enabled?: boolean;
      sms_enabled?: boolean;
      push_enabled?: boolean;
      quiet_hours_start?: string | null;
      quiet_hours_end?: string | null;
      quiet_timezone_offset_min?: number;
      muted_topics?: string[];
    },
  ) {
    const current = await this.getPreference(projectRef, userId);
    const next = {
      in_app_enabled: patch.in_app_enabled ?? current.in_app_enabled,
      email_enabled: patch.email_enabled ?? current.email_enabled,
      sms_enabled: patch.sms_enabled ?? current.sms_enabled,
      push_enabled: patch.push_enabled ?? current.push_enabled,
      quiet_hours_start: patch.quiet_hours_start !== undefined ? patch.quiet_hours_start : current.quiet_hours_start,
      quiet_hours_end: patch.quiet_hours_end !== undefined ? patch.quiet_hours_end : current.quiet_hours_end,
      quiet_timezone_offset_min: patch.quiet_timezone_offset_min ?? current.quiet_timezone_offset_min,
      muted_topics: patch.muted_topics ?? current.muted_topics,
    };
    for (const q of [next.quiet_hours_start, next.quiet_hours_end]) {
      if (q !== null && q !== undefined && !/^([01]\d|2[0-3]):[0-5]\d$/.test(q)) {
        throw new ValidationError("Quiet hours must be in HH:MM (24h) format");
      }
    }
    await this.db`
      INSERT INTO project_notification_preferences (
        project_ref, user_id, in_app_enabled, email_enabled, sms_enabled, push_enabled,
        quiet_hours_start, quiet_hours_end, quiet_timezone_offset_min, muted_topics, updated_at
      )
      VALUES (
        ${projectRef}, ${current.user_id}, ${next.in_app_enabled}, ${next.email_enabled},
        ${next.sms_enabled}, ${next.push_enabled}, ${next.quiet_hours_start}, ${next.quiet_hours_end},
        ${Math.trunc(next.quiet_timezone_offset_min)}, ${JSON.stringify(next.muted_topics)}::text::jsonb, NOW()
      )
      ON CONFLICT (project_ref, user_id)
      DO UPDATE SET
        in_app_enabled = EXCLUDED.in_app_enabled,
        email_enabled = EXCLUDED.email_enabled,
        sms_enabled = EXCLUDED.sms_enabled,
        push_enabled = EXCLUDED.push_enabled,
        quiet_hours_start = EXCLUDED.quiet_hours_start,
        quiet_hours_end = EXCLUDED.quiet_hours_end,
        quiet_timezone_offset_min = EXCLUDED.quiet_timezone_offset_min,
        muted_topics = EXCLUDED.muted_topics,
        updated_at = NOW()
    `;
    return { project_ref: projectRef, user_id: current.user_id, ...next };
  }

  async listInApp(
    projectRef: string,
    input: { user_id: string; unread_only?: boolean; include_archived?: boolean; topic?: string; limit?: number },
  ) {
    await this.getProjectOrThrow(projectRef);
    await this.ensureSchema();
    const uid = input.user_id?.trim();
    if (!uid) throw new ValidationError("user_id is required");
    const bounded = Math.max(1, Math.min(200, Math.trunc(input.limit ?? 50)));
    const rows = await this.db`
      SELECT *
      FROM project_in_app_notifications
      WHERE project_ref = ${projectRef}
        AND user_id = ${uid}
        AND (${Boolean(input.include_archived)}::boolean = true OR archived_at IS NULL)
        AND (${Boolean(input.unread_only)}::boolean = false OR read_at IS NULL)
        AND (${input.topic ?? null}::text IS NULL OR topic = ${input.topic ?? null})
      ORDER BY created_at DESC
      LIMIT ${bounded}
    `;
    return (rows as unknown as Array<Record<string, unknown>>).map((r) => this.mapInAppRow(r));
  }

  async getUnreadCount(projectRef: string, userId: string): Promise<{ project_ref: string; user_id: string; unread_count: number }> {
    await this.getProjectOrThrow(projectRef);
    await this.ensureSchema();
    const uid = userId?.trim();
    if (!uid) throw new ValidationError("user_id is required");
    const rows = await this.db`
      SELECT COUNT(*)::int AS count
      FROM project_in_app_notifications
      WHERE project_ref = ${projectRef} AND user_id = ${uid} AND read_at IS NULL AND archived_at IS NULL
    `;
    return {
      project_ref: projectRef,
      user_id: uid,
      unread_count: Number((rows[0] as Record<string, unknown> | undefined)?.["count"] ?? 0),
    };
  }

  async markInAppRead(
    projectRef: string,
    input: { user_id: string; notification_ids?: string[]; mark_all?: boolean },
  ): Promise<{ updated: number; unread_count: number }> {
    await this.getProjectOrThrow(projectRef);
    await this.ensureSchema();
    const uid = input.user_id?.trim();
    if (!uid) throw new ValidationError("user_id is required");
    const nowIso = new Date(this.deps.now ? this.deps.now() : Date.now()).toISOString();

    let updatedRows: Array<Record<string, unknown>> = [];
    if (input.mark_all) {
      updatedRows = (await this.db`
        UPDATE project_in_app_notifications
        SET read_at = ${nowIso}::timestamptz
        WHERE project_ref = ${projectRef} AND user_id = ${uid} AND read_at IS NULL
        RETURNING id
      `) as unknown as Array<Record<string, unknown>>;
    } else if (Array.isArray(input.notification_ids) && input.notification_ids.length > 0) {
      for (const nid of input.notification_ids) {
        const res = (await this.db`
          UPDATE project_in_app_notifications
          SET read_at = ${nowIso}::timestamptz
          WHERE project_ref = ${projectRef} AND user_id = ${uid} AND id = ${nid} AND read_at IS NULL
          RETURNING id
        `) as unknown as Array<Record<string, unknown>>;
        updatedRows.push(...res);
      }
    }

    const { unread_count } = await this.getUnreadCount(projectRef, uid);
    return { updated: updatedRows.length, unread_count };
  }

  async archiveInApp(projectRef: string, notificationId: string, userId?: string): Promise<{ archived: boolean; id: string }> {
    await this.getProjectOrThrow(projectRef);
    await this.ensureSchema();
    const nowIso = new Date(this.deps.now ? this.deps.now() : Date.now()).toISOString();
    const rows = await this.db`
      UPDATE project_in_app_notifications
      SET archived_at = ${nowIso}::timestamptz
      WHERE project_ref = ${projectRef}
        AND id = ${notificationId}
        AND (${userId ?? null}::text IS NULL OR user_id = ${userId ?? null})
      RETURNING id
    `;
    if (rows.length === 0) throw new NotFoundError("In-app notification", notificationId);
    return { archived: true, id: notificationId };
  }

  async triggerNotification(
    projectRef: string,
    input: {
      user_id: string;
      topic?: string;
      title: string;
      body: string;
      action_url?: string;
      dedupe_key?: string;
      channels?: Array<"in_app" | "email" | "sms" | "push">;
      email?: string;
      phone?: string;
      escalate_after_sec?: number;
      escalate_channels?: Array<"email" | "sms" | "push">;
      force_bypass_quiet_hours?: boolean;
      metadata?: Record<string, unknown>;
    },
  ): Promise<{
    notification: ReturnType<NotificationDeliveryService["mapInAppRow"]> | null;
    dispatched: Record<string, unknown>;
    suppressed: string[];
    escalation_id: string | null;
  }> {
    await this.getProjectOrThrow(projectRef);
    await this.ensureSchema();

    const userId = input.user_id?.trim();
    if (!userId) throw new ValidationError("user_id is required");
    const topic = input.topic?.trim() || "general";
    const pref = await this.getPreference(projectRef, userId);

    const requestedChannels = input.channels && input.channels.length > 0 ? input.channels : ["in_app" as const];
    const nowMs = this.deps.now ? this.deps.now() : Date.now();
    const quiet = !input.force_bypass_quiet_hours && isWithinQuietHours(pref, new Date(nowMs));
    const topicMuted = pref.muted_topics.includes(topic);

    let notificationRecord: ReturnType<NotificationDeliveryService["mapInAppRow"]> | null = null;
    const dispatched: Record<string, unknown> = {};
    const suppressed: string[] = [];

    if (requestedChannels.includes("in_app")) {
      if (!pref.in_app_enabled || topicMuted) {
        suppressed.push("in_app");
      } else {
        const id = randomUUID();
        const dedupeKey = input.dedupe_key?.trim() || null;
        const inserted = await this.db`
          INSERT INTO project_in_app_notifications (
            id, project_ref, user_id, topic, title, body, action_url, dedupe_key, metadata, created_at
          )
          VALUES (
            ${id}, ${projectRef}, ${userId}, ${topic}, ${input.title}, ${input.body},
            ${input.action_url ?? null}, ${dedupeKey}, ${JSON.stringify(input.metadata ?? {})}::text::jsonb,
            ${new Date(nowMs).toISOString()}::timestamptz
          )
          ON CONFLICT (project_ref, user_id, dedupe_key)
          WHERE dedupe_key IS NOT NULL
          DO UPDATE SET
            title = EXCLUDED.title,
            body = EXCLUDED.body,
            action_url = EXCLUDED.action_url,
            metadata = EXCLUDED.metadata
          RETURNING *
        `;
        notificationRecord = this.mapInAppRow((inserted[0] as Record<string, unknown>) ?? {});
        if (this.deps.publishRealtime) {
          await this.deps.publishRealtime(
            projectRef,
            `notifications:${userId}`,
            "notification.created",
            notificationRecord,
          ).catch(() => undefined);
        }
      }
    }

    for (const channel of requestedChannels) {
      if (channel === "in_app") continue;
      const enabled = channel === "email"
        ? pref.email_enabled
        : channel === "sms"
          ? pref.sms_enabled
          : pref.push_enabled;
      if (!enabled || quiet || topicMuted) {
        suppressed.push(channel);
        continue;
      }
      if (channel === "email") {
        if (!input.email) {
          suppressed.push("email:missing_recipient");
          continue;
        }
        dispatched["email"] = await this.sendEmail(projectRef, {
          to: input.email,
          subject: input.title,
          text: input.body,
          metadata: input.metadata,
        });
      } else if (channel === "sms") {
        if (!input.phone) {
          suppressed.push("sms:missing_recipient");
          continue;
        }
        dispatched["sms"] = await this.sendSms(projectRef, {
          to: input.phone,
          message: `${input.title}: ${input.body}`,
          metadata: input.metadata,
        });
      } else if (channel === "push") {
        dispatched["push"] = await this.sendPush(projectRef, {
          to_user_id: userId,
          title: input.title,
          body: input.body,
          url: input.action_url,
          data: input.metadata,
        });
      }
    }

    let escalationId: string | null = null;
    if (
      notificationRecord
      && typeof input.escalate_after_sec === "number"
      && input.escalate_after_sec > 0
      && Array.isArray(input.escalate_channels)
      && input.escalate_channels.length > 0
      && !topicMuted
    ) {
      escalationId = randomUUID();
      const triggerAtIso = new Date(nowMs + Math.trunc(input.escalate_after_sec) * 1000).toISOString();
      await this.db`
        INSERT INTO project_notification_escalations (
          id, project_ref, notification_id, user_id, target_channels, email, phone, subject, status, trigger_at
        )
        VALUES (
          ${escalationId}, ${projectRef}, ${notificationRecord.id}, ${userId},
          ${JSON.stringify(input.escalate_channels)}::text::jsonb, ${input.email ?? null},
          ${input.phone ?? null}, ${input.title}, 'pending', ${triggerAtIso}::timestamptz
        )
      `;
    }

    return {
      notification: notificationRecord,
      dispatched,
      suppressed,
      escalation_id: escalationId,
    };
  }

  async processDueEscalations(limit = 20): Promise<{ checked: number; triggered: number; cancelled: number }> {
    try {
      await this.ensureSchema();
      const nowIso = new Date(this.deps.now ? this.deps.now() : Date.now()).toISOString();
      const bounded = Math.max(1, Math.min(100, Math.trunc(limit)));
      const rows = await this.db`
        SELECT e.*, n.title AS n_title, n.body AS n_body, n.action_url AS n_action_url, n.read_at AS n_read_at
        FROM project_notification_escalations e
        LEFT JOIN project_in_app_notifications n ON n.id = e.notification_id
        WHERE e.status = 'pending' AND e.trigger_at <= ${nowIso}::timestamptz
        ORDER BY e.trigger_at ASC
        LIMIT ${bounded}
      `;
      let triggered = 0;
      let cancelled = 0;
      for (const row of rows as unknown as Array<Record<string, unknown>>) {
        const id = String(row["id"]);
        const ref = String(row["project_ref"]);
        const userId = String(row["user_id"]);
        const readAt = row["n_read_at"];
        if (readAt) {
          await this.db`
            UPDATE project_notification_escalations
            SET status = 'cancelled', processed_at = ${nowIso}::timestamptz
            WHERE id = ${id}
          `;
          cancelled += 1;
          continue;
        }
        const channels = Array.isArray(row["target_channels"])
          ? (row["target_channels"] as Array<"email" | "sms" | "push">)
          : [];
        const title = String(row["n_title"] ?? row["subject"] ?? "Unread notification");
        const body = String(row["n_body"] ?? title);
        try {
          for (const ch of channels) {
            if (ch === "email" && typeof row["email"] === "string" && row["email"]) {
              await this.sendEmail(ref, { to: String(row["email"]), subject: title, text: body });
            } else if (ch === "sms" && typeof row["phone"] === "string" && row["phone"]) {
              await this.sendSms(ref, { to: String(row["phone"]), message: `${title}: ${body}` });
            } else if (ch === "push") {
              await this.sendPush(ref, {
                to_user_id: userId,
                title,
                body,
                url: typeof row["n_action_url"] === "string" ? row["n_action_url"] : undefined,
              });
            }
          }
          await this.db`
            UPDATE project_notification_escalations
            SET status = 'triggered', processed_at = ${nowIso}::timestamptz
            WHERE id = ${id}
          `;
          triggered += 1;
        } catch (err: unknown) {
          const msg = err instanceof Error ? err.message : String(err);
          await this.db`
            UPDATE project_notification_escalations
            SET status = 'failed', error_message = ${msg}, processed_at = ${nowIso}::timestamptz
            WHERE id = ${id}
          `;
        }
      }
      return { checked: rows.length, triggered, cancelled };
    } catch {
      return { checked: 0, triggered: 0, cancelled: 0 };
    }
  }
}

export function isWithinQuietHours(
  pref: { quiet_hours_start: string | null; quiet_hours_end: string | null; quiet_timezone_offset_min: number },
  nowDate = new Date(),
): boolean {
  if (!pref.quiet_hours_start || !pref.quiet_hours_end) return false;
  const parseHm = (val: string): number | null => {
    const m = /^(\d{2}):(\d{2})$/.exec(val.trim());
    if (!m) return null;
    return Number(m[1]) * 60 + Number(m[2]);
  };
  const startMin = parseHm(pref.quiet_hours_start);
  const endMin = parseHm(pref.quiet_hours_end);
  if (startMin === null || endMin === null || startMin === endMin) return false;

  const utcMin = nowDate.getUTCHours() * 60 + nowDate.getUTCMinutes();
  const localMin = ((utcMin + Math.trunc(pref.quiet_timezone_offset_min)) % 1440 + 1440) % 1440;
  if (startMin < endMin) {
    return localMin >= startMin && localMin < endMin;
  }
  return localMin >= startMin || localMin < endMin;
}

export const notificationDeliveryService = new NotificationDeliveryService();

export const notificationDeliveryInternals = {
  normalizeProjectNotificationConfig,
  shouldInterceptToDevInbox,
  isPreviewProjectConfig,
  validateEmailAddress,
  validateE164Phone,
  buildAliyunSmsSignedParams,
  formatEmailMimeMessage,
  signEs256Jwt,
  buildVapidJwt,
  buildApnsJwt,
  isWithinQuietHours,
};

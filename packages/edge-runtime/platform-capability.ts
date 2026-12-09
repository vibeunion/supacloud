import { createHmac, timingSafeEqual } from "node:crypto";

export const PLATFORM_CAPABILITY_SCOPES = [
  "ai",
  "notifications",
  "documents",
  "media",
  "search",
  "locks",
  "flags",
  "tabular",
  "content",
  "metering",
  "compliance",
  "browser",
  "audit",
  "sandbox",
  "connections",
  "crdt",
  "mcp",
  "sync",
  "rtc",
  "inbound_email",
  "moderation",
] as const;
export type PlatformCapabilityScope = (typeof PLATFORM_CAPABILITY_SCOPES)[number];

export interface PlatformCapabilityPayload {
  v: 1;
  aud: "supacloud-platform";
  scopes: PlatformCapabilityScope[];
  projectRef: string;
  sub: string;
  iat: number;
  exp: number;
}

export interface PlatformCapabilityOptions {
  projectRef: string;
  subject: string;
  scopes: readonly PlatformCapabilityScope[];
  ttlMs: number;
  now?: number;
}

export interface VerifyPlatformCapabilityOptions {
  projectRef?: string;
  scope: PlatformCapabilityScope;
  now?: number;
}

export type VerifyPlatformCapabilityResult =
  | { ok: true; payload: PlatformCapabilityPayload }
  | { ok: false; error: string };

function encodePayload(value: PlatformCapabilityPayload): string {
  return Buffer.from(JSON.stringify(value), "utf8").toString("base64url");
}

function normalizeScopes(scopes: readonly PlatformCapabilityScope[]): PlatformCapabilityScope[] {
  const unique = new Set<PlatformCapabilityScope>();
  for (const scope of scopes) {
    if (PLATFORM_CAPABILITY_SCOPES.includes(scope)) {
      unique.add(scope);
    }
  }
  return [...unique];
}

export function createPlatformCapability(
  signingSecret: string,
  options: PlatformCapabilityOptions,
): string {
  const secret = signingSecret.trim();
  const projectRef = options.projectRef.trim();
  const subject = options.subject.trim();
  const scopes = normalizeScopes(options.scopes);
  if (!secret) throw new Error("Platform capability signing secret must not be empty");
  if (!projectRef) throw new Error("Platform capability projectRef must not be empty");
  if (!subject) throw new Error("Platform capability subject must not be empty");
  if (scopes.length === 0) throw new Error("Platform capability requires at least one valid scope");
  if (!Number.isFinite(options.ttlMs) || options.ttlMs <= 0) {
    throw new Error("Platform capability ttlMs must be a positive number");
  }

  const issuedAt = Math.trunc(options.now ?? Date.now());
  const payload = encodePayload({
    v: 1,
    aud: "supacloud-platform",
    scopes,
    projectRef,
    sub: subject,
    iat: issuedAt,
    exp: issuedAt + Math.trunc(options.ttlMs),
  });
  const signature = createHmac("sha256", secret).update(payload).digest("base64url");
  return `${payload}.${signature}`;
}

export function verifyPlatformCapability(
  signingSecret: string,
  token: string,
  options: VerifyPlatformCapabilityOptions,
): VerifyPlatformCapabilityResult {
  const secret = signingSecret.trim();
  if (!secret) {
    return { ok: false, error: "Platform capability signing secret is not configured" };
  }
  const parts = token.trim().split(".");
  if (parts.length !== 2 || !parts[0] || !parts[1]) {
    return { ok: false, error: "Malformed platform capability token" };
  }

  const [encodedPayload, providedSignature] = parts;
  const expectedSignature = createHmac("sha256", secret).update(encodedPayload).digest();
  let providedBytes: Buffer;
  try {
    providedBytes = Buffer.from(providedSignature, "base64url");
  } catch {
    return { ok: false, error: "Invalid platform capability signature encoding" };
  }

  if (
    providedBytes.length !== expectedSignature.length
    || !timingSafeEqual(providedBytes, expectedSignature)
  ) {
    return { ok: false, error: "Invalid platform capability signature" };
  }

  let decoded: unknown;
  try {
    decoded = JSON.parse(Buffer.from(encodedPayload, "base64url").toString("utf8"));
  } catch {
    return { ok: false, error: "Malformed platform capability payload" };
  }

  if (!decoded || typeof decoded !== "object" || Array.isArray(decoded)) {
    return { ok: false, error: "Malformed platform capability payload" };
  }

  const record = decoded as Record<string, unknown>;
  if (record.v !== 1 || record.aud !== "supacloud-platform") {
    return { ok: false, error: "Unsupported platform capability token version or audience" };
  }
  if (typeof record.projectRef !== "string" || !record.projectRef.trim()) {
    return { ok: false, error: "Platform capability token missing projectRef" };
  }
  if (options.projectRef && record.projectRef !== options.projectRef) {
    return { ok: false, error: "Platform capability token projectRef mismatch" };
  }
  if (typeof record.sub !== "string" || !record.sub.trim()) {
    return { ok: false, error: "Platform capability token missing subject" };
  }
  if (!Array.isArray(record.scopes) || !record.scopes.includes(options.scope)) {
    return { ok: false, error: `Platform capability token lacks '${options.scope}' scope` };
  }
  const now = options.now ?? Date.now();
  if (typeof record.exp !== "number" || !Number.isFinite(record.exp) || record.exp <= now) {
    return { ok: false, error: "Platform capability token expired" };
  }
  if (typeof record.iat !== "number" || !Number.isFinite(record.iat) || record.iat > now + 30_000) {
    return { ok: false, error: "Platform capability token issued in the future" };
  }

  const scopes = normalizeScopes(
    record.scopes.filter((item): item is PlatformCapabilityScope =>
      typeof item === "string" && PLATFORM_CAPABILITY_SCOPES.includes(item as PlatformCapabilityScope),
    ),
  );

  return {
    ok: true,
    payload: {
      v: 1,
      aud: "supacloud-platform",
      scopes,
      projectRef: record.projectRef,
      sub: record.sub,
      iat: record.iat,
      exp: record.exp,
    },
  };
}

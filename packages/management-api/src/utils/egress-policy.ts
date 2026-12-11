import { isIP } from "node:net";
import { isBlockedOutboundAddress } from "./outbound-http";

export const EGRESS_CHANNELS = [
  "edge_fetch",
  "webhook",
  "fdw",
  "pg_net",
  "image_source",
  "log_drain",
  "ai_gateway",
  "captcha",
  "notification",
  "content_extract",
  "browser_render",
  "user_connections",
  "moderation",
] as const;

export type EgressChannel = (typeof EGRESS_CHANNELS)[number];

export type EgressChannelOverride = {
  allowed_domains?: string[];
  timeout_ms?: number;
  max_response_bytes?: number;
};

export type ProjectEgressPolicy = {
  enabled: boolean;
  mode: "allowlist" | "denylist_private_only";
  allowed_domains: string[];
  denied_domains: string[];
  allowed_ports: number[];
  allow_private_addresses: boolean;
  timeout_ms: number;
  max_response_bytes: number;
  max_concurrent_requests: number;
  max_redirects: number;
  channel_overrides: Partial<Record<EgressChannel, EgressChannelOverride>>;
};

export const DEFAULT_PROJECT_EGRESS_POLICY: ProjectEgressPolicy = {
  enabled: true,
  mode: "denylist_private_only",
  allowed_domains: [],
  denied_domains: [],
  allowed_ports: [80, 443],
  allow_private_addresses: false,
  timeout_ms: 10_000,
  max_response_bytes: 2 * 1024 * 1024,
  max_concurrent_requests: 20,
  max_redirects: 5,
  channel_overrides: {},
};

const MAX_TIMEOUT_MS = 60_000;
const MIN_TIMEOUT_MS = 250;
const MAX_RESPONSE_BYTES_LIMIT = 16 * 1024 * 1024;
const MAX_CONCURRENT_LIMIT = 200;
const MAX_REDIRECTS_LIMIT = 10;

const BLOCKED_HOSTNAMES = new Set([
  "localhost",
  "localhost.localdomain",
  "metadata",
  "metadata.google.internal",
  "169.254.169.254",
]);

export function normalizedEgressHostname(hostname: string): string {
  const trimmed = hostname.trim().toLowerCase().replace(/\.$/, "");
  return trimmed.startsWith("[") && trimmed.endsWith("]")
    ? trimmed.slice(1, -1)
    : trimmed;
}

export function isAlternateNumericHost(hostname: string): boolean {
  const clean = normalizedEgressHostname(hostname);
  if (!clean) return false;
  if (clean.includes(":")) return false; // IPv6
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(clean)) return false; // standard dotted IPv4
  if (clean.startsWith("0x") && /^0x[0-9a-f]+$/.test(clean)) return true;
  if (/^\d+$/.test(clean)) return true; // decimal integer IP e.g. 2130706433
  if (/^0[0-7]*(\.0?[0-7]+){1,3}$/.test(clean)) return true; // octal dotted IP e.g. 0177.0.0.1
  return false;
}

export function normalizeDomainPattern(raw: string): string {
  const trimmed = normalizedEgressHostname(raw);
  if (!trimmed || trimmed.length > 253) {
    throw new Error(`Invalid domain pattern: ${raw}`);
  }
  if (trimmed === "*") {
    throw new Error("Bare wildcard '*' is not allowed in domain patterns");
  }
  const withoutWildcard = trimmed.startsWith("*.") ? trimmed.slice(2) : trimmed;
  if (withoutWildcard.includes("*") || !/^[a-z0-9.-]+$/.test(withoutWildcard)) {
    throw new Error(`Invalid domain pattern: ${raw}`);
  }
  return trimmed;
}

export function matchesDomainPattern(hostname: string, pattern: string): boolean {
  const host = normalizedEgressHostname(hostname);
  const pat = normalizedEgressHostname(pattern);
  if (!host || !pat) return false;
  if (pat.startsWith("*.")) {
    const suffix = pat.slice(2);
    return host === suffix || host.endsWith(`.${suffix}`);
  }
  return host === pat;
}

function clampInt(value: unknown, fallback: number, min: number, max: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.max(min, Math.min(max, Math.trunc(value)));
}

function normalizeDomainList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const unique = new Set<string>();
  for (const item of value) {
    if (typeof item !== "string" || !item.trim()) continue;
    unique.add(normalizeDomainPattern(item));
  }
  return [...unique];
}

function normalizePorts(value: unknown): number[] {
  if (!Array.isArray(value) || value.length === 0) return [...DEFAULT_PROJECT_EGRESS_POLICY.allowed_ports];
  const unique = new Set<number>();
  for (const item of value) {
    if (typeof item === "number" && Number.isInteger(item) && item >= 1 && item <= 65535) {
      unique.add(item);
    }
  }
  return unique.size > 0 ? [...unique] : [...DEFAULT_PROJECT_EGRESS_POLICY.allowed_ports];
}

/**
 * Older Management API builds bound the serialized policy text to a jsonb
 * parameter, so the column holds a JSON *string* rather than a JSON object.
 * Decode that shape once so an existing row keeps working across a restart
 * instead of silently falling back to the defaults.
 */
function decodeSerializedPolicy(raw: unknown): unknown {
  if (typeof raw !== "string") return raw;
  const trimmed = raw.trim();
  if (!trimmed.startsWith("{") || !trimmed.endsWith("}")) return undefined;
  try {
    const decoded: unknown = JSON.parse(trimmed);
    return decoded && typeof decoded === "object" && !Array.isArray(decoded) ? decoded : undefined;
  } catch {
    return undefined;
  }
}

export function normalizeProjectEgressPolicy(raw: unknown): ProjectEgressPolicy {
  const decoded = decodeSerializedPolicy(raw);
  if (!decoded || typeof decoded !== "object" || Array.isArray(decoded)) {
    return { ...DEFAULT_PROJECT_EGRESS_POLICY, channel_overrides: {} };
  }
  const obj = decoded as Record<string, unknown>;
  const mode = obj["mode"] === "allowlist" ? "allowlist" : "denylist_private_only";
  const rawOverrides = obj["channel_overrides"];
  const overridesRaw = rawOverrides && typeof rawOverrides === "object" && !Array.isArray(rawOverrides)
    ? (rawOverrides as Record<string, unknown>)
    : {};
  const channelOverrides: Partial<Record<EgressChannel, EgressChannelOverride>> = {};
  for (const channel of EGRESS_CHANNELS) {
    const entry = overridesRaw[channel];
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    const item = entry as Record<string, unknown>;
    const normalizedEntry: EgressChannelOverride = {};
    if (Array.isArray(item["allowed_domains"])) {
      normalizedEntry.allowed_domains = normalizeDomainList(item["allowed_domains"]);
    }
    if (typeof item["timeout_ms"] === "number") {
      normalizedEntry.timeout_ms = clampInt(item["timeout_ms"], DEFAULT_PROJECT_EGRESS_POLICY.timeout_ms, MIN_TIMEOUT_MS, MAX_TIMEOUT_MS);
    }
    if (typeof item["max_response_bytes"] === "number") {
      normalizedEntry.max_response_bytes = clampInt(item["max_response_bytes"], DEFAULT_PROJECT_EGRESS_POLICY.max_response_bytes, 1024, MAX_RESPONSE_BYTES_LIMIT);
    }
    channelOverrides[channel] = normalizedEntry;
  }

  return {
    enabled: typeof obj["enabled"] === "boolean" ? obj["enabled"] : true,
    mode,
    allowed_domains: normalizeDomainList(obj["allowed_domains"]),
    denied_domains: normalizeDomainList(obj["denied_domains"]),
    allowed_ports: normalizePorts(obj["allowed_ports"]),
    allow_private_addresses: obj["allow_private_addresses"] === true,
    timeout_ms: clampInt(obj["timeout_ms"], DEFAULT_PROJECT_EGRESS_POLICY.timeout_ms, MIN_TIMEOUT_MS, MAX_TIMEOUT_MS),
    max_response_bytes: clampInt(obj["max_response_bytes"], DEFAULT_PROJECT_EGRESS_POLICY.max_response_bytes, 1024, MAX_RESPONSE_BYTES_LIMIT),
    max_concurrent_requests: clampInt(obj["max_concurrent_requests"], DEFAULT_PROJECT_EGRESS_POLICY.max_concurrent_requests, 1, MAX_CONCURRENT_LIMIT),
    max_redirects: clampInt(obj["max_redirects"], DEFAULT_PROJECT_EGRESS_POLICY.max_redirects, 0, MAX_REDIRECTS_LIMIT),
    channel_overrides: channelOverrides,
  };
}

export function effectivePort(url: URL): number {
  if (url.port) return Number.parseInt(url.port, 10);
  return url.protocol === "https:" ? 443 : 80;
}

export type EgressEvaluationResult =
  | {
    allowed: true;
    url: string;
    hostname: string;
    port: number;
    effectiveTimeoutMs: number;
    effectiveMaxResponseBytes: number;
  }
  | {
    allowed: false;
    code: string;
    reason: string;
    hostname?: string;
    port?: number;
  };

export function evaluateEgressTarget(
  rawUrl: string,
  channel: EgressChannel,
  policy: ProjectEgressPolicy,
  resolvedAddresses?: ReadonlyArray<{ address: string }>,
): EgressEvaluationResult {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    return { allowed: false, code: "egress_invalid_url", reason: "url must be a valid HTTP(S) URL" };
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return { allowed: false, code: "egress_unsupported_scheme", reason: `Unsupported protocol: ${parsed.protocol}` };
  }

  const hostname = normalizedEgressHostname(parsed.hostname);
  const port = effectivePort(parsed);
  if (!hostname || isAlternateNumericHost(hostname)) {
    return { allowed: false, code: "egress_invalid_host", reason: "Target host is invalid or uses non-standard numeric encoding", hostname, port };
  }

  if (!policy.allow_private_addresses) {
    if (BLOCKED_HOSTNAMES.has(hostname) || hostname.endsWith(".localhost")) {
      return { allowed: false, code: "egress_private_host_blocked", reason: `Loopback or metadata host blocked: ${hostname}`, hostname, port };
    }
    if (isIP(hostname) && isBlockedOutboundAddress(hostname)) {
      return { allowed: false, code: "egress_private_ip_blocked", reason: `Private or reserved IP blocked: ${hostname}`, hostname, port };
    }
  }

  if (resolvedAddresses && resolvedAddresses.length > 0 && !policy.allow_private_addresses) {
    for (const candidate of resolvedAddresses) {
      if (isBlockedOutboundAddress(candidate.address)) {
        return {
          allowed: false,
          code: "egress_resolved_private_ip_blocked",
          reason: `Target ${hostname} resolved to blocked address ${candidate.address}`,
          hostname,
          port,
        };
      }
    }
  }

  if (!policy.enabled) {
    return {
      allowed: true,
      url: parsed.toString(),
      hostname,
      port,
      effectiveTimeoutMs: policy.timeout_ms,
      effectiveMaxResponseBytes: policy.max_response_bytes,
    };
  }

  if (!policy.allowed_ports.includes(port)) {
    return {
      allowed: false,
      code: "egress_port_blocked",
      reason: `Port ${port} is not permitted by project egress policy`,
      hostname,
      port,
    };
  }

  if (policy.denied_domains.some((pattern) => matchesDomainPattern(hostname, pattern))) {
    return {
      allowed: false,
      code: "egress_domain_denied",
      reason: `Domain ${hostname} is explicitly denied by project egress policy`,
      hostname,
      port,
    };
  }

  const override = policy.channel_overrides[channel];
  const allowlist = override?.allowed_domains ?? policy.allowed_domains;
  if (policy.mode === "allowlist") {
    if (!allowlist.some((pattern) => matchesDomainPattern(hostname, pattern))) {
      return {
        allowed: false,
        code: "egress_domain_not_allowlisted",
        reason: `Domain ${hostname} is not in project egress allowlist for channel ${channel}`,
        hostname,
        port,
      };
    }
  }

  return {
    allowed: true,
    url: parsed.toString(),
    hostname,
    port,
    effectiveTimeoutMs: override?.timeout_ms ?? policy.timeout_ms,
    effectiveMaxResponseBytes: override?.max_response_bytes ?? policy.max_response_bytes,
  };
}

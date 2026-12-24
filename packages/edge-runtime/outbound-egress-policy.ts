import { lookup } from "node:dns/promises";
import { BlockList, isIP } from "node:net";

type FetchLike = typeof globalThis.fetch;

const BLOCKED_HOSTNAMES = new Set([
  "localhost",
  "localhost.localdomain",
  "metadata",
  "metadata.google.internal",
]);

const BLOCKED_ADDRESSES = new BlockList();
for (const [address, prefix] of [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8],
  ["169.254.0.0", 16], ["172.16.0.0", 12], ["192.0.0.0", 24], ["192.0.2.0", 24],
  ["192.168.0.0", 16], ["198.18.0.0", 15], ["198.51.100.0", 24], ["203.0.113.0", 24],
  ["224.0.0.0", 4], ["240.0.0.0", 4],
] as Array<[string, number]>) {
  BLOCKED_ADDRESSES.addSubnet(address, prefix, "ipv4");
}
for (const [address, prefix] of [
  ["::", 128], ["::1", 128], ["64:ff9b::", 96], ["64:ff9b:1::", 48],
  ["100::", 64], ["2001::", 32], ["2001:db8::", 32], ["2002::", 16],
  ["fc00::", 7], ["fe80::", 10], ["ff00::", 8],
] as Array<[string, number]>) {
  BLOCKED_ADDRESSES.addSubnet(address, prefix, "ipv6");
}

function normalizeHost(hostname: string): string {
  const lower = hostname.trim().toLowerCase().replace(/\.$/, "");
  return lower.startsWith("[") && lower.endsWith("]") ? lower.slice(1, -1) : lower;
}

function mappedIpv4(address: string): string | null {
  const lower = normalizeHost(address);
  if (lower.startsWith("::ffff:")) {
    const suffix = lower.slice(7);
    if (isIP(suffix) === 4) return suffix;
    const parts = suffix.split(":");
    if (parts.length !== 2 || parts.some((part) => !/^[0-9a-f]{1,4}$/.test(part))) return null;
    const bytes = parts.flatMap((part) => {
      const seg = Number.parseInt(part, 16);
      return [seg >> 8, seg & 255];
    });
    return bytes.join(".");
  }
  if (lower.startsWith("::") && lower.length > 2) {
    const compatSuffix = lower.slice(2);
    if (isIP(compatSuffix) === 4) return compatSuffix;
  }
  return null;
}

export function isBlockedEdgeOutboundAddress(address: string): boolean {
  const normalized = normalizeHost(address);
  const mapped = mappedIpv4(normalized);
  if (mapped) return BLOCKED_ADDRESSES.check(mapped, "ipv4");
  const family = isIP(normalized);
  if (family === 4) return BLOCKED_ADDRESSES.check(normalized, "ipv4");
  if (family === 6) return BLOCKED_ADDRESSES.check(normalized, "ipv6");
  return true;
}

function isAlternateNumericHost(hostname: string): boolean {
  if (!hostname || hostname.includes(":")) return false;
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(hostname)) return false;
  if (hostname.startsWith("0x") && /^0x[0-9a-f]+$/.test(hostname)) return true;
  if (/^\d+$/.test(hostname)) return true;
  if (/^0[0-7]*(\.0?[0-7]+){1,3}$/.test(hostname)) return true;
  return false;
}

function matchesHostPattern(hostname: string, pattern: string): boolean {
  const host = normalizeHost(hostname);
  const pat = normalizeHost(pattern);
  if (!host || !pat) return false;
  if (pat.startsWith("*.")) {
    const suffix = pat.slice(2);
    return host === suffix || host.endsWith(`.${suffix}`);
  }
  return host === pat;
}

export interface EdgeProjectEgressPolicy {
  enabled: boolean;
  mode: "allowlist" | "denylist_private_only";
  allowed_domains: string[];
  denied_domains: string[];
  allowed_ports: number[];
  allow_private_addresses: boolean;
  max_redirects: number;
}

export function parseEdgeProjectEgressPolicyPayload(
  payload: unknown,
  fallback: EdgeProjectEgressPolicy,
): EdgeProjectEgressPolicy & { channel_edge_fetch_domains?: string[] } {
  const root = payload && typeof payload === "object" && !Array.isArray(payload)
    ? payload as Record<string, unknown>
    : null;
  if (!root) return { ...fallback, allowed_domains: [...fallback.allowed_domains], denied_domains: [...fallback.denied_domains], allowed_ports: [...fallback.allowed_ports] };
  const wrapped = root.policy && typeof root.policy === "object" && !Array.isArray(root.policy)
    ? root.policy as Record<string, unknown>
    : root;
  const overrides = wrapped.channel_overrides && typeof wrapped.channel_overrides === "object"
    ? wrapped.channel_overrides as Record<string, unknown>
    : {};
  const edgeFetchOverride = overrides.edge_fetch && typeof overrides.edge_fetch === "object"
    ? overrides.edge_fetch as Record<string, unknown>
    : {};
  const channelDomains = Array.isArray(edgeFetchOverride.allowed_domains)
    ? edgeFetchOverride.allowed_domains.filter((item): item is string => typeof item === "string")
    : [];
  const baseDomains = Array.isArray(wrapped.allowed_domains)
    ? wrapped.allowed_domains.filter((item): item is string => typeof item === "string")
    : fallback.allowed_domains;
  return {
    enabled: wrapped.enabled !== false,
    mode: wrapped.mode === "allowlist" ? "allowlist" : "denylist_private_only",
    allowed_domains: [...baseDomains],
    denied_domains: Array.isArray(wrapped.denied_domains)
      ? wrapped.denied_domains.filter((item): item is string => typeof item === "string")
      : [...fallback.denied_domains],
    allowed_ports: Array.isArray(wrapped.allowed_ports)
      ? wrapped.allowed_ports.filter((item): item is number => typeof item === "number")
      : [...fallback.allowed_ports],
    allow_private_addresses: wrapped.allow_private_addresses === true,
    max_redirects: typeof wrapped.max_redirects === "number" ? wrapped.max_redirects : fallback.max_redirects,
    channel_edge_fetch_domains: channelDomains,
  };
}

export type EdgeOutboundPolicyOptions = {
  allowedHosts?: string[];
  policyAllowedHosts?: string[];
  mode?: "allowlist" | "denylist_private_only";
  deniedHosts?: string[];
  allowedPorts?: number[];
  trustedOrigins?: string[];
  allowPrivate?: boolean;
  maxRedirects?: number;
  strictFetchRedirectError?: boolean;
  strictFetchCacheMode?: boolean;
  lookupImpl?: (hostname: string) => Promise<Array<{ address: string }>>;
};

const TRUSTED_ORIGIN_ENV_KEYS = [
  "SUPABASE_URL",
  "API_EXTERNAL_URL",
  "SUPACLOUD_INTERNAL_REST_URL",
  "SUPACLOUD_INTERNAL_SUPABASE_URL",
  "SUPACLOUD_EDGE_TRUSTED_S3_ENDPOINT",
] as const;

/**
 * Host-controlled comma-separated list of additional trusted egress origins.
 * Platform operators use this to explicitly trust internal endpoints such as
 * an on-premise LIMS or object storage gateway that runs on a private network
 * with a non-standard port. Each entry must be a full http(s) origin
 * (for example `https://lims.internal:9000`). Origins listed here bypass the
 * project egress port check, private-address block, deny list, and allowlist,
 * matching the semantics of the platform built-in trusted origins. This value
 * is read only from the host process environment so tenants cannot widen
 * their own egress surface.
 */
export const TRUSTED_EGRESS_ORIGINS_HOST_ENV = "SUPACLOUD_EDGE_TRUSTED_EGRESS_ORIGINS";

function isLoopbackHostname(hostname: string): boolean {
  const normalized = normalizeHost(hostname);
  return normalized === "localhost" || normalized === "::1" || /^127\./.test(normalized);
}

/** Extract trusted HTTP(S) origins from Supabase/SupaCloud environment URLs. */
export function trustedOriginsFromEnv(env: Record<string, string | undefined>): string[] {
  const origins = new Set<string>();
  for (const key of TRUSTED_ORIGIN_ENV_KEYS) {
    const value = env[key];
    if (!value) continue;
    try {
      const parsed = new URL(value);
      if (key === "SUPACLOUD_EDGE_TRUSTED_S3_ENDPOINT"
        && (parsed.protocol !== "http:" || !isLoopbackHostname(parsed.hostname))) {
        continue;
      }
      if (parsed.protocol === "http:" || parsed.protocol === "https:") {
        origins.add(parsed.origin);
      }
    } catch {
      // Ignore malformed env URLs
    }
  }
  return [...origins];
}

/** Parse a comma-separated list of trusted egress origins from host env. */
export function parseTrustedEgressOrigins(value: string | undefined): string[] {
  if (!value) return [];
  const origins = new Set<string>();
  for (const entry of value.split(",")) {
    const trimmed = entry.trim();
    if (!trimmed) continue;
    try {
      const parsed = new URL(trimmed);
      if (parsed.protocol === "http:" || parsed.protocol === "https:") {
        origins.add(parsed.origin);
      }
    } catch {
      // Ignore malformed entries; operators can correct them without breaking dispatch.
    }
  }
  return [...origins];
}

export async function validateEdgeOutboundUrl(
  rawUrl: string,
  options: EdgeOutboundPolicyOptions,
): Promise<URL> {
  const url = new URL(rawUrl);
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error(`Outbound protocol is not allowed: ${url.protocol}`);
  }

  const hostname = normalizeHost(url.hostname);
  if (!hostname || isAlternateNumericHost(hostname)) {
    throw new Error(`Outbound host is invalid or blocked: ${url.hostname}`);
  }

  const isTrustedOrigin = (options.trustedOrigins ?? []).includes(url.origin);
  if (!isTrustedOrigin && options.allowedPorts && options.allowedPorts.length > 0) {
    const port = url.port ? Number(url.port) : (url.protocol === "https:" ? 443 : 80);
    if (!options.allowedPorts.includes(port)) {
      throw new Error(`Outbound port is blocked by project egress policy: ${port}`);
    }
  }

  const literalFamily = isIP(hostname);
  if (!options.allowPrivate && !isTrustedOrigin) {
    if (
      BLOCKED_HOSTNAMES.has(hostname) ||
      hostname.endsWith(".localhost") ||
      hostname.endsWith(".internal") ||
      hostname.endsWith(".local")
    ) {
      throw new Error(`Outbound private or local host is blocked by egress policy: ${url.hostname}`);
    }

    if (literalFamily && isBlockedEdgeOutboundAddress(hostname)) {
      throw new Error(`Outbound private IP is blocked by egress policy: ${hostname}`);
    }
  }

  // Reject explicit policy denials before resolving DNS. This avoids waiting on
  // hostname resolution (or leaking lookups) for hosts the policy already forbids.
  if (!isTrustedOrigin && options.deniedHosts && options.deniedHosts.length > 0) {
    if (options.deniedHosts.some((pattern) => matchesHostPattern(hostname, pattern))) {
      throw new Error(`Outbound host is denied by project egress policy: ${url.hostname}`);
    }
  }

  if (!isTrustedOrigin && options.mode === "allowlist") {
    const policyHosts = options.policyAllowedHosts ?? options.allowedHosts ?? [];
    if (policyHosts.length === 0 || !policyHosts.some((pattern) => matchesHostPattern(hostname, pattern))) {
      throw new Error(`Outbound host is not allowed by project egress allowlist: ${url.hostname}`);
    }
  }

  if (options.allowedHosts !== undefined) {
    const permitted = options.allowedHosts.some((pattern) => matchesHostPattern(hostname, pattern));
    if (!permitted) {
      throw new Error(`Outbound host is not allowed by Function capability policy: ${url.hostname}`);
    }
  }

  if (!options.allowPrivate && !isTrustedOrigin && !literalFamily) {
    const dnsLookup = options.lookupImpl ?? (async (host: string) => lookup(host, { all: true, verbatim: true }));
    let resolved: Array<{ address: string }>;
    try {
      resolved = await dnsLookup(hostname);
    } catch {
      throw new Error(`Outbound host DNS resolution failed under egress policy: ${hostname}`);
    }
    if (!Array.isArray(resolved) || resolved.length === 0) {
      throw new Error(`Outbound host resolved to no addresses under egress policy: ${hostname}`);
    }
    if (resolved.some((entry) => isBlockedEdgeOutboundAddress(entry.address))) {
      throw new Error(`Outbound host resolved to a blocked private address: ${hostname}`);
    }
  }

  return url;
}

const DISALLOWED_SHARED_FETCH_CACHE_MODES = new Set<string>([
  "force-cache",
  "only-if-cached",
]);

function extractRequestCacheMode(
  input: string | URL | Request,
  init: RequestInit | undefined,
): string | undefined {
  if (init?.cache !== undefined) return init.cache;
  if (typeof input === "object" && !(input instanceof URL) && "cache" in input) {
    return typeof input.cache === "string" ? input.cache : undefined;
  }
  return undefined;
}

function extractRequestRedirectMode(
  input: string | URL | Request,
  init: RequestInit | undefined,
): RequestRedirect | undefined {
  if (init?.redirect !== undefined) return init.redirect;
  if (typeof input === "object" && !(input instanceof URL) && "redirect" in input) {
    return input.redirect;
  }
  return undefined;
}

export function createEdgeOutboundFetch(
  originalFetch: FetchLike,
  options: EdgeOutboundPolicyOptions,
): FetchLike {
  const maxRedirects = options.maxRedirects ?? 5;
  return (async (input, init) => {
    if (options.strictFetchCacheMode === true) {
      const cacheMode = extractRequestCacheMode(input, init);
      if (cacheMode !== undefined && DISALLOWED_SHARED_FETCH_CACHE_MODES.has(cacheMode)) {
        throw new TypeError(
          `Unsupported shared fetch cache mode in multi-tenant Edge Runtime: ${cacheMode}`,
        );
      }
    }

    const initialUrl = typeof input === "string"
      ? input
      : input instanceof URL
        ? input.href
        : input.url;

    const redirectMode = extractRequestRedirectMode(input, init);
    const requestedManual = redirectMode === "manual";
    const requestedError = options.strictFetchRedirectError === true && redirectMode === "error";

    let currentUrl = initialUrl;
    let currentInit = init;
    for (let hop = 0; hop <= maxRedirects; hop += 1) {
      await validateEdgeOutboundUrl(currentUrl, options);
      const response = await originalFetch(
        hop === 0 && typeof input !== "string" && !(input instanceof URL)
          ? input
          : currentUrl,
        requestedManual
          ? currentInit
          : { ...currentInit, redirect: "manual" },
      );

      if (response.status >= 300 && response.status < 400) {
        if (requestedError) {
          throw new TypeError("Outbound redirect blocked by redirect: 'error' policy");
        }
        if (!requestedManual && hop < maxRedirects) {
          const location = response.headers.get("location");
          if (!location) return response;
          currentUrl = new URL(location, currentUrl).toString();
          if (response.status === 303 && currentInit?.method && currentInit.method.toUpperCase() !== "HEAD") {
            currentInit = { ...currentInit, method: "GET", body: undefined };
          }
          continue;
        }
      }
      return response;
    }

    throw new Error(`Outbound request exceeded maximum redirects (${maxRedirects})`);
  }) as FetchLike;
}

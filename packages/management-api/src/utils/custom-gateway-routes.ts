import { normalizeGatewayHost } from "./gateway-domains";
import { uniqueStrings } from "./strings";

export type CustomGatewayProtocol = "http" | "https";
export type CustomGatewayManagedUpstream = "edge-functions";
export type CustomGatewayRedirectStatus = 301 | 302 | 307 | 308;

export const MAX_CUSTOM_GATEWAY_HOSTS = 20;
export const MAX_CUSTOM_GATEWAY_PATHS = 32;

export interface CustomGatewayRouteConfig {
  id: string;
  hosts: string[];
  path: string | string[];
  upstream?: string;
  managed_upstream?: CustomGatewayManagedUpstream;
  upstream_tls_insecure_skip_verify?: boolean;
  static_root?: string;
  spa?: boolean;
  protocol?: CustomGatewayProtocol;
  redirect_to?: string;
  redirect_status?: CustomGatewayRedirectStatus;
  rewrite_uri?: string;
  strip_prefix?: string;
  headers?: Record<string, string>;
  cors?: string[];
  priority?: number;
  enabled?: boolean;
}

const RESERVED_CUSTOM_PROXY_REQUEST_HEADERS = new Set([
  "x-project-ref",
  "x-supabase-project",
  "x-supacloud-internal-auth",
  "x-supacloud-internal-token",
]);

export function isBlockedPostrustCustomRateLimitPath(rawPath: string): boolean {
  const normalized = rawPath.trim().startsWith("/") ? rawPath.trim() : `/${rawPath.trim()}`;
  if (!normalized.startsWith("/rest/v1")) return false;
  const suffix = normalized.replace(/\/+$/, "").slice("/rest/v1".length);
  return (
    suffix === "/admin"
    || suffix === "/metrics"
    || suffix === "/health"
    || suffix === "/ready"
    || suffix === "/live"
    || suffix === "/api/graphql"
    || suffix === "/rpc/graphql"
    || suffix === "/internal"
    || suffix === "/_"
    || suffix.startsWith("/admin/")
    || suffix.startsWith("/internal/")
    || suffix.startsWith("/rpc/graphql/")
    || suffix.startsWith("/_/")
  );
}

function normalizeCustomPath(pathValue: string): string {
  const value = String(pathValue || "").trim();
  if (!value.startsWith("/") || value.includes("://") || /[\r\n\t]/.test(value)) {
    throw new Error("Custom route path must start with / and must not contain a URL or control characters");
  }
  return value;
}

function normalizeCustomStaticRoot(root: string): string {
  const value = String(root || "").trim();
  if (!value.startsWith("/") || value.includes("\0") || value.split("/").includes("..")) {
    throw new Error("Custom route static_root must be an absolute path without traversal segments");
  }
  return value.replace(/\/+$/, "") || "/";
}

function normalizeCustomRewriteUri(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  const normalized = String(value || "").trim();
  if (!normalized) return undefined;
  if (!normalized.startsWith("/") || /[\r\n\t]/.test(normalized) || normalized.includes("://")) {
    throw new Error("Custom route rewrite_uri must start with / and must not contain a URL or control characters");
  }
  return normalized;
}

function normalizeCustomStripPrefix(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  const normalized = normalizeCustomPath(value).replace(/\/+$/, "");
  return normalized || "/";
}

function normalizeCustomProtocol(
  value: CustomGatewayProtocol | undefined,
): CustomGatewayProtocol | undefined {
  if (value === undefined) return undefined;
  if (value !== "http" && value !== "https") {
    throw new Error("Custom route protocol must be http or https");
  }
  return value;
}

function normalizeCustomRedirectTo(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  const normalized = String(value || "").trim();
  if (!normalized || /[\r\n\t\0]/.test(normalized)) {
    throw new Error("Custom route redirect_to is invalid");
  }

  const requestUriPlaceholder = "{http.request.uri}";
  const placeholderIndex = normalized.indexOf(requestUriPlaceholder);
  if (
    placeholderIndex >= 0
    && (normalized.lastIndexOf(requestUriPlaceholder) !== placeholderIndex
      || placeholderIndex + requestUriPlaceholder.length !== normalized.length)
  ) {
    throw new Error("Custom route redirect_to only supports one trailing {http.request.uri} placeholder");
  }
  const testableUrl = placeholderIndex >= 0 ? normalized.slice(0, placeholderIndex) : normalized;
  if (/[{}]/.test(testableUrl)) {
    throw new Error("Custom route redirect_to only supports the {http.request.uri} placeholder");
  }
  try {
    const parsed = new URL(testableUrl);
    if (!/^https?:$/.test(parsed.protocol) || !parsed.host || parsed.username || parsed.password) {
      throw new Error("invalid redirect URL");
    }
  } catch {
    throw new Error("Custom route redirect_to must be an absolute http(s) URL");
  }
  return normalized;
}

function normalizeCustomRedirectStatus(
  value: CustomGatewayRedirectStatus | undefined,
  hasRedirect: boolean,
): CustomGatewayRedirectStatus | undefined {
  if (value === undefined) return hasRedirect ? 308 : undefined;
  if (!hasRedirect) throw new Error("Custom route redirect_status requires redirect_to");
  if (![301, 302, 307, 308].includes(value)) {
    throw new Error("Custom route redirect_status must be one of 301, 302, 307 or 308");
  }
  return value;
}

export function normalizeCustomUpstream(upstream: string): { dial: string; tls: boolean } {
  const value = String(upstream || "").trim();
  if (!value || /[\r\n\t]/.test(value)) throw new Error("Custom route upstream is invalid");
  if (/^https?:\/\//i.test(value)) {
    const parsed = new URL(value);
    if (parsed.pathname !== "/" || parsed.search || parsed.hash) {
      throw new Error("Custom route upstream URL must not include path, query, or hash");
    }
    const tls = parsed.protocol === "https:";
    return { dial: `${parsed.hostname}:${parsed.port || (tls ? "443" : "80")}`, tls };
  }
  if (value.includes("/") || !/^[^:]+:\d+$/.test(value)) {
    throw new Error("Custom route upstream must be host:port or an http(s)://host[:port] URL");
  }
  return { dial: value, tls: false };
}

function normalizeCustomManagedUpstream(
  value: CustomGatewayManagedUpstream | undefined,
): CustomGatewayManagedUpstream | undefined {
  if (value === undefined) return undefined;
  if (value !== "edge-functions") {
    throw new Error("Custom route managed_upstream must be edge-functions");
  }
  return value;
}

function normalizeCustomHeaders(
  headers: Record<string, string> | undefined,
): Record<string, string> | undefined {
  if (!headers) return undefined;
  const normalized: Record<string, string> = {};
  for (const [key, value] of Object.entries(headers)) {
    const header = key.trim();
    if (!/^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/.test(header)) {
      throw new Error(`Invalid custom route header name: ${key}`);
    }
    if (/[\r\n]/.test(String(value))) throw new Error(`Invalid custom route header value for ${key}`);
    normalized[header] = String(value);
  }
  return Object.keys(normalized).length > 0 ? normalized : undefined;
}

function normalizeCustomProxyHeaders(
  headers: Record<string, string> | undefined,
): Record<string, string> | undefined {
  const normalized = normalizeCustomHeaders(headers);
  for (const header of Object.keys(normalized || {})) {
    if (RESERVED_CUSTOM_PROXY_REQUEST_HEADERS.has(header.toLowerCase())) {
      throw new Error(`Custom proxy route headers must not override reserved header: ${header}`);
    }
  }
  return normalized;
}

export function normalizeCustomGatewayRoute(
  input: CustomGatewayRouteConfig,
): CustomGatewayRouteConfig {
  const id = String(input.id || "").trim();
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(id)) {
    throw new Error("Custom route id must be 1-64 characters of letters, numbers, _ or -");
  }

  const hosts = uniqueStrings((input.hosts || []).map(normalizeGatewayHost).filter(Boolean));
  if (hosts.length === 0 || hosts.length > MAX_CUSTOM_GATEWAY_HOSTS) {
    throw new Error(`Custom route requires 1-${MAX_CUSTOM_GATEWAY_HOSTS} hosts`);
  }
  const normalizedPaths = uniqueStrings(
    (Array.isArray(input.path) ? input.path : [input.path]).map(normalizeCustomPath),
  );
  if (normalizedPaths.length === 0 || normalizedPaths.length > MAX_CUSTOM_GATEWAY_PATHS) {
    throw new Error(`Custom route requires 1-${MAX_CUSTOM_GATEWAY_PATHS} paths`);
  }

  const hasUpstream = typeof input.upstream === "string" && input.upstream.trim().length > 0;
  const managedUpstream = normalizeCustomManagedUpstream(input.managed_upstream);
  const hasManagedUpstream = managedUpstream !== undefined;
  const hasStaticRoot = typeof input.static_root === "string" && input.static_root.trim().length > 0;
  const redirectTo = normalizeCustomRedirectTo(input.redirect_to);
  const hasRedirect = typeof redirectTo === "string";
  if ([hasUpstream, hasManagedUpstream, hasStaticRoot, hasRedirect].filter(Boolean).length !== 1) {
    throw new Error("Custom route must set exactly one of upstream, managed_upstream, static_root or redirect_to");
  }
  if (input.spa === true && !hasStaticRoot) {
    throw new Error("Custom route spa option requires static_root");
  }

  const rewriteUri = normalizeCustomRewriteUri(input.rewrite_uri);
  const stripPrefix = normalizeCustomStripPrefix(input.strip_prefix);
  if (rewriteUri && stripPrefix) throw new Error("Custom route must not set both rewrite_uri and strip_prefix");
  if (hasRedirect && (rewriteUri || stripPrefix)) {
    throw new Error("Custom redirect routes must not set rewrite_uri or strip_prefix");
  }
  if (hasRedirect && Object.keys(input.headers || {}).some((key) => key.trim().toLowerCase() === "location")) {
    throw new Error("Custom redirect routes must not override the Location header");
  }
  const headers = hasUpstream || hasManagedUpstream
    ? normalizeCustomProxyHeaders(input.headers)
    : normalizeCustomHeaders(input.headers);
  const firstPath = normalizedPaths[0];
  if (firstPath === undefined) throw new Error("Custom route path is missing");
  const upstream = hasUpstream && input.upstream !== undefined
    ? (() => {
        normalizeCustomUpstream(input.upstream);
        return input.upstream.trim();
      })()
    : undefined;
  const staticRoot = hasStaticRoot && input.static_root !== undefined
    ? normalizeCustomStaticRoot(input.static_root)
    : undefined;
  const protocol = normalizeCustomProtocol(input.protocol);
  const redirectStatus = normalizeCustomRedirectStatus(input.redirect_status, hasRedirect);
  const cors = input.cors
    ? uniqueStrings(input.cors.map((origin) => origin.trim()).filter(Boolean)).slice(0, 50)
    : undefined;

  return {
    id,
    hosts,
    path: Array.isArray(input.path) ? normalizedPaths : firstPath,
    ...(upstream === undefined ? {} : { upstream }),
    ...(managedUpstream === undefined ? {} : { managed_upstream: managedUpstream }),
    upstream_tls_insecure_skip_verify: input.upstream_tls_insecure_skip_verify === true,
    ...(staticRoot === undefined ? {} : { static_root: staticRoot }),
    ...(hasStaticRoot && input.spa === true ? { spa: true } : {}),
    ...(protocol === undefined ? {} : { protocol }),
    ...(redirectTo === undefined ? {} : { redirect_to: redirectTo }),
    ...(redirectStatus === undefined ? {} : { redirect_status: redirectStatus }),
    ...(rewriteUri === undefined ? {} : { rewrite_uri: rewriteUri }),
    ...(stripPrefix === undefined ? {} : { strip_prefix: stripPrefix }),
    ...(headers === undefined ? {} : { headers }),
    ...(cors === undefined ? {} : { cors }),
    priority: Number.isFinite(input.priority) ? Math.trunc(input.priority || 0) : 0,
    enabled: input.enabled ?? true,
  };
}

export function normalizeCustomGatewayRoutes(value: unknown): CustomGatewayRouteConfig[] {
  if (!Array.isArray(value)) return [];
  return value.map((route) => normalizeCustomGatewayRoute(route as CustomGatewayRouteConfig));
}

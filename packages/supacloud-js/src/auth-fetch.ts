import {
  decodeJwtPayloadClaims,
  encodeUtf8String,
  resolveFetchTransport,
  type FetchTransportLike,
} from "./runtime-compat.js";

type FetchTransport = FetchTransportLike;

export type SupaCloudOAuthFetchOptions = {
  /**
   * Public OAuth/OIDC client identifier registered with Zero-Fork FerrisKey
   * (`${realm}-web` / `${realm}-miniprogram`). Leave empty for a transparent pass-through.
   */
  clientId?: string | null;
  /**
   * Optional Zero-Fork FerrisKey realm name (`projectRef`). When provided and
   * `tokenEndpoint` is omitted, rewrites refresh calls directly to
   * `/realms/{realm}/protocol/openid-connect/token` and normalizes OIDC `/token`
   * and `/userinfo` (`sub` -> `id`) responses for `@supabase/supabase-js`.
   */
  realm?: string | null;
  /**
   * OAuth token endpoint. When omitted, `/realms/{realm}/protocol/openid-connect/token`
   * (if `realm` is set) or `/auth/v1/oauth/token` is derived from the Auth URL origin.
   */
  tokenEndpoint?: string;
  /** Injectable transport for tests, SSR, or Mini-Program runtimes (`createMiniProgramFetch`). */
  fetch?: FetchTransport;
};

function isNativeRequest(input: unknown): input is Request {
  return typeof Request === "function" && input instanceof Request;
}

function requestMethod(input: RequestInfo | URL, init?: RequestInit): string {
  return (init?.method || (isNativeRequest(input) ? input.method : "GET")).toUpperCase();
}

function isRefreshTokenRequest(url: URL, method: string): boolean {
  return (
    method === "POST" &&
    url.pathname.endsWith("/auth/v1/token") &&
    url.searchParams.get("grant_type") === "refresh_token"
  );
}

function isUserInfoRequest(url: URL, method: string): boolean {
  return (
    method === "GET" &&
    (url.pathname.endsWith("/auth/v1/user") ||
      url.pathname.endsWith("/protocol/openid-connect/userinfo"))
  );
}

function valueRecord(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  const record: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value)) record[key] = item;
  return record;
}

function parseRefreshBody(body: string, contentType: string): URLSearchParams | null {
  if (!body) return null;
  if (contentType.toLowerCase().includes("application/json") || body.trimStart().startsWith("{")) {
    let value: unknown;
    try {
      value = JSON.parse(body);
    } catch {
      return null;
    }
    if (!value || typeof value !== "object" || Array.isArray(value)) return null;
    const record = valueRecord(value);
    const refreshToken = typeof record.refresh_token === "string" ? record.refresh_token.trim() : "";
    if (!refreshToken) return null;
    const params = new URLSearchParams();
    for (const [key, item] of Object.entries(record)) {
      if (typeof item === "string") params.set(key, item);
    }
    return params;
  }
  const params = new URLSearchParams(body);
  return params.get("refresh_token")?.trim() ? params : null;
}

function normalizeInitHeaders(headers?: HeadersInit): Record<string, string> {
  const out: Record<string, string> = {};
  if (!headers) return out;
  if (typeof Headers === "function" && headers instanceof Headers) {
    headers.forEach((value, key) => {
      out[key] = value;
    });
    return out;
  }
  if (Array.isArray(headers)) {
    for (const [key, value] of headers) {
      out[key] = value;
    }
    return out;
  }
  if (typeof (headers as { forEach?: unknown }).forEach === "function") {
    (headers as { forEach: (cb: (v: string, k: string) => void) => void }).forEach((value, key) => {
      out[key] = value;
    });
    return out;
  }
  for (const [key, value] of Object.entries(headers)) {
    if (value !== undefined) out[key] = String(value);
  }
  return out;
}

function getHeaderCaseInsensitive(headers: Record<string, string>, targetLower: string): string {
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === targetLower) return value;
  }
  return "";
}

function sanitizeRefreshHeaders(headers: Record<string, string>): Record<string, string> {
  const stripped = new Set([
    "content-length",
    "authorization",
    "cookie",
    "proxy-authorization",
    "content-type",
  ]);
  const clean: Record<string, string> = {};
  for (const [key, value] of Object.entries(headers)) {
    if (!stripped.has(key.toLowerCase())) {
      clean[key] = value;
    }
  }
  clean["content-type"] = "application/x-www-form-urlencoded";
  return clean;
}

function extractInlineBodyText(body: BodyInit | null | undefined): string | null {
  if (body === undefined || body === null) return "";
  if (typeof body === "string") return body;
  if (body instanceof URLSearchParams) return body.toString();
  return null;
}

function resolveTargetEndpoint(url: URL, options: SupaCloudOAuthFetchOptions): string {
  const realm = options.realm?.trim();
  const endpoint =
    options.tokenEndpoint?.trim() ||
    (realm
      ? new URL(
          `/realms/${encodeURIComponent(realm)}/protocol/openid-connect/token`,
          url.origin,
        ).toString()
      : new URL(
          url.pathname.replace(/\/auth\/v1\/token$/, "/auth/v1/oauth/token"),
          url.origin,
        ).toString());
  if (new URL(endpoint).origin !== url.origin) {
    throw new Error("SupaCloud OAuth tokenEndpoint must use the Supabase Auth origin");
  }
  return endpoint;
}

function replacementRequest(
  request: Request,
  tokenEndpoint: string,
  body: URLSearchParams,
): Request {
  const headers = new Headers(request.headers);
  headers.set("content-type", "application/x-www-form-urlencoded");
  headers.delete("content-length");
  headers.delete("authorization");
  headers.delete("cookie");
  headers.delete("proxy-authorization");
  return new Request(tokenEndpoint, {
    method: "POST",
    headers,
    body,
    cache: request.cache,
    credentials: request.credentials,
    integrity: request.integrity,
    keepalive: request.keepalive,
    mode: request.mode,
    redirect: "error",
    referrer: request.referrer,
    referrerPolicy: request.referrerPolicy,
    signal: request.signal,
  });
}

function buildJsonReplacementResponse(original: Response, payload: Record<string, unknown>): Response {
  const jsonText = JSON.stringify(payload);
  if (typeof Response === "function" && typeof Headers === "function") {
    const headers = new Headers(original.headers);
    headers.delete("content-length");
    headers.delete("content-encoding");
    if (!headers.has("content-type")) {
      headers.set("content-type", "application/json");
    }
    return new Response(jsonText, {
      status: original.status,
      statusText: original.statusText,
      headers,
    });
  }
  const bytes = encodeUtf8String(jsonText);
  return {
    ok: original.ok,
    status: original.status,
    statusText: original.statusText,
    url: original.url,
    redirected: original.redirected,
    type: original.type,
    headers: original.headers,
    body: null,
    bodyUsed: false,
    text: async () => jsonText,
    json: async () => JSON.parse(jsonText) as unknown,
    arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
    clone: () => buildJsonReplacementResponse(original, payload),
  } as unknown as Response;
}

function synthesizeUserFromOidcClaims(claims: Record<string, unknown>): Record<string, unknown> | null {
  const sub = typeof claims["sub"] === "string" ? claims["sub"].trim() : "";
  if (!sub) return null;
  const phone =
    typeof claims["phone"] === "string"
      ? claims["phone"]
      : typeof claims["phone_number"] === "string"
        ? claims["phone_number"]
        : "";
  const userMetadata =
    claims["user_metadata"] && typeof claims["user_metadata"] === "object"
      ? claims["user_metadata"]
      : {
          ...(typeof claims["name"] === "string" ? { full_name: claims["name"] } : {}),
          ...(typeof claims["preferred_username"] === "string"
            ? { preferred_username: claims["preferred_username"] }
            : {}),
          ...(typeof claims["picture"] === "string" ? { avatar_url: claims["picture"] } : {}),
        };
  const appMetadata =
    claims["app_metadata"] && typeof claims["app_metadata"] === "object"
      ? claims["app_metadata"]
      : { provider: "ferriskey" };
  return {
    id: sub,
    sub,
    aud: typeof claims["aud"] === "string" ? claims["aud"] : "authenticated",
    role: typeof claims["role"] === "string" ? claims["role"] : "authenticated",
    email: typeof claims["email"] === "string" ? claims["email"] : "",
    phone,
    user_metadata: userMetadata,
    app_metadata: appMetadata,
  };
}

async function normalizeFerrisKeyUserInfoResponse(response: Response): Promise<Response> {
  if (!response.ok) return response;
  const ct = response.headers?.get?.("content-type") ?? "";
  if (!ct.toLowerCase().includes("application/json")) return response;
  let parsed: unknown;
  try {
    parsed = JSON.parse(await response.clone().text());
  } catch {
    return response;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return response;
  const obj = parsed as Record<string, unknown>;
  if (typeof obj["id"] === "string" && obj["id"].trim().length > 0) return response;
  const sub = typeof obj["sub"] === "string" ? obj["sub"].trim() : "";
  if (!sub) return response;
  const synthesized = synthesizeUserFromOidcClaims(obj);
  return buildJsonReplacementResponse(response, {
    ...synthesized,
    ...obj,
    id: sub,
  });
}

async function normalizeFerrisKeyTokenRefreshResponse(response: Response): Promise<Response> {
  if (!response.ok) return response;
  const ct = response.headers?.get?.("content-type") ?? "";
  if (!ct.toLowerCase().includes("application/json")) return response;
  let parsed: unknown;
  try {
    parsed = JSON.parse(await response.clone().text());
  } catch {
    return response;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return response;
  const obj = parsed as Record<string, unknown>;
  if (obj["user"] && typeof obj["user"] === "object") return response;
  const accessToken = typeof obj["access_token"] === "string" ? obj["access_token"] : "";
  if (!accessToken) return response;
  const claims = decodeJwtPayloadClaims(accessToken);
  const synthesizedUser = claims ? synthesizeUserFromOidcClaims(claims) : null;
  if (!synthesizedUser) return response;
  return buildJsonReplacementResponse(response, {
    ...obj,
    user: synthesizedUser,
  });
}

/**
 * Adapts `@supabase/supabase-js` session refresh & user-profile lookups to
 * SupaCloud's Zero-Fork FerrisKey OIDC 2.1 endpoints while leaving Postrust,
 * Storage, Realtime, and Edge Function requests untouched.
 *
 * Works seamlessly in browsers, Node/Bun, and WeChat/Mpx/UniApp/Taro Mini-Program
 * runtimes without global `Request` or `Headers` constructors.
 */
export function createSupaCloudOAuthFetch(
  options: SupaCloudOAuthFetchOptions = {},
): FetchTransport {
  const fetchImpl = resolveFetchTransport(options.fetch);
  const clientId = options.clientId?.trim();
  if (!clientId) return fetchImpl;
  const hasFerrisKeyRealm = Boolean(options.realm?.trim());

  return async (input, init) => {
    const rawUrl = isNativeRequest(input) ? input.url : input.toString();
    const url = new URL(rawUrl);
    const method = requestMethod(input, init);

    if (hasFerrisKeyRealm && isUserInfoRequest(url, method)) {
      const response = await fetchImpl(input, init);
      return normalizeFerrisKeyUserInfoResponse(response);
    }

    if (!isRefreshTokenRequest(url, method)) {
      return fetchImpl(input, init);
    }

    // Mini-Program / lightweight runtime path when global `Request` constructor is unavailable.
    if (typeof Request !== "function") {
      const rawHeaders = normalizeInitHeaders(init?.headers);
      const inlineBody = extractInlineBodyText(init?.body ?? null);
      if (inlineBody === null) return fetchImpl(input, init);
      const parsed = parseRefreshBody(
        inlineBody,
        getHeaderCaseInsensitive(rawHeaders, "content-type"),
      );
      if (!parsed) return fetchImpl(input, init);
      parsed.set("grant_type", "refresh_token");
      if (!parsed.get("client_id")) parsed.set("client_id", clientId);
      const endpoint = resolveTargetEndpoint(url, options);
      const response = await fetchImpl(endpoint, {
        ...init,
        method: "POST",
        headers: sanitizeRefreshHeaders(rawHeaders),
        body: parsed.toString(),
        redirect: "error",
      });
      return hasFerrisKeyRealm ? normalizeFerrisKeyTokenRefreshResponse(response) : response;
    }

    const request = new Request(input, init);
    const body = parseRefreshBody(
      await request.clone().text(),
      request.headers.get("content-type") || "",
    );
    if (!body) return fetchImpl(input, init);

    body.set("grant_type", "refresh_token");
    if (!body.get("client_id")) body.set("client_id", clientId);
    const endpoint = resolveTargetEndpoint(url, options);
    const response = await fetchImpl(replacementRequest(request, endpoint, body));
    return hasFerrisKeyRealm ? normalizeFerrisKeyTokenRefreshResponse(response) : response;
  };
}

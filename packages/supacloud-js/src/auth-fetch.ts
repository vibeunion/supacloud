type FetchTransport = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;

export type SupaCloudOAuthFetchOptions = {
  /**
   * Public OAuth/OIDC client identifier registered with FerrisKey (`${realm}-web`)
   * or SupAuth. Leave empty for a transparent pass-through.
   */
  clientId?: string | null;
  /**
   * Optional FerrisKey realm name. When provided and `tokenEndpoint` is omitted,
   * rewrites refresh calls directly to `/realms/{realm}/protocol/openid-connect/token`.
   */
  realm?: string | null;
  /**
   * OAuth token endpoint. When omitted, `/realms/{realm}/protocol/openid-connect/token`
   * (if `realm` is set) or `/auth/v1/oauth/token` is derived from the Auth URL origin.
   */
  tokenEndpoint?: string;
  /** Injectable transport for tests or runtimes with a custom fetch. */
  fetch?: FetchTransport;
};

function requestMethod(input: RequestInfo | URL, init?: RequestInit): string {
  return (init?.method || (input instanceof Request ? input.method : "GET")).toUpperCase();
}

function isRefreshTokenRequest(url: URL, method: string): boolean {
  return method === "POST"
    && url.pathname.endsWith("/auth/v1/token")
    && url.searchParams.get("grant_type") === "refresh_token";
}

function parseRefreshBody(body: string, contentType: string): URLSearchParams | null {
  if (!body) return null;
  if (contentType.toLowerCase().includes("application/json") || body.trimStart().startsWith("{")) {
    let value: unknown;
    try { value = JSON.parse(body); } catch { return null; }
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

function valueRecord(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  const record: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value)) record[key] = item;
  return record;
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

/**
 * Adapts Supabase Auth's built-in refresh request to SupAuth's OAuth token
 * contract while leaving every other supabase-js request untouched.
 *
 * Usage:
 * createClient(authUrl, anonKey, {
 *   global: { fetch: createSupaCloudOAuthFetch({ clientId }) },
 * });
 */
export function createSupaCloudOAuthFetch(
  options: SupaCloudOAuthFetchOptions = {},
): FetchTransport {
  const fetchImpl = options.fetch || globalThis.fetch.bind(globalThis);
  const clientId = options.clientId?.trim();
  if (!clientId) return fetchImpl;

  return async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : input.toString());
    if (!isRefreshTokenRequest(url, requestMethod(input, init))) {
      return fetchImpl(input, init);
    }

    const request = new Request(input, init);
    const body = parseRefreshBody(
      await request.clone().text(),
      request.headers.get("content-type") || "",
    );
    if (!body) return fetchImpl(input, init);

    body.set("grant_type", "refresh_token");
    if (!body.get("client_id")) body.set("client_id", clientId);
    const realm = options.realm?.trim();
    const endpoint = options.tokenEndpoint?.trim()
      || (realm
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
    return fetchImpl(replacementRequest(request, endpoint, body));
  };
}

import { resolveFetchTransport, throwIfAborted } from "./runtime-compat.js";
import { SupaCloudApiError } from "./api-error.js";
import type { FetchTransport } from "./bounded-rpc-fetch.js";

export interface SupaCloudLinksClientOptions {
  managementApiUrl: string;
  projectRef: string;
  getAccessToken?: () => Promise<string | null> | string | null;
  transport?: FetchTransport;
}

export interface SupaCloudLinksRequestOptions {
  signal?: AbortSignal;
  transport?: FetchTransport;
}

export class SupaCloudLinksClient {
  private readonly baseUrl: string;

  constructor(private readonly options: SupaCloudLinksClientOptions) {
    this.baseUrl = options.managementApiUrl.replace(/\/+$/, "");
  }

  private async request<T>(
    subpath: string,
    method: "GET" | "POST" | "DELETE",
    body?: unknown,
    requestOptions?: SupaCloudLinksRequestOptions,
    requireAuth = true,
  ): Promise<T> {
    const signal = requestOptions?.signal;
    throwIfAborted(signal);
    const transport = resolveFetchTransport(requestOptions?.transport ?? this.options.transport);

    const headers: Record<string, string> = {};
    if (requireAuth) {
      const token = this.options.getAccessToken ? await this.options.getAccessToken() : null;
      if (!token) throw new Error("No SupaCloud management API access token available.");
      headers["authorization"] = `Bearer ${token}`;
    }
    if (body !== undefined) headers["content-type"] = "application/json";

    const url = `${this.baseUrl}/v1/projects/${encodeURIComponent(this.options.projectRef)}${subpath}`;
    const response = await transport(url, {
      method,
      headers,
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      ...(signal ? { signal } : {}),
    });

    const text = await response.text().catch(() => "");
    let parsed: unknown = text;
    try {
      parsed = text ? JSON.parse(text) : undefined;
    } catch {
      // Leave text
    }

    if (!response.ok) {
      const record = parsed && typeof parsed === "object" && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : {};
      const message = typeof record.message === "string"
        ? record.message
        : `SupaCloud links request failed (${response.status})`;
      throw new SupaCloudApiError(message, response.status, parsed);
    }
    return parsed as T;
  }

  lookupGeoIp(ip?: string, options?: SupaCloudLinksRequestOptions): Promise<Record<string, unknown>> {
    const qs = ip ? `?ip=${encodeURIComponent(ip)}` : "";
    return this.request(`/geoip${qs}`, "GET", undefined, options, false);
  }

  listShortLinks(options?: SupaCloudLinksRequestOptions): Promise<{ project_ref: string; links: unknown[] }> {
    return this.request("/links", "GET", undefined, options);
  }

  upsertShortLink(
    input: { slug?: string; target_url: string; status_code?: number; expires_at?: string | null; metadata?: Record<string, unknown> },
    options?: SupaCloudLinksRequestOptions,
  ): Promise<Record<string, unknown>> {
    return this.request("/links", "POST", input, options);
  }

  deleteShortLink(slug: string, options?: SupaCloudLinksRequestOptions): Promise<{ deleted: boolean }> {
    return this.request(`/links/${encodeURIComponent(slug)}`, "DELETE", undefined, options);
  }

  listRedirects(options?: SupaCloudLinksRequestOptions): Promise<{ project_ref: string; rules: unknown[] }> {
    return this.request("/redirects", "GET", undefined, options);
  }

  upsertRedirect(
    input: { id?: string; source_pattern: string; target_template: string; status_code?: number; priority?: number; enabled?: boolean },
    options?: SupaCloudLinksRequestOptions,
  ): Promise<Record<string, unknown>> {
    return this.request("/redirects", "POST", input, options);
  }

  deleteRedirect(ruleId: string, options?: SupaCloudLinksRequestOptions): Promise<{ deleted: boolean }> {
    return this.request(`/redirects/${encodeURIComponent(ruleId)}`, "DELETE", undefined, options);
  }

  matchRedirect(path: string, options?: SupaCloudLinksRequestOptions): Promise<Record<string, unknown>> {
    return this.request("/redirects/match", "POST", { path }, options);
  }

  purgeCache(
    input: { urls?: string[]; prefixes?: string[]; tags?: string[]; purge_all?: boolean; webhook_url?: string },
    options?: SupaCloudLinksRequestOptions,
  ): Promise<Record<string, unknown>> {
    return this.request("/cache/purge", "POST", input, options);
  }

  listCachePurges(
    query?: { limit?: number },
    options?: SupaCloudLinksRequestOptions,
  ): Promise<{ project_ref: string; purges: unknown[] }> {
    const qs = query?.limit !== undefined ? `?limit=${encodeURIComponent(String(query.limit))}` : "";
    return this.request(`/cache/purges${qs}`, "GET", undefined, options);
  }
}

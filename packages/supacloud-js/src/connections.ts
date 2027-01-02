import { resolveFetchTransport, throwIfAborted } from "./runtime-compat.js";
import { SupaCloudApiError } from "./api-error.js";
import type { FetchTransport } from "./bounded-rpc-fetch.js";

export interface SupaCloudConnectionsClientOptions {
  managementApiUrl: string;
  projectRef: string;
  getAccessToken?: () => Promise<string | null> | string | null;
  capabilityToken?: string;
  transport?: FetchTransport;
}

export interface SupaCloudConnectionsRequestOptions {
  signal?: AbortSignal;
  transport?: FetchTransport;
}

export class SupaCloudConnectionsClient {
  private readonly baseUrl: string;

  constructor(private readonly options: SupaCloudConnectionsClientOptions) {
    this.baseUrl = options.managementApiUrl.replace(/\/+$/, "");
  }

  private async request<T>(
    subpath: string,
    method: "GET" | "POST" | "PUT" | "DELETE",
    body?: unknown,
    requestOptions?: SupaCloudConnectionsRequestOptions,
    preferBearer = false,
  ): Promise<T> {
    const signal = requestOptions?.signal;
    throwIfAborted(signal);
    const transport = resolveFetchTransport(requestOptions?.transport ?? this.options.transport);

    const headers: Record<string, string> = {};
    if (!preferBearer && this.options.capabilityToken) {
      headers["x-supacloud-capability"] = this.options.capabilityToken;
    } else if (this.options.getAccessToken) {
      const token = await this.options.getAccessToken();
      if (!token) throw new Error("No SupaCloud management API access token available.");
      headers["authorization"] = `Bearer ${token}`;
    } else if (this.options.capabilityToken) {
      headers["x-supacloud-capability"] = this.options.capabilityToken;
    } else {
      throw new Error("SupaCloudConnectionsClient requires getAccessToken or capabilityToken");
    }
    if (body !== undefined) headers["content-type"] = "application/json";

    const url = `${this.baseUrl}/v1/projects/${encodeURIComponent(this.options.projectRef)}/connections${subpath}`;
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
      // ignore
    }

    if (!response.ok) {
      const rec = parsed && typeof parsed === "object" && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : {};
      throw new SupaCloudApiError(
        typeof rec.message === "string" ? rec.message : `SupaCloud connections request failed (${response.status})`,
        response.status,
        parsed,
      );
    }
    return parsed as T;
  }

  listProviders(options?: SupaCloudConnectionsRequestOptions): Promise<{ project_ref: string; providers: unknown[] }> {
    return this.request("/providers", "GET", undefined, options, true);
  }

  upsertProvider(
    providerKey: string,
    input: {
      provider_kind?: "github" | "google" | "slack" | "notion" | "linear" | "feishu" | "dingtalk" | "stripe_connect" | "custom";
      client_id: string;
      client_secret?: string;
      authorize_url?: string;
      token_url?: string;
      scopes?: string[];
      redirect_uri?: string | null;
      pkce_enabled?: boolean;
    },
    options?: SupaCloudConnectionsRequestOptions,
  ): Promise<Record<string, unknown>> {
    return this.request(`/providers/${encodeURIComponent(providerKey)}`, "PUT", input, options, true);
  }

  deleteProvider(providerKey: string, options?: SupaCloudConnectionsRequestOptions): Promise<Record<string, unknown>> {
    return this.request(`/providers/${encodeURIComponent(providerKey)}`, "DELETE", undefined, options, true);
  }

  authorize(
    input: {
      user_id: string;
      provider_key: string;
      redirect_uri?: string;
      scopes?: string[];
      state_ttl_sec?: number;
      metadata?: Record<string, unknown>;
    },
    options?: SupaCloudConnectionsRequestOptions,
  ): Promise<Record<string, unknown>> {
    return this.request("/authorize", "POST", input, options);
  }

  callback(
    input: { state: string; code: string; external_account_id?: string },
    options?: SupaCloudConnectionsRequestOptions,
  ): Promise<Record<string, unknown>> {
    return this.request("/callback", "POST", input, options);
  }

  list(
    query?: { user_id?: string; provider_key?: string; limit?: number },
    options?: SupaCloudConnectionsRequestOptions,
  ): Promise<{ project_ref: string; connections: unknown[] }> {
    const params = new URLSearchParams();
    if (query?.user_id) params.set("user_id", query.user_id);
    if (query?.provider_key) params.set("provider_key", query.provider_key);
    if (query?.limit !== undefined) params.set("limit", String(query.limit));
    const qs = params.toString();
    return this.request(qs ? `?${qs}` : "", "GET", undefined, options);
  }

  getAccessToken(
    input: { user_id: string; provider_key: string; min_ttl_sec?: number; force_refresh?: boolean },
    options?: SupaCloudConnectionsRequestOptions,
  ): Promise<Record<string, unknown>> {
    return this.request("/token", "POST", input, options);
  }

  proxy(
    input: {
      user_id: string;
      provider_key: string;
      url: string;
      method?: string;
      headers?: Record<string, string>;
      body?: string | Record<string, unknown> | null;
    },
    options?: SupaCloudConnectionsRequestOptions,
  ): Promise<{ status: number; headers: Record<string, string>; body: unknown }> {
    return this.request("/proxy", "POST", input, options);
  }

  revoke(connectionId: string, options?: SupaCloudConnectionsRequestOptions): Promise<Record<string, unknown>> {
    return this.request(`/${encodeURIComponent(connectionId)}`, "DELETE", undefined, options);
  }
}

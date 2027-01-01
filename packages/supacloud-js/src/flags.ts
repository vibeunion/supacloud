import { resolveFetchTransport, throwIfAborted } from "./runtime-compat.js";
import { SupaCloudApiError } from "./api-error.js";
import type { FetchTransport } from "./bounded-rpc-fetch.js";

export interface SupaCloudFlagsClientOptions {
  managementApiUrl: string;
  projectRef: string;
  getAccessToken?: () => Promise<string | null> | string | null;
  capabilityToken?: string;
  transport?: FetchTransport;
}

export interface SupaCloudFlagsRequestOptions {
  signal?: AbortSignal;
  transport?: FetchTransport;
}

export class SupaCloudFlagsClient {
  private readonly baseUrl: string;

  constructor(private readonly options: SupaCloudFlagsClientOptions) {
    this.baseUrl = options.managementApiUrl.replace(/\/+$/, "");
  }

  private async request<T>(
    subpath: string,
    method: "GET" | "POST" | "PUT" | "DELETE",
    body?: unknown,
    requestOptions?: SupaCloudFlagsRequestOptions,
  ): Promise<T> {
    const signal = requestOptions?.signal;
    throwIfAborted(signal);
    const transport = resolveFetchTransport(requestOptions?.transport ?? this.options.transport);

    const headers: Record<string, string> = {};
    if (this.options.capabilityToken) {
      headers["x-supacloud-capability"] = this.options.capabilityToken;
    } else if (this.options.getAccessToken) {
      const token = await this.options.getAccessToken();
      if (!token) throw new Error("No SupaCloud management API access token available.");
      headers["authorization"] = `Bearer ${token}`;
    } else {
      throw new Error("SupaCloudFlagsClient requires getAccessToken or capabilityToken");
    }
    if (body !== undefined) headers["content-type"] = "application/json";

    const url = `${this.baseUrl}/v1/projects/${encodeURIComponent(this.options.projectRef)}/flags${subpath}`;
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
        : `SupaCloud flags request failed (${response.status})`;
      throw new SupaCloudApiError(message, response.status, parsed);
    }
    return parsed as T;
  }

  list(options?: SupaCloudFlagsRequestOptions): Promise<{ project_ref: string; flags: unknown[] }> {
    return this.request("", "GET", undefined, options);
  }

  upsert(
    key: string,
    input: {
      enabled?: boolean;
      value_type?: "boolean" | "string" | "number" | "json";
      default_value: unknown;
      rules?: Array<Record<string, unknown>>;
      environment_overrides?: Record<string, Record<string, unknown>>;
      description?: string | null;
    },
    options?: SupaCloudFlagsRequestOptions,
  ): Promise<Record<string, unknown>> {
    return this.request(`/${encodeURIComponent(key)}`, "PUT", input, options);
  }

  delete(key: string, options?: SupaCloudFlagsRequestOptions): Promise<{ deleted: boolean }> {
    return this.request(`/${encodeURIComponent(key)}`, "DELETE", undefined, options);
  }

  history(
    key: string,
    query?: { limit?: number },
    options?: SupaCloudFlagsRequestOptions,
  ): Promise<{ project_ref: string; flag_key: string; history: unknown[] }> {
    const qs = query?.limit !== undefined ? `?limit=${encodeURIComponent(String(query.limit))}` : "";
    return this.request(`/${encodeURIComponent(key)}/history${qs}`, "GET", undefined, options);
  }

  rollback(
    key: string,
    version: number,
    options?: SupaCloudFlagsRequestOptions,
  ): Promise<Record<string, unknown>> {
    return this.request(`/${encodeURIComponent(key)}/rollback`, "POST", { version }, options);
  }

  evaluate(
    input: {
      key?: string;
      keys?: string[];
      context?: Record<string, unknown>;
      fallback?: unknown;
    },
    options?: SupaCloudFlagsRequestOptions,
  ): Promise<Record<string, unknown>> {
    return this.request("/evaluate", "POST", input, options);
  }
}

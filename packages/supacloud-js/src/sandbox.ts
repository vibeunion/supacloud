import { SupaCloudApiError } from "./api-error.js";
import type { FetchTransport } from "./bounded-rpc-fetch.js";

export interface SupaCloudSandboxClientOptions {
  managementApiUrl: string;
  projectRef: string;
  getAccessToken?: () => Promise<string | null> | string | null;
  capabilityToken?: string;
  transport?: FetchTransport;
}

export interface SupaCloudSandboxRequestOptions {
  signal?: AbortSignal;
  transport?: FetchTransport;
}

export class SupaCloudSandboxClient {
  private readonly baseUrl: string;

  constructor(private readonly options: SupaCloudSandboxClientOptions) {
    this.baseUrl = options.managementApiUrl.replace(/\/+$/, "");
  }

  private async request<T>(
    subpath: string,
    method: "GET" | "POST",
    body?: unknown,
    requestOptions?: SupaCloudSandboxRequestOptions,
  ): Promise<T> {
    const signal = requestOptions?.signal;
    signal?.throwIfAborted();
    const transport = requestOptions?.transport ?? this.options.transport ?? globalThis.fetch.bind(globalThis);

    const headers: Record<string, string> = {};
    if (this.options.capabilityToken) {
      headers["x-supacloud-capability"] = this.options.capabilityToken;
    } else if (this.options.getAccessToken) {
      const token = await this.options.getAccessToken();
      if (!token) throw new Error("No SupaCloud management API access token available.");
      headers["authorization"] = `Bearer ${token}`;
    } else {
      throw new Error("SupaCloudSandboxClient requires getAccessToken or capabilityToken");
    }
    if (body !== undefined) headers["content-type"] = "application/json";

    const url = `${this.baseUrl}/v1/projects/${encodeURIComponent(this.options.projectRef)}/sandbox${subpath}`;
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
        typeof rec.message === "string" ? rec.message : `SupaCloud sandbox request failed (${response.status})`,
        response.status,
        parsed,
      );
    }
    return parsed as T;
  }

  getStatus(options?: SupaCloudSandboxRequestOptions): Promise<Record<string, unknown>> {
    return this.request("/status", "GET", undefined, options);
  }

  exec(
    input: {
      language: "python" | "javascript" | "typescript" | "bash";
      code: string;
      args?: string[];
      files?: Array<{ path: string; content?: string; content_base64?: string }>;
      storage_inputs?: Array<{ bucket: string; path: string; dest_path: string }>;
      storage_outputs?: Array<{ src_path: string; bucket: string; path: string; content_type?: string }>;
      env?: Record<string, string>;
      allow_egress?: boolean;
      cpu_limit?: number;
      memory_mb?: number;
      timeout_ms?: number;
      image?: string;
    },
    options?: SupaCloudSandboxRequestOptions,
  ): Promise<Record<string, unknown>> {
    return this.request("/exec", "POST", input, options);
  }

  listExecutions(
    query?: { limit?: number },
    options?: SupaCloudSandboxRequestOptions,
  ): Promise<{ project_ref: string; executions: unknown[] }> {
    const qs = query?.limit !== undefined ? `?limit=${encodeURIComponent(String(query.limit))}` : "";
    return this.request(`/executions${qs}`, "GET", undefined, options);
  }

  getExecution(execId: string, options?: SupaCloudSandboxRequestOptions): Promise<Record<string, unknown>> {
    return this.request(`/executions/${encodeURIComponent(execId)}`, "GET", undefined, options);
  }
}

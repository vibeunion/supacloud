import { resolveFetchTransport, throwIfAborted } from "./runtime-compat.js";
import { SupaCloudApiError } from "./api-error.js";
import type { FetchTransport } from "./bounded-rpc-fetch.js";

export interface SupaCloudMcpClientOptions {
  managementApiUrl: string;
  projectRef: string;
  getAccessToken?: () => Promise<string | null> | string | null;
  capabilityToken?: string;
  transport?: FetchTransport;
}

export interface SupaCloudMcpRequestOptions {
  signal?: AbortSignal;
  transport?: FetchTransport;
}

export class SupaCloudMcpClient {
  private readonly baseUrl: string;

  constructor(private readonly options: SupaCloudMcpClientOptions) {
    this.baseUrl = options.managementApiUrl.replace(/\/+$/, "");
  }

  private async request<T>(
    subpath: string,
    method: "GET" | "POST" | "PUT" | "DELETE",
    body?: unknown,
    requestOptions?: SupaCloudMcpRequestOptions,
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
      throw new Error("SupaCloudMcpClient requires getAccessToken or capabilityToken");
    }
    if (body !== undefined) headers["content-type"] = "application/json";

    const url = `${this.baseUrl}/v1/projects/${encodeURIComponent(this.options.projectRef)}/mcp${subpath}`;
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
        typeof rec.message === "string" ? rec.message : `SupaCloud MCP request failed (${response.status})`,
        response.status,
        parsed,
      );
    }
    return parsed as T;
  }

  listTools(options?: SupaCloudMcpRequestOptions): Promise<{ project_ref: string; tools: unknown[] }> {
    return this.request("/tools", "GET", undefined, options);
  }

  upsertTool(
    toolName: string,
    input: {
      description?: string;
      target_kind: "edge_function" | "search_collection" | "prompt" | "sandbox";
      target_config?: Record<string, unknown>;
      input_schema?: Record<string, unknown>;
      enabled?: boolean;
    },
    options?: SupaCloudMcpRequestOptions,
  ): Promise<Record<string, unknown>> {
    return this.request(`/tools/${encodeURIComponent(toolName)}`, "PUT", input, options, true);
  }

  deleteTool(toolName: string, options?: SupaCloudMcpRequestOptions): Promise<Record<string, unknown>> {
    return this.request(`/tools/${encodeURIComponent(toolName)}`, "DELETE", undefined, options, true);
  }

  rpc(
    input: { method: string; params?: Record<string, unknown>; id?: string | number | null },
    options?: SupaCloudMcpRequestOptions,
  ): Promise<Record<string, unknown>> {
    return this.request("", "POST", { jsonrpc: "2.0", ...input }, options);
  }
}

import { SupaCloudApiError } from "./api-error.js";
import type { FetchTransport } from "./bounded-rpc-fetch.js";

export interface SupaCloudSyncClientOptions {
  managementApiUrl: string;
  projectRef: string;
  getAccessToken?: () => Promise<string | null> | string | null;
  capabilityToken?: string;
  transport?: FetchTransport;
}

export interface SupaCloudSyncRequestOptions {
  signal?: AbortSignal;
  transport?: FetchTransport;
}

export class SupaCloudSyncClient {
  private readonly baseUrl: string;

  constructor(private readonly options: SupaCloudSyncClientOptions) {
    this.baseUrl = options.managementApiUrl.replace(/\/+$/, "");
  }

  private async request<T>(
    subpath: string,
    method: "GET" | "POST" | "PUT" | "DELETE",
    body?: unknown,
    requestOptions?: SupaCloudSyncRequestOptions,
    preferBearer = false,
  ): Promise<T> {
    const signal = requestOptions?.signal;
    signal?.throwIfAborted();
    const transport = requestOptions?.transport ?? this.options.transport ?? globalThis.fetch.bind(globalThis);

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
      throw new Error("SupaCloudSyncClient requires getAccessToken or capabilityToken");
    }
    if (body !== undefined) headers["content-type"] = "application/json";

    const url = `${this.baseUrl}/v1/projects/${encodeURIComponent(this.options.projectRef)}/sync${subpath}`;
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
        typeof rec.message === "string" ? rec.message : `SupaCloud sync request failed (${response.status})`,
        response.status,
        parsed,
      );
    }
    return parsed as T;
  }

  listShapes(options?: SupaCloudSyncRequestOptions): Promise<{ project_ref: string; shapes: unknown[] }> {
    return this.request("/shapes", "GET", undefined, options);
  }

  upsertShape(
    shapeKey: string,
    input: {
      schema_name?: string;
      table_name: string;
      columns?: string[];
      cursor_column: string;
      deleted_column?: string | null;
      filter_column?: string | null;
      max_batch_size?: number;
    },
    options?: SupaCloudSyncRequestOptions,
  ): Promise<Record<string, unknown>> {
    return this.request(`/shapes/${encodeURIComponent(shapeKey)}`, "PUT", input, options, true);
  }

  deleteShape(shapeKey: string, options?: SupaCloudSyncRequestOptions): Promise<Record<string, unknown>> {
    return this.request(`/shapes/${encodeURIComponent(shapeKey)}`, "DELETE", undefined, options, true);
  }

  pull(
    shapeKey: string,
    input?: { since_cursor?: string | null; filter_value?: string | null; limit?: number },
    options?: SupaCloudSyncRequestOptions,
  ): Promise<Record<string, unknown>> {
    return this.request(`/shapes/${encodeURIComponent(shapeKey)}/pull`, "POST", input ?? {}, options);
  }

  ackCheckpoint(
    input: { client_id: string; shape_key: string; last_cursor: string },
    options?: SupaCloudSyncRequestOptions,
  ): Promise<Record<string, unknown>> {
    return this.request("/checkpoints", "POST", input, options);
  }
}

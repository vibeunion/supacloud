import { SupaCloudApiError } from "./api-error.js";
import type { FetchTransport } from "./bounded-rpc-fetch.js";

export interface SupaCloudTabularClientOptions {
  managementApiUrl: string;
  projectRef: string;
  getAccessToken?: () => Promise<string | null> | string | null;
  capabilityToken?: string;
  transport?: FetchTransport;
}

export interface SupaCloudTabularRequestOptions {
  signal?: AbortSignal;
  transport?: FetchTransport;
}

export class SupaCloudTabularClient {
  private readonly baseUrl: string;

  constructor(private readonly options: SupaCloudTabularClientOptions) {
    this.baseUrl = options.managementApiUrl.replace(/\/+$/, "");
  }

  private async request<T>(
    subpath: string,
    method: "GET" | "POST",
    body?: unknown,
    requestOptions?: SupaCloudTabularRequestOptions,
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
      throw new Error("SupaCloudTabularClient requires getAccessToken or capabilityToken");
    }
    if (body !== undefined) headers["content-type"] = "application/json";

    const url = `${this.baseUrl}/v1/projects/${encodeURIComponent(this.options.projectRef)}/tabular${subpath}`;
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
        : `SupaCloud tabular request failed (${response.status})`;
      throw new SupaCloudApiError(message, response.status, parsed);
    }
    return parsed as T;
  }

  exportTable(
    input: {
      schema?: string;
      table: string;
      columns?: string[];
      where_eq?: Record<string, unknown>;
      format: "csv" | "jsonl" | "xlsx";
      limit?: number;
      bucket: string;
      path: string;
      sheet_name?: string;
      sanitize_formulas?: boolean;
    },
    options?: SupaCloudTabularRequestOptions,
  ): Promise<Record<string, unknown>> {
    return this.request("/export", "POST", input, options);
  }

  importTable(
    input: {
      schema?: string;
      table: string;
      format: "csv" | "jsonl";
      bucket: string;
      path: string;
      columns?: string[];
      dry_run?: boolean;
      on_conflict?: "error" | "skip";
    },
    options?: SupaCloudTabularRequestOptions,
  ): Promise<Record<string, unknown>> {
    return this.request("/import", "POST", input, options);
  }

  listJobs(
    query?: { limit?: number },
    options?: SupaCloudTabularRequestOptions,
  ): Promise<{ project_ref: string; jobs: unknown[] }> {
    const qs = query?.limit !== undefined ? `?limit=${encodeURIComponent(String(query.limit))}` : "";
    return this.request(`/jobs${qs}`, "GET", undefined, options);
  }

  getJob(jobId: string, options?: SupaCloudTabularRequestOptions): Promise<Record<string, unknown>> {
    return this.request(`/jobs/${encodeURIComponent(jobId)}`, "GET", undefined, options);
  }
}

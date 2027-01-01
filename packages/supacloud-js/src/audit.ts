import { resolveFetchTransport, throwIfAborted } from "./runtime-compat.js";
import { SupaCloudApiError } from "./api-error.js";
import type { FetchTransport } from "./bounded-rpc-fetch.js";

export type AuditSinkKind = "webhook" | "siem_cef" | "storage_archive";

export interface SupaCloudAuditClientOptions {
  managementApiUrl: string;
  projectRef: string;
  getAccessToken?: () => Promise<string | null> | string | null;
  capabilityToken?: string;
  transport?: FetchTransport;
}

export interface SupaCloudAuditRequestOptions {
  signal?: AbortSignal;
  transport?: FetchTransport;
}

export class SupaCloudAuditClient {
  private readonly baseUrl: string;

  constructor(private readonly options: SupaCloudAuditClientOptions) {
    this.baseUrl = options.managementApiUrl.replace(/\/+$/, "");
  }

  private async request<T>(
    subpath: string,
    method: "GET" | "POST" | "DELETE",
    body?: unknown,
    requestOptions?: SupaCloudAuditRequestOptions,
    allowCapability = false,
  ): Promise<T> {
    const signal = requestOptions?.signal;
    throwIfAborted(signal);
    const transport = resolveFetchTransport(requestOptions?.transport ?? this.options.transport);

    const headers: Record<string, string> = {};
    if (allowCapability && this.options.capabilityToken) {
      headers["x-supacloud-capability"] = this.options.capabilityToken;
    } else if (this.options.getAccessToken) {
      const token = await this.options.getAccessToken();
      if (!token) throw new Error("No SupaCloud management API access token available.");
      headers["authorization"] = `Bearer ${token}`;
    } else if (this.options.capabilityToken) {
      headers["x-supacloud-capability"] = this.options.capabilityToken;
    } else {
      throw new Error("SupaCloudAuditClient requires getAccessToken or capabilityToken");
    }
    if (body !== undefined) headers["content-type"] = "application/json";

    const url = `${this.baseUrl}/v1/projects/${encodeURIComponent(this.options.projectRef)}/audit-sinks${subpath}`;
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
        : `SupaCloud audit sink request failed (${response.status})`;
      throw new SupaCloudApiError(message, response.status, parsed);
    }

    return parsed as T;
  }

  record(
    input: {
      actor: string;
      actor_type?: string;
      action: string;
      resource_type: string;
      resource_id: string;
      request_id?: string;
      details?: Record<string, unknown>;
    },
    options?: SupaCloudAuditRequestOptions,
  ): Promise<Record<string, unknown>> {
    return this.request("/record", "POST", input, options, true);
  }

  listSinks(options?: SupaCloudAuditRequestOptions): Promise<{ project_ref: string; sinks: unknown[] }> {
    return this.request("", "GET", undefined, options);
  }

  upsertSink(
    input: { id?: string; name: string; kind: AuditSinkKind; destination: string; signing_secret?: string; enabled?: boolean },
    options?: SupaCloudAuditRequestOptions,
  ): Promise<Record<string, unknown>> {
    return this.request("", "POST", input, options);
  }

  deleteSink(sinkId: string, options?: SupaCloudAuditRequestOptions): Promise<{ deleted: boolean }> {
    return this.request(`/${encodeURIComponent(sinkId)}`, "DELETE", undefined, options);
  }

  flushSinks(
    input?: { batch_size?: number },
    options?: SupaCloudAuditRequestOptions,
  ): Promise<Record<string, unknown>> {
    return this.request("/flush", "POST", input ?? {}, options);
  }
}

import { resolveFetchTransport, throwIfAborted } from "./runtime-compat.js";
import { SupaCloudApiError } from "./api-error.js";
import type { FetchTransport } from "./bounded-rpc-fetch.js";

export interface SupaCloudComplianceClientOptions {
  managementApiUrl: string;
  projectRef: string;
  getAccessToken?: () => Promise<string | null> | string | null;
  capabilityToken?: string;
  transport?: FetchTransport;
}

export interface SupaCloudComplianceRequestOptions {
  signal?: AbortSignal;
  transport?: FetchTransport;
}

export class SupaCloudComplianceClient {
  private readonly baseUrl: string;

  constructor(private readonly options: SupaCloudComplianceClientOptions) {
    this.baseUrl = options.managementApiUrl.replace(/\/+$/, "");
  }

  private async request<T>(
    subpath: string,
    method: "GET" | "POST" | "DELETE",
    body?: unknown,
    requestOptions?: SupaCloudComplianceRequestOptions,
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
      throw new Error("SupaCloudComplianceClient requires getAccessToken or capabilityToken");
    }
    if (body !== undefined) headers["content-type"] = "application/json";

    const url = `${this.baseUrl}/v1/projects/${encodeURIComponent(this.options.projectRef)}/compliance${subpath}`;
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
        : `SupaCloud compliance request failed (${response.status})`;
      throw new SupaCloudApiError(message, response.status, parsed);
    }
    return parsed as T;
  }

  redactPii(
    input: { text?: string; value?: unknown; categories?: string[]; mode?: "mask" | "partial" | "hash" },
    options?: SupaCloudComplianceRequestOptions,
  ): Promise<{ redacted: unknown; findings: Array<{ category: string; count: number }> }> {
    return this.request("/pii/redact", "POST", input, options);
  }

  listLifecycleRules(options?: SupaCloudComplianceRequestOptions): Promise<{ project_ref: string; rules: unknown[] }> {
    return this.request("/lifecycle", "GET", undefined, options);
  }

  upsertLifecycleRule(
    input: { id?: string; bucket: string; prefix?: string; expire_after_days: number; enabled?: boolean },
    options?: SupaCloudComplianceRequestOptions,
  ): Promise<Record<string, unknown>> {
    return this.request("/lifecycle", "POST", input, options);
  }

  deleteLifecycleRule(ruleId: string, options?: SupaCloudComplianceRequestOptions): Promise<{ deleted: boolean }> {
    return this.request(`/lifecycle/${encodeURIComponent(ruleId)}`, "DELETE", undefined, options);
  }

  runLifecycleSweep(
    input?: { dry_run?: boolean },
    options?: SupaCloudComplianceRequestOptions,
  ): Promise<Record<string, unknown>> {
    return this.request("/lifecycle/sweep", "POST", input ?? {}, options);
  }

  executeErasure(
    input: {
      subject_id: string;
      emails?: string[];
      tables?: Array<{ schema?: string; table: string; column: string }>;
      storage_prefixes?: Array<{ bucket: string; prefix: string }>;
      search_collections?: string[];
      scrub_notifications?: boolean;
      dry_run?: boolean;
    },
    options?: SupaCloudComplianceRequestOptions,
  ): Promise<Record<string, unknown>> {
    return this.request("/erasure", "POST", input, options);
  }

  listErasureRequests(
    query?: { limit?: number },
    options?: SupaCloudComplianceRequestOptions,
  ): Promise<{ project_ref: string; requests: unknown[] }> {
    const qs = query?.limit !== undefined ? `?limit=${encodeURIComponent(String(query.limit))}` : "";
    return this.request(`/erasure${qs}`, "GET", undefined, options);
  }
}

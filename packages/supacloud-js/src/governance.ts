import { resolveFetchTransport, throwIfAborted } from "./runtime-compat.js";
import { SupaCloudApiError } from "./api-error.js";
import type { FetchTransport } from "./bounded-rpc-fetch.js";

export interface SupaCloudGovernanceClientOptions {
  managementApiUrl: string;
  projectRef: string;
  getAccessToken?: () => Promise<string | null> | string | null;
  transport?: FetchTransport;
}

export interface SupaCloudGovernanceRequestOptions {
  signal?: AbortSignal;
  transport?: FetchTransport;
}

export class SupaCloudGovernanceClient {
  private readonly baseUrl: string;

  constructor(private readonly options: SupaCloudGovernanceClientOptions) {
    this.baseUrl = options.managementApiUrl.replace(/\/+$/, "");
  }

  private async request<T>(
    subpath: string,
    method: "GET" | "POST" | "PUT",
    body?: unknown,
    requestOptions?: SupaCloudGovernanceRequestOptions,
  ): Promise<T> {
    const signal = requestOptions?.signal;
    throwIfAborted(signal);
    const transport = resolveFetchTransport(requestOptions?.transport ?? this.options.transport);
    const token = this.options.getAccessToken ? await this.options.getAccessToken() : null;
    if (!token) throw new Error("No SupaCloud management API access token available.");

    const headers: Record<string, string> = { authorization: `Bearer ${token}` };
    if (body !== undefined) headers["content-type"] = "application/json";

    const url = `${this.baseUrl}/v1/projects/${encodeURIComponent(this.options.projectRef)}/platform-governance${subpath}`;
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
        : `SupaCloud governance request failed (${response.status})`;
      throw new SupaCloudApiError(message, response.status, parsed);
    }

    return parsed as T;
  }

  getOverview(options?: SupaCloudGovernanceRequestOptions): Promise<Record<string, unknown>> {
    return this.request("/overview", "GET", undefined, options);
  }

  getPolicy(options?: SupaCloudGovernanceRequestOptions): Promise<Record<string, unknown>> {
    return this.request("/policy", "GET", undefined, options);
  }

  updatePolicy(
    patch: { paused?: boolean; pause_reason?: string | null; capabilities?: Record<string, unknown> },
    options?: SupaCloudGovernanceRequestOptions,
  ): Promise<Record<string, unknown>> {
    return this.request("/policy", "PUT", patch, options);
  }

  tripCircuit(
    capability: string,
    input?: { cooldown_ms?: number; reason?: string },
    options?: SupaCloudGovernanceRequestOptions,
  ): Promise<Record<string, unknown>> {
    return this.request(`/circuits/${encodeURIComponent(capability)}/trip`, "POST", input ?? {}, options);
  }

  resetCircuit(capability: string, options?: SupaCloudGovernanceRequestOptions): Promise<Record<string, unknown>> {
    return this.request(`/circuits/${encodeURIComponent(capability)}/reset`, "POST", {}, options);
  }

  listFailedJobs(
    query?: { limit?: number },
    options?: SupaCloudGovernanceRequestOptions,
  ): Promise<{ project_ref: string; jobs: unknown[] }> {
    const qs = query?.limit !== undefined ? `?limit=${encodeURIComponent(String(query.limit))}` : "";
    return this.request(`/failed-jobs${qs}`, "GET", undefined, options);
  }

  replayFailedJob(
    input: { subsystem: "media" | "tabular" | "inbound_webhook"; job_id: string },
    options?: SupaCloudGovernanceRequestOptions,
  ): Promise<Record<string, unknown>> {
    return this.request("/failed-jobs/replay", "POST", input, options);
  }
}

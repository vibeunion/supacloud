import { resolveFetchTransport, throwIfAborted } from "./runtime-compat.js";
import { SupaCloudApiError } from "./api-error.js";
import type { FetchTransport } from "./bounded-rpc-fetch.js";

export interface SupaCloudModerationClientOptions {
  managementApiUrl: string;
  projectRef: string;
  getAccessToken?: () => Promise<string | null> | string | null;
  capabilityToken?: string;
  transport?: FetchTransport;
}

export interface SupaCloudModerationRequestOptions {
  signal?: AbortSignal;
  transport?: FetchTransport;
}

export class SupaCloudModerationClient {
  private readonly baseUrl: string;

  constructor(private readonly options: SupaCloudModerationClientOptions) {
    this.baseUrl = options.managementApiUrl.replace(/\/+$/, "");
  }

  private async request<T>(
    subpath: string,
    method: "GET" | "POST" | "PUT",
    body?: unknown,
    requestOptions?: SupaCloudModerationRequestOptions,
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
      throw new Error("SupaCloudModerationClient requires getAccessToken or capabilityToken");
    }
    if (body !== undefined) headers["content-type"] = "application/json";

    const url = `${this.baseUrl}/v1/projects/${encodeURIComponent(this.options.projectRef)}/moderation${subpath}`;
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
        typeof rec.message === "string"
          ? rec.message
          : `SupaCloud Moderation request failed (${response.status})`,
        response.status,
        parsed,
      );
    }
    return parsed as T;
  }

  getPolicy(options?: SupaCloudModerationRequestOptions): Promise<Record<string, unknown>> {
    return this.request("/policy", "GET", undefined, options);
  }

  updatePolicy(
    input: {
      enabled?: boolean;
      provider?: "local" | "openai_moderation" | "webhook";
      provider_url?: string | null;
      provider_secret?: string;
      default_action?: "allow" | "flag" | "block" | "quarantine";
      flag_threshold?: number;
      block_threshold?: number;
      block_pii?: boolean;
      max_urls?: number;
      blocked_keywords?: string[];
      blocked_regexes?: string[];
      quarantine_bucket?: string;
    },
    options?: SupaCloudModerationRequestOptions,
  ): Promise<Record<string, unknown>> {
    return this.request("/policy", "PUT", input, options);
  }

  check(
    input: {
      text?: string;
      image_url?: string;
      storage_object?: { bucket: string; path: string };
      subject_id?: string;
      source_ref?: string;
      auto_quarantine?: boolean;
    },
    options?: SupaCloudModerationRequestOptions,
  ): Promise<Record<string, unknown>> {
    return this.request("/check", "POST", input, options);
  }

  listEvents(
    query?: { decision?: string; limit?: number },
    options?: SupaCloudModerationRequestOptions,
  ): Promise<{ project_ref: string; events: unknown[] }> {
    const params = new URLSearchParams();
    if (query?.decision) params.set("decision", query.decision);
    if (query?.limit !== undefined) params.set("limit", String(query.limit));
    const qs = params.toString();
    return this.request(`/events${qs ? `?${qs}` : ""}`, "GET", undefined, options);
  }

  listReviewQueue(
    query?: { status?: string; limit?: number },
    options?: SupaCloudModerationRequestOptions,
  ): Promise<{ project_ref: string; items: unknown[] }> {
    const params = new URLSearchParams();
    if (query?.status) params.set("status", query.status);
    if (query?.limit !== undefined) params.set("limit", String(query.limit));
    const qs = params.toString();
    return this.request(`/review-queue${qs ? `?${qs}` : ""}`, "GET", undefined, options);
  }

  resolveReviewItem(
    itemId: string,
    input: { resolution: "approve" | "reject"; notes?: string; resolved_by?: string },
    options?: SupaCloudModerationRequestOptions,
  ): Promise<Record<string, unknown>> {
    return this.request(`/review-queue/${encodeURIComponent(itemId)}/resolve`, "POST", input, options);
  }
}

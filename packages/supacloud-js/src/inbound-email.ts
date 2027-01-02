import { resolveFetchTransport, throwIfAborted } from "./runtime-compat.js";
import { SupaCloudApiError } from "./api-error.js";
import type { FetchTransport } from "./bounded-rpc-fetch.js";

export interface SupaCloudInboundEmailClientOptions {
  managementApiUrl: string;
  projectRef: string;
  getAccessToken?: () => Promise<string | null> | string | null;
  capabilityToken?: string;
  transport?: FetchTransport;
}

export interface SupaCloudInboundEmailRequestOptions {
  signal?: AbortSignal;
  transport?: FetchTransport;
}

export class SupaCloudInboundEmailClient {
  private readonly baseUrl: string;

  constructor(private readonly options: SupaCloudInboundEmailClientOptions) {
    this.baseUrl = options.managementApiUrl.replace(/\/+$/, "");
  }

  private async request<T>(
    subpath: string,
    method: "GET" | "POST" | "PUT" | "DELETE",
    body?: unknown,
    requestOptions?: SupaCloudInboundEmailRequestOptions,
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
      throw new Error("SupaCloudInboundEmailClient requires getAccessToken or capabilityToken");
    }
    if (body !== undefined) headers["content-type"] = "application/json";

    const url = `${this.baseUrl}/v1/projects/${encodeURIComponent(this.options.projectRef)}/inbound-email${subpath}`;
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
          : `SupaCloud Inbound Email request failed (${response.status})`,
        response.status,
        parsed,
      );
    }
    return parsed as T;
  }

  listRoutes(options?: SupaCloudInboundEmailRequestOptions): Promise<{ project_ref: string; routes: unknown[] }> {
    return this.request("/routes", "GET", undefined, options);
  }

  upsertRoute(
    input: {
      route_name: string;
      recipient_pattern: string;
      target_function?: string | null;
      storage_bucket?: string;
      scan_attachments?: boolean;
      require_dmarc_pass?: boolean;
      allowed_senders?: string[];
      blocked_senders?: string[];
      signing_secret?: string;
      enabled?: boolean;
    },
    options?: SupaCloudInboundEmailRequestOptions,
  ): Promise<Record<string, unknown>> {
    return this.request("/routes", "PUT", input, options);
  }

  deleteRoute(routeName: string, options?: SupaCloudInboundEmailRequestOptions): Promise<Record<string, unknown>> {
    return this.request(`/routes/${encodeURIComponent(routeName)}`, "DELETE", undefined, options);
  }

  ingest(
    input: {
      raw_mime?: string;
      from?: string;
      to?: string | string[];
      subject?: string;
      text?: string;
      html?: string;
      headers?: Record<string, string>;
      attachments?: Array<{ filename: string; content_type?: string; content_base64: string }>;
      signature?: string;
      route_name?: string;
      dispatch_immediately?: boolean;
    },
    options?: SupaCloudInboundEmailRequestOptions,
  ): Promise<Record<string, unknown>> {
    return this.request("/ingest", "POST", input, options);
  }

  listMessages(
    query?: { status?: string; limit?: number },
    options?: SupaCloudInboundEmailRequestOptions,
  ): Promise<{ project_ref: string; messages: unknown[] }> {
    const params = new URLSearchParams();
    if (query?.status) params.set("status", query.status);
    if (query?.limit !== undefined) params.set("limit", String(query.limit));
    const qs = params.toString();
    return this.request(`/messages${qs ? `?${qs}` : ""}`, "GET", undefined, options);
  }

  getMessage(id: string, options?: SupaCloudInboundEmailRequestOptions): Promise<Record<string, unknown>> {
    return this.request(`/messages/${encodeURIComponent(id)}`, "GET", undefined, options);
  }

  replayMessage(id: string, options?: SupaCloudInboundEmailRequestOptions): Promise<Record<string, unknown>> {
    return this.request(`/messages/${encodeURIComponent(id)}/replay`, "POST", {}, options);
  }
}

import { resolveFetchTransport, throwIfAborted } from "./runtime-compat.js";
import { SupaCloudApiError } from "./api-error.js";
import type { FetchTransport } from "./bounded-rpc-fetch.js";

export type SupaCloudInboundWebhookProvider =
  | "stripe"
  | "github"
  | "slack"
  | "standard_webhooks"
  | "feishu"
  | "dingtalk"
  | "wechat_pay"
  | "hmac_sha256";

export interface SupaCloudInboundWebhooksClientOptions {
  managementApiUrl: string;
  projectRef: string;
  getAccessToken?: () => Promise<string | null> | string | null;
  transport?: FetchTransport;
}

export interface SupaCloudInboundWebhooksRequestOptions {
  signal?: AbortSignal;
  transport?: FetchTransport;
}

export class SupaCloudInboundWebhooksClient {
  private readonly baseUrl: string;

  constructor(private readonly options: SupaCloudInboundWebhooksClientOptions) {
    this.baseUrl = options.managementApiUrl.replace(/\/+$/, "");
  }

  private async request<T>(
    subpath: string,
    method: "GET" | "POST" | "DELETE",
    body?: unknown,
    requestOptions?: SupaCloudInboundWebhooksRequestOptions,
  ): Promise<T> {
    const signal = requestOptions?.signal;
    throwIfAborted(signal);
    const transport = resolveFetchTransport(requestOptions?.transport ?? this.options.transport);
    const token = this.options.getAccessToken ? await this.options.getAccessToken() : null;
    if (!token) throw new Error("No SupaCloud management API access token available.");

    const headers: Record<string, string> = { authorization: `Bearer ${token}` };
    if (body !== undefined) headers["content-type"] = "application/json";

    const url = `${this.baseUrl}/v1/projects/${encodeURIComponent(this.options.projectRef)}/inbound-webhooks${subpath}`;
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
        : `SupaCloud inbound webhooks request failed (${response.status})`;
      throw new SupaCloudApiError(message, response.status, parsed);
    }
    return parsed as T;
  }

  listEndpoints(options?: SupaCloudInboundWebhooksRequestOptions): Promise<{ project_ref: string; endpoints: unknown[] }> {
    return this.request("/endpoints", "GET", undefined, options);
  }

  upsertEndpoint(
    input: {
      id?: string;
      name: string;
      provider: SupaCloudInboundWebhookProvider;
      signing_secret?: string;
      target_function?: string | null;
      pgmq_queue?: string;
      signature_header?: string | null;
      tolerance_seconds?: number;
      enabled?: boolean;
    },
    options?: SupaCloudInboundWebhooksRequestOptions,
  ): Promise<Record<string, unknown>> {
    return this.request("/endpoints", "POST", input, options);
  }

  deleteEndpoint(
    endpointId: string,
    options?: SupaCloudInboundWebhooksRequestOptions,
  ): Promise<{ deleted: boolean }> {
    return this.request(`/endpoints/${encodeURIComponent(endpointId)}`, "DELETE", undefined, options);
  }

  listEvents(
    query?: { limit?: number },
    options?: SupaCloudInboundWebhooksRequestOptions,
  ): Promise<{ project_ref: string; events: unknown[] }> {
    const qs = query?.limit !== undefined ? `?limit=${encodeURIComponent(String(query.limit))}` : "";
    return this.request(`/events${qs}`, "GET", undefined, options);
  }

  replayEvent(
    eventId: string,
    options?: SupaCloudInboundWebhooksRequestOptions,
  ): Promise<{ replayed: boolean; event_id: string; pgmq_queue: string }> {
    return this.request(`/events/${encodeURIComponent(eventId)}/replay`, "POST", {}, options);
  }
}

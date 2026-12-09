import { SupaCloudApiError } from "./api-error.js";
import type { FetchTransport } from "./bounded-rpc-fetch.js";

export interface SupaCloudRtcClientOptions {
  managementApiUrl: string;
  projectRef: string;
  getAccessToken?: () => Promise<string | null> | string | null;
  capabilityToken?: string;
  transport?: FetchTransport;
}

export interface SupaCloudRtcRequestOptions {
  signal?: AbortSignal;
  transport?: FetchTransport;
}

export class SupaCloudRtcClient {
  private readonly baseUrl: string;

  constructor(private readonly options: SupaCloudRtcClientOptions) {
    this.baseUrl = options.managementApiUrl.replace(/\/+$/, "");
  }

  private async request<T>(
    subpath: string,
    method: "GET" | "POST" | "PUT",
    body?: unknown,
    requestOptions?: SupaCloudRtcRequestOptions,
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
      throw new Error("SupaCloudRtcClient requires getAccessToken or capabilityToken");
    }
    if (body !== undefined) headers["content-type"] = "application/json";

    const url = `${this.baseUrl}/v1/projects/${encodeURIComponent(this.options.projectRef)}/rtc${subpath}`;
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
        typeof rec.message === "string" ? rec.message : `SupaCloud RTC request failed (${response.status})`,
        response.status,
        parsed,
      );
    }
    return parsed as T;
  }

  getConfig(options?: SupaCloudRtcRequestOptions): Promise<Record<string, unknown>> {
    return this.request("/config", "GET", undefined, options, true);
  }

  updateConfig(
    patch: {
      enabled?: boolean;
      turn_urls?: string[];
      turn_shared_secret?: string;
      livekit_url?: string | null;
      livekit_api_key?: string | null;
      livekit_api_secret?: string;
      default_turn_ttl_sec?: number;
      default_token_ttl_sec?: number;
    },
    options?: SupaCloudRtcRequestOptions,
  ): Promise<Record<string, unknown>> {
    return this.request("/config", "PUT", patch, options, true);
  }

  issueTurnCredentials(
    input: { user_id: string; ttl_sec?: number },
    options?: SupaCloudRtcRequestOptions,
  ): Promise<Record<string, unknown>> {
    return this.request("/turn-credentials", "POST", input, options);
  }

  issueRoomToken(
    input: {
      room_name: string;
      participant_identity: string;
      participant_name?: string;
      ttl_sec?: number;
      can_publish?: boolean;
      can_subscribe?: boolean;
      can_publish_data?: boolean;
    },
    options?: SupaCloudRtcRequestOptions,
  ): Promise<Record<string, unknown>> {
    return this.request("/tokens", "POST", input, options);
  }

  ingestRecording(
    input: {
      room_name: string;
      bucket: string;
      path: string;
      search_collection?: string;
      duration_sec?: number;
      language?: string;
    },
    options?: SupaCloudRtcRequestOptions,
  ): Promise<Record<string, unknown>> {
    return this.request("/recordings/ingest", "POST", input, options);
  }

  listRecordings(
    query?: { limit?: number },
    options?: SupaCloudRtcRequestOptions,
  ): Promise<{ project_ref: string; recordings: unknown[] }> {
    const qs = query?.limit !== undefined ? `?limit=${encodeURIComponent(String(query.limit))}` : "";
    return this.request(`/recordings${qs}`, "GET", undefined, options);
  }
}

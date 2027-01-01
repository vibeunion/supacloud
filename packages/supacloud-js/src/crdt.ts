import { resolveFetchTransport, throwIfAborted } from "./runtime-compat.js";
import { SupaCloudApiError } from "./api-error.js";
import type { FetchTransport } from "./bounded-rpc-fetch.js";

export interface SupaCloudCrdtClientOptions {
  managementApiUrl: string;
  projectRef: string;
  getAccessToken?: () => Promise<string | null> | string | null;
  capabilityToken?: string;
  transport?: FetchTransport;
}

export interface SupaCloudCrdtRequestOptions {
  signal?: AbortSignal;
  transport?: FetchTransport;
}

export class SupaCloudCrdtClient {
  private readonly baseUrl: string;

  constructor(private readonly options: SupaCloudCrdtClientOptions) {
    this.baseUrl = options.managementApiUrl.replace(/\/+$/, "");
  }

  private async request<T>(
    subpath: string,
    method: "GET" | "POST" | "DELETE",
    body?: unknown,
    requestOptions?: SupaCloudCrdtRequestOptions,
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
      throw new Error("SupaCloudCrdtClient requires getAccessToken or capabilityToken");
    }
    if (body !== undefined) headers["content-type"] = "application/json";

    const url = `${this.baseUrl}/v1/projects/${encodeURIComponent(this.options.projectRef)}/crdt${subpath}`;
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
        typeof rec.message === "string" ? rec.message : `SupaCloud CRDT request failed (${response.status})`,
        response.status,
        parsed,
      );
    }
    return parsed as T;
  }

  listRooms(query?: { limit?: number }, options?: SupaCloudCrdtRequestOptions): Promise<{ project_ref: string; rooms: unknown[] }> {
    const qs = query?.limit !== undefined ? `?limit=${encodeURIComponent(String(query.limit))}` : "";
    return this.request(`/rooms${qs}`, "GET", undefined, options);
  }

  getRoom(
    roomId: string,
    query?: { since_seq?: number },
    options?: SupaCloudCrdtRequestOptions,
  ): Promise<Record<string, unknown>> {
    const qs = query?.since_seq !== undefined ? `?since_seq=${encodeURIComponent(String(query.since_seq))}` : "";
    return this.request(`/rooms/${encodeURIComponent(roomId)}${qs}`, "GET", undefined, options);
  }

  applyUpdate(
    roomId: string,
    input: {
      mode?: "lww_json" | "binary_base64";
      client_id: string;
      clock_ms?: number;
      operations?: Array<{ key: string; value?: unknown; clock_ms?: number; deleted?: boolean }>;
      update_base64?: string;
    },
    options?: SupaCloudCrdtRequestOptions,
  ): Promise<Record<string, unknown>> {
    return this.request(`/rooms/${encodeURIComponent(roomId)}/updates`, "POST", input, options);
  }

  snapshot(
    roomId: string,
    input?: { save_to_storage?: { bucket: string; path: string }; prune_updates?: boolean },
    options?: SupaCloudCrdtRequestOptions,
  ): Promise<Record<string, unknown>> {
    return this.request(`/rooms/${encodeURIComponent(roomId)}/snapshot`, "POST", input ?? {}, options);
  }

  deleteRoom(roomId: string, options?: SupaCloudCrdtRequestOptions): Promise<Record<string, unknown>> {
    return this.request(`/rooms/${encodeURIComponent(roomId)}`, "DELETE", undefined, options);
  }
}

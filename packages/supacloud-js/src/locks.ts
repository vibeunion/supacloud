import { resolveFetchTransport, throwIfAborted } from "./runtime-compat.js";
import { SupaCloudApiError } from "./api-error.js";
import type { FetchTransport } from "./bounded-rpc-fetch.js";

export interface SupaCloudLocksClientOptions {
  managementApiUrl: string;
  projectRef: string;
  getAccessToken?: () => Promise<string | null> | string | null;
  capabilityToken?: string;
  transport?: FetchTransport;
}

export interface SupaCloudLocksRequestOptions {
  signal?: AbortSignal;
  transport?: FetchTransport;
}

export class SupaCloudLocksClient {
  private readonly baseUrl: string;

  constructor(private readonly options: SupaCloudLocksClientOptions) {
    this.baseUrl = options.managementApiUrl.replace(/\/+$/, "");
  }

  private async post<T>(
    subpath: string,
    body: unknown,
    requestOptions?: SupaCloudLocksRequestOptions,
  ): Promise<T> {
    const signal = requestOptions?.signal;
    throwIfAborted(signal);
    const transport = resolveFetchTransport(requestOptions?.transport ?? this.options.transport);

    const headers: Record<string, string> = { "content-type": "application/json" };
    if (this.options.capabilityToken) {
      headers["x-supacloud-capability"] = this.options.capabilityToken;
    } else if (this.options.getAccessToken) {
      const token = await this.options.getAccessToken();
      if (!token) throw new Error("No SupaCloud management API access token available.");
      headers["authorization"] = `Bearer ${token}`;
    } else {
      throw new Error("SupaCloudLocksClient requires getAccessToken or capabilityToken");
    }

    const url = `${this.baseUrl}/v1/projects/${encodeURIComponent(this.options.projectRef)}${subpath}`;
    const response = await transport(url, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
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
        : `SupaCloud locks request failed (${response.status})`;
      throw new SupaCloudApiError(message, response.status, parsed);
    }
    return parsed as T;
  }

  acquire(
    input: { key: string; owner?: string; ttl_ms?: number },
    options?: SupaCloudLocksRequestOptions,
  ): Promise<{ acquired: boolean; key: string; owner: string | null; fencing_token: number | null; expires_at: string | null; retry_after_ms?: number }> {
    return this.post("/locks/acquire", input, options);
  }

  renew(
    input: { key: string; owner: string; ttl_ms?: number },
    options?: SupaCloudLocksRequestOptions,
  ): Promise<{ acquired: boolean; key: string; owner: string | null; fencing_token: number | null; expires_at: string | null }> {
    return this.post("/locks/renew", input, options);
  }

  release(
    input: { key: string; owner: string },
    options?: SupaCloudLocksRequestOptions,
  ): Promise<{ released: boolean; key: string }> {
    return this.post("/locks/release", input, options);
  }

  idempotencyBegin(
    input: { key: string; request_hash: string; ttl_ms?: number },
    options?: SupaCloudLocksRequestOptions,
  ): Promise<{ state: "acquired" | "in_progress" | "replayed" | "mismatch"; key: string; status_code?: number | null; headers?: Record<string, string>; body?: unknown }> {
    return this.post("/idempotency/begin", input, options);
  }

  idempotencyComplete(
    input: { key: string; status_code: number; headers?: Record<string, string>; body?: unknown },
    options?: SupaCloudLocksRequestOptions,
  ): Promise<{ completed: boolean; key: string }> {
    return this.post("/idempotency/complete", input, options);
  }

  idempotencyFail(
    input: { key: string },
    options?: SupaCloudLocksRequestOptions,
  ): Promise<{ deleted: boolean; key: string }> {
    return this.post("/idempotency/fail", input, options);
  }
}

import { resolveFetchTransport, throwIfAborted } from "./runtime-compat.js";
import { SupaCloudApiError } from "./api-error.js";
import type { FetchTransport } from "./bounded-rpc-fetch.js";

export interface SupaCloudContentClientOptions {
  managementApiUrl: string;
  projectRef: string;
  getAccessToken?: () => Promise<string | null> | string | null;
  capabilityToken?: string;
  transport?: FetchTransport;
}

export interface SupaCloudContentRequestOptions {
  signal?: AbortSignal;
  transport?: FetchTransport;
}

export class SupaCloudContentClient {
  private readonly baseUrl: string;

  constructor(private readonly options: SupaCloudContentClientOptions) {
    this.baseUrl = options.managementApiUrl.replace(/\/+$/, "");
  }

  private async rawRequest(
    subpath: string,
    body: unknown,
    requestOptions?: SupaCloudContentRequestOptions,
  ): Promise<Response> {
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
      throw new Error("SupaCloudContentClient requires getAccessToken or capabilityToken");
    }

    const url = `${this.baseUrl}/v1/projects/${encodeURIComponent(this.options.projectRef)}/content${subpath}`;
    const response = await transport(url, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
      ...(signal ? { signal } : {}),
    });

    if (!response.ok) {
      const text = await response.text().catch(() => "");
      let parsed: unknown = text;
      try {
        parsed = text ? JSON.parse(text) : undefined;
      } catch {
        // Leave text
      }
      const record = parsed && typeof parsed === "object" && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : {};
      const message = typeof record.message === "string"
        ? record.message
        : `SupaCloud content request failed (${response.status})`;
      throw new SupaCloudApiError(message, response.status, parsed);
    }
    return response;
  }

  async extractUrl(
    input: { url: string; max_chars?: number; include_links?: boolean },
    options?: SupaCloudContentRequestOptions,
  ): Promise<Record<string, unknown>> {
    const res = await this.rawRequest("/extract", input, options);
    return await res.json() as Record<string, unknown>;
  }

  async renderOgCard(
    input: {
      title: string;
      subtitle?: string;
      badge?: string;
      footer?: string;
      theme?: "dark" | "light" | "gradient";
      accent_color?: string;
      width?: number;
      height?: number;
      format?: "svg" | "png" | "webp";
      save_to_storage?: { bucket: string; path: string };
      response_mode?: "binary" | "json";
    },
    options?: SupaCloudContentRequestOptions,
  ): Promise<Response | Record<string, unknown>> {
    const res = await this.rawRequest("/og-card", input, options);
    if (input.save_to_storage || input.response_mode === "json") {
      return await res.json() as Record<string, unknown>;
    }
    return res;
  }
}

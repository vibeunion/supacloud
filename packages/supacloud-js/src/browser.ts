import { resolveFetchTransport, throwIfAborted } from "./runtime-compat.js";
import { SupaCloudApiError } from "./api-error.js";
import type { FetchTransport } from "./bounded-rpc-fetch.js";

export interface SupaCloudBrowserClientOptions {
  managementApiUrl: string;
  projectRef: string;
  getAccessToken?: () => Promise<string | null> | string | null;
  capabilityToken?: string;
  transport?: FetchTransport;
}

export interface SupaCloudBrowserRequestOptions {
  signal?: AbortSignal;
  transport?: FetchTransport;
}

export interface SupaCloudBrowserBaseInput {
  url: string;
  wait_until?: "load" | "domcontentloaded" | "networkidle";
  wait_for_selector?: string;
  timeout_ms?: number;
  viewport_width?: number;
  viewport_height?: number;
  user_agent?: string;
}

export class SupaCloudBrowserClient {
  private readonly baseUrl: string;

  constructor(private readonly options: SupaCloudBrowserClientOptions) {
    this.baseUrl = options.managementApiUrl.replace(/\/+$/, "");
  }

  private async rawRequest(
    subpath: string,
    method: "GET" | "POST",
    body?: unknown,
    requestOptions?: SupaCloudBrowserRequestOptions,
  ): Promise<Response> {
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
      throw new Error("SupaCloudBrowserClient requires getAccessToken or capabilityToken");
    }
    if (body !== undefined) headers["content-type"] = "application/json";

    const url = `${this.baseUrl}/v1/projects/${encodeURIComponent(this.options.projectRef)}/browser${subpath}`;
    const response = await transport(url, {
      method,
      headers,
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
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
        : `SupaCloud browser request failed (${response.status})`;
      throw new SupaCloudApiError(message, response.status, parsed);
    }

    return response;
  }

  async status(options?: SupaCloudBrowserRequestOptions): Promise<Record<string, unknown>> {
    const res = await this.rawRequest("/status", "GET", undefined, options);
    return await res.json() as Record<string, unknown>;
  }

  async screenshot(
    input: SupaCloudBrowserBaseInput & {
      format?: "png" | "jpeg";
      quality?: number;
      full_page?: boolean;
      save_to_storage?: { bucket: string; path: string };
      response_mode?: "binary" | "json";
    },
    options?: SupaCloudBrowserRequestOptions,
  ): Promise<Response | Record<string, unknown>> {
    const res = await this.rawRequest("/screenshot", "POST", input, options);
    if (input.save_to_storage || input.response_mode === "json") {
      return await res.json() as Record<string, unknown>;
    }
    return res;
  }

  async pdf(
    input: SupaCloudBrowserBaseInput & {
      page_size?: "A4" | "Letter";
      landscape?: boolean;
      print_background?: boolean;
      save_to_storage?: { bucket: string; path: string };
      response_mode?: "binary" | "json";
    },
    options?: SupaCloudBrowserRequestOptions,
  ): Promise<Response | Record<string, unknown>> {
    const res = await this.rawRequest("/pdf", "POST", input, options);
    if (input.save_to_storage || input.response_mode === "json") {
      return await res.json() as Record<string, unknown>;
    }
    return res;
  }

  async scrape(
    input: SupaCloudBrowserBaseInput & {
      selectors?: Record<string, string>;
      max_chars?: number;
      include_links?: boolean;
    },
    options?: SupaCloudBrowserRequestOptions,
  ): Promise<Record<string, unknown>> {
    const res = await this.rawRequest("/scrape", "POST", input, options);
    return await res.json() as Record<string, unknown>;
  }
}

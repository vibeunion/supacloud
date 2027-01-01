import { resolveFetchTransport, throwIfAborted } from "./runtime-compat.js";
import { SupaCloudApiError } from "./api-error.js";
import type { FetchTransport } from "./bounded-rpc-fetch.js";

export type SupaCloudDocumentFormat = "typst" | "markdown" | "html" | "text" | "invoice";
export type SupaCloudDocumentEngine = "auto" | "typst" | "builtin";

export interface SupaCloudRenderDocumentInput {
  format?: SupaCloudDocumentFormat;
  engine?: SupaCloudDocumentEngine;
  fallback_to_builtin?: boolean;
  source?: string;
  template_name?: string;
  variables?: Record<string, unknown>;
  invoice?: Record<string, unknown>;
  title?: string;
  page_size?: "a4" | "letter";
  filename?: string;
  save_to_storage?: { bucket: string; path: string };
  response_mode?: "binary" | "json";
}

export interface SupaCloudRenderDocumentJsonResult {
  project_ref: string;
  engine: "typst" | "builtin";
  format: SupaCloudDocumentFormat;
  filename: string;
  pages: number;
  size_bytes: number;
  sha256: string;
  storage?: { bucket: string; path: string; uploaded: boolean };
  pdf_base64?: string;
}

export interface SupaCloudDocumentsClientOptions {
  managementApiUrl: string;
  projectRef: string;
  getAccessToken?: () => Promise<string | null> | string | null;
  capabilityToken?: string;
  transport?: FetchTransport;
}

export interface SupaCloudDocumentsRequestOptions {
  signal?: AbortSignal;
  transport?: FetchTransport;
}

export class SupaCloudDocumentsClient {
  private readonly baseUrl: string;

  constructor(private readonly options: SupaCloudDocumentsClientOptions) {
    this.baseUrl = options.managementApiUrl.replace(/\/+$/, "");
  }

  private async rawRequest(
    subpath: string,
    method: "GET" | "POST" | "PUT" | "DELETE",
    body?: unknown,
    requestOptions?: SupaCloudDocumentsRequestOptions,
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
      throw new Error("SupaCloudDocumentsClient requires getAccessToken or capabilityToken");
    }
    if (body !== undefined) headers["content-type"] = "application/json";

    const url = `${this.baseUrl}/v1/projects/${encodeURIComponent(this.options.projectRef)}/documents${subpath}`;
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
        // Ignore parse failure
      }
      const record = parsed && typeof parsed === "object" && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : {};
      const message = typeof record.message === "string"
        ? record.message
        : `SupaCloud documents request failed (${response.status})`;
      throw new SupaCloudApiError(message, response.status, parsed);
    }
    return response;
  }

  private async jsonRequest<T>(
    subpath: string,
    method: "GET" | "POST" | "PUT" | "DELETE",
    body?: unknown,
    options?: SupaCloudDocumentsRequestOptions,
  ): Promise<T> {
    const response = await this.rawRequest(subpath, method, body, options);
    return await response.json() as T;
  }

  getCapabilities(options?: SupaCloudDocumentsRequestOptions): Promise<Record<string, unknown>> {
    return this.jsonRequest("/capabilities", "GET", undefined, options);
  }

  listTemplates(options?: SupaCloudDocumentsRequestOptions): Promise<{ project_ref: string; templates: unknown[] }> {
    return this.jsonRequest("/templates", "GET", undefined, options);
  }

  upsertTemplate(
    name: string,
    input: { format: SupaCloudDocumentFormat; source: string; default_variables?: Record<string, unknown> },
    options?: SupaCloudDocumentsRequestOptions,
  ): Promise<Record<string, unknown>> {
    return this.jsonRequest(`/templates/${encodeURIComponent(name)}`, "PUT", input, options);
  }

  deleteTemplate(
    name: string,
    options?: SupaCloudDocumentsRequestOptions,
  ): Promise<{ deleted: boolean }> {
    return this.jsonRequest(`/templates/${encodeURIComponent(name)}`, "DELETE", undefined, options);
  }

  async render(
    input: SupaCloudRenderDocumentInput & { save_to_storage?: undefined; response_mode?: "binary" },
    options?: SupaCloudDocumentsRequestOptions,
  ): Promise<Response>;
  async render(
    input: SupaCloudRenderDocumentInput & (
      | { save_to_storage: { bucket: string; path: string } }
      | { response_mode: "json" }
    ),
    options?: SupaCloudDocumentsRequestOptions,
  ): Promise<SupaCloudRenderDocumentJsonResult>;
  async render(
    input: SupaCloudRenderDocumentInput,
    options?: SupaCloudDocumentsRequestOptions,
  ): Promise<Response | SupaCloudRenderDocumentJsonResult> {
    const response = await this.rawRequest("/render", "POST", input, options);
    if (input.save_to_storage || input.response_mode === "json") {
      return await response.json() as SupaCloudRenderDocumentJsonResult;
    }
    return response;
  }

  parse(
    input: {
      bucket?: string;
      path?: string;
      content_base64?: string;
      filename?: string;
      content_type?: string;
      chunk_size?: number;
      chunk_overlap?: number;
      ocr_mode?: "auto" | "skip" | "require";
    },
    options?: SupaCloudDocumentsRequestOptions,
  ): Promise<Record<string, unknown>> {
    return this.jsonRequest("/parse", "POST", input, options);
  }

  ingest(
    input: {
      collection: string;
      source_id?: string;
      bucket?: string;
      path?: string;
      content_base64?: string;
      filename?: string;
      content_type?: string;
      chunk_size?: number;
      chunk_overlap?: number;
      ocr_mode?: "auto" | "skip" | "require";
      metadata?: Record<string, unknown>;
    },
    options?: SupaCloudDocumentsRequestOptions,
  ): Promise<Record<string, unknown>> {
    return this.jsonRequest("/ingest", "POST", input, options);
  }
}

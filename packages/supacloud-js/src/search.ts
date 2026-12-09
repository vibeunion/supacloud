import { SupaCloudApiError } from "./api-error.js";
import type { FetchTransport } from "./bounded-rpc-fetch.js";

export type SupaCloudSearchMode = "hybrid" | "vector" | "lexical";

export interface SupaCloudUpsertCollectionInput {
  name: string;
  source_schema?: string;
  source_table: string;
  id_column?: string;
  text_columns: string[];
  metadata_columns?: string[];
  embedding_provider?: string | null;
  embedding_model?: string;
  dimensions?: number;
  chunk_size?: number;
  chunk_overlap?: number;
  fts_config?: string;
  rrf_k?: number;
  vector_weight?: number;
  lexical_weight?: number;
  pgmq_queue?: string;
}

export interface SupaCloudSearchDocumentInput {
  source_id: string;
  content?: string;
  fields?: Record<string, unknown>;
  metadata?: Record<string, unknown>;
  delete?: boolean;
}

export interface SupaCloudSearchQueryInput {
  query?: string;
  query_vector?: number[];
  mode?: SupaCloudSearchMode;
  limit?: number;
  filter?: Record<string, unknown>;
}

export interface SupaCloudSearchClientOptions {
  managementApiUrl: string;
  projectRef: string;
  getAccessToken?: () => Promise<string | null> | string | null;
  capabilityToken?: string;
  transport?: FetchTransport;
}

export interface SupaCloudSearchRequestOptions {
  signal?: AbortSignal;
  transport?: FetchTransport;
}

export class SupaCloudSearchClient {
  private readonly baseUrl: string;

  constructor(private readonly options: SupaCloudSearchClientOptions) {
    this.baseUrl = options.managementApiUrl.replace(/\/+$/, "");
  }

  private async request<T>(
    subpath: string,
    method: "GET" | "POST" | "DELETE",
    body?: unknown,
    requestOptions?: SupaCloudSearchRequestOptions,
  ): Promise<T> {
    const signal = requestOptions?.signal;
    signal?.throwIfAborted();
    const transport = requestOptions?.transport ?? this.options.transport ?? globalThis.fetch.bind(globalThis);

    const headers: Record<string, string> = {};
    if (this.options.capabilityToken) {
      headers["x-supacloud-capability"] = this.options.capabilityToken;
    } else if (this.options.getAccessToken) {
      const token = await this.options.getAccessToken();
      if (!token) throw new Error("No SupaCloud management API access token available.");
      headers["authorization"] = `Bearer ${token}`;
    } else {
      throw new Error("SupaCloudSearchClient requires getAccessToken or capabilityToken");
    }
    if (body !== undefined) headers["content-type"] = "application/json";

    const url = `${this.baseUrl}/v1/projects/${encodeURIComponent(this.options.projectRef)}/search${subpath}`;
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
        : `SupaCloud search request failed (${response.status})`;
      throw new SupaCloudApiError(message, response.status, parsed);
    }

    return parsed as T;
  }

  listCollections(options?: SupaCloudSearchRequestOptions): Promise<{ project_ref: string; collections: unknown[] }> {
    return this.request("/collections", "GET", undefined, options);
  }

  upsertCollection(
    input: SupaCloudUpsertCollectionInput,
    options?: SupaCloudSearchRequestOptions,
  ): Promise<Record<string, unknown>> {
    return this.request("/collections", "POST", input, options);
  }

  deleteCollection(
    name: string,
    options?: SupaCloudSearchRequestOptions,
  ): Promise<{ deleted: boolean }> {
    return this.request(`/collections/${encodeURIComponent(name)}`, "DELETE", undefined, options);
  }

  provision(
    name: string,
    input?: { apply?: boolean },
    options?: SupaCloudSearchRequestOptions,
  ): Promise<{ collection: Record<string, unknown>; sql: string; applied: boolean }> {
    return this.request(`/collections/${encodeURIComponent(name)}/provision`, "POST", input ?? {}, options);
  }

  index(
    name: string,
    documents: SupaCloudSearchDocumentInput[],
    options?: SupaCloudSearchRequestOptions,
  ): Promise<Record<string, unknown>> {
    return this.request(`/collections/${encodeURIComponent(name)}/index`, "POST", { documents }, options);
  }

  sync(
    name: string,
    input?: { batch_size?: number },
    options?: SupaCloudSearchRequestOptions,
  ): Promise<Record<string, unknown>> {
    return this.request(`/collections/${encodeURIComponent(name)}/sync`, "POST", input ?? {}, options);
  }

  query(
    name: string,
    input: SupaCloudSearchQueryInput,
    options?: SupaCloudSearchRequestOptions,
  ): Promise<{ collection: string; mode: SupaCloudSearchMode; results: unknown[] }> {
    return this.request(`/collections/${encodeURIComponent(name)}/query`, "POST", input, options);
  }
}

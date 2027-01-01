import { resolveFetchTransport, throwIfAborted } from "./runtime-compat.js";
import { SupaCloudApiError } from "./api-error.js";
import type { FetchTransport } from "./bounded-rpc-fetch.js";

export type AiGatewayProviderKind =
  | "openai"
  | "anthropic"
  | "gemini"
  | "deepseek"
  | "openrouter"
  | "custom";

export interface SupaCloudAiUsageWindow {
  requests: number;
  prompt_tokens: number;
  completion_tokens: number;
  total_tokens: number;
  cost_microunits: number;
}

export interface SupaCloudAiUsageSummary {
  project_ref: string;
  daily: SupaCloudAiUsageWindow;
  monthly: SupaCloudAiUsageWindow;
}

export interface SupaCloudAiConfigStatus {
  project_ref: string;
  config: {
    enabled: boolean;
    default_provider: string;
    default_model: string;
    fallback_providers: string[];
    allowed_models: string[];
    rpm_limit: number;
    daily_token_budget: number | null;
    monthly_token_budget: number | null;
    daily_cost_microunits_budget: number | null;
    monthly_cost_microunits_budget: number | null;
  };
  providers: Array<{
    name: string;
    kind: AiGatewayProviderKind;
    base_url: string;
    default_model?: string;
    secret_name: string;
    secret_configured: boolean;
  }>;
  usage: SupaCloudAiUsageSummary;
}

export interface SupaCloudAiConfigPatch {
  enabled?: boolean;
  default_provider?: string;
  default_model?: string;
  fallback_providers?: string[];
  allowed_models?: string[];
  rpm_limit?: number;
  daily_token_budget?: number | null;
  monthly_token_budget?: number | null;
  daily_cost_microunits_budget?: number | null;
  monthly_cost_microunits_budget?: number | null;
  semantic_cache_enabled?: boolean;
  semantic_cache_ttl_sec?: number;
  semantic_cache_threshold?: number;
  providers?: Record<
    string,
    {
      kind?: AiGatewayProviderKind;
      base_url?: string;
      default_model?: string;
      secret_name?: string;
      api_key?: string;
      input_microunits_per_million?: number | null;
      output_microunits_per_million?: number | null;
      pricing_revision?: string;
    } | null
  >;
}

export interface SupaCloudAiChatMessage {
  role: "system" | "user" | "assistant" | "tool" | string;
  content: unknown;
  [key: string]: unknown;
}

export interface SupaCloudAiChatInput {
  provider?: string;
  model?: string;
  messages: SupaCloudAiChatMessage[];
  stream?: boolean;
  temperature?: number;
  max_tokens?: number;
  top_p?: number;
  [key: string]: unknown;
}

export interface SupaCloudAiEmbeddingsInput {
  provider?: string;
  model?: string;
  input: string | string[] | number[] | number[][];
  dimensions?: number;
  encoding_format?: string;
}

export interface SupaCloudAiClientOptions {
  managementApiUrl: string;
  projectRef: string;
  getAccessToken?: () => Promise<string | null> | string | null;
  capabilityToken?: string;
  transport?: FetchTransport;
}

export interface SupaCloudAiRequestOptions {
  signal?: AbortSignal;
  transport?: FetchTransport;
}

export class SupaCloudAiClient {
  private readonly baseUrl: string;

  constructor(private readonly options: SupaCloudAiClientOptions) {
    this.baseUrl = options.managementApiUrl.replace(/\/+$/, "");
  }

  private async rawRequest(
    subpath: string,
    method: "GET" | "POST" | "PUT" | "DELETE",
    body?: unknown,
    requestOptions?: SupaCloudAiRequestOptions,
  ): Promise<Response> {
    const signal = requestOptions?.signal;
    throwIfAborted(signal);
    const transport = resolveFetchTransport(requestOptions?.transport ?? this.options.transport);

    const headers: Record<string, string> = {};
    if (this.options.capabilityToken) {
      headers["x-supacloud-capability"] = this.options.capabilityToken;
    } else if (this.options.getAccessToken) {
      const token = await this.options.getAccessToken();
      if (!token) {
        throw new Error(
          "No SupaCloud management API access token available. Pass getAccessToken() or capabilityToken.",
        );
      }
      headers["authorization"] = `Bearer ${token}`;
    } else {
      throw new Error("SupaCloudAiClient requires getAccessToken or capabilityToken");
    }

    if (body !== undefined) {
      headers["content-type"] = "application/json";
    }

    const url = `${this.baseUrl}/v1/projects/${encodeURIComponent(this.options.projectRef)}/ai${subpath}`;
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
        // leave text
      }
      const record = parsed && typeof parsed === "object" && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : {};
      const message = typeof record.message === "string"
        ? record.message
        : `SupaCloud AI request failed (${response.status})`;
      throw new SupaCloudApiError(message, response.status, parsed);
    }

    return response;
  }

  private async jsonRequest<T>(
    subpath: string,
    method: "GET" | "POST" | "PUT" | "DELETE",
    body?: unknown,
    options?: SupaCloudAiRequestOptions,
  ): Promise<T> {
    const response = await this.rawRequest(subpath, method, body, options);
    return await response.json() as T;
  }

  getConfig(options?: SupaCloudAiRequestOptions): Promise<SupaCloudAiConfigStatus> {
    return this.jsonRequest("/config", "GET", undefined, options);
  }

  updateConfig(
    patch: SupaCloudAiConfigPatch,
    options?: SupaCloudAiRequestOptions,
  ): Promise<SupaCloudAiConfigStatus> {
    return this.jsonRequest("/config", "PUT", patch, options);
  }

  getUsage(
    query?: { limit?: number },
    options?: SupaCloudAiRequestOptions,
  ): Promise<{ summary: SupaCloudAiUsageSummary; entries: unknown[] }> {
    const params = new URLSearchParams();
    if (query?.limit !== undefined) params.set("limit", String(query.limit));
    const qs = params.toString();
    return this.jsonRequest(qs ? `/usage?${qs}` : "/usage", "GET", undefined, options);
  }

  chat<T = Record<string, unknown>>(
    input: SupaCloudAiChatInput & { stream?: false },
    options?: SupaCloudAiRequestOptions,
  ): Promise<T>;
  chat(
    input: SupaCloudAiChatInput & { stream: true },
    options?: SupaCloudAiRequestOptions,
  ): Promise<Response>;
  async chat(
    input: SupaCloudAiChatInput,
    options?: SupaCloudAiRequestOptions,
  ): Promise<unknown> {
    if (input.stream) {
      return await this.rawRequest("/chat/completions", "POST", input, options);
    }
    return await this.jsonRequest("/chat/completions", "POST", input, options);
  }

  async *chatStream<T = Record<string, unknown>>(
    input: Omit<SupaCloudAiChatInput, "stream">,
    options?: SupaCloudAiRequestOptions,
  ): AsyncGenerator<T, void, undefined> {
    const response = await this.rawRequest(
      "/chat/completions",
      "POST",
      { ...input, stream: true },
      options,
    );
    if (!response.body) return;
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";

    const parseFrame = (frame: string): T | null => {
      const dataLines: string[] = [];
      for (const line of frame.split(/\r?\n/)) {
        if (line.startsWith("data:")) {
          dataLines.push(line.slice(5).trimStart());
        }
      }
      const payload = dataLines.join("\n").trim();
      if (!payload || payload === "[DONE]") return null;
      return JSON.parse(payload) as T;
    };

    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        if (value) {
          buffer += decoder.decode(value, { stream: true });
          const frames = buffer.replace(/\r\n/g, "\n").split("\n\n");
          buffer = frames.pop() ?? "";
          for (const frame of frames) {
            if (!frame.trim()) continue;
            const parsed = parseFrame(frame);
            if (parsed !== null) yield parsed;
          }
        }
      }
      buffer += decoder.decode();
      for (const frame of buffer.replace(/\r\n/g, "\n").split("\n\n")) {
        if (!frame.trim()) continue;
        const parsed = parseFrame(frame);
        if (parsed !== null) yield parsed;
      }
    } finally {
      reader.releaseLock();
    }
  }

  embeddings<T = Record<string, unknown>>(
    input: SupaCloudAiEmbeddingsInput,
    options?: SupaCloudAiRequestOptions,
  ): Promise<T> {
    return this.jsonRequest("/embeddings", "POST", input, options);
  }

  clearSemanticCache(
    query?: { model?: string },
    options?: SupaCloudAiRequestOptions,
  ): Promise<{ cleared: number }> {
    const qs = query?.model ? `?model=${encodeURIComponent(query.model)}` : "";
    return this.jsonRequest(`/cache${qs}`, "DELETE", undefined, options);
  }

  listPrompts(options?: SupaCloudAiRequestOptions): Promise<{ project_ref: string; prompts: unknown[] }> {
    return this.jsonRequest("/prompts", "GET", undefined, options);
  }

  upsertPrompt(
    name: string,
    input: {
      template: string;
      description?: string | null;
      system_prompt?: string | null;
      model_override?: string | null;
      variables?: string[];
      rollout_percentage?: number;
      canary_template?: string | null;
    },
    options?: SupaCloudAiRequestOptions,
  ): Promise<Record<string, unknown>> {
    return this.jsonRequest(`/prompts/${encodeURIComponent(name)}`, "PUT", input, options);
  }

  getPromptHistory(
    name: string,
    query?: { limit?: number },
    options?: SupaCloudAiRequestOptions,
  ): Promise<{ project_ref: string; name: string; history: unknown[] }> {
    const qs = query?.limit !== undefined ? `?limit=${encodeURIComponent(String(query.limit))}` : "";
    return this.jsonRequest(`/prompts/${encodeURIComponent(name)}/history${qs}`, "GET", undefined, options);
  }

  rollbackPrompt(
    name: string,
    version: number,
    options?: SupaCloudAiRequestOptions,
  ): Promise<Record<string, unknown>> {
    return this.jsonRequest(`/prompts/${encodeURIComponent(name)}/rollback`, "POST", { version }, options);
  }

  renderPrompt(
    name: string,
    input?: { variables?: Record<string, unknown>; subject_key?: string },
    options?: SupaCloudAiRequestOptions,
  ): Promise<Record<string, unknown>> {
    return this.jsonRequest(`/prompts/${encodeURIComponent(name)}/render`, "POST", input ?? {}, options);
  }

  deletePrompt(name: string, options?: SupaCloudAiRequestOptions): Promise<Record<string, unknown>> {
    return this.jsonRequest(`/prompts/${encodeURIComponent(name)}`, "DELETE", undefined, options);
  }
}

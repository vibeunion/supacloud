import type { FetchTransport } from "./bounded-rpc-fetch.js";
import { MiniProgramHeaders } from "./miniprogram/fetch.js";
import { resolveFetchTransport, throwIfAborted } from "./runtime-compat.js";

export class FunctionsError extends Error {
  readonly context: unknown;

  constructor(message: string, name = "FunctionsError", context?: unknown) {
    super(message);
    this.name = name;
    this.context = context;
  }
}

export class FunctionsFetchError extends FunctionsError {
  constructor(context: unknown) {
    super(
      "Failed to send a request to the Edge Function",
      "FunctionsFetchError",
      context,
    );
  }
}

export class FunctionsRelayError extends FunctionsError {
  constructor(context: unknown) {
    super(
      "Relay Error invoking the Edge Function",
      "FunctionsRelayError",
      context,
    );
  }
}

export class FunctionsHttpError extends FunctionsError {
  constructor(context: unknown) {
    super(
      "Edge Function returned a non-2xx status code",
      "FunctionsHttpError",
      context,
    );
  }
}

export type FunctionInvokeMethod = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";

export type FunctionResponseType = "json" | "text" | "arrayBuffer" | "blob" | "stream";

export interface FunctionInvokeOptions {
  headers?: Record<string, string>;
  method?: FunctionInvokeMethod;
  region?: string;
  responseType?: FunctionResponseType;
  body?:
    | string
    | Record<string, unknown>
    | unknown[]
    | ArrayBuffer
    | ArrayBufferView
    | Blob
    | FormData
    | URLSearchParams
    | ReadableStream<Uint8Array>
    | number
    | boolean
    | null;
  signal?: AbortSignal;
}

export type FunctionsResponse<T = unknown> =
  | { data: T; error: null; response?: Response }
  | { data: null; error: FunctionsError; response?: Response };

export interface SupaCloudFunctionsClientOptions {
  url: string;
  headers?: Record<string, string>;
  region?: string;
  fetch?: FetchTransport;
  getAuthHeaders?: () => Promise<Record<string, string>> | Record<string, string>;
}

function isBinaryOrStreamBody(value: unknown): value is BodyInit {
  if (value instanceof ArrayBuffer || ArrayBuffer.isView(value)) return true;
  if (value instanceof URLSearchParams) return true;
  if (typeof Blob === "function" && value instanceof Blob) return true;
  if (typeof FormData === "function" && value instanceof FormData) return true;
  if (typeof ReadableStream === "function" && value instanceof ReadableStream) return true;
  return false;
}

export class SupaCloudFunctionsInvokeClient {
  public readonly baseUrl: string;
  public baseHeaders: Record<string, string>;
  public readonly defaultRegion: string | undefined;
  public readonly fetchImpl: FetchTransport;
  public readonly getAuthHeaders:
    | (() => Promise<Record<string, string>> | Record<string, string>)
    | undefined;

  constructor(options: SupaCloudFunctionsClientOptions) {
    this.baseUrl = options.url.replace(/\/+$/, "");
    this.baseHeaders = { ...(options.headers ?? {}) };
    this.defaultRegion = options.region;
    this.fetchImpl = resolveFetchTransport(options.fetch);
    this.getAuthHeaders = options.getAuthHeaders;
  }

  setAuth(token: string): void {
    this.baseHeaders = {
      ...this.baseHeaders,
      Authorization: `Bearer ${token}`,
    };
  }

  private async executeRequest(
    functionName: string,
    options: FunctionInvokeOptions,
  ): Promise<
    | { ok: true; response: Response }
    | { ok: false; error: FunctionsError; response?: Response }
  > {
    throwIfAborted(options.signal);
    const dynamicHeaders = this.getAuthHeaders ? await this.getAuthHeaders() : {};
    const headerBag = new MiniProgramHeaders(this.baseHeaders);
    for (const [k, v] of Object.entries(dynamicHeaders)) {
      headerBag.set(k, v);
    }
    const region = options.region ?? this.defaultRegion;
    if (region && region !== "any") {
      headerBag.set("x-region", region);
    }
    if (options.headers) {
      for (const [k, v] of Object.entries(options.headers)) {
        headerBag.set(k, v);
      }
    }

    let body: BodyInit | undefined;
    const rawBody = options.body;
    if (rawBody !== undefined) {
      if (typeof rawBody === "string") {
        if (!headerBag.has("content-type")) {
          headerBag.set("content-type", "text/plain");
        }
        body = rawBody;
      } else if (isBinaryOrStreamBody(rawBody)) {
        if (
          (rawBody instanceof ArrayBuffer || ArrayBuffer.isView(rawBody)) &&
          !headerBag.has("content-type")
        ) {
          headerBag.set("content-type", "application/octet-stream");
        }
        body = rawBody as BodyInit;
      } else {
        if (!headerBag.has("content-type")) {
          headerBag.set("content-type", "application/json");
        }
        body = JSON.stringify(rawBody);
      }
    }

    const targetUrl = `${this.baseUrl}/${functionName.replace(/^\/+/, "")}`;
    const method = options.method ?? "POST";
    const plainHeaders: Record<string, string> = headerBag.toRecord();

    let response: Response;
    try {
      response = await this.fetchImpl(targetUrl, {
        method,
        headers: plainHeaders,
        ...(body !== undefined && method !== "GET" ? { body } : {}),
        ...(options.signal ? { signal: options.signal } : {}),
      });
    } catch (fetchErr) {
      return { ok: false, error: new FunctionsFetchError(fetchErr) };
    }

    const isRelayError = response.headers.get("x-relay-error");
    if (isRelayError && isRelayError === "true") {
      return { ok: false, error: new FunctionsRelayError(response), response };
    }

    if (!response.ok) {
      return { ok: false, error: new FunctionsHttpError(response), response };
    }

    return { ok: true, response };
  }

  async invoke<T = unknown>(
    functionName: string,
    options: FunctionInvokeOptions = {},
  ): Promise<FunctionsResponse<T>> {
    try {
      const result = await this.executeRequest(functionName, options);
      if (!result.ok) {
        return {
          data: null,
          error: result.error,
          ...(result.response ? { response: result.response } : {}),
        };
      }
      const { response } = result;
      let data: unknown;
      if (options.responseType === "stream") {
        data = response.body;
      } else if (options.responseType === "arrayBuffer") {
        data = await response.arrayBuffer();
      } else if (options.responseType === "blob") {
        data =
          typeof response.blob === "function"
            ? await response.blob()
            : new Blob([await response.arrayBuffer()], {
                type: response.headers.get("content-type") ?? "application/octet-stream",
              });
      } else if (options.responseType === "text") {
        data = await response.text();
      } else if (options.responseType === "json") {
        const text = await response.text();
        data = text.length === 0 ? null : (JSON.parse(text) as unknown);
      } else {
        const contentType =
          (response.headers.get("content-type") ?? "").split(";")[0]?.trim().toLowerCase() ?? "";
        if (response.status === 204 || contentType === "") {
          const text = await response.text();
          data = text.length === 0 ? null : text;
        } else if (contentType === "application/json" || contentType.endsWith("+json")) {
          const text = await response.text();
          data = text.length === 0 ? null : (JSON.parse(text) as unknown);
        } else if (
          contentType === "application/octet-stream" ||
          contentType.startsWith("image/") ||
          contentType.startsWith("audio/") ||
          contentType.startsWith("video/") ||
          contentType === "application/pdf"
        ) {
          if (typeof response.blob === "function") {
            data = await response.blob();
          } else {
            data = await response.arrayBuffer();
          }
        } else if (contentType === "multipart/form-data" && typeof response.formData === "function") {
          data = await response.formData();
        } else {
          data = await response.text();
        }
      }

      return { data: data as T, error: null, response };
    } catch (error) {
      if (error instanceof FunctionsError) {
        return { data: null, error };
      }
      if (error instanceof SyntaxError) {
        return { data: null, error: error as unknown as FunctionsError };
      }
      return {
        data: null,
        error: new FunctionsFetchError(error),
      };
    }
  }

  /**
   * Streams raw response chunks from an Edge Function via `ReadableStream`.
   * Throws `FunctionsFetchError`, `FunctionsRelayError`, or `FunctionsHttpError` on failure.
   */
  async *invokeStream(
    functionName: string,
    options: Omit<FunctionInvokeOptions, "responseType"> = {},
  ): AsyncGenerator<Uint8Array, void, unknown> {
    const result = await this.executeRequest(functionName, {
      ...options,
      responseType: "stream",
    });
    if (!result.ok) {
      throw result.error;
    }
    const body = result.response.body;
    if (!body) {
      const buf = new Uint8Array(await result.response.arrayBuffer());
      if (buf.byteLength > 0) {
        yield buf;
      }
      return;
    }
    const reader = body.getReader();
    try {
      while (true) {
        throwIfAborted(options.signal);
        const { done, value } = await reader.read();
        if (done) break;
        if (value && value.byteLength > 0) {
          yield value;
        }
      }
    } finally {
      reader.releaseLock();
    }
  }
}

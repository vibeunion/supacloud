import type { SupabaseClient } from "./supabase-types.js";
import type { FetchTransport } from "./bounded-rpc-fetch.js";
import { throwIfAborted } from "./runtime-compat.js";

export interface SupaCloudApiFetchOptions<TClient extends SupabaseClient = SupabaseClient> {
  /** The existing user-scoped Supabase client. It owns auth, apikey and session refresh. */
  supabase: TClient;
  /** The deployed Edge Function name that hosts the generated application routes. */
  functionName: string;
}

type InvokeMethod = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";

type InvokeOptions = {
  body?: unknown;
  headers?: Record<string, string>;
  method?: InvokeMethod;
  signal?: AbortSignal;
};

type InvokeResult = {
  data: unknown;
  error: unknown;
  response?: unknown;
};

const invocationErrors = new WeakMap<Response, unknown>();

/** Returns the original Supabase Functions error associated with a response. */
export function getSupaCloudApiFetchError(response: Response): unknown | undefined {
  return invocationErrors.get(response);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isNativeRequest(value: unknown): value is Request {
  return typeof Request === "function" && value instanceof Request;
}

function isResponseLike(value: unknown): value is Response {
  if (typeof Response === "function" && value instanceof Response) return true;
  if (!isRecord(value)) return false;
  return typeof value.status === "number"
    && typeof value.ok === "boolean"
    && isRecord(value.headers)
    && typeof (value.headers as { get?: unknown }).get === "function";
}

function errorMessage(error: unknown): string {
  return isRecord(error) && typeof error.message === "string"
    ? error.message
    : "Supabase Function invocation failed";
}

function normalizeInitHeaders(headers?: HeadersInit): Record<string, string> {
  const out: Record<string, string> = {};
  if (!headers) return out;
  if (typeof Headers === "function" && headers instanceof Headers) {
    headers.forEach((value, key) => {
      out[key] = value;
    });
    return out;
  }
  if (Array.isArray(headers)) {
    for (const [key, value] of headers) {
      out[key] = value;
    }
    return out;
  }
  for (const [key, value] of Object.entries(headers)) {
    if (value !== undefined) out[key] = String(value);
  }
  return out;
}

async function readRequestBody(request: Request): Promise<unknown> {
  if (request.body === null) return undefined;
  const contentType = request.headers.get("content-type")?.toLowerCase() ?? "";
  if (contentType.includes("multipart/form-data")) return request.formData();
  if (!contentType.startsWith("text/")
    && !contentType.includes("application/json")
    && !contentType.includes("+json")
    && !contentType.includes("application/x-www-form-urlencoded")) {
    return request.blob();
  }
  const text = await request.text();
  if (text.length === 0) return undefined;
  if (contentType.includes("application/json") || contentType.includes("+json")) {
    try {
      return JSON.parse(text) as unknown;
    } catch {
      return text;
    }
  }
  return text;
}

function parseInitBody(body: BodyInit | null | undefined, contentType: string): unknown {
  if (body === undefined || body === null) return undefined;
  if (typeof body === "string") {
    if (body.length === 0) return undefined;
    if (contentType.includes("application/json") || contentType.includes("+json")) {
      try {
        return JSON.parse(body) as unknown;
      } catch {
        return body;
      }
    }
    return body;
  }
  return body;
}

function buildSyntheticJsonResponse(
  textBody: string | null,
  status: number,
  statusText: string,
  headerMap: Record<string, string>,
): Response {
  const lowerMap = new Map<string, string>();
  for (const [k, v] of Object.entries(headerMap)) {
    lowerMap.set(k.toLowerCase(), v);
  }
  const headersLike = {
    get: (name: string) => lowerMap.get(name.toLowerCase()) ?? null,
    has: (name: string) => lowerMap.has(name.toLowerCase()),
    forEach: (cb: (value: string, key: string) => void) => {
      lowerMap.forEach((v, k) => cb(v, k));
    },
  };
  return {
    ok: status >= 200 && status < 300,
    status,
    statusText,
    redirected: false,
    headers: headersLike,
    body: null,
    bodyUsed: false,
    text: async () => textBody ?? "",
    json: async () => (textBody ? (JSON.parse(textBody) as unknown) : null),
    arrayBuffer: async () => new TextEncoder().encode(textBody ?? "").buffer,
  } as unknown as Response;
}

function responseFromData(data: unknown, source?: Response): Response {
  if (isResponseLike(data)) return data;
  const status = source?.status ?? (data === undefined ? 204 : 200);
  const statusText = source?.statusText ?? "";
  const headers = source?.headers;

  if (typeof Response !== "function") {
    const headerRecord: Record<string, string> = {};
    if (headers && typeof headers.forEach === "function") {
      headers.forEach((v, k) => {
        headerRecord[k] = v;
      });
    }
    if ([204, 205, 304].includes(status) || data === undefined) {
      return buildSyntheticJsonResponse(null, status, statusText, headerRecord);
    }
    const serialized = typeof data === "string" ? data : JSON.stringify(data);
    if (!headerRecord["content-type"]) {
      headerRecord["content-type"] = "application/json";
    }
    return buildSyntheticJsonResponse(serialized, status, statusText, headerRecord);
  }

  const init = {
    status,
    ...(source?.statusText === undefined ? {} : { statusText: source.statusText }),
    ...(headers === undefined ? {} : { headers }),
  };
  if ([204, 205, 304].includes(status)) return new Response(null, init);
  if (data === undefined) return new Response(null, init);
  const isBlob = typeof Blob === "function" && data instanceof Blob;
  const isStream = typeof ReadableStream === "function" && data instanceof ReadableStream;
  const isForm = typeof FormData === "function" && data instanceof FormData;
  if (isBlob || data instanceof ArrayBuffer || ArrayBuffer.isView(data)
    || isStream || isForm || typeof data === "string") {
    return new Response(data as BodyInit, init);
  }
  if (headers?.get("content-type")?.includes("json")) {
    return new Response(JSON.stringify(data), init);
  }
  return new Response(JSON.stringify(data), {
    ...init,
    headers: headers ?? { "content-type": "application/json" },
  });
}

/**
 * Adapts the generated application client to the official Supabase Function
 * transport without creating a second auth/session implementation.
 */
export function createSupaCloudApiFetch<TClient extends SupabaseClient = SupabaseClient>(
  options: SupaCloudApiFetchOptions<TClient>,
): FetchTransport {
  const functionName = options.functionName.trim();
  if (!/^[A-Za-z0-9._-]+$/.test(functionName)) {
    throw new TypeError("functionName must be a single Supabase Function name");
  }

  const invoke = options.supabase.functions.invoke.bind(options.supabase.functions) as unknown as (
    name: string,
    invokeOptions?: InvokeOptions,
  ) => Promise<InvokeResult>;

  return async (input, init) => {
    const rawInput = isNativeRequest(input) ? input.url : input.toString();
    const url = new URL(rawInput, "http://supacloud.local");

    let method: InvokeMethod;
    const headers: Record<string, string> = {};
    let body: unknown;
    let signal: AbortSignal | undefined;
    let rawContentType = "";

    if (typeof Request === "function") {
      const request = new Request(url, init);
      method = request.method as InvokeMethod;
      if (!["GET", "POST", "PUT", "PATCH", "DELETE"].includes(method)) {
        throw new TypeError(`Supabase Function transport does not support ${request.method}`);
      }
      request.headers.forEach((value, key) => {
        const normalized = key.toLowerCase();
        if (normalized !== "authorization" && normalized !== "apikey" && normalized !== "content-length") {
          headers[key] = value;
        }
      });
      rawContentType = (request.headers.get("content-type") ?? "").toLowerCase();
      body = method === "GET" ? undefined : await readRequestBody(request);
      signal = request.signal;
    } else {
      const rawMethod = (init?.method ?? "GET").toUpperCase();
      if (!["GET", "POST", "PUT", "PATCH", "DELETE"].includes(rawMethod)) {
        throw new TypeError(`Supabase Function transport does not support ${rawMethod}`);
      }
      method = rawMethod as InvokeMethod;
      const rawHeaders = normalizeInitHeaders(init?.headers);
      for (const [key, value] of Object.entries(rawHeaders)) {
        const normalized = key.toLowerCase();
        if (normalized === "content-type") rawContentType = value.toLowerCase();
        if (normalized !== "authorization" && normalized !== "apikey" && normalized !== "content-length") {
          headers[key] = value;
        }
      }
      body = method === "GET" ? undefined : parseInitBody(init?.body, rawContentType);
      signal = init?.signal ?? undefined;
    }

    if (rawContentType.includes("multipart/form-data")) {
      for (const key of Object.keys(headers)) {
        if (key.toLowerCase() === "content-type") delete headers[key];
      }
    }
    throwIfAborted(signal);
    const invocation = await invoke(`${functionName}${url.pathname}${url.search}`, {
      ...(body === undefined ? {} : { body }),
      ...(Object.keys(headers).length === 0 ? {} : { headers }),
      method,
      ...(signal === undefined ? {} : { signal }),
    });
    if (invocation.error !== null && invocation.error !== undefined) {
      if (isResponseLike(invocation.response)) {
        invocationErrors.set(invocation.response, invocation.error);
        return invocation.response;
      }
      if (invocation.error instanceof Error) throw invocation.error;
      throw new Error(errorMessage(invocation.error));
    }
    return responseFromData(
      invocation.data,
      isResponseLike(invocation.response) ? invocation.response : undefined,
    );
  };
}

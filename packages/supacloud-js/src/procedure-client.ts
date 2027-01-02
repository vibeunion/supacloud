import { FunctionsFetchError, FunctionsHttpError, FunctionsRelayError } from "./functions-client.js";
import type { SupabaseClient, SupabaseClientLike } from "./supabase-types.js";
import {
  createSupaCloudApiFetch,
  getSupaCloudApiFetchError,
} from "./api-fetch.js";
import type { FetchTransport } from "./bounded-rpc-fetch.js";
import {
  SupaCloudProcedureError,
  isSupaCloudProcedureError,
  isSupaCloudProcedureErrorCode,
  procedureErrorIdentifier as safeIdentifier,
  type SupaCloudProcedureErrorCode,
} from "./procedure-error.js";
import {
  validateSupaCloudProcedureExecution,
  type SupaCloudProcedureExecution,
  type SupaCloudProcedureMetadata,
} from "./procedure-runtime.js";
import { decodeUtf8Bytes, encodeUtf8String } from "./runtime-compat.js";

export {
  SupaCloudProcedureError,
  isSupaCloudProcedureError,
  isSupaCloudProcedureErrorCode,
  isSupaCloudProcedureHttpError,
  isSupaCloudProcedureTransportError,
  type SupaCloudProcedureErrorCode,
  type SupaCloudProcedureErrorOptions,
} from "./procedure-error.js";

export interface SupaCloudGeneratedClientConfig {
  fetch: FetchTransport;
  errorMapper?: (error: unknown) => unknown | Promise<unknown>;
  procedureExecutionValidator?: (
    metadata: SupaCloudProcedureMetadata,
    execution?: SupaCloudProcedureExecution,
  ) => void;
}

export type SupaCloudGeneratedClientFactory<TClient extends object = object> = (
  config: SupaCloudGeneratedClientConfig,
) => TClient;

export type SupaCloudGeneratedClientOptions<
  TFactory extends SupaCloudGeneratedClientFactory,
> = Omit<NonNullable<Parameters<TFactory>[0]>, keyof SupaCloudGeneratedClientConfig> & {
  fetch?: never;
  errorMapper?: never;
  procedureExecutionValidator?: never;
};

export interface SupaCloudProcedureClientOptions<
  TClient extends SupabaseClientLike = SupabaseClient,
  TFactory extends SupaCloudGeneratedClientFactory = SupaCloudGeneratedClientFactory,
> {
  /** The existing user-scoped Supabase client; it owns auth and session refresh. */
  supabase: TClient;
  /** The deployed Edge Function name hosting the generated application routes. */
  functionName: string;
  /** The generated createApiClient factory for the application contract. */
  generated: TFactory;
  /** Additional generated-client settings; transport and facade policies are owned by this wrapper. */
  generatedConfig?: SupaCloudGeneratedClientOptions<NoInfer<TFactory>>;
}

export type SupaCloudProcedureClient<TFactory extends SupaCloudGeneratedClientFactory> =
  ReturnType<TFactory>;

type GeneratedError = {
  code: string;
  status: number;
  requestId?: unknown;
  response?: unknown;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isResponseLike(value: unknown): value is Response {
  if (typeof Response === "function" && value instanceof Response) return true;
  if (!isRecord(value)) return false;
  return typeof value.status === "number"
    && typeof value.ok === "boolean"
    && isRecord(value.headers)
    && typeof (value.headers as { get?: unknown }).get === "function";
}

function asGeneratedError(value: unknown): GeneratedError | undefined {
  if (!isRecord(value) || !(value instanceof Error)) return undefined;
  if (value.name !== "ApiClientError"
    || typeof value.code !== "string" || typeof value.status !== "number"
    || !Number.isInteger(value.status) || value.status < 0 || value.status > 599
    || typeof value.method !== "string" || typeof value.path !== "string"
    || !("response" in value) || (value.response !== undefined && !isResponseLike(value.response))) return undefined;
  return { code: value.code, status: value.status, requestId: value.requestId, response: value.response };
}

async function readErrorBody(response: Response | undefined): Promise<Record<string, unknown> | undefined> {
  if (response === undefined || response.ok || response.bodyUsed) return undefined;
  const type = response.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase();
  if (type !== "application/json" && !type?.endsWith("+json")) return undefined;
  const maxBytes = 64 * 1024;
  const length = response.headers.get("content-length");
  if (length !== null && (!/^\d+$/.test(length) || Number(length) > maxBytes)) return undefined;
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const cloned = typeof response.clone === "function" ? response.clone() : response;
    if (cloned.body && typeof cloned.body.getReader === "function") {
      reader = cloned.body.getReader();
      const current = reader;
      const read = async () => {
        const chunks: Uint8Array[] = [];
        let bytes = 0;
        while (true) {
          const chunk = await current.read();
          if (chunk.done) {
            const merged = new Uint8Array(bytes);
            let offset = 0;
            for (const c of chunks) {
              merged.set(c, offset);
              offset += c.byteLength;
            }
            const text = decodeUtf8Bytes(merged, { fatal: true });
            const body: unknown = JSON.parse(text);
            return isRecord(body) ? body : undefined;
          }
          bytes += chunk.value.byteLength;
          if (bytes > maxBytes) return undefined;
          chunks.push(chunk.value);
        }
      };
      return await Promise.race([
        read(),
        new Promise<undefined>((resolve) => { timer = setTimeout(() => resolve(undefined), 250); }),
      ]);
    }

    // Non-ReadableStream synthetic Response fallback (Mini-Program wx.request)
    if (typeof cloned.text === "function") {
      const readNonStream = async () => {
        const text = await cloned.text();
        if (encodeUtf8String(text).byteLength > maxBytes) return undefined;
        const parsed: unknown = JSON.parse(text);
        return isRecord(parsed) ? parsed : undefined;
      };
      return await Promise.race([
        readNonStream(),
        new Promise<undefined>((resolve) => { timer = setTimeout(() => resolve(undefined), 250); }),
      ]);
    }
    return undefined;
  } catch {
    return undefined;
  } finally {
    clearTimeout(timer);
    // Cancelling a clone can await its untouched sibling; never await that here.
    void reader?.cancel().catch(() => {});
  }
}

function errorName(error: unknown): string | undefined {
  return isRecord(error) && typeof error.name === "string" ? error.name : undefined;
}

async function normalizeProcedureError(error: unknown, transport = false): Promise<unknown> {
  if (isSupaCloudProcedureError(error)) return error;
  const generated = asGeneratedError(error);
  const knownTransportFailure = error instanceof FunctionsFetchError
    || error instanceof FunctionsRelayError
    || error instanceof FunctionsHttpError;
  if (generated === undefined && !knownTransportFailure && !transport) return error;
  if (errorName(error) === "AbortError") return error;
  if (errorName(error) === "FunctionsFetchError" && isRecord(error)
    && errorName(error.context) === "AbortError") return error.context;

  const responseDecodeFailure = transport && error instanceof SyntaxError;
  const response = isResponseLike(generated?.response)
    ? generated.response
    : isRecord(error) && isResponseLike(error.context) ? error.context : undefined;
  const original = response === undefined ? undefined : getSupaCloudApiFetchError(response);
  const cause = original ?? error;
  const responseBody = await readErrorBody(response);
  const name = errorName(cause);
  const message = error instanceof Error ? error.message : "SupaCloud procedure failed";
  const fallback: SupaCloudProcedureErrorCode =
    name === "FunctionsFetchError" ? "SUPACLOUD_TRANSPORT_ERROR"
    : name === "FunctionsRelayError" ? "SUPACLOUD_FUNCTIONS_ERROR"
    : name === "FunctionsHttpError" ? "API_HTTP_ERROR"
    : responseDecodeFailure ? "API_RESPONSE_INVALID"
    : transport ? "SUPACLOUD_TRANSPORT_ERROR" : "SUPACLOUD_CLIENT_ERROR";
  const code = name !== "FunctionsRelayError" && generated?.code && isSupaCloudProcedureErrorCode(generated.code)
    ? generated.code : fallback;
  const upstreamCode = safeIdentifier(responseBody?.code)
    ?? (generated && !isSupaCloudProcedureErrorCode(generated.code) ? safeIdentifier(generated.code) : undefined);
  return new SupaCloudProcedureError(message, {
    code,
    status: generated?.status ?? response?.status ?? null,
    requestId: safeIdentifier(generated?.requestId)
      ?? safeIdentifier(response?.headers.get("x-request-id"))
      ?? safeIdentifier(responseBody?.requestId) ?? null,
    upstreamCode: upstreamCode ?? null,
    details: responseBody,
    response,
    cause,
  });
}

/**
 * Creates a typed procedure facade over a compiler-generated client while
 * reusing Supabase JS for auth, refresh and Functions transport.
 */
export function createSupaCloudProcedureClient<
  TFactory extends SupaCloudGeneratedClientFactory,
  TClient extends SupabaseClient = SupabaseClient,
>(
  options: SupaCloudProcedureClientOptions<TClient, TFactory>,
): SupaCloudProcedureClient<TFactory>;
export function createSupaCloudProcedureClient(
  options: SupaCloudProcedureClientOptions<SupabaseClient, SupaCloudGeneratedClientFactory>,
): object {
  const transport = createSupaCloudApiFetch({
    supabase: options.supabase,
    functionName: options.functionName,
  });
  const fetch: FetchTransport = async (input, init) => {
    try {
      const response = await transport(input, init);
      const error = getSupaCloudApiFetchError(response);
      // Relay failures are not application responses, even if a schema accepts the status.
      if (error !== undefined && (response.ok || errorName(error) === "FunctionsRelayError")) throw error;
      return response;
    } catch (error) {
      throw await normalizeProcedureError(error, true);
    }
  };
  const generatedConfig = {
    ...(options.generatedConfig ?? {}),
    fetch,
    errorMapper: normalizeProcedureError,
    procedureExecutionValidator: validateSupaCloudProcedureExecution,
  };
  const client = options.generated(generatedConfig);
  const capabilities: unknown = Reflect.get(client, "__supacloudClient");
  if (!isRecord(capabilities) || capabilities.hooksVersion !== 1) {
    throw new TypeError("Regenerate the application client to enable procedure error and execution hooks");
  }
  return client;
}

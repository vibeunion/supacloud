/**
 * Zero-Elysia, zero-eval native `Bun.serve({ routes })` HTTP router for SupaCloud
 * platform runtimes and gateways (such as `@supacloud/edge-runtime`).
 *
 * - Zero runtime imports from `"elysia"`, `"exact-mirror"`, `"typebox"`, or `"@supacloud/app"`,
 *   allowing standalone runtime packages to bundle and `--compile --bytecode --trim`
 *   into native binaries without dynamic `new Function()` route compilation or
 *   requiring sibling adapter packages to be pre-built.
 * - Dispatches static and `:param` routes directly through Bun's C++/Rust
 *   `Bun.serve({ routes })` table, while delegating wildcards (`/*`) and fallback
 *   method checks to a deterministic radix-specificity segment matcher so TCP and
 *   in-memory `.fetch(request)` / `.handle(request)` behave identically.
 * - Defaults to `parse: "none"` (zero body buffering) unless a route declares
 *   `validators.body`, `body`, or `parse: "json"`, preserving zero-copy streaming
 *   `Request.body` pass-through for Worker pools and proxies.
 */
import type { Static, TSchema } from "typebox";

export type CompiledValueValidator = (value: unknown) => boolean;

export type TypedValueValidator<Value> = (value: unknown) => value is Value;

export interface CompiledRouteValidators<
  Params = unknown,
  Body = unknown,
  Query = unknown,
> {
  readonly body?: TypedValueValidator<Body> | CompiledValueValidator;
  readonly params?: TypedValueValidator<Params> | CompiledValueValidator;
  readonly query?: TypedValueValidator<Query> | CompiledValueValidator;
  readonly headers?: CompiledValueValidator;
  readonly cookie?: CompiledValueValidator;
  readonly response?: CompiledValueValidator;
  readonly responses?: Readonly<Record<string | number, CompiledValueValidator>>;
}

export type BunNativeHttpMethod =
  | "GET"
  | "POST"
  | "PUT"
  | "PATCH"
  | "DELETE"
  | "HEAD"
  | "OPTIONS";

export const BUN_NATIVE_HTTP_METHODS: readonly BunNativeHttpMethod[] = Object.freeze([
  "GET",
  "POST",
  "PUT",
  "PATCH",
  "DELETE",
  "HEAD",
  "OPTIONS",
]);

type ExtractParamSegment<Segment extends string> =
  Segment extends `:${infer Param}` ? { [K in Param]: string }
  : Segment extends "*" ? { "*": string }
  : Record<never, never>;

type RawRouteParams<Path extends string> =
  Path extends `${infer Head}/${infer Tail}`
    ? ExtractParamSegment<Head> & RawRouteParams<Tail>
    : ExtractParamSegment<Path>;

export type ExtractBunNativeRouteParams<Path extends string> = {
  [K in keyof RawRouteParams<Path>]: string;
} & Record<string, string>;

export interface BunNativeServeOptions {
  readonly hostname?: string;
  readonly port: number;
  readonly maxRequestBodySize?: number;
}

export interface BunNativeServer {
  readonly url: string;
  readonly port: number;
  stop(closeActiveConnections?: boolean): Promise<void>;
}

export interface BunNativeRouterContext<
  Params = Record<string, string>,
  Body = unknown,
  Query = Record<string, string>,
> {
  readonly request: Request;
  readonly params: Params;
  readonly query: Query;
  readonly body: Body;
  readonly headers: Record<string, string | undefined>;
  readonly cookie: Record<string, string>;
  readonly set: {
    status?: number;
    headers: Record<string, string>;
  };
}

export interface BunNativeRouterRouteOptions<
  Params = Record<string, string>,
  Body = unknown,
  Query = Record<string, string>,
> {
  readonly parse?: "none" | "json";
  readonly beforeHandle?: (
    context: BunNativeRouterContext<Params, undefined, Query>,
  ) => Response | undefined | Promise<Response | undefined>;
  readonly params?: TSchema;
  readonly body?: TSchema;
  readonly query?: TSchema;
  readonly headers?: TSchema;
  readonly cookie?: TSchema;
  readonly response?: TSchema;
  readonly validators?: CompiledRouteValidators<Params, Body, Query>;
}

export type BunNativeRouteHandler<
  Params = Record<string, string>,
  Body = unknown,
  Query = Record<string, string>,
> = (
  context: BunNativeRouterContext<Params, Body, Query>,
) => unknown | Promise<unknown>;

export interface BunNativeCompiledPatternSegment {
  readonly kind: "static" | "param" | "wildcard";
  readonly value: string;
}

export interface BunNativeRouterOptions {
  readonly name?: string;
  readonly maxRequestBodySize?: number;
}

interface InternalRouterRoute {
  readonly method: BunNativeHttpMethod;
  readonly path: string;
  readonly order: number;
  readonly isBunServeNativePath: boolean;
  readonly segments: readonly BunNativeCompiledPatternSegment[];
  readonly execute: (
    request: Request,
    preExtractedParams?: Readonly<Record<string, string>>,
  ) => Response | Promise<Response>;
}

const TYPEBOX_KIND = Symbol.for("TypeBox.Kind");
const EMPTY_PARAMS: Readonly<Record<string, string>> = Object.freeze({});
const EMPTY_SET: { status?: number; headers: Record<string, string> } = { headers: {} };

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isPromiseLike<T>(value: T | Promise<T>): value is Promise<T> {
  return value instanceof Promise;
}

export function isTypeBoxSchemaObject(candidate: unknown): candidate is TSchema {
  if (!isRecord(candidate)) return false;
  if (TYPEBOX_KIND in candidate || "~kind" in candidate) return true;
  return [
    "type", "properties", "patternProperties", "required", "items", "prefixItems",
    "anyOf", "oneOf", "allOf", "not", "enum", "const", "$ref",
  ].some((key) => key in candidate);
}

export function resolveStaticRouteValidator(
  explicit: CompiledValueValidator | undefined,
  schema: unknown,
  slot: string,
): CompiledValueValidator | undefined {
  if (explicit !== undefined) return explicit;
  if (schema === undefined) return undefined;
  throw new Error(
    `BunNativeRouter route declares a runtime "${slot}" schema without a static AOT validator in validators.${slot}`,
  );
}

export function normalizeRouterPath(path: string): string {
  const normalized = `/${path}`.replace(/\/{2,}/gu, "/");
  return normalized.length > 1 && normalized.endsWith("/")
    ? normalized.replace(/\/+$/u, "")
    : normalized;
}

export function extractRequestPathname(url: string): string {
  const qIndex = url.indexOf("?");
  const hashIndex = url.indexOf("#");
  let end = url.length;
  if (qIndex !== -1 && qIndex < end) end = qIndex;
  if (hashIndex !== -1 && hashIndex < end) end = hashIndex;
  const schemeIdx = url.indexOf("://");
  if (schemeIdx === -1) {
    const raw = url.slice(0, end) || "/";
    return raw.length > 1 && raw.endsWith("/") ? raw.replace(/\/+$/u, "") : raw;
  }
  const slashIdx = url.indexOf("/", schemeIdx + 3);
  if (slashIdx === -1 || slashIdx >= end) return "/";
  const path = url.slice(slashIdx, end);
  return path.length > 1 && path.endsWith("/") ? path.replace(/\/+$/u, "") : (path || "/");
}

export function parseNativeRouteSegments(
  path: string,
  onInvalidWildcard?: (routePath: string) => Error,
): {
  readonly segments: readonly BunNativeCompiledPatternSegment[];
  readonly isBunServeNativePath: boolean;
} {
  if (path === "/") return { segments: [], isBunServeNativePath: true };
  const rawParts = path.split("/").filter((part) => part.length > 0);
  let isBunServeNativePath = true;
  const segments: BunNativeCompiledPatternSegment[] = rawParts.map((part, index) => {
    if (part === "*") {
      isBunServeNativePath = false;
      if (index !== rawParts.length - 1) {
        throw onInvalidWildcard
          ? onInvalidWildcard(path)
          : new Error(`Wildcard segment must appear at the end of route "${path}"`);
      }
      return { kind: "wildcard", value: "*" };
    }
    if (part.startsWith(":")) {
      return { kind: "param", value: part.slice(1) };
    }
    return { kind: "static", value: part };
  });
  return { segments, isBunServeNativePath };
}

function segmentSpecificityRank(segment: BunNativeCompiledPatternSegment): number {
  if (segment.kind === "static") return 3;
  if (segment.kind === "param") return 2;
  return 1;
}

/**
 * Deterministic radix-tree specificity comparator:
 * 1. At the first differing shared segment index, `static` (3) beats `param` (2) beats `wildcard` (1).
 * 2. Non-wildcard routes beat wildcard routes sharing the same prefix.
 * 3. Longer segment chains beat shorter ones when neither mismatched earlier.
 * 4. Registration `order` breaks remaining ties deterministically.
 */
export function comparePatternRouteSpecificity(
  left: { readonly segments: readonly BunNativeCompiledPatternSegment[]; readonly order: number },
  right: { readonly segments: readonly BunNativeCompiledPatternSegment[]; readonly order: number },
): number {
  const minLen = Math.min(left.segments.length, right.segments.length);
  for (let index = 0; index < minLen; index += 1) {
    const leftRank = segmentSpecificityRank(left.segments[index]!);
    const rightRank = segmentSpecificityRank(right.segments[index]!);
    if (leftRank !== rightRank) return rightRank - leftRank;
  }
  const leftWildcard = left.segments.at(-1)?.kind === "wildcard";
  const rightWildcard = right.segments.at(-1)?.kind === "wildcard";
  if (leftWildcard !== rightWildcard) return leftWildcard ? 1 : -1;
  if (left.segments.length !== right.segments.length) {
    return right.segments.length - left.segments.length;
  }
  return left.order - right.order;
}

export function matchNativeRouteSegments(
  segments: readonly BunNativeCompiledPatternSegment[],
  pathParts: readonly string[],
): Record<string, string> | undefined {
  const params: Record<string, string> = {};
  for (let index = 0; index < segments.length; index += 1) {
    const segment = segments[index];
    if (!segment) return undefined;
    if (segment.kind === "wildcard") {
      if (pathParts.length <= index) return undefined;
      const rest = pathParts.slice(index).map((item) => {
        try {
          return valNeedsDecode(item) ? decodeURIComponent(item) : item;
        } catch {
          return item;
        }
      });
      params["*"] = rest.join("/");
      return params;
    }
    const candidate = pathParts[index];
    if (candidate === undefined) return undefined;
    if (segment.kind === "static") {
      if (candidate !== segment.value) return undefined;
      continue;
    }
    try {
      params[segment.value] = valNeedsDecode(candidate) ? decodeURIComponent(candidate) : candidate;
    } catch {
      params[segment.value] = candidate;
    }
  }
  return pathParts.length === segments.length ? params : undefined;
}

function valNeedsDecode(value: string): boolean {
  return value.indexOf("%") !== -1;
}

export function readBunServeNativeParams(
  request: Request,
): Readonly<Record<string, string>> | undefined {
  const candidate = (request as unknown as { params?: unknown }).params;
  if (!isRecord(candidate)) return undefined;
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(candidate)) {
    if (typeof value === "string") {
      try {
        out[key] = valNeedsDecode(value) ? decodeURIComponent(value) : value;
      } catch {
        out[key] = value;
      }
    }
  }
  return out;
}

export function parseLowercaseHeaders(headers: Headers): Record<string, string> {
  const out: Record<string, string> = {};
  headers.forEach((value, key) => {
    out[key.toLowerCase()] = value;
  });
  return out;
}

type BunCookieMapConstructor = new (init: string) => Iterable<readonly [string, string]>;

export function parseCookieHeader(header: string | null): Record<string, string> {
  const cookies = Object.create(null) as Record<string, string>;
  if (!header) return cookies;

  const CookieMapCtor = (
    globalThis as unknown as { Bun?: { CookieMap?: BunCookieMapConstructor } }
  ).Bun?.CookieMap;
  if (
    typeof CookieMapCtor === "function"
    && header.indexOf('"') === -1
    && header.indexOf("%") === -1
  ) {
    try {
      for (const [key, value] of new CookieMapCtor(header)) {
        if (key && !(key in cookies)) {
          cookies[key] = value;
        }
      }
      return cookies;
    } catch {
      // Fall through to deterministic RFC 6265 parser if CookieMap rejects raw input.
    }
  }

  for (const part of header.split(";")) {
    const eq = part.indexOf("=");
    if (eq <= 0) continue;
    const key = part.slice(0, eq).trim();
    if (!key || key in cookies) continue;
    let rawVal = part.slice(eq + 1).trim();
    if (
      rawVal.length >= 2
      && rawVal.charCodeAt(0) === 34
      && rawVal.charCodeAt(rawVal.length - 1) === 34
    ) {
      rawVal = rawVal.slice(1, -1);
    }
    try {
      cookies[key] = valNeedsDecode(rawVal) ? decodeURIComponent(rawVal) : rawVal;
    } catch {
      cookies[key] = rawVal;
    }
  }
  return cookies;
}

function parseRawQueryStrings(url: string): Record<string, string> {
  const qIndex = url.indexOf("?");
  if (qIndex === -1) return {};
  const hashIndex = url.indexOf("#", qIndex);
  const rawSearch = hashIndex === -1 ? url.slice(qIndex + 1) : url.slice(qIndex + 1, hashIndex);
  if (rawSearch.length === 0) return {};
  const out: Record<string, string> = {};
  const params = new URLSearchParams(rawSearch);
  for (const [key, value] of params.entries()) {
    out[key] = value;
  }
  return out;
}

class LazyNativeRouterContext<Params, Body, Query>
  implements BunNativeRouterContext<Params, Body, Query>
{
  readonly request: Request;
  readonly params: Params;
  body: Body;
  readonly set: { status?: number; headers: Record<string, string> };
  private _query: Query | undefined;
  private _headers: Record<string, string> | undefined;
  private _cookie: Record<string, string> | undefined;

  constructor(
    request: Request,
    params: Params,
    body: Body,
    set: { status?: number; headers: Record<string, string> },
  ) {
    this.request = request;
    this.params = params;
    this.body = body;
    this.set = set;
  }

  get query(): Query {
    this._query ??= parseRawQueryStrings(this.request.url) as Query;
    return this._query;
  }

  get headers(): Record<string, string | undefined> {
    this._headers ??= parseLowercaseHeaders(this.request.headers);
    return this._headers;
  }

  get cookie(): Record<string, string> {
    this._cookie ??= parseCookieHeader(this.request.headers.get("cookie"));
    return this._cookie;
  }
}

function mergeResponseSetHeaders(
  response: Response,
  setHeaders: Record<string, string>,
): Response {
  const keys = Object.keys(setHeaders);
  if (keys.length === 0) return response;
  try {
    for (const key of keys) {
      const val = setHeaders[key];
      if (val !== undefined && !response.headers.has(key)) {
        response.headers.set(key, val);
      }
    }
    return response;
  } catch {
    const merged = new Headers(response.headers);
    for (const key of keys) {
      const val = setHeaders[key];
      if (val !== undefined && !merged.has(key)) {
        merged.set(key, val);
      }
    }
    return new Response(response.body, {
      status: response.status,
      statusText: response.statusText,
      headers: merged,
    });
  }
}

function withDefaultContentType(
  setHeaders: Record<string, string>,
  defaultContentType: string,
): Record<string, string> {
  for (const key of Object.keys(setHeaders)) {
    if (key.toLowerCase() === "content-type") {
      return setHeaders;
    }
  }
  return { "content-type": defaultContentType, ...setHeaders };
}

export function serializeNativeResponse(
  value: unknown,
  set: { status?: number; headers: Record<string, string> },
  method: string,
): Response {
  if (value instanceof Response) {
    const merged = mergeResponseSetHeaders(value, set.headers);
    if (method === "HEAD" && merged.body !== null) {
      return new Response(null, { status: merged.status, headers: merged.headers });
    }
    return merged;
  }
  const status = set.status ?? 200;
  const hasCustomHeaders = Object.keys(set.headers).length > 0;
  if (status === 204 || status === 205 || status === 304 || value === undefined) {
    return new Response(null, {
      status,
      ...(hasCustomHeaders ? { headers: set.headers } : {}),
    });
  }
  if (typeof value === "string") {
    const headers = hasCustomHeaders
      ? withDefaultContentType(set.headers, "text/plain;charset=utf-8")
      : { "content-type": "text/plain;charset=utf-8" };
    return new Response(method === "HEAD" ? null : value, { status, headers });
  }
  if (
    value instanceof ArrayBuffer
    || ArrayBuffer.isView(value)
    || value instanceof ReadableStream
    || value instanceof Blob
  ) {
    return new Response(method === "HEAD" ? null : (value as BodyInit), {
      status,
      ...(hasCustomHeaders ? { headers: set.headers } : {}),
    });
  }
  if (!hasCustomHeaders && method !== "HEAD") {
    return status === 200 ? Response.json(value) : Response.json(value, { status });
  }
  const body = JSON.stringify(value);
  const headers = hasCustomHeaders
    ? withDefaultContentType(set.headers, "application/json")
    : { "content-type": "application/json" };
  return new Response(method === "HEAD" ? null : body, { status, headers });
}

type BunServeCallable = (options: {
  hostname?: string;
  port: number;
  maxRequestBodySize?: number;
  routes?: Record<string, Record<string, (request: Request) => Response | Promise<Response>>>;
  fetch: (request: Request) => Response | Promise<Response>;
}) => {
  readonly url: URL | string;
  readonly port?: number;
  stop(closeActiveConnections?: boolean): void | Promise<void>;
};

export function resolveBunServeFunction(): BunServeCallable {
  const runtime = (globalThis as unknown as { Bun?: { serve?: BunServeCallable } }).Bun;
  if (!runtime?.serve) {
    throw new Error("SupaCloud Bun native host requires Bun.serve");
  }
  return runtime.serve.bind(runtime);
}

function parseErrorResponse(): Response {
  return Response.json({
    ok: false,
    code: "PARSE_ERROR",
    message: "Request body could not be parsed",
  }, { status: 400 });
}

function payloadTooLargeResponse(): Response {
  return Response.json({
    ok: false,
    code: "PAYLOAD_TOO_LARGE",
    message: "Request body exceeds maximum size",
  }, { status: 413 });
}

async function readBoundedJsonText(
  request: Request,
  maxBytes: number,
): Promise<{ readonly ok: true; readonly text: string } | { readonly ok: false; readonly reason: "too_large" | "error" }> {
  const rawContentLength = request.headers.get("content-length");
  if (rawContentLength !== null) {
    const declared = Number(rawContentLength);
    if (Number.isFinite(declared) && declared > maxBytes) {
      await request.body?.cancel().catch(() => undefined);
      return { ok: false, reason: "too_large" };
    }
  }
  if (!request.body) return { ok: true, text: "" };
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        return { ok: false, reason: "too_large" };
      }
      chunks.push(value);
    }
  } catch {
    return { ok: false, reason: "error" };
  } finally {
    reader.releaseLock();
  }
  if (chunks.length === 0) return { ok: true, text: "" };
  if (chunks.length === 1) {
    return { ok: true, text: new TextDecoder().decode(chunks[0]) };
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { ok: true, text: new TextDecoder().decode(merged) };
}

function validationErrorResponse(): Response {
  return Response.json({
    ok: false,
    code: "VALIDATION_ERROR",
    message: "Request validation failed",
  }, { status: 422 });
}

function responseValidationErrorResponse(): Response {
  return Response.json({
    ok: false,
    code: "RESPONSE_VALIDATION_ERROR",
    message: "Response validation failed",
  }, { status: 500 });
}

function internalErrorResponse(): Response {
  return Response.json({
    ok: false,
    code: "INTERNAL_ERROR",
    message: "Internal Server Error",
  }, { status: 500 });
}

export interface BunNativeRouter {
  readonly name: string | undefined;
  readonly server: BunNativeServer | undefined;
  readonly routes: Readonly<
    Record<string, Readonly<Record<string, (request: Request) => Response | Promise<Response>>>>
  >;
  use(plugin: BunNativeRouter): this;
  get<Path extends string, Body = undefined, Query = Record<string, string>>(
    path: Path,
    handler: BunNativeRouteHandler<ExtractBunNativeRouteParams<Path>, Body, Query>,
    options?: BunNativeRouterRouteOptions<ExtractBunNativeRouteParams<Path>, Body, Query>,
  ): this;
  post<Path extends string, Body = unknown, Query = Record<string, string>>(
    path: Path,
    handler: BunNativeRouteHandler<ExtractBunNativeRouteParams<Path>, Body, Query>,
    options?: BunNativeRouterRouteOptions<ExtractBunNativeRouteParams<Path>, Body, Query>,
  ): this;
  put<Path extends string, Body = unknown, Query = Record<string, string>>(
    path: Path,
    handler: BunNativeRouteHandler<ExtractBunNativeRouteParams<Path>, Body, Query>,
    options?: BunNativeRouterRouteOptions<ExtractBunNativeRouteParams<Path>, Body, Query>,
  ): this;
  patch<Path extends string, Body = unknown, Query = Record<string, string>>(
    path: Path,
    handler: BunNativeRouteHandler<ExtractBunNativeRouteParams<Path>, Body, Query>,
    options?: BunNativeRouterRouteOptions<ExtractBunNativeRouteParams<Path>, Body, Query>,
  ): this;
  delete<Path extends string, Body = unknown, Query = Record<string, string>>(
    path: Path,
    handler: BunNativeRouteHandler<ExtractBunNativeRouteParams<Path>, Body, Query>,
    options?: BunNativeRouterRouteOptions<ExtractBunNativeRouteParams<Path>, Body, Query>,
  ): this;
  head<Path extends string, Query = Record<string, string>>(
    path: Path,
    handler: BunNativeRouteHandler<ExtractBunNativeRouteParams<Path>, undefined, Query>,
    options?: BunNativeRouterRouteOptions<ExtractBunNativeRouteParams<Path>, undefined, Query>,
  ): this;
  options<Path extends string, Query = Record<string, string>>(
    path: Path,
    handler: BunNativeRouteHandler<ExtractBunNativeRouteParams<Path>, undefined, Query>,
    options?: BunNativeRouterRouteOptions<ExtractBunNativeRouteParams<Path>, undefined, Query>,
  ): this;
  all<Path extends string, Body = unknown, Query = Record<string, string>>(
    path: Path,
    handler: BunNativeRouteHandler<ExtractBunNativeRouteParams<Path>, Body, Query>,
    options?: BunNativeRouterRouteOptions<ExtractBunNativeRouteParams<Path>, Body, Query>,
  ): this;
  postTyped<
    Path extends string,
    BodySchema extends TSchema,
    Params = ExtractBunNativeRouteParams<Path>,
  >(
    path: Path,
    options: Omit<BunNativeRouterRouteOptions<Params, Static<BodySchema>>, "body"> & {
      readonly body?: BodySchema;
      readonly validators: CompiledRouteValidators<Params, Static<BodySchema>> & {
        readonly body: TypedValueValidator<Static<BodySchema>> | CompiledValueValidator;
      };
    },
    handler: BunNativeRouteHandler<Params, Static<BodySchema>>,
  ): this;
  readonly __supacloud: { readonly routeAware: true };
  readonly fetch: (request: Request) => Response | Promise<Response>;
  readonly handle: (request: Request) => Promise<Response>;
  readonly start: (options: BunNativeServeOptions) => BunNativeServer;
  readonly listen: (options: BunNativeServeOptions) => this;
  readonly stop: (closeActiveConnections?: boolean) => Promise<void>;
}

const INTERNAL_ROUTES_SYMBOL = Symbol.for("SupaCloud.BunNativeRouter.Routes");

interface CompiledRouterTable {
  readonly bunServeRoutes: Record<string, Record<string, (request: Request) => Response | Promise<Response>>>;
  readonly frozenRoutes: Readonly<
    Record<string, Readonly<Record<string, (request: Request) => Response | Promise<Response>>>>
  >;
  readonly fetchHandler: (request: Request) => Response | Promise<Response>;
}

export function createBunNativeRouter(options: BunNativeRouterOptions = {}): BunNativeRouter {
  const registeredRoutes: InternalRouterRoute[] = [];
  let nextOrder = 0;
  let compiledTable: CompiledRouterTable | undefined;
  let activeServer: BunNativeServer | undefined;
  let maxBodyBytes: number | undefined = options.maxRequestBodySize;

  const invalidateTable = (): void => {
    compiledTable = undefined;
  };

  const addMethodRoute = <Params, Body, Query>(
    method: BunNativeHttpMethod,
    rawPath: string,
    handler: BunNativeRouteHandler<Params, Body, Query>,
    routeOptions?: BunNativeRouterRouteOptions<Params, Body, Query>,
  ): void => {
    const path = normalizeRouterPath(rawPath);
    const parsedPath = parseNativeRouteSegments(path);
    const validateParams = resolveStaticRouteValidator(
      routeOptions?.validators?.params as CompiledValueValidator | undefined,
      routeOptions?.params,
      "params",
    );
    const validateQuery = resolveStaticRouteValidator(
      routeOptions?.validators?.query as CompiledValueValidator | undefined,
      routeOptions?.query,
      "query",
    );
    const validateHeaders = resolveStaticRouteValidator(
      routeOptions?.validators?.headers,
      routeOptions?.headers,
      "headers",
    );
    const validateCookie = resolveStaticRouteValidator(
      routeOptions?.validators?.cookie,
      routeOptions?.cookie,
      "cookie",
    );
    const validateBody = resolveStaticRouteValidator(
      routeOptions?.validators?.body as CompiledValueValidator | undefined,
      routeOptions?.body,
      "body",
    );
    const validateResponse = resolveStaticRouteValidator(
      routeOptions?.validators?.response,
      routeOptions?.response,
      "response",
    );

    const parseJsonBody =
      routeOptions?.parse === "json"
      || (routeOptions?.parse !== "none"
        && method !== "GET"
        && method !== "HEAD"
        && method !== "OPTIONS"
        && (validateBody !== undefined || routeOptions?.body !== undefined));

    const beforeHandle = routeOptions?.beforeHandle;
    const isZeroContextFastPath =
      handler.length === 0
      && beforeHandle === undefined
      && validateParams === undefined
      && validateQuery === undefined
      && validateHeaders === undefined
      && validateCookie === undefined
      && !parseJsonBody;

    const finishOutput = (
      output: unknown,
      set: { status?: number; headers: Record<string, string> },
      requestMethod: string,
    ): Response => {
      if (validateResponse && !(output instanceof Response) && !validateResponse(output)) {
        return responseValidationErrorResponse();
      }
      return serializeNativeResponse(output, set, requestMethod);
    };

    if (isZeroContextFastPath) {
      const zeroArgFn = handler as unknown as () => unknown | Promise<unknown>;
      const executeZeroArg = (request: Request): Response | Promise<Response> => {
        try {
          const result = zeroArgFn();
          if (isPromiseLike(result)) {
            return result.then(
              (resolved) => finishOutput(resolved, EMPTY_SET, request.method),
              () => internalErrorResponse(),
            );
          }
          return finishOutput(result, EMPTY_SET, request.method);
        } catch {
          return internalErrorResponse();
        }
      };

      registeredRoutes.push({
        method,
        path,
        order: nextOrder++,
        isBunServeNativePath: parsedPath.isBunServeNativePath,
        segments: parsedPath.segments,
        execute: executeZeroArg,
      });
      invalidateTable();
      return;
    }

    const invokeHandlerWithCtx = (
      ctx: LazyNativeRouterContext<Params, Body, Query>,
    ): Response | Promise<Response> => {
      try {
        const result = handler(ctx);
        if (isPromiseLike(result)) {
          return result.then(
            (resolved) => finishOutput(resolved, ctx.set, ctx.request.method),
            () => internalErrorResponse(),
          );
        }
        return finishOutput(result, ctx.set, ctx.request.method);
      } catch {
        return internalErrorResponse();
      }
    };

    const continueAfterBeforeHandle = (
      ctx: LazyNativeRouterContext<Params, Body, Query>,
    ): Response | Promise<Response> => {
      if (validateParams && !validateParams(ctx.params)) return validationErrorResponse();
      if (validateQuery && !validateQuery(ctx.query)) return validationErrorResponse();
      if (validateHeaders && !validateHeaders(ctx.headers)) return validationErrorResponse();
      if (validateCookie && !validateCookie(ctx.cookie)) return validationErrorResponse();

      if (!parseJsonBody) {
        return invokeHandlerWithCtx(ctx);
      }

      const applyRawBodyText = (rawText: string): Response | Promise<Response> => {
        let parsedBody: unknown;
        if (rawText.length === 0) {
          if (validateBody !== undefined) return parseErrorResponse();
          parsedBody = undefined;
        } else {
          try {
            parsedBody = JSON.parse(rawText);
          } catch {
            return parseErrorResponse();
          }
        }
        if (validateBody && !validateBody(parsedBody)) {
          return validationErrorResponse();
        }
        ctx.body = parsedBody as Body;
        return invokeHandlerWithCtx(ctx);
      };

      if (maxBodyBytes !== undefined) {
        return readBoundedJsonText(ctx.request, maxBodyBytes).then(
          (outcome) => {
            if (!outcome.ok) {
              return outcome.reason === "too_large" ? payloadTooLargeResponse() : parseErrorResponse();
            }
            return applyRawBodyText(outcome.text);
          },
          () => parseErrorResponse(),
        );
      }

      return ctx.request.text().then(applyRawBodyText, () => parseErrorResponse());
    };

    const execute = (
      request: Request,
      preExtractedParams: Readonly<Record<string, string>> = EMPTY_PARAMS,
    ): Response | Promise<Response> => {
      const set: { status?: number; headers: Record<string, string> } = { headers: {} };
      const ctx = new LazyNativeRouterContext<Params, Body, Query>(
        request,
        preExtractedParams as Params,
        undefined as Body,
        set,
      );

      if (beforeHandle) {
        try {
          const gate = beforeHandle(
            ctx as unknown as BunNativeRouterContext<Params, undefined, Query>,
          );
          if (isPromiseLike(gate)) {
            return gate.then(
              (earlyResponse) =>
                earlyResponse
                  ? serializeNativeResponse(earlyResponse, set, request.method)
                  : continueAfterBeforeHandle(ctx),
              () => internalErrorResponse(),
            );
          }
          if (gate !== undefined) {
            return serializeNativeResponse(gate, set, request.method);
          }
        } catch {
          return internalErrorResponse();
        }
      }

      return continueAfterBeforeHandle(ctx);
    };

    registeredRoutes.push({
      method,
      path,
      order: nextOrder++,
      isBunServeNativePath: parsedPath.isBunServeNativePath,
      segments: parsedPath.segments,
      execute,
    });
    invalidateTable();
  };

  const ensureCompiledTable = (): CompiledRouterTable => {
    if (compiledTable) return compiledTable;

    const exactRoutesByMethod = new Map<string, Map<string, InternalRouterRoute>>();
    const patternRoutesByMethod = new Map<string, InternalRouterRoute[]>();
    const bunServeRoutes: Record<string, Record<string, (request: Request) => Response | Promise<Response>>> = {};

    for (const entry of registeredRoutes) {
      const hasDynamicSegments = entry.segments.some((seg) => seg.kind !== "static");
      if (!hasDynamicSegments) {
        const methodMap = exactRoutesByMethod.get(entry.method) ?? new Map<string, InternalRouterRoute>();
        methodMap.set(entry.path, entry);
        exactRoutesByMethod.set(entry.method, methodMap);
      } else {
        const list = patternRoutesByMethod.get(entry.method) ?? [];
        list.push(entry);
        patternRoutesByMethod.set(entry.method, list);
      }

      if (entry.isBunServeNativePath) {
        const pathHandlers = bunServeRoutes[entry.path] ?? {};
        pathHandlers[entry.method] = hasDynamicSegments
          ? (request: Request) => entry.execute(request, readBunServeNativeParams(request) ?? EMPTY_PARAMS)
          : (request: Request) => entry.execute(request, EMPTY_PARAMS);
        bunServeRoutes[entry.path] = pathHandlers;
      }
    }

    for (const list of patternRoutesByMethod.values()) {
      list.sort(comparePatternRouteSpecificity);
    }

    const matchRoute = (
      method: string,
      pathname: string,
    ): { readonly route: InternalRouterRoute; readonly params: Readonly<Record<string, string>> } | undefined => {
      const exact = exactRoutesByMethod.get(method)?.get(pathname);
      if (exact) return { route: exact, params: EMPTY_PARAMS };
      const candidates = patternRoutesByMethod.get(method);
      if (!candidates || candidates.length === 0) return undefined;
      const parts = pathname === "/" ? [] : pathname.split("/").filter((part) => part.length > 0);
      for (const candidate of candidates) {
        const matchedParams = matchNativeRouteSegments(candidate.segments, parts);
        if (matchedParams !== undefined) {
          return { route: candidate, params: matchedParams };
        }
      }
      return undefined;
    };

    const collectAllowedRouterMethods = (pathname: string): string[] => {
      const allowed = new Set<string>();
      for (const [candidateMethod, methodMap] of exactRoutesByMethod.entries()) {
        if (methodMap.has(pathname)) {
          allowed.add(candidateMethod);
        }
      }
      let parts: string[] | undefined;
      for (const [candidateMethod, candidates] of patternRoutesByMethod.entries()) {
        if (allowed.has(candidateMethod) || candidates.length === 0) continue;
        parts ??= pathname === "/" ? [] : pathname.split("/").filter((part) => part.length > 0);
        for (const candidate of candidates) {
          if (candidate.segments.at(-1)?.kind === "wildcard") continue;
          if (matchNativeRouteSegments(candidate.segments, parts) !== undefined) {
            allowed.add(candidateMethod);
            break;
          }
        }
      }
      if (allowed.has("GET") && !allowed.has("HEAD")) {
        allowed.add("HEAD");
      }
      return [...allowed].sort();
    };

    const fetchHandler = (request: Request): Response | Promise<Response> => {
      const pathname = extractRequestPathname(request.url);
      const matched = matchRoute(request.method, pathname)
        ?? (request.method === "HEAD" ? matchRoute("GET", pathname) : undefined);
      if (!matched) {
        const allowedMethods = collectAllowedRouterMethods(pathname);
        if (allowedMethods.length > 0) {
          return Response.json({
            ok: false,
            code: "METHOD_NOT_ALLOWED",
            message: "Method not allowed",
          }, {
            status: 405,
            headers: {
              allow: allowedMethods.join(", "),
            },
          });
        }
        return Response.json({
          ok: false,
          code: "NOT_FOUND",
          message: "Route not found",
        }, { status: 404 });
      }
      return matched.route.execute(request, matched.params);
    };

    const frozenRoutes: Record<
      string,
      Readonly<Record<string, (request: Request) => Response | Promise<Response>>>
    > = {};
    const bunServeDispatchTable: Record<
      string,
      Record<string, (request: Request) => Response | Promise<Response>>
    > = {};
    for (const [routePath, handlers] of Object.entries(bunServeRoutes)) {
      const publicHandlers = handlers["GET"] !== undefined && handlers["HEAD"] === undefined
        ? { ...handlers, HEAD: handlers["GET"] }
        : { ...handlers };
      frozenRoutes[routePath] = Object.freeze(publicHandlers);
      const withFallback: Record<string, (request: Request) => Response | Promise<Response>> = {
        ...publicHandlers,
      };
      for (const method of BUN_NATIVE_HTTP_METHODS) {
        withFallback[method] ??= fetchHandler;
      }
      bunServeDispatchTable[routePath] = withFallback;
    }

    compiledTable = {
      bunServeRoutes: bunServeDispatchTable,
      frozenRoutes: Object.freeze(frozenRoutes),
      fetchHandler,
    };
    return compiledTable;
  };

  const router: BunNativeRouter & { [INTERNAL_ROUTES_SYMBOL]: readonly InternalRouterRoute[] } = {
    __supacloud: Object.freeze({ routeAware: true as const }),
    name: options.name,
    [INTERNAL_ROUTES_SYMBOL]: registeredRoutes,
    get server() {
      return activeServer;
    },
    get routes() {
      return ensureCompiledTable().frozenRoutes;
    },
    use(plugin: BunNativeRouter) {
      const candidate = plugin as unknown as {
        [INTERNAL_ROUTES_SYMBOL]?: readonly InternalRouterRoute[];
      };
      for (const inherited of candidate[INTERNAL_ROUTES_SYMBOL] ?? []) {
        registeredRoutes.push({
          ...inherited,
          order: nextOrder++,
        });
      }
      invalidateTable();
      return this;
    },
    get(path, handler, routeOptions) {
      addMethodRoute("GET", path, handler, routeOptions);
      return this;
    },
    post(path, handler, routeOptions) {
      addMethodRoute("POST", path, handler, routeOptions);
      return this;
    },
    put(path, handler, routeOptions) {
      addMethodRoute("PUT", path, handler, routeOptions);
      return this;
    },
    patch(path, handler, routeOptions) {
      addMethodRoute("PATCH", path, handler, routeOptions);
      return this;
    },
    delete(path, handler, routeOptions) {
      addMethodRoute("DELETE", path, handler, routeOptions);
      return this;
    },
    head(path, handler, routeOptions) {
      addMethodRoute("HEAD", path, handler, routeOptions);
      return this;
    },
    options(path, handler, routeOptions) {
      addMethodRoute("OPTIONS", path, handler, routeOptions);
      return this;
    },
    all(path, handler, routeOptions) {
      for (const method of BUN_NATIVE_HTTP_METHODS) {
        addMethodRoute(method, path, handler, routeOptions);
      }
      return this;
    },
    postTyped(path, routeOptions, handler) {
      addMethodRoute("POST", path, handler, routeOptions);
      return this;
    },
    fetch: (request: Request) => ensureCompiledTable().fetchHandler(request),
    handle: (request: Request) => Promise.resolve(ensureCompiledTable().fetchHandler(request)),
    start: ({ hostname = "127.0.0.1", port, maxRequestBodySize }: BunNativeServeOptions) => {
      if (options.maxRequestBodySize === undefined && maxRequestBodySize !== undefined) {
        maxBodyBytes = maxRequestBodySize;
      }
      const table = ensureCompiledTable();
      const server = resolveBunServeFunction()({
        hostname,
        port,
        ...(maxRequestBodySize === undefined ? {} : { maxRequestBodySize }),
        routes: table.bunServeRoutes,
        fetch: table.fetchHandler,
      });
      let stopPromise: Promise<void> | undefined;
      return {
        url: String(server.url),
        port: typeof server.port === "number" ? server.port : port,
        stop: (closeActiveConnections = true) => {
          stopPromise ??= Promise.resolve(server.stop(closeActiveConnections)).then(() => undefined);
          return stopPromise;
        },
      };
    },
    listen(serveOptions: BunNativeServeOptions) {
      activeServer = router.start(serveOptions);
      return this;
    },
    async stop(closeActiveConnections = true) {
      const current = activeServer;
      activeServer = undefined;
      if (current) {
        await current.stop(closeActiveConnections);
      }
    },
  };

  return router;
}

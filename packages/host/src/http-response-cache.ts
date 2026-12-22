import type { SupAuthRequestContext } from "./identity.js";
import type { HttpPolicyFor, HttpPolicyMinimalHttpContext, HttpPolicyResponseContextFor } from "./http-policy.js";
import type { HttpCacheStore } from "./http-policy-stores.js";
import { ApplicationError } from "./runtime-core.js";
import { policyKey, principalKey } from "./http-policy-suite.js";

interface CachePolicyOptions {
  store: HttpCacheStore;
  requireAccess(request: Request): SupAuthRequestContext;
  ttlMs: number;
  maxBodyBytes: number;
  route: string;
  namespace: string;
  onWriteError(): void;
}

// Correlation headers are rewritten per request and must not vary the cache key
// or prevent storing a response. They are not replayed from the cached entry.
const PER_REQUEST_HEADERS = new Set(["x-request-id", "traceparent", "tracestate"]);
const STORABLE_RESPONSE_HEADERS = new Set([
  "content-type", "x-request-id", "traceparent", "tracestate", "ratelimit-limit", "ratelimit-remaining",
]);

function mayStore({ http, response }: HttpPolicyResponseContextFor<HttpPolicyMinimalHttpContext>): boolean {
  if (response === null || typeof response !== "object" || response instanceof Response
    || (!Array.isArray(response) && Object.getPrototypeOf(response) !== Object.prototype)) return false;
  if (http.set.status !== undefined && http.set.status !== 200 && http.set.status !== "OK") return false;
  if (http.set.cookie && Object.keys(http.set.cookie).length) return false;
  const headers = new Headers(http.set.headers as HeadersInit);
  for (const name of headers.keys()) {
    if (!STORABLE_RESPONSE_HEADERS.has(name)) return false;
  }
  return !headers.has("content-type") || headers.get("content-type")!.split(";")[0]!.trim() === "application/json";
}

async function boundedBody(response: Response, maxBytes: number): Promise<string | undefined> {
  const reader = response.body?.getReader();
  if (!reader) return;
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const next = await reader.read();
      if (next.done) break;
      size += next.value.byteLength;
      if (size > maxBytes) {
        void reader.cancel().catch(() => {});
        return;
      }
      chunks.push(next.value);
    }
  } finally { reader.releaseLock(); }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
  return new TextDecoder().decode(bytes);
}

export function createCachePolicy(options: CachePolicyOptions): HttpPolicyFor<HttpPolicyMinimalHttpContext> {
  const misses = new WeakMap<Request, { key: string; generation: string }>();
  const snapshots = new WeakMap<Request, { response: Response; body: Promise<string | undefined> }>();
  const policy: HttpPolicyFor<HttpPolicyMinimalHttpContext> = async ({ http }) => {
    const context = options.requireAccess(http.request);
    if (http.request.headers.has("range") || http.request.headers.has("if-none-match")
      || http.request.headers.has("if-modified-since")
      || /(?:no-cache|no-store|max-age\s*=\s*0)/i.test(http.request.headers.get("cache-control") ?? "")) return;
    const headers = [...http.request.headers].filter(([name]) => !PER_REQUEST_HEADERS.has(name)).sort(([a], [b]) => a.localeCompare(b));
    const key = await policyKey(["cache", options.namespace, options.route, ...principalKey(context),
      [...context.access.permissions].sort(), http.request.url, headers]);
    let entry, generation: string;
    try {
      generation = await options.store.generation();
      if (typeof generation !== "string" || !generation.length || generation.length > 128) throw new Error("Invalid cache generation");
      entry = await options.store.get(key, generation);
    }
    catch { throw new ApplicationError("Cache service unavailable", { status: 503, code: "HTTP_CACHE_UNAVAILABLE" }); }
    if (entry && entry.expiresAt > Date.now()) {
      if (typeof entry.body !== "string" || entry.contentType !== "application/json"
        || new TextEncoder().encode(entry.body).byteLength > options.maxBodyBytes) {
        throw new ApplicationError("Cache service unavailable", { status: 503, code: "HTTP_CACHE_UNAVAILABLE" });
      }
      return new Response(entry.body, {
        headers: { "content-type": "application/json", "cache-control": "private, no-store" },
      });
    }
    misses.set(http.request, { key, generation });
  };
  policy.terminal = true;
  policy.mapResponse = async (context) => {
    if (!misses.has(context.http.request) || !mayStore(context)) return;
    const value = context.encodeResponse ? await context.encodeResponse(context.response) : context.response;
    let response: Response;
    if (value instanceof Response) {
      const setHeaders = context.http.set.headers;
      const missingEntries = Object.entries(setHeaders).filter(
        ([key, val]) => val !== undefined && !value.headers.has(key),
      );
      if (missingEntries.length === 0) {
        response = value;
      } else {
        try {
          for (const [key, val] of missingEntries) {
            value.headers.set(key, String(val));
          }
          response = value;
        } catch {
          const headers = new Headers(value.headers);
          for (const [key, val] of missingEntries) {
            headers.set(key, String(val));
          }
          response = new Response(value.body, {
            status: value.status,
            statusText: value.statusText,
            headers,
          });
        }
      }
    } else {
      const serialized = JSON.stringify(value);
      if (serialized === undefined) throw new Error("HTTP response mapping did not produce JSON");
      const headers = new Headers(context.http.set.headers as HeadersInit);
      if (!headers.has("content-type")) headers.set("content-type", "application/json");
      response = new Response(context.http.request.method === "HEAD" ? null : serialized, {
        status: 200,
        headers,
      });
    }
    const body = boundedBody(response.clone(), options.maxBodyBytes).catch(() => {
      try { options.onWriteError(); } catch {}
      return undefined;
    });
    snapshots.set(context.http.request, { response, body });
    return response;
  };
  policy.afterResponse = async (context) => {
    const miss = misses.get(context.http.request);
    const snapshot = snapshots.get(context.http.request);
    misses.delete(context.http.request);
    snapshots.delete(context.http.request);
    if (!miss || !snapshot || context.response !== snapshot.response || snapshot.response.status !== 200) return;
    const headers = snapshot.response.headers;
    if ([...headers.keys()].some((name) => !STORABLE_RESPONSE_HEADERS.has(name))) return;
    try {
      const body = await snapshot.body;
      if (body === undefined) return;
      await options.store.set(miss.key, { body, contentType: "application/json", expiresAt: Date.now() + options.ttlMs }, miss.generation);
    } catch {
      try { options.onWriteError(); } catch {}
    }
  };
  return policy;
}

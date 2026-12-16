import type { FrontendCacheRule } from "../types/frontend";

export const MAX_FRONTEND_RESPONSE_HEADERS = 32;
export const MAX_FRONTEND_RESPONSE_HEADER_VALUE_LENGTH = 4096;
export const MAX_FRONTEND_CACHE_RULES = 32;
export const MAX_FRONTEND_CACHE_RULE_PATH_LENGTH = 256;
export const MAX_FRONTEND_CACHE_CONTROL_LENGTH = 256;

const HEADER_NAME = /^[A-Za-z0-9!#$%&'*+\-.^_`|~]{1,128}$/;
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;
const CACHE_RULE_PATH = /^\/[A-Za-z0-9._~/-]*\*?$/;

function ownEntries(value: unknown, message: string): Array<[string, unknown]> {
  if (!value || typeof value !== "object" || Array.isArray(value)
    || (Object.getPrototypeOf(value) !== Object.prototype && Object.getPrototypeOf(value) !== null)) {
    throw new Error(message);
  }
  const entries: Array<[string, unknown]> = [];
  for (const key of Reflect.ownKeys(value)) {
    const property = Object.getOwnPropertyDescriptor(value, key);
    if (typeof key !== "string" || !property || !("value" in property) || !property.enumerable) {
      throw new Error(message);
    }
    entries.push([key, property.value]);
  }
  return entries;
}

/**
 * Normalize the optional per-site response headers for a static frontend
 * deployment. Values are emitted as Caddy `headers` response `set` entries,
 * so names and values must never be able to break out of the route document.
 */
export function normalizeFrontendResponseHeaders(value: unknown): Record<string, string> | undefined {
  if (value === undefined) return undefined;
  const entries = ownEntries(value, "Invalid frontend response headers");
  if (entries.length > MAX_FRONTEND_RESPONSE_HEADERS) {
    throw new Error(`Frontend response header count exceeds ${MAX_FRONTEND_RESPONSE_HEADERS}`);
  }
  const normalized: Array<[string, string]> = [];
  const seen = new Set<string>();
  for (const [name, raw] of entries) {
    if (!HEADER_NAME.test(name)) throw new Error("Invalid frontend response header name");
    const key = name.toLowerCase();
    if (seen.has(key)) throw new Error(`Duplicate frontend response header: ${name}`);
    seen.add(key);
    if (typeof raw !== "string" || CONTROL_CHARS.test(raw)
      || raw.length > MAX_FRONTEND_RESPONSE_HEADER_VALUE_LENGTH) {
      throw new Error(`Invalid frontend response header value: ${name}`);
    }
    normalized.push([name, raw]);
  }
  return Object.fromEntries(normalized);
}

/**
 * Normalize optional per-path Cache-Control overrides for a static frontend
 * deployment. A rule path is an exact path (`/config.json`) or a prefix
 * matcher (`/assets/*`); rules are matched in declaration order.
 */
export function normalizeFrontendCacheRules(value: unknown): FrontendCacheRule[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) throw new Error("Invalid frontend cache rules");
  if (value.length > MAX_FRONTEND_CACHE_RULES) {
    throw new Error(`Frontend cache rule count exceeds ${MAX_FRONTEND_CACHE_RULES}`);
  }
  const normalized: FrontendCacheRule[] = [];
  for (const item of value) {
    const entries = ownEntries(item, "Invalid frontend cache rule");
    const allowedKeys = ["path", "cache_control"];
    if (entries.length !== allowedKeys.length
      || entries.some(([key]) => !allowedKeys.includes(key))) {
      throw new Error("Invalid frontend cache rule");
    }
    const path = entries.find(([key]) => key === "path")![1];
    const cacheControl = entries.find(([key]) => key === "cache_control")![1];
    if (typeof path !== "string" || path.length > MAX_FRONTEND_CACHE_RULE_PATH_LENGTH
      || !CACHE_RULE_PATH.test(path)) {
      throw new Error("Invalid frontend cache rule path");
    }
    if (typeof cacheControl !== "string" || cacheControl.length === 0
      || cacheControl.length > MAX_FRONTEND_CACHE_CONTROL_LENGTH
      || CONTROL_CHARS.test(cacheControl)) {
      throw new Error("Invalid frontend cache rule Cache-Control value");
    }
    normalized.push({ path, cache_control: cacheControl });
  }
  return normalized;
}

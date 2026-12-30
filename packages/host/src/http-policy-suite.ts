import {
  ApplicationError,
  createAnonymousSupaCloudRequestContext,
  type SupaCloudRequestContext,
} from "./runtime-core.js";
import {
  createSupAuthRequestContext,
  type SupAuthContextOptions,
  type SupAuthRequestContext,
} from "./identity.js";
import type {
  HttpPolicyContextFor,
  HttpPolicyFor,
  HttpPolicyMinimalHttpContext,
  HttpPolicyRegistryFor,
  HttpPolicyRouteRef,
} from "./http-policy.js";
import { HttpPolicyConfigurationError } from "./http-policy.js";
import type {
  HttpCacheStore,
  HttpPenaltyLockoutStatus,
  HttpPenaltyLockoutStore,
  HttpRateLimitStore,
} from "./http-policy-stores.js";
import { createCachePolicy } from "./http-response-cache.js";

export type PenaltyLockoutScopeMode = "principal" | "ip" | "principal-or-ip";

export interface PenaltyLockoutPolicyOptions {
  maxFailures: number;
  windowMs: number;
  lockoutMs: number;
  failStatuses?: readonly number[];
  resetStatuses?: readonly number[];
  scope?: PenaltyLockoutScopeMode;
  scopeParams?: readonly string[];
  scopeQuery?: readonly string[];
  scopeHeaders?: readonly string[];
  trustedIpHeaders?: readonly string[];
  code?: string;
}

export interface StandalonePenaltyLockoutPolicyOptions<
  HttpCtx extends HttpPolicyMinimalHttpContext = HttpPolicyMinimalHttpContext,
> extends PenaltyLockoutPolicyOptions {
  store: HttpPenaltyLockoutStore;
  routeKey?: string;
  requirePrincipal?: (request: Request) => SupAuthRequestContext;
  findPrincipal?: (request: Request) => SupAuthRequestContext | undefined;
  resolveScope?: (context: HttpPolicyContextFor<HttpCtx>) => unknown;
  onStoreError?: () => void;
}

export type BuiltinHttpPolicyDeclaration =
  | { name: "authenticated"; options?: never }
  | { name: "tenant"; options: { param: string } }
  | { name: "permission"; options: { allOf: readonly string[] } }
  | { name: "rateLimit"; options: { limit: number; windowMs: number } }
  | { name: "penaltyLockout"; options: PenaltyLockoutPolicyOptions }
  | { name: "cache"; options: { ttlMs: number; maxBodyBytes?: number } }
  | { name: "bodyLimit"; options: BodyLimitPolicyOptions };

export interface BodyLimitPolicyOptions {
  maxBytes: number;
  code?: string;
}

export interface HttpPolicySuiteOptions {
  auth: SupAuthContextOptions;
  rateLimitStore?: HttpRateLimitStore;
  penaltyLockoutStore?: HttpPenaltyLockoutStore;
  cacheStore?: HttpCacheStore;
  /** Required for cache policies. Change for each representation/deployment version. */
  cacheNamespace?: string;
  /** Sanitized operational notification; no exception, key, user or payload. */
  onCacheWriteError?: () => void;
  /** Sanitized operational notification for post-response penalty store write errors. */
  onPenaltyStoreError?: () => void;
}

export function policyOptions(
  value: unknown,
  allowed: readonly string[],
): Record<string, unknown> {
  if (
    !value ||
    typeof value !== "object" ||
    Array.isArray(value) ||
    Object.keys(value).some((key) => !allowed.includes(key))
  ) {
    throw new HttpPolicyConfigurationError(
      "Invalid built-in HTTP policy options",
    );
  }
  return value as Record<string, unknown>;
}

export function positiveInteger(value: unknown, max: number): number {
  if (
    typeof value !== "number" ||
    !Number.isSafeInteger(value) ||
    value <= 0 ||
    value > max
  ) {
    throw new HttpPolicyConfigurationError(
      "HTTP policy numeric option is out of range",
    );
  }
  return value;
}

export async function policyKey(parts: unknown[]): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(JSON.stringify(parts)),
  );
  return Array.from(new Uint8Array(digest), (value) =>
    value.toString(16).padStart(2, "0"),
  ).join("");
}

export function principalKey(context: SupAuthRequestContext): unknown[] {
  return [
    context.identity.issuer,
    context.identity.clientId,
    context.identity.subject,
    context.access.projectId,
    context.access.tenantId,
  ];
}

const IDENTIFIER_LIST_ITEM_RE = /^[A-Za-z_][A-Za-z0-9_.-]{0,63}$/;
const HEADER_NAME_RE = /^[A-Za-z0-9-]{1,64}$/;

function validateStringList(
  raw: unknown,
  pattern: RegExp,
  label: string,
  lowercase = false,
): readonly string[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) {
    throw new HttpPolicyConfigurationError(
      `${label} must be an array of strings`,
    );
  }
  const normalized: string[] = [];
  for (const entry of raw) {
    if (typeof entry !== "string" || !pattern.test(entry)) {
      throw new HttpPolicyConfigurationError(`Invalid ${label} entry`);
    }
    normalized.push(lowercase ? entry.toLowerCase() : entry);
  }
  return Object.freeze([...new Set(normalized)]);
}

function validateStatusList(
  raw: unknown,
  fallback: readonly number[],
  min: number,
  max: number,
  allowEmpty: boolean,
  label: string,
): ReadonlySet<number> {
  if (raw === undefined) return new Set(fallback);
  if (!Array.isArray(raw) || (!allowEmpty && raw.length === 0)) {
    throw new HttpPolicyConfigurationError(
      `${label} must be a${allowEmpty ? "" : " non-empty"} status array`,
    );
  }
  const set = new Set<number>();
  for (const status of raw) {
    if (
      typeof status !== "number" ||
      !Number.isSafeInteger(status) ||
      status < min ||
      status > max
    ) {
      throw new HttpPolicyConfigurationError(
        `${label} contains an out-of-range HTTP status code`,
      );
    }
    set.add(status);
  }
  return set;
}

function extractClientIp(
  request: Request,
  trustedIpHeaders: readonly string[],
): string {
  for (const headerName of trustedIpHeaders) {
    const raw = request.headers.get(headerName);
    if (!raw) continue;
    const firstHop = raw.split(",")[0]?.trim();
    if (
      firstHop &&
      firstHop.length <= 128 &&
      !/[\u0000-\u001f\u007f]/u.test(firstHop)
    ) {
      return firstHop;
    }
  }
  return "anonymous";
}

function isValidPenaltyStatus(
  status: HttpPenaltyLockoutStatus | undefined,
  maxFailures: number,
): status is HttpPenaltyLockoutStatus {
  return Boolean(
    status &&
    typeof status.locked === "boolean" &&
    Number.isSafeInteger(status.failures) &&
    status.failures >= 0 &&
    Number.isSafeInteger(status.remainingAttempts) &&
    status.remainingAttempts >= 0 &&
    status.remainingAttempts <= maxFailures &&
    Number.isSafeInteger(status.retryAfterSeconds) &&
    status.retryAfterSeconds >= 0 &&
    Number.isFinite(status.lockedUntil),
  );
}

/**
 * Outcome-aware brute-force / enumeration penalty lockout policy.
 *
 * Pre-request check blocks actively locked scopes with HTTP 429 + `Retry-After` without
 * invoking downstream route/command handlers. `afterResponse` observes actual downstream
 * outcomes (e.g. consecutive 401/403 failures vs. 200 resets) and updates the penalty store.
 */
export function createPenaltyLockoutPolicy<
  HttpCtx extends HttpPolicyMinimalHttpContext = HttpPolicyMinimalHttpContext,
>(
  value: StandalonePenaltyLockoutPolicyOptions<HttpCtx> | unknown,
  route?: Readonly<Pick<HttpPolicyRouteRef, "method" | "path" | "command">>,
): HttpPolicyFor<HttpCtx> {
  const config = policyOptions(value, [
    "store",
    "routeKey",
    "maxFailures",
    "windowMs",
    "lockoutMs",
    "failStatuses",
    "resetStatuses",
    "scope",
    "scopeParams",
    "scopeQuery",
    "scopeHeaders",
    "trustedIpHeaders",
    "code",
    "requirePrincipal",
    "findPrincipal",
    "resolveScope",
    "onStoreError",
  ]);
  const rawStore = config["store"];
  if (
    !rawStore ||
    typeof rawStore !== "object" ||
    typeof (rawStore as HttpPenaltyLockoutStore).check !== "function" ||
    typeof (rawStore as HttpPenaltyLockoutStore).recordFailure !== "function" ||
    typeof (rawStore as HttpPenaltyLockoutStore).recordSuccess !== "function"
  ) {
    throw new HttpPolicyConfigurationError(
      "penaltyLockout requires a valid HttpPenaltyLockoutStore",
    );
  }
  const store = rawStore as HttpPenaltyLockoutStore;
  const maxFailures = positiveInteger(config["maxFailures"], 1_000_000);
  const windowMs = positiveInteger(config["windowMs"], 86_400_000);
  const lockoutMs = positiveInteger(config["lockoutMs"], 86_400_000);
  const failStatuses = validateStatusList(
    config["failStatuses"],
    [401, 403],
    400,
    599,
    false,
    "failStatuses",
  );
  const resetStatuses = validateStatusList(
    config["resetStatuses"],
    [200, 201, 204],
    200,
    399,
    true,
    "resetStatuses",
  );
  for (const status of failStatuses) {
    if (resetStatuses.has(status)) {
      throw new HttpPolicyConfigurationError(
        "penaltyLockout failStatuses and resetStatuses must be disjoint",
      );
    }
  }
  const scopeMode = (config["scope"] ??
    "principal-or-ip") as PenaltyLockoutScopeMode;
  if (
    scopeMode !== "principal" &&
    scopeMode !== "ip" &&
    scopeMode !== "principal-or-ip"
  ) {
    throw new HttpPolicyConfigurationError(
      "penaltyLockout scope must be principal, ip, or principal-or-ip",
    );
  }
  const scopeParams = validateStringList(
    config["scopeParams"],
    IDENTIFIER_LIST_ITEM_RE,
    "scopeParams",
  );
  const scopeQuery = validateStringList(
    config["scopeQuery"],
    IDENTIFIER_LIST_ITEM_RE,
    "scopeQuery",
  );
  const scopeHeaders = validateStringList(
    config["scopeHeaders"],
    HEADER_NAME_RE,
    "scopeHeaders",
    true,
  );
  const trustedIpHeaders =
    config["trustedIpHeaders"] === undefined
      ? (["x-real-ip", "x-forwarded-for"] as const)
      : validateStringList(
          config["trustedIpHeaders"],
          HEADER_NAME_RE,
          "trustedIpHeaders",
          true,
        );
  const code =
    config["code"] === undefined ? "PENALTY_LOCKOUT_ACTIVE" : config["code"];
  if (typeof code !== "string" || !/^[A-Z][A-Z0-9_]{1,63}$/.test(code)) {
    throw new HttpPolicyConfigurationError(
      "penaltyLockout code must be an uppercase error code",
    );
  }
  const routeKey =
    typeof config["routeKey"] === "string" &&
    config["routeKey"].trim().length > 0
      ? config["routeKey"].trim()
      : route
        ? `${route.method} ${route.path}`
        : "standalone";
  const requirePrincipal = config["requirePrincipal"] as
    ((request: Request) => SupAuthRequestContext) | undefined;
  const findPrincipal = config["findPrincipal"] as
    ((request: Request) => SupAuthRequestContext | undefined) | undefined;
  const resolveScope = config["resolveScope"] as
    ((ctx: HttpPolicyContextFor<HttpCtx>) => unknown) | undefined;
  const onStoreError = config["onStoreError"] as (() => void) | undefined;

  if (scopeMode === "principal" && typeof requirePrincipal !== "function") {
    throw new HttpPolicyConfigurationError(
      "penaltyLockout principal scope requires an auth verifier",
    );
  }
  if (resolveScope !== undefined && typeof resolveScope !== "function") {
    throw new HttpPolicyConfigurationError(
      "penaltyLockout resolveScope must be a function",
    );
  }

  const evaluatedKeys = new WeakMap<Request, string>();

  const policy: HttpPolicyFor<HttpCtx> = async (context) => {
    const { http } = context;
    let actorPart: unknown;
    if (scopeMode === "principal") {
      actorPart = [
        "principal",
        ...principalKey(requirePrincipal!(http.request)),
      ];
    } else if (scopeMode === "ip") {
      actorPart = ["ip", extractClientIp(http.request, trustedIpHeaders)];
    } else {
      const principal = findPrincipal?.(http.request);
      actorPart = principal
        ? ["principal", ...principalKey(principal)]
        : ["ip", extractClientIp(http.request, trustedIpHeaders)];
    }

    const paramParts = scopeParams.map((name) => [
      name,
      String(http.params?.[name] ?? ""),
    ]);
    const queryParts = scopeQuery.map((name) => [
      name,
      String(http.query?.[name] ?? ""),
    ]);
    const headerParts = scopeHeaders.map((name) => [
      name,
      http.request.headers.get(name) ?? "",
    ]);
    const customPart = resolveScope ? resolveScope(context) : null;
    const key = await policyKey([
      "penalty",
      routeKey,
      actorPart,
      paramParts,
      queryParts,
      headerParts,
      customPart,
      maxFailures,
      windowMs,
      lockoutMs,
    ]);

    let current: HttpPenaltyLockoutStatus;
    try {
      current = await store.check(key, maxFailures);
    } catch {
      throw new ApplicationError("Penalty lockout service unavailable", {
        status: 503,
        code: "PENALTY_LOCKOUT_UNAVAILABLE",
      });
    }
    if (!isValidPenaltyStatus(current, maxFailures)) {
      throw new ApplicationError("Penalty lockout service unavailable", {
        status: 503,
        code: "PENALTY_LOCKOUT_UNAVAILABLE",
      });
    }

    http.set.headers["x-penalty-remaining-attempts"] = String(
      current.remainingAttempts,
    );
    if (current.locked) {
      const retryAfter = Math.max(1, current.retryAfterSeconds);
      return Response.json(
        {
          ok: false,
          code,
          message: "Too many failed attempts; temporarily locked",
          retryAfterSeconds: retryAfter,
        },
        {
          status: 429,
          headers: {
            "retry-after": String(retryAfter),
            "x-penalty-remaining-attempts": "0",
          },
        },
      );
    }

    evaluatedKeys.set(http.request, key);
  };

  policy.afterResponse = async ({ http, response }) => {
    const key = evaluatedKeys.get(http.request);
    evaluatedKeys.delete(http.request);
    if (!key) return;
    const status =
      response instanceof Response
        ? response.status
        : typeof http.set.status === "number"
          ? http.set.status
          : 200;
    try {
      if (failStatuses.has(status)) {
        const updated = await store.recordFailure(
          key,
          maxFailures,
          windowMs,
          lockoutMs,
        );
        if (response instanceof Response) {
          try {
            response.headers.set(
              "x-penalty-remaining-attempts",
              String(updated.remainingAttempts),
            );
          } catch {
            // Immutable Response headers in edge runtimes do not affect recorded lockout state.
          }
        }
      } else if (resetStatuses.has(status)) {
        await store.recordSuccess(key);
      }
    } catch {
      try {
        onStoreError?.();
      } catch {}
    }
  };

  return policy;
}

/**
 * Standalone transport-level body size limit policy. Works identically on both
 * `createBunNativeApplication({ httpPolicies })` and `createApplication({ httpPolicies })`.
 */
export function createBodyLimitPolicy<
  HttpCtx extends HttpPolicyMinimalHttpContext = HttpPolicyMinimalHttpContext,
>(value: BodyLimitPolicyOptions | unknown): HttpPolicyFor<HttpCtx> {
  const config = policyOptions(value, ["maxBytes", "code"]);
  const maxBytes = positiveInteger(config["maxBytes"], 100_000_000);
  const code =
    config["code"] === undefined ? "PAYLOAD_TOO_LARGE" : config["code"];
  if (typeof code !== "string" || !/^[A-Z][A-Z0-9_]{1,63}$/.test(code)) {
    throw new HttpPolicyConfigurationError(
      "bodyLimit code must be an uppercase error code",
    );
  }
  const rejectTooLarge = (): never => {
    throw new ApplicationError("Request payload exceeds size limit", {
      status: 413,
      code,
    });
  };
  return async ({ http }) => {
    const contentLength = http.request.headers.get("content-length");
    if (contentLength !== null) {
      const trimmed = contentLength.trim();
      if (!/^\d+$/.test(trimmed)) rejectTooLarge();
      const declared = Number(trimmed);
      if (!Number.isSafeInteger(declared) || declared > maxBytes)
        rejectTooLarge();
    }
    if (!http.request.bodyUsed) {
      const reader = http.request.clone().body?.getReader();
      if (reader) {
        let total = 0;
        try {
          while (true) {
            const { done, value: chunk } = await reader.read();
            if (done) break;
            total += chunk?.byteLength ?? 0;
            if (total > maxBytes) {
              await reader.cancel().catch(() => undefined);
              rejectTooLarge();
            }
          }
        } finally {
          reader.releaseLock();
        }
        return;
      }
    }
    if (http.body !== undefined && http.body !== null) {
      let size: number | undefined;
      if (typeof http.body === "string")
        size = new TextEncoder().encode(http.body).byteLength;
      else if (http.body instanceof Uint8Array) size = http.body.byteLength;
      else if (http.body instanceof ArrayBuffer) size = http.body.byteLength;
      else {
        try {
          size = new TextEncoder().encode(JSON.stringify(http.body)).byteLength;
        } catch {
          size = undefined;
        }
      }
      if (size !== undefined && size > maxBytes) rejectTooLarge();
    }
  };
}

/** Pair the returned factory and registry; only this verifier can populate policy identity. */
export function createHttpPolicySuite(options: HttpPolicySuiteOptions) {
  const verify = createSupAuthRequestContext(options.auth);
  const verified = new WeakMap<Request, SupAuthRequestContext>();
  const requestContext = async (
    request: Request,
  ): Promise<SupaCloudRequestContext | SupAuthRequestContext> => {
    verified.delete(request);
    if (!request.headers.has("authorization")) {
      return createAnonymousSupaCloudRequestContext(request);
    }
    const context = await verify(request);
    verified.set(request, context);
    return context;
  };
  const requireAccess = (request: Request) => {
    const context = verified.get(request);
    if (!context)
      throw new ApplicationError("Authentication required", {
        status: 401,
        code: "AUTHENTICATION_REQUIRED",
      });
    return context;
  };
  const registry: HttpPolicyRegistryFor<HttpPolicyMinimalHttpContext> = {
    authenticated: (value) => {
      if (value !== undefined)
        throw new HttpPolicyConfigurationError(
          "authenticated does not accept options",
        );
      return ({ http }) => {
        requireAccess(http.request);
      };
    },
    tenant: (value) => {
      const { param } = policyOptions(value, ["param"]);
      if (
        typeof param !== "string" ||
        !/^[A-Za-z_][A-Za-z0-9_]*$/.test(param)
      ) {
        throw new HttpPolicyConfigurationError(
          "tenant requires a route parameter name",
        );
      }
      return ({ http }) => {
        const context = requireAccess(http.request);
        if (
          String(http.params[param] ?? "") !== context.access.tenantId &&
          http.params[param] !== context.access.tenantId
        ) {
          throw new ApplicationError("Tenant access denied", {
            status: 403,
            code: "TENANT_ACCESS_DENIED",
          });
        }
      };
    },
    permission: (value) => {
      const { allOf } = policyOptions(value, ["allOf"]);
      if (
        !Array.isArray(allOf) ||
        !allOf.length ||
        Array.from(allOf).some(
          (permission) => typeof permission !== "string" || !permission.trim(),
        )
      ) {
        throw new HttpPolicyConfigurationError(
          "permission requires non-empty allOf permissions",
        );
      }
      const required = [...new Set<string>(allOf)];
      return ({ http }) => {
        const access = requireAccess(http.request).access;
        if (
          !required.every((permission) =>
            access.permissions.includes(permission),
          )
        ) {
          throw new ApplicationError("Permission denied", {
            status: 403,
            code: "PERMISSION_DENIED",
          });
        }
      };
    },
    rateLimit: (value, route) => {
      const config = policyOptions(value, ["limit", "windowMs"]);
      const limit = positiveInteger(config["limit"], 1_000_000_000);
      const windowMs = positiveInteger(config["windowMs"], 86_400_000);
      const store = options.rateLimitStore;
      if (!store)
        throw new HttpPolicyConfigurationError(
          "rateLimit requires an explicit store",
        );
      return async ({ http }) => {
        const context = requireAccess(http.request);
        const key = await policyKey([
          "rate",
          route.method,
          route.path,
          ...principalKey(context),
          limit,
          windowMs,
        ]);
        let result;
        try {
          result = await store.consume(key, limit, windowMs);
        } catch {
          throw new ApplicationError("Rate limit service unavailable", {
            status: 503,
            code: "RATE_LIMIT_UNAVAILABLE",
          });
        }
        if (
          typeof result?.allowed !== "boolean" ||
          !Number.isSafeInteger(result.remaining) ||
          result.remaining < 0 ||
          result.remaining > limit ||
          !Number.isFinite(result.resetAt)
        ) {
          throw new ApplicationError("Rate limit service unavailable", {
            status: 503,
            code: "RATE_LIMIT_UNAVAILABLE",
          });
        }
        http.set.headers["ratelimit-limit"] = String(limit);
        http.set.headers["ratelimit-remaining"] = String(result.remaining);
        if (!result.allowed) {
          const retryAfter = Math.max(
            1,
            Math.ceil((result.resetAt - Date.now()) / 1000),
          );
          return new Response("Too Many Requests", {
            status: 429,
            headers: { "retry-after": String(retryAfter) },
          });
        }
      };
    },
    penaltyLockout: (value, route) => {
      const config = policyOptions(value, [
        "maxFailures",
        "windowMs",
        "lockoutMs",
        "failStatuses",
        "resetStatuses",
        "scope",
        "scopeParams",
        "scopeQuery",
        "scopeHeaders",
        "trustedIpHeaders",
        "code",
      ]);
      const store = options.penaltyLockoutStore;
      if (!store)
        throw new HttpPolicyConfigurationError(
          "penaltyLockout requires an explicit penaltyLockoutStore",
        );
      return createPenaltyLockoutPolicy(
        {
          ...config,
          store,
          requirePrincipal: requireAccess,
          findPrincipal: (req: Request) => verified.get(req),
          ...(options.onPenaltyStoreError
            ? { onStoreError: options.onPenaltyStoreError }
            : {}),
        },
        route,
      );
    },
    cache: (value, route): HttpPolicyFor<HttpPolicyMinimalHttpContext> => {
      if (route.method !== "GET" || route.command) {
        throw new HttpPolicyConfigurationError(
          "cache is restricted to GET queries, never commands",
        );
      }
      const config = policyOptions(value, ["ttlMs", "maxBodyBytes"]);
      const ttlMs = positiveInteger(config["ttlMs"], 86_400_000);
      const maxBodyBytes = positiveInteger(
        config["maxBodyBytes"] ?? 262_144,
        16_777_216,
      );
      if (!options.cacheStore)
        throw new HttpPolicyConfigurationError(
          "cache requires an explicit store",
        );
      if (
        typeof options.cacheNamespace !== "string" ||
        !/^[A-Za-z0-9._:-]{1,128}$/.test(options.cacheNamespace)
      ) {
        throw new HttpPolicyConfigurationError(
          "cache requires an explicit deployment cacheNamespace",
        );
      }
      return createCachePolicy({
        store: options.cacheStore,
        requireAccess,
        ttlMs,
        maxBodyBytes,
        route: `${route.method} ${route.path}`,
        namespace: options.cacheNamespace,
        onWriteError:
          options.onCacheWriteError ??
          (() => console.warn("supacloud: HTTP cache write failed")),
      });
    },
    bodyLimit: createBodyLimitPolicy,
  };
  return { requestContext, httpPolicies: registry };
}

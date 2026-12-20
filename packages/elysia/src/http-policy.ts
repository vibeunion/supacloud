import type { AnyElysia, Elysia } from "elysia";
import type { ApplicationHttpContext, CompiledRoute } from "./index";

export interface HttpPolicyDeclaration {
  name: string;
  options?: unknown;
}

export interface HttpPolicyMinimalHttpContext {
  readonly request: Request;
  readonly params: Record<string, unknown>;
  readonly query: Record<string, unknown>;
  readonly body: unknown;
  readonly headers?: Record<string, unknown>;
  readonly cookie?: Record<string, unknown>;
  readonly set: {
    status?: number | string;
    headers: Record<string, string | number | string[]>;
    cookie?: Record<string, unknown>;
  };
}

export interface HttpPolicyRouteRef {
  readonly method: CompiledRoute["method"];
  readonly path: string;
  readonly command?: string;
  readonly data?: Record<string, unknown>;
}

export interface HttpPolicyContextFor<HttpCtx = HttpPolicyMinimalHttpContext> {
  http: HttpCtx;
  requestContext: unknown;
}

export interface HttpPolicyResponseContextFor<HttpCtx = HttpPolicyMinimalHttpContext>
  extends HttpPolicyContextFor<HttpCtx> {
  response: unknown;
  /** Validate and encode before replacing a handler value with a native Response. */
  encodeResponse?: (value: unknown) => unknown | Promise<unknown>;
}

export type HttpPolicyFor<HttpCtx = HttpPolicyMinimalHttpContext> =
  ((context: HttpPolicyContextFor<HttpCtx>) => void | Response | Promise<void | Response>) & {
    /** Terminal policies (cache hits) must not skip later security checks. */
    terminal?: boolean;
    mapResponse?: (context: HttpPolicyResponseContextFor<HttpCtx>) => void | Response | Promise<void | Response>;
    afterResponse?: (context: HttpPolicyResponseContextFor<HttpCtx>) => void | Promise<void>;
  };

/** Factories validate configuration once at startup, never per request. */
export type HttpPolicyRegistryFor<HttpCtx = HttpPolicyMinimalHttpContext> = Readonly<Record<
  string,
  (options: unknown, route: Readonly<Pick<HttpPolicyRouteRef, "method" | "path" | "command">>) => HttpPolicyFor<HttpCtx>
>>;

export type HttpPolicyContext<Http extends AnyElysia = Elysia> = HttpPolicyContextFor<ApplicationHttpContext<Http>>;
export type HttpPolicyResponseContext<Http extends AnyElysia = Elysia> = HttpPolicyResponseContextFor<ApplicationHttpContext<Http>>;
export type HttpPolicy<Http extends AnyElysia = Elysia> = HttpPolicyFor<ApplicationHttpContext<Http>>;
export type HttpPolicyRegistry<Http extends AnyElysia = Elysia> = HttpPolicyRegistryFor<ApplicationHttpContext<Http>>;

export class HttpPolicyConfigurationError extends Error {
  readonly code = "HTTP_POLICY_CONFIGURATION_INVALID";
}

export function compileHttpPoliciesFor<HttpCtx>(
  route: HttpPolicyRouteRef,
  path: string,
  registry: HttpPolicyRegistryFor<HttpCtx> = {},
): HttpPolicyFor<HttpCtx>[] {
  const declarations = route.data?.["httpPolicies"];
  if (declarations === undefined) return [];
  const fail = (): never => {
    throw new HttpPolicyConfigurationError(`Invalid HTTP policy configuration for ${route.method} ${path}`);
  };
  if (!Array.isArray(declarations)) return fail();
  return Array.from(declarations, (value: unknown, index) => {
    if (!value || typeof value !== "object" || Array.isArray(value)) return fail();
    const declaration = value as Record<string, unknown>;
    if (typeof declaration["name"] !== "string"
      || Object.keys(declaration).some((key) => key !== "name" && key !== "options")
      || !Object.hasOwn(registry, declaration["name"])) return fail();
    const factory = registry[declaration["name"]];
    if (typeof factory !== "function") return fail();
    const policy = factory(declaration["options"], Object.freeze({
      method: route.method, path, ...(route.command === undefined ? {} : { command: route.command }),
    }));
    if (typeof policy !== "function") return fail();
    if (policy.terminal && index !== declarations.length - 1) return fail();
    if (policy.afterResponse !== undefined && typeof policy.afterResponse !== "function") return fail();
    if (policy.mapResponse !== undefined && typeof policy.mapResponse !== "function") return fail();
    return policy;
  });
}

export function compileHttpPolicies<Http extends AnyElysia>(
  route: CompiledRoute,
  path: string,
  registry: HttpPolicyRegistry<Http> = {},
): HttpPolicy<Http>[] {
  return compileHttpPoliciesFor<ApplicationHttpContext<Http>>(route, path, registry);
}

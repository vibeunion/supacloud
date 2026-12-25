/**
 * Route permission metadata helpers for SupaCloud built-in HTTP authorization.
 *
 * Route aspects read `context.metadata` directly, so matching the incoming
 * request against a path table is only needed for off-router consumers such as
 * edge gateways, reverse proxies and offline contract tests.
 */
import { AspectExecutionError, defineStaticAspect, type Aspect, type AspectContext } from "./aspect";
import type { RouteAuth } from "./decorators";

export interface RoutePermissionBindingLike {
  readonly method: string;
  readonly path: string;
  readonly permission?: string;
  readonly auth?: RouteAuth;
}

export interface RoutePermissionResolution {
  readonly permission?: string;
  readonly auth: RouteAuth;
}

export interface RoutePermissionMetadata {
  readonly permission?: string;
  readonly auth?: RouteAuth;
}

export function readRoutePermissionMetadata(metadata: unknown): RoutePermissionMetadata {
  if (metadata === null || typeof metadata !== "object") return {};
  const record = metadata as Record<string, unknown>;
  const permission = typeof record["permission"] === "string" && record["permission"].trim().length > 0
    ? record["permission"].trim()
    : undefined;
  const auth = record["auth"] === "public" || record["auth"] === "authenticated" || record["auth"] === "permission"
    ? record["auth"]
    : undefined;
  return {
    ...(permission === undefined ? {} : { permission }),
    ...(auth === undefined ? {} : { auth }),
  };
}

function permissionEntryMatches(entry: string, required: string): boolean {
  if (entry === "*" || entry === required) return true;
  if (entry.endsWith(":*") || entry.endsWith(".*")) {
    const resource = entry.slice(0, -2);
    return required.startsWith(`${resource}:`) || required.startsWith(`${resource}.`);
  }
  return false;
}

/**
 * Exact or explicit namespace-wildcard match. There is no implicit verb
 * inheritance (for example manage -> read); pass `implies` explicitly when a
 * caller intentionally expands a grant for its own layer.
 */
export function permissionGrantSatisfies(
  granted: readonly string[],
  required: string,
  implies?: Readonly<Record<string, readonly string[]>>,
): boolean {
  return granted.some((entry) => {
    if (permissionEntryMatches(entry, required)) return true;
    const implied = implies?.[entry];
    return implied?.some((candidate) => permissionEntryMatches(candidate, required)) ?? false;
  });
}

export class RoutePermissionDeniedError extends AspectExecutionError {
  readonly permission: string;
  constructor(permission: string) {
    super("ROUTE_PERMISSION_DENIED");
    this.name = "RoutePermissionDeniedError";
    this.permission = permission;
  }
}

export interface RoutePermissionAspectOptions {
  /** Current granted permissions for the request, supplied by the trusted host. */
  readonly getGrantedPermissions: (context: AspectContext) => readonly string[] | Promise<readonly string[]>;
  /** Optional explicit grant implications; never inferred by the framework. */
  readonly implies?: Readonly<Record<string, readonly string[]>>;
  readonly onDenied?: (permission: string, context: AspectContext) => unknown;
  readonly onMissingPermission?: (context: AspectContext) => unknown;
}

/**
 * Built-in route permission aspect. Reads CompiledRoute metadata (permission
 * and auth classification) or CompiledCommand metadata when the route binds a
 * command, without a second URL matcher.
 */
export function createRoutePermissionAspect(options: RoutePermissionAspectOptions): Aspect {
  return defineStaticAspect(
    { effectKind: "guard", role: "authz" },
    async (context, next) => {
      const metadata = readRoutePermissionMetadata(context.metadata);
      const auth = metadata.auth ?? (metadata.permission === undefined ? "public" : "permission");
      if (auth === "public") return next();
      if (metadata.permission === undefined) {
        if (auth === "authenticated") return next();
        if (options.onMissingPermission) throw options.onMissingPermission(context);
        throw new AspectExecutionError("ROUTE_PERMISSION_MISSING");
      }
      const granted = await options.getGrantedPermissions(context);
      if (!permissionGrantSatisfies(granted, metadata.permission, options.implies)) {
        if (options.onDenied) throw options.onDenied(metadata.permission, context);
        throw new RoutePermissionDeniedError(metadata.permission);
      }
      return next();
    },
  );
}

function normalizeRoutePath(pathname: string): string {
  const collapsed = pathname.replace(/\/+/g, "/");
  return collapsed.length > 1 ? collapsed.replace(/\/+$/, "") : collapsed;
}

function splitRouteSegments(pathname: string): string[] {
  const normalized = normalizeRoutePath(pathname);
  return normalized === "/" ? [] : normalized.slice(1).split("/");
}

interface RoutePermissionMatcher {
  readonly method: string;
  readonly segments: readonly string[];
  readonly hasWildcard: boolean;
  readonly staticCount: number;
  readonly positionScore: number;
  readonly resolution: RoutePermissionResolution;
}

function matchDynamicSegments(patternSegments: readonly string[], candidateSegments: readonly string[]): boolean {
  const hasWildcard = patternSegments.at(-1) === "*";
  if (hasWildcard) {
    const prefixLength = patternSegments.length - 1;
    if (candidateSegments.length <= prefixLength) return false;
    for (let index = 0; index < prefixLength; index += 1) {
      const pattern = patternSegments[index];
      const candidate = candidateSegments[index];
      if (pattern === undefined || candidate === undefined) return false;
      if (!pattern.startsWith(":") && pattern !== candidate) return false;
    }
    return true;
  }
  if (patternSegments.length !== candidateSegments.length) return false;
  for (let index = 0; index < patternSegments.length; index += 1) {
    const pattern = patternSegments[index];
    const candidate = candidateSegments[index];
    if (pattern === undefined || candidate === undefined) return false;
    if (!pattern.startsWith(":") && pattern !== candidate) return false;
  }
  return true;
}

/**
 * Build a static route permission resolver from compiler-generated
 * RoutePermissions. Intended for off-router consumers, not as a replacement for
 * route aspect metadata enforcement inside a running application.
 */
export function createRoutePermissionResolver(
  entries: readonly RoutePermissionBindingLike[],
): (method: string, pathname: string) => RoutePermissionResolution | undefined {
  const staticEntries = new Map<string, RoutePermissionResolution>();
  const dynamicEntries: RoutePermissionMatcher[] = [];
  for (const entry of entries) {
    const method = entry.method === "HEAD" ? "GET" : entry.method.toUpperCase();
    const normalizedPath = normalizeRoutePath(entry.path);
    const segments = splitRouteSegments(normalizedPath);
    const resolution: RoutePermissionResolution = {
      ...(entry.permission === undefined ? {} : { permission: entry.permission }),
      auth: entry.auth ?? (entry.permission === undefined ? "public" : "permission"),
    };
    const isDynamic = segments.some((segment) => segment === "*" || segment.startsWith(":"));
    if (!isDynamic) {
      staticEntries.set(`${method} ${normalizedPath}`, resolution);
      continue;
    }
    const hasWildcard = segments.at(-1) === "*";
    let staticCount = 0;
    let positionScore = 0;
    segments.forEach((segment, index) => {
      if (segment !== "*" && !segment.startsWith(":")) {
        staticCount += 1;
        positionScore += Math.max(0, 16 - index);
      }
    });
    dynamicEntries.push({ method, segments, hasWildcard, staticCount, positionScore, resolution });
  }
  dynamicEntries.sort((left, right) => {
    if (left.hasWildcard !== right.hasWildcard) return left.hasWildcard ? 1 : -1;
    if (left.staticCount !== right.staticCount) return right.staticCount - left.staticCount;
    if (left.positionScore !== right.positionScore) return right.positionScore - left.positionScore;
    return right.segments.length - left.segments.length;
  });
  return (method, pathname) => {
    const normalizedMethod = method === "HEAD" ? "GET" : method.toUpperCase();
    const normalizedPath = normalizeRoutePath(pathname);
    const exact = staticEntries.get(`${normalizedMethod} ${normalizedPath}`);
    if (exact !== undefined) return exact;
    const candidateSegments = splitRouteSegments(normalizedPath);
    for (const entry of dynamicEntries) {
      if (entry.method !== normalizedMethod) continue;
      if (matchDynamicSegments(entry.segments, candidateSegments)) return entry.resolution;
    }
    return undefined;
  };
}

export type DocumentationSource<T> = T | (() => T | Promise<T>);

export interface OpenApiDocumentationOptions {
  /** Generated OpenAPI document, usually imported from generated/openapi.ts. */
  document: DocumentationSource<unknown>;
  /** JSON specification endpoint. */
  specPath?: string;
  /** Human-readable documentation page. */
  uiPath?: string;
  title?: string;
}

export interface GraphqlDocumentationOptions {
  /** Role-scoped SDL snapshot, usually loaded from graphql/schema.graphql. */
  schema: DocumentationSource<string>;
  /** SDL endpoint. */
  schemaPath?: string;
  /** Human-readable schema page. */
  uiPath?: string;
  title?: string;
}

export interface ApplicationDocumentationOptions {
  openApi?: OpenApiDocumentationOptions;
  graphql?: GraphqlDocumentationOptions;
}

export interface HealthIndicatorLike {
  readonly id: string;
  readonly kind: string;
  readonly resourceName: string;
  readonly critical: boolean;
  readonly timeoutMs: number;
}

export interface HealthCheckGraphLike {
  readonly livePath?: string;
  readonly readyPath?: string;
  readonly indicators: readonly HealthIndicatorLike[];
}

export type HealthProbeFn = () => boolean | string | undefined | void | Promise<boolean | string | undefined | void>;

export type HealthIndicatorCheckStatus = "up" | "down" | "timeout" | "unbound";

export interface HealthIndicatorCheckResult {
  readonly id: string;
  readonly kind: string;
  readonly resourceName: string;
  readonly critical: boolean;
  readonly status: HealthIndicatorCheckStatus;
  readonly durationMs: number;
  readonly detail?: string;
}

export interface HealthProbePluginOptions {
  readonly graph: HealthCheckGraphLike;
  readonly probes: Readonly<Record<string, HealthProbeFn>>;
  readonly livePath?: string;
  readonly readyPath?: string;
  readonly startedAtMs?: number;
  readonly isDraining?: () => boolean;
}


export interface BunNativeAuxiliaryGetRoute {
  readonly path: string;
  readonly handle: (request: Request) => Response | Promise<Response>;
}

function normalizeDocPath(value: string | undefined, fallback: string): string {
  const path = value ?? fallback;
  if (!path.trim() || !path.startsWith("/") || path.includes("?") || path.includes("#")) {
    throw new Error(`Documentation path must be an absolute path without query or fragment: ${path}`);
  }
  return path.length > 1 ? path.replace(/\/+$/u, "") : path;
}

function resolveDocSource<T>(source: DocumentationSource<T>): Promise<T> {
  if (typeof source === "function") {
    return Promise.resolve((source as () => T | Promise<T>)());
  }
  return Promise.resolve(source);
}

function openApiJsonResponse(document: unknown): Response {
  if (document === null || typeof document !== "object" || Array.isArray(document)) {
    throw new Error("OpenAPI documentation must be a JSON object");
  }
  const serialized = JSON.stringify(document);
  if (serialized === undefined) {
    throw new Error("OpenAPI documentation must be JSON-serializable");
  }
  return new Response(serialized, {
    headers: { "content-type": "application/json; charset=utf-8" },
  });
}

function graphqlTextResponse(schema: string): Response {
  return new Response(schema, {
    headers: { "content-type": "text/plain; charset=utf-8" },
  });
}

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/gu, (character) => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
    "'": "&#39;",
  })[character] ?? character);
}

function scriptString(value: string): string {
  return JSON.stringify(value).replace(/</gu, "\\u003c");
}

function renderViewerPage(title: string, resourcePath: string, mode: "json" | "text"): string {
  const parse = mode === "json"
    ? "const value = await response.json(); output.textContent = JSON.stringify(value, null, 2);"
    : "output.textContent = await response.text();";
  const safeTitle = escapeHtml(title);
  const safeResourcePath = escapeHtml(resourcePath);
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${safeTitle}</title>
  <style>
    :root { color-scheme: light dark; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; }
    body { margin: 0; padding: 24px; background: Canvas; color: CanvasText; }
    header { display: flex; gap: 16px; align-items: baseline; flex-wrap: wrap; }
    h1 { font: 600 20px system-ui, sans-serif; margin: 0; }
    a { color: LinkText; }
    pre { white-space: pre-wrap; overflow-wrap: anywhere; line-height: 1.5; }
  </style>
</head>
<body>
  <header><h1>${safeTitle}</h1><a href="${safeResourcePath}">${safeResourcePath}</a></header>
  <pre id="output">Loading...</pre>
  <script>
    const output = document.getElementById("output");
    fetch(${scriptString(resourcePath)}, { headers: { "accept": "${mode === "json" ? "application/json" : "text/plain"}" } })
      .then(async (response) => {
        if (!response.ok) throw new Error("HTTP " + response.status);
        ${parse}
      })
      .catch((error) => { output.textContent = "Unable to load documentation: " + error.message; });
  </script>
</body>
</html>`;
}

export function buildBunNativeDocumentationRoutes(
  options: ApplicationDocumentationOptions = {},
): readonly BunNativeAuxiliaryGetRoute[] {
  const routes: BunNativeAuxiliaryGetRoute[] = [];
  const reserved = new Set<string>();
  const reserve = (path: string): void => {
    if (reserved.has(path)) throw new Error(`Duplicate documentation path: ${path}`);
    reserved.add(path);
  };

  if (options.openApi) {
    const openApi = options.openApi;
    const specPath = normalizeDocPath(openApi.specPath, "/openapi.json");
    const uiPath = normalizeDocPath(openApi.uiPath, "/docs");
    reserve(specPath);
    reserve(uiPath);
    const title = openApi.title ?? "OpenAPI Documentation";
    const viewerHtml = renderViewerPage(title, specPath, "json");
    routes.push({
      path: specPath,
      handle: async (req) => {
        const res = openApiJsonResponse(await resolveDocSource(openApi.document));
        return req.method === "HEAD" ? new Response(null, { status: res.status, headers: res.headers }) : res;
      },
    });
    routes.push({
      path: uiPath,
      handle: (req) =>
        new Response(req.method === "HEAD" ? null : viewerHtml, {
          headers: { "content-type": "text/html; charset=utf-8" },
        }),
    });
  }

  if (options.graphql) {
    const graphql = options.graphql;
    const schemaPath = normalizeDocPath(graphql.schemaPath, "/graphql/schema.graphql");
    const uiPath = normalizeDocPath(graphql.uiPath, "/graphql/docs");
    reserve(schemaPath);
    reserve(uiPath);
    const title = graphql.title ?? "GraphQL Schema";
    const viewerHtml = renderViewerPage(title, schemaPath, "text");
    routes.push({
      path: schemaPath,
      handle: async (req) => {
        const res = graphqlTextResponse(await resolveDocSource(graphql.schema));
        return req.method === "HEAD" ? new Response(null, { status: res.status, headers: res.headers }) : res;
      },
    });
    routes.push({
      path: uiPath,
      handle: (req) =>
        new Response(req.method === "HEAD" ? null : viewerHtml, {
          headers: { "content-type": "text/html; charset=utf-8" },
        }),
    });
  }

  return routes;
}

async function runSingleNativeProbe(
  indicator: HealthIndicatorLike,
  probe: HealthProbeFn | undefined,
): Promise<HealthIndicatorCheckResult> {
  if (!probe) {
    return {
      id: indicator.id,
      kind: indicator.kind,
      resourceName: indicator.resourceName,
      critical: indicator.critical,
      status: "unbound",
      durationMs: 0,
      detail: `No health probe registered for "${indicator.id}"`,
    };
  }

  const startedAt = performance.now();
  let timer: ReturnType<typeof setTimeout> | null = null;
  const timeoutPromise = new Promise<"__PROBE_TIMEOUT__">((resolve) => {
    timer = setTimeout(() => resolve("__PROBE_TIMEOUT__"), Math.max(1, indicator.timeoutMs));
  });

  try {
    const outcome = await Promise.race([Promise.resolve().then(() => probe()), timeoutPromise]);
    const durationMs = Math.round((performance.now() - startedAt) * 100) / 100;
    if (outcome === "__PROBE_TIMEOUT__") {
      return {
        id: indicator.id,
        kind: indicator.kind,
        resourceName: indicator.resourceName,
        critical: indicator.critical,
        status: "timeout",
        durationMs,
        detail: `Probe timed out after ${indicator.timeoutMs}ms`,
      };
    }
    if (outcome === false) {
      return {
        id: indicator.id,
        kind: indicator.kind,
        resourceName: indicator.resourceName,
        critical: indicator.critical,
        status: "down",
        durationMs,
        detail: "Probe returned false",
      };
    }
    return {
      id: indicator.id,
      kind: indicator.kind,
      resourceName: indicator.resourceName,
      critical: indicator.critical,
      status: "up",
      durationMs,
      ...(typeof outcome === "string" && outcome ? { detail: outcome } : {}),
    };
  } catch (err) {
    const durationMs = Math.round((performance.now() - startedAt) * 100) / 100;
    return {
      id: indicator.id,
      kind: indicator.kind,
      resourceName: indicator.resourceName,
      critical: indicator.critical,
      status: "down",
      durationMs,
      detail: err instanceof Error ? err.message : String(err),
    };
  } finally {
    if (timer !== null) clearTimeout(timer);
  }
}

export function buildBunNativeHealthProbeRoutes(
  options: HealthProbePluginOptions,
  isHostStopping?: () => boolean,
): readonly BunNativeAuxiliaryGetRoute[] {
  const livePath = normalizeDocPath(options.livePath ?? options.graph.livePath, "/health/live");
  const readyPath = normalizeDocPath(options.readyPath ?? options.graph.readyPath, "/health/ready");
  if (livePath === readyPath) {
    throw new Error(`Duplicate health probe path: ${livePath}`);
  }
  const startedAtMs = options.startedAtMs ?? Date.now();

  return [
    {
      path: livePath,
      handle: (req) => {
        const body = JSON.stringify({
          status: "ok",
          uptimeSec: Math.max(0, Math.floor((Date.now() - startedAtMs) / 1000)),
        });
        return new Response(req.method === "HEAD" ? null : body, {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      },
    },
    {
      path: readyPath,
      handle: async (req) => {
        if (options.isDraining?.() || isHostStopping?.()) {
          const body = JSON.stringify({
            status: "draining",
            checks: [] as HealthIndicatorCheckResult[],
          });
          return new Response(req.method === "HEAD" ? null : body, {
            status: 503,
            headers: { "content-type": "application/json" },
          });
        }

        const checks = await Promise.all(
          options.graph.indicators.map((indicator) =>
            runSingleNativeProbe(indicator, options.probes[indicator.id]),
          ),
        );
        const criticalDown = checks.some((check) => check.critical && check.status !== "up");
        const anyDown = checks.some((check) => check.status !== "up");
        const summaryStatus = criticalDown ? "unhealthy" : anyDown ? "degraded" : "ok";
        const body = JSON.stringify({
          status: summaryStatus,
          checks,
        });
        return new Response(req.method === "HEAD" ? null : body, {
          status: criticalDown ? 503 : 200,
          headers: { "content-type": "application/json" },
        });
      },
    },
  ];
}

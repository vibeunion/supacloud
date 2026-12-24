import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export type HttpMethod =
  | "GET"
  | "POST"
  | "PUT"
  | "PATCH"
  | "DELETE"
  | "HEAD"
  | "OPTIONS";

const ALL_METHODS: readonly HttpMethod[] = [
  "GET",
  "POST",
  "PUT",
  "PATCH",
  "DELETE",
  "HEAD",
  "OPTIONS",
];

export interface RustRouteEntry {
  surface: "control" | "dataplane";
  file: string;
  path: string;
  methods: readonly HttpMethod[];
  regex: RegExp;
}

export interface ClientCallSite {
  pkg: string;
  file: string;
  line: number;
  rawPath: string;
  normalizedPath: string;
  surface: "control" | "dataplane";
  inferredMethod: HttpMethod | null;
}

export interface MissingRouteFinding {
  call: ClientCallSite;
}

export interface MethodMismatchFinding {
  call: ClientCallSite;
  allowedMethods: readonly HttpMethod[];
  matchedRoutes: readonly string[];
}

export interface ParityReport {
  controlRouteCount: number;
  dataplaneRouteCount: number;
  clientCallCount: number;
  missing404: readonly MissingRouteFinding[];
  methodMismatch405: readonly MethodMismatchFinding[];
}

const EXCLUDED_DIRS = new Set([
  "node_modules",
  "dist",
  ".svelte-kit",
  "generated",
  ".generated",
  "tests",
  "test",
  "__tests__",
  "fixtures",
  "__fixtures__",
]);

const CLIENT_TARGETS: ReadonlyArray<{ pkg: string; dir: string }> = [
  { pkg: "web-console", dir: "packages/web-console/src" },
  { pkg: "cli", dir: "packages/cli/src" },
  { pkg: "admin", dir: "packages/admin/src" },
  { pkg: "supacloud-js", dir: "packages/supacloud-js/src" },
  { pkg: "edge-runtime", dir: "packages/edge-runtime" },
];

const CONTROL_PATH_PREFIXES = [
  "/v1/",
  "/auth/cli/",
  "/auth/login",
  "/auth/refresh",
  "/auth/session",
  "/auth/logout",
  "/auth/users",
  "/api/bootstrap/",
  "/api/platform/",
  "/platform/projects",
  "/platform/organizations",
  "/platform/profile",
  "/mcp",
  "/ws/",
] as const;

const DATAPLANE_PATH_PREFIXES = [
  "/storage/v1",
  "/functions/v1",
  "/rest/v1",
  "/realtime/v1",
  "/graphql/v1",
  "/ai/v1",
] as const;

function walkFiles(
  root: string,
  extensions: ReadonlySet<string>,
  predicate: (fileName: string) => boolean,
): string[] {
  if (!existsSync(root)) return [];
  const results: string[] = [];
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    const full = join(root, entry.name);
    if (entry.isDirectory()) {
      if (!EXCLUDED_DIRS.has(entry.name)) {
        results.push(...walkFiles(full, extensions, predicate));
      }
      continue;
    }
    if (!entry.isFile()) continue;
    const dot = entry.name.lastIndexOf(".");
    const ext = dot >= 0 ? entry.name.slice(dot) : "";
    if (extensions.has(ext) && predicate(entry.name)) {
      results.push(full);
    }
  }
  return results.sort();
}

export function axumPathToRegex(pattern: string): RegExp {
  const trimmed = pattern.trim();
  if (trimmed === "/" || trimmed === "") {
    return /^\/$/;
  }
  const parts = trimmed.replace(/^\/+|\/+$/g, "").split("/");
  const fragments: string[] = [];
  for (const part of parts) {
    if (part.startsWith("{*") || part.startsWith("*")) {
      fragments.push(".+");
    } else if (
      (part.startsWith("{") && part.endsWith("}")) ||
      part.startsWith(":")
    ) {
      fragments.push("[^/?#]+");
    } else {
      fragments.push(part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
    }
  }
  return new RegExp(`^/${fragments.join("/")}/?$`);
}

function parseMethodsFromSnippet(snippet: string): HttpMethod[] {
  const found = new Set<HttpMethod>();
  const re = /(?:\b|\.)(get|post|put|patch|delete|head|options|any)\s*\(/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(snippet)) !== null) {
    const verb = match[1]?.toUpperCase();
    if (verb === "ANY") {
      for (const m of ALL_METHODS) found.add(m);
      continue;
    }
    if (
      verb === "GET" ||
      verb === "POST" ||
      verb === "PUT" ||
      verb === "PATCH" ||
      verb === "DELETE" ||
      verb === "HEAD" ||
      verb === "OPTIONS"
    ) {
      found.add(verb);
      if (verb === "GET") found.add("HEAD");
    }
  }
  return [...found].sort();
}

function stripRustLineComments(source: string): string {
  return source
    .split("\n")
    .map((line) => {
      const trimmed = line.trimStart();
      if (trimmed.startsWith("//")) return "";
      return line;
    })
    .join("\n");
}

function parseRustRoutesFromFile(
  rootDir: string,
  filePath: string,
  surface: "control" | "dataplane",
): RustRouteEntry[] {
  const source = stripRustLineComments(readFileSync(filePath, "utf8"));
  const rel = relative(rootDir, filePath);
  const routes: RustRouteEntry[] = [];
  let idx = 0;

  while (true) {
    const pos = source.indexOf(".route(", idx);
    if (pos === -1) break;
    let depth = 0;
    let end = pos + 6;
    let inString = false;
    let escaped = false;
    while (end < source.length) {
      const ch = source[end];
      if (inString) {
        if (escaped) {
          escaped = false;
        } else if (ch === "\\") {
          escaped = true;
        } else if (ch === '"') {
          inString = false;
        }
      } else {
        if (ch === '"') {
          inString = true;
        } else if (ch === "(") {
          depth += 1;
        } else if (ch === ")") {
          depth -= 1;
          if (depth === 0) break;
        }
      }
      end += 1;
    }
    const snippet = source.slice(pos, end + 1);
    const pathMatch = /\.route\(\s*"([^"]+)"/.exec(snippet);
    if (pathMatch && pathMatch[1]) {
      const routePath = pathMatch[1];
      const methods = parseMethodsFromSnippet(snippet);
      if (methods.length > 0) {
        routes.push({
          surface,
          file: rel,
          path: routePath,
          methods,
          regex: axumPathToRegex(routePath),
        });
      }
    }
    idx = end + 1;
  }

  return routes;
}

function extractRustConstStringArray(
  source: string,
  constName: string,
): string[] {
  const pattern = new RegExp(
    `${constName}\\s*:\\s*&\\[&str\\]\\s*=\\s*&\\[([\\s\\S]*?)\\];`,
  );
  const match = pattern.exec(source);
  if (!match || !match[1]) return [];
  const items: string[] = [];
  const itemRe = /"([^"]+)"/g;
  let im: RegExpExecArray | null;
  while ((im = itemRe.exec(match[1])) !== null) {
    if (im[1]) items.push(im[1]);
  }
  return items;
}

function expandVerticalDomainRoutes(rootDir: string): RustRouteEntry[] {
  const vdPath = join(rootDir, "crates/control-bff/src/vertical_domains.rs");
  if (!existsSync(vdPath)) return [];
  const source = readFileSync(vdPath, "utf8");
  const rel = relative(rootDir, vdPath);
  const routes: RustRouteEntry[] = [];

  const mountIdx = source.indexOf("pub fn mount_direct_vertical_domain_routes");
  const mountBody = mountIdx >= 0 ? source.slice(mountIdx) : "";
  const directDomains = extractRustConstStringArray(
    source,
    "DIRECT_CANONICAL_VERTICAL_DOMAINS",
  );
  const bespokeDomains = extractRustConstStringArray(
    source,
    "BESPOKE_LIST_VERTICAL_ITEM_DOMAINS",
  );

  // Detect whether collection routes allow PUT/PATCH and whether item subpaths are mounted
  const collMethods: HttpMethod[] = ["GET", "HEAD", "POST"];
  if (mountBody.includes("collection_put") || mountBody.includes("upsert_vertical_collection")) {
    collMethods.push("PUT", "PATCH");
  }
  const itemMethods: HttpMethod[] = ["GET", "HEAD", "PUT", "PATCH", "DELETE"];
  if (
    mountBody.includes(".post(") &&
    mountBody.indexOf("BESPOKE_LIST_VERTICAL_ITEM_DOMAINS") > mountBody.indexOf(".post(")
  ) {
    const itemSliceStart = mountBody.indexOf("let item = format!");
    const itemSliceEnd = mountBody.indexOf("for &domain in BESPOKE_LIST_VERTICAL_ITEM_DOMAINS");
    if (itemSliceStart >= 0 && itemSliceEnd > itemSliceStart) {
      const itemBlock = mountBody.slice(itemSliceStart, itemSliceEnd);
      if (itemBlock.includes(".post(")) {
        itemMethods.push("POST");
      }
    }
  }
  const hasItemSubpath = mountBody.includes("/{*subpath}") || mountBody.includes("{*subpath}");

  for (const domain of directDomains) {
    const collPath = `/v1/projects/{project_ref}/${domain}`;
    const itemPath = `/v1/projects/{project_ref}/${domain}/{id}`;
    routes.push({
      surface: "control",
      file: `${rel}::direct`,
      path: collPath,
      methods: collMethods,
      regex: axumPathToRegex(collPath),
    });
    routes.push({
      surface: "control",
      file: `${rel}::direct`,
      path: itemPath,
      methods: itemMethods,
      regex: axumPathToRegex(itemPath),
    });
    if (hasItemSubpath) {
      const subPath = `/v1/projects/{project_ref}/${domain}/{id}/{*subpath}`;
      routes.push({
        surface: "control",
        file: `${rel}::direct-subpath`,
        path: subPath,
        methods: [...ALL_METHODS],
        regex: axumPathToRegex(subPath),
      });
    }
  }

  for (const domain of bespokeDomains) {
    const itemPath = `/v1/projects/{project_ref}/${domain}/{id}`;
    routes.push({
      surface: "control",
      file: `${rel}::bespoke`,
      path: itemPath,
      methods: itemMethods,
      regex: axumPathToRegex(itemPath),
    });
  }

  return routes;
}

export function collectRustRoutes(rootDir: string): {
  controlRoutes: RustRouteEntry[];
  dataplaneRoutes: RustRouteEntry[];
} {
  const rsExts = new Set([".rs"]);
  const isNonTestRs = (name: string): boolean => !name.includes("test");

  const controlRoutes: RustRouteEntry[] = [];
  for (const crate of ["studio-host", "control-bff"]) {
    const srcDir = join(rootDir, "crates", crate, "src");
    for (const file of walkFiles(srcDir, rsExts, isNonTestRs)) {
      controlRoutes.push(...parseRustRoutesFromFile(rootDir, file, "control"));
    }
  }
  controlRoutes.push(...expandVerticalDomainRoutes(rootDir));

  const dataplaneRoutes: RustRouteEntry[] = [];
  const dgSrcDir = join(rootDir, "crates/data-gateway/src");
  for (const file of walkFiles(
    dgSrcDir,
    rsExts,
    // Exclude storage_plane.rs because its nested `/{*rest}` subrouter is mounted under `/storage/v1`
    (name) => isNonTestRs(name) && name !== "storage_plane.rs",
  )) {
    dataplaneRoutes.push(
      ...parseRustRoutesFromFile(rootDir, file, "dataplane"),
    );
  }

  return { controlRoutes, dataplaneRoutes };
}

function classifySurface(path: string): "control" | "dataplane" | null {
  for (const prefix of DATAPLANE_PATH_PREFIXES) {
    if (path === prefix || path.startsWith(`${prefix}/`)) return "dataplane";
  }
  for (const prefix of CONTROL_PATH_PREFIXES) {
    if (path === prefix || path.startsWith(prefix)) return "control";
  }
  return null;
}

function isIgnorablePath(rawPath: string, line: string): boolean {
  if (rawPath === "/v1" || rawPath === "/v1/" || rawPath === "/v1/projects" || rawPath === "/v1/storage") {
    return false;
  }
  if (rawPath.startsWith("/platform/")) {
    const isApi =
      rawPath.startsWith("/platform/projects") ||
      rawPath.startsWith("/platform/organizations") ||
      rawPath.startsWith("/platform/profile");
    if (!isApi) return true;
    if (line.includes("href=") || line.includes("goto(")) return true;
  }
  if (rawPath.startsWith("/auth/cli") && (line.includes("href=") || line.includes("goto("))) {
    return true;
  }
  if (rawPath.includes(":ref/")) {
    // Route pattern constant strings like "/v1/projects/:ref/auth"
    return true;
  }
  return false;
}

function normalizeClientPath(rawPath: string): string {
  let clean = rawPath.split("?")[0] ?? rawPath;
  clean = clean.replace(/^https?:\/\/\$\{[^}]+\}/, "");
  // Strip trailing query-string template expressions attached without a slash
  clean = clean.replace(
    /([^/])\$\{[^}]*(?:query|qs|params|search|suffix|filter|createQueueQueryString)[^}]*\}$/i,
    "$1",
  );
  // Replace remaining ${...} expressions with a single-segment placeholder
  clean = clean.replace(/\$\{[^}]+\}/g, "PARAM");
  // Handle literal trailing slashes
  if (clean.length > 1 && clean.endsWith("/")) {
    clean = clean.slice(0, -1);
  }
  return clean;
}

function inferMethod(lines: readonly string[], lineIdx: number, rawPath: string): HttpMethod | null {
  const line = lines[lineIdx] ?? "";
  // Direct HTTP helper calls on the same line or preceding line
  const helperRe = /\b(?:http|client|managementHttp\(\))\.(get|post|put|patch|delete|postReleaseMutation|putReleaseMutation|postMultipart)\b/;
  const direct = helperRe.exec(line) ?? helperRe.exec(lines[Math.max(0, lineIdx - 1)] ?? "");
  if (direct && direct[1]) {
    const token = direct[1];
    if (token === "postReleaseMutation" || token === "postMultipart") return "POST";
    if (token === "putReleaseMutation") return "PUT";
    return token.toUpperCase() as HttpMethod;
  }

  // apiCall("/path", "POST", ...)
  const apiCallMatch = /\bapiCall\(\s*[`'"][^`'"]+[`'"]\s*,\s*["'](GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)["']/.exec(line);
  if (apiCallMatch && apiCallMatch[1]) {
    return apiCallMatch[1] as HttpMethod;
  }

  // Look closely around the call site for an explicit method: "VERB" belonging to this fetch/apiClient call
  const sameLineMethod = /\bmethod\s*:\s*["'](GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)["']/.exec(line);
  if (sameLineMethod && sameLineMethod[1]) {
    return sameLineMethod[1] as HttpMethod;
  }

  // If the line opens a call (contains "(" without closing on the same line) or passes options on next lines
  const windowLines = lines.slice(lineIdx, Math.min(lines.length, lineIdx + 4));
  const escapedSnippet = rawPath.slice(0, 24);
  if (line.includes("apiClient(") || line.includes("fetch(")) {
    const joined = windowLines.join("\n");
    const stopIdx = joined.indexOf(");");
    const scoped = stopIdx >= 0 ? joined.slice(0, stopIdx + 2) : joined;
    if (scoped.includes(escapedSnippet)) {
      const m = /\bmethod\s*:\s*["'](GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)["']/.exec(scoped);
      if (m && m[1]) {
        return m[1] as HttpMethod;
      }
    }
  }

  return null;
}

function expandKnownDynamicCalls(
  pkg: string,
  rel: string,
  source: string,
): ClientCallSite[] {
  const expanded: ClientCallSite[] = [];
  const push = (line: number, rawPath: string, method: HttpMethod | null): void => {
    const surface = classifySurface(rawPath);
    if (!surface) return;
    expanded.push({
      pkg,
      file: rel,
      line,
      rawPath,
      normalizedPath: normalizeClientPath(rawPath),
      surface,
      inferredMethod: method,
    });
  };

  if (rel.endsWith("packages/web-console/src/lib/project-services.ts")) {
    const idx = source.indexOf("/services/control-state");
    if (idx >= 0) {
      const line = source.slice(0, idx).split("\n").length;
      push(line, "/v1/projects/PARAM/services/control-state", "GET");
      push(line, "/v1/projects/PARAM/services/postgresql/restart", "POST");
      push(line, "/v1/projects/PARAM/restart", "POST");
      push(line, "/v1/projects/PARAM/pause", "POST");
      push(line, "/v1/projects/PARAM/restore", "POST");
    }
  }

  if (rel.endsWith("packages/web-console/src/routes/project/[ref]/database/temporary-access/+page.svelte")) {
    const matches = source.matchAll(/request\(\s*[`'"]([^`'"]+)[`'"](?:[\s\S]{0,160}?method\s*:\s*["']([A-Z]+)["'])?/g);
    for (const m of matches) {
      const sub = m[1];
      if (!sub || !sub.startsWith("/")) continue;
      const line = source.slice(0, m.index ?? 0).split("\n").length;
      const verb = m[2];
      const method: HttpMethod | null =
        verb === "GET" || verb === "POST" || verb === "PUT" || verb === "PATCH" || verb === "DELETE"
          ? verb
          : "GET";
      push(line, `/v1/projects/PARAM/database${sub}`, method);
    }
  }

  if (rel.endsWith("packages/web-console/src/routes/project/[ref]/database/pipelines/+page.svelte")) {
    const line = Math.max(1, source.indexOf("/pipelines") >= 0 ? source.slice(0, source.indexOf("/pipelines")).split("\n").length : 1);
    push(line, "/v1/projects/PARAM/pipelines", "GET");
    push(line, "/v1/projects/PARAM/pipelines", "POST");
    push(line, "/v1/projects/PARAM/pipelines/PARAM/start", "POST");
    push(line, "/v1/projects/PARAM/pipelines/PARAM", "DELETE");
  }

  if (rel.endsWith("packages/web-console/src/routes/project/[ref]/settings/+page.svelte")) {
    const idx = source.indexOf("/v1/projects/${projectRef}/${action}");
    if (idx >= 0) {
      const line = source.slice(0, idx).split("\n").length;
      push(line, "/v1/projects/PARAM/pause", "POST");
      push(line, "/v1/projects/PARAM/restore", "POST");
      push(line, "/v1/projects/PARAM/restart", "POST");
    }
  }

  if (rel.endsWith("packages/web-console/src/routes/project/[ref]/settings/scaling/+page.svelte")) {
    const idx = source.indexOf("/v1/projects/${projectRef}/scaling/${action}");
    if (idx >= 0) {
      const line = source.slice(0, idx).split("\n").length;
      push(line, "/v1/projects/PARAM/scaling/compute", "POST");
    }
  }

  if (rel.endsWith("packages/web-console/src/routes/project/[ref]/cache/+page.svelte")) {
    const idx = source.indexOf("/v1/projects/${encodeURIComponent(projectRef)}/cache/${pathSuffix}");
    if (idx >= 0) {
      const line = source.slice(0, idx).split("\n").length;
      push(line, "/v1/projects/PARAM/cache/purge", "POST");
    }
  }

  return expanded;
}

export function collectClientCalls(rootDir: string): ClientCallSite[] {
  const exts = new Set([".ts", ".js", ".mjs", ".svelte"]);
  const isProdFile = (name: string): boolean =>
    !name.includes(".test.") &&
    !name.includes(".spec.") &&
    !name.includes(".test-entry.") &&
    !name.endsWith(".d.ts");

  const urlRe =
    /[`'"]((?:https?:\/\/\$\{[^}]+\})?\/(?:v1|api|platform|auth|storage\/v1|functions\/v1|rest\/v1|realtime\/v1|graphql\/v1|ai\/v1|mcp|ws)(?:\/(?:[A-Za-z0-9._~:@!$&'()*+,;=%{}\[\]$-]*|\$\{[^}]+\}))*)[`'"]/g;

  const sites: ClientCallSite[] = [];

  for (const target of CLIENT_TARGETS) {
    const absDir = join(rootDir, target.dir);
    for (const file of walkFiles(absDir, exts, isProdFile)) {
      const rel = relative(rootDir, file);
      const source = readFileSync(file, "utf8");
      sites.push(...expandKnownDynamicCalls(target.pkg, rel, source));

      const lines = source.split("\n");
      for (let i = 0; i < lines.length; i += 1) {
        const line = lines[i] ?? "";
        const trimmed = line.trimStart();
        if (trimmed.startsWith("//") || trimmed.startsWith("*") || trimmed.startsWith("/*")) {
          continue;
        }
        // Skip test expectation strings or comment-like prose
        if (trimmed.includes("expect(")) continue;

        urlRe.lastIndex = 0;
        let match: RegExpExecArray | null;
        while ((match = urlRe.exec(line)) !== null) {
          const rawMatched = match[1];
          if (!rawMatched) continue;
          const strippedOrigin = rawMatched.replace(/^https?:\/\/\$\{[^}]+\}/, "");
          const clean = strippedOrigin.split("?")[0] ?? strippedOrigin;
          if (isIgnorablePath(clean, line)) continue;
          // Skip dynamic-suffix helper lines that expandKnownDynamicCalls already expands
          if (
            clean === "/v1/projects/${projectRef}/${suffix}" ||
            clean === "/v1/projects/${projectRef}/database${path}" ||
            clean === "/v1/projects/${projectRef}/pipelines${path}" ||
            clean === "/v1/projects/${projectRef}/${action}"
          ) {
            continue;
          }
          const surface = classifySurface(clean);
          if (!surface) continue;
          const normalizedPath = normalizeClientPath(clean);
          sites.push({
            pkg: target.pkg,
            file: rel,
            line: i + 1,
            rawPath: clean,
            normalizedPath,
            surface,
            inferredMethod: inferMethod(lines, i, clean),
          });
        }
      }
    }
  }

  return sites;
}

export function auditRustRouteParity(rootDir: string): ParityReport {
  const { controlRoutes, dataplaneRoutes } = collectRustRoutes(rootDir);
  const clientCalls = collectClientCalls(rootDir);
  const missing404: MissingRouteFinding[] = [];
  const methodMismatch405: MethodMismatchFinding[] = [];

  const seenMissing = new Set<string>();
  const seenMismatch = new Set<string>();

  for (const call of clientCalls) {
    const candidates =
      call.surface === "control"
        ? controlRoutes
        : [...dataplaneRoutes, ...controlRoutes];
    const matched = candidates.filter((r) => r.regex.test(call.normalizedPath));
    if (matched.length === 0) {
      const key = `${call.pkg}:${call.normalizedPath}`;
      if (!seenMissing.has(key)) {
        seenMissing.add(key);
        missing404.push({ call });
      }
      continue;
    }

    if (call.inferredMethod) {
      const allowed = new Set<HttpMethod>();
      for (const route of matched) {
        for (const method of route.methods) allowed.add(method);
      }
      if (!allowed.has(call.inferredMethod)) {
        const key = `${call.pkg}:${call.inferredMethod}:${call.normalizedPath}`;
        if (!seenMismatch.has(key)) {
          seenMismatch.add(key);
          methodMismatch405.push({
            call,
            allowedMethods: [...allowed].sort(),
            matchedRoutes: [...new Set(matched.map((r) => r.path))].sort(),
          });
        }
      }
    }
  }

  return {
    controlRouteCount: controlRoutes.length,
    dataplaneRouteCount: dataplaneRoutes.length,
    clientCallCount: clientCalls.length,
    missing404,
    methodMismatch405,
  };
}

function main(): void {
  const rootDir = resolve(fileURLToPath(new URL("..", import.meta.url)));
  const report = auditRustRouteParity(rootDir);

  console.log(
    `Rust route parity scan: ${report.controlRouteCount} control routes, ${report.dataplaneRouteCount} dataplane routes, ${report.clientCallCount} client call sites.`,
  );

  if (report.missing404.length > 0) {
    console.error(`\nMissing 404 routes (${report.missing404.length}):`);
    for (const item of [...report.missing404].sort((a, b) =>
      a.call.normalizedPath.localeCompare(b.call.normalizedPath),
    )) {
      const verb = item.call.inferredMethod ?? "?";
      console.error(
        `  [${item.call.pkg}] ${verb} ${item.call.normalizedPath}  (${item.call.file}:${item.call.line})`,
      );
    }
  }

  if (report.methodMismatch405.length > 0) {
    console.error(`\nHTTP 405 method mismatches (${report.methodMismatch405.length}):`);
    for (const item of [...report.methodMismatch405].sort((a, b) =>
      a.call.normalizedPath.localeCompare(b.call.normalizedPath),
    )) {
      console.error(
        `  [${item.call.pkg}] want=${item.call.inferredMethod} have=${item.allowedMethods.join(",")} ${item.call.normalizedPath}  (${item.call.file}:${item.call.line})`,
      );
    }
  }

  if (report.missing404.length > 0 || report.methodMismatch405.length > 0) {
    process.exitCode = 1;
  } else {
    console.log("✔ All client API paths and inferred HTTP methods match Rust routers (0 missing, 0 mismatched).");
  }
}

if (import.meta.main) {
  main();
}

import { existsSync } from "node:fs";
import { join } from "node:path";
import type { StarterSdkDependencies } from "./app-starter-templates";

export const FRONTEND_FRAMEWORKS = ["react", "vue", "svelte", "none"] as const;
export type FrontendFramework = (typeof FRONTEND_FRAMEWORKS)[number];

export interface SliceUiFieldSpec {
  readonly name: string;
  readonly typeName: string;
  readonly optional?: boolean;
  readonly array?: boolean;
  readonly enumOptions?: readonly string[];
}

export interface SliceOutgoingRelationSpec {
  readonly fieldName: string;
  readonly columnName: string;
  readonly targetModel: string;
  readonly targetTable: string;
  readonly targetSchema: string;
  readonly targetColumn: string;
  readonly labelField: string;
}

export interface SliceIncomingRelationSpec {
  readonly childModel: string;
  readonly childTable: string;
  readonly childSchema: string;
  readonly fkColumn: string;
  readonly fkFieldName: string;
  readonly labelField: string;
}

export interface SliceUiScaffoldInput {
  readonly framework: Exclude<FrontendFramework, "none">;
  readonly slug: string;
  readonly controllerKey: string;
  readonly className: string;
  readonly modelName: string;
  readonly modelSchema?: string;
  readonly modelTable?: string;
  readonly ops: readonly string[];
  readonly createFields: readonly SliceUiFieldSpec[];
  readonly editableFields?: readonly SliceUiFieldSpec[];
  readonly displayFields?: readonly SliceUiFieldSpec[];
  readonly sortableFields?: readonly string[];
  readonly hasVersion: boolean;
  readonly idIsInt: boolean;
  readonly storageBucket?: string;
  readonly relations?: {
    readonly outgoing: readonly SliceOutgoingRelationSpec[];
    readonly incoming: readonly SliceIncomingRelationSpec[];
  };
}

export interface SliceRegistryEntryInput {
  readonly slug: string;
  readonly className: string;
  readonly title: string;
  readonly framework: Exclude<FrontendFramework, "none">;
}

/**
 * Registers `<ClassName>Panel` in `web/src/features/registry.ts` so generated
 * slice panels auto-mount into App.(tsx|vue|svelte) without fragile JSX/SFC AST edits.
 */
export function syncSliceFrontendRegistry(
  existingSource: string,
  entry: SliceRegistryEntryInput,
): string | null {
  if (existingSource.includes(`slug: ${JSON.stringify(entry.slug)}`)) {
    return null;
  }
  const extSuffix = entry.framework === "react" ? "" : `.${entry.framework}`;
  const supportsLazyLoad = existingSource.includes("readonly load?:");
  const importLine = entry.framework === "react"
    ? `import { ${entry.className}Panel } from "./${entry.slug}/${entry.className}Panel";`
    : `import ${entry.className}Panel from "./${entry.slug}/${entry.className}Panel${extSuffix}";`;
  const panelEntry = supportsLazyLoad
    ? (entry.framework === "react"
        ? `  { slug: ${JSON.stringify(entry.slug)}, title: ${JSON.stringify(entry.title)}, load: () => import("./${entry.slug}/${entry.className}Panel").then((m) => m.${entry.className}Panel) },`
        : `  { slug: ${JSON.stringify(entry.slug)}, title: ${JSON.stringify(entry.title)}, load: () => import("./${entry.slug}/${entry.className}Panel${extSuffix}").then((m) => m.default) },`)
    : `  { slug: ${JSON.stringify(entry.slug)}, title: ${JSON.stringify(entry.title)}, component: ${entry.className}Panel },`;

  let next = existingSource;
  if (!supportsLazyLoad && !next.includes(importLine)) {
    const marker = "export interface SlicePanelRegistration";
    const markerIdx = next.indexOf(marker);
    if (markerIdx >= 0) {
      next = `${next.slice(0, markerIdx)}${importLine}\n${next.slice(markerIdx)}`;
    } else {
      next = `${importLine}\n${next}`;
    }
  }
  const arrayClose = /\n\];/.exec(next);
  if (arrayClose && arrayClose.index !== undefined) {
    next = `${next.slice(0, arrayClose.index)}\n${panelEntry}${next.slice(arrayClose.index)}`;
  } else {
    const emptyArray = /=\s*\[\s*\];/.exec(next);
    if (!emptyArray || emptyArray.index === undefined) return null;
    next = `${next.slice(0, emptyArray.index)}= [\n${panelEntry}\n];${next.slice(emptyArray.index + emptyArray[0].length)}`;
  }
  return next === existingSource ? null : next;
}

const json = (value: unknown): string => `${JSON.stringify(value, null, 2)}\n`;

export const DESIGN_TOKENS_CSS = `:root {
  --sc-bg: #020617;
  --sc-surface: #0f172a;
  --sc-surface-elevated: #1e293b;
  --sc-border: #1e293b;
  --sc-text: #f8fafc;
  --sc-muted: #94a3b8;
  --sc-accent: #10b981;
  --sc-danger: #f43f5e;
  --sc-success: #10b981;
  --sc-warning: #f59e0b;
  --sc-radius: 0.75rem;
}
`;

export const UI_PRIMITIVES_SOURCE = `export function formatFieldValue(value: unknown, typeName: string): string {
  if (value === null || value === undefined || value === "") return "—";
  if (Array.isArray(value)) return value.map((v) => String(v)).join(", ");
  if (typeName === "Boolean") return Boolean(value) ? "Yes" : "No";
  if (typeName === "DateTime") {
    const iso = String(value);
    return iso.length >= 16 && iso.includes("T") ? iso.slice(0, 16).replace("T", " ") : iso;
  }
  if (typeof value === "object") return JSON.stringify(value);
  return String(value);
}

export function statusBadgeClass(raw: unknown): string {
  const normalized = String(raw ?? "").trim().toLowerCase();
  if (/^(approved|active|paid|completed|done|published|verified)$/.test(normalized)) {
    return "rounded-full border border-emerald-500/40 bg-emerald-500/10 px-2 py-0.5 text-[11px] font-medium text-emerald-300";
  }
  if (/^(draft|pending|open|queued|review|retrying)$/.test(normalized)) {
    return "rounded-full border border-amber-500/40 bg-amber-500/10 px-2 py-0.5 text-[11px] font-medium text-amber-300";
  }
  if (/^(rejected|cancelled|canceled|revoked|failed|error|dead_letter)$/.test(normalized)) {
    return "rounded-full border border-rose-500/40 bg-rose-500/10 px-2 py-0.5 text-[11px] font-medium text-rose-300";
  }
  return "rounded-full border border-slate-700 bg-slate-800/70 px-2 py-0.5 text-[11px] font-medium text-slate-300";
}

export function toggleRowSelection(selected: readonly string[], id: string): string[] {
  return selected.includes(id) ? selected.filter((item) => item !== id) : [...selected, id];
}

export function toggleSelectAllRows(selected: readonly string[], visibleIds: readonly string[]): string[] {
  if (visibleIds.length === 0) return [];
  const allSelected = visibleIds.every((id) => selected.includes(id));
  return allSelected ? [] : [...visibleIds];
}

export function parseSliceHashRoute(
  hash: string,
  fallbackSlug: string,
): { readonly slug: string; readonly detailId: string | null } {
  const match = /^#\\/slice\\/([A-Za-z0-9_-]+)(?:\\/([^?#]+))?/.exec(hash);
  if (!match) return { slug: fallbackSlug, detailId: null };
  let detailId: string | null = null;
  if (match[2]) {
    try {
      detailId = decodeURIComponent(match[2]);
    } catch {
      detailId = match[2];
    }
  }
  return { slug: match[1] ?? fallbackSlug, detailId };
}

export function buildSliceHashRoute(slug: string, detailId?: string | null): string {
  return detailId ? \`#/slice/\${slug}/\${encodeURIComponent(detailId)}\` : \`#/slice/\${slug}\`;
}

export interface FieldValidationRule {
  readonly name: string;
  readonly label: string;
  readonly required?: boolean;
  readonly typeName: string;
}

export function validateFormValues(
  values: object,
  rules: readonly FieldValidationRule[],
): Record<string, string> {
  const errors: Record<string, string> = {};
  for (const rule of rules) {
    const val = Reflect.get(values, rule.name);
    if (rule.typeName === "Int" || rule.typeName === "Float") {
      if (val !== undefined && val !== "" && (typeof val !== "number" || !Number.isFinite(val))) {
        errors[rule.name] = \`\${rule.label} must be a valid number\`;
      }
      continue;
    }
    if (rule.required && rule.typeName !== "Boolean") {
      if (val === null || val === undefined || String(val).trim() === "") {
        errors[rule.name] = \`\${rule.label} is required\`;
      }
    }
  }
  return errors;
}

export function applyOptimisticRows<T extends { readonly id: unknown }>(
  serverRows: readonly T[],
  patches: {
    readonly updated?: Readonly<Record<string, Partial<T>>>;
    readonly deletedIds?: readonly string[];
  },
): T[] {
  const deletedSet = new Set(patches.deletedIds ?? []);
  const out: T[] = [];
  for (const row of serverRows) {
    const key = String(row.id);
    if (deletedSet.has(key)) continue;
    const patch = patches.updated?.[key];
    out.push(patch ? { ...row, ...patch } : row);
  }
  return out;
}

export interface UiCatalogEnumOptionLike {
  readonly value: string;
  readonly label: string;
  readonly badgeTone: "neutral" | "info" | "success" | "warning" | "danger";
}

export interface UiCatalogFieldLike {
  readonly name: string;
  readonly column?: string;
  readonly label: string;
  readonly widget?: string;
  readonly placeholder?: string;
  readonly required?: boolean;
  readonly hiddenInTable?: boolean;
  readonly readOnlyInForm?: boolean;
  readonly enumOptions?: readonly UiCatalogEnumOptionLike[];
  readonly transitions?: Readonly<Record<string, readonly string[]>>;
}

export interface UiCatalogResourceLike {
  readonly table: string;
  readonly label?: string;
  readonly fields: readonly UiCatalogFieldLike[];
}

export function resolveUiCatalogFields<TFallback extends { readonly name: string; readonly label: string }>(
  catalog: Readonly<Record<string, UiCatalogResourceLike>> | null | undefined,
  table: string,
  fallbackFields: readonly TFallback[],
  options: { readonly surface?: "table" | "form" } = {},
): Array<TFallback & Partial<UiCatalogFieldLike>> {
  const resource = catalog?.[table];
  if (!resource) return [...fallbackFields];
  const byName = new Map(resource.fields.map((f) => [f.name, f]));
  const merged: Array<TFallback & Partial<UiCatalogFieldLike>> = [];
  for (const base of fallbackFields) {
    const live = byName.get(base.name);
    if (options.surface === "table" && live?.hiddenInTable) {
      continue;
    }
    merged.push(live ? { ...base, ...live } : { ...base });
  }
  return merged;
}

export function resolveUiEnumBadgeClass(
  catalog: Readonly<Record<string, UiCatalogResourceLike>> | null | undefined,
  table: string,
  fieldName: string,
  rawValue: unknown,
): string {
  const str = String(rawValue ?? "");
  const field = catalog?.[table]?.fields.find((f) => f.name === fieldName || f.column === fieldName);
  const tone = field?.enumOptions?.find((opt) => opt.value === str)?.badgeTone;
  switch (tone) {
    case "success":
      return "rounded-full border border-emerald-500/40 bg-emerald-500/10 px-2 py-0.5 text-[11px] font-medium text-emerald-300";
    case "warning":
      return "rounded-full border border-amber-500/40 bg-amber-500/10 px-2 py-0.5 text-[11px] font-medium text-amber-300";
    case "danger":
      return "rounded-full border border-rose-500/40 bg-rose-500/10 px-2 py-0.5 text-[11px] font-medium text-rose-300";
    case "info":
      return "rounded-full border border-sky-500/40 bg-sky-500/10 px-2 py-0.5 text-[11px] font-medium text-sky-300";
    case "neutral":
      return "rounded-full border border-slate-700 bg-slate-800/70 px-2 py-0.5 text-[11px] font-medium text-slate-300";
    default:
      return statusBadgeClass(rawValue);
  }
}

export function resolveUiAllowedNextStates(
  catalog: Readonly<Record<string, UiCatalogResourceLike>> | null | undefined,
  table: string,
  fieldName: string,
  currentState: string | null | undefined,
): readonly string[] {
  const field = catalog?.[table]?.fields.find((f) => f.name === fieldName || f.column === fieldName);
  const allOptions = field?.enumOptions?.map((o) => o.value) ?? [];
  if (!field?.transitions || !currentState) {
    return allOptions;
  }
  const nextStates = field.transitions[currentState] ?? [];
  const unique = new Set<string>([currentState, ...nextStates]);
  return [...unique];
}
`;

export function resolveFrontendFramework(
  raw?: string,
  fallback: FrontendFramework = "react",
): FrontendFramework {
  if (raw === undefined || raw.trim() === "") return fallback;
  const normalized = raw.trim().toLowerCase();
  if ((FRONTEND_FRAMEWORKS as readonly string[]).includes(normalized)) {
    return normalized as FrontendFramework;
  }
  throw new Error(
    `Unknown frontend framework ${JSON.stringify(raw)}; expected one of: ${FRONTEND_FRAMEWORKS.join(", ")}`,
  );
}

export function detectProjectFrontendFramework(root: string): FrontendFramework {
  if (existsSync(join(root, "web", "src", "App.vue")) || existsSync(join(root, "src", "App.vue"))) {
    return "vue";
  }
  if (existsSync(join(root, "web", "src", "App.svelte")) || existsSync(join(root, "src", "App.svelte"))) {
    return "svelte";
  }
  if (existsSync(join(root, "web", "src", "App.tsx")) || existsSync(join(root, "src", "App.tsx"))) {
    return "react";
  }
  return "none";
}

export const PREVIEW_TELEMETRY_SOURCE = `export function installPreviewTelemetryBridge(): void {
  if (!import.meta.env.DEV || typeof window === "undefined") {
    return;
  }
  const FLAG = "__supacloudPreviewBridgeInstalled";
  const winRecord = window as unknown as Record<string, unknown>;
  if (winRecord[FLAG]) {
    return;
  }
  winRecord[FLAG] = true;

  const sessionId = new URLSearchParams(window.location.search).get("_sc_sid");
  const rawLiteUrl = import.meta.env["VITE_SUPABASE_URL"];
  const liteOrigin = (() => {
    if (typeof rawLiteUrl !== "string" || !rawLiteUrl.trim()) return null;
    try {
      const parsed = new URL(rawLiteUrl.trim());
      const host = parsed.hostname.toLowerCase();
      if (parsed.protocol === "http:" && (host === "127.0.0.1" || host === "localhost" || host === "::1" || host === "[::1]")) {
        return parsed.origin;
      }
    } catch {
      // Ignore malformed VITE_SUPABASE_URL
    }
    return null;
  })();

  const nativeFetch = window.fetch;
  const origFetch = nativeFetch.bind(window);
  const post = (ev: Record<string, unknown>) => {
    if (window.parent !== window && sessionId) {
      try {
        window.parent.postMessage(
          { type: "supacloud:preview-telemetry:v1", sessionId, event: ev },
          "*",
        );
      } catch {
        // Ignore cross-origin postMessage errors in dev
      }
    }
    if (liteOrigin) {
      void origFetch(\`\${liteOrigin}/_supacloud/debug/preview-telemetry\`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ event: ev }),
      }).catch(() => {});
    }
  };

  const formatArgs = (args: unknown[]): string =>
    args
      .map((item) => {
        if (typeof item === "string") return item;
        if (item instanceof Error) return item.stack ? \`\${item.message}\\n\${item.stack}\` : item.message;
        try {
          return JSON.stringify(item);
        } catch {
          return String(item);
        }
      })
      .join(" ");

  const origError = console.error.bind(console);
  console.error = (...args: unknown[]) => {
    post({ kind: "console_error", message: formatArgs(args), timestamp: new Date().toISOString() });
    origError(...args);
  };

  const origWarn = console.warn.bind(console);
  console.warn = (...args: unknown[]) => {
    post({ kind: "console_warn", message: formatArgs(args), timestamp: new Date().toISOString() });
    origWarn(...args);
  };

  window.addEventListener("error", (event) => {
    post({
      kind: "runtime_exception",
      message: event.message || "Uncaught runtime error",
      stack: event.error instanceof Error ? event.error.stack : undefined,
      url: event.filename || undefined,
      timestamp: new Date().toISOString(),
    });
  });

  window.addEventListener("unhandledrejection", (event) => {
    const reason = event.reason;
    post({
      kind: "unhandled_rejection",
      message: reason instanceof Error ? reason.message : String(reason ?? "Unhandled promise rejection"),
      stack: reason instanceof Error ? reason.stack : undefined,
      timestamp: new Date().toISOString(),
    });
  });

  const patchedFetch: typeof window.fetch = Object.assign(async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const reqUrl = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    if (reqUrl.includes("/_supacloud/debug/preview-telemetry")) {
      return origFetch(input, init);
    }
    const method = (init?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase();
    try {
      const response = await origFetch(input, init);
      if (response.status >= 400) {
        const traceId = response.headers.get("x-supacloud-trace-id") ?? undefined;
        post({
          kind: "network_error",
          method,
          status: response.status,
          url: reqUrl,
          message: \`\${method} \${reqUrl} -> HTTP \${response.status}\`,
          traceId,
          timestamp: new Date().toISOString(),
        });
      }
      return response;
    } catch (err) {
      post({
        kind: "network_error",
        method,
        url: reqUrl,
        message: \`\${method} \${reqUrl} failed: \${err instanceof Error ? err.message : String(err)}\`,
        timestamp: new Date().toISOString(),
      });
      throw err;
    }
  }, nativeFetch);
  window.fetch = patchedFetch;
}
`;

export const BROWSER_SUPABASE_CLIENT_SOURCE = `import { createClient, type SupabaseClient } from "@supabase/supabase-js";

function readRuntimeOverlay(key: string): string | undefined {
  const host = globalThis as unknown as { __SUPACLOUD_RUNTIME_CONFIG__?: Readonly<Record<string, string>> };
  return host.__SUPACLOUD_RUNTIME_CONFIG__?.[key];
}

function readPublicEnv(key: "VITE_SUPABASE_URL" | "VITE_SUPABASE_ANON_KEY"): string {
  const value = readRuntimeOverlay(key) ?? import.meta.env[key];
  if (typeof value !== "string" || !value.trim()) {
    throw new Error(\`Missing public environment variable: \${key}. Run \\\`supacloud dev\\\` (local stack) or \\\`supacloud env pull\\\` (linked project) to populate .env.local.\`);
  }
  return value.trim();
}

function assertNotPrivilegedJwt(token: string): void {
  const parts = token.split(".");
  if (parts.length !== 3 || !parts[1]) return;
  try {
    const decoded = atob(parts[1].replace(/-/g, "+").replace(/_/g, "/"));
    const claims = JSON.parse(decoded) as { role?: unknown };
    if (claims.role === "service_role") {
      throw new Error("Frontend client must never use a privileged admin key");
    }
  } catch (err) {
    if (err instanceof Error && err.message.includes("privileged")) throw err;
  }
}

const supabaseUrl = readPublicEnv("VITE_SUPABASE_URL");
const supabaseAnonKey = readPublicEnv("VITE_SUPABASE_ANON_KEY");
assertNotPrivilegedJwt(supabaseAnonKey);

export const SUPABASE_PUBLIC_URL = supabaseUrl;
export const supabase: SupabaseClient = createClient(supabaseUrl, supabaseAnonKey);

export interface DevPersonaItem {
  readonly label: string;
  readonly tenant_id: string;
  readonly permissions: readonly string[];
  readonly access_token: string;
  readonly refresh_token: string;
}

export async function loadDevPersonas(): Promise<DevPersonaItem[]> {
  if (!import.meta.env.DEV) return [];
  try {
    const res = await fetch(\`\${SUPABASE_PUBLIC_URL.replace(/\\/+$/, "")}/_supacloud/debug/dev-personas\`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    });
    if (!res.ok) return [];
    const data = (await res.json()) as { ok?: unknown; personas?: unknown };
    if (data.ok !== true || !Array.isArray(data.personas)) return [];
    return data.personas.filter((item): item is DevPersonaItem =>
      item !== null
      && typeof item === "object"
      && typeof (item as { access_token?: unknown }).access_token === "string"
      && typeof (item as { refresh_token?: unknown }).refresh_token === "string"
      && typeof (item as { label?: unknown }).label === "string",
    );
  } catch {
    return [];
  }
}

export async function switchDevPersona(persona: DevPersonaItem): Promise<void> {
  const { error } = await supabase.auth.setSession({
    access_token: persona.access_token,
    refresh_token: persona.refresh_token,
  });
  if (error) throw new Error(error.message);
}

const SUPPORTED_OAUTH_PROVIDERS = {
  github: "github",
  google: "google",
  gitlab: "gitlab",
  bitbucket: "bitbucket",
  discord: "discord",
  azure: "azure",
  apple: "apple",
} as const;

export type SupportedOAuthProvider = (typeof SUPPORTED_OAUTH_PROVIDERS)[keyof typeof SUPPORTED_OAUTH_PROVIDERS];

export function getConfiguredOAuthProviders(): readonly SupportedOAuthProvider[] {
  const raw = readRuntimeOverlay("VITE_OAUTH_PROVIDERS") ?? import.meta.env["VITE_OAUTH_PROVIDERS"];
  if (typeof raw !== "string" || !raw.trim()) return [];
  const seen = new Set<SupportedOAuthProvider>();
  for (const part of raw.split(",")) {
    const normalized = part.trim().toLowerCase();
    if (Object.hasOwn(SUPPORTED_OAUTH_PROVIDERS, normalized)) {
      seen.add(SUPPORTED_OAUTH_PROVIDERS[normalized as keyof typeof SUPPORTED_OAUTH_PROVIDERS]);
    }
  }
  return [...seen];
}
`;

function apiClientBridgeSource(): string {
  return `import { QueryClient } from "@tanstack/query-core";
import {
  bindRealtimeInvalidation,
  createQueryAdapter,
  type QueryClientLike,
  type RealtimeChannelLike,
  type RealtimeClientLike,
  type RealtimeInvalidationBridge,
} from "@supacloud/query";
import { createApiClient } from "../../../generated/client";
import { supabase } from "./supabase";

export const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      staleTime: 5_000,
      retry: 1,
    },
  },
});

// TanStack types Query.meta as QueryMeta | undefined while QueryClientLike declares it
// optional, so the structural match needs this single adaptation under exactOptionalPropertyTypes.
const adapterQueryClient = queryClient as unknown as QueryClientLike;

export const apiClient = createApiClient({
  baseUrl: "/api",
  async fetch(input, init) {
    const { data } = await supabase.auth.getSession();
    const token = data.session?.access_token;
    const headers = new Headers(init?.headers);
    if (token && !headers.has("authorization")) {
      headers.set("authorization", \`Bearer \${token}\`);
    }
    return fetch(input, { ...init, headers });
  },
});

export function createUserApi(userKey = "anonymous") {
  return createQueryAdapter(apiClient, {
    keyPrefix: ["app", userKey],
    queryClient: adapterQueryClient,
  });
}

const realtimeBridgeClient: RealtimeClientLike = {
  channel(topic: string): RealtimeChannelLike {
    const ch = supabase.channel(topic);
    const wrapped: RealtimeChannelLike = {
      on(type, filter, callback) {
        ch.on(
          type,
          filter,
          (payload) => callback({
            schema: payload.schema,
            table: payload.table,
            eventType: payload.eventType,
            new: payload.new,
            old: payload.old,
          }),
        );
        return wrapped;
      },
      subscribe(callback) {
        ch.subscribe((status, err) => callback?.(status, err));
        return wrapped;
      },
      unsubscribe() {
        return ch.unsubscribe();
      },
    };
    return wrapped;
  },
};

export function bindSliceRealtime(options: {
  readonly userKey: string;
  readonly schema: string;
  readonly table: string;
  readonly tags: readonly string[];
}): RealtimeInvalidationBridge {
  return bindRealtimeInvalidation({
    realtime: realtimeBridgeClient,
    queryClient: adapterQueryClient,
    keyPrefix: ["app", options.userKey],
    bindings: [
      {
        schema: options.schema,
        table: options.table,
        event: "*",
        tags: options.tags,
      },
    ],
  });
}

export function formatApiError(err: unknown): string {
  if (err && typeof err === "object") {
    const rec = err as Record<string, unknown>;
    const code = typeof rec["code"] === "string" ? rec["code"] : undefined;
    if (code === "AUTHENTICATION_REQUIRED") return "Authentication required — sign in first.";
    if (code === "PERMISSION_DENIED" || code === "COMMAND_REJECTED") return "Permission denied for this operation.";
    if (code === "CONFLICT" || code === "COMMAND_IDEMPOTENCY_CONFLICT") return "Version or idempotency conflict — refresh and retry.";
    if (typeof rec["message"] === "string" && rec["message"]) return rec["message"];
  }
  return err instanceof Error ? err.message : String(err);
}
`;
}

function viteConfigSource(framework: Exclude<FrontendFramework, "none">): string {
  const pluginImport = framework === "react"
    ? 'import react from "@vitejs/plugin-react";'
    : framework === "vue"
      ? 'import vue from "@vitejs/plugin-vue";'
      : 'import { svelte } from "@sveltejs/vite-plugin-svelte";';
  const pluginCall = framework === "react" ? "react()" : framework === "vue" ? "vue()" : "svelte()";
  return `import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { defineConfig, type Plugin } from "vite";
${pluginImport}
import tailwindcss from "@tailwindcss/vite";

const MAX_JS_CHUNK_BYTES = 600 * 1024;
const ALLOWED_BUILD_WARNINGS: ReadonlyArray<{ readonly code: string; readonly reason: string }> = [];

function supacloudWebGovernance(): Plugin {
  const generatedDir = resolve(import.meta.dirname, "../generated");
  const discoveryRoutes: ReadonlyArray<{ readonly route: string; readonly fileName: string; readonly contentType: string }> = [
    { route: "/llms.txt", fileName: "llms.txt", contentType: "text/plain; charset=utf-8" },
    { route: "/.well-known/model-context.json", fileName: ".well-known/model-context.json", contentType: "application/json; charset=utf-8" },
  ];
  return {
    name: "supacloud-web-governance",
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        const pathname = (req.url ?? "/").split("?")[0] ?? "/";
        const hit = discoveryRoutes.find((d) => d.route === pathname);
        if (!hit) return next();
        const filePath = resolve(generatedDir, hit.fileName);
        if (!existsSync(filePath)) return next();
        res.statusCode = 200;
        res.setHeader("Content-Type", hit.contentType);
        res.end(readFileSync(filePath, "utf8"));
      });
    },
    generateBundle(_options, bundle) {
      for (const item of discoveryRoutes) {
        const filePath = resolve(generatedDir, item.fileName);
        if (existsSync(filePath)) {
          this.emitFile({ type: "asset", fileName: item.fileName, source: readFileSync(filePath, "utf8") });
        }
      }
      for (const entry of Object.values(bundle)) {
        if (entry.type === "chunk" && /\\.(?:m?js)$/i.test(entry.fileName)) {
          const bytes = Buffer.byteLength(entry.code, "utf8");
          if (bytes > MAX_JS_CHUNK_BYTES) {
            this.error(\`JS chunk size budget exceeded: \${entry.fileName} (\${Math.round(bytes / 1024)} KiB > \${Math.round(MAX_JS_CHUNK_BYTES / 1024)} KiB)\`);
          }
        }
      }
    },
  };
}

export default defineConfig({
  plugins: [${pluginCall}, tailwindcss(), supacloudWebGovernance()],
  build: {
    chunkSizeWarningLimit: 600,
    rollupOptions: {
      onwarn(warning) {
        const code = warning.code ?? "UNKNOWN_WARNING";
        const allowed = ALLOWED_BUILD_WARNINGS.find((item) => item.code === code);
        if (allowed) {
          console.warn(\`[supacloud:allowed-warning] \${code}: \${warning.message} (reason: \${allowed.reason})\`);
          return;
        }
        throw new Error(\`[supacloud:strict-build-warning] Unallowed build warning (\${code}): \${warning.message}\`);
      },
    },
  },
  server: {
    proxy: {
      "/api": {
        target: "http://127.0.0.1:3000",
        changeOrigin: true,
        rewrite: (path) => path.replace(/^\\/api/, "") || "/",
      },
    },
  },
});
`;
}

export function webDirectoryFiles(
  name: string,
  framework: Exclude<FrontendFramework, "none">,
  sdkDependencies: StarterSdkDependencies,
): Record<string, string> {
  const frameworkDeps: Record<string, string> = framework === "react"
    ? { react: "^19.0.0", "react-dom": "^19.0.0" }
    : framework === "vue"
      ? { vue: "^3.5.13" }
      : {};
  const frameworkDevDeps: Record<string, string> = framework === "react"
    ? {
        "@types/react": "^19.0.0",
        "@types/react-dom": "^19.0.0",
        "@vitejs/plugin-react": "^4.3.4",
      }
    : framework === "vue"
      ? {
          "@vitejs/plugin-vue": "^5.2.1",
          "vue-tsc": "^2.2.0",
        }
      : {
          "@sveltejs/vite-plugin-svelte": "^5.0.3",
          "@sveltejs/ts-content-mapper": "^0.2.0",
          svelte: "^5.19.0",
          "svelte-check": "^4.8.0",
        };
  const typecheckCmd = framework === "react"
    ? "tsc --noEmit"
    : framework === "vue"
      ? "vue-tsc --noEmit"
      : "svelte-check --tsconfig ./tsconfig.json";

  const shared: Record<string, string> = {
    "web/package.json": json({
      name: `${name}-web`,
      version: "0.0.0",
      private: true,
      type: "module",
      scripts: {
        dev: "vite",
        build: "vite build",
        preview: "vite preview",
        typecheck: typecheckCmd,
      },
      dependencies: {
        "@supabase/supabase-js": sdkDependencies["@supabase/supabase-js"],
        "@supacloud/query": "^0.8.0",
        "@tanstack/query-core": "^5.104.2",
        ...frameworkDeps,
      },
      devDependencies: {
        "@tailwindcss/vite": "^4.0.0",
        tailwindcss: "^4.0.0",
        // vue-tsc drives the classic TypeScript compiler API (typescript/lib/tsc), which TypeScript 7 no longer ships.
        typescript: framework === "vue" ? "~6.0.3" : "7.1.2",
        vite: "^6.0.0",
        ...frameworkDevDeps,
      },
    }),
    "web/tsconfig.json": json({
      compilerOptions: {
        target: "ES2022",
        module: "ESNext",
        moduleResolution: "bundler",
        ...(framework === "react" ? { jsx: "react-jsx" } : {}),
        strict: true,
        skipLibCheck: true,
        noUncheckedIndexedAccess: true,
        exactOptionalPropertyTypes: true,
        noImplicitOverride: true,
        noPropertyAccessFromIndexSignature: true,
        useUnknownInCatchVariables: true,
        noEmit: true,
        types: ["vite/client"],
      },
      include: ["src/**/*.ts", "src/**/*.tsx", "src/**/*.vue", "src/**/*.svelte", "../generated/client.ts"],
      ...(framework === "svelte"
        ? { contentMappers: [{ package: "@sveltejs/ts-content-mapper", extensions: [".svelte"] }] }
        : {}),
    }),
    "web/vite.config.ts": viteConfigSource(framework),
    ...(framework === "svelte"
      ? {
          "web/svelte.config.js": `import { vitePreprocess } from "@sveltejs/vite-plugin-svelte";\n\nexport default {\n  preprocess: vitePreprocess(),\n};\n`,
        }
      : {}),
    "web/index.html": `<!doctype html>
<html lang="en">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <title>${name}</title>
  </head>
  <body class="bg-slate-950 text-slate-100 antialiased">
    <div id="root"></div>
    <script type="module" src="/src/${framework === "react" ? "main.tsx" : "main.ts"}"></script>
  </body>
</html>
`,
    "web/src/styles/tokens.css": DESIGN_TOKENS_CSS,
    "web/src/index.css": `@import "tailwindcss";\n@import "./styles/tokens.css";\n`,
    "web/src/lib/preview-telemetry.ts": PREVIEW_TELEMETRY_SOURCE,
    "web/src/lib/ui-primitives.ts": UI_PRIMITIVES_SOURCE,
    "web/src/lib/supabase.ts": BROWSER_SUPABASE_CLIENT_SOURCE,
    "web/src/lib/api.ts": apiClientBridgeSource(),
    "web/src/features/registry.ts": framework === "react"
      ? `import type { ComponentType } from "react";

export interface SlicePanelRegistration {
  readonly slug: string;
  readonly title: string;
  readonly component?: ComponentType<{ readonly userKey: string }>;
  readonly load?: () => Promise<ComponentType<{ readonly userKey: string }>>;
}

export const SLICE_PANELS: readonly SlicePanelRegistration[] = [
];
`
      : `import type { Component } from ${JSON.stringify(framework)};

export interface SlicePanelRegistration {
  readonly slug: string;
  readonly title: string;
  readonly component?: Component<{ readonly userKey: string }>;
  readonly load?: () => Promise<Component<{ readonly userKey: string }>>;
}

export const SLICE_PANELS: readonly SlicePanelRegistration[] = [
];
`,
  };

  if (framework === "react") {
    return {
      ...shared,
      "web/src/main.tsx": `import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "./index.css";
import { App } from "./App";
import { installPreviewTelemetryBridge } from "./lib/preview-telemetry";

installPreviewTelemetryBridge();

const rootEl = document.getElementById("root");
if (!rootEl) throw new Error("Missing #root mount element");

createRoot(rootEl).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
`,
      "web/src/components/AuthShell.tsx": `import { useEffect, useState, type FormEvent, type ReactNode } from "react";
import type { Session } from "@supabase/supabase-js";
import {
  getConfiguredOAuthProviders,
  loadDevPersonas,
  supabase,
  switchDevPersona,
  type DevPersonaItem,
  type SupportedOAuthProvider,
} from "../lib/supabase";

const OAUTH_PROVIDERS = getConfiguredOAuthProviders();

export function AuthShell({ children }: { children: (session: Session) => ReactNode }) {
  const [session, setSession] = useState<Session | null>(null);
  const [loading, setLoading] = useState(true);
  const [mode, setMode] = useState<"signin" | "signup" | "reset">("signin");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [info, setInfo] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [personas, setPersonas] = useState<DevPersonaItem[]>([]);

  useEffect(() => {
    let active = true;
    void supabase.auth.getSession().then(({ data }) => {
      if (!active) return;
      setSession(data.session ?? null);
      setLoading(false);
    });
    if (import.meta.env.DEV) {
      void loadDevPersonas().then((list) => {
        if (active) setPersonas(list);
      });
    }
    const { data } = supabase.auth.onAuthStateChange((_ev, next) => {
      setSession(next);
      setLoading(false);
    });
    return () => {
      active = false;
      data.subscription.unsubscribe();
    };
  }, []);

  async function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setError(null);
    setInfo(null);
    setSubmitting(true);
    try {
      if (mode === "reset") {
        const res = await supabase.auth.resetPasswordForEmail(email, { redirectTo: window.location.origin });
        if (res.error) setError(res.error.message);
        else setInfo("Password reset instructions sent if this email exists.");
        return;
      }
      const res = mode === "signin"
        ? await supabase.auth.signInWithPassword({ email, password })
        : await supabase.auth.signUp({ email, password });
      if (res.error) setError(res.error.message);
    } finally {
      setSubmitting(false);
    }
  }

  async function handleOAuthSignIn(provider: SupportedOAuthProvider) {
    setError(null);
    setInfo(null);
    const { error: oauthErr } = await supabase.auth.signInWithOAuth({
      provider,
      options: { redirectTo: window.location.origin },
    });
    if (oauthErr) setError(oauthErr.message);
  }

  async function handleSwitchPersona(persona: DevPersonaItem) {
    setError(null);
    setInfo(null);
    try {
      await switchDevPersona(persona);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }

  const personaBar = import.meta.env.DEV && personas.length > 0 ? (
    <div className="flex flex-wrap items-center gap-1.5" data-testid="dev-persona-switcher">
      <span className="text-[11px] uppercase tracking-wide text-amber-300/80">Dev Persona:</span>
      {personas.map((persona) => (
        <button
          key={persona.label}
          type="button"
          data-testid={\`dev-persona-\${persona.label}\`}
          onClick={() => void handleSwitchPersona(persona)}
          className="rounded border border-amber-500/30 bg-amber-500/10 px-2 py-0.5 text-xs text-amber-200 hover:bg-amber-500/20"
        >
          {persona.label} ({persona.tenant_id})
        </button>
      ))}
    </div>
  ) : null;

  if (loading) return <div className="min-h-screen flex items-center justify-center text-slate-400">Loading...</div>;
  if (!session) {
    return (
      <div className="min-h-screen flex items-center justify-center px-4">
        <div className="w-full max-w-md rounded-2xl border border-slate-800 bg-slate-900 p-6 shadow-xl space-y-4">
          <h1 className="text-xl font-semibold text-white">
            {mode === "signin" ? "Sign in" : mode === "signup" ? "Create account" : "Reset password"}
          </h1>
          {personaBar}
          <form onSubmit={(e) => void onSubmit(e)} className="space-y-3">
            <input type="email" required value={email} onChange={(e) => setEmail(e.target.value)} placeholder="you@example.com" className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-sm text-white" />
            {mode !== "reset" && (
              <input type="password" required minLength={6} value={password} onChange={(e) => setPassword(e.target.value)} placeholder="Password" className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-sm text-white" />
            )}
            {error && <p className="text-xs text-rose-300">{error}</p>}
            {info && <p className="text-xs text-emerald-300">{info}</p>}
            <button type="submit" disabled={submitting} className="w-full rounded-lg bg-emerald-500 px-4 py-2 text-sm font-medium text-slate-950">
              {submitting ? "Working..." : mode === "signin" ? "Sign in" : mode === "signup" ? "Sign up" : "Send reset link"}
            </button>
          </form>
          {OAUTH_PROVIDERS.length > 0 && (
            <div className="space-y-2 border-t border-slate-800 pt-3" data-testid="oauth-providers">
              <div className="flex flex-wrap gap-2">
                {OAUTH_PROVIDERS.map((provider) => (
                  <button
                    key={provider}
                    type="button"
                    onClick={() => void handleOAuthSignIn(provider)}
                    className="flex-1 rounded-lg border border-slate-700 bg-slate-950 px-3 py-1.5 text-xs text-slate-200 hover:bg-slate-800"
                  >
                    Continue with {provider}
                  </button>
                ))}
              </div>
            </div>
          )}
          <div className="flex items-center justify-between text-xs text-slate-400">
            <button type="button" onClick={() => setMode(mode === "signin" ? "signup" : "signin")}>
              {mode === "signin" ? "Need an account? Sign up" : "Back to sign in"}
            </button>
            <button type="button" onClick={() => setMode(mode === "reset" ? "signin" : "reset")}>
              {mode === "reset" ? "Cancel reset" : "Forgot password?"}
            </button>
          </div>
        </div>
      </div>
    );
  }
  return (
    <div className="min-h-screen">
      <header className="border-b border-slate-800 bg-slate-900/70 px-4 py-3 flex flex-wrap items-center justify-between gap-3 max-w-5xl mx-auto">
        <span className="text-sm font-semibold text-white">${name}</span>
        {personaBar}
        <button type="button" onClick={() => void supabase.auth.signOut()} className="rounded border border-slate-700 px-2.5 py-1 text-xs text-slate-200">
          Sign out ({session.user.email})
        </button>
      </header>
      <main className="mx-auto max-w-5xl px-4 py-6">{children(session)}</main>
    </div>
  );
}
`,
      "web/src/App.tsx": `import { useEffect, useState } from "react";
import type { Session } from "@supabase/supabase-js";
import { AuthShell } from "./components/AuthShell";
import { SLICE_PANELS } from "./features/registry";
import { apiClient } from "./lib/api";
import { buildSliceHashRoute, parseSliceHashRoute } from "./lib/ui-primitives";

function readSlugFromHash(): string {
  return parseSliceHashRoute(window.location.hash, SLICE_PANELS[0]?.slug ?? "").slug;
}

function Workspace({ session }: { session: Session }) {
  const [health, setHealth] = useState<string>("checking...");
  const [activeSlug, setActiveSlug] = useState<string>(() => readSlugFromHash());

  useEffect(() => {
    let active = true;
    void apiClient.health.health.query({}).then((res) => {
      if (active) setHealth(res.ok ? "API healthy" : "API degraded");
    }).catch(() => {
      if (active) setHealth("API offline");
    });
    const onHash = () => setActiveSlug(readSlugFromHash());
    window.addEventListener("hashchange", onHash);
    return () => {
      active = false;
      window.removeEventListener("hashchange", onHash);
    };
  }, []);

  const activePanel = SLICE_PANELS.find((entry) => entry.slug === activeSlug) ?? SLICE_PANELS[0];
  const [loadedPanel, setLoadedPanel] = useState<{ slug: string; comp: NonNullable<typeof activePanel>["component"] } | null>(null);

  useEffect(() => {
    if (!activePanel || activePanel.component || !activePanel.load) return;
    let alive = true;
    const slug = activePanel.slug;
    void activePanel.load().then((comp) => {
      if (alive) setLoadedPanel({ slug, comp });
    });
    return () => { alive = false; };
  }, [activePanel]);

  const ActiveComponent = activePanel?.component ?? (loadedPanel?.slug === activePanel?.slug ? loadedPanel?.comp : undefined);

  function selectPanel(slug: string) {
    setActiveSlug(slug);
    window.location.hash = buildSliceHashRoute(slug);
  }

  return (
    <section className="space-y-4">
      <div className="rounded-xl border border-slate-800 bg-slate-900 p-4 flex items-center justify-between">
        <div>
          <h2 className="text-base font-semibold text-white">SupaCloud Full-Stack Workspace</h2>
          <p className="text-xs text-slate-400">User: {session.user.email} · Strict Command Ledger + RLS</p>
        </div>
        <span data-testid="api-health-badge" className="rounded-full bg-emerald-500/15 px-3 py-1 text-xs text-emerald-300">{health}</span>
      </div>
      {SLICE_PANELS.length > 0 ? (
        <div className="grid gap-4 md:grid-cols-[200px_1fr]">
          <aside data-testid="workspace-sidebar" className="flex md:flex-col gap-1.5 rounded-xl border border-slate-800 bg-slate-900/60 p-2 h-fit">
            {SLICE_PANELS.map((panel) => (
              <button
                key={panel.slug}
                type="button"
                data-testid={\`nav-slice-\${panel.slug}\`}
                onClick={() => selectPanel(panel.slug)}
                className={\`rounded-lg border px-3 py-2 text-left text-xs font-medium \${
                  panel.slug === activePanel?.slug
                    ? "border-emerald-500 bg-emerald-500/15 text-emerald-200"
                    : "border-transparent text-slate-300 hover:bg-slate-800/70"
                }\`}
              >
                {panel.title}
              </button>
            ))}
          </aside>
          <div className="min-w-0">
            {ActiveComponent && activePanel && (
              <ActiveComponent key={\`\${activePanel.slug}:\${session.user.id}\`} userKey={session.user.id} />
            )}
          </div>
        </div>
      ) : (
        <div className="rounded-xl border border-dashed border-slate-800 bg-slate-900/40 p-6 text-xs text-slate-400">
          Generate a ZModel slice with <code>supacloud app generate --kind slice --model Item --permission items:write --register-in src/app.module.ts</code> to auto-mount panels here.
        </div>
      )}
    </section>
  );
}

export function App() {
  return <AuthShell>{(session) => <Workspace session={session} />}</AuthShell>;
}
`,
    };
  }

  if (framework === "vue") {
    return {
      ...shared,
      "web/src/main.ts": `import { createApp } from "vue";
import "./index.css";
import App from "./App.vue";
import { installPreviewTelemetryBridge } from "./lib/preview-telemetry";

installPreviewTelemetryBridge();
createApp(App).mount("#root");
`,
      "web/src/components/AuthShell.vue": `<script setup lang="ts">
import { onMounted, onUnmounted, ref } from "vue";
import type { Session } from "@supabase/supabase-js";
import {
  getConfiguredOAuthProviders,
  loadDevPersonas,
  supabase,
  switchDevPersona,
  type DevPersonaItem,
  type SupportedOAuthProvider,
} from "../lib/supabase";

const isDev = import.meta.env.DEV;
const oauthProviders = getConfiguredOAuthProviders();
const session = ref<Session | null>(null);
const loading = ref(true);
const mode = ref<"signin" | "signup" | "reset">("signin");
const email = ref("");
const password = ref("");
const error = ref<string | null>(null);
const info = ref<string | null>(null);
const submitting = ref(false);
const personas = ref<DevPersonaItem[]>([]);
let unsubscribeAuth: (() => void) | null = null;

onMounted(async () => {
  const { data } = await supabase.auth.getSession();
  session.value = data.session ?? null;
  loading.value = false;
  if (isDev) {
    personas.value = await loadDevPersonas();
  }
  const { data: listener } = supabase.auth.onAuthStateChange((_ev, next) => {
    session.value = next;
    loading.value = false;
  });
  unsubscribeAuth = () => listener.subscription.unsubscribe();
});

onUnmounted(() => {
  unsubscribeAuth?.();
});

async function onSubmit() {
  error.value = null;
  info.value = null;
  submitting.value = true;
  try {
    if (mode.value === "reset") {
      const res = await supabase.auth.resetPasswordForEmail(email.value, { redirectTo: window.location.origin });
      if (res.error) error.value = res.error.message;
      else info.value = "Password reset instructions sent if this email exists.";
      return;
    }
    const res = mode.value === "signin"
      ? await supabase.auth.signInWithPassword({ email: email.value, password: password.value })
      : await supabase.auth.signUp({ email: email.value, password: password.value });
    if (res.error) error.value = res.error.message;
  } finally {
    submitting.value = false;
  }
}

async function handleOAuthSignIn(provider: SupportedOAuthProvider) {
  error.value = null;
  info.value = null;
  const { error: oauthErr } = await supabase.auth.signInWithOAuth({
    provider,
    options: { redirectTo: window.location.origin },
  });
  if (oauthErr) error.value = oauthErr.message;
}

async function handleSwitchPersona(persona: DevPersonaItem) {
  error.value = null;
  info.value = null;
  try {
    await switchDevPersona(persona);
  } catch (err) {
    error.value = err instanceof Error ? err.message : String(err);
  }
}
</script>

<template>
  <div v-if="loading" class="min-h-screen flex items-center justify-center text-slate-400">Loading...</div>
  <div v-else-if="!session" class="min-h-screen flex items-center justify-center px-4">
    <div class="w-full max-w-md rounded-2xl border border-slate-800 bg-slate-900 p-6 shadow-xl space-y-4">
      <h1 class="text-xl font-semibold text-white">{{ mode === "signin" ? "Sign in" : mode === "signup" ? "Create account" : "Reset password" }}</h1>
      <div v-if="isDev && personas.length > 0" class="flex flex-wrap items-center gap-1.5" data-testid="dev-persona-switcher">
        <span class="text-[11px] uppercase tracking-wide text-amber-300/80">Dev Persona:</span>
        <button
          v-for="persona in personas"
          :key="persona.label"
          type="button"
          :data-testid="'dev-persona-' + persona.label"
          @click="handleSwitchPersona(persona)"
          class="rounded border border-amber-500/30 bg-amber-500/10 px-2 py-0.5 text-xs text-amber-200 hover:bg-amber-500/20"
        >
          {{ persona.label }} ({{ persona.tenant_id }})
        </button>
      </div>
      <form @submit.prevent="onSubmit" class="space-y-3">
        <input v-model="email" type="email" required placeholder="you@example.com" class="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-sm text-white" />
        <input v-if="mode !== 'reset'" v-model="password" type="password" required minlength="6" placeholder="Password" class="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-sm text-white" />
        <p v-if="error" class="text-xs text-rose-300">{{ error }}</p>
        <p v-if="info" class="text-xs text-emerald-300">{{ info }}</p>
        <button type="submit" :disabled="submitting" class="w-full rounded-lg bg-emerald-500 px-4 py-2 text-sm font-medium text-slate-950">
          {{ submitting ? "Working..." : mode === "signin" ? "Sign in" : mode === "signup" ? "Sign up" : "Send reset link" }}
        </button>
      </form>
      <div v-if="oauthProviders.length > 0" class="space-y-2 border-t border-slate-800 pt-3" data-testid="oauth-providers">
        <div class="flex flex-wrap gap-2">
          <button
            v-for="provider in oauthProviders"
            :key="provider"
            type="button"
            @click="handleOAuthSignIn(provider)"
            class="flex-1 rounded-lg border border-slate-700 bg-slate-950 px-3 py-1.5 text-xs text-slate-200 hover:bg-slate-800"
          >
            Continue with {{ provider }}
          </button>
        </div>
      </div>
      <div class="flex items-center justify-between text-xs text-slate-400">
        <button type="button" @click="mode = mode === 'signin' ? 'signup' : 'signin'">
          {{ mode === "signin" ? "Need an account? Sign up" : "Back to sign in" }}
        </button>
        <button type="button" @click="mode = mode === 'reset' ? 'signin' : 'reset'">
          {{ mode === "reset" ? "Cancel reset" : "Forgot password?" }}
        </button>
      </div>
    </div>
  </div>
  <div v-else class="min-h-screen">
    <header class="border-b border-slate-800 bg-slate-900/70 px-4 py-3 flex flex-wrap items-center justify-between gap-3 max-w-5xl mx-auto">
      <span class="text-sm font-semibold text-white">${name}</span>
      <div v-if="isDev && personas.length > 0" class="flex flex-wrap items-center gap-1.5" data-testid="dev-persona-switcher">
        <span class="text-[11px] uppercase tracking-wide text-amber-300/80">Dev Persona:</span>
        <button
          v-for="persona in personas"
          :key="persona.label"
          type="button"
          :data-testid="'dev-persona-' + persona.label"
          @click="handleSwitchPersona(persona)"
          class="rounded border border-amber-500/30 bg-amber-500/10 px-2 py-0.5 text-xs text-amber-200 hover:bg-amber-500/20"
        >
          {{ persona.label }} ({{ persona.tenant_id }})
        </button>
      </div>
      <button type="button" @click="supabase.auth.signOut()" class="rounded border border-slate-700 px-2.5 py-1 text-xs text-slate-200">
        Sign out ({{ session.user.email }})
      </button>
    </header>
    <main class="mx-auto max-w-5xl px-4 py-6">
      <slot :session="session" />
    </main>
  </div>
</template>
`,
      "web/src/App.vue": `<script setup lang="ts">
import { computed, defineAsyncComponent, onMounted, onUnmounted, ref } from "vue";
import AuthShell from "./components/AuthShell.vue";
import { SLICE_PANELS } from "./features/registry";
import { apiClient } from "./lib/api";
import { buildSliceHashRoute, parseSliceHashRoute } from "./lib/ui-primitives";

function readSlugFromHash(): string {
  return parseSliceHashRoute(window.location.hash, SLICE_PANELS[0]?.slug ?? "").slug;
}

const health = ref("checking...");
const activeSlug = ref(readSlugFromHash());
const activePanel = computed(() => SLICE_PANELS.find((entry) => entry.slug === activeSlug.value) ?? SLICE_PANELS[0]);
const activeComponent = computed(() => {
  const panel = activePanel.value;
  if (!panel) return null;
  if (panel.component) return panel.component;
  return panel.load ? defineAsyncComponent(panel.load) : null;
});

function selectPanel(slug: string) {
  activeSlug.value = slug;
  window.location.hash = buildSliceHashRoute(slug);
}

function onHashChange() {
  activeSlug.value = readSlugFromHash();
}

onMounted(async () => {
  window.addEventListener("hashchange", onHashChange);
  try {
    const res = await apiClient.health.health.query({});
    health.value = res.ok ? "API healthy" : "API degraded";
  } catch {
    health.value = "API offline";
  }
});

onUnmounted(() => {
  window.removeEventListener("hashchange", onHashChange);
});
</script>

<template>
  <AuthShell v-slot="{ session }">
    <section class="space-y-4">
      <div class="rounded-xl border border-slate-800 bg-slate-900 p-4 flex items-center justify-between">
        <div>
          <h2 class="text-base font-semibold text-white">SupaCloud Full-Stack Workspace (Vue)</h2>
          <p class="text-xs text-slate-400">User: {{ session.user.email }} · Strict Command Ledger + RLS</p>
        </div>
        <span data-testid="api-health-badge" class="rounded-full bg-emerald-500/15 px-3 py-1 text-xs text-emerald-300">{{ health }}</span>
      </div>
      <div v-if="SLICE_PANELS.length > 0" class="grid gap-4 md:grid-cols-[200px_1fr]">
        <aside data-testid="workspace-sidebar" class="flex md:flex-col gap-1.5 rounded-xl border border-slate-800 bg-slate-900/60 p-2 h-fit">
          <button
            v-for="panel in SLICE_PANELS"
            :key="panel.slug"
            type="button"
            :data-testid="'nav-slice-' + panel.slug"
            @click="selectPanel(panel.slug)"
            :class="[
              'rounded-lg border px-3 py-2 text-left text-xs font-medium',
              panel.slug === activePanel?.slug
                ? 'border-emerald-500 bg-emerald-500/15 text-emerald-200'
                : 'border-transparent text-slate-300 hover:bg-slate-800/70',
            ]"
          >
            {{ panel.title }}
          </button>
        </aside>
        <div class="min-w-0">
          <component v-if="activePanel && activeComponent" :is="activeComponent" :key="activePanel.slug + ':' + session.user.id" :userKey="session.user.id" />
        </div>
      </div>
      <div v-else class="rounded-xl border border-dashed border-slate-800 bg-slate-900/40 p-6 text-xs text-slate-400">
        Generate a ZModel slice with <code>supacloud app generate --kind slice --model Item --permission items:write --register-in src/app.module.ts</code> to auto-mount panels here.
      </div>
    </section>
  </AuthShell>
</template>
`,
    };
  }

  // Svelte 5
  return {
    ...shared,
    "web/src/main.ts": `import { mount } from "svelte";
import "./index.css";
import App from "./App.svelte";
import { installPreviewTelemetryBridge } from "./lib/preview-telemetry";

installPreviewTelemetryBridge();

const target = document.getElementById("root");
if (!target) throw new Error("Missing #root mount element");

mount(App, { target });
`,
    "web/src/components/AuthShell.svelte": `<script lang="ts">
import { onMount, type Snippet } from "svelte";
import type { Session } from "@supabase/supabase-js";
import {
  getConfiguredOAuthProviders,
  loadDevPersonas,
  supabase,
  switchDevPersona,
  type DevPersonaItem,
  type SupportedOAuthProvider,
} from "../lib/supabase";

const isDev = import.meta.env.DEV;
const oauthProviders = getConfiguredOAuthProviders();
let { children }: { children: Snippet<[Session]> } = $props();
let session = $state<Session | null>(null);
let loading = $state(true);
let mode = $state<"signin" | "signup" | "reset">("signin");
let email = $state("");
let password = $state("");
let error = $state<string | null>(null);
let info = $state<string | null>(null);
let submitting = $state(false);
let personas = $state<DevPersonaItem[]>([]);

onMount(() => {
  let active = true;
  void supabase.auth.getSession().then(({ data }) => {
    if (!active) return;
    session = data.session ?? null;
    loading = false;
  });
  if (isDev) {
    void loadDevPersonas().then((list) => {
      if (active) personas = list;
    });
  }
  const { data: listener } = supabase.auth.onAuthStateChange((_ev, next) => {
    session = next;
    loading = false;
  });
  return () => {
    active = false;
    listener.subscription.unsubscribe();
  };
});

async function onSubmit(event: SubmitEvent) {
  event.preventDefault();
  error = null;
  info = null;
  submitting = true;
  try {
    if (mode === "reset") {
      const res = await supabase.auth.resetPasswordForEmail(email, { redirectTo: window.location.origin });
      if (res.error) error = res.error.message;
      else info = "Password reset instructions sent if this email exists.";
      return;
    }
    const res = mode === "signin"
      ? await supabase.auth.signInWithPassword({ email, password })
      : await supabase.auth.signUp({ email, password });
    if (res.error) error = res.error.message;
  } finally {
    submitting = false;
  }
}

async function handleOAuthSignIn(provider: SupportedOAuthProvider) {
  error = null;
  info = null;
  const { error: oauthErr } = await supabase.auth.signInWithOAuth({
    provider,
    options: { redirectTo: window.location.origin },
  });
  if (oauthErr) error = oauthErr.message;
}

async function handleSwitchPersona(persona: DevPersonaItem) {
  error = null;
  info = null;
  try {
    await switchDevPersona(persona);
  } catch (err) {
    error = err instanceof Error ? err.message : String(err);
  }
}
</script>

{#if loading}
  <div class="min-h-screen flex items-center justify-center text-slate-400">Loading...</div>
{:else if !session}
  <div class="min-h-screen flex items-center justify-center px-4">
    <div class="w-full max-w-md rounded-2xl border border-slate-800 bg-slate-900 p-6 shadow-xl space-y-4">
      <h1 class="text-xl font-semibold text-white">{mode === "signin" ? "Sign in" : mode === "signup" ? "Create account" : "Reset password"}</h1>
      {#if isDev && personas.length > 0}
        <div class="flex flex-wrap items-center gap-1.5" data-testid="dev-persona-switcher">
          <span class="text-[11px] uppercase tracking-wide text-amber-300/80">Dev Persona:</span>
          {#each personas as persona (persona.label)}
            <button type="button" data-testid={"dev-persona-" + persona.label} onclick={() => void handleSwitchPersona(persona)} class="rounded border border-amber-500/30 bg-amber-500/10 px-2 py-0.5 text-xs text-amber-200 hover:bg-amber-500/20">
              {persona.label} ({persona.tenant_id})
            </button>
          {/each}
        </div>
      {/if}
      <form onsubmit={onSubmit} class="space-y-3">
        <input bind:value={email} type="email" required placeholder="you@example.com" class="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-sm text-white" />
        {#if mode !== "reset"}
          <input bind:value={password} type="password" required minlength={6} placeholder="Password" class="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-sm text-white" />
        {/if}
        {#if error}<p class="text-xs text-rose-300">{error}</p>{/if}
        {#if info}<p class="text-xs text-emerald-300">{info}</p>{/if}
        <button type="submit" disabled={submitting} class="w-full rounded-lg bg-emerald-500 px-4 py-2 text-sm font-medium text-slate-950">
          {submitting ? "Working..." : mode === "signin" ? "Sign in" : mode === "signup" ? "Sign up" : "Send reset link"}
        </button>
      </form>
      {#if oauthProviders.length > 0}
        <div class="space-y-2 border-t border-slate-800 pt-3" data-testid="oauth-providers">
          <div class="flex flex-wrap gap-2">
            {#each oauthProviders as provider (provider)}
              <button type="button" onclick={() => void handleOAuthSignIn(provider)} class="flex-1 rounded-lg border border-slate-700 bg-slate-950 px-3 py-1.5 text-xs text-slate-200 hover:bg-slate-800">
                Continue with {provider}
              </button>
            {/each}
          </div>
        </div>
      {/if}
      <div class="flex items-center justify-between text-xs text-slate-400">
        <button type="button" onclick={() => { mode = mode === "signin" ? "signup" : "signin"; }}>
          {mode === "signin" ? "Need an account? Sign up" : "Back to sign in"}
        </button>
        <button type="button" onclick={() => { mode = mode === "reset" ? "signin" : "reset"; }}>
          {mode === "reset" ? "Cancel reset" : "Forgot password?"}
        </button>
      </div>
    </div>
  </div>
{:else}
  <div class="min-h-screen">
    <header class="border-b border-slate-800 bg-slate-900/70 px-4 py-3 flex flex-wrap items-center justify-between gap-3 max-w-5xl mx-auto">
      <span class="text-sm font-semibold text-white">${name}</span>
      {#if isDev && personas.length > 0}
        <div class="flex flex-wrap items-center gap-1.5" data-testid="dev-persona-switcher">
          <span class="text-[11px] uppercase tracking-wide text-amber-300/80">Dev Persona:</span>
          {#each personas as persona (persona.label)}
            <button type="button" data-testid={"dev-persona-" + persona.label} onclick={() => void handleSwitchPersona(persona)} class="rounded border border-amber-500/30 bg-amber-500/10 px-2 py-0.5 text-xs text-amber-200 hover:bg-amber-500/20">
              {persona.label} ({persona.tenant_id})
            </button>
          {/each}
        </div>
      {/if}
      <button type="button" onclick={() => void supabase.auth.signOut()} class="rounded border border-slate-700 px-2.5 py-1 text-xs text-slate-200">
        Sign out ({session.user.email})
      </button>
    </header>
    <main class="mx-auto max-w-5xl px-4 py-6">
      {@render children(session)}
    </main>
  </div>
{/if}
`,
    "web/src/App.svelte": `<script lang="ts">
import { onMount } from "svelte";
import AuthShell from "./components/AuthShell.svelte";
import { SLICE_PANELS } from "./features/registry";
import { apiClient } from "./lib/api";
import { buildSliceHashRoute, parseSliceHashRoute } from "./lib/ui-primitives";

function readSlugFromHash(): string {
  return parseSliceHashRoute(window.location.hash, SLICE_PANELS[0]?.slug ?? "").slug;
}

let health = $state("checking...");
let activeSlug = $state(readSlugFromHash());
let activePanel = $derived(SLICE_PANELS.find((entry) => entry.slug === activeSlug) ?? SLICE_PANELS[0]);
let lazyComponent = $state<{ slug: string; comp: NonNullable<typeof activePanel>["component"] } | null>(null);

$effect(() => {
  const panel = activePanel;
  if (!panel || panel.component || !panel.load) return;
  let alive = true;
  const slug = panel.slug;
  void panel.load().then((comp) => {
    if (alive) lazyComponent = { slug, comp };
  });
  return () => { alive = false; };
});

let resolvedPanelComponent = $derived(
  activePanel?.component ?? (lazyComponent?.slug === activePanel?.slug ? lazyComponent?.comp : undefined),
);

function selectPanel(slug: string) {
  activeSlug = slug;
  window.location.hash = buildSliceHashRoute(slug);
}

onMount(() => {
  let active = true;
  void apiClient.health.health.query({}).then((res) => {
    if (active) health = res.ok ? "API healthy" : "API degraded";
  }).catch(() => {
    if (active) health = "API offline";
  });
  const onHash = () => { activeSlug = readSlugFromHash(); };
  window.addEventListener("hashchange", onHash);
  return () => {
    active = false;
    window.removeEventListener("hashchange", onHash);
  };
});
</script>

<AuthShell>
  {#snippet children(session)}
    <section class="space-y-4">
      <div class="rounded-xl border border-slate-800 bg-slate-900 p-4 flex items-center justify-between">
        <div>
          <h2 class="text-base font-semibold text-white">SupaCloud Full-Stack Workspace (Svelte)</h2>
          <p class="text-xs text-slate-400">User: {session.user.email} · Strict Command Ledger + RLS</p>
        </div>
        <span data-testid="api-health-badge" class="rounded-full bg-emerald-500/15 px-3 py-1 text-xs text-emerald-300">{health}</span>
      </div>
      {#if SLICE_PANELS.length > 0}
        <div class="grid gap-4 md:grid-cols-[200px_1fr]">
          <aside data-testid="workspace-sidebar" class="flex md:flex-col gap-1.5 rounded-xl border border-slate-800 bg-slate-900/60 p-2 h-fit">
            {#each SLICE_PANELS as panel (panel.slug)}
              <button
                type="button"
                data-testid={"nav-slice-" + panel.slug}
                onclick={() => selectPanel(panel.slug)}
                class={\`rounded-lg border px-3 py-2 text-left text-xs font-medium \${
                  panel.slug === activePanel?.slug
                    ? "border-emerald-500 bg-emerald-500/15 text-emerald-200"
                    : "border-transparent text-slate-300 hover:bg-slate-800/70"
                }\`}
              >
                {panel.title}
              </button>
            {/each}
          </aside>
          <div class="min-w-0">
            {#if activePanel && resolvedPanelComponent}
              {#key activePanel.slug + ":" + session.user.id}
                {@const ActivePanel = resolvedPanelComponent}
                <ActivePanel userKey={session.user.id} />
              {/key}
            {/if}
          </div>
        </div>
      {:else}
        <div class="rounded-xl border border-dashed border-slate-800 bg-slate-900/40 p-6 text-xs text-slate-400">
          Generate a ZModel slice with <code>supacloud app generate --kind slice --model Item --permission items:write --register-in src/app.module.ts</code> to auto-mount panels here.
        </div>
      {/if}
    </section>
  {/snippet}
</AuthShell>
`,
  };
}

function uiFieldTsType(field: SliceUiFieldSpec): string {
  if (field.enumOptions && field.enumOptions.length > 0) {
    return field.enumOptions.map((val) => JSON.stringify(val)).join(" | ");
  }
  if (!field.array && (field.typeName === "Int" || field.typeName === "Float")) {
    return "number";
  }
  if (!field.array && field.typeName === "Boolean") {
    return "boolean";
  }
  return "string";
}

function uiFieldDefaultExpr(field: SliceUiFieldSpec): string {
  if (field.enumOptions && field.enumOptions.length > 0) {
    return JSON.stringify(field.enumOptions[0] ?? "draft");
  }
  if (!field.array && (field.typeName === "Int" || field.typeName === "Float")) {
    return "0";
  }
  if (!field.array && field.typeName === "Boolean") {
    return "true";
  }
  if (!field.array && field.typeName === "Decimal") {
    return JSON.stringify("100.00");
  }
  if (!field.array && field.typeName === "BigInt") {
    return JSON.stringify("1");
  }
  if (!field.array && field.typeName === "Json") {
    return JSON.stringify("{}");
  }
  return '""';
}

function uiFieldSubmitExpr(field: SliceUiFieldSpec, formVar: string, idIsInt: boolean): string {
  if (field.name === "id") {
    return idIsInt ? "Date.now() % 1_000_000" : "crypto.randomUUID()";
  }
  const ref = `${formVar}.${field.name}`;
  if (field.array) {
    return `${ref}.split(",").map((part) => part.trim()).filter(Boolean)`;
  }
  if (field.typeName === "Json") {
    return `(() => { try { return JSON.parse(${ref} || "{}"); } catch { return {}; } })()`;
  }
  if (field.typeName === "DateTime") {
    return `(${ref} ? new Date(${ref}).toISOString() : new Date().toISOString())`;
  }
  if (field.typeName === "Int") {
    return `Math.trunc(Number(${ref}) || 0)`;
  }
  if (field.typeName === "Float") {
    return `Number(${ref}) || 0`;
  }
  if (field.typeName === "Boolean") {
    return `Boolean(${ref})`;
  }
  if (field.enumOptions && field.enumOptions.length > 0) {
    return ref;
  }
  return `${ref}.trim()`;
}

function uiFieldSubmitEntry(field: SliceUiFieldSpec, formVar: string, idIsInt: boolean): string {
  if (field.name === "id") {
    return `id: ${idIsInt ? "Date.now() % 1_000_000" : "crypto.randomUUID()"}`;
  }
  const key = JSON.stringify(field.name);
  const ref = `${formVar}.${field.name}`;
  if (
    field.optional
    && !field.array
    && field.typeName === "String"
    && !(field.enumOptions && field.enumOptions.length > 0)
  ) {
    return `${key}: ${ref}.trim() || null`;
  }
  if (field.optional && !field.array && field.typeName === "DateTime") {
    return `${key}: (${ref} ? new Date(${ref}).toISOString() : null)`;
  }
  return `${key}: ${uiFieldSubmitExpr(field, formVar, idIsInt)}`;
}

interface SliceUiDisplayGroup {
  readonly formFields: readonly SliceUiFieldSpec[];
  readonly firstLabelField: string;
  readonly sourceDisplayFields: readonly SliceUiFieldSpec[];
  readonly secondaryDisplayFields: readonly SliceUiFieldSpec[];
  readonly allDetailFields: readonly SliceUiFieldSpec[];
}

function resolveSliceUiDisplayGroup(input: SliceUiScaffoldInput): SliceUiDisplayGroup {
  const outgoingRels = input.relations?.outgoing ?? [];
  const outgoingByField = new Map(outgoingRels.map((rel) => [rel.fieldName, rel]));
  const formFields = input.createFields.filter((f) => f.name !== "id");
  const nonFkFormFields = formFields.filter((f) => !outgoingByField.has(f.name));
  const firstLabelField =
    nonFkFormFields.find((f) => f.typeName === "String" && /^(title|name|label|subject|summary|sku)$/i.test(f.name))?.name
    ?? nonFkFormFields.find((f) => f.typeName === "String" && !f.optional)?.name
    ?? nonFkFormFields.find((f) => f.typeName === "String")?.name
    ?? formFields.find((f) => f.typeName === "String")?.name
    ?? formFields[0]?.name
    ?? "title";
  const sourceDisplayFields = input.displayFields && input.displayFields.length > 0
    ? input.displayFields
    : formFields;
  const secondaryDisplayFields = sourceDisplayFields
    .filter((f) => f.name !== firstLabelField && f.name !== "state" && f.name !== "status" && f.name !== "id")
    .slice(0, 3);
  const allDetailFields: readonly SliceUiFieldSpec[] = [
    { name: "id", typeName: input.idIsInt ? "Int" : "String" },
    ...sourceDisplayFields.filter((f) => f.name !== "id"),
  ];
  return {
    formFields,
    firstLabelField,
    sourceDisplayFields,
    secondaryDisplayFields,
    allDetailFields,
  };
}

export function buildSliceUiFile(input: SliceUiScaffoldInput): { path: string; content: string } {
  const ext = input.framework === "react" ? "tsx" : input.framework;
  const path = `web/src/features/${input.slug}/${input.className}Panel.${ext}`;
  const hasList = input.ops.includes("list");
  const hasDetail = input.ops.includes("detail");
  const hasCreate = input.ops.includes("create");
  const hasUpdate = input.ops.includes("update");
  const hasDelete = input.ops.includes("delete");
  const hasApprove = input.ops.includes("approve");
  const modelSchema = input.modelSchema ?? "public";
  const modelTable = input.modelTable ?? input.slug;
  const storageBucket = input.storageBucket?.trim() || undefined;
  const outgoingRels = input.relations?.outgoing ?? [];
  const incomingRels = input.relations?.incoming ?? [];
  const outgoingByField = new Map(outgoingRels.map((rel) => [rel.fieldName, rel]));
  const needsSupabaseImport = Boolean(storageBucket || outgoingRels.length > 0 || incomingRels.length > 0);
  const relationTypeBlock = (outgoingRels.length > 0 || incomingRels.length > 0)
    ? `interface RelationOption {
  readonly id: string;
  readonly label: string;
}
function extractRelationOptions(rows: readonly unknown[], idCol: string, labelCol: string): RelationOption[] {
  const options: RelationOption[] = [];
  for (const row of rows) {
    if (row === null || typeof row !== "object" || Array.isArray(row)) continue;
    const rawId = Reflect.get(row, idCol);
    if (typeof rawId !== "string" && typeof rawId !== "number") continue;
    const rawLabel = Reflect.get(row, labelCol) ?? rawId;
    options.push({ id: String(rawId), label: String(rawLabel) });
  }
  return options;
}\n`
    : "";

  const {
    formFields,
    firstLabelField,
    secondaryDisplayFields,
    allDetailFields,
  } = resolveSliceUiDisplayGroup(input);
  const editFields = (input.editableFields ?? formFields).filter((f) => f.name !== "id");
  const effectiveEditFields = editFields.length > 0 ? editFields : formFields;
  const tableSortColumns = [
    firstLabelField,
    ...secondaryDisplayFields.map((f) => f.name),
  ];
  const sortableFields = input.sortableFields && input.sortableFields.length > 0
    ? [...input.sortableFields]
    : [...new Set([firstLabelField, ...formFields.map((f) => f.name), "id"].filter(Boolean))];
  const defaultSortField = sortableFields.includes(firstLabelField)
    ? firstLabelField
    : (sortableFields[0] ?? "id");
  const sortOptionTags = sortableFields
    .map((fieldName) => `<option value=${JSON.stringify(fieldName)}>${fieldName}</option>`)
    .join("");
  const createInputExpr = input.createFields
    .map((f) => uiFieldSubmitEntry(f, "form", input.idIsInt))
    .join(", ");
  const editInputExpr = effectiveEditFields
    .map((f) => uiFieldSubmitEntry(f, "editForm", input.idIsInt))
    .join(", ");
  const formInterfaceFields = formFields
    .map((f) => `  ${f.name}: ${uiFieldTsType(f)};`)
    .join("\n");
  const formDefaultsExpr = formFields
    .map((f) => `${f.name}: ${uiFieldDefaultExpr(f)}`)
    .join(", ");
  const editInterfaceFields = effectiveEditFields
    .map((f) => `  ${f.name}: ${uiFieldTsType(f)};`)
    .join("\n");
  const editDefaultsExpr = effectiveEditFields
    .map((f) => `${f.name}: ${uiFieldDefaultExpr(f)}`)
    .join(", ");
  const uiFieldInitFromRowExpr = (f: SliceUiFieldSpec): string => {
    const rowRef = `row[${JSON.stringify(f.name)}]`;
    if (f.array) {
      return `Array.isArray(${rowRef}) ? (${rowRef} as unknown[]).join(", ") : String(${rowRef} ?? "")`;
    }
    if (f.typeName === "Boolean") {
      return `Boolean(${rowRef})`;
    }
    if (f.typeName === "Int" || f.typeName === "Float") {
      return `Number(${rowRef} ?? 0)`;
    }
    if (f.enumOptions && f.enumOptions.length > 0) {
      const optsList = f.enumOptions.map((o) => JSON.stringify(o)).join(", ");
      const fallback = JSON.stringify(f.enumOptions[0] ?? "draft");
      return `(() => { const raw = ${rowRef}; return ([${optsList}] as const).find((v) => v === raw) ?? ${fallback}; })()`;
    }
    if (f.typeName === "Json") {
      return `(() => { const raw = ${rowRef}; return typeof raw === "string" ? raw : JSON.stringify(raw ?? {}); })()`;
    }
    if (f.typeName === "DateTime") {
      return `(() => { const raw = String(${rowRef} ?? ""); return raw.length >= 16 && raw.includes("T") ? raw.slice(0, 16) : raw; })()`;
    }
    return `String(${rowRef} ?? "")`;
  };
  const editInitFromRowExpr = effectiveEditFields
    .map((f) => `${f.name}: ${uiFieldInitFromRowExpr(f)}`)
    .join(", ");
  const firstEditFieldSpec = effectiveEditFields.find((f) => f.name === firstLabelField);
  const needsEditFirstFieldTrimGuard = Boolean(
    firstEditFieldSpec
    && !firstEditFieldSpec.optional
    && !firstEditFieldSpec.array
    && firstEditFieldSpec.typeName === "String"
    && !(firstEditFieldSpec.enumOptions && firstEditFieldSpec.enumOptions.length > 0),
  );
  const editTestIdAttr = (f: SliceUiFieldSpec): string =>
    `data-testid=${JSON.stringify(f.name === firstLabelField ? "slice-edit-input" : `slice-edit-${f.name}`)}`;

  const approvePayload = input.hasVersion ? "{ body: { expectedVersion: row.version ?? 1 } }" : "{ body: {} }";
  const updateVersionExpr = input.hasVersion ? ", ...(row.version !== undefined ? { expectedVersion: row.version } : {})" : "";
  const rowType = `{ readonly id: string | number; readonly [key: string]: unknown; readonly state?: string; readonly status?: string; readonly version?: number }`;
  const toRuleExpr = (f: SliceUiFieldSpec): string =>
    `{ name: ${JSON.stringify(f.name)}, label: ${JSON.stringify(f.name)}, required: ${String(!f.optional && !f.array && f.typeName !== "Boolean" && !(f.enumOptions && f.enumOptions.length > 0))}, typeName: ${JSON.stringify(f.typeName)} }`;
  const createRulesLiteral = `[${formFields.map(toRuleExpr).join(", ")}]`;
  const editRulesLiteral = `[${effectiveEditFields.map(toRuleExpr).join(", ")}]`;
  const primitiveImports = [
    ...(hasList ? ["applyOptimisticRows"] : []),
    ...(hasDetail ? ["buildSliceHashRoute"] : []),
    "formatFieldValue",
    ...(hasDetail ? ["parseSliceHashRoute"] : []),
    "statusBadgeClass",
    "toggleRowSelection",
    "toggleSelectAllRows",
    ...(hasCreate || hasUpdate ? ["validateFormValues", "type FieldValidationRule"] : []),
  ].join(", ");

  const renderReactField = (f: SliceUiFieldSpec, mode: "create" | "edit" = "create"): string => {
    const stateVar = mode === "edit" ? "editForm" : "form";
    const setter = mode === "edit" ? "setEditForm" : "setForm";
    const editTid = mode === "edit" ? ` ${editTestIdAttr(f)}` : "";
    const ariaPrefix = mode === "edit" ? "edit-" : "";
    const rel = outgoingByField.get(f.name);
    if (rel) {
      const valueAssign = !f.array && (f.typeName === "Int" || f.typeName === "Float")
        ? "Number(e.target.value)"
        : "e.target.value";
      const selectTid = mode === "edit" ? `slice-edit-relation-${f.name}` : `relation-select-${f.name}`;
      const inputTid = mode === "edit" ? `slice-edit-${f.name}` : `field-${f.name}`;
      return `<div className="flex items-center gap-1"><select data-testid=${JSON.stringify(selectTid)} aria-label=${JSON.stringify(`${ariaPrefix}${f.name}-select`)} value={String(${stateVar}.${f.name})} onChange={(e) => ${setter}((prev) => ({ ...prev, ${f.name}: ${valueAssign} }))} className="rounded-lg border border-slate-700 bg-slate-950 px-2 py-1.5 text-sm text-white"><option value="">Select ${rel.targetModel}...</option>{(relationOptions[${JSON.stringify(f.name)}] ?? []).map((opt) => <option key={opt.id} value={opt.id}>{opt.label}</option>)}</select><input value={${stateVar}.${f.name}} onChange={(e) => ${setter}((prev) => ({ ...prev, ${f.name}: ${valueAssign} }))} placeholder=${JSON.stringify(f.name)} data-testid=${JSON.stringify(inputTid)} className="w-32 rounded-lg border border-slate-700 bg-slate-950 px-2.5 py-1.5 text-sm text-white" /></div>`;
    }
    if (f.enumOptions && f.enumOptions.length > 0) {
      const opts = f.enumOptions.map((o) => `<option key=${JSON.stringify(o)} value=${JSON.stringify(o)}>${o}</option>`).join("");
      const fallback = JSON.stringify(f.enumOptions[0] ?? "draft");
      return `<select${editTid} aria-label=${JSON.stringify(`${ariaPrefix}${f.name}`)} value={${stateVar}.${f.name}} onChange={(e) => { const next = e.target.value; ${setter}((prev) => ({ ...prev, ${f.name}: ([${f.enumOptions.map((o) => JSON.stringify(o)).join(", ")}] as const).find((v) => v === next) ?? ${fallback} })); }} className="rounded-lg border border-slate-700 bg-slate-950 px-3 py-1.5 text-sm text-white">${opts}</select>`;
    }
    if (!f.array && f.typeName === "Boolean") {
      return `<label className="flex items-center gap-2 text-xs text-slate-300"><input${editTid} type="checkbox" checked={${stateVar}.${f.name}} onChange={(e) => ${setter}((prev) => ({ ...prev, ${f.name}: e.target.checked }))} /> ${f.name}</label>`;
    }
    if (!f.array && (f.typeName === "Int" || f.typeName === "Float")) {
      return `<input${editTid} type="number" step=${f.typeName === "Int" ? '"1"' : '"any"'} value={${stateVar}.${f.name}} onChange={(e) => ${setter}((prev) => ({ ...prev, ${f.name}: Number(e.target.value) }))} placeholder=${JSON.stringify(f.name)} aria-label=${JSON.stringify(`${ariaPrefix}${f.name}`)} className="w-28 rounded-lg border border-slate-700 bg-slate-950 px-3 py-1.5 text-sm text-white" />`;
    }
    if (!f.array && f.typeName === "DateTime") {
      return `<input${editTid} type="datetime-local" value={${stateVar}.${f.name}} onChange={(e) => ${setter}((prev) => ({ ...prev, ${f.name}: e.target.value }))} aria-label=${JSON.stringify(`${ariaPrefix}${f.name}`)} className="rounded-lg border border-slate-700 bg-slate-950 px-3 py-1.5 text-sm text-white" />`;
    }
    const req = mode === "create" && f.name === firstLabelField && !f.optional ? " required" : "";
    return `<input${req}${editTid} value={${stateVar}.${f.name}} onChange={(e) => ${setter}((prev) => ({ ...prev, ${f.name}: e.target.value }))} placeholder=${JSON.stringify(f.name)} aria-label=${JSON.stringify(`${ariaPrefix}${f.name}`)} className="min-w-28 flex-1 rounded-lg border border-slate-700 bg-slate-950 px-3 py-1.5 text-sm text-white" />`;
  };

  const renderVueField = (f: SliceUiFieldSpec, mode: "create" | "edit" = "create"): string => {
    const stateVar = mode === "edit" ? "editForm" : "form";
    const editTid = mode === "edit" ? ` ${editTestIdAttr(f)}` : "";
    const ariaPrefix = mode === "edit" ? "edit-" : "";
    const rel = outgoingByField.get(f.name);
    if (rel) {
      const selectTid = mode === "edit" ? `slice-edit-relation-${f.name}` : `relation-select-${f.name}`;
      const inputTid = mode === "edit" ? `slice-edit-${f.name}` : `field-${f.name}`;
      return `<div class="flex items-center gap-1"><select data-testid=${JSON.stringify(selectTid)} v-model="${stateVar}.${f.name}" aria-label=${JSON.stringify(`${ariaPrefix}${f.name}-select`)} class="rounded-lg border border-slate-700 bg-slate-950 px-2 py-1.5 text-sm text-white"><option value="">Select ${rel.targetModel}...</option><option v-for="opt in (relationOptions['${f.name}'] ?? [])" :key="opt.id" :value="opt.id">{{ opt.label }}</option></select><input v-model="${stateVar}.${f.name}" placeholder=${JSON.stringify(f.name)} data-testid=${JSON.stringify(inputTid)} class="w-32 rounded-lg border border-slate-700 bg-slate-950 px-2.5 py-1.5 text-sm text-white" /></div>`;
    }
    if (f.enumOptions && f.enumOptions.length > 0) {
      const opts = f.enumOptions.map((o) => `<option value=${JSON.stringify(o)}>${o}</option>`).join("");
      return `<select${editTid} v-model="${stateVar}.${f.name}" aria-label=${JSON.stringify(`${ariaPrefix}${f.name}`)} class="rounded-lg border border-slate-700 bg-slate-950 px-3 py-1.5 text-sm text-white">${opts}</select>`;
    }
    if (!f.array && f.typeName === "Boolean") {
      return `<label class="flex items-center gap-2 text-xs text-slate-300"><input${editTid} type="checkbox" v-model="${stateVar}.${f.name}" /> ${f.name}</label>`;
    }
    if (!f.array && (f.typeName === "Int" || f.typeName === "Float")) {
      return `<input${editTid} type="number" v-model.number="${stateVar}.${f.name}" placeholder=${JSON.stringify(f.name)} aria-label=${JSON.stringify(`${ariaPrefix}${f.name}`)} class="w-28 rounded-lg border border-slate-700 bg-slate-950 px-3 py-1.5 text-sm text-white" />`;
    }
    if (!f.array && f.typeName === "DateTime") {
      return `<input${editTid} type="datetime-local" v-model="${stateVar}.${f.name}" aria-label=${JSON.stringify(`${ariaPrefix}${f.name}`)} class="rounded-lg border border-slate-700 bg-slate-950 px-3 py-1.5 text-sm text-white" />`;
    }
    return `<input${editTid} v-model="${stateVar}.${f.name}" placeholder=${JSON.stringify(f.name)} aria-label=${JSON.stringify(`${ariaPrefix}${f.name}`)} class="min-w-28 flex-1 rounded-lg border border-slate-700 bg-slate-950 px-3 py-1.5 text-sm text-white" />`;
  };

  const renderSvelteField = (f: SliceUiFieldSpec, mode: "create" | "edit" = "create"): string => {
    const stateVar = mode === "edit" ? "editForm" : "form";
    const editTid = mode === "edit" ? ` ${editTestIdAttr(f)}` : "";
    const ariaPrefix = mode === "edit" ? "edit-" : "";
    const rel = outgoingByField.get(f.name);
    if (rel) {
      const selectTid = mode === "edit" ? `slice-edit-relation-${f.name}` : `relation-select-${f.name}`;
      const inputTid = mode === "edit" ? `slice-edit-${f.name}` : `field-${f.name}`;
      return `<div class="flex items-center gap-1"><select data-testid=${JSON.stringify(selectTid)} bind:value={${stateVar}.${f.name}} aria-label=${JSON.stringify(`${ariaPrefix}${f.name}-select`)} class="rounded-lg border border-slate-700 bg-slate-950 px-2 py-1.5 text-sm text-white"><option value="">Select ${rel.targetModel}...</option>{#each (relationOptions[${JSON.stringify(f.name)}] ?? []) as opt (opt.id)}<option value={opt.id}>{opt.label}</option>{/each}</select><input bind:value={${stateVar}.${f.name}} placeholder=${JSON.stringify(f.name)} data-testid=${JSON.stringify(inputTid)} class="w-32 rounded-lg border border-slate-700 bg-slate-950 px-2.5 py-1.5 text-sm text-white" /></div>`;
    }
    if (f.enumOptions && f.enumOptions.length > 0) {
      const opts = f.enumOptions.map((o) => `<option value=${JSON.stringify(o)}>${o}</option>`).join("");
      return `<select${editTid} bind:value={${stateVar}.${f.name}} aria-label=${JSON.stringify(`${ariaPrefix}${f.name}`)} class="rounded-lg border border-slate-700 bg-slate-950 px-3 py-1.5 text-sm text-white">${opts}</select>`;
    }
    if (!f.array && f.typeName === "Boolean") {
      return `<label class="flex items-center gap-2 text-xs text-slate-300"><input${editTid} type="checkbox" bind:checked={${stateVar}.${f.name}} /> ${f.name}</label>`;
    }
    if (!f.array && (f.typeName === "Int" || f.typeName === "Float")) {
      return `<input${editTid} type="number" bind:value={${stateVar}.${f.name}} placeholder=${JSON.stringify(f.name)} aria-label=${JSON.stringify(`${ariaPrefix}${f.name}`)} class="w-28 rounded-lg border border-slate-700 bg-slate-950 px-3 py-1.5 text-sm text-white" />`;
    }
    if (!f.array && f.typeName === "DateTime") {
      return `<input${editTid} type="datetime-local" bind:value={${stateVar}.${f.name}} aria-label=${JSON.stringify(`${ariaPrefix}${f.name}`)} class="rounded-lg border border-slate-700 bg-slate-950 px-3 py-1.5 text-sm text-white" />`;
    }
    return `<input${editTid} bind:value={${stateVar}.${f.name}} placeholder=${JSON.stringify(f.name)} aria-label=${JSON.stringify(`${ariaPrefix}${f.name}`)} class="min-w-28 flex-1 rounded-lg border border-slate-700 bg-slate-950 px-3 py-1.5 text-sm text-white" />`;
  };

  if (input.framework === "react") {
    return {
      path,
      content: `import { useEffect, useMemo, useRef, useState, type ChangeEvent, type FormEvent } from "react";
import { createProcedureMutationController, createProcedureQuerySubscription, type ProcedureQuerySnapshot } from "@supacloud/query";
import { ${hasDetail ? "apiClient, " : ""}bindSliceRealtime, createUserApi, formatApiError, queryClient } from "../../lib/api";
import { ${primitiveImports} } from "../../lib/ui-primitives";
${needsSupabaseImport ? 'import { supabase } from "../../lib/supabase";\n' : ""}${relationTypeBlock}
interface CreateFormState {
${formInterfaceFields || "  title: string;"}
}

const INITIAL_FORM: CreateFormState = { ${formDefaultsExpr || 'title: ""'} };

interface EditFormState {
${editInterfaceFields || "  title: string;"}
}

const INITIAL_EDIT_FORM: EditFormState = { ${editDefaultsExpr || 'title: ""'} };
${hasCreate ? `const CREATE_VALIDATION_RULES: readonly FieldValidationRule[] = ${createRulesLiteral};` : ""}
${hasUpdate ? `const EDIT_VALIDATION_RULES: readonly FieldValidationRule[] = ${editRulesLiteral};` : ""}

export function ${input.className}Panel({ userKey }: { userKey: string }) {
  const api = useMemo(() => createUserApi(userKey), [userKey]);
  const [form, setForm] = useState<CreateFormState>(INITIAL_FORM);
  const [actionError, setActionError] = useState<string | null>(null);
  ${hasCreate ? "const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});" : ""}
  ${hasUpdate ? "const [editFieldErrors, setEditFieldErrors] = useState<Record<string, string>>({});" : ""}
  const [viewMode, setViewMode] = useState<"cards" | "table">("cards");
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [optimisticUpdated, setOptimisticUpdated] = useState<Record<string, Partial<${rowType}>>>({});
  const [optimisticDeletedIds, setOptimisticDeletedIds] = useState<string[]>([]);
  ${hasList ? "const searchInputRef = useRef<HTMLInputElement | null>(null);" : ""}
  ${hasDelete ? `const [pendingDeleteRows, setPendingDeleteRows] = useState<${rowType}[]>([]);` : ""}
  ${hasUpdate ? "const [editingId, setEditingId] = useState<string | null>(null);\n  const [editForm, setEditForm] = useState<EditFormState>(INITIAL_EDIT_FORM);" : ""}
  ${storageBucket ? 'const [uploadedSignedUrl, setUploadedSignedUrl] = useState<string | null>(null);' : ""}
  ${outgoingRels.length > 0 ? 'const [relationOptions, setRelationOptions] = useState<Record<string, readonly RelationOption[]>>({});' : ""}
  ${incomingRels.length > 0 ? 'const [expandedRowId, setExpandedRowId] = useState<string | null>(null);\n  const [relatedRows, setRelatedRows] = useState<Record<string, readonly { readonly label: string }[]>>({});' : ""}
  ${hasDetail ? `const [detailRowId, setDetailRowId] = useState<string | null>(null);\n  const [detailRecord, setDetailRecord] = useState<${rowType} | null>(null);\n  const [detailLoading, setDetailLoading] = useState(false);` : ""}
  ${outgoingRels.length > 0 ? `useEffect(() => {
    let active = true;
    const loadRelations = async () => {
      const next: Record<string, readonly RelationOption[]> = {};
      ${outgoingRels.map((rel) => `{
        const res = await supabase.from(${JSON.stringify(rel.targetTable)}).select(${JSON.stringify(`${rel.targetColumn}, ${rel.labelField}`)});
        if (!res.error && Array.isArray(res.data)) {
          next[${JSON.stringify(rel.fieldName)}] = extractRelationOptions(res.data, ${JSON.stringify(rel.targetColumn)}, ${JSON.stringify(rel.labelField)});
        }
      }`).join("\n      ")}
      if (active) setRelationOptions(next);
    };
    void loadRelations();
    return () => { active = false; };
  }, [userKey]);` : ""}
  ${hasList ? `const [searchQuery, setSearchQuery] = useState("");
  const [sortBy, setSortBy] = useState<string>(${JSON.stringify(defaultSortField)});
  const [sortDir, setSortDir] = useState<"asc" | "desc">("asc");
  const [pageOffset, setPageOffset] = useState(0);
  const PAGE_SIZE = 20;
  const [listState, setListState] = useState<ProcedureQuerySnapshot<unknown>>({
    data: undefined,
    error: null,
    status: "pending",
    isPending: true,
    isFetching: true,
    isError: false,
    isSuccess: false,
  });
  useEffect(() => {
    const rt = bindSliceRealtime({
      userKey,
      schema: ${JSON.stringify(modelSchema)},
      table: ${JSON.stringify(modelTable)},
      tags: [${JSON.stringify(`${input.slug}.list`)}, ${JSON.stringify(`${input.slug}.detail`)}],
    });
    return () => {
      void rt.unsubscribe();
    };
  }, [userKey]);
  useEffect(() => {
    const trimmed = searchQuery.trim();
    const listSub = createProcedureQuerySubscription(
      queryClient,
      api.${input.controllerKey}.query.queryOptions({
        query: {
          ...(trimmed ? { q: trimmed } : {}),
          sortBy,
          sortDir,
          limit: String(PAGE_SIZE),
          offset: String(pageOffset),
        },
      }),
    );
    const unsub = listSub.subscribe(setListState);
    return () => {
      unsub();
      listSub.destroy();
    };
  }, [api, searchQuery, sortBy, sortDir, pageOffset]);` : ""}
  ${hasCreate ? `const makeCreateCtrl = () => createProcedureMutationController(queryClient, api.${input.controllerKey}.create.mutationOptions({ queryClient }));
  const createCtrlRef = useRef<ReturnType<typeof makeCreateCtrl> | null>(null);
  useEffect(() => {
    const ctrl = makeCreateCtrl();
    createCtrlRef.current = ctrl;
    return () => {
      ctrl.destroy();
      if (createCtrlRef.current === ctrl) createCtrlRef.current = null;
    };
  }, [api]);` : ""}
  ${hasUpdate ? `const makeUpdateCtrl = () => createProcedureMutationController(queryClient, api.${input.controllerKey}.update.mutationOptions({ queryClient }));
  const updateCtrlRef = useRef<ReturnType<typeof makeUpdateCtrl> | null>(null);
  useEffect(() => {
    const ctrl = makeUpdateCtrl();
    updateCtrlRef.current = ctrl;
    return () => {
      ctrl.destroy();
      if (updateCtrlRef.current === ctrl) updateCtrlRef.current = null;
    };
  }, [api]);` : ""}
  ${hasDelete ? `const makeDeleteCtrl = () => createProcedureMutationController(queryClient, api.${input.controllerKey}.remove.mutationOptions({ queryClient }));
  const deleteCtrlRef = useRef<ReturnType<typeof makeDeleteCtrl> | null>(null);
  useEffect(() => {
    const ctrl = makeDeleteCtrl();
    deleteCtrlRef.current = ctrl;
    return () => {
      ctrl.destroy();
      if (deleteCtrlRef.current === ctrl) deleteCtrlRef.current = null;
    };
  }, [api]);` : ""}
  ${hasApprove ? `const makeApproveCtrl = () => createProcedureMutationController(queryClient, api.${input.controllerKey}.approve.mutationOptions({ queryClient }));
  const approveCtrlRef = useRef<ReturnType<typeof makeApproveCtrl> | null>(null);
  useEffect(() => {
    const ctrl = makeApproveCtrl();
    approveCtrlRef.current = ctrl;
    return () => {
      ctrl.destroy();
      if (approveCtrlRef.current === ctrl) approveCtrlRef.current = null;
    };
  }, [api]);` : ""}

  ${hasCreate ? `async function handleCreate(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const ctrl = createCtrlRef.current;
    if (!ctrl) return;
    const errs = validateFormValues(form, CREATE_VALIDATION_RULES);
    if (Object.keys(errs).length > 0) {
      setFieldErrors(errs);
      return;
    }
    setFieldErrors({});
    setActionError(null);
    try {
      await ctrl.mutateAsync({ input: { body: { ${createInputExpr} } }, execution: { idempotencyKey: crypto.randomUUID() } });
      setForm(INITIAL_FORM);
    } catch (err) {
      setActionError(formatApiError(err));
    }
  }` : ""}

  ${hasUpdate ? `function startEditing(row: ${rowType}) {
    setEditingId(String(row.id));
    setEditFieldErrors({});
    setEditForm({ ${editInitFromRowExpr} });
  }

  async function handleSaveUpdate(row: ${rowType}) {
    const ctrl = updateCtrlRef.current;
    if (!ctrl) return;
    const errs = validateFormValues(editForm, EDIT_VALIDATION_RULES);
    if (Object.keys(errs).length > 0) {
      setEditFieldErrors(errs);
      return;
    }
    ${needsEditFirstFieldTrimGuard ? `if (!String(editForm.${firstLabelField} ?? "").trim()) return;` : ""}
    const rowId = String(row.id);
    setEditFieldErrors({});
    setActionError(null);
    setOptimisticUpdated((prev) => ({ ...prev, [rowId]: { ...editForm } as Partial<${rowType}> }));
    try {
      await ctrl.mutateAsync({
        input: { params: { id: rowId }, body: { ${editInputExpr}${updateVersionExpr} } },
        execution: { idempotencyKey: crypto.randomUUID() },
      });
      setEditingId(null);
      setEditForm(INITIAL_EDIT_FORM);
    } catch (err) {
      setActionError(formatApiError(err));
    } finally {
      setOptimisticUpdated((prev) => {
        const next = { ...prev };
        delete next[rowId];
        return next;
      });
    }
  }` : ""}

  ${hasDelete ? `async function executeDeleteRows(targets: readonly ${rowType}[]) {
    const ctrl = deleteCtrlRef.current;
    if (!ctrl || targets.length === 0) return;
    setActionError(null);
    const targetIds = targets.map((r) => String(r.id));
    setPendingDeleteRows([]);
    setOptimisticDeletedIds((prev) => [...new Set([...prev, ...targetIds])]);
    const removedIds: string[] = [];
    try {
      for (const row of targets) {
        await ctrl.mutateAsync({
          input: { params: { id: String(row.id) } },
          execution: { idempotencyKey: crypto.randomUUID() },
        });
        removedIds.push(String(row.id));
      }
      setSelectedIds((prev) => prev.filter((id) => !removedIds.includes(id)));
    } catch (err) {
      setOptimisticDeletedIds((prev) => prev.filter((id) => !targetIds.includes(id)));
      setActionError(formatApiError(err));
    } finally {
      setOptimisticDeletedIds((prev) => prev.filter((id) => !removedIds.includes(id)));
    }
  }` : ""}

  ${hasApprove ? `async function handleApprove(row: ${rowType}) {
    const ctrl = approveCtrlRef.current;
    if (!ctrl) return;
    const rowId = String(row.id);
    setActionError(null);
    setOptimisticUpdated((prev) => ({ ...prev, [rowId]: { state: "approved", status: "approved" } }));
    try {
      await ctrl.mutateAsync({
        input: { params: { id: rowId }, ...(${approvePayload}) },
        execution: { idempotencyKey: crypto.randomUUID() },
      });
    } catch (err) {
      setActionError(formatApiError(err));
    } finally {
      setOptimisticUpdated((prev) => {
        const next = { ...prev };
        delete next[rowId];
        return next;
      });
    }
  }

  async function handleBulkApprove() {
    const targets = rows.filter((r) => selectedIds.includes(String(r.id)));
    for (const row of targets) {
      await handleApprove(row);
    }
    setSelectedIds([]);
  }` : ""}

  ${hasDetail ? `async function openDetailById(key: string, fallbackRow?: ${rowType}) {
    setDetailRowId(key);
    setDetailLoading(true);
    try {
      const fetched = await apiClient.${input.controllerKey}.detail({ params: { id: key } });
      setDetailRecord((fetched && typeof fetched === "object" ? (fetched as ${rowType}) : null) ?? fallbackRow ?? null);
    } catch {
      setDetailRecord(fallbackRow ?? null);
    } finally {
      setDetailLoading(false);
    }
  }

  async function handleToggleDetail(row: ${rowType}) {
    const key = String(row.id);
    if (detailRowId === key) {
      setDetailRowId(null);
      setDetailRecord(null);
      window.location.hash = buildSliceHashRoute(${JSON.stringify(input.slug)});
      return;
    }
    window.location.hash = buildSliceHashRoute(${JSON.stringify(input.slug)}, key);
    await openDetailById(key, row);
  }

  useEffect(() => {
    const syncDetailFromHash = () => {
      const route = parseSliceHashRoute(window.location.hash, "");
      if (route.slug === ${JSON.stringify(input.slug)} && route.detailId) {
        if (detailRowId !== route.detailId) {
          void openDetailById(route.detailId);
        }
      } else if (detailRowId !== null) {
        setDetailRowId(null);
        setDetailRecord(null);
      }
    };
    syncDetailFromHash();
    window.addEventListener("hashchange", syncDetailFromHash);
    return () => window.removeEventListener("hashchange", syncDetailFromHash);
  }, [detailRowId]);` : ""}

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        ${hasDelete ? `if (pendingDeleteRows.length > 0) { setPendingDeleteRows([]); return; }` : ""}
        ${hasDetail ? `if (detailRowId !== null) { setDetailRowId(null); setDetailRecord(null); window.location.hash = buildSliceHashRoute(${JSON.stringify(input.slug)}); return; }` : ""}
        ${hasUpdate ? `if (editingId !== null) { setEditingId(null); return; }` : ""}
      }
      if (event.key === "/" && !event.metaKey && !event.ctrlKey && !event.altKey) {
        const tag = (document.activeElement as { tagName?: string } | null)?.tagName ?? "";
        if (tag !== "INPUT" && tag !== "TEXTAREA" && tag !== "SELECT") {
          ${hasList ? `event.preventDefault();\n          searchInputRef.current?.focus();` : ""}
        }
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  });

  ${incomingRels.length > 0 ? `async function handleToggleRelated(row: ${rowType}) {
    const key = String(row.id);
    if (expandedRowId === key) {
      setExpandedRowId(null);
      return;
    }
    setExpandedRowId(key);
    const loaded: { readonly label: string }[] = [];
    ${incomingRels.map((rel) => `{
      const res = await supabase.from(${JSON.stringify(rel.childTable)}).select("*").eq(${JSON.stringify(rel.fkColumn)}, row.id);
      if (!res.error && Array.isArray(res.data)) {
        for (const item of extractRelationOptions(res.data, "id", ${JSON.stringify(rel.labelField)})) {
          loaded.push({ label: \`${rel.childModel}: \${item.label}\` });
        }
      }
    }`).join("\n    ")}
    setRelatedRows((prev) => ({ ...prev, [key]: loaded }));
  }` : ""}

  ${storageBucket ? `async function handleFileUpload(event: ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0];
    if (!file) return;
    setActionError(null);
    const { data: sessData } = await supabase.auth.getSession();
    const tenantFolder = String(sessData.session?.user.app_metadata?.["tenant_id"] ?? userKey);
    const objectPath = \`\${tenantFolder}/\${crypto.randomUUID()}-\${file.name}\`;
    const up = await supabase.storage.from(${JSON.stringify(storageBucket)}).upload(objectPath, file);
    if (up.error) {
      setActionError(up.error.message);
      return;
    }
    const signed = await supabase.storage.from(${JSON.stringify(storageBucket)}).createSignedUrl(objectPath, 3600);
    if (signed.error) {
      setActionError(signed.error.message);
      return;
    }
    setUploadedSignedUrl(signed.data.signedUrl);
  }` : ""}

  ${hasList ? `const serverRows = Array.isArray(listState.data) ? (listState.data as ${rowType}[]) : [];
  const rows = applyOptimisticRows(serverRows, { updated: optimisticUpdated, deletedIds: optimisticDeletedIds });
  const isInitialLoading = listState.isPending && serverRows.length === 0;
  function handleColumnSort(col: string) {
    if (sortBy === col) {
      setSortDir((prev) => (prev === "asc" ? "desc" : "asc"));
    } else {
      setSortBy(col);
      setSortDir("asc");
    }
    setPageOffset(0);
  }` : `const rows: ${rowType}[] = (void optimisticUpdated, void optimisticDeletedIds, []);
  const isInitialLoading = false;`}
  const visibleIds = rows.map((r) => String(r.id));
  const allSelected = visibleIds.length > 0 && visibleIds.every((id) => selectedIds.includes(id));

  return (
    <div data-testid="slice-panel" className="rounded-xl border border-slate-800 bg-[var(--sc-surface,#0f172a)] p-4 space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-3">
          <h3 className="text-sm font-semibold text-white">${input.className}</h3>
          <div className="inline-flex rounded-lg border border-slate-800 bg-slate-950 p-0.5 text-xs">
            <button
              data-testid="slice-view-list"
              type="button"
              onClick={() => setViewMode("cards")}
              className={viewMode === "cards" ? "rounded bg-slate-800 px-2 py-0.5 text-white" : "px-2 py-0.5 text-slate-400"}
            >
              Cards
            </button>
            <button
              data-testid="slice-view-table"
              type="button"
              onClick={() => setViewMode("table")}
              className={viewMode === "table" ? "rounded bg-slate-800 px-2 py-0.5 text-white" : "px-2 py-0.5 text-slate-400"}
            >
              Table
            </button>
          </div>
        </div>
        ${storageBucket ? `<label className="cursor-pointer rounded border border-slate-700 px-2.5 py-1 text-xs text-slate-200 hover:bg-slate-800">
          Upload to ${storageBucket}
          <input data-testid="slice-upload-input" type="file" className="hidden" onChange={(e) => void handleFileUpload(e)} />
        </label>` : ""}
      </div>
      ${storageBucket ? `{uploadedSignedUrl && <div data-testid="slice-signed-url" className="text-xs text-emerald-300 truncate">Signed URL: <a href={uploadedSignedUrl} target="_blank" rel="noreferrer" className="underline">{uploadedSignedUrl}</a></div>}` : ""}
      ${hasCreate ? `<form noValidate data-testid="slice-create-form" onSubmit={(e) => void handleCreate(e)} className="flex flex-wrap items-center gap-2">
        ${formFields.map((f) => renderReactField(f, "create")).join("\n        ")}
        <button data-testid="slice-create-submit" type="submit" className="rounded-lg bg-emerald-500 px-3 py-1.5 text-sm font-medium text-slate-950">Create</button>
      </form>
      {Object.keys(fieldErrors).length > 0 && (
        <div className="flex flex-wrap gap-2 text-xs text-rose-300">
          {Object.entries(fieldErrors).map(([field, msg]) => (
            <span key={field} data-testid={\`slice-field-error-\${field}\`} role="alert">{msg}</span>
          ))}
        </div>
      )}` : ""}
      {actionError && <div data-testid="slice-error" className="rounded border border-rose-500/40 bg-rose-950/50 px-3 py-2 text-xs text-rose-200">{actionError}</div>}
      ${hasList ? `<div className="flex flex-wrap items-center gap-2">
        <label className="flex items-center gap-1.5 text-xs text-slate-400">
          <input
            data-testid="slice-select-all"
            type="checkbox"
            checked={allSelected}
            onChange={() => setSelectedIds((prev) => toggleSelectAllRows(prev, visibleIds))}
          />
          All
        </label>
        <input
          ref={searchInputRef}
          data-testid="slice-search-input"
          type="search"
          value={searchQuery}
          onChange={(e) => { setSearchQuery(e.target.value); setPageOffset(0); }}
          placeholder=${JSON.stringify(`Search ${input.className}...`)}
          aria-label="search"
          className="min-w-36 flex-1 rounded-lg border border-slate-700 bg-slate-950 px-3 py-1.5 text-sm text-white"
        />
        <select
          data-testid="slice-sort-by"
          value={sortBy}
          onChange={(e) => { setSortBy(e.target.value); setPageOffset(0); }}
          aria-label="sort-by"
          className="rounded-lg border border-slate-700 bg-slate-950 px-2.5 py-1.5 text-xs text-white"
        >
          ${sortOptionTags}
        </select>
        <select
          data-testid="slice-sort-dir"
          value={sortDir}
          onChange={(e) => { setSortDir(e.target.value === "desc" ? "desc" : "asc"); setPageOffset(0); }}
          aria-label="sort-dir"
          className="rounded-lg border border-slate-700 bg-slate-950 px-2.5 py-1.5 text-xs text-white"
        >
          <option value="asc">asc</option>
          <option value="desc">desc</option>
        </select>
      </div>` : ""}
      {selectedIds.length > 0 && (
        <div data-testid="slice-bulk-bar" className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-emerald-500/30 bg-emerald-950/20 px-3 py-2 text-xs text-slate-200">
          <span>{selectedIds.length} selected</span>
          <div className="flex items-center gap-2">
            ${hasApprove ? `<button data-testid="slice-bulk-approve-btn" type="button" onClick={() => void handleBulkApprove()} className="rounded border border-emerald-500/40 px-2.5 py-1 text-emerald-300">Approve Selected</button>` : ""}
            ${hasDelete ? `<button data-testid="slice-bulk-delete-btn" type="button" onClick={() => setPendingDeleteRows(rows.filter((r) => selectedIds.includes(String(r.id))))} className="rounded border border-rose-500/40 px-2.5 py-1 text-rose-300">Delete Selected</button>` : ""}
            <button type="button" onClick={() => setSelectedIds([])} className="rounded border border-slate-700 px-2 py-1 text-slate-300">Clear</button>
          </div>
        </div>
      )}
      {rows.length === 0 && !isInitialLoading ? (
        <div data-testid="slice-empty-state" className="rounded-lg border border-dashed border-slate-800 px-4 py-6 text-center text-xs text-slate-400">
          No ${input.className} records yet. Create your first item above.
        </div>
      ) : viewMode === "table" ? (
        <div className="overflow-x-auto rounded-lg border border-slate-800">
          <table data-testid="slice-table" className="w-full text-left text-xs text-slate-200">
            <thead className="bg-slate-950 text-slate-400">
              <tr>
                <th className="w-8 px-3 py-2"></th>
                ${tableSortColumns.map((col) => `<th className="px-3 py-2">
                  <button data-testid=${JSON.stringify(`slice-col-sort-${col}`)} type="button" ${hasList ? `onClick={() => handleColumnSort(${JSON.stringify(col)})}` : ""} className="font-medium hover:text-white">${col}</button>
                </th>`).join("\n                ")}
                <th className="px-3 py-2">status</th>
                <th className="px-3 py-2 text-right">actions</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-800 bg-slate-950/60">
              {rows.map((row) => (
                <tr key={String(row.id)} data-testid="slice-table-row">
                  <td className="px-3 py-2">
                    <input
                      data-testid="slice-select-row"
                      type="checkbox"
                      checked={selectedIds.includes(String(row.id))}
                      onChange={() => setSelectedIds((prev) => toggleRowSelection(prev, String(row.id)))}
                    />
                  </td>
                  <td className="px-3 py-2 font-medium text-white">{String(row[${JSON.stringify(firstLabelField)}] ?? row.id)}</td>
                  ${secondaryDisplayFields.map((f) => `<td className="px-3 py-2 text-slate-300">{formatFieldValue(row[${JSON.stringify(f.name)}], ${JSON.stringify(f.typeName)})}</td>`).join("\n                  ")}
                  <td className="px-3 py-2">
                    {Boolean(row.state ?? row.status) && (
                      <span data-testid="slice-row-status" className={statusBadgeClass(row.state ?? row.status)}>{String(row.state ?? row.status ?? "")}</span>
                    )}
                  </td>
                  <td className="px-3 py-2 text-right space-x-1">
                    ${hasDetail ? `<button data-testid="slice-detail-btn" type="button" onClick={() => void handleToggleDetail(row)} className="rounded border border-slate-700 px-2 py-0.5 text-xs text-slate-300">{detailRowId === String(row.id) ? "Hide" : "Details"}</button>` : ""}
                    ${hasUpdate ? `<button data-testid="slice-edit-btn" type="button" onClick={() => { setViewMode("cards"); startEditing(row); }} className="rounded border border-slate-700 px-2 py-0.5 text-xs text-slate-200">Edit</button>` : ""}
                    ${hasApprove ? `<button data-testid="slice-approve-btn" type="button" onClick={() => void handleApprove(row)} className="rounded border border-emerald-500/40 px-2 py-0.5 text-xs text-emerald-300">Approve</button>` : ""}
                    ${hasDelete ? `<button data-testid="slice-delete-btn" type="button" onClick={() => setPendingDeleteRows([row])} className="rounded border border-rose-500/40 px-2 py-0.5 text-xs text-rose-300">Delete</button>` : ""}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : (
        <ul className="space-y-2">
          {rows.map((row) => (
            <li key={String(row.id)} data-testid="slice-row" className="flex flex-col gap-2 rounded-lg border border-slate-800 bg-slate-950 px-3 py-2 text-sm">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-start gap-2.5 flex-1">
                  <input
                    data-testid="slice-select-row"
                    type="checkbox"
                    checked={selectedIds.includes(String(row.id))}
                    onChange={() => setSelectedIds((prev) => toggleRowSelection(prev, String(row.id)))}
                    className="mt-1"
                  />
                  ${hasUpdate ? `{editingId === String(row.id) ? (
                    <div data-testid="slice-edit-form" className="flex flex-wrap flex-1 items-center gap-2">
                      ${effectiveEditFields.map((f) => renderReactField(f, "edit")).join("\n                      ")}
                      <button data-testid="slice-save-btn" type="button" onClick={() => void handleSaveUpdate(row)} className="rounded border border-emerald-500/40 px-2 py-1 text-xs text-emerald-300">Save</button>
                      <button type="button" onClick={() => { setEditingId(null); setEditFieldErrors({}); }} className="rounded border border-slate-700 px-2 py-1 text-xs text-slate-300">Cancel</button>
                      {Object.entries(editFieldErrors).map(([field, msg]) => (
                        <span key={field} data-testid={\`slice-edit-error-\${field}\`} role="alert" className="text-xs text-rose-300">{msg}</span>
                      ))}
                    </div>
                  ) : (
                    <div className="space-y-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="font-medium text-white">{String(row[${JSON.stringify(firstLabelField)}] ?? row.id)}</span>
                        {Boolean(row.state ?? row.status) && (
                          <span data-testid="slice-row-status" className={statusBadgeClass(row.state ?? row.status)}>{String(row.state ?? row.status ?? "")}</span>
                        )}
                      </div>
                      ${secondaryDisplayFields.length > 0 ? `<div data-testid="slice-row-meta" className="flex flex-wrap items-center gap-x-3 gap-y-0.5 text-xs text-slate-400">
                        ${secondaryDisplayFields.map((f) => `<span>${f.name}: <strong className="text-slate-200">{formatFieldValue(row[${JSON.stringify(f.name)}], ${JSON.stringify(f.typeName)})}</strong></span>`).join("\n                        ")}
                      </div>` : ""}
                    </div>
                  )}` : `<div className="space-y-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="font-medium text-white">{String(row[${JSON.stringify(firstLabelField)}] ?? row.id)}</span>
                      {Boolean(row.state ?? row.status) && (
                        <span data-testid="slice-row-status" className={statusBadgeClass(row.state ?? row.status)}>{String(row.state ?? row.status ?? "")}</span>
                      )}
                    </div>
                    ${secondaryDisplayFields.length > 0 ? `<div data-testid="slice-row-meta" className="flex flex-wrap items-center gap-x-3 gap-y-0.5 text-xs text-slate-400">
                      ${secondaryDisplayFields.map((f) => `<span>${f.name}: <strong className="text-slate-200">{formatFieldValue(row[${JSON.stringify(f.name)}], ${JSON.stringify(f.typeName)})}</strong></span>`).join("\n                      ")}
                    </div>` : ""}
                  </div>`}
                </div>
                <div className="flex items-center gap-1.5">
                  ${hasDetail ? `<button data-testid="slice-detail-btn" type="button" onClick={() => void handleToggleDetail(row)} className="rounded border border-slate-700 px-2 py-1 text-xs text-slate-300">{detailRowId === String(row.id) ? "Hide" : "Details"}</button>` : ""}
                  ${incomingRels.length > 0 ? `<button data-testid="slice-related-btn" type="button" onClick={() => void handleToggleRelated(row)} className="rounded border border-slate-700 px-2 py-1 text-xs text-slate-300">Related</button>` : ""}
                  ${hasUpdate ? `<button data-testid="slice-edit-btn" type="button" onClick={() => startEditing(row)} className="rounded border border-slate-700 px-2 py-1 text-xs text-slate-200">Edit</button>` : ""}
                  ${hasApprove ? `<button data-testid="slice-approve-btn" type="button" onClick={() => void handleApprove(row)} className="rounded border border-emerald-500/40 px-2.5 py-1 text-xs text-emerald-300">Approve</button>` : ""}
                  ${hasDelete ? `<button data-testid="slice-delete-btn" type="button" onClick={() => setPendingDeleteRows([row])} className="rounded border border-rose-500/40 px-2 py-1 text-xs text-rose-300">Delete</button>` : ""}
                </div>
              </div>
              ${hasDetail ? `{detailRowId === String(row.id) && (
                <div data-testid="slice-detail-drawer" className="rounded border border-slate-800 bg-slate-900/80 px-3 py-2 text-xs text-slate-300 space-y-2">
                  {detailLoading ? (
                    <div>Loading details...</div>
                  ) : (
                    <dl className="grid grid-cols-2 gap-x-4 gap-y-1">
                      ${allDetailFields.map((f) => `<div className="flex items-center justify-between gap-2"><dt className="text-slate-400">${f.name}</dt><dd className="text-slate-100">{formatFieldValue((detailRecord ?? row)[${JSON.stringify(f.name)}], ${JSON.stringify(f.typeName)})}</dd></div>`).join("\n                      ")}
                    </dl>
                  )}
                </div>
              )}` : ""}
              ${incomingRels.length > 0 ? `{expandedRowId === String(row.id) && (
                <div data-testid="slice-related-list" className="rounded border border-slate-800 bg-slate-900/70 px-2.5 py-1.5 text-xs text-slate-300 space-y-1">
                  {(relatedRows[String(row.id)] ?? []).length === 0 ? <div>No related items.</div> : (relatedRows[String(row.id)] ?? []).map((item, idx) => <div key={idx}>{item.label}</div>)}
                </div>
              )}` : ""}
            </li>
          ))}
        </ul>
      )}
      ${hasDelete ? `{pendingDeleteRows.length > 0 && (
        <div role="dialog" aria-modal="true" data-testid="slice-confirm-dialog" className="rounded-lg border border-rose-500/40 bg-slate-950 p-3 text-xs text-slate-200 flex flex-wrap items-center justify-between gap-2">
          <span>Confirm deletion of {pendingDeleteRows.length} ${input.className} record(s)?</span>
          <div className="flex items-center gap-2">
            <button data-testid="slice-confirm-cancel" type="button" onClick={() => setPendingDeleteRows([])} className="rounded border border-slate-700 px-2.5 py-1 text-slate-300">Cancel</button>
            <button data-testid="slice-confirm-ok" type="button" onClick={() => void executeDeleteRows(pendingDeleteRows)} className="rounded bg-rose-500 px-2.5 py-1 font-medium text-white">Confirm Delete</button>
          </div>
        </div>
      )}` : ""}
      ${hasList ? `<div className="flex items-center justify-between text-xs text-slate-400">
        <button data-testid="slice-page-prev" type="button" disabled={pageOffset === 0} onClick={() => setPageOffset((prev) => Math.max(0, prev - PAGE_SIZE))} className="rounded border border-slate-700 px-2 py-1 text-slate-200 disabled:opacity-40">Prev</button>
        <span data-testid="slice-page-indicator">Page {Math.floor(pageOffset / PAGE_SIZE) + 1}</span>
        <button data-testid="slice-page-next" type="button" disabled={rows.length < PAGE_SIZE} onClick={() => setPageOffset((prev) => prev + PAGE_SIZE)} className="rounded border border-slate-700 px-2 py-1 text-slate-200 disabled:opacity-40">Next</button>
      </div>` : ""}
    </div>
  );
}
`,
    };
  }

  if (input.framework === "vue") {
    return {
      path,
      content: `<script setup lang="ts">
import { computed, onMounted, onUnmounted, reactive, ref, watch } from "vue";
import { createProcedureMutationController, createProcedureQuerySubscription, type ProcedureQuerySnapshot } from "@supacloud/query";
import { ${hasDetail ? "apiClient, " : ""}bindSliceRealtime, createUserApi, formatApiError, queryClient } from "../../lib/api";
import { ${primitiveImports} } from "../../lib/ui-primitives";
${needsSupabaseImport ? 'import { supabase } from "../../lib/supabase";\n' : ""}${relationTypeBlock}
interface CreateFormState {
${formInterfaceFields || "  title: string;"}
}

interface EditFormState {
${editInterfaceFields || "  title: string;"}
}

type RowItem = ${rowType};
${hasCreate ? `const CREATE_VALIDATION_RULES: readonly FieldValidationRule[] = ${createRulesLiteral};` : ""}
${hasUpdate ? `const EDIT_VALIDATION_RULES: readonly FieldValidationRule[] = ${editRulesLiteral};` : ""}
const props = defineProps<{ userKey: string }>();
const api = createUserApi(props.userKey);
const form = reactive<CreateFormState>({ ${formDefaultsExpr || 'title: ""'} });
const actionError = ref<string | null>(null);
${hasCreate ? "const fieldErrors = ref<Record<string, string>>({});" : ""}
${hasUpdate ? "const editFieldErrors = ref<Record<string, string>>({});" : ""}
const viewMode = ref<"cards" | "table">("cards");
const selectedIds = ref<string[]>([]);
const optimisticUpdated = ref<Record<string, Partial<RowItem>>>({});
const optimisticDeletedIds = ref<string[]>([]);
${hasList ? "const searchInputRef = ref<HTMLInputElement | null>(null);" : ""}
${hasDelete ? `const pendingDeleteRows = ref<RowItem[]>([]);` : ""}
${hasUpdate ? `const editingId = ref<string | null>(null);\nconst editForm = reactive<EditFormState>({ ${editDefaultsExpr || 'title: ""'} });` : ""}
${storageBucket ? 'const uploadedSignedUrl = ref<string | null>(null);' : ""}
${outgoingRels.length > 0 ? 'const relationOptions = ref<Record<string, readonly RelationOption[]>>({});' : ""}
${incomingRels.length > 0 ? 'const expandedRowId = ref<string | null>(null);\nconst relatedRows = ref<Record<string, readonly { readonly label: string }[]>>({});' : ""}
${hasDetail ? `const detailRowId = ref<string | null>(null);\nconst detailRecord = ref<RowItem | null>(null);\nconst detailLoading = ref(false);` : ""}
${outgoingRels.length > 0 ? `onMounted(async () => {
  const next: Record<string, readonly RelationOption[]> = {};
  ${outgoingRels.map((rel) => `{
    const res = await supabase.from(${JSON.stringify(rel.targetTable)}).select(${JSON.stringify(`${rel.targetColumn}, ${rel.labelField}`)});
    if (!res.error && Array.isArray(res.data)) {
      next[${JSON.stringify(rel.fieldName)}] = extractRelationOptions(res.data, ${JSON.stringify(rel.targetColumn)}, ${JSON.stringify(rel.labelField)});
    }
  }`).join("\n  ")}
  relationOptions.value = next;
});` : ""}
${hasList ? `const searchQuery = ref("");
const sortBy = ref<string>(${JSON.stringify(defaultSortField)});
const sortDir = ref<"asc" | "desc">("asc");
const pageOffset = ref(0);
const PAGE_SIZE = 20;
function buildListOptions() {
  const trimmed = searchQuery.value.trim();
  return api.${input.controllerKey}.query.queryOptions({
    query: {
      ...(trimmed ? { q: trimmed } : {}),
      sortBy: sortBy.value,
      sortDir: sortDir.value,
      limit: String(PAGE_SIZE),
      offset: String(pageOffset.value),
    },
  });
}
let listSub = createProcedureQuerySubscription(queryClient, buildListOptions());
const listState = ref(listSub.getSnapshot());
let unsubList = listSub.subscribe((snap) => { listState.value = snap; });
watch([searchQuery, sortBy, sortDir, pageOffset], () => {
  unsubList();
  listSub.destroy();
  listSub = createProcedureQuerySubscription(queryClient, buildListOptions());
  listState.value = listSub.getSnapshot();
  unsubList = listSub.subscribe((snap) => { listState.value = snap; });
});
const rt = bindSliceRealtime({
  userKey: props.userKey,
  schema: ${JSON.stringify(modelSchema)},
  table: ${JSON.stringify(modelTable)},
  tags: [${JSON.stringify(`${input.slug}.list`)}, ${JSON.stringify(`${input.slug}.detail`)}],
});` : ""}
${hasCreate ? `const createCtrl = createProcedureMutationController(queryClient, api.${input.controllerKey}.create.mutationOptions({ queryClient }));` : ""}
${hasUpdate ? `const updateCtrl = createProcedureMutationController(queryClient, api.${input.controllerKey}.update.mutationOptions({ queryClient }));` : ""}
${hasDelete ? `const deleteCtrl = createProcedureMutationController(queryClient, api.${input.controllerKey}.remove.mutationOptions({ queryClient }));` : ""}
${hasApprove ? `const approveCtrl = createProcedureMutationController(queryClient, api.${input.controllerKey}.approve.mutationOptions({ queryClient }));` : ""}

onUnmounted(() => {
  ${hasList ? "unsubList();\n  listSub.destroy();\n  void rt.unsubscribe();" : ""}
  ${hasCreate ? "createCtrl.destroy();" : ""}
  ${hasUpdate ? "updateCtrl.destroy();" : ""}
  ${hasDelete ? "deleteCtrl.destroy();" : ""}
  ${hasApprove ? "approveCtrl.destroy();" : ""}
});

const rows = computed<RowItem[]>(() => {
  ${hasList ? `const serverRows = Array.isArray(listState.value.data) ? (listState.value.data as RowItem[]) : [];
  return applyOptimisticRows(serverRows, { updated: optimisticUpdated.value, deletedIds: optimisticDeletedIds.value });` : "void optimisticUpdated.value;\n  void optimisticDeletedIds.value;\n  return [];"}
});
const isInitialLoading = computed(() => ${hasList ? "listState.value.isPending && (!Array.isArray(listState.value.data) || listState.value.data.length === 0)" : "false"});
const visibleIds = computed(() => rows.value.map((r) => String(r.id)));
const allSelected = computed(() => visibleIds.value.length > 0 && visibleIds.value.every((id) => selectedIds.value.includes(id)));

${hasList ? `function handleColumnSort(col: string) {
  if (sortBy.value === col) {
    sortDir.value = sortDir.value === "asc" ? "desc" : "asc";
  } else {
    sortBy.value = col;
    sortDir.value = "asc";
  }
  pageOffset.value = 0;
}` : ""}

${hasCreate ? `async function handleCreate() {
  const errs = validateFormValues(form, CREATE_VALIDATION_RULES);
  if (Object.keys(errs).length > 0) {
    fieldErrors.value = errs;
    return;
  }
  fieldErrors.value = {};
  actionError.value = null;
  try {
    await createCtrl.mutateAsync({ input: { body: { ${createInputExpr} } }, execution: { idempotencyKey: crypto.randomUUID() } });
    Object.assign(form, { ${formDefaultsExpr || 'title: ""'} });
  } catch (err) {
    actionError.value = formatApiError(err);
  }
}` : ""}

${hasUpdate ? `function startEditing(row: RowItem) {
  editingId.value = String(row.id);
  editFieldErrors.value = {};
  Object.assign(editForm, { ${editInitFromRowExpr} });
}

async function handleSaveUpdate(row: RowItem) {
  const errs = validateFormValues(editForm, EDIT_VALIDATION_RULES);
  if (Object.keys(errs).length > 0) {
    editFieldErrors.value = errs;
    return;
  }
  ${needsEditFirstFieldTrimGuard ? `if (!String(editForm.${firstLabelField} ?? "").trim()) return;` : ""}
  const rowId = String(row.id);
  editFieldErrors.value = {};
  actionError.value = null;
  optimisticUpdated.value = { ...optimisticUpdated.value, [rowId]: { ...editForm } as Partial<RowItem> };
  try {
    await updateCtrl.mutateAsync({
      input: { params: { id: rowId }, body: { ${editInputExpr}${updateVersionExpr} } },
      execution: { idempotencyKey: crypto.randomUUID() },
    });
    editingId.value = null;
    Object.assign(editForm, { ${editDefaultsExpr || 'title: ""'} });
  } catch (err) {
    actionError.value = formatApiError(err);
  } finally {
    const next = { ...optimisticUpdated.value };
    delete next[rowId];
    optimisticUpdated.value = next;
  }
}` : ""}

${hasDelete ? `async function executeDeleteRows(targets: readonly RowItem[]) {
  if (targets.length === 0) return;
  actionError.value = null;
  const targetIds = targets.map((r) => String(r.id));
  pendingDeleteRows.value = [];
  optimisticDeletedIds.value = [...new Set([...optimisticDeletedIds.value, ...targetIds])];
  const removedIds: string[] = [];
  try {
    for (const row of targets) {
      await deleteCtrl.mutateAsync({
        input: { params: { id: String(row.id) } },
        execution: { idempotencyKey: crypto.randomUUID() },
      });
      removedIds.push(String(row.id));
    }
    selectedIds.value = selectedIds.value.filter((id) => !removedIds.includes(id));
  } catch (err) {
    optimisticDeletedIds.value = optimisticDeletedIds.value.filter((id) => !targetIds.includes(id));
    actionError.value = formatApiError(err);
  } finally {
    optimisticDeletedIds.value = optimisticDeletedIds.value.filter((id) => !removedIds.includes(id));
  }
}` : ""}

${hasApprove ? `async function handleApprove(row: RowItem) {
  const rowId = String(row.id);
  actionError.value = null;
  optimisticUpdated.value = { ...optimisticUpdated.value, [rowId]: { state: "approved", status: "approved" } };
  try {
    await approveCtrl.mutateAsync({
      input: { params: { id: rowId }, ...(${approvePayload}) },
      execution: { idempotencyKey: crypto.randomUUID() },
    });
  } catch (err) {
    actionError.value = formatApiError(err);
  } finally {
    const next = { ...optimisticUpdated.value };
    delete next[rowId];
    optimisticUpdated.value = next;
  }
}

async function handleBulkApprove() {
  const targets = rows.value.filter((r) => selectedIds.value.includes(String(r.id)));
  for (const row of targets) {
    await handleApprove(row);
  }
  selectedIds.value = [];
}` : ""}

${hasDetail ? `async function openDetailById(key: string, fallbackRow?: RowItem) {
  detailRowId.value = key;
  detailLoading.value = true;
  try {
    const fetched = await apiClient.${input.controllerKey}.detail({ params: { id: key } });
    detailRecord.value = (fetched && typeof fetched === "object" ? (fetched as RowItem) : null) ?? fallbackRow ?? null;
  } catch {
    detailRecord.value = fallbackRow ?? null;
  } finally {
    detailLoading.value = false;
  }
}

async function handleToggleDetail(row: RowItem) {
  const key = String(row.id);
  if (detailRowId.value === key) {
    detailRowId.value = null;
    detailRecord.value = null;
    window.location.hash = buildSliceHashRoute(${JSON.stringify(input.slug)});
    return;
  }
  window.location.hash = buildSliceHashRoute(${JSON.stringify(input.slug)}, key);
  await openDetailById(key, row);
}

function syncDetailFromHash() {
  const route = parseSliceHashRoute(window.location.hash, "");
  if (route.slug === ${JSON.stringify(input.slug)} && route.detailId) {
    if (detailRowId.value !== route.detailId) {
      void openDetailById(route.detailId);
    }
  } else if (detailRowId.value !== null) {
    detailRowId.value = null;
    detailRecord.value = null;
  }
}` : ""}

function handleWindowKeyDown(event: KeyboardEvent) {
  if (event.key === "Escape") {
    ${hasDelete ? `if (pendingDeleteRows.value.length > 0) { pendingDeleteRows.value = []; return; }` : ""}
    ${hasDetail ? `if (detailRowId.value !== null) { detailRowId.value = null; detailRecord.value = null; window.location.hash = buildSliceHashRoute(${JSON.stringify(input.slug)}); return; }` : ""}
    ${hasUpdate ? `if (editingId.value !== null) { editingId.value = null; return; }` : ""}
  }
  if (event.key === "/" && !event.metaKey && !event.ctrlKey && !event.altKey) {
    const tag = (document.activeElement as { tagName?: string } | null)?.tagName ?? "";
    if (tag !== "INPUT" && tag !== "TEXTAREA" && tag !== "SELECT") {
      ${hasList ? `event.preventDefault();\n      searchInputRef.value?.focus();` : ""}
    }
  }
}

onMounted(() => {
  ${hasDetail ? `syncDetailFromHash();\n  window.addEventListener("hashchange", syncDetailFromHash);` : ""}
  window.addEventListener("keydown", handleWindowKeyDown);
});

onUnmounted(() => {
  ${hasDetail ? `window.removeEventListener("hashchange", syncDetailFromHash);` : ""}
  window.removeEventListener("keydown", handleWindowKeyDown);
});

${incomingRels.length > 0 ? `async function handleToggleRelated(row: RowItem) {
  const key = String(row.id);
  if (expandedRowId.value === key) {
    expandedRowId.value = null;
    return;
  }
  expandedRowId.value = key;
  const loaded: { readonly label: string }[] = [];
  ${incomingRels.map((rel) => `{
    const res = await supabase.from(${JSON.stringify(rel.childTable)}).select("*").eq(${JSON.stringify(rel.fkColumn)}, row.id);
    if (!res.error && Array.isArray(res.data)) {
      for (const item of extractRelationOptions(res.data, "id", ${JSON.stringify(rel.labelField)})) {
        loaded.push({ label: \`${rel.childModel}: \${item.label}\` });
      }
    }
  }`).join("\n  ")}
  relatedRows.value = { ...relatedRows.value, [key]: loaded };
}` : ""}

${storageBucket ? `async function handleFileUpload(event: Event) {
  const inputEl = event.target as HTMLInputElement | null;
  const file = inputEl?.files?.[0];
  if (!file) return;
  actionError.value = null;
  const { data: sessData } = await supabase.auth.getSession();
  const tenantFolder = String(sessData.session?.user.app_metadata?.["tenant_id"] ?? props.userKey);
  const objectPath = \`\${tenantFolder}/\${crypto.randomUUID()}-\${file.name}\`;
  const up = await supabase.storage.from(${JSON.stringify(storageBucket)}).upload(objectPath, file);
  if (up.error) {
    actionError.value = up.error.message;
    return;
  }
  const signed = await supabase.storage.from(${JSON.stringify(storageBucket)}).createSignedUrl(objectPath, 3600);
  if (signed.error) {
    actionError.value = signed.error.message;
    return;
  }
  uploadedSignedUrl.value = signed.data.signedUrl;
}` : ""}
</script>

<template>
  <div data-testid="slice-panel" class="rounded-xl border border-slate-800 bg-[var(--sc-surface,#0f172a)] p-4 space-y-4">
    <div class="flex flex-wrap items-center justify-between gap-2">
      <div class="flex items-center gap-3">
        <h3 class="text-sm font-semibold text-white">${input.className}</h3>
        <div class="inline-flex rounded-lg border border-slate-800 bg-slate-950 p-0.5 text-xs">
          <button data-testid="slice-view-list" type="button" @click="viewMode = 'cards'" :class="viewMode === 'cards' ? 'rounded bg-slate-800 px-2 py-0.5 text-white' : 'px-2 py-0.5 text-slate-400'">Cards</button>
          <button data-testid="slice-view-table" type="button" @click="viewMode = 'table'" :class="viewMode === 'table' ? 'rounded bg-slate-800 px-2 py-0.5 text-white' : 'px-2 py-0.5 text-slate-400'">Table</button>
        </div>
      </div>
      ${storageBucket ? `<label class="cursor-pointer rounded border border-slate-700 px-2.5 py-1 text-xs text-slate-200 hover:bg-slate-800">
        Upload to ${storageBucket}
        <input data-testid="slice-upload-input" type="file" class="hidden" @change="handleFileUpload" />
      </label>` : ""}
    </div>
    ${storageBucket ? `<div v-if="uploadedSignedUrl" data-testid="slice-signed-url" class="text-xs text-emerald-300 truncate">Signed URL: <a :href="uploadedSignedUrl" target="_blank" rel="noreferrer" class="underline">{{ uploadedSignedUrl }}</a></div>` : ""}
    ${hasCreate ? `<form novalidate data-testid="slice-create-form" @submit.prevent="handleCreate" class="flex flex-wrap items-center gap-2">
      ${formFields.map((f) => renderVueField(f, "create")).join("\n      ")}
      <button data-testid="slice-create-submit" type="submit" class="rounded-lg bg-emerald-500 px-3 py-1.5 text-sm font-medium text-slate-950">Create</button>
    </form>
    <div v-if="Object.keys(fieldErrors).length > 0" class="flex flex-wrap gap-2 text-xs text-rose-300">
      <span v-for="(msg, field) in fieldErrors" :key="String(field)" :data-testid="'slice-field-error-' + String(field)" role="alert">{{ msg }}</span>
    </div>` : ""}
    <div v-if="actionError" data-testid="slice-error" class="rounded border border-rose-500/40 bg-rose-950/50 px-3 py-2 text-xs text-rose-200">{{ actionError }}</div>
    ${hasList ? `<div class="flex flex-wrap items-center gap-2">
      <label class="flex items-center gap-1.5 text-xs text-slate-400">
        <input data-testid="slice-select-all" type="checkbox" :checked="allSelected" @change="selectedIds = toggleSelectAllRows(selectedIds, visibleIds)" />
        All
      </label>
      <input
        ref="searchInputRef"
        data-testid="slice-search-input"
        type="search"
        v-model="searchQuery"
        @input="pageOffset = 0"
        placeholder=${JSON.stringify(`Search ${input.className}...`)}
        aria-label="search"
        class="min-w-36 flex-1 rounded-lg border border-slate-700 bg-slate-950 px-3 py-1.5 text-sm text-white"
      />
      <select
        data-testid="slice-sort-by"
        v-model="sortBy"
        @change="pageOffset = 0"
        aria-label="sort-by"
        class="rounded-lg border border-slate-700 bg-slate-950 px-2.5 py-1.5 text-xs text-white"
      >
        ${sortOptionTags}
      </select>
      <select
        data-testid="slice-sort-dir"
        v-model="sortDir"
        @change="pageOffset = 0"
        aria-label="sort-dir"
        class="rounded-lg border border-slate-700 bg-slate-950 px-2.5 py-1.5 text-xs text-white"
      >
        <option value="asc">asc</option>
        <option value="desc">desc</option>
      </select>
    </div>` : ""}
    <div v-if="selectedIds.length > 0" data-testid="slice-bulk-bar" class="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-emerald-500/30 bg-emerald-950/20 px-3 py-2 text-xs text-slate-200">
      <span>{{ selectedIds.length }} selected</span>
      <div class="flex items-center gap-2">
        ${hasApprove ? `<button data-testid="slice-bulk-approve-btn" type="button" @click="handleBulkApprove" class="rounded border border-emerald-500/40 px-2.5 py-1 text-emerald-300">Approve Selected</button>` : ""}
        ${hasDelete ? `<button data-testid="slice-bulk-delete-btn" type="button" @click="pendingDeleteRows = rows.filter((r) => selectedIds.includes(String(r.id)))" class="rounded border border-rose-500/40 px-2.5 py-1 text-rose-300">Delete Selected</button>` : ""}
        <button type="button" @click="selectedIds = []" class="rounded border border-slate-700 px-2 py-1 text-slate-300">Clear</button>
      </div>
    </div>
    <div v-if="rows.length === 0 && !isInitialLoading" data-testid="slice-empty-state" class="rounded-lg border border-dashed border-slate-800 px-4 py-6 text-center text-xs text-slate-400">
      No ${input.className} records yet. Create your first item above.
    </div>
    <div v-else-if="viewMode === 'table'" class="overflow-x-auto rounded-lg border border-slate-800">
      <table data-testid="slice-table" class="w-full text-left text-xs text-slate-200">
        <thead class="bg-slate-950 text-slate-400">
          <tr>
            <th class="w-8 px-3 py-2"></th>
            ${tableSortColumns.map((col) => `<th class="px-3 py-2"><button data-testid=${JSON.stringify(`slice-col-sort-${col}`)} type="button" ${hasList ? `@click="handleColumnSort('${col}')"` : ""} class="font-medium hover:text-white">${col}</button></th>`).join("\n            ")}
            <th class="px-3 py-2">status</th>
            <th class="px-3 py-2 text-right">actions</th>
          </tr>
        </thead>
        <tbody class="divide-y divide-slate-800 bg-slate-950/60">
          <tr v-for="row in rows" :key="String(row.id)" data-testid="slice-table-row">
            <td class="px-3 py-2"><input data-testid="slice-select-row" type="checkbox" :checked="selectedIds.includes(String(row.id))" @change="selectedIds = toggleRowSelection(selectedIds, String(row.id))" /></td>
            <td class="px-3 py-2 font-medium text-white">{{ String(row[${JSON.stringify(firstLabelField)}] ?? row.id) }}</td>
            ${secondaryDisplayFields.map((f) => `<td class="px-3 py-2 text-slate-300">{{ formatFieldValue(row[${JSON.stringify(f.name)}], ${JSON.stringify(f.typeName)}) }}</td>`).join("\n            ")}
            <td class="px-3 py-2"><span v-if="Boolean(row.state ?? row.status)" data-testid="slice-row-status" :class="statusBadgeClass(row.state ?? row.status)">{{ String(row.state ?? row.status ?? "") }}</span></td>
            <td class="px-3 py-2 text-right space-x-1">
              ${hasDetail ? `<button data-testid="slice-detail-btn" type="button" @click="handleToggleDetail(row)" class="rounded border border-slate-700 px-2 py-0.5 text-xs text-slate-300">{{ detailRowId === String(row.id) ? "Hide" : "Details" }}</button>` : ""}
              ${hasUpdate ? `<button data-testid="slice-edit-btn" type="button" @click="viewMode = 'cards'; startEditing(row)" class="rounded border border-slate-700 px-2 py-0.5 text-xs text-slate-200">Edit</button>` : ""}
              ${hasApprove ? `<button data-testid="slice-approve-btn" type="button" @click="handleApprove(row)" class="rounded border border-emerald-500/40 px-2 py-0.5 text-xs text-emerald-300">Approve</button>` : ""}
              ${hasDelete ? `<button data-testid="slice-delete-btn" type="button" @click="pendingDeleteRows = [row]" class="rounded border border-rose-500/40 px-2 py-0.5 text-xs text-rose-300">Delete</button>` : ""}
            </td>
          </tr>
        </tbody>
      </table>
    </div>
    <ul v-else class="space-y-2">
      <li v-for="row in rows" :key="String(row.id)" data-testid="slice-row" class="flex flex-col gap-2 rounded-lg border border-slate-800 bg-slate-950 px-3 py-2 text-sm">
        <div class="flex flex-wrap items-center justify-between gap-2">
          <div class="flex items-start gap-2.5 flex-1">
            <input data-testid="slice-select-row" type="checkbox" :checked="selectedIds.includes(String(row.id))" @change="selectedIds = toggleRowSelection(selectedIds, String(row.id))" class="mt-1" />
            ${hasUpdate ? `<div v-if="editingId === String(row.id)" data-testid="slice-edit-form" class="flex flex-wrap flex-1 items-center gap-2">
              ${effectiveEditFields.map((f) => renderVueField(f, "edit")).join("\n              ")}
              <button data-testid="slice-save-btn" type="button" @click="handleSaveUpdate(row)" class="rounded border border-emerald-500/40 px-2 py-1 text-xs text-emerald-300">Save</button>
              <button type="button" @click="editingId = null; editFieldErrors = {}" class="rounded border border-slate-700 px-2 py-1 text-xs text-slate-300">Cancel</button>
              <span v-for="(msg, field) in editFieldErrors" :key="String(field)" :data-testid="'slice-edit-error-' + String(field)" role="alert" class="text-xs text-rose-300">{{ msg }}</span>
            </div>
            <div v-else class="space-y-1">
              <div class="flex flex-wrap items-center gap-2">
                <span class="font-medium text-white">{{ String(row[${JSON.stringify(firstLabelField)}] ?? row.id) }}</span>
                <span v-if="Boolean(row.state ?? row.status)" data-testid="slice-row-status" :class="statusBadgeClass(row.state ?? row.status)">{{ String(row.state ?? row.status ?? "") }}</span>
              </div>
              ${secondaryDisplayFields.length > 0 ? `<div data-testid="slice-row-meta" class="flex flex-wrap items-center gap-x-3 gap-y-0.5 text-xs text-slate-400">
                ${secondaryDisplayFields.map((f) => `<span>${f.name}: <strong class="text-slate-200">{{ formatFieldValue(row[${JSON.stringify(f.name)}], ${JSON.stringify(f.typeName)}) }}</strong></span>`).join("\n                ")}
              </div>` : ""}
            </div>` : `<div class="space-y-1">
              <div class="flex flex-wrap items-center gap-2">
                <span class="font-medium text-white">{{ String(row[${JSON.stringify(firstLabelField)}] ?? row.id) }}</span>
                <span v-if="Boolean(row.state ?? row.status)" data-testid="slice-row-status" :class="statusBadgeClass(row.state ?? row.status)">{{ String(row.state ?? row.status ?? "") }}</span>
              </div>
              ${secondaryDisplayFields.length > 0 ? `<div data-testid="slice-row-meta" class="flex flex-wrap items-center gap-x-3 gap-y-0.5 text-xs text-slate-400">
                ${secondaryDisplayFields.map((f) => `<span>${f.name}: <strong class="text-slate-200">{{ formatFieldValue(row[${JSON.stringify(f.name)}], ${JSON.stringify(f.typeName)}) }}</strong></span>`).join("\n                ")}
              </div>` : ""}
            </div>`}
          </div>
          <div class="flex items-center gap-1.5">
            ${hasDetail ? `<button data-testid="slice-detail-btn" type="button" @click="handleToggleDetail(row)" class="rounded border border-slate-700 px-2 py-1 text-xs text-slate-300">{{ detailRowId === String(row.id) ? "Hide" : "Details" }}</button>` : ""}
            ${incomingRels.length > 0 ? `<button data-testid="slice-related-btn" type="button" @click="handleToggleRelated(row)" class="rounded border border-slate-700 px-2 py-1 text-xs text-slate-300">Related</button>` : ""}
            ${hasUpdate ? `<button data-testid="slice-edit-btn" type="button" @click="startEditing(row)" class="rounded border border-slate-700 px-2 py-1 text-xs text-slate-200">Edit</button>` : ""}
            ${hasApprove ? `<button data-testid="slice-approve-btn" type="button" @click="handleApprove(row)" class="rounded border border-emerald-500/40 px-2.5 py-1 text-xs text-emerald-300">Approve</button>` : ""}
            ${hasDelete ? `<button data-testid="slice-delete-btn" type="button" @click="pendingDeleteRows = [row]" class="rounded border border-rose-500/40 px-2 py-1 text-xs text-rose-300">Delete</button>` : ""}
          </div>
        </div>
        ${hasDetail ? `<div v-if="detailRowId === String(row.id)" data-testid="slice-detail-drawer" class="rounded border border-slate-800 bg-slate-900/80 px-3 py-2 text-xs text-slate-300 space-y-2">
          <div v-if="detailLoading">Loading details...</div>
          <dl v-else class="grid grid-cols-2 gap-x-4 gap-y-1">
            ${allDetailFields.map((f) => `<div class="flex items-center justify-between gap-2"><dt class="text-slate-400">${f.name}</dt><dd class="text-slate-100">{{ formatFieldValue((detailRecord ?? row)[${JSON.stringify(f.name)}], ${JSON.stringify(f.typeName)}) }}</dd></div>`).join("\n            ")}
          </dl>
        </div>` : ""}
        ${incomingRels.length > 0 ? `<div v-if="expandedRowId === String(row.id)" data-testid="slice-related-list" class="rounded border border-slate-800 bg-slate-900/70 px-2.5 py-1.5 text-xs text-slate-300 space-y-1">
          <div v-if="(relatedRows[String(row.id)] ?? []).length === 0">No related items.</div>
          <div v-for="(item, idx) in (relatedRows[String(row.id)] ?? [])" :key="idx">{{ item.label }}</div>
        </div>` : ""}
      </li>
    </ul>
    ${hasDelete ? `<div v-if="pendingDeleteRows.length > 0" role="dialog" aria-modal="true" data-testid="slice-confirm-dialog" class="rounded-lg border border-rose-500/40 bg-slate-950 p-3 text-xs text-slate-200 flex flex-wrap items-center justify-between gap-2">
      <span>Confirm deletion of {{ pendingDeleteRows.length }} ${input.className} record(s)?</span>
      <div class="flex items-center gap-2">
        <button data-testid="slice-confirm-cancel" type="button" @click="pendingDeleteRows = []" class="rounded border border-slate-700 px-2.5 py-1 text-slate-300">Cancel</button>
        <button data-testid="slice-confirm-ok" type="button" @click="executeDeleteRows(pendingDeleteRows)" class="rounded bg-rose-500 px-2.5 py-1 font-medium text-white">Confirm Delete</button>
      </div>
    </div>` : ""}
    ${hasList ? `<div class="flex items-center justify-between text-xs text-slate-400">
      <button data-testid="slice-page-prev" type="button" :disabled="pageOffset === 0" @click="pageOffset = Math.max(0, pageOffset - PAGE_SIZE)" class="rounded border border-slate-700 px-2 py-1 text-slate-200 disabled:opacity-40">Prev</button>
      <span data-testid="slice-page-indicator">Page {{ Math.floor(pageOffset / PAGE_SIZE) + 1 }}</span>
      <button data-testid="slice-page-next" type="button" :disabled="rows.length < PAGE_SIZE" @click="pageOffset += PAGE_SIZE" class="rounded border border-slate-700 px-2 py-1 text-slate-200 disabled:opacity-40">Next</button>
    </div>` : ""}
  </div>
</template>
`,
    };
  }

  // Svelte 5 (store-compatible subscription)
  return {
    path,
    content: `<script lang="ts">
import { onDestroy, onMount } from "svelte";
import { createProcedureMutationController, createProcedureQuerySubscription, type ProcedureQuerySnapshot } from "@supacloud/query";
import { ${hasDetail ? "apiClient, " : ""}bindSliceRealtime, createUserApi, formatApiError, queryClient } from "../../lib/api";
import { ${primitiveImports} } from "../../lib/ui-primitives";
${needsSupabaseImport ? 'import { supabase } from "../../lib/supabase";\n' : ""}${relationTypeBlock}
interface CreateFormState {
${formInterfaceFields || "  title: string;"}
}

interface EditFormState {
${editInterfaceFields || "  title: string;"}
}

type RowItem = ${rowType};
${hasCreate ? `const CREATE_VALIDATION_RULES: readonly FieldValidationRule[] = ${createRulesLiteral};` : ""}
${hasUpdate ? `const EDIT_VALIDATION_RULES: readonly FieldValidationRule[] = ${editRulesLiteral};` : ""}
let { userKey }: { userKey: string } = $props();
const api = createUserApi(userKey);
let form = $state<CreateFormState>({ ${formDefaultsExpr || 'title: ""'} });
let actionError = $state<string | null>(null);
${hasCreate ? "let fieldErrors = $state<Record<string, string>>({});" : ""}
${hasUpdate ? "let editFieldErrors = $state<Record<string, string>>({});" : ""}
let viewMode = $state<"cards" | "table">("cards");
let selectedIds = $state<string[]>([]);
let optimisticUpdated = $state<Record<string, Partial<RowItem>>>({});
let optimisticDeletedIds = $state<string[]>([]);
${hasList ? "let searchInputEl = $state<HTMLInputElement | null>(null);" : ""}
${hasDelete ? `let pendingDeleteRows = $state<RowItem[]>([]);` : ""}
${hasUpdate ? `let editingId = $state<string | null>(null);\nlet editForm = $state<EditFormState>({ ${editDefaultsExpr || 'title: ""'} });` : ""}
${storageBucket ? 'let uploadedSignedUrl = $state<string | null>(null);' : ""}
${outgoingRels.length > 0 ? 'let relationOptions = $state<Record<string, readonly RelationOption[]>>({});' : ""}
${incomingRels.length > 0 ? 'let expandedRowId = $state<string | null>(null);\nlet relatedRows = $state<Record<string, readonly { readonly label: string }[]>>({});' : ""}
${hasDetail ? `let detailRowId = $state<string | null>(null);\nlet detailRecord = $state<RowItem | null>(null);\nlet detailLoading = $state(false);` : ""}
${outgoingRels.length > 0 ? `onMount(() => {
  let active = true;
  void (async () => {
    const next: Record<string, readonly RelationOption[]> = {};
    ${outgoingRels.map((rel) => `{
      const res = await supabase.from(${JSON.stringify(rel.targetTable)}).select(${JSON.stringify(`${rel.targetColumn}, ${rel.labelField}`)});
      if (!res.error && Array.isArray(res.data)) {
        next[${JSON.stringify(rel.fieldName)}] = extractRelationOptions(res.data, ${JSON.stringify(rel.targetColumn)}, ${JSON.stringify(rel.labelField)});
      }
    }`).join("\n    ")}
    if (active) relationOptions = next;
  })();
  return () => { active = false; };
});` : ""}
${hasList ? `let searchQuery = $state("");
let sortBy = $state<string>(${JSON.stringify(defaultSortField)});
let sortDir = $state<"asc" | "desc">("asc");
let pageOffset = $state(0);
const PAGE_SIZE = 20;
let listState = $state<ProcedureQuerySnapshot<unknown>>({
  data: undefined,
  error: null,
  status: "pending",
  isPending: true,
  isFetching: true,
  isError: false,
  isSuccess: false,
});
$effect(() => {
  const trimmed = searchQuery.trim();
  const listSub = createProcedureQuerySubscription(
    queryClient,
    api.${input.controllerKey}.query.queryOptions({
      query: {
        ...(trimmed ? { q: trimmed } : {}),
        sortBy,
        sortDir,
        limit: String(PAGE_SIZE),
        offset: String(pageOffset),
      },
    }),
  );
  const unsub = listSub.subscribe((snap) => { listState = snap; });
  return () => {
    unsub();
    listSub.destroy();
  };
});
const rt = bindSliceRealtime({
  userKey,
  schema: ${JSON.stringify(modelSchema)},
  table: ${JSON.stringify(modelTable)},
  tags: [${JSON.stringify(`${input.slug}.list`)}, ${JSON.stringify(`${input.slug}.detail`)}],
});` : ""}
${hasCreate ? `const createCtrl = createProcedureMutationController(queryClient, api.${input.controllerKey}.create.mutationOptions({ queryClient }));` : ""}
${hasUpdate ? `const updateCtrl = createProcedureMutationController(queryClient, api.${input.controllerKey}.update.mutationOptions({ queryClient }));` : ""}
${hasDelete ? `const deleteCtrl = createProcedureMutationController(queryClient, api.${input.controllerKey}.remove.mutationOptions({ queryClient }));` : ""}
${hasApprove ? `const approveCtrl = createProcedureMutationController(queryClient, api.${input.controllerKey}.approve.mutationOptions({ queryClient }));` : ""}

onDestroy(() => {
  ${hasList ? "void rt.unsubscribe();" : ""}
  ${hasCreate ? "createCtrl.destroy();" : ""}
  ${hasUpdate ? "updateCtrl.destroy();" : ""}
  ${hasDelete ? "deleteCtrl.destroy();" : ""}
  ${hasApprove ? "approveCtrl.destroy();" : ""}
});

${hasList ? `function handleColumnSort(col: string) {
  if (sortBy === col) {
    sortDir = sortDir === "asc" ? "desc" : "asc";
  } else {
    sortBy = col;
    sortDir = "asc";
  }
  pageOffset = 0;
}` : ""}

${hasCreate ? `async function handleCreate(event: SubmitEvent) {
  event.preventDefault();
  const errs = validateFormValues(form, CREATE_VALIDATION_RULES);
  if (Object.keys(errs).length > 0) {
    fieldErrors = errs;
    return;
  }
  fieldErrors = {};
  actionError = null;
  try {
    await createCtrl.mutateAsync({ input: { body: { ${createInputExpr} } }, execution: { idempotencyKey: crypto.randomUUID() } });
    form = { ${formDefaultsExpr || 'title: ""'} };
  } catch (err) {
    actionError = formatApiError(err);
  }
}` : ""}

${hasUpdate ? `function startEditing(row: RowItem) {
  editingId = String(row.id);
  editFieldErrors = {};
  editForm = { ${editInitFromRowExpr} };
}

async function handleSaveUpdate(row: RowItem) {
  const errs = validateFormValues(editForm, EDIT_VALIDATION_RULES);
  if (Object.keys(errs).length > 0) {
    editFieldErrors = errs;
    return;
  }
  ${needsEditFirstFieldTrimGuard ? `if (!String(editForm.${firstLabelField} ?? "").trim()) return;` : ""}
  const rowId = String(row.id);
  editFieldErrors = {};
  actionError = null;
  optimisticUpdated = { ...optimisticUpdated, [rowId]: { ...editForm } as Partial<RowItem> };
  try {
    await updateCtrl.mutateAsync({
      input: { params: { id: rowId }, body: { ${editInputExpr}${updateVersionExpr} } },
      execution: { idempotencyKey: crypto.randomUUID() },
    });
    editingId = null;
    editForm = { ${editDefaultsExpr || 'title: ""'} };
  } catch (err) {
    actionError = formatApiError(err);
  } finally {
    const next = { ...optimisticUpdated };
    delete next[rowId];
    optimisticUpdated = next;
  }
}` : ""}

${hasDelete ? `async function executeDeleteRows(targets: readonly RowItem[]) {
  if (targets.length === 0) return;
  actionError = null;
  const targetIds = targets.map((r) => String(r.id));
  pendingDeleteRows = [];
  optimisticDeletedIds = [...new Set([...optimisticDeletedIds, ...targetIds])];
  const removedIds: string[] = [];
  try {
    for (const row of targets) {
      await deleteCtrl.mutateAsync({
        input: { params: { id: String(row.id) } },
        execution: { idempotencyKey: crypto.randomUUID() },
      });
      removedIds.push(String(row.id));
    }
    selectedIds = selectedIds.filter((id) => !removedIds.includes(id));
  } catch (err) {
    optimisticDeletedIds = optimisticDeletedIds.filter((id) => !targetIds.includes(id));
    actionError = formatApiError(err);
  } finally {
    optimisticDeletedIds = optimisticDeletedIds.filter((id) => !removedIds.includes(id));
  }
}` : ""}

${hasApprove ? `async function handleApprove(row: RowItem) {
  const rowId = String(row.id);
  actionError = null;
  optimisticUpdated = { ...optimisticUpdated, [rowId]: { state: "approved", status: "approved" } };
  try {
    await approveCtrl.mutateAsync({
      input: { params: { id: rowId }, ...(${approvePayload}) },
      execution: { idempotencyKey: crypto.randomUUID() },
    });
  } catch (err) {
    actionError = formatApiError(err);
  } finally {
    const next = { ...optimisticUpdated };
    delete next[rowId];
    optimisticUpdated = next;
  }
}

async function handleBulkApprove() {
  const targets = rows.filter((r) => selectedIds.includes(String(r.id)));
  for (const row of targets) {
    await handleApprove(row);
  }
  selectedIds = [];
}` : ""}

${hasDetail ? `async function openDetailById(key: string, fallbackRow?: RowItem) {
  detailRowId = key;
  detailLoading = true;
  try {
    const fetched = await apiClient.${input.controllerKey}.detail({ params: { id: key } });
    detailRecord = (fetched && typeof fetched === "object" ? (fetched as RowItem) : null) ?? fallbackRow ?? null;
  } catch {
    detailRecord = fallbackRow ?? null;
  } finally {
    detailLoading = false;
  }
}

async function handleToggleDetail(row: RowItem) {
  const key = String(row.id);
  if (detailRowId === key) {
    detailRowId = null;
    detailRecord = null;
    window.location.hash = buildSliceHashRoute(${JSON.stringify(input.slug)});
    return;
  }
  window.location.hash = buildSliceHashRoute(${JSON.stringify(input.slug)}, key);
  await openDetailById(key, row);
}` : ""}

onMount(() => {
  ${hasDetail ? `const syncDetailFromHash = () => {
    const route = parseSliceHashRoute(window.location.hash, "");
    if (route.slug === ${JSON.stringify(input.slug)} && route.detailId) {
      if (detailRowId !== route.detailId) {
        void openDetailById(route.detailId);
      }
    } else if (detailRowId !== null) {
      detailRowId = null;
      detailRecord = null;
    }
  };
  syncDetailFromHash();
  window.addEventListener("hashchange", syncDetailFromHash);` : ""}
  const onKeyDown = (event: KeyboardEvent) => {
    if (event.key === "Escape") {
      ${hasDelete ? `if (pendingDeleteRows.length > 0) { pendingDeleteRows = []; return; }` : ""}
      ${hasDetail ? `if (detailRowId !== null) { detailRowId = null; detailRecord = null; window.location.hash = buildSliceHashRoute(${JSON.stringify(input.slug)}); return; }` : ""}
      ${hasUpdate ? `if (editingId !== null) { editingId = null; return; }` : ""}
    }
    if (event.key === "/" && !event.metaKey && !event.ctrlKey && !event.altKey) {
      const tag = (document.activeElement as { tagName?: string } | null)?.tagName ?? "";
      if (tag !== "INPUT" && tag !== "TEXTAREA" && tag !== "SELECT") {
        ${hasList ? `event.preventDefault();\n        searchInputEl?.focus();` : ""}
      }
    }
  };
  window.addEventListener("keydown", onKeyDown);
  return () => {
    ${hasDetail ? `window.removeEventListener("hashchange", syncDetailFromHash);` : ""}
    window.removeEventListener("keydown", onKeyDown);
  };
});

${incomingRels.length > 0 ? `async function handleToggleRelated(row: RowItem) {
  const key = String(row.id);
  if (expandedRowId === key) {
    expandedRowId = null;
    return;
  }
  expandedRowId = key;
  const loaded: { readonly label: string }[] = [];
  ${incomingRels.map((rel) => `{
    const res = await supabase.from(${JSON.stringify(rel.childTable)}).select("*").eq(${JSON.stringify(rel.fkColumn)}, row.id);
    if (!res.error && Array.isArray(res.data)) {
      for (const item of extractRelationOptions(res.data, "id", ${JSON.stringify(rel.labelField)})) {
        loaded.push({ label: \`${rel.childModel}: \${item.label}\` });
      }
    }
  }`).join("\n  ")}
  relatedRows = { ...relatedRows, [key]: loaded };
}` : ""}

${storageBucket ? `async function handleFileUpload(event: Event) {
  const inputEl = event.currentTarget as HTMLInputElement | null;
  const file = inputEl?.files?.[0];
  if (!file) return;
  actionError = null;
  const { data: sessData } = await supabase.auth.getSession();
  const tenantFolder = String(sessData.session?.user.app_metadata?.["tenant_id"] ?? userKey);
  const objectPath = \`\${tenantFolder}/\${crypto.randomUUID()}-\${file.name}\`;
  const up = await supabase.storage.from(${JSON.stringify(storageBucket)}).upload(objectPath, file);
  if (up.error) {
    actionError = up.error.message;
    return;
  }
  const signed = await supabase.storage.from(${JSON.stringify(storageBucket)}).createSignedUrl(objectPath, 3600);
  if (signed.error) {
    actionError = signed.error.message;
    return;
  }
  uploadedSignedUrl = signed.data.signedUrl;
}` : ""}

${hasList ? `let serverRows = $derived(Array.isArray(listState.data) ? (listState.data as RowItem[]) : []);
let rows = $derived(applyOptimisticRows(serverRows, { updated: optimisticUpdated, deletedIds: optimisticDeletedIds }));
let isInitialLoading = $derived(listState.isPending && serverRows.length === 0);` : `const rows: RowItem[] = (void optimisticUpdated, void optimisticDeletedIds, []);
let isInitialLoading = $derived(false);`}
let visibleIds = $derived(rows.map((r) => String(r.id)));
let allSelected = $derived(visibleIds.length > 0 && visibleIds.every((id) => selectedIds.includes(id)));
</script>

<div data-testid="slice-panel" class="rounded-xl border border-slate-800 bg-[var(--sc-surface,#0f172a)] p-4 space-y-4">
  <div class="flex flex-wrap items-center justify-between gap-2">
    <div class="flex items-center gap-3">
      <h3 class="text-sm font-semibold text-white">${input.className}</h3>
      <div class="inline-flex rounded-lg border border-slate-800 bg-slate-950 p-0.5 text-xs">
        <button data-testid="slice-view-list" type="button" onclick={() => { viewMode = "cards"; }} class={viewMode === "cards" ? "rounded bg-slate-800 px-2 py-0.5 text-white" : "px-2 py-0.5 text-slate-400"}>Cards</button>
        <button data-testid="slice-view-table" type="button" onclick={() => { viewMode = "table"; }} class={viewMode === "table" ? "rounded bg-slate-800 px-2 py-0.5 text-white" : "px-2 py-0.5 text-slate-400"}>Table</button>
      </div>
    </div>
    ${storageBucket ? `<label class="cursor-pointer rounded border border-slate-700 px-2.5 py-1 text-xs text-slate-200 hover:bg-slate-800">
      Upload to ${storageBucket}
      <input data-testid="slice-upload-input" type="file" class="hidden" onchange={handleFileUpload} />
    </label>` : ""}
  </div>
  ${storageBucket ? `{#if uploadedSignedUrl}<div data-testid="slice-signed-url" class="text-xs text-emerald-300 truncate">Signed URL: <a href={uploadedSignedUrl} target="_blank" rel="noreferrer" class="underline">{uploadedSignedUrl}</a></div>{/if}` : ""}
  ${hasCreate ? `<form novalidate data-testid="slice-create-form" onsubmit={handleCreate} class="flex flex-wrap items-center gap-2">
    ${formFields.map((f) => renderSvelteField(f, "create")).join("\n    ")}
    <button data-testid="slice-create-submit" type="submit" class="rounded-lg bg-emerald-500 px-3 py-1.5 text-sm font-medium text-slate-950">Create</button>
  </form>
  {#if Object.keys(fieldErrors).length > 0}
    <div class="flex flex-wrap gap-2 text-xs text-rose-300">
      {#each Object.entries(fieldErrors) as [field, msg] (field)}
        <span data-testid={"slice-field-error-" + field} role="alert">{msg}</span>
      {/each}
    </div>
  {/if}` : ""}
  {#if actionError}
    <div data-testid="slice-error" class="rounded border border-rose-500/40 bg-rose-950/50 px-3 py-2 text-xs text-rose-200">{actionError}</div>
  {/if}
  ${hasList ? `<div class="flex flex-wrap items-center gap-2">
    <label class="flex items-center gap-1.5 text-xs text-slate-400">
      <input data-testid="slice-select-all" type="checkbox" checked={allSelected} onchange={() => { selectedIds = toggleSelectAllRows(selectedIds, visibleIds); }} />
      All
    </label>
    <input
      bind:this={searchInputEl}
      data-testid="slice-search-input"
      type="search"
      bind:value={searchQuery}
      oninput={() => { pageOffset = 0; }}
      placeholder=${JSON.stringify(`Search ${input.className}...`)}
      aria-label="search"
      class="min-w-36 flex-1 rounded-lg border border-slate-700 bg-slate-950 px-3 py-1.5 text-sm text-white"
    />
    <select
      data-testid="slice-sort-by"
      bind:value={sortBy}
      onchange={() => { pageOffset = 0; }}
      aria-label="sort-by"
      class="rounded-lg border border-slate-700 bg-slate-950 px-2.5 py-1.5 text-xs text-white"
    >
      ${sortOptionTags}
    </select>
    <select
      data-testid="slice-sort-dir"
      bind:value={sortDir}
      onchange={() => { pageOffset = 0; }}
      aria-label="sort-dir"
      class="rounded-lg border border-slate-700 bg-slate-950 px-2.5 py-1.5 text-xs text-white"
    >
      <option value="asc">asc</option>
      <option value="desc">desc</option>
    </select>
  </div>` : ""}
  {#if selectedIds.length > 0}
    <div data-testid="slice-bulk-bar" class="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-emerald-500/30 bg-emerald-950/20 px-3 py-2 text-xs text-slate-200">
      <span>{selectedIds.length} selected</span>
      <div class="flex items-center gap-2">
        ${hasApprove ? `<button data-testid="slice-bulk-approve-btn" type="button" onclick={() => void handleBulkApprove()} class="rounded border border-emerald-500/40 px-2.5 py-1 text-emerald-300">Approve Selected</button>` : ""}
        ${hasDelete ? `<button data-testid="slice-bulk-delete-btn" type="button" onclick={() => { pendingDeleteRows = rows.filter((r) => selectedIds.includes(String(r.id))); }} class="rounded border border-rose-500/40 px-2.5 py-1 text-rose-300">Delete Selected</button>` : ""}
        <button type="button" onclick={() => { selectedIds = []; }} class="rounded border border-slate-700 px-2 py-1 text-slate-300">Clear</button>
      </div>
    </div>
  {/if}
  {#if rows.length === 0 && !isInitialLoading}
    <div data-testid="slice-empty-state" class="rounded-lg border border-dashed border-slate-800 px-4 py-6 text-center text-xs text-slate-400">
      No ${input.className} records yet. Create your first item above.
    </div>
  {:else if viewMode === "table"}
    <div class="overflow-x-auto rounded-lg border border-slate-800">
      <table data-testid="slice-table" class="w-full text-left text-xs text-slate-200">
        <thead class="bg-slate-950 text-slate-400">
          <tr>
            <th class="w-8 px-3 py-2"></th>
            ${tableSortColumns.map((col) => `<th class="px-3 py-2"><button data-testid=${JSON.stringify(`slice-col-sort-${col}`)} type="button" ${hasList ? `onclick={() => handleColumnSort(${JSON.stringify(col)})}` : ""} class="font-medium hover:text-white">${col}</button></th>`).join("\n            ")}
            <th class="px-3 py-2">status</th>
            <th class="px-3 py-2 text-right">actions</th>
          </tr>
        </thead>
        <tbody class="divide-y divide-slate-800 bg-slate-950/60">
          {#each rows as row (String(row.id))}
            <tr data-testid="slice-table-row">
              <td class="px-3 py-2"><input data-testid="slice-select-row" type="checkbox" checked={selectedIds.includes(String(row.id))} onchange={() => { selectedIds = toggleRowSelection(selectedIds, String(row.id)); }} /></td>
              <td class="px-3 py-2 font-medium text-white">{String(row[${JSON.stringify(firstLabelField)}] ?? row.id)}</td>
              ${secondaryDisplayFields.map((f) => `<td class="px-3 py-2 text-slate-300">{formatFieldValue(row[${JSON.stringify(f.name)}], ${JSON.stringify(f.typeName)})}</td>`).join("\n              ")}
              <td class="px-3 py-2">{#if Boolean(row.state ?? row.status)}<span data-testid="slice-row-status" class={statusBadgeClass(row.state ?? row.status)}>{String(row.state ?? row.status ?? "")}</span>{/if}</td>
              <td class="px-3 py-2 text-right space-x-1">
                ${hasDetail ? `<button data-testid="slice-detail-btn" type="button" onclick={() => void handleToggleDetail(row)} class="rounded border border-slate-700 px-2 py-0.5 text-xs text-slate-300">{detailRowId === String(row.id) ? "Hide" : "Details"}</button>` : ""}
                ${hasUpdate ? `<button data-testid="slice-edit-btn" type="button" onclick={() => { viewMode = "cards"; startEditing(row); }} class="rounded border border-slate-700 px-2 py-0.5 text-xs text-slate-200">Edit</button>` : ""}
                ${hasApprove ? `<button data-testid="slice-approve-btn" type="button" onclick={() => void handleApprove(row)} class="rounded border border-emerald-500/40 px-2 py-0.5 text-xs text-emerald-300">Approve</button>` : ""}
                ${hasDelete ? `<button data-testid="slice-delete-btn" type="button" onclick={() => { pendingDeleteRows = [row]; }} class="rounded border border-rose-500/40 px-2 py-0.5 text-xs text-rose-300">Delete</button>` : ""}
              </td>
            </tr>
          {/each}
        </tbody>
      </table>
    </div>
  {:else}
    <ul class="space-y-2">
      {#each rows as row (String(row.id))}
        <li data-testid="slice-row" class="flex flex-col gap-2 rounded-lg border border-slate-800 bg-slate-950 px-3 py-2 text-sm">
          <div class="flex flex-wrap items-center justify-between gap-2">
            <div class="flex items-start gap-2.5 flex-1">
              <input data-testid="slice-select-row" type="checkbox" checked={selectedIds.includes(String(row.id))} onchange={() => { selectedIds = toggleRowSelection(selectedIds, String(row.id)); }} class="mt-1" />
              ${hasUpdate ? `{#if editingId === String(row.id)}
                <div data-testid="slice-edit-form" class="flex flex-wrap flex-1 items-center gap-2">
                  ${effectiveEditFields.map((f) => renderSvelteField(f, "edit")).join("\n                  ")}
                  <button data-testid="slice-save-btn" type="button" onclick={() => void handleSaveUpdate(row)} class="rounded border border-emerald-500/40 px-2 py-1 text-xs text-emerald-300">Save</button>
                  <button type="button" onclick={() => { editingId = null; editFieldErrors = {}; }} class="rounded border border-slate-700 px-2 py-1 text-xs text-slate-300">Cancel</button>
                  {#each Object.entries(editFieldErrors) as [field, msg] (field)}
                    <span data-testid={"slice-edit-error-" + field} role="alert" class="text-xs text-rose-300">{msg}</span>
                  {/each}
                </div>
              {:else}
                <div class="space-y-1">
                  <div class="flex flex-wrap items-center gap-2">
                    <span class="font-medium text-white">{String(row[${JSON.stringify(firstLabelField)}] ?? row.id)}</span>
                    {#if Boolean(row.state ?? row.status)}
                      <span data-testid="slice-row-status" class={statusBadgeClass(row.state ?? row.status)}>{String(row.state ?? row.status ?? "")}</span>
                    {/if}
                  </div>
                  ${secondaryDisplayFields.length > 0 ? `<div data-testid="slice-row-meta" class="flex flex-wrap items-center gap-x-3 gap-y-0.5 text-xs text-slate-400">
                    ${secondaryDisplayFields.map((f) => `<span>${f.name}: <strong class="text-slate-200">{formatFieldValue(row[${JSON.stringify(f.name)}], ${JSON.stringify(f.typeName)})}</strong></span>`).join("\n                    ")}
                  </div>` : ""}
                </div>
              {/if}` : `<div class="space-y-1">
                <div class="flex flex-wrap items-center gap-2">
                  <span class="font-medium text-white">{String(row[${JSON.stringify(firstLabelField)}] ?? row.id)}</span>
                  {#if Boolean(row.state ?? row.status)}
                    <span data-testid="slice-row-status" class={statusBadgeClass(row.state ?? row.status)}>{String(row.state ?? row.status ?? "")}</span>
                  {/if}
                </div>
                ${secondaryDisplayFields.length > 0 ? `<div data-testid="slice-row-meta" class="flex flex-wrap items-center gap-x-3 gap-y-0.5 text-xs text-slate-400">
                  ${secondaryDisplayFields.map((f) => `<span>${f.name}: <strong class="text-slate-200">{formatFieldValue(row[${JSON.stringify(f.name)}], ${JSON.stringify(f.typeName)})}</strong></span>`).join("\n                  ")}
                </div>` : ""}
              </div>`}
            </div>
            <div class="flex items-center gap-1.5">
              ${hasDetail ? `<button data-testid="slice-detail-btn" type="button" onclick={() => void handleToggleDetail(row)} class="rounded border border-slate-700 px-2 py-1 text-xs text-slate-300">{detailRowId === String(row.id) ? "Hide" : "Details"}</button>` : ""}
              ${incomingRels.length > 0 ? `<button data-testid="slice-related-btn" type="button" onclick={() => void handleToggleRelated(row)} class="rounded border border-slate-700 px-2 py-1 text-xs text-slate-300">Related</button>` : ""}
              ${hasUpdate ? `<button data-testid="slice-edit-btn" type="button" onclick={() => startEditing(row)} class="rounded border border-slate-700 px-2 py-1 text-xs text-slate-200">Edit</button>` : ""}
              ${hasApprove ? `<button data-testid="slice-approve-btn" type="button" onclick={() => void handleApprove(row)} class="rounded border border-emerald-500/40 px-2.5 py-1 text-xs text-emerald-300">Approve</button>` : ""}
              ${hasDelete ? `<button data-testid="slice-delete-btn" type="button" onclick={() => { pendingDeleteRows = [row]; }} class="rounded border border-rose-500/40 px-2 py-1 text-xs text-rose-300">Delete</button>` : ""}
            </div>
          </div>
          ${hasDetail ? `{#if detailRowId === String(row.id)}
            <div data-testid="slice-detail-drawer" class="rounded border border-slate-800 bg-slate-900/80 px-3 py-2 text-xs text-slate-300 space-y-2">
              {#if detailLoading}
                <div>Loading details...</div>
              {:else}
                <dl class="grid grid-cols-2 gap-x-4 gap-y-1">
                  ${allDetailFields.map((f) => `<div class="flex items-center justify-between gap-2"><dt class="text-slate-400">${f.name}</dt><dd class="text-slate-100">{formatFieldValue((detailRecord ?? row)[${JSON.stringify(f.name)}], ${JSON.stringify(f.typeName)})}</dd></div>`).join("\n                  ")}
                </dl>
              {/if}
            </div>
          {/if}` : ""}
          ${incomingRels.length > 0 ? `{#if expandedRowId === String(row.id)}
            <div data-testid="slice-related-list" class="rounded border border-slate-800 bg-slate-900/70 px-2.5 py-1.5 text-xs text-slate-300 space-y-1">
              {#if (relatedRows[String(row.id)] ?? []).length === 0}
                <div>No related items.</div>
              {:else}
                {#each (relatedRows[String(row.id)] ?? []) as item, idx (idx)}
                  <div>{item.label}</div>
                {/each}
              {/if}
            </div>
          {/if}` : ""}
        </li>
      {/each}
    </ul>
  {/if}
  ${hasDelete ? `{#if pendingDeleteRows.length > 0}
    <div role="dialog" aria-modal="true" data-testid="slice-confirm-dialog" class="rounded-lg border border-rose-500/40 bg-slate-950 p-3 text-xs text-slate-200 flex flex-wrap items-center justify-between gap-2">
      <span>Confirm deletion of {pendingDeleteRows.length} ${input.className} record(s)?</span>
      <div class="flex items-center gap-2">
        <button data-testid="slice-confirm-cancel" type="button" onclick={() => { pendingDeleteRows = []; }} class="rounded border border-slate-700 px-2.5 py-1 text-slate-300">Cancel</button>
        <button data-testid="slice-confirm-ok" type="button" onclick={() => void executeDeleteRows(pendingDeleteRows)} class="rounded bg-rose-500 px-2.5 py-1 font-medium text-white">Confirm Delete</button>
      </div>
    </div>
  {/if}` : ""}
  ${hasList ? `<div class="flex items-center justify-between text-xs text-slate-400">
    <button data-testid="slice-page-prev" type="button" disabled={pageOffset === 0} onclick={() => { pageOffset = Math.max(0, pageOffset - PAGE_SIZE); }} class="rounded border border-slate-700 px-2 py-1 text-slate-200 disabled:opacity-40">Prev</button>
    <span data-testid="slice-page-indicator">Page {Math.floor(pageOffset / PAGE_SIZE) + 1}</span>
    <button data-testid="slice-page-next" type="button" disabled={rows.length < PAGE_SIZE} onclick={() => { pageOffset += PAGE_SIZE; }} class="rounded border border-slate-700 px-2 py-1 text-slate-200 disabled:opacity-40">Next</button>
  </div>` : ""}
</div>
`,
  };
}

export function buildSliceUiTestFile(input: SliceUiScaffoldInput): { path: string; content: string } {
  const ext = input.framework === "react" ? "tsx" : input.framework;
  const panelFile = `${input.className}Panel.${ext}`;
  const path = `web/src/features/${input.slug}/${input.className}Panel.test.ts`;
  const hasList = input.ops.includes("list");
  const hasDetail = input.ops.includes("detail");
  const hasCreate = input.ops.includes("create");
  const hasUpdate = input.ops.includes("update");
  const hasDelete = input.ops.includes("delete");
  const hasApprove = input.ops.includes("approve");
  const defaultSortField = (input.sortableFields && input.sortableFields[0]) ? input.sortableFields[0] : "id";
  const { secondaryDisplayFields } = resolveSliceUiDisplayGroup(input);
  const hasSecondaryMeta = secondaryDisplayFields.length > 0;

  const content = `import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, test } from "bun:test";

describe(${JSON.stringify(`${input.className}Panel`)}, () => {
  const panelSource = readFileSync(resolve(import.meta.dir, ${JSON.stringify(panelFile)}), "utf8");

  test("declares expected UI testids and query/mutation bindings", () => {
    expect(panelSource).toContain('data-testid="slice-panel"');
    expect(panelSource).toContain("ui-primitives");
    expect(panelSource).toContain("formatFieldValue");
    expect(panelSource).toContain("statusBadgeClass");
    expect(panelSource).toContain('data-testid="slice-view-list"');
    expect(panelSource).toContain('data-testid="slice-view-table"');
    expect(panelSource).toContain('data-testid="slice-empty-state"');
${hasList ? `    expect(panelSource).toContain("applyOptimisticRows");` : ""}
${hasSecondaryMeta ? `    expect(panelSource).toContain('data-testid="slice-row-meta"');` : ""}
${hasDetail ? `    expect(panelSource).toContain('data-testid="slice-detail-btn"');
    expect(panelSource).toContain('data-testid="slice-detail-drawer"');
    expect(panelSource).toContain("buildSliceHashRoute");
    expect(panelSource).toContain("parseSliceHashRoute");` : ""}
${hasList ? `    expect(panelSource).toContain('data-testid="slice-select-all"');
    expect(panelSource).toContain('data-testid="slice-search-input"');
    expect(panelSource).toContain('data-testid="slice-sort-by"');
    expect(panelSource).toContain('data-testid="slice-sort-dir"');
    expect(panelSource).toContain('data-testid="slice-page-prev"');
    expect(panelSource).toContain('data-testid="slice-page-indicator"');
    expect(panelSource).toContain('data-testid="slice-page-next"');
    expect(panelSource).toContain(".query.queryOptions");` : ""}
${hasCreate ? `    expect(panelSource).toContain('data-testid="slice-create-form"');
    expect(panelSource).toContain('data-testid="slice-create-submit"');
    expect(panelSource).toContain("validateFormValues");` : ""}
${hasUpdate ? `    expect(panelSource).toContain('data-testid="slice-edit-form"');
    expect(panelSource).toContain('data-testid="slice-save-btn"');` : ""}
${hasDelete ? `    expect(panelSource).toContain('data-testid="slice-delete-btn"');
    expect(panelSource).toContain('data-testid="slice-confirm-dialog"');
    expect(panelSource).toContain('data-testid="slice-confirm-ok"');` : ""}
${hasApprove ? `    expect(panelSource).toContain('data-testid="slice-approve-btn"');` : ""}
  });
${hasList || hasDetail ? `
  test("wires generated /query and /:id routes when compiled client exists", async () => {
    const clientPath = resolve(import.meta.dir, "../../../generated/client.ts");
    if (!existsSync(clientPath)) return;
    const clientMod: unknown = await import(clientPath);
    const createClient = Reflect.get(clientMod as object, "createApiClient") as
      | ((opts: { baseUrl: string; fetch: typeof fetch }) => Record<string, unknown>)
      | undefined;
    expect(typeof createClient).toBe("function");
    const seenUrls: string[] = [];
    const client = createClient!({
      baseUrl: "http://127.0.0.1:3000/api",
      fetch: (async (url: string | URL | Request) => {
        const u = typeof url === "string" ? url : url instanceof URL ? url.toString() : url.url;
        seenUrls.push(u);
        const body = u.includes("/query") ? "[]" : "null";
        return new Response(body, { status: 200, headers: { "content-type": "application/json" } });
      }) as typeof fetch,
    });
    const controller = client[${JSON.stringify(input.controllerKey)}] as
      | {
          query?: (args: { query?: Record<string, string> }) => Promise<unknown>;
          detail?: (args: { params: { id: string } }) => Promise<unknown>;
        }
      | undefined;
${hasList ? `    expect(typeof controller?.query).toBe("function");
    await controller!.query!({
      query: { q: "Beta", sortBy: ${JSON.stringify(defaultSortField)}, sortDir: "desc", limit: "20", offset: "20" },
    });
    expect(seenUrls[0]).toContain(${JSON.stringify(`/api/${input.slug}/query`)});
    expect(seenUrls[0]).toContain("q=Beta");
    expect(seenUrls[0]).toContain("sortDir=desc");
    expect(seenUrls[0]).toContain("limit=20");
    expect(seenUrls[0]).toContain("offset=20");` : ""}
${hasDetail ? `    expect(typeof controller?.detail).toBe("function");
    await controller!.detail!({ params: { id: "1" } });
    expect(seenUrls.some((u) => u.endsWith(${JSON.stringify(`/api/${input.slug}/1`)}))).toBe(true);` : ""}
  });` : ""}
});
`;
  return { path, content };
}

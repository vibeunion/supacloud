import type { StarterSdkDependencies } from "./app-starter-templates";
import { DESIGN_TOKENS_CSS, UI_PRIMITIVES_SOURCE, type FrontendFramework } from "./app-frontend-templates";

const json = (value: unknown) => JSON.stringify(value, null, 2);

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

export const BROWSER_SUPABASE_CLIENT_SOURCE = `import { createClient, type SupabaseClient } from "@supacloud/js";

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

/**
 * Builds a Zero-Fork FerrisKey OIDC 2.1 Authorization Code + PKCE redirect URL
 * against /auth/v1/authorize (mapped by SupaCloud gateway to /realms/{ref}/protocol/openid-connect/auth).
 */
export async function buildFerrisKeyOidcPkceAuthorizeUrl(options: {
  readonly clientId: string;
  readonly redirectUri: string;
  readonly codeVerifier: string;
  readonly state: string;
  readonly idpHint?: string;
}): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(options.codeVerifier));
  const challenge = btoa(String.fromCharCode(...new Uint8Array(digest)))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
  const url = new URL("/auth/v1/authorize", SUPABASE_PUBLIC_URL);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("client_id", options.clientId);
  url.searchParams.set("redirect_uri", options.redirectUri);
  url.searchParams.set("scope", "openid profile email offline_access");
  url.searchParams.set("code_challenge", challenge);
  url.searchParams.set("code_challenge_method", "S256");
  url.searchParams.set("state", options.state);
  if (options.idpHint) url.searchParams.set("kc_idp_hint", options.idpHint);
  return url.toString();
}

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
        ch.on(type, filter, (payload) => callback(payload));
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
        "@supacloud/js": sdkDependencies["@supacloud/js"],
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
import type { Session } from "@supacloud/js";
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
    const code = new URLSearchParams(window.location.search).get("code");
    if (code) {
      void supabase.auth.exchangeCodeForSession(code).then(({ data, error: exchangeErr }) => {
        if (!active) return;
        if (exchangeErr) setError(exchangeErr.message);
        else setSession(data.session ?? null);
        setLoading(false);
      });
    }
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
        const res = await supabase.auth.signInWithOAuth({
          provider: "oidc" as unknown as SupportedOAuthProvider,
          options: { redirectTo: window.location.origin, queryParams: { kc_action: "UPDATE_PASSWORD" } },
        });
        if (res.error) setError(res.error.message);
        else setInfo("Redirecting to FerrisKey OIDC password recovery.");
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
import type { Session } from "@supacloud/js";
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
import type { Session } from "@supacloud/js";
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
  const code = new URLSearchParams(window.location.search).get("code");
  if (code) {
    const { data: exchanged, error: exchangeErr } = await supabase.auth.exchangeCodeForSession(code);
    if (exchangeErr) error.value = exchangeErr.message;
    else session.value = exchanged.session ?? null;
  }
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
      const res = await supabase.auth.signInWithOAuth({
        provider: "oidc" as unknown as SupportedOAuthProvider,
        options: { redirectTo: window.location.origin, queryParams: { kc_action: "UPDATE_PASSWORD" } },
      });
      if (res.error) error.value = res.error.message;
      else info.value = "Redirecting to FerrisKey OIDC password recovery.";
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
import type { Session } from "@supacloud/js";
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
  const code = new URLSearchParams(window.location.search).get("code");
  if (code) {
    void supabase.auth.exchangeCodeForSession(code).then(({ data, error: exchangeErr }) => {
      if (!active) return;
      if (exchangeErr) error = exchangeErr.message;
      else session = data.session ?? null;
      loading = false;
    });
  }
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
      const res = await supabase.auth.signInWithOAuth({
        provider: "oidc" as unknown as SupportedOAuthProvider,
        options: { redirectTo: window.location.origin, queryParams: { kc_action: "UPDATE_PASSWORD" } },
      });
      if (res.error) error = res.error.message;
      else info = "Redirecting to FerrisKey OIDC password recovery.";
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

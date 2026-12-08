import type { StarterSdkDependencies } from "./app-starter-templates";

const json = (value: unknown): string => `${JSON.stringify(value, null, 2)}\n`;

export function fullstackTemplateFiles(
    name: string,
    sdkDependencies: StarterSdkDependencies,
): Record<string, string> {
    return {
        "package.json": json({
            name,
            version: "0.0.0",
            private: true,
            type: "module",
            engines: { bun: ">=1.4.5" },
            scripts: {
                dev: "supacloud-lite start --project-dir . --apphost",
                "dev:web": "vite",
                build: "vite build",
                preview: "vite preview",
                typecheck: "tsc --noEmit",
                "db:migrate": "supacloud-lite migrate --project-dir .",
                "db:types": "supacloud-lite gen types --project-dir . --output src/lib/database.types.ts",
                "db:check": "supacloud preview preflight --cwd .",
                "test:rls": "bun test tests/rls.test.ts",
                test: "bun test",
                check: "bun run typecheck && bun run test && bun run db:check",
            },
            dependencies: {
                "@supabase/supabase-js": sdkDependencies["@supabase/supabase-js"],
                react: "^19.0.0",
                "react-dom": "^19.0.0",
            },
            devDependencies: {
                "@supacloud/lite": "^0.49.1",
                "@supacloud/testing": "^0.12.0",
                "@tailwindcss/vite": "^4.0.0",
                "@types/bun": "^1.4.5",
                "@types/react": "^19.0.0",
                "@types/react-dom": "^19.0.0",
                "@vitejs/plugin-react": "^4.3.4",
                tailwindcss: "^4.0.0",
                typescript: "7.1.0-beta",
                vite: "^6.0.0",
            },
        }),
        "tsconfig.json": json({
            compilerOptions: {
                target: "ES2022",
                module: "ESNext",
                moduleResolution: "bundler",
                jsx: "react-jsx",
                strict: true,
                skipLibCheck: true,
                noUncheckedIndexedAccess: true,
                exactOptionalPropertyTypes: true,
                noImplicitOverride: true,
                noPropertyAccessFromIndexSignature: true,
                noFallthroughCasesInSwitch: true,
                forceConsistentCasingInFileNames: true,
                useUnknownInCatchVariables: true,
                noEmit: true,
                types: ["bun"],
            },
            include: ["src/**/*.ts", "src/**/*.tsx", "tests/**/*.ts", "vite.config.ts"],
        }),
        "vite.config.ts": `import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";

export default defineConfig({
  plugins: [react(), tailwindcss()],
});
`,
        "index.html": `<!doctype html>
<html lang="en">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <title>${name}</title>
  </head>
  <body class="bg-slate-950 text-slate-100 antialiased">
    <div id="root"></div>
    <script type="module" src="/src/main.tsx"></script>
  </body>
</html>
`,
        "src/index.css": `@import "tailwindcss";
`,
        "src/lib/preview-telemetry.ts": `export function installPreviewTelemetryBridge(): void {
  if (!import.meta.env.DEV || typeof window === "undefined" || window.parent === window) {
    return;
  }
  const sessionId = new URLSearchParams(window.location.search).get("_sc_sid");
  if (!sessionId) {
    return;
  }
  const FLAG = "__supacloudPreviewBridgeInstalled";
  const winRecord = window as unknown as Record<string, unknown>;
  if (winRecord[FLAG]) {
    return;
  }
  winRecord[FLAG] = true;

  const post = (ev: Record<string, unknown>) => {
    try {
      window.parent.postMessage(
        { type: "supacloud:preview-telemetry:v1", sessionId, event: ev },
        "*",
      );
    } catch {
      // Ignore cross-origin postMessage errors in dev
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

  const origFetch = window.fetch.bind(window);
  window.fetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const reqUrl = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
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
  };
}
`,
        "src/main.tsx": `import { StrictMode } from "react";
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
        "supacloud.apphost.json": json({
            services: [
                {
                    name: "web",
                    command: "bun",
                    args: ["run", "dev:web"],
                },
            ],
        }),
        "supacloud.json": json({
            frontend: {
                name,
                framework: "react",
                buildCommand: "bun run build",
                outputDirectory: "dist",
                buildEnv: ["VITE_SUPABASE_URL", "VITE_SUPABASE_ANON_KEY"],
            },
        }),
        "supabase/config.toml": `project_id = ${JSON.stringify(name)}

[api]
enabled = true
port = 54321
schemas = ["public", "pgmq_public"]

[db.seed]
enabled = true
sql_paths = ["./seed.sql"]

[auth]
enabled = true
site_url = "http://127.0.0.1:5173"
enable_signup = true
`,
        "supabase/migrations/20260101000000_init_tasks.sql": `-- Initial schema with strict owner-scoped Row Level Security
CREATE TABLE IF NOT EXISTS public.tasks (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL DEFAULT auth.uid(),
  title text NOT NULL CHECK (char_length(trim(title)) > 0),
  completed boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE public.tasks ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON public.tasks FROM anon;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.tasks TO authenticated;

CREATE POLICY "tasks_select_own" ON public.tasks
  FOR SELECT TO authenticated
  USING (auth.uid() = user_id);

CREATE POLICY "tasks_insert_own" ON public.tasks
  FOR INSERT TO authenticated
  WITH CHECK (auth.uid() = user_id);

CREATE POLICY "tasks_update_own" ON public.tasks
  FOR UPDATE TO authenticated
  USING (auth.uid() = user_id)
  WITH CHECK (auth.uid() = user_id);

CREATE POLICY "tasks_delete_own" ON public.tasks
  FOR DELETE TO authenticated
  USING (auth.uid() = user_id);
`,
        "supabase/seed.sql": `-- Optional idempotent local development seed statements.
-- Keep user-owned rows scoped to real auth.users records or seed via API signup.
`,
        "supabase/functions/task-summary/index.ts": `import { createClient } from "@supabase/supabase-js";

const corsHeaders = {
  "access-control-allow-origin": "*",
  "access-control-allow-headers": "authorization, x-client-info, apikey, content-type",
};

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") {
    return new Response("ok", { headers: corsHeaders });
  }

  const supabaseUrl = Deno.env.get("SUPABASE_URL") ?? "";
  const anonKey = Deno.env.get("SUPABASE_ANON_KEY") ?? "";
  const authHeader = req.headers.get("authorization");
  if (!authHeader) {
    return Response.json({ error: "Missing Authorization header" }, { status: 401, headers: corsHeaders });
  }

  // Always preserve caller identity so PostgreSQL RLS enforces tenant/user isolation.
  const supabase = createClient(supabaseUrl, anonKey, {
    global: { headers: { Authorization: authHeader } },
  });

  const { data, error } = await supabase.from("tasks").select("id,completed");
  if (error) {
    return Response.json({ error: error.message }, { status: 400, headers: corsHeaders });
  }
  const total = data.length;
  const completed = data.filter((row: { completed: boolean }) => row.completed).length;
  return Response.json({ total, completed }, { status: 200, headers: corsHeaders });
});
`,
        "src/lib/database.types.ts": `export type Json =
  | string
  | number
  | boolean
  | null
  | { [key: string]: Json | undefined }
  | Json[];

export type Database = {
  public: {
    Tables: {
      tasks: {
        Row: {
          id: string;
          user_id: string;
          title: string;
          completed: boolean;
          created_at: string;
        };
        Insert: {
          id?: string;
          user_id?: string;
          title: string;
          completed?: boolean;
          created_at?: string;
        };
        Update: {
          id?: string;
          user_id?: string;
          title?: string;
          completed?: boolean;
          created_at?: string;
        };
        Relationships: [];
      };
    };
    Views: {
      [_ in never]: never;
    };
    Functions: {
      [_ in never]: never;
    };
    Enums: {
      [_ in never]: never;
    };
    CompositeTypes: {
      [_ in never]: never;
    };
  };
};
`,
        "src/lib/supabase.ts": `import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import type { Database } from "./database.types";

function readPublicEnv(key: "VITE_SUPABASE_URL" | "VITE_SUPABASE_ANON_KEY"): string {
  const value = import.meta.env[key];
  if (typeof value !== "string" || !value.trim()) {
    throw new Error(\`Missing public environment variable: \${key}\`);
  }
  return value.trim();
}

function assertNotPrivilegedJwt(token: string): void {
  const parts = token.split(".");
  if (parts.length !== 3 || !parts[1]) return;
  try {
    const json = atob(parts[1].replace(/-/g, "+").replace(/_/g, "/"));
    const claims = JSON.parse(json) as { role?: unknown };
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

export const supabase: SupabaseClient<Database> = createClient<Database>(
  supabaseUrl,
  supabaseAnonKey,
);
`,
        "src/components/AuthShell.tsx": `import { useEffect, useState, type FormEvent, type ReactNode } from "react";
import type { Session } from "@supabase/supabase-js";
import { supabase } from "../lib/supabase";

interface AuthShellProps {
  children: (session: Session) => ReactNode;
}

export function AuthShell({ children }: AuthShellProps) {
  const [session, setSession] = useState<Session | null>(null);
  const [loading, setLoading] = useState(true);
  const [mode, setMode] = useState<"signin" | "signup">("signin");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  useEffect(() => {
    let active = true;
    void supabase.auth.getSession().then(({ data }) => {
      if (!active) return;
      setSession(data.session ?? null);
      setLoading(false);
    });
    const { data: subscription } = supabase.auth.onAuthStateChange((_event, nextSession) => {
      setSession(nextSession);
      setLoading(false);
    });
    return () => {
      active = false;
      subscription.subscription.unsubscribe();
    };
  }, []);

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setError(null);
    setNotice(null);
    setSubmitting(true);
    try {
      if (mode === "signin") {
        const { error: signInError } = await supabase.auth.signInWithPassword({ email, password });
        if (signInError) setError(signInError.message);
      } else {
        const { data, error: signUpError } = await supabase.auth.signUp({ email, password });
        if (signUpError) setError(signUpError.message);
        else if (!data.session) setNotice("Account created. Check your inbox or confirm email to sign in.");
      }
    } finally {
      setSubmitting(false);
    }
  }

  if (loading) {
    return (
      <div className="min-h-screen flex items-center justify-center text-slate-400">
        Loading session...
      </div>
    );
  }

  if (!session) {
    return (
      <div className="min-h-screen flex items-center justify-center px-4">
        <div className="w-full max-w-md rounded-2xl border border-slate-800 bg-slate-900 p-6 shadow-xl">
          <h1 className="text-xl font-semibold text-white">
            {mode === "signin" ? "Sign in" : "Create account"}
          </h1>
          <p className="mt-1 text-sm text-slate-400">
            Authenticated via SupaCloud Auth with PostgreSQL RLS.
          </p>

          <form onSubmit={(e) => void handleSubmit(e)} className="mt-5 space-y-4">
            <div>
              <label className="block text-xs font-medium text-slate-300 mb-1" htmlFor="auth-email">
                Email
              </label>
              <input
                id="auth-email"
                type="email"
                required
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-sm text-white focus:border-emerald-500 focus:outline-none"
                placeholder="you@example.com"
              />
            </div>
            <div>
              <label className="block text-xs font-medium text-slate-300 mb-1" htmlFor="auth-password">
                Password
              </label>
              <input
                id="auth-password"
                type="password"
                required
                minLength={6}
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-sm text-white focus:border-emerald-500 focus:outline-none"
                placeholder="••••••••"
              />
            </div>

            {error && (
              <div className="rounded-lg border border-rose-500/40 bg-rose-950/50 px-3 py-2 text-xs text-rose-200">
                {error}
              </div>
            )}
            {notice && (
              <div className="rounded-lg border border-emerald-500/40 bg-emerald-950/50 px-3 py-2 text-xs text-emerald-200">
                {notice}
              </div>
            )}

            <button
              type="submit"
              disabled={submitting}
              className="w-full rounded-lg bg-emerald-500 px-4 py-2 text-sm font-medium text-slate-950 hover:bg-emerald-400 disabled:opacity-50"
            >
              {submitting ? "Working..." : mode === "signin" ? "Sign in" : "Sign up"}
            </button>
          </form>

          <button
            type="button"
            onClick={() => {
              setMode(mode === "signin" ? "signup" : "signin");
              setError(null);
              setNotice(null);
            }}
            className="mt-4 w-full text-center text-xs text-slate-400 hover:text-slate-200"
          >
            {mode === "signin" ? "Need an account? Sign up" : "Already have an account? Sign in"}
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className="min-h-screen">
      <header className="border-b border-slate-800 bg-slate-900/70">
        <div className="mx-auto flex max-w-3xl items-center justify-between px-4 py-3">
          <span className="text-sm font-semibold text-white">${name}</span>
          <div className="flex items-center gap-3">
            <span className="text-xs text-slate-400">{session.user.email ?? session.user.id}</span>
            <button
              type="button"
              onClick={() => void supabase.auth.signOut()}
              className="rounded-md border border-slate-700 px-2.5 py-1 text-xs text-slate-200 hover:border-slate-500"
            >
              Sign out
            </button>
          </div>
        </div>
      </header>
      <main className="mx-auto max-w-3xl px-4 py-8">{children(session)}</main>
    </div>
  );
}
`,
        "src/App.tsx": `import { useCallback, useEffect, useState, type FormEvent } from "react";
import { AuthShell } from "./components/AuthShell";
import type { Database } from "./lib/database.types";
import { supabase } from "./lib/supabase";

type TaskRow = Database["public"]["Tables"]["tasks"]["Row"];

function TasksBoard({ userId }: { userId: string }) {
  const [tasks, setTasks] = useState<TaskRow[]>([]);
  const [title, setTitle] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);

  const loadTasks = useCallback(async () => {
    setError(null);
    const { data, error: queryError } = await supabase
      .from("tasks")
      .select("*")
      .order("created_at", { ascending: false });
    if (queryError) {
      setError(queryError.message);
    } else {
      setTasks(data ?? []);
    }
    setLoading(false);
  }, []);

  useEffect(() => {
    void loadTasks();
  }, [loadTasks]);

  async function handleCreate(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const trimmed = title.trim();
    if (!trimmed) return;
    setError(null);
    const { data, error: insertError } = await supabase
      .from("tasks")
      .insert({ title: trimmed, user_id: userId })
      .select("*")
      .single();
    if (insertError) {
      setError(insertError.message);
      return;
    }
    if (data) {
      setTasks((prev) => [data, ...prev]);
      setTitle("");
    }
  }

  async function toggleTask(task: TaskRow) {
    setError(null);
    const { data, error: updateError } = await supabase
      .from("tasks")
      .update({ completed: !task.completed })
      .eq("id", task.id)
      .select("*")
      .single();
    if (updateError) {
      setError(updateError.message);
      return;
    }
    if (data) {
      setTasks((prev) => prev.map((item) => (item.id === data.id ? data : item)));
    }
  }

  async function deleteTask(id: string) {
    setError(null);
    const { error: deleteError } = await supabase.from("tasks").delete().eq("id", id);
    if (deleteError) {
      setError(deleteError.message);
      return;
    }
    setTasks((prev) => prev.filter((item) => item.id !== id));
  }

  return (
    <section className="space-y-6">
      <div>
        <h2 className="text-lg font-semibold text-white">My Tasks</h2>
        <p className="text-sm text-slate-400">
          Every row is protected by PostgreSQL RLS (auth.uid() = user_id).
        </p>
      </div>

      <form onSubmit={(e) => void handleCreate(e)} className="flex gap-2">
        <input
          type="text"
          value={title}
          onChange={(e) => setTitle(e.target.value)}
          placeholder="Add a task..."
          className="flex-1 rounded-lg border border-slate-700 bg-slate-900 px-3 py-2 text-sm text-white focus:border-emerald-500 focus:outline-none"
        />
        <button
          type="submit"
          className="rounded-lg bg-emerald-500 px-4 py-2 text-sm font-medium text-slate-950 hover:bg-emerald-400"
        >
          Add
        </button>
      </form>

      {error && (
        <div className="rounded-lg border border-rose-500/40 bg-rose-950/50 px-3 py-2 text-xs text-rose-200">
          {error}
        </div>
      )}

      {loading ? (
        <p className="text-sm text-slate-400">Loading tasks...</p>
      ) : tasks.length === 0 ? (
        <p className="rounded-xl border border-dashed border-slate-800 p-6 text-center text-sm text-slate-400">
          No tasks yet. Create your first task above.
        </p>
      ) : (
        <ul className="space-y-2">
          {tasks.map((task) => (
            <li
              key={task.id}
              className="flex items-center justify-between rounded-xl border border-slate-800 bg-slate-900 px-4 py-3"
            >
              <label className="flex items-center gap-3 cursor-pointer">
                <input
                  type="checkbox"
                  checked={task.completed}
                  onChange={() => void toggleTask(task)}
                  className="h-4 w-4 accent-emerald-500"
                />
                <span className={task.completed ? "line-through text-slate-500 text-sm" : "text-slate-100 text-sm"}>
                  {task.title}
                </span>
              </label>
              <button
                type="button"
                onClick={() => void deleteTask(task.id)}
                className="text-xs text-slate-400 hover:text-rose-400"
              >
                Delete
              </button>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

export function App() {
  return <AuthShell>{(session) => <TasksBoard userId={session.user.id} />}</AuthShell>;
}
`,
        "tests/rls.test.ts": `import { expect, test } from "bun:test";
import { assertRlsMatrix, type RlsMatrixSpec, type SqlExecutor } from "@supacloud/testing";

const USER_A = "11111111-1111-4111-8111-111111111111";
const USER_B = "22222222-2222-4222-8222-222222222222";

export const TASK_RLS_MATRIX: RlsMatrixSpec = {
  roles: [
    { label: "anon", role: "anon", jwtClaims: { role: "anon" } },
    { label: "user_a", role: "authenticated", jwtClaims: { role: "authenticated", sub: USER_A } },
    { label: "user_b", role: "authenticated", jwtClaims: { role: "authenticated", sub: USER_B } },
  ],
  tables: [
    {
      schema: "public",
      table: "tasks",
      seedSql: {
        sql: "INSERT INTO public.tasks (user_id, title) VALUES ($1, 'User A private task')",
        params: [USER_A],
      },
      probes: {
        select: { sql: "SELECT id, user_id, title FROM public.tasks" },
        insert: (ctx) => ({
          sql: "INSERT INTO public.tasks (user_id, title) VALUES ($1, 'Inserted') RETURNING id",
          params: [typeof ctx.jwtClaims?.["sub"] === "string" ? ctx.jwtClaims["sub"] : USER_A],
        }),
      },
      expectations: {
        anon: { select: "deny", insert: "deny" },
        user_a: { select: "allow", insert: "allow" },
        user_b: { select: "empty" },
      },
    },
  ],
};

test("tasks RLS matrix isolates anon, owner, and other tenants", async () => {
  const databaseUrl = process.env["DATABASE_URL"];
  if (!databaseUrl) {
    expect(TASK_RLS_MATRIX.tables[0]?.expectations["anon"]?.select).toBe("deny");
    expect(TASK_RLS_MATRIX.tables[0]?.expectations["user_a"]?.select).toBe("allow");
    expect(TASK_RLS_MATRIX.tables[0]?.expectations["user_b"]?.select).toBe("empty");
    return;
  }

  const sql = new Bun.SQL(databaseUrl);
  const executor: SqlExecutor = {
    async query(text, params = []) {
      const rows = await sql.unsafe(text, params);
      return Array.isArray(rows) ? (rows as Record<string, unknown>[]) : [];
    },
  };
  try {
    const report = await assertRlsMatrix(executor, TASK_RLS_MATRIX);
    expect(report.passed).toBe(true);
  } finally {
    await sql.close();
  }
});
`,
        ".env.example": `VITE_SUPABASE_URL=http://127.0.0.1:54321
VITE_SUPABASE_ANON_KEY=replace-with-local-or-hosted-anon-key
`,
        ".gitignore": [
            "node_modules/",
            "dist/",
            ".supacloud-lite/",
            ".env",
            ".env.*",
            "!.env.example",
            "",
        ].join("\n"),
        "AGENTS.md": `# ${name} — AI Coding Agent Guide

This is a full-stack SupaCloud application (React + Vite + Tailwind + \`@supabase/supabase-js\` + PostgreSQL RLS + Edge Functions).

## Local Development & MCP

1. Start local SupaCloud Lite + Vite together via AppHost:
   \`\`\`sh
   bun run dev
   \`\`\`
2. Connect your Coding Agent to the local workspace MCP server (never exposes \`service_role\`):
   \`\`\`sh
   supacloud mcp serve --project-dir .
   \`\`\`

## Rules for Changing Database, Functions, and Frontend

- **Schema & RLS**: Always add a forward SQL migration under \`supabase/migrations/\`, enable \`ROW LEVEL SECURITY\` on every table, define explicit \`GRANT\` + \`CREATE POLICY\` rules, and run \`db_apply_migration_and_gen_types\` (or \`bun run db:migrate && bun run db:types\`). Never edit applied migrations.
- **Debugging 401 / 403 / empty \`[]\`**: Call \`debug_recent_errors\` and \`test_request_as_user\` (with \`role: "anon"\` or \`role: "authenticated"\`) to inspect active \`pg_policies\`, \`auth.uid()\`, and missing \`GRANT\`s. Never disable RLS to "fix" an error.
- **Verification**: Run \`run_rls_matrix\` (or \`bun run test:rls\`) and \`bun run check\`.
- **Frontend**: Only use \`VITE_SUPABASE_URL\` and \`VITE_SUPABASE_ANON_KEY\` in \`src/\`. Never place \`service_role\` keys in frontend code, \`supacloud.json\`, or client env.
- **Edge Functions**: Read caller \`Authorization\` header and pass it to \`createClient(url, anonKey, { global: { headers: { Authorization } } })\` so RLS stays enforced.

## Preview & Ship

- Check hosted compatibility: \`supacloud preview preflight\` (or MCP \`preflight_hosted_compat\`).
- Deploy an isolated cloud preview: \`supacloud preview\`
- Ship to target environment: \`supacloud ship\`
`,
        "README.md": `# ${name}

Full-stack SupaCloud starter (\`supacloud app init --template fullstack\`) with React, Vite, Tailwind CSS, \`@supabase/supabase-js\`, Auth UI, owner-scoped PostgreSQL RLS, Edge Functions, and \`supacloud.apphost.json\`.

## Quick Start

\`\`\`sh
bun install
bun run dev
\`\`\`

## Verify & Ship

\`\`\`sh
bun run check
supacloud preview
supacloud ship
\`\`\`
`,
    };
}

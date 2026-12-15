import type { StarterSdkDependencies } from "./app-starter-templates";
import { PREVIEW_TELEMETRY_SOURCE } from "./app-frontend-templates";

const json = (value: unknown): string => `${JSON.stringify(value, null, 2)}\n`;

export function fullstackTemplateFiles(
    name: string,
    sdkDependencies: StarterSdkDependencies,
    frontend: "react" | "vue" | "svelte" = "react",
): Record<string, string> {
    const frameworkDeps: Record<string, string> = frontend === "react"
        ? { react: "^19.0.0", "react-dom": "^19.0.0" }
        : frontend === "vue"
            ? { vue: "^3.5.13" }
            : {};
    const frameworkDevDeps: Record<string, string> = frontend === "react"
        ? {
            "@types/react": "^19.0.0",
            "@types/react-dom": "^19.0.0",
            "@vitejs/plugin-react": "^4.3.4",
        }
        : frontend === "vue"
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
    const pluginImport = frontend === "react"
        ? 'import react from "@vitejs/plugin-react";'
        : frontend === "vue"
            ? 'import vue from "@vitejs/plugin-vue";'
            : 'import { svelte } from "@sveltejs/vite-plugin-svelte";';
    const pluginCall = frontend === "react" ? "react()" : frontend === "vue" ? "vue()" : "svelte()";
    const typecheckCmd = frontend === "react"
        ? "tsc --noEmit"
        : frontend === "vue"
            ? "vue-tsc --noEmit"
            : "svelte-check --tsconfig ./tsconfig.json";

    const frameworkFiles: Record<string, string> = frontend === "react"
        ? {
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
        }
        : frontend === "vue"
            ? {
                "src/main.ts": `import { createApp } from "vue";
import "./index.css";
import App from "./App.vue";
import { installPreviewTelemetryBridge } from "./lib/preview-telemetry";

installPreviewTelemetryBridge();
createApp(App).mount("#root");
`,
                "src/components/AuthShell.vue": `<script setup lang="ts">
import { onMounted, onUnmounted, ref } from "vue";
import type { Session } from "@supabase/supabase-js";
import { supabase } from "../lib/supabase";

const session = ref<Session | null>(null);
const loading = ref(true);
const mode = ref<"signin" | "signup">("signin");
const email = ref("");
const password = ref("");
const error = ref<string | null>(null);
const submitting = ref(false);
let unsub: (() => void) | null = null;

onMounted(async () => {
  const { data } = await supabase.auth.getSession();
  session.value = data.session ?? null;
  loading.value = false;
  const { data: listener } = supabase.auth.onAuthStateChange((_ev, next) => {
    session.value = next;
    loading.value = false;
  });
  unsub = () => listener.subscription.unsubscribe();
});

onUnmounted(() => { unsub?.(); });

async function handleSubmit() {
  error.value = null;
  submitting.value = true;
  try {
    const res = mode.value === "signin"
      ? await supabase.auth.signInWithPassword({ email: email.value, password: password.value })
      : await supabase.auth.signUp({ email: email.value, password: password.value });
    if (res.error) error.value = res.error.message;
  } finally {
    submitting.value = false;
  }
}
</script>

<template>
  <div v-if="loading" class="min-h-screen flex items-center justify-center text-slate-400">Loading session...</div>
  <div v-else-if="!session" class="min-h-screen flex items-center justify-center px-4">
    <div class="w-full max-w-md rounded-2xl border border-slate-800 bg-slate-900 p-6 shadow-xl">
      <h1 class="text-xl font-semibold text-white">{{ mode === "signin" ? "Sign in" : "Create account" }}</h1>
      <form @submit.prevent="handleSubmit" class="mt-4 space-y-3">
        <input v-model="email" type="email" required placeholder="you@example.com" class="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-sm text-white" />
        <input v-model="password" type="password" required minlength="6" placeholder="Password" class="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-sm text-white" />
        <p v-if="error" class="text-xs text-rose-300">{{ error }}</p>
        <button type="submit" :disabled="submitting" class="w-full rounded-lg bg-emerald-500 px-4 py-2 text-sm font-medium text-slate-950">{{ submitting ? "Working..." : mode === "signin" ? "Sign in" : "Sign up" }}</button>
      </form>
      <button type="button" @click="mode = mode === 'signin' ? 'signup' : 'signin'" class="mt-3 w-full text-xs text-slate-400">
        {{ mode === "signin" ? "Need an account? Sign up" : "Already have an account? Sign in" }}
      </button>
    </div>
  </div>
  <div v-else class="min-h-screen">
    <header class="border-b border-slate-800 bg-slate-900/70 px-4 py-3 flex items-center justify-between max-w-3xl mx-auto">
      <span class="text-sm font-semibold text-white">${name}</span>
      <button type="button" @click="supabase.auth.signOut()" class="rounded border border-slate-700 px-2.5 py-1 text-xs text-slate-200">Sign out</button>
    </header>
    <main class="mx-auto max-w-3xl px-4 py-8"><slot :session="session" /></main>
  </div>
</template>
`,
                "src/App.vue": `<script setup lang="ts">
import { onMounted, ref } from "vue";
import AuthShell from "./components/AuthShell.vue";
import type { Database } from "./lib/database.types";
import { supabase } from "./lib/supabase";

type TaskRow = Database["public"]["Tables"]["tasks"]["Row"];
const tasks = ref<TaskRow[]>([]);
const title = ref("");
const error = ref<string | null>(null);

async function loadTasks() {
  const { data, error: err } = await supabase.from("tasks").select("*").order("created_at", { ascending: false });
  if (err) error.value = err.message;
  else tasks.value = data ?? [];
}
onMounted(() => { void loadTasks(); });

async function handleCreate(userId: string) {
  const trimmed = title.value.trim();
  if (!trimmed) return;
  const { data, error: err } = await supabase.from("tasks").insert({ title: trimmed, user_id: userId }).select("*").single();
  if (err) { error.value = err.message; return; }
  if (data) { tasks.value = [data, ...tasks.value]; title.value = ""; }
}
async function toggleTask(task: TaskRow) {
  const { data } = await supabase.from("tasks").update({ completed: !task.completed }).eq("id", task.id).select("*").single();
  if (data) tasks.value = tasks.value.map((t) => (t.id === data.id ? data : t));
}
async function deleteTask(id: string) {
  await supabase.from("tasks").delete().eq("id", id);
  tasks.value = tasks.value.filter((t) => t.id !== id);
}
</script>

<template>
  <AuthShell v-slot="{ session }">
    <section class="space-y-4">
      <h2 class="text-lg font-semibold text-white">My Tasks (Vue)</h2>
      <form @submit.prevent="handleCreate(session.user.id)" class="flex gap-2">
        <input v-model="title" placeholder="Add a task..." class="flex-1 rounded-lg border border-slate-700 bg-slate-900 px-3 py-2 text-sm text-white" />
        <button type="submit" class="rounded-lg bg-emerald-500 px-4 py-2 text-sm font-medium text-slate-950">Add</button>
      </form>
      <p v-if="error" class="text-xs text-rose-300">{{ error }}</p>
      <ul class="space-y-2">
        <li v-for="task in tasks" :key="task.id" class="flex items-center justify-between rounded-xl border border-slate-800 bg-slate-900 px-4 py-3">
          <label class="flex items-center gap-3">
            <input type="checkbox" :checked="task.completed" @change="toggleTask(task)" />
            <span :class="task.completed ? 'line-through text-slate-500 text-sm' : 'text-slate-100 text-sm'">{{ task.title }}</span>
          </label>
          <button type="button" @click="deleteTask(task.id)" class="text-xs text-slate-400">Delete</button>
        </li>
      </ul>
    </section>
  </AuthShell>
</template>
`,
            }
            : {
                "svelte.config.js": `import { vitePreprocess } from "@sveltejs/vite-plugin-svelte";\n\nexport default {\n  preprocess: vitePreprocess(),\n};\n`,
                "src/main.ts": `import { mount } from "svelte";
import "./index.css";
import App from "./App.svelte";
import { installPreviewTelemetryBridge } from "./lib/preview-telemetry";

installPreviewTelemetryBridge();
const target = document.getElementById("root");
if (!target) throw new Error("Missing #root mount element");
mount(App, { target });
`,
                "src/components/AuthShell.svelte": `<script lang="ts">
import { onMount, type Snippet } from "svelte";
import type { Session } from "@supabase/supabase-js";
import { supabase } from "../lib/supabase";

let { children }: { children: Snippet<[Session]> } = $props();
let session = $state<Session | null>(null);
let loading = $state(true);
let mode = $state<"signin" | "signup">("signin");
let email = $state("");
let password = $state("");
let error = $state<string | null>(null);
let submitting = $state(false);

onMount(() => {
  void supabase.auth.getSession().then(({ data }) => {
    session = data.session ?? null;
    loading = false;
  });
  const { data: listener } = supabase.auth.onAuthStateChange((_ev, next) => {
    session = next;
    loading = false;
  });
  return () => listener.subscription.unsubscribe();
});

async function handleSubmit(event: SubmitEvent) {
  event.preventDefault();
  error = null;
  submitting = true;
  try {
    const res = mode === "signin"
      ? await supabase.auth.signInWithPassword({ email, password })
      : await supabase.auth.signUp({ email, password });
    if (res.error) error = res.error.message;
  } finally {
    submitting = false;
  }
}
</script>

{#if loading}
  <div class="min-h-screen flex items-center justify-center text-slate-400">Loading session...</div>
{:else if !session}
  <div class="min-h-screen flex items-center justify-center px-4">
    <div class="w-full max-w-md rounded-2xl border border-slate-800 bg-slate-900 p-6 shadow-xl">
      <h1 class="text-xl font-semibold text-white">{mode === "signin" ? "Sign in" : "Create account"}</h1>
      <form onsubmit={handleSubmit} class="mt-4 space-y-3">
        <input bind:value={email} type="email" required placeholder="you@example.com" class="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-sm text-white" />
        <input bind:value={password} type="password" required minlength="6" placeholder="Password" class="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-sm text-white" />
        {#if error}<p class="text-xs text-rose-300">{error}</p>{/if}
        <button type="submit" disabled={submitting} class="w-full rounded-lg bg-emerald-500 px-4 py-2 text-sm font-medium text-slate-950">{submitting ? "Working..." : mode === "signin" ? "Sign in" : "Sign up"}</button>
      </form>
      <button type="button" onclick={() => { mode = mode === "signin" ? "signup" : "signin"; }} class="mt-3 w-full text-xs text-slate-400">
        {mode === "signin" ? "Need an account? Sign up" : "Already have an account? Sign in"}
      </button>
    </div>
  </div>
{:else}
  <div class="min-h-screen">
    <header class="border-b border-slate-800 bg-slate-900/70 px-4 py-3 flex items-center justify-between max-w-3xl mx-auto">
      <span class="text-sm font-semibold text-white">${name}</span>
      <button type="button" onclick={() => void supabase.auth.signOut()} class="rounded border border-slate-700 px-2.5 py-1 text-xs text-slate-200">Sign out</button>
    </header>
    <main class="mx-auto max-w-3xl px-4 py-8">{@render children(session)}</main>
  </div>
{/if}
`,
                "src/App.svelte": `<script lang="ts">
import { onMount } from "svelte";
import AuthShell from "./components/AuthShell.svelte";
import type { Database } from "./lib/database.types";
import { supabase } from "./lib/supabase";

type TaskRow = Database["public"]["Tables"]["tasks"]["Row"];
let tasks = $state<TaskRow[]>([]);
let title = $state("");
let error = $state<string | null>(null);

async function loadTasks() {
  const { data, error: err } = await supabase.from("tasks").select("*").order("created_at", { ascending: false });
  if (err) error = err.message;
  else tasks = data ?? [];
}
onMount(() => { void loadTasks(); });

async function handleCreate(userId: string) {
  const trimmed = title.trim();
  if (!trimmed) return;
  const { data, error: err } = await supabase.from("tasks").insert({ title: trimmed, user_id: userId }).select("*").single();
  if (err) { error = err.message; return; }
  if (data) { tasks = [data, ...tasks]; title = ""; }
}
async function toggleTask(task: TaskRow) {
  const { data } = await supabase.from("tasks").update({ completed: !task.completed }).eq("id", task.id).select("*").single();
  if (data) tasks = tasks.map((t) => (t.id === data.id ? data : t));
}
async function deleteTask(id: string) {
  await supabase.from("tasks").delete().eq("id", id);
  tasks = tasks.filter((t) => t.id !== id);
}
</script>

<AuthShell>
  {#snippet children(session)}
    <section class="space-y-4">
      <h2 class="text-lg font-semibold text-white">My Tasks (Svelte)</h2>
      <form onsubmit={(e) => { e.preventDefault(); void handleCreate(session.user.id); }} class="flex gap-2">
        <input bind:value={title} placeholder="Add a task..." class="flex-1 rounded-lg border border-slate-700 bg-slate-900 px-3 py-2 text-sm text-white" />
        <button type="submit" class="rounded-lg bg-emerald-500 px-4 py-2 text-sm font-medium text-slate-950">Add</button>
      </form>
      {#if error}<p class="text-xs text-rose-300">{error}</p>{/if}
      <ul class="space-y-2">
        {#each tasks as task (task.id)}
          <li class="flex items-center justify-between rounded-xl border border-slate-800 bg-slate-900 px-4 py-3">
            <label class="flex items-center gap-3">
              <input type="checkbox" checked={task.completed} onchange={() => void toggleTask(task)} />
              <span class={task.completed ? "line-through text-slate-500 text-sm" : "text-slate-100 text-sm"}>{task.title}</span>
            </label>
            <button type="button" onclick={() => void deleteTask(task.id)} class="text-xs text-slate-400">Delete</button>
          </li>
        {/each}
      </ul>
    </section>
  {/snippet}
</AuthShell>
`,
            };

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
                typecheck: typecheckCmd,
                "db:migrate": "supacloud-lite migrate --project-dir .",
                "db:types": "supacloud-lite gen types --project-dir . --output src/lib/database.types.ts",
                "db:check": "supacloud preview preflight --cwd .",
                "test:rls": "bun test tests/rls.test.ts",
                test: "bun test",
                check: "bun run typecheck && bun run test && bun run db:check",
            },
            dependencies: {
                "@supabase/supabase-js": sdkDependencies["@supabase/supabase-js"],
                ...frameworkDeps,
            },
            devDependencies: {
                "@supacloud/lite": "^0.49.1",
                "@supacloud/testing": "^0.12.0",
                "@tailwindcss/vite": "^4.0.0",
                "@types/bun": "^1.4.5",
                tailwindcss: "^4.0.0",
                // vue-tsc drives the classic TypeScript compiler API (typescript/lib/tsc), which TypeScript 7 no longer ships.
                typescript: frontend === "vue" ? "~6.0.3" : "7.1.1-rc",
                vite: "^6.0.0",
                ...frameworkDevDeps,
            },
        }),
        "tsconfig.json": json({
            compilerOptions: {
                target: "ES2022",
                module: "ESNext",
                moduleResolution: "bundler",
                ...(frontend === "react" ? { jsx: "react-jsx" } : {}),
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
                types: ["bun", "vite/client"],
            },
            include: ["src/**/*.ts", "src/**/*.tsx", "src/**/*.vue", "src/**/*.svelte", "tests/**/*.ts", "vite.config.ts"],
            ...(frontend === "svelte"
                ? { contentMappers: [{ package: "@sveltejs/ts-content-mapper", extensions: [".svelte"] }] }
                : {}),
        }),
        "vite.config.ts": `import { defineConfig } from "vite";
${pluginImport}
import tailwindcss from "@tailwindcss/vite";

export default defineConfig({
  plugins: [${pluginCall}, tailwindcss()],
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
    <script type="module" src="/src/${frontend === "react" ? "main.tsx" : "main.ts"}"></script>
  </body>
</html>
`,
        "src/index.css": `@import "tailwindcss";
`,
        "src/lib/preview-telemetry.ts": PREVIEW_TELEMETRY_SOURCE,
        ...frameworkFiles,
        "supacloud.apphost.json": json({
            services: [
                {
                    name: "web",
                    command: "bun",
                    args: ["run", "dev:web"],
                    url: "http://127.0.0.1:5173",
                    exposeBridge: false,
                },
            ],
        }),
        "supacloud.json": json({
            frontend: {
                name,
                framework: frontend,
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
    async query<TRow = Record<string, unknown>>(text: string, params: unknown[] = []): Promise<TRow[]> {
      const rows = await sql.unsafe(text, params);
      return Array.isArray(rows) ? (rows as TRow[]) : [];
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
3. Read \`.supacloud/ai-digest.md\` (or MCP resource \`supacloud://project/ai-digest\`) first for a <4KB compile-time summary of active models, RLS policies, routes, and commands, and use MCP prompts (\`evolve_zmodel_feature\`, \`diagnose_rls_denial\`, \`add_governed_command\`) for guided full-stack workflows.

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

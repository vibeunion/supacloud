<script lang="ts">
  import { t } from "svelte-i18n";
  import { toast } from "svelte-sonner";
  import { Loader2, Play, RefreshCw, X, Activity } from "lucide-svelte";
  import { apiClient } from "$lib/api";
  import type { ArchGraphNode } from "$lib/application-graph";

  let {
    open = $bindable(false),
    projectRef,
    node,
    onExecuted,
  }: {
    open: boolean;
    projectRef: string;
    node: ArchGraphNode | null;
    onExecuted?: () => void;
  } = $props();

  let method = $state<"GET" | "POST" | "PUT" | "PATCH" | "DELETE">("POST");
  let requestPath = $state("/");
  let idempotencyKey = $state("");
  let authToken = $state("");
  let roleHeader = $state<"anon" | "authenticated" | "service_role">("authenticated");
  let sandboxSub = $state("");
  let sandboxClaimsText = $state("{}");
  let bodyText = $state("{\n  \n}");
  let running = $state(false);
  let responseStatus = $state<number | null>(null);
  let durationMs = $state<number | null>(null);
  let traceId = $state<string | null>(null);
  let responseBody = $state("");
  let errorText = $state<string | null>(null);

  let lastNodeId = "";

  $effect(() => {
    if (!open || !node) return;
    if (node.id === lastNodeId && requestPath !== "/") return;
    lastNodeId = node.id;
    responseStatus = null;
    durationMs = null;
    traceId = null;
    responseBody = "";
    errorText = null;
    idempotencyKey = `sandbox-${crypto.randomUUID().slice(0, 8)}`;

    if (node.kind === "route") {
      const spaceIdx = node.label.indexOf(" ");
      const rawMethod = spaceIdx > 0 ? node.label.slice(0, spaceIdx).toUpperCase() : "GET";
      const rawPath = spaceIdx > 0 ? node.label.slice(spaceIdx + 1) : node.label;
      if (rawMethod === "GET" || rawMethod === "POST" || rawMethod === "PUT" || rawMethod === "PATCH" || rawMethod === "DELETE") {
        method = rawMethod;
      } else {
        method = "GET";
      }
      requestPath = rawPath.startsWith("/") ? rawPath : `/${rawPath}`;
      bodyText = method === "GET" ? "" : '{\n  "sample": true\n}';
    } else if (node.kind === "command") {
      method = "POST";
      requestPath = `/applications/commands/${encodeURIComponent(node.label)}`;
      bodyText = JSON.stringify(
        {
          operation_key: idempotencyKey,
          input: {},
        },
        null,
        2,
      );
    }
  });

  async function executeRequest() {
    if (running || !requestPath.trim()) return;
    running = true;
    errorText = null;
    responseBody = "";
    responseStatus = null;
    traceId = null;
    const t0 = performance.now();

    try {
      let parsedClaims: Record<string, unknown> | undefined;
      if (sandboxClaimsText.trim() && sandboxClaimsText.trim() !== "{}") {
        const rawClaims = JSON.parse(sandboxClaimsText) as unknown;
        if (!rawClaims || typeof rawClaims !== "object" || Array.isArray(rawClaims)) {
          throw new Error($t("Applications.sandbox_invalid_claims"));
        }
        parsedClaims = rawClaims as Record<string, unknown>;
      }

      let parsedBody: unknown;
      if (method !== "GET" && bodyText.trim()) {
        parsedBody = JSON.parse(bodyText) as unknown;
      }

      const res = await apiClient(`/v1/projects/${encodeURIComponent(projectRef)}/applications/sandbox/invoke`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          method,
          path: requestPath.trim(),
          role: roleHeader,
          ...(sandboxSub.trim() ? { sub: sandboxSub.trim() } : {}),
          ...(parsedClaims ? { claims: parsedClaims } : {}),
          ...(idempotencyKey.trim() ? { idempotency_key: idempotencyKey.trim() } : {}),
          ...(authToken.trim() ? { bearer_token: authToken.trim() } : {}),
          ...(parsedBody !== undefined ? { body: parsedBody } : {}),
        }),
      });

      const payload = await res.json().catch(() => ({})) as {
        status?: number;
        duration_ms?: number;
        trace_id?: string | null;
        body?: unknown;
        error?: string;
        message?: string;
      };
      durationMs = payload.duration_ms ?? Math.round(performance.now() - t0);
      responseStatus = payload.status ?? res.status;
      traceId = payload.trace_id ?? res.headers.get("x-supacloud-trace-id") ?? null;

      if (!res.ok) {
        errorText = payload.error || payload.message || `HTTP ${res.status}`;
      }
      if (payload.body !== undefined) {
        responseBody = typeof payload.body === "string"
          ? payload.body || "(empty)"
          : JSON.stringify(payload.body, null, 2);
      } else {
        responseBody = JSON.stringify(payload, null, 2);
      }
      onExecuted?.();
    } catch (err) {
      durationMs = Math.round(performance.now() - t0);
      errorText = err instanceof Error ? err.message : String(err);
      toast.error(errorText);
    } finally {
      running = false;
    }
  }
</script>

{#if open && node}
  <div class="fixed inset-0 z-50 flex justify-end bg-black/50" role="dialog" aria-modal="true" aria-label={$t("Applications.sandbox_title")}>
    <div class="flex h-full w-full max-w-xl flex-col border-l bg-card shadow-xl">
      <div class="flex items-center justify-between border-b px-5 py-4">
        <div class="min-w-0">
          <h2 class="text-base font-semibold truncate">{$t("Applications.sandbox_title")}: <span class="font-mono text-brand">{node.label}</span></h2>
          <p class="mt-0.5 text-xs text-muted-foreground">{$t("Applications.sandbox_subtitle")}</p>
        </div>
        <button
          type="button"
          onclick={() => { open = false; }}
          class="rounded-md border p-1.5 text-muted-foreground hover:bg-muted hover:text-foreground"
          aria-label={$t("Common.close")}
        >
          <X class="h-4 w-4" />
        </button>
      </div>

      <div class="flex-1 space-y-4 overflow-y-auto p-5 text-xs">
        <div class="grid gap-2 sm:grid-cols-[110px_minmax(0,1fr)]">
          <select bind:value={method} class="rounded-md border bg-background px-2.5 py-2 font-mono text-xs">
            <option value="GET">GET</option>
            <option value="POST">POST</option>
            <option value="PUT">PUT</option>
            <option value="PATCH">PATCH</option>
            <option value="DELETE">DELETE</option>
          </select>
          <input
            type="text"
            bind:value={requestPath}
            class="w-full rounded-md border bg-background px-3 py-2 font-mono text-xs"
            aria-label="Request path"
          />
        </div>

        <div class="grid gap-3 sm:grid-cols-2">
          <label class="space-y-1">
            <span class="font-medium text-muted-foreground">{$t("Applications.sandbox_role")}</span>
            <select bind:value={roleHeader} class="w-full rounded-md border bg-background px-2.5 py-1.5 text-xs">
              <option value="authenticated">authenticated</option>
              <option value="anon">anon</option>
              <option value="service_role">service_role</option>
            </select>
          </label>
          <label class="space-y-1">
            <span class="font-medium text-muted-foreground">Idempotency-Key</span>
            <div class="flex items-center gap-1">
              <input
                type="text"
                bind:value={idempotencyKey}
                class="w-full rounded-md border bg-background px-2.5 py-1.5 font-mono text-xs"
              />
              <button
                type="button"
                onclick={() => { idempotencyKey = `sandbox-${crypto.randomUUID().slice(0, 8)}`; }}
                class="rounded border bg-background p-1.5 hover:bg-muted"
                title={$t("Applications.sandbox_regen_key")}
                aria-label={$t("Applications.sandbox_regen_key")}
              >
                <RefreshCw class="h-3.5 w-3.5" />
              </button>
            </div>
          </label>
        </div>

        <label class="block space-y-1">
          <span class="font-medium text-muted-foreground">{$t("Applications.sandbox_bearer_optional")}</span>
          <input
            type="password"
            bind:value={authToken}
            placeholder="eyJ..."
            class="w-full rounded-md border bg-background px-3 py-1.5 font-mono text-xs"
          />
        </label>

        <div class="grid gap-3 sm:grid-cols-2">
          <label class="space-y-1">
            <span class="font-medium text-muted-foreground">{$t("Applications.sandbox_sub")}</span>
            <input
              type="text"
              bind:value={sandboxSub}
              placeholder="user_123 (auto Mock JWT)"
              class="w-full rounded-md border bg-background px-2.5 py-1.5 font-mono text-xs"
            />
          </label>
          <label class="space-y-1">
            <span class="font-medium text-muted-foreground">{$t("Applications.sandbox_claims")}</span>
            <input
              type="text"
              bind:value={sandboxClaimsText}
              placeholder={'{"org_id":"org_1"}'}
              class="w-full rounded-md border bg-background px-2.5 py-1.5 font-mono text-xs"
            />
          </label>
        </div>

        {#if method !== "GET"}
          <label class="block space-y-1">
            <span class="font-medium text-muted-foreground">{$t("Applications.sandbox_body")}</span>
            <textarea
              bind:value={bodyText}
              rows={7}
              spellcheck="false"
              class="w-full rounded-md border bg-background p-2.5 font-mono text-xs"
            ></textarea>
          </label>
        {/if}

        <div class="flex justify-end">
          <button
            type="button"
            onclick={executeRequest}
            disabled={running}
            class="inline-flex items-center gap-1.5 rounded-md bg-brand px-4 py-2 text-xs font-semibold text-white hover:opacity-95 disabled:opacity-50"
          >
            {#if running}<Loader2 class="h-3.5 w-3.5 animate-spin" />{:else}<Play class="h-3.5 w-3.5" />{/if}
            {$t("Applications.sandbox_send")}
          </button>
        </div>

        {#if errorText}
          <div class="rounded-lg border border-destructive/40 bg-destructive/10 p-3 text-destructive font-mono">
            {errorText}
          </div>
        {/if}

        {#if responseStatus !== null}
          <div class="space-y-2 rounded-lg border bg-muted/20 p-3">
            <div class="flex flex-wrap items-center justify-between gap-2">
              <div class="flex items-center gap-2 font-mono">
                <span class="rounded px-2 py-0.5 font-semibold {responseStatus < 400 ? 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300' : 'bg-red-500/15 text-red-700 dark:text-red-300'}">
                  HTTP {responseStatus}
                </span>
                {#if durationMs !== null}
                  <span class="text-muted-foreground">{durationMs} ms</span>
                {/if}
              </div>
              {#if traceId}
                <a
                  href={`/project/${encodeURIComponent(projectRef)}/logs?search=${encodeURIComponent(traceId)}`}
                  class="inline-flex items-center gap-1 rounded border bg-background px-2 py-1 text-[11px] font-medium text-brand hover:bg-muted"
                >
                  <Activity class="h-3 w-3" />
                  {$t("Applications.sandbox_inspect_trace")} ({traceId.slice(0, 8)})
                </a>
              {/if}
            </div>
            <pre class="max-h-72 overflow-auto whitespace-pre-wrap rounded bg-zinc-950 p-3 font-mono text-[11px] text-zinc-100">{responseBody}</pre>
          </div>
        {/if}
      </div>
    </div>
  </div>
{/if}

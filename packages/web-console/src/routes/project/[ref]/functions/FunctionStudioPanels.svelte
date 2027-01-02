<script lang="ts">
  import { apiClient } from "$lib/api";
  import { t } from "svelte-i18n";
  import { createQuery } from "@tanstack/svelte-query";
  import Button from "@svadmin/ui/components/ui/button/button.svelte";
  import Input from "@svadmin/ui/components/ui/input/input.svelte";
  import DataPanel from "@svadmin/ui/components/content/DataPanel.svelte";
  import NativeCustomizableSelect from "@svadmin/ui/components/NativeCustomizableSelect.svelte";
  import { History, Loader2, Play, RefreshCw } from "lucide-svelte";
  import type { EdgeFunction } from "./function-types";

  let {
    projectRef,
    functions,
  }: {
    projectRef: string;
    functions: readonly EdgeFunction[];
  } = $props();

  let activeTab = $state<"runner" | "releases">("runner");
  let selectedSlug = $state("");
  let method = $state<"GET" | "POST" | "PUT" | "PATCH" | "DELETE">("POST");
  let headersText = $state('{"Content-Type": "application/json"}');
  let bodyText = $state('{"name": "SupaCloud"}');
  let running = $state(false);
  let invokeResult = $state<{ status: number; durationMs: number; body: string } | null>(null);
  let invokeError = $state<string | null>(null);

  $effect(() => {
    if (!selectedSlug && functions.length > 0) {
      selectedSlug = functions[0]?.slug ?? "";
    }
  });

  const releasesQuery = createQuery(() => ({
    queryKey: ["function-releases", projectRef],
    enabled: Boolean(projectRef) && activeTab === "releases",
    queryFn: async (): Promise<Array<Record<string, unknown>>> => {
      const res = await apiClient(`/v1/projects/${encodeURIComponent(projectRef)}/function-releases`);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const payload: unknown = await res.json().catch(() => ({}));
      if (Array.isArray(payload)) return payload as Array<Record<string, unknown>>;
      if (payload && typeof payload === "object") {
        const list = (payload as { releases?: unknown; functions?: unknown; history?: unknown }).releases
          ?? (payload as { history?: unknown }).history
          ?? (payload as { functions?: unknown }).functions;
        if (Array.isArray(list)) return list as Array<Record<string, unknown>>;
      }
      return [];
    },
    retry: false,
  }));

  async function runInvoke() {
    if (!selectedSlug || running) return;
    running = true;
    invokeError = null;
    invokeResult = null;
    const start = performance.now();
    try {
      let headers: Record<string, string> = {};
      if (headersText.trim()) {
        const parsed: unknown = JSON.parse(headersText);
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
          throw new Error($t("Functions.studio_invalid_headers"));
        }
        headers = Object.fromEntries(
          Object.entries(parsed as Record<string, unknown>).map(([k, v]) => [k, String(v)]),
        );
      }
      const res = await apiClient(`/functions/v1/${encodeURIComponent(selectedSlug)}`, {
        method,
        headers,
        ...(method !== "GET" && method !== "DELETE" && bodyText.length > 0 ? { body: bodyText } : {}),
      });
      const text = await res.text();
      invokeResult = {
        status: res.status,
        durationMs: Math.round(performance.now() - start),
        body: text,
      };
    } catch (err: unknown) {
      invokeError = err instanceof Error ? err.message : String(err);
    } finally {
      running = false;
    }
  }
</script>

<DataPanel>
  <div class="space-y-4">
    <div class="flex flex-wrap items-center justify-between gap-2 border-b pb-2">
      <div class="flex items-center gap-2">
        <Button type="button" size="sm" variant={activeTab === "runner" ? "default" : "ghost"} onclick={() => { activeTab = "runner"; }}>
          <Play size={13} /> {$t("Functions.studio_runner_tab")}
        </Button>
        <Button type="button" size="sm" variant={activeTab === "releases" ? "default" : "ghost"} onclick={() => { activeTab = "releases"; }}>
          <History size={13} /> {$t("Functions.studio_releases_tab")}
        </Button>
      </div>
      {#if activeTab === "releases"}
        <Button type="button" variant="outline" size="sm" onclick={() => void releasesQuery.refetch()} disabled={releasesQuery.isFetching}>
          <RefreshCw size={12} class={releasesQuery.isFetching ? "animate-spin" : ""} /> {$t("Common.refresh")}
        </Button>
      {/if}
    </div>

    {#if activeTab === "runner"}
      <div class="grid grid-cols-1 gap-3 md:grid-cols-4">
        <label class="space-y-1 text-xs md:col-span-2">
          <span class="text-muted-foreground">{$t("Functions.function_name")}</span>
          <Input type="text" bind:value={selectedSlug} placeholder="hello-world" class="font-mono text-xs" />
        </label>
        <label class="space-y-1 text-xs">
          <span class="text-muted-foreground">{$t("Functions.studio_method")}</span>
          <NativeCustomizableSelect
            value={method}
            onchange={(next) => { method = (next as typeof method) || "POST"; }}
            options={[
              { value: "GET", label: "GET" },
              { value: "POST", label: "POST" },
              { value: "PUT", label: "PUT" },
              { value: "PATCH", label: "PATCH" },
              { value: "DELETE", label: "DELETE" },
            ]}
            class="w-full text-xs"
          />
        </label>
        <div class="flex items-end">
          <Button type="button" size="sm" class="w-full" disabled={running || !selectedSlug.trim()} onclick={() => void runInvoke()}>
            {#if running}<Loader2 size={13} class="animate-spin" />{:else}<Play size={13} />{/if}
            {$t("Functions.studio_send")}
          </Button>
        </div>
      </div>

      <div class="grid grid-cols-1 gap-3 md:grid-cols-2 text-xs">
        <label class="space-y-1">
          <span class="text-muted-foreground">{$t("Functions.studio_headers")}</span>
          <textarea bind:value={headersText} rows={4} spellcheck="false" class="w-full rounded-md border bg-background p-2 font-mono text-xs"></textarea>
        </label>
        <label class="space-y-1">
          <span class="text-muted-foreground">{$t("Functions.studio_body")}</span>
          <textarea bind:value={bodyText} rows={4} spellcheck="false" class="w-full rounded-md border bg-background p-2 font-mono text-xs"></textarea>
        </label>
      </div>

      {#if invokeError}
        <div class="rounded-md border border-destructive/30 bg-destructive/10 p-3 text-xs text-destructive">{invokeError}</div>
      {/if}
      {#if invokeResult}
        <div class="rounded-md border bg-muted/20 p-3 space-y-2 text-xs">
          <div class="flex items-center gap-3 font-mono">
            <span class={invokeResult.status >= 200 && invokeResult.status < 300 ? "text-emerald-600 font-semibold" : "text-destructive font-semibold"}>
              HTTP {invokeResult.status}
            </span>
            <span class="text-muted-foreground">{invokeResult.durationMs} ms</span>
          </div>
          <pre class="max-h-48 overflow-auto font-mono text-[11px]">{invokeResult.body}</pre>
        </div>
      {/if}
    {:else if releasesQuery.isPending}
      <div class="flex items-center gap-2 py-4 text-xs text-muted-foreground">
        <Loader2 size={14} class="animate-spin" /> {$t("Common.loading")}
      </div>
    {:else if releasesQuery.isError}
      <p class="text-xs text-destructive">{$t("Functions.studio_releases_error")}</p>
    {:else if (releasesQuery.data ?? []).length === 0}
      <p class="text-xs text-muted-foreground">{$t("Functions.studio_releases_empty")}</p>
    {:else}
      <div class="divide-y divide-border/20 text-xs">
        {#each releasesQuery.data ?? [] as entry, idx (String(entry.id ?? entry.slug ?? idx))}
          <div class="flex flex-wrap items-center justify-between gap-2 py-2 font-mono">
            <span>{String(entry.slug ?? entry.release_id ?? entry.id ?? idx)}</span>
            <span class="text-muted-foreground">
              {String(entry.active_version ?? entry.version ?? entry.status ?? "—")}
            </span>
          </div>
        {/each}
      </div>
    {/if}
  </div>
</DataPanel>

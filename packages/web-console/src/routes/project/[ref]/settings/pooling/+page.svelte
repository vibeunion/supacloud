<script lang="ts">
  import DataPanel from "@svadmin/ui/components/content/DataPanel.svelte";
  import DataState from "@svadmin/ui/components/content/DataState.svelte";
  import FeedbackNotice from "@svadmin/ui/components/content/FeedbackNotice.svelte";
  import MetricBlock from "@svadmin/ui/components/content/MetricBlock.svelte";
  import Button from "@svadmin/ui/components/ui/button/button.svelte";
  import { page } from "$app/state";
  import { onDestroy } from "svelte";
  import { Copy, Loader2, RefreshCw } from "lucide-svelte";
  import { toast } from "svelte-sonner";
  import { t } from "svelte-i18n";
  import {
    loadProjectPoolingState,
    type ProjectPoolingState,
  } from "$lib/project-pooling";

  const projectRef = $derived(page.params.ref);

  let snapshot = $state<ProjectPoolingState | null>(null);
  let failed = $state(false);
  let isLoading = $state(false);
  let controller: AbortController | null = null;

  let scope = 0;
  let copying = $state(false);

  async function load(ref: string | undefined) {
    controller?.abort();
    const next = new AbortController();
    controller = next;
    if (!ref) {
      snapshot = null;
      failed = false;
      isLoading = false;
      return;
    }
    isLoading = true;
    failed = false;
    try {
      const result = await loadProjectPoolingState(ref, fetch, next.signal);
      if (next.signal.aborted) return;
      snapshot = result;
    } catch {
      if (next.signal.aborted) return;
      snapshot = null;
      failed = true;
    } finally {
      if (!next.signal.aborted) isLoading = false;
    }
  }

  $effect(() => {
    const ref = projectRef;
    scope += 1;
    copying = false;
    void load(ref);
  });

  onDestroy(() => controller?.abort());

  const available = $derived(snapshot !== null && !failed);
  const connectionString = $derived(snapshot?.connectionString ?? "");
  const directString = $derived(snapshot?.directString ?? "");

  async function copy(kind: "pooler" | "direct") {
    const value = kind === "pooler" ? connectionString : directString;
    if (copying || !value) return;
    const started = scope;
    copying = true;
    try {
      await navigator.clipboard.writeText(value);
      if (scope === started) toast.success($t("Settings.pooling_copied"));
    } catch {
      if (scope === started) toast.error($t("Settings.pooling_copy_failed"));
    } finally {
      if (scope === started) copying = false;
    }
  }
</script>

<div class="flex h-full flex-col space-y-4">
  <div class="flex items-start justify-between gap-4">
    <div>
      <h1 class="text-2xl font-bold">{$t("Settings.pooling_title")}</h1>
      <p class="mt-1 text-sm text-muted-foreground">{$t("Settings.pooling_desc")}</p>
    </div>
    <Button
      variant="outline"
      size="sm"
      type="button"
      title={$t("Common.refresh")}
      onclick={() => void load(projectRef)}
      disabled={!projectRef || isLoading}
    >
      {#if isLoading}<Loader2 size={14} class="animate-spin" />{:else}<RefreshCw size={14} />{/if}
      {$t("Common.refresh")}
    </Button>
  </div>

  {#if failed}
    <div role="alert">
      <FeedbackNotice tone="danger" message={$t("Settings.pooling_unavailable")} />
    </div>
  {/if}

  {#if isLoading && !available}
    <DataState state="loading" class="flex-1" />
  {:else if available}
    <div class="grid grid-cols-2 gap-3 md:grid-cols-4">
      <MetricBlock label={$t("Settings.pooling_mode")} value={snapshot?.poolMode ?? $t("Settings.pooling_not_provided")} />
      <MetricBlock label={$t("Settings.pooling_size")} value={snapshot?.poolSize ?? $t("Settings.pooling_not_provided")} />
      <MetricBlock label={$t("Settings.pooling_port")} value={snapshot?.poolerPort ?? $t("Settings.pooling_not_provided")} />
      <MetricBlock label={$t("Settings.pooling_direct_port")} value={snapshot?.directPort ?? $t("Settings.pooling_not_provided")} />
    </div>

    <DataPanel title={$t("Settings.pooling_conn_strings")} description={$t("Settings.pooling_conn_desc")}>
      <div class="space-y-4">
        <div>
          <span class="text-xs font-semibold uppercase text-muted-foreground">{$t("Settings.pooling_pooler_label")}</span>
          <div class="mt-1 flex items-center gap-2">
            <div
              data-connection="pooler"
              class="flex-1 overflow-hidden text-ellipsis whitespace-nowrap rounded-lg border bg-muted/30 px-3 py-2 font-mono text-[11px] text-foreground"
            >
              {connectionString}
            </div>
            <Button variant="outline" size="icon-sm" type="button" title={$t("Settings.pooling_copy_pooler")} onclick={() => void copy("pooler")} disabled={copying}>
              <Copy size={14} />
            </Button>
          </div>
        </div>
        <div>
          <span class="text-xs font-semibold uppercase text-muted-foreground">{$t("Settings.pooling_direct_label")}</span>
          <div class="mt-1 flex items-center gap-2">
            <div
              data-connection="direct"
              class="flex-1 overflow-hidden text-ellipsis whitespace-nowrap rounded-lg border bg-muted/30 px-3 py-2 font-mono text-[11px] text-foreground"
            >
              {directString}
            </div>
            <Button variant="outline" size="icon-sm" type="button" title={$t("Settings.pooling_copy_direct")} onclick={() => void copy("direct")} disabled={copying}>
              <Copy size={14} />
            </Button>
          </div>
        </div>
      </div>
    </DataPanel>

    <DataPanel title={$t("Settings.pooling_config_title")} padding="none">
      <div class="divide-y divide-border/20">
        <div class="flex items-center justify-between px-6 py-3.5">
          <span class="text-sm font-medium">{$t("Settings.pooling_mode")}</span>
          <span data-setting="mode" class="font-mono text-sm">{snapshot?.poolMode ?? $t("Settings.pooling_not_provided")}</span>
        </div>
        <div class="flex items-center justify-between px-6 py-3.5">
          <span class="text-sm font-medium">{$t("Settings.pooling_size")}</span>
          <span data-setting="size" class="font-mono text-sm">{snapshot?.poolSize ?? $t("Settings.pooling_not_provided")}</span>
        </div>
        <div class="flex items-center justify-between px-6 py-3.5">
          <span class="text-sm font-medium">{$t("Settings.pooling_port")}</span>
          <span class="font-mono text-sm">{snapshot?.poolerPort ?? $t("Settings.pooling_not_provided")}</span>
        </div>
        <div class="flex items-center justify-between px-6 py-3.5">
          <span class="text-sm font-medium">{$t("Settings.pooling_direct_port")}</span>
          <span class="font-mono text-sm">{snapshot?.directPort ?? $t("Settings.pooling_not_provided")}</span>
        </div>
      </div>
    </DataPanel>
  {/if}
</div>

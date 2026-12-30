<script lang="ts">
  import { t } from "svelte-i18n";
  import { Loader2, Plus, Trash2 } from "lucide-svelte";
  import Button from "@svadmin/ui/components/ui/button/button.svelte";
  import * as Table from "@svadmin/ui/components/ui/table/index.js";
  import DataState from "@svadmin/ui/components/content/DataState.svelte";
  import DescriptionList from "@svadmin/ui/components/content/DescriptionList.svelte";

  export type PreviewRecord = {
    preview_id: string;
    status: string;
    release_id: string;
    branch_name: string;
    created_at: string;
    updated_at: string;
    cleanup: { required: boolean; completed: boolean; error: string | null };
    resources: {
      database_branch: { status: string; branch_ref: string };
      smoke_test: { status: string; passed: string[]; failed: string[] };
    };
  };

  export type CapacitySnapshot = {
    pressure: string;
    activeAllocations: number;
    activePorts: number;
    projectAllocations: number;
    usage: { cpu: number; memoryMiB: number; connections: number; concurrency: number; ports: number };
    remaining: { cpu: number; memoryMiB: number; connections: number; concurrency: number; ports: number } | null;
  };

  export type CapacityHistoryEntry = {
    generatedAt: string;
    pressure: string;
    activeAllocations: number;
    activePorts: number;
    usage: { cpu: number; memoryMiB: number; connections: number; concurrency: number; ports: number };
  };

  interface Props {
    capacityState: string;
    capacity: CapacitySnapshot | null;
    capacityHistory: CapacityHistoryEntry[];
    previewState: string;
    previews: PreviewRecord[];
    previewMutation: boolean;
    hasReleases: boolean;
    onRetry: () => void;
    onCreatePreview: () => void;
    onCleanupPreview: (previewId: string) => void;
  }

  let {
    capacityState,
    capacity,
    capacityHistory,
    previewState,
    previews,
    previewMutation,
    hasReleases,
    onRetry,
    onCreatePreview,
    onCleanupPreview,
  }: Props = $props();
</script>

<section class="space-y-3" aria-busy={capacityState === "loading"}>
  <div class="flex items-center justify-between gap-3">
    <h2 class="text-base font-semibold">{$t("Applications.capacity")}</h2>
    {#if capacity}<span class="text-xs font-medium uppercase text-muted-foreground">{capacity.pressure}</span>{/if}
  </div>
  {#if capacityState === "loading"}<DataState state="loading" loadingLabel={$t("Applications.loading")} />
  {:else if capacityState === "error"}<DataState state="error" title={$t("Applications.capacity_unavailable")} description="" retry={onRetry} retryLabel={$t("Common.retry")} />
  {:else if capacity}
    <DescriptionList columns={3} items={[
      { label: $t("Applications.active_allocations"), value: capacity.activeAllocations },
      { label: $t("Applications.project_allocations"), value: capacity.projectAllocations },
      { label: $t("Applications.active_ports"), value: `${capacity.activePorts} / ${capacity.usage.ports + (capacity.remaining?.ports ?? 0)}` },
      { label: "CPU", value: `${capacity.usage.cpu} / ${capacity.usage.cpu + (capacity.remaining?.cpu ?? 0)}` },
      { label: $t("Applications.memory"), value: `${capacity.usage.memoryMiB} MiB / ${capacity.usage.memoryMiB + (capacity.remaining?.memoryMiB ?? 0)} MiB` },
      { label: $t("Applications.concurrency"), value: `${capacity.usage.concurrency} / ${capacity.usage.concurrency + (capacity.remaining?.concurrency ?? 0)}` },
    ]} />
    <p class="text-xs text-muted-foreground">{$t("Applications.capacity_note")}</p>
    {#if capacityHistory.length > 0}
      <div class="border-t pt-3">
        <h3 class="text-sm font-semibold">{$t("Applications.capacity_history")}</h3>
        <div class="mt-2 min-w-0">
          <Table.Root class="w-full text-left text-xs">
            <Table.Header><Table.Row class="border-b">
              <Table.Head class="p-2">{$t("Applications.time")}</Table.Head>
              <Table.Head class="p-2">{$t("Applications.status")}</Table.Head>
              <Table.Head class="p-2">CPU</Table.Head>
              <Table.Head class="p-2">{$t("Applications.memory")}</Table.Head>
              <Table.Head class="p-2">{$t("Applications.active_ports")}</Table.Head>
            </Table.Row></Table.Header>
            <Table.Body>{#each capacityHistory.slice(0, 6) as item (item.generatedAt)}
              <Table.Row class="border-b">
                <Table.Cell class="p-2">{item.generatedAt}</Table.Cell>
                <Table.Cell class="p-2">{item.pressure}</Table.Cell>
                <Table.Cell class="p-2">{item.usage.cpu}</Table.Cell>
                <Table.Cell class="p-2">{item.usage.memoryMiB} MiB</Table.Cell>
                <Table.Cell class="p-2">{item.activePorts}</Table.Cell>
              </Table.Row>
            {/each}</Table.Body>
          </Table.Root>
        </div>
      </div>
    {/if}
  {/if}
</section>

<section class="space-y-3" aria-busy={previewState === "loading"}>
  <div class="flex flex-wrap items-center justify-between gap-3">
    <h2 class="text-base font-semibold">{$t("Applications.previews")}</h2>
    <Button variant="outline" onclick={onCreatePreview} disabled={previewMutation || !hasReleases} title={$t("Applications.create_preview")}>
      {#if previewMutation}<Loader2 class="h-4 w-4 animate-spin" />{:else}<Plus class="h-4 w-4" />{/if}
      {$t("Applications.create_preview")}
    </Button>
  </div>
  {#if previewState === "loading"}<DataState state="loading" loadingLabel={$t("Applications.loading")} />
  {:else if previewState === "error"}<DataState state="error" title={$t("Applications.preview_unavailable")} description="" retry={onRetry} retryLabel={$t("Common.retry")} />
  {:else if previews.length === 0}<DataState state="empty" title={$t("Applications.no_previews")} description="" />
  {:else}
    <div class="min-w-0">
      <Table.Root class="w-full min-w-[720px] text-left text-sm">
        <Table.Header><Table.Row class="border-b">
          <Table.Head class="p-2">{$t("Applications.preview")}</Table.Head><Table.Head class="p-2">{$t("Applications.status")}</Table.Head>
          <Table.Head class="p-2">{$t("Applications.branch")}</Table.Head><Table.Head class="p-2">{$t("Applications.smoke_test")}</Table.Head><Table.Head class="p-2"></Table.Head>
        </Table.Row></Table.Header>
        <Table.Body>{#each previews as preview (preview.preview_id)}
          <Table.Row class="border-b">
            <Table.Cell class="p-2 font-mono text-xs">{preview.preview_id.slice(0, 12)}</Table.Cell>
            <Table.Cell class="p-2">
              <div class="flex flex-wrap items-center gap-1.5">
                <span>{preview.status}</span>
                {#if preview.cleanup.error}
                  <span class="rounded bg-red-500/10 px-1.5 py-0.5 text-[10px] text-red-700">{preview.cleanup.error}</span>
                {:else if preview.cleanup.required}
                  <span class="rounded bg-amber-500/10 px-1.5 py-0.5 text-[10px] text-amber-700">
                    {preview.cleanup.completed ? $t("Applications.cleanup_done") : $t("Applications.cleanup_pending")}
                  </span>
                {/if}
              </div>
            </Table.Cell>
            <Table.Cell class="p-2 font-mono text-xs">{preview.resources.database_branch.branch_ref}</Table.Cell>
            <Table.Cell class="p-2">
              <div>{preview.resources.smoke_test.status}</div>
              {#if preview.resources.smoke_test.passed.length > 0 || preview.resources.smoke_test.failed.length > 0}
                <div class="text-[11px] text-muted-foreground">
                  {$t("Applications.smoke_passed_failed", {
                    values: {
                      passed: preview.resources.smoke_test.passed.length,
                      failed: preview.resources.smoke_test.failed.length,
                    },
                  })}
                </div>
              {/if}
            </Table.Cell>
            <Table.Cell class="p-2 text-right">
              <Button variant="outline" onclick={() => onCleanupPreview(preview.preview_id)} disabled={previewMutation || preview.status === "cleaned"} aria-label={$t("Applications.cleanup_preview")} title={$t("Applications.cleanup_preview")}>
                <Trash2 class="h-4 w-4" />
              </Button>
            </Table.Cell>
          </Table.Row>
        {/each}</Table.Body>
      </Table.Root>
    </div>
  {/if}
</section>

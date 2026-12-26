<script lang="ts">
  import DataPanel from "@svadmin/ui/components/content/DataPanel.svelte";
  import DataState from "@svadmin/ui/components/content/DataState.svelte";
  import FilterToolbar from "@svadmin/ui/components/content/FilterToolbar.svelte";
  import MetricBlock from "@svadmin/ui/components/content/MetricBlock.svelte";
  import StatusBadge from "@svadmin/ui/components/content/StatusBadge.svelte";
  import * as Table from "@svadmin/ui/components/ui/table/index.js";
  import { apiClient } from "$lib/api";
  import { page } from "$app/state";
  import { t } from "svelte-i18n";
  import { ArrowLeft } from "lucide-svelte";
  import { createQuery } from "@tanstack/svelte-query";

  const projectRef = $derived(page.params.ref);
  let bucketQuery = $state("");

  const storageStatsQuery = createQuery(() => ({
    queryKey: ["storage-stats", projectRef],
    queryFn: async () => {
      const res = await apiClient(`/v1/projects/${projectRef}/database/query`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          sql: `SELECT
            b.name as bucket_name,
            b.public,
            count(o.id) as object_count,
            coalesce(sum(
              CASE
                WHEN o.metadata->>'size' ~ '^[0-9]+$' THEN (o.metadata->>'size')::bigint
                ELSE 0
              END
            ), 0) as total_bytes,
            pg_size_pretty(coalesce(sum(
              CASE
                WHEN o.metadata->>'size' ~ '^[0-9]+$' THEN (o.metadata->>'size')::bigint
                ELSE 0
              END
            ), 0)) as total_size,
            max(o.created_at)::text as last_upload
          FROM storage.buckets b
          LEFT JOIN storage.objects o ON o.bucket_id = b.id
          GROUP BY b.id, b.name, b.public
          ORDER BY total_bytes DESC;`,
          mode: "read"
        }),
      });
      if (!res.ok) return [];
      const data = await res.json();
      return data.rows || [];
    },
  }));

  const bucketStats = $derived((storageStatsQuery.data || []) as Record<string, unknown>[]);
  const isLoading = $derived(storageStatsQuery.isPending);

  const filteredBuckets = $derived.by(() => {
    const q = bucketQuery.trim().toLowerCase();
    if (!q) return bucketStats;
    return bucketStats.filter((bucket) => String(bucket.bucket_name || "").toLowerCase().includes(q));
  });

  function formatNum(n: unknown): string {
    return new Intl.NumberFormat().format(Number(n) || 0);
  }

  const totalObjects = $derived(bucketStats.reduce((acc, b) => acc + Number(b.object_count || 0), 0));
  const totalBytes = $derived(bucketStats.reduce((acc, b) => acc + Number(b.total_bytes || 0), 0));
</script>

<div class="flex h-full flex-col space-y-4">
  <div class="flex items-center gap-3">
    <a href={`/project/${projectRef}/reports`} class="rounded-lg p-2 transition-colors hover:bg-muted/50">
      <ArrowLeft size={18} />
    </a>
    <div>
      <h1 class="text-2xl font-bold">{$t("Reports.storage_report_title")}</h1>
      <p class="mt-1 text-sm text-muted-foreground">{$t("Reports.storage_report_subtitle")}</p>
    </div>
  </div>

  {#if isLoading}
    <DataState state="loading" class="flex-1" />
  {:else}
    <div class="grid grid-cols-1 gap-3 sm:grid-cols-3">
      <MetricBlock label={$t("Reports.buckets")} value={bucketStats.length} />
      <MetricBlock label={$t("Reports.total_files")} value={formatNum(totalObjects)} />
      <MetricBlock
        label={$t("Reports.total_storage")}
        value={totalBytes > 1073741824
          ? (totalBytes / 1073741824).toFixed(2) + " GB"
          : totalBytes > 1048576
            ? (totalBytes / 1048576).toFixed(1) + " MB"
            : totalBytes > 1024
              ? (totalBytes / 1024).toFixed(0) + " KB"
              : totalBytes + " B"}
      />
    </div>

    <DataPanel title={$t("Reports.bucket_details")} padding="none" class="flex-1">
      <div class="border-b p-3">
        <FilterToolbar bind:query={bucketQuery} placeholder={$t("Reports.bucket")} />
      </div>
      {#if filteredBuckets.length === 0}
        <DataState
          state={bucketQuery.trim() ? "filtered-empty" : "empty"}
          title={$t("Reports.no_buckets")}
          class="m-4"
        />
      {:else}
        <div class="max-h-[55vh] overflow-auto">
          <Table.Root class="w-full text-left text-xs">
            <Table.Header class="sticky top-0 border-b bg-muted/30">
              <Table.Row>
                <Table.Head class="px-4 py-2 font-semibold text-muted-foreground">{$t("Reports.bucket")}</Table.Head>
                <Table.Head class="px-4 py-2 font-semibold text-muted-foreground">{$t("Reports.visibility")}</Table.Head>
                <Table.Head class="px-4 py-2 text-right font-semibold text-muted-foreground">{$t("Reports.file_count")}</Table.Head>
                <Table.Head class="px-4 py-2 text-right font-semibold text-muted-foreground">{$t("Reports.storage_used")}</Table.Head>
                <Table.Head class="px-4 py-2 font-semibold text-muted-foreground">{$t("Reports.last_upload")}</Table.Head>
              </Table.Row>
            </Table.Header>
            <Table.Body class="divide-y divide-border/20 font-mono">
              {#each filteredBuckets as bucket (String(bucket.bucket_name))}
                <Table.Row class="transition-colors hover:bg-muted/10">
                  <Table.Cell class="px-4 py-2 font-semibold">{bucket.bucket_name}</Table.Cell>
                  <Table.Cell class="px-4 py-2">
                    <StatusBadge
                      status={bucket.public ? "success" : "warning"}
                      label={bucket.public ? $t("Reports.public") : $t("Reports.private")}
                    />
                  </Table.Cell>
                  <Table.Cell class="px-4 py-2 text-right tabular-nums">{formatNum(bucket.object_count)}</Table.Cell>
                  <Table.Cell class="px-4 py-2 text-right">{bucket.total_size}</Table.Cell>
                  <Table.Cell class="px-4 py-2 text-[10px] text-muted-foreground">
                    {String(bucket.last_upload || "").substring(0, 19) || "-"}
                  </Table.Cell>
                </Table.Row>
              {/each}
            </Table.Body>
          </Table.Root>
        </div>
      {/if}
    </DataPanel>
  {/if}
</div>

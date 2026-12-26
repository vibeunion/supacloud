<script lang="ts">
  import DataPanel from "@svadmin/ui/components/content/DataPanel.svelte";
  import DataState from "@svadmin/ui/components/content/DataState.svelte";
  import FeedbackNotice from "@svadmin/ui/components/content/FeedbackNotice.svelte";
  import FilterToolbar from "@svadmin/ui/components/content/FilterToolbar.svelte";
  import MetricBlock from "@svadmin/ui/components/content/MetricBlock.svelte";
  import StatusBadge from "@svadmin/ui/components/content/StatusBadge.svelte";
  import Button from "@svadmin/ui/components/ui/button/button.svelte";
  import Input from "@svadmin/ui/components/ui/input/input.svelte";
  import * as Table from "@svadmin/ui/components/ui/table/index.js";
  import { apiClient } from "$lib/api";
  import { onMount } from "svelte";
  import { ArrowRight, Loader2, RefreshCw } from "lucide-svelte";
  import { t } from "svelte-i18n";

  interface StorageStatus {
    backend: string;
    totalSize: string;
    usedSize: string;
    mountPoint: string;
    healthy: boolean;
    reason: "storage_mount_unavailable" | "object_storage_http_error" | "object_storage_unreachable" | null;
    reasonStatus: number | null;
  }

  interface BucketInfo {
    name: string;
    size: string;
    objects: number;
    public: boolean;
  }

  let status: StorageStatus | null = $state.raw(null);
  let buckets: BucketInfo[] = $state.raw([]);
  let isLoading = $state(true);
  let actionMsg: { tone: "info" | "danger"; text: string } | null = $state.raw(null);
  let statusError: string | null = $state.raw(null);
  let bucketQuery = $state("");

  let showMigration = $state(false);
  let migEndpoint = $state("");
  let migAccessKey = $state("");
  let migSecretKey = $state("");
  let migBucket = $state("");
  let isMigrating = $state(false);

  const filteredBuckets = $derived.by(() => {
    const q = bucketQuery.trim().toLowerCase();
    return q ? buckets.filter((item) => item.name.toLowerCase().includes(q)) : buckets;
  });

  function storageDiagnostic(): string | null {
    if (!status?.reason) return statusError;
    if (status.reason === "object_storage_http_error") {
      return $t("PlatformStorage.object_storage_http_error", { values: { status: status.reasonStatus } });
    }
    if (status.reason === "object_storage_unreachable") return $t("PlatformStorage.object_storage_unreachable");
    return $t("PlatformStorage.storage_mount_unavailable");
  }

  function backendDetail(backend: string | undefined): string {
    if (backend === "local") return $t("Common.local_filesystem");
    if (backend === "s3") return $t("Common.s3_compatible_storage");
    if (backend === "minio") return $t("Common.minio_object_storage");
    return $t("Common.local_storage");
  }

  async function fetchStatus() {
    isLoading = true;
    statusError = null;
    try {
      const res = await apiClient("/v1/platform/storage/status");
      if (res.ok) {
        const data = await res.json();
        const reason = ["storage_mount_unavailable", "object_storage_http_error", "object_storage_unreachable"].includes(data.reason)
          ? (data.reason as StorageStatus["reason"])
          : null;
        status = {
          backend: data.backend || data.type || "local",
          totalSize: data.totalSize || data.total || data.size || "—",
          usedSize: data.usedSize || data.used || "—",
          mountPoint: data.mountPoint || data.path || "—",
          healthy: typeof data.healthy === "boolean" ? data.healthy : data.status === "mounted",
          reason,
          reasonStatus: Number.isInteger(data.reasonStatus) ? data.reasonStatus : null,
        };
      } else {
        statusError = $t("PlatformStorage.status_request_failed");
      }
    } catch {
      statusError = $t("PlatformStorage.status_request_failed");
    }

    try {
      const res = await apiClient("/v1/platform/storage/default/buckets");
      if (res.ok) {
        const data = await res.json();
        buckets = Array.isArray(data) ? data : [];
      }
    } catch {}

    isLoading = false;
  }

  async function startMigration() {
    if (!migEndpoint || !migAccessKey || !migSecretKey) {
      actionMsg = { tone: "danger", text: $t("PlatformStorage.please_fill_in_complete_s3") };
      return;
    }
    if (!confirm($t("PlatformStorage.start_storage_migration_this_will"))) return;

    isMigrating = true;
    actionMsg = null;
    try {
      const res = await apiClient("/v1/platform/storage/migrate", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          s3Url: migBucket || "supacloud",
          credentials: {
            endpoint: migEndpoint,
            access_key: migAccessKey,
            secret_key: migSecretKey,
          },
        }),
      });
      const data = await res.json();
      const text =
        data && typeof data === "object" && "message" in data && data.message
          ? String(data.message)
          : $t("PlatformStorage.migration_task_started");
      actionMsg = { tone: res.ok ? "info" : "danger", text };
      if (res.ok) showMigration = false;
    } catch (err: unknown) {
      actionMsg = { tone: "danger", text: err instanceof Error ? err.message : String(err) };
    } finally {
      isMigrating = false;
      setTimeout(() => { actionMsg = null; }, 8000);
    }
  }

  onMount(() => {
    void fetchStatus();
  });
</script>

<div class="space-y-4">
  <div class="flex items-center justify-between">
    <div>
      <h2 class="text-xl font-bold">{$t("PlatformStorage.storage_management")}</h2>
      <p class="mt-1 text-xs text-muted-foreground">{$t("PlatformStorage.manage_supabase_storage_backend_minios3compatible")}</p>
    </div>
    <Button variant="outline" size="sm" type="button" onclick={() => void fetchStatus()}>
      <RefreshCw size={12} />
      {$t("PlatformStorage.refresh")}
    </Button>
  </div>

  {#if actionMsg}
    <FeedbackNotice tone={actionMsg.tone} message={actionMsg.text} />
  {/if}

  {#if isLoading}
    <DataState state="loading" />
  {:else}
    <div class="grid grid-cols-2 gap-3 md:grid-cols-4">
      <MetricBlock
        label={$t("PlatformStorage.backend_type")}
        value={status?.backend || "local"}
        detail={backendDetail(status?.backend)}
      />
      <MetricBlock
        label={$t("PlatformStorage.used_space")}
        value={status?.usedSize || "—"}
        detail={`${$t("PlatformStorage.total")}: ${status?.totalSize || "—"}`}
      />
      <MetricBlock
        label={$t("PlatformStorage.mount_point")}
        value={status?.mountPoint || "—"}
      />
      <MetricBlock
        label={$t("PlatformStorage.health")}
        value={status?.healthy ? $t("Common.healthy") : $t("Common.unhealthy")}
        detail={storageDiagnostic() ?? undefined}
        detailTitle={storageDiagnostic() ?? undefined}
        trendTone={status?.healthy ? "positive" : "negative"}
      />
    </div>

    <DataPanel title={$t("PlatformStorage.bucket_list")} padding="none" headingLevel="h3">
      <div class="border-b p-3">
        <FilterToolbar bind:query={bucketQuery} placeholder={$t("PlatformStorage.name")} />
      </div>
      {#if filteredBuckets.length === 0}
        <DataState
          state={bucketQuery.trim() ? "filtered-empty" : "empty"}
          title={$t("PlatformStorage.no_bucket_data_yet_buckets")}
          class="m-4"
        />
      {:else}
        <div class="overflow-auto">
          <Table.Root class="w-full text-left text-xs">
            <Table.Header class="border-b bg-muted/30">
              <Table.Row>
                <Table.Head class="px-4 py-2.5 font-semibold text-muted-foreground">{$t("PlatformStorage.name")}</Table.Head>
                <Table.Head class="px-3 py-2.5 font-semibold text-muted-foreground">{$t("PlatformStorage.size")}</Table.Head>
                <Table.Head class="px-3 py-2.5 font-semibold text-muted-foreground">{$t("PlatformStorage.objects")}</Table.Head>
                <Table.Head class="px-3 py-2.5 font-semibold text-muted-foreground">{$t("PlatformStorage.access")}</Table.Head>
              </Table.Row>
            </Table.Header>
            <Table.Body class="divide-y divide-border/20">
              {#each filteredBuckets as bucket (bucket.name)}
                <Table.Row class="hover:bg-muted/10">
                  <Table.Cell class="px-4 py-2.5 font-mono font-medium">{bucket.name}</Table.Cell>
                  <Table.Cell class="px-3 py-2.5 text-muted-foreground">{bucket.size || "-"}</Table.Cell>
                  <Table.Cell class="px-3 py-2.5 text-muted-foreground">{bucket.objects || 0}</Table.Cell>
                  <Table.Cell class="px-3 py-2.5">
                    <StatusBadge
                      status={bucket.public ? "warning" : "success"}
                      label={bucket.public ? $t("Common.public") : $t("Common.private")}
                    />
                  </Table.Cell>
                </Table.Row>
              {/each}
            </Table.Body>
          </Table.Root>
        </div>
      {/if}
    </DataPanel>

    <DataPanel
      title={$t("PlatformStorage.storage_migration_local_s3minio")}
      description={$t("PlatformStorage.migrate_local_storage_files_to")}
      headingLevel="h3"
    >
      {#snippet actions()}
        <Button variant="outline" size="sm" type="button" onclick={() => { showMigration = !showMigration; }}>
          {showMigration ? $t("Common.collapse") : $t("PlatformStorage.configure_migration")}
        </Button>
      {/snippet}

      {#if showMigration}
        <div class="space-y-4">
          <FeedbackNotice tone="warning" message={$t("PlatformStorage.storage_service_will_be_briefly")} />
          <div class="grid grid-cols-1 gap-4 md:grid-cols-2">
            <div>
              <label for="platform-storage-s3-endpoint" class="mb-1 block text-xs font-semibold text-muted-foreground">S3 Endpoint</label>
              <Input id="platform-storage-s3-endpoint" bind:value={migEndpoint} placeholder="https://s3.us-east-1.amazonaws.com" class="w-full font-mono text-xs" />
            </div>
            <div>
              <label for="platform-storage-s3-bucket" class="mb-1 block text-xs font-semibold text-muted-foreground">{$t("PlatformStorage.bucket_name")}</label>
              <Input id="platform-storage-s3-bucket" bind:value={migBucket} placeholder="supacloud-storage" class="w-full font-mono text-xs" />
            </div>
            <div>
              <label for="platform-storage-s3-ak" class="mb-1 block text-xs font-semibold text-muted-foreground">Access Key</label>
              <Input id="platform-storage-s3-ak" bind:value={migAccessKey} placeholder="AKIAIOSFODNN7EXAMPLE" class="w-full font-mono text-xs" />
            </div>
            <div>
              <label for="platform-storage-s3-sk" class="mb-1 block text-xs font-semibold text-muted-foreground">Secret Key</label>
              <Input id="platform-storage-s3-sk" bind:value={migSecretKey} type="password" placeholder="••••••••" class="w-full font-mono text-xs" />
            </div>
          </div>
          <Button type="button" size="sm" onclick={() => void startMigration()} disabled={isMigrating}>
            {#if isMigrating}<Loader2 size={14} class="animate-spin" />{:else}<ArrowRight size={14} />{/if}
            {$t("PlatformStorage.start_migration")}
          </Button>
        </div>
      {/if}
    </DataPanel>

    <FeedbackNotice
      tone="info"
      message={`${$t("PlatformStorage.pigsty_storage_capabilities")} ${$t("PlatformStorage.supports_local_filesystem_builtin_minio")} ${$t("PlatformStorage.pgbackrest_backups_also_support_direct")}`}
    />
  {/if}
</div>

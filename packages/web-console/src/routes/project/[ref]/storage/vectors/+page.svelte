<script lang="ts">
  import PagePattern from "@svadmin/ui/components/PagePattern.svelte";
  import AutoTable from "@svadmin/ui/components/AutoTable.svelte";
  import DataPanel from "@svadmin/ui/components/content/DataPanel.svelte";
  import ProForm from "@svadmin/ui/components/pro-form/ProForm.svelte";
  import ProFormText from "@svadmin/ui/components/pro-form/ProFormText.svelte";
  import ProFormDigit from "@svadmin/ui/components/pro-form/ProFormDigit.svelte";
  import ProFormSelect from "@svadmin/ui/components/pro-form/ProFormSelect.svelte";
  import ProFormTextArea from "@svadmin/ui/components/pro-form/ProFormTextArea.svelte";
  import Button from "@svadmin/ui/components/ui/button/button.svelte";
  import { page } from "$app/state";
  import { resolve } from "$app/paths";
  import { apiClient } from "$lib/api";
  import { Braces, Plus, Search, Trash2 } from "lucide-svelte";
  import { toast } from "svelte-sonner";
  import { t } from "svelte-i18n";
  import { onMount } from "svelte";
  import type { FieldDefinition } from "@svadmin/core";

  type VectorBucket = { vectorBucketName: string; creationTime?: number };
  type VectorIndex = {
    vectorBucketName: string;
    indexName: string;
    creationTime?: number;
    dimension?: number;
    distanceMetric?: "cosine" | "euclidean";
  };
  type QueryResult = { vectors: Array<{ key: string; distance?: number; metadata?: Record<string, unknown> }> };

  const projectRef = $derived(page.params.ref!);
  let buckets = $state<VectorBucket[]>([]);
  let indexes = $state<VectorIndex[]>([]);
  let selectedBucket = $state("");
  let selectedIndex = $state("");
  let loading = $state(false);
  let newBucketName = $state("");
  let newIndexName = $state("");
  let newIndexDimension = $state(1536);
  let newIndexMetric = $state<"cosine" | "euclidean">("cosine");
  let queryVectorText = $state("[0.1, 0.2, 0.3]");
  let queryTopK = $state(10);
  let queryResult = $state<QueryResult | null>(null);

  const indexFields: FieldDefinition[] = [
    { key: "indexName", label: "Index", type: "code", sortable: true },
    { key: "dimension", label: "Dimension", type: "number" },
    { key: "distanceMetric", label: "Metric", type: "text" },
  ];

  async function vectorRequest<T>(operation: string, body: Record<string, unknown>): Promise<T> {
    const response = await apiClient(
      `/v1/projects/${encodeURIComponent(projectRef)}/storage/vector/${encodeURIComponent(operation)}`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      },
    );
    if (!response.ok) {
      const payload = (await response.json().catch(() => ({}))) as { message?: string; error?: string };
      throw new Error(payload.message || payload.error || response.statusText);
    }
    if (!response.headers.get("content-type")?.includes("application/json")) return undefined as T;
    return (await response.json()) as T;
  }

  async function loadBuckets() {
    loading = true;
    try {
      const payload = await vectorRequest<{ vectorBuckets: VectorBucket[] }>("ListVectorBuckets", {});
      buckets = payload.vectorBuckets || [];
      if (!selectedBucket || !buckets.some((bucket) => bucket.vectorBucketName === selectedBucket)) {
        selectedBucket = buckets[0]?.vectorBucketName || "";
      }
      await loadIndexes();
    } catch (error) {
      toast.error(error instanceof Error ? error.message : $t("Storage.vectors_load_buckets_failed"));
    } finally {
      loading = false;
    }
  }

  async function loadIndexes() {
    if (!selectedBucket) {
      indexes = [];
      selectedIndex = "";
      return;
    }
    const payload = await vectorRequest<{ indexes: VectorIndex[] }>("ListIndexes", {
      vectorBucketName: selectedBucket,
    });
    indexes = payload.indexes || [];
    if (!selectedIndex || !indexes.some((index) => index.indexName === selectedIndex)) {
      selectedIndex = indexes[0]?.indexName || "";
    }
  }

  async function createBucket() {
    if (!newBucketName.trim()) return;
    try {
      await vectorRequest("CreateVectorBucket", { vectorBucketName: newBucketName.trim() });
      selectedBucket = newBucketName.trim();
      newBucketName = "";
      await loadBuckets();
      toast.success($t("Storage.vectors_bucket_created"));
    } catch (error) {
      toast.error(error instanceof Error ? error.message : $t("Storage.vectors_create_failed"));
    }
  }

  async function deleteBucket(name: string) {
    if (!confirm($t("Storage.vectors_delete_bucket_confirm", { values: { name } }))) return;
    try {
      await vectorRequest("DeleteVectorBucket", { vectorBucketName: name });
      await loadBuckets();
      toast.success($t("Storage.vectors_bucket_deleted"));
    } catch (error) {
      toast.error(error instanceof Error ? error.message : $t("Storage.vectors_delete_failed"));
    }
  }

  async function createIndex() {
    if (!selectedBucket || !newIndexName.trim()) return;
    try {
      await vectorRequest("CreateIndex", {
        vectorBucketName: selectedBucket,
        indexName: newIndexName.trim(),
        dataType: "float32",
        dimension: newIndexDimension,
        distanceMetric: newIndexMetric,
      });
      selectedIndex = newIndexName.trim();
      newIndexName = "";
      await loadIndexes();
      toast.success($t("Storage.vectors_index_created"));
    } catch (error) {
      toast.error(error instanceof Error ? error.message : $t("Storage.vectors_create_index_failed"));
    }
  }

  async function deleteIndex(name: string) {
    if (!confirm($t("Storage.vectors_delete_index_confirm", { values: { name } }))) return;
    try {
      await vectorRequest("DeleteIndex", { vectorBucketName: selectedBucket, indexName: name });
      await loadIndexes();
      toast.success($t("Storage.vectors_index_deleted"));
    } catch (error) {
      toast.error(error instanceof Error ? error.message : $t("Storage.vectors_delete_index_failed"));
    }
  }

  async function queryVectors() {
    if (!selectedBucket || !selectedIndex) return;
    try {
      const values = JSON.parse(queryVectorText) as unknown;
      if (!Array.isArray(values) || values.some((value) => typeof value !== "number")) {
        throw new Error($t("Storage.vectors_invalid_array"));
      }
      queryResult = await vectorRequest<QueryResult>("QueryVectors", {
        vectorBucketName: selectedBucket,
        indexName: selectedIndex,
        queryVector: { float32: values },
        topK: queryTopK,
        returnDistance: true,
        returnMetadata: true,
      });
    } catch (error) {
      toast.error(error instanceof Error ? error.message : $t("Storage.vectors_query_failed"));
    }
  }

  onMount(() => { void loadBuckets(); });
</script>

<svelte:head><title>Vector Buckets · SupaCloud</title></svelte:head>

{#snippet indexNameCell({ record }: { value: unknown; record: Record<string, unknown> })}
  <button
    type="button"
    class="font-mono text-xs font-semibold {selectedIndex === record.indexName ? 'text-primary' : 'text-foreground hover:underline'}"
    onclick={() => { selectedIndex = String(record.indexName ?? ""); }}
  >
    {String(record.indexName ?? "")}
  </button>
{/snippet}

{#snippet indexActions({ record }: { record: Record<string, unknown>; id: string | number })}
  <Button variant="ghost" size="icon-sm" type="button" onclick={() => void deleteIndex(String(record.indexName ?? ""))} title={$t("Storage.vectors_delete_index")}>
    <Trash2 size={14} class="text-destructive" />
  </Button>
{/snippet}

{#snippet indexEmpty()}
  <p class="p-6 text-center text-sm text-muted-foreground">{$t("Storage.vectors_select_bucket_prompt")}</p>
{/snippet}

<PagePattern
  kind="list"
  title="Vector Buckets"
  description={$t("Storage.vectors_desc")}
>
  {#snippet actions()}
    <Button variant="outline" size="sm" href={resolve("/project/[ref]/storage", { ref: projectRef })}>
      {$t("Storage.vectors_back_to_storage")}
    </Button>
  {/snippet}

  <div class="grid gap-6 xl:grid-cols-[280px_minmax(0,1fr)]">
    <DataPanel title="Buckets">
      <ProForm submitter={false} onFinish={() => void createBucket()}>
        <ProFormText name="bucket" bind:value={newBucketName} placeholder="embeddings" />
        <Button type="submit" size="sm" class="mt-2 w-full" disabled={!newBucketName.trim()}>
          <Plus size={14} /> {$t("Storage.vectors_create_bucket")}
        </Button>
      </ProForm>

      <div class="mt-4 space-y-1">
        {#if buckets.length === 0 && !loading}
          <p class="p-3 text-center text-xs text-muted-foreground">{$t("Storage.vectors_no_buckets")}</p>
        {/if}
        {#each buckets as bucket (bucket.vectorBucketName)}
          <div class="group flex items-center rounded-lg {selectedBucket === bucket.vectorBucketName ? 'bg-primary/10 text-primary' : 'hover:bg-muted'}">
            <button
              type="button"
              class="min-w-0 flex-1 truncate px-3 py-2 text-left font-mono text-xs"
              onclick={async () => { selectedBucket = bucket.vectorBucketName; await loadIndexes(); }}
            >
              {bucket.vectorBucketName}
            </button>
            <Button variant="ghost" size="icon-sm" type="button" onclick={() => void deleteBucket(bucket.vectorBucketName)} title={$t("Storage.vectors_delete_bucket")}>
              <Trash2 size={13} class="text-destructive" />
            </Button>
          </div>
        {/each}
      </div>
    </DataPanel>

    <div class="space-y-5">
      <DataPanel title={`Indexes ${selectedBucket ? `/ ${selectedBucket}` : ""}`}>
        <ProForm grid={true} rowProps={{ gutter: 12 }} submitter={false} onFinish={() => void createIndex()}>
          <ProFormText name="indexName" label={$t("Storage.vectors_index_name")} bind:value={newIndexName} placeholder="documents-openai" colProps={{ span: 9 }} />
          <ProFormDigit
            name="dimension"
            label={$t("Storage.vectors_dimension")}
            value={newIndexDimension}
            onchange={(next) => { if (next !== null) newIndexDimension = next; }}
            min={1}
            max={4096}
            colProps={{ span: 5 }}
          />
          <ProFormSelect
            name="metric"
            label={$t("Storage.vectors_metric")}
            value={newIndexMetric}
            onchange={(next) => { newIndexMetric = next === "euclidean" ? "euclidean" : "cosine"; }}
            options={[
              { value: "cosine", label: "cosine" },
              { value: "euclidean", label: "euclidean" },
            ]}
            colProps={{ span: 6 }}
          />
          <div class="col-span-4 flex items-end pb-1">
            <Button type="submit" size="sm" class="w-full" disabled={!selectedBucket || !newIndexName.trim()}>{$t("Storage.vectors_create_index")}</Button>
          </div>
        </ProForm>

        <div class="mt-4">
          <AutoTable
            resourceName="vector-indexes"
            primaryKey="indexName"
            fieldDefs={indexFields}
            dataSource={indexes as unknown as Record<string, unknown>[]}
            selectable={false}
            syncWithLocation={false}
            showHeader={false}
            pagination={false}
            columns={{ indexName: indexNameCell }}
            rowActions={indexActions}
            emptyState={indexEmpty}
          />
        </div>
      </DataPanel>

      <DataPanel title="Query Vectors">
        <ProForm grid={true} rowProps={{ gutter: 12 }} submitter={false} onFinish={() => void queryVectors()}>
          <ProFormTextArea name="vector" label={$t("Storage.vectors_query_vector_label")} bind:value={queryVectorText} rows={3} placeholder="[0.1, 0.2, 0.3]" colProps={{ span: 16 }} />
          <ProFormDigit
            name="topK"
            label="Top K"
            value={queryTopK}
            onchange={(next) => { if (next !== null) queryTopK = next; }}
            min={1}
            max={100}
            colProps={{ span: 4 }}
          />
          <div class="col-span-4 flex items-end pb-1">
            <Button type="submit" size="sm" class="w-full" disabled={!selectedIndex}>
              <Search size={14} /> {$t("Storage.vectors_query_action")}
            </Button>
          </div>
        </ProForm>

        {#if queryResult}
          <div class="mt-4 rounded-lg border bg-muted/30 p-4">
            <div class="mb-2 flex items-center gap-2 text-xs font-semibold uppercase text-muted-foreground">
              <Braces size={14} /> {queryResult.vectors.length} results
            </div>
            <pre class="overflow-auto text-xs">{JSON.stringify(queryResult, null, 2)}</pre>
          </div>
        {/if}
      </DataPanel>
    </div>
  </div>
</PagePattern>

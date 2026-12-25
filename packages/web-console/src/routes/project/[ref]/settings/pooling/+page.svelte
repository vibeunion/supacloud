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
      if (scope === started) toast.success("连接字符串已复制");
    } catch {
      if (scope === started) toast.error("复制失败");
    } finally {
      if (scope === started) copying = false;
    }
  }
</script>

<div class="flex h-full flex-col space-y-4">
  <div class="flex items-start justify-between gap-4">
    <div>
      <h1 class="text-2xl font-bold">连接池</h1>
      <p class="mt-1 text-sm text-muted-foreground">通过 PgBouncer 管理数据库连接，减少连接开销</p>
    </div>
    <Button
      variant="outline"
      size="sm"
      type="button"
      title="刷新"
      onclick={() => void load(projectRef)}
      disabled={!projectRef || isLoading}
    >
      {#if isLoading}<Loader2 size={14} class="animate-spin" />{:else}<RefreshCw size={14} />{/if}
      刷新
    </Button>
  </div>

  {#if failed}
    <div role="alert">
      <FeedbackNotice tone="danger" message="连接池配置暂不可用，请稍后重试。" />
    </div>
  {/if}

  {#if isLoading && !available}
    <DataState state="loading" class="flex-1" />
  {:else if available}
    <div class="grid grid-cols-2 gap-3 md:grid-cols-4">
      <MetricBlock label="Pool 模式" value={snapshot?.poolMode ?? "未提供"} />
      <MetricBlock label="Pool 大小" value={snapshot?.poolSize ?? "未提供"} />
      <MetricBlock label="PgBouncer 端口" value={snapshot?.poolerPort ?? "未提供"} />
      <MetricBlock label="直连端口" value={snapshot?.directPort ?? "未提供"} />
    </div>

    <DataPanel title="连接字符串" description="Pooling 连接推荐用于 Serverless 与短生命周期连接场景">
      <div class="space-y-4">
        <div>
          <span class="text-xs font-semibold uppercase text-muted-foreground">Pooling 连接（推荐用于 Serverless）</span>
          <div class="mt-1 flex items-center gap-2">
            <div
              data-connection="pooler"
              class="flex-1 overflow-hidden text-ellipsis whitespace-nowrap rounded-lg border bg-muted/30 px-3 py-2 font-mono text-[11px] text-foreground"
            >
              {connectionString}
            </div>
            <Button variant="outline" size="icon-sm" type="button" title="复制连接池地址" onclick={() => void copy("pooler")} disabled={copying}>
              <Copy size={14} />
            </Button>
          </div>
        </div>
        <div>
          <span class="text-xs font-semibold uppercase text-muted-foreground">直连（Direct Connection）</span>
          <div class="mt-1 flex items-center gap-2">
            <div
              data-connection="direct"
              class="flex-1 overflow-hidden text-ellipsis whitespace-nowrap rounded-lg border bg-muted/30 px-3 py-2 font-mono text-[11px] text-foreground"
            >
              {directString}
            </div>
            <Button variant="outline" size="icon-sm" type="button" title="复制直连地址" onclick={() => void copy("direct")} disabled={copying}>
              <Copy size={14} />
            </Button>
          </div>
        </div>
      </div>
    </DataPanel>

    <DataPanel title="连接池配置" padding="none">
      <div class="divide-y divide-border/20">
        <div class="flex items-center justify-between px-6 py-3.5">
          <span class="text-sm font-medium">Pool 模式</span>
          <span data-setting="mode" class="font-mono text-sm">{snapshot?.poolMode ?? "未提供"}</span>
        </div>
        <div class="flex items-center justify-between px-6 py-3.5">
          <span class="text-sm font-medium">Pool 大小</span>
          <span data-setting="size" class="font-mono text-sm">{snapshot?.poolSize ?? "未提供"}</span>
        </div>
        <div class="flex items-center justify-between px-6 py-3.5">
          <span class="text-sm font-medium">PgBouncer 端口</span>
          <span class="font-mono text-sm">{snapshot?.poolerPort ?? "未提供"}</span>
        </div>
        <div class="flex items-center justify-between px-6 py-3.5">
          <span class="text-sm font-medium">直连端口</span>
          <span class="font-mono text-sm">{snapshot?.directPort ?? "未提供"}</span>
        </div>
      </div>
    </DataPanel>
  {/if}
</div>

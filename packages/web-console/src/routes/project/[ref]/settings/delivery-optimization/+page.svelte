<script lang="ts">
  import PagePattern from "@svadmin/ui/components/PagePattern.svelte";
  import DataPanel from "@svadmin/ui/components/content/DataPanel.svelte";
  import FeedbackNotice from "@svadmin/ui/components/content/FeedbackNotice.svelte";
  import ProForm from "@svadmin/ui/components/pro-form/ProForm.svelte";
  import ProFormSelect from "@svadmin/ui/components/pro-form/ProFormSelect.svelte";
  import ProFormDigit from "@svadmin/ui/components/pro-form/ProFormDigit.svelte";
  import Button from "@svadmin/ui/components/ui/button/button.svelte";
  import { page } from "$app/state";
  import { apiClient } from "$lib/api";
  import { createMutation, createQuery, useQueryClient } from "@tanstack/svelte-query";
  import { Loader2, Save } from "lucide-svelte";
  import { toast } from "svelte-sonner";

  type CacheMode = "disabled" | "public_versioned" | "public";

  interface DeliveryPolicy {
    compression: true;
    cache_mode: CacheMode;
    cache_ttl_seconds: number;
    stale_while_revalidate_seconds: number;
  }

  const projectRef = $derived(page.params.ref);
  const queryClient = useQueryClient();
  let cacheMode = $state<CacheMode>("public_versioned");
  let cacheTtl = $state(31536000);
  let staleSeconds = $state(3600);

  const policyQuery = createQuery(() => ({
    queryKey: ["delivery-optimization", projectRef],
    queryFn: async () => {
      const response = await apiClient(`/v1/projects/${projectRef}/config/delivery-optimization`);
      const data = (await response.json()) as { delivery_optimization?: DeliveryPolicy; message?: string };
      if (!response.ok || !data.delivery_optimization) throw new Error(data.message || "Failed to load delivery policy");
      return data.delivery_optimization;
    },
  }));

  $effect(() => {
    const policy = policyQuery.data;
    if (!policy) return;
    cacheMode = policy.cache_mode;
    cacheTtl = policy.cache_ttl_seconds;
    staleSeconds = policy.stale_while_revalidate_seconds;
  });

  const saveMutation = createMutation(() => ({
    mutationFn: async () => {
      const response = await apiClient(`/v1/projects/${projectRef}/config/delivery-optimization`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          cache_mode: cacheMode,
          cache_ttl_seconds: cacheTtl,
          stale_while_revalidate_seconds: staleSeconds,
        }),
      });
      const data = (await response.json()) as { message?: string };
      if (!response.ok) throw new Error(data.message || "Failed to save delivery policy");
      return data;
    },
    onSuccess: () => {
      toast.success("交付优化策略已保存，静态网关路由正在刷新");
      queryClient.invalidateQueries({ queryKey: ["delivery-optimization", projectRef] });
    },
    onError: (error: unknown) => toast.error(error instanceof Error ? error.message : String(error)),
  }));
</script>

<PagePattern
  kind="form"
  width="wide"
  title="交付优化"
  description="使用平台级压缩与静态缓存降低源站负载。"
  state={policyQuery.isPending ? "loading" : policyQuery.error ? "error" : "ready"}
  stateDescription={policyQuery.error?.message}
>
  {#snippet actions()}
    <Button type="button" size="sm" disabled={saveMutation.isPending || policyQuery.isPending} onclick={() => saveMutation.mutate()}>
      {#if saveMutation.isPending}<Loader2 size={14} class="animate-spin" />{:else}<Save size={14} />{/if}
      保存策略
    </Button>
  {/snippet}

  <div class="grid gap-4 lg:grid-cols-2">
    <DataPanel title="交付档案">
      <p class="text-xs text-muted-foreground">
        平台根据项目部署类型自动区分 API、静态前端与 SSR。API 和 SSR 动态响应不会进入这项静态资源缓存，仅影响公开静态资源。
      </p>
    </DataPanel>
    <DataPanel title="安全默认值">
      <p class="text-xs text-muted-foreground">
        压缩始终启用；平台不会自动重写 HTML、JavaScript 或认证响应。仅对公开 GET/HEAD 静态资源启用缓存。
      </p>
    </DataPanel>
  </div>

  <DataPanel title="缓存策略与有效期">
    <ProForm grid={true} rowProps={{ gutter: 16 }} submitter={false} onFinish={() => saveMutation.mutate()}>
      <ProFormSelect
        name="cache_mode"
        label="缓存模式"
        value={cacheMode}
        onchange={(next) => {
          if (next === "disabled" || next === "public_versioned" || next === "public") cacheMode = next;
        }}
        options={[
          { value: "disabled", label: "关闭共享缓存" },
          { value: "public_versioned", label: "仅版本化资源" },
          { value: "public", label: "公开资源" },
        ]}
        colProps={{ span: 8 }}
      />
      <ProFormDigit
        name="cache_ttl_seconds"
        label="缓存 TTL（秒）"
        value={cacheTtl}
        onchange={(next) => { if (next !== null) cacheTtl = next; }}
        min={0}
        max={31536000}
        colProps={{ span: 8 }}
      />
      <ProFormDigit
        name="stale_while_revalidate_seconds"
        label="Stale-While-Revalidate（秒）"
        value={staleSeconds}
        onchange={(next) => { if (next !== null) staleSeconds = next; }}
        min={0}
        max={86400}
        colProps={{ span: 8 }}
      />
    </ProForm>
  </DataPanel>

  <FeedbackNotice
    tone="info"
    message="当前策略会驱动 SupaCloud 管理的 Pingap 静态资源缓存，缓存响应会返回标准 Cache-Status 标头。"
  />
</PagePattern>

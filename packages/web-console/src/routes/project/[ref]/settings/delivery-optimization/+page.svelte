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
  import { t } from "svelte-i18n";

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
      toast.success($t("Settings.delivery_saved"));
      queryClient.invalidateQueries({ queryKey: ["delivery-optimization", projectRef] });
    },
    onError: (error: unknown) => toast.error(error instanceof Error ? error.message : String(error)),
  }));
</script>

<PagePattern
  kind="form"
  width="wide"
  title={$t("Settings.delivery_title")}
  description={$t("Settings.delivery_desc")}
  state={policyQuery.isPending ? "loading" : policyQuery.error ? "error" : "ready"}
  stateDescription={policyQuery.error?.message}
>
  {#snippet actions()}
    <Button type="button" size="sm" disabled={saveMutation.isPending || policyQuery.isPending} onclick={() => saveMutation.mutate()}>
      {#if saveMutation.isPending}<Loader2 size={14} class="animate-spin" />{:else}<Save size={14} />{/if}
      {$t("Settings.delivery_save")}
    </Button>
  {/snippet}

  <div class="grid gap-4 lg:grid-cols-2">
    <DataPanel title={$t("Settings.delivery_profile_title")}>
      <p class="text-xs text-muted-foreground">
        {$t("Settings.delivery_profile_desc")}
      </p>
    </DataPanel>
    <DataPanel title={$t("Settings.delivery_defaults_title")}>
      <p class="text-xs text-muted-foreground">
        {$t("Settings.delivery_defaults_desc")}
      </p>
    </DataPanel>
  </div>

  <DataPanel title={$t("Settings.delivery_cache_title")}>
    <ProForm grid={true} rowProps={{ gutter: 16 }} submitter={false} onFinish={() => saveMutation.mutate()}>
      <ProFormSelect
        name="cache_mode"
        label={$t("Settings.delivery_cache_mode")}
        value={cacheMode}
        onchange={(next) => {
          if (next === "disabled" || next === "public_versioned" || next === "public") cacheMode = next;
        }}
        options={[
          { value: "disabled", label: $t("Settings.delivery_mode_disabled") },
          { value: "public_versioned", label: $t("Settings.delivery_mode_versioned") },
          { value: "public", label: $t("Settings.delivery_mode_public") },
        ]}
        colProps={{ span: 8 }}
      />
      <ProFormDigit
        name="cache_ttl_seconds"
        label={$t("Settings.delivery_cache_ttl")}
        value={cacheTtl}
        onchange={(next) => { if (next !== null) cacheTtl = next; }}
        min={0}
        max={31536000}
        colProps={{ span: 8 }}
      />
      <ProFormDigit
        name="stale_while_revalidate_seconds"
        label={$t("Settings.delivery_swr_label")}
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
    message={$t("Settings.delivery_footer_notice")}
  />
</PagePattern>

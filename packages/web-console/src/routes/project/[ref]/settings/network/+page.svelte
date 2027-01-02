<script lang="ts">
  import PagePattern from "@svadmin/ui/components/PagePattern.svelte";
  import AutoTable from "@svadmin/ui/components/AutoTable.svelte";
  import DataPanel from "@svadmin/ui/components/content/DataPanel.svelte";
  import FeedbackNotice from "@svadmin/ui/components/content/FeedbackNotice.svelte";
  import ProForm from "@svadmin/ui/components/pro-form/ProForm.svelte";
  import ProFormText from "@svadmin/ui/components/pro-form/ProFormText.svelte";
  import Button from "@svadmin/ui/components/ui/button/button.svelte";
  import { apiClient } from "$lib/api";
  import { page } from "$app/state";
  import { Globe, Loader2, Plus, Save, Shield, Trash2 } from "lucide-svelte";
  import { createMutation, createQuery, useQueryClient } from "@tanstack/svelte-query";
  import type { FieldDefinition } from "@svadmin/core";
  import { t } from "svelte-i18n";

  let allowedIps = $state<string[]>([]);
  let newIp = $state("");
  let msg = $state<{ tone: "info" | "danger"; text: string } | null>(null);

  const projectRef = $derived(page.params.ref);
  const queryClient = useQueryClient();

  const networkQuery = createQuery(() => ({
    queryKey: ["network_restrictions", projectRef],
    queryFn: async () => {
      const res = await apiClient(`/v1/projects/${projectRef}/network-restrictions`);
      if (!res.ok) throw new Error("Failed to fetch restrictions");
      const data = await res.json();
      return (data.allowed_address_ranges || []) as string[];
    },
  }));

  $effect(() => {
    if (networkQuery.data) allowedIps = [...networkQuery.data];
  });

  const isLoading = $derived(networkQuery.isPending);
  const ipRows = $derived(allowedIps.map((cidr) => ({ cidr })));
  const fieldDefs: FieldDefinition[] = [{ key: "cidr", label: "CIDR / IP", type: "code" }];

  function addIp() {
    const ip = newIp.trim();
    if (!ip || allowedIps.includes(ip)) return;
    allowedIps = [...allowedIps, ip];
    newIp = "";
  }

  function removeIp(ip: string) {
    allowedIps = allowedIps.filter((i) => i !== ip);
  }

  const saveMutation = createMutation(() => ({
    mutationFn: async (ips: string[]) => {
      const res = await apiClient(`/v1/projects/${projectRef}/network-restrictions`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ allowed_address_ranges: ips }),
      });
      if (!res.ok) throw new Error($t("Settings.network_save_failed"));
      return res.json();
    },
    onSuccess: () => {
      msg = { tone: "info", text: $t("Settings.network_saved") };
      queryClient.invalidateQueries({ queryKey: ["network_restrictions", projectRef] });
      setTimeout(() => (msg = null), 4000);
    },
    onError: (err: unknown) => {
      msg = { tone: "danger", text: err instanceof Error ? err.message : String(err) };
      setTimeout(() => (msg = null), 4000);
    },
  }));

  function saveRestrictions() {
    msg = null;
    saveMutation.mutate(allowedIps);
  }
</script>

{#snippet cidrCell({ value }: { value: unknown; record: Record<string, unknown> })}
  <div class="flex items-center gap-2">
    <Shield size={14} class="text-primary" />
    <span class="font-mono text-sm font-medium">{String(value ?? "")}</span>
  </div>
{/snippet}

{#snippet ipActions({ record }: { record: Record<string, unknown>; id: string | number })}
  <Button variant="ghost" size="icon-sm" type="button" onclick={() => removeIp(String(record.cidr ?? ""))}>
    <Trash2 size={14} class="text-destructive" />
  </Button>
{/snippet}

{#snippet ipEmpty()}
  <div class="flex flex-col items-center justify-center gap-2 py-12 text-muted-foreground">
    <Globe size={36} class="opacity-20" />
    <p class="text-sm">{$t("Settings.network_empty_title")}</p>
    <p class="text-xs">{$t("Settings.network_empty_desc")}</p>
  </div>
{/snippet}

<PagePattern
  kind="list"
  title={$t("Settings.network_title")}
  description={$t("Settings.network_desc")}
  state={isLoading ? "loading" : "ready"}
>
  {#snippet actions()}
    <Button type="button" size="sm" onclick={saveRestrictions} disabled={saveMutation.isPending}>
      {#if saveMutation.isPending}<Loader2 size={14} class="animate-spin" />{:else}<Save size={14} />{/if}
      {$t("Settings.network_save_rules")}
    </Button>
  {/snippet}

  {#if msg}
    <FeedbackNotice tone={msg.tone} message={msg.text} />
  {/if}

  <FeedbackNotice
    tone="info"
    message={$t("Settings.network_intro_notice")}
  />

  <DataPanel title={$t("Settings.network_add_panel_title")}>
    <ProForm layout="inline" submitter={false} onFinish={addIp}>
      <div class="flex w-full items-end gap-2">
        <div class="flex-1">
          <ProFormText name="cidr" bind:value={newIp} placeholder={$t("Settings.network_cidr_placeholder")} />
        </div>
        <Button type="submit" size="sm">
          <Plus size={14} /> {$t("Settings.network_add_action")}
        </Button>
      </div>
    </ProForm>
  </DataPanel>

  <AutoTable
    resourceName="network-allowlist"
    primaryKey="cidr"
    {fieldDefs}
    dataSource={ipRows}
    selectable={false}
    syncWithLocation={false}
    title={$t("Settings.network_allowlist_title", { values: { count: allowedIps.length } })}
    pagination={false}
    columns={{ cidr: cidrCell }}
    rowActions={ipActions}
    emptyState={ipEmpty}
  />

  {#if allowedIps.length > 0}
    <FeedbackNotice
      tone="warning"
      message={$t("Settings.network_lockout_warning")}
    />
  {/if}
</PagePattern>

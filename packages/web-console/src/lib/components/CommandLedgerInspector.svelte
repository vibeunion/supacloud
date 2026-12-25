<script module lang="ts">
  import * as Table from "@svadmin/ui/components/ui/table/index.js";
  import NativeCustomizableSelect from "@svadmin/ui/components/NativeCustomizableSelect.svelte";
  export interface CommandMetricSummary {
    total: number;
    confirmed: number;
    rejected: number;
    pending: number;
    unknown: number;
  }
  export type CommandMetricsMap = Record<string, CommandMetricSummary>;
</script>

<script lang="ts">
  import { untrack } from "svelte";
  import { t } from "svelte-i18n";
  import { RefreshCw, ShieldCheck, ChevronDown, ChevronRight } from "lucide-svelte";
  import Button from "@svadmin/ui/components/ui/button/button.svelte";
  import Input from "@svadmin/ui/components/ui/input/input.svelte";
  import DataState from "@svadmin/ui/components/content/DataState.svelte";
  import { apiClient } from "$lib/api";

  interface CommandLedgerEntry {
    tenant_id: string;
    actor_id: string;
    command: string;
    operation_key: string;
    kind: "transactional" | "external";
    input_fingerprint: string;
    dispatch_key: string;
    status: "pending" | "unknown" | "confirmed" | "rejected";
    audit_state: "pending" | "complete";
    result_preview: string | null;
    result_truncated: boolean;
    audit_event: string | null;
    audit_details_preview: string | null;
    audit_truncated: boolean;
    audit_created_at: string | null;
    created_at: string;
    updated_at: string;
  }

  interface CommandLedgerResponse {
    installed: boolean;
    project_ref: string;
    summary: {
      total: number;
      confirmed: number;
      rejected: number;
      pending: number;
      unknown: number;
    };
    items: CommandLedgerEntry[];
  }

  let {
    projectRef,
    refreshTrigger = 0,
    onMetricsLoaded,
  }: {
    projectRef: string;
    refreshTrigger?: number;
    onMetricsLoaded?: (metrics: CommandMetricsMap) => void;
  } = $props();

  let loadState = $state<"idle" | "loading" | "ready" | "error">("idle");
  let data = $state<CommandLedgerResponse | null>(null);
  let statusFilter = $state<string>("");
  let commandFilter = $state<string>("");
  let operationKeyFilter = $state<string>("");
  let expandedKey = $state<string | null>(null);
  let revision = $state(0);

  $effect(() => {
    const ref = projectRef;
    void revision;
    void refreshTrigger;
    const statusVal = statusFilter;
    const cmdVal = commandFilter;
    const opKeyVal = operationKeyFilter;
    if (!ref) {
      loadState = "idle";
      return;
    }

    const controller = new AbortController();
    loadState = "loading";
    const params = new URLSearchParams({ limit: "30" });
    if (statusVal) params.set("status", statusVal);
    if (cmdVal.trim()) params.set("command", cmdVal.trim());
    if (opKeyVal.trim()) params.set("operation_key", opKeyVal.trim());

    void apiClient(`/v1/projects/${encodeURIComponent(ref)}/applications/command-ledger?${params.toString()}`, {
      signal: controller.signal,
    })
      .then(async (res) => {
        if (!res.ok) throw new Error("ledger");
        return (await res.json()) as CommandLedgerResponse;
      })
      .then((payload) => {
        if (!controller.signal.aborted) {
          data = payload;
          loadState = "ready";
          if (onMetricsLoaded) {
            const grouped: CommandMetricsMap = {};
            for (const item of payload.items) {
              const bucket = grouped[item.command] ?? { total: 0, confirmed: 0, rejected: 0, pending: 0, unknown: 0 };
              bucket.total += 1;
              if (item.status === "confirmed") bucket.confirmed += 1;
              else if (item.status === "rejected") bucket.rejected += 1;
              else if (item.status === "pending") bucket.pending += 1;
              else bucket.unknown += 1;
              grouped[item.command] = bucket;
            }
            onMetricsLoaded(grouped);
          }
        }
      })
      .catch(() => {
        if (!controller.signal.aborted) loadState = "error";
      });

    return () => controller.abort();
  });

  function refresh() {
    untrack(() => { revision += 1; });
  }

  function statusTone(s: string): string {
    switch (s) {
      case "confirmed":
        return "bg-emerald-500/10 text-emerald-700 dark:text-emerald-300";
      case "rejected":
        return "bg-red-500/10 text-red-700 dark:text-red-300";
      case "pending":
        return "bg-amber-500/10 text-amber-700 dark:text-amber-300";
      default:
        return "bg-zinc-500/10 text-zinc-700 dark:text-zinc-300";
    }
  }
</script>

<section class="space-y-3 rounded-xl border bg-card p-4">
  <div class="flex flex-wrap items-center justify-between gap-2">
    <div>
      <h2 class="flex items-center gap-2 text-base font-semibold">
        <ShieldCheck class="h-4 w-4 text-primary" />
        {$t("Applications.command_ledger_title")}
      </h2>
      <p class="text-xs text-muted-foreground">{$t("Applications.command_ledger_subtitle")}</p>
    </div>
    <Button variant="outline" size="sm" onclick={refresh} disabled={loadState === "loading"}>
      <RefreshCw class="mr-1.5 h-3.5 w-3.5 {loadState === 'loading' ? 'animate-spin' : ''}" />
      {$t("Common.refresh")}
    </Button>
  </div>

  <div class="flex flex-wrap items-center gap-2">
    <NativeCustomizableSelect
      bind:value={statusFilter}
      ariaLabel={$t("Applications.status")}
      options={[
        { value: "", label: $t("Applications.ledger_all_statuses") },
        { value: "confirmed", label: "confirmed" },
        { value: "rejected", label: "rejected" },
        { value: "pending", label: "pending" },
        { value: "unknown", label: "unknown" },
      ]}
      class="text-xs"
    />
    <Input bind:value={commandFilter} placeholder={$t("Applications.ledger_filter_command")} class="h-8 w-48 text-xs" />
    <Input bind:value={operationKeyFilter} placeholder={$t("Applications.ledger_filter_opkey")} class="h-8 w-52 font-mono text-xs" />

    {#if data?.installed}
      <div class="ml-auto flex flex-wrap items-center gap-1.5 text-[11px]">
        <span class="rounded bg-muted px-2 py-0.5 font-mono">total: {data.summary.total}</span>
        <span class="rounded bg-emerald-500/10 px-2 py-0.5 font-mono text-emerald-700">confirmed: {data.summary.confirmed}</span>
        <span class="rounded bg-red-500/10 px-2 py-0.5 font-mono text-red-700">rejected: {data.summary.rejected}</span>
        <span class="rounded bg-amber-500/10 px-2 py-0.5 font-mono text-amber-700">pending: {data.summary.pending}</span>
      </div>
    {/if}
  </div>

  {#if loadState === "loading" && !data}
    <DataState state="loading" loadingLabel={$t("Applications.loading")} />
  {:else if loadState === "error"}
    <DataState state="error" title={$t("Applications.ledger_unavailable")} description="" retry={refresh} retryLabel={$t("Common.retry")} />
  {:else if data && !data.installed}
    <DataState state="empty" title={$t("Applications.ledger_not_installed_title")} description={$t("Applications.ledger_not_installed_desc")} />
  {:else if data && data.items.length === 0}
    <DataState state="empty" title={$t("Applications.ledger_empty")} description="" />
  {:else if data}
    <div class="overflow-x-auto rounded-md border">
      <Table.Root class="w-full text-left text-xs">
        <Table.Header class="border-b bg-muted/40">
          <Table.Row>
            <Table.Head class="w-8 p-2"></Table.Head>
            <Table.Head class="p-2">{$t("Applications.command")}</Table.Head>
            <Table.Head class="p-2">{$t("Applications.ledger_operation_key")}</Table.Head>
            <Table.Head class="p-2">{$t("Applications.status")}</Table.Head>
            <Table.Head class="p-2">{$t("Applications.ledger_actor")}</Table.Head>
            <Table.Head class="p-2">{$t("Applications.ledger_updated")}</Table.Head>
          </Table.Row>
        </Table.Header>
        <Table.Body class="divide-y">
          {#each data.items as entry (`${entry.tenant_id}:${entry.actor_id}:${entry.command}:${entry.operation_key}`)}
            {let rowId = $derived(`${entry.tenant_id}:${entry.actor_id}:${entry.command}:${entry.operation_key}`)}
            {let isExpanded = $derived(expandedKey === rowId)}
            <Table.Row class="hover:bg-muted/20">
              <Table.Cell class="p-2">
                <button
                  type="button"
                  onclick={() => { expandedKey = isExpanded ? null : rowId; }}
                  class="rounded p-0.5 hover:bg-muted"
                  aria-label="Toggle details"
                >
                  {#if isExpanded}<ChevronDown class="h-3.5 w-3.5" />{:else}<ChevronRight class="h-3.5 w-3.5" />{/if}
                </button>
              </Table.Cell>
              <Table.Cell class="p-2 font-mono font-semibold">{entry.command}</Table.Cell>
              <Table.Cell class="p-2 font-mono">{entry.operation_key}</Table.Cell>
              <Table.Cell class="p-2">
                <span class="rounded px-1.5 py-0.5 font-mono text-[10px] {statusTone(entry.status)}">{entry.status}</span>
                <span class="ml-1 text-[10px] text-muted-foreground">({entry.audit_state})</span>
              </Table.Cell>
              <Table.Cell class="p-2 font-mono">{entry.actor_id}</Table.Cell>
              <Table.Cell class="p-2 font-mono text-muted-foreground">{entry.updated_at}</Table.Cell>
            </Table.Row>
            {#if isExpanded}
              <Table.Row class="bg-muted/10">
                <Table.Cell colspan={6} class="space-y-2 p-3">
                  <div class="flex flex-wrap gap-4 font-mono text-[11px] text-muted-foreground">
                    <span>tenant: {entry.tenant_id}</span>
                    <span>kind: {entry.kind}</span>
                    <span>dispatch: {entry.dispatch_key}</span>
                    <span>fingerprint: {entry.input_fingerprint.slice(0, 16)}...</span>
                  </div>
                  {#if entry.result_preview}
                    <div>
                      <div class="mb-1 text-[11px] font-semibold">Result {entry.result_truncated ? "(truncated)" : ""}</div>
                      <pre class="max-h-40 overflow-auto rounded bg-zinc-950 p-2 font-mono text-[11px] text-zinc-100">{entry.result_preview}</pre>
                    </div>
                  {/if}
                  {#if entry.audit_event || entry.audit_details_preview}
                    <div>
                      <div class="mb-1 text-[11px] font-semibold">
                        Audit ({entry.audit_event ?? "—"}) {entry.audit_truncated ? "(truncated)" : ""}
                      </div>
                      {#if entry.audit_details_preview}
                        <pre class="max-h-40 overflow-auto rounded bg-zinc-950 p-2 font-mono text-[11px] text-zinc-100">{entry.audit_details_preview}</pre>
                      {/if}
                    </div>
                  {/if}
                </Table.Cell>
              </Table.Row>
            {/if}
          {/each}
        </Table.Body>
      </Table.Root>
    </div>
  {/if}
</section>

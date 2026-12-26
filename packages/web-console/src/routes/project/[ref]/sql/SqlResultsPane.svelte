<script lang="ts">
  import { t } from "svelte-i18n";
  import { CheckCircle2, Download, History, Loader2 } from "lucide-svelte";
  import Button from "@svadmin/ui/components/ui/button/button.svelte";
  import * as Table from "@svadmin/ui/components/ui/table/index.js";
  import FeedbackNotice from "@svadmin/ui/components/content/FeedbackNotice.svelte";
  import type { QueryTab } from "./sql-templates";

  let {
    activeTab,
    isImpersonating = false,
    selectedRole = "postgres",
    isExecutingCurrentTab = false,
    elapsedMs = 0,
    formatDuration,
    sqlCommandLabel,
    onExportCsv,
    getCellClass,
    formatCellValue,
  }: {
    activeTab: QueryTab | undefined;
    isImpersonating?: boolean;
    selectedRole?: string;
    isExecutingCurrentTab?: boolean;
    elapsedMs?: number;
    formatDuration: (ms: number) => string;
    sqlCommandLabel: (cmd: string) => string;
    onExportCsv: () => void;
    getCellClass: (val: unknown) => string;
    formatCellValue: (val: unknown) => string;
  } = $props();
</script>

<div class="flex h-1/3 min-h-[150px] flex-col border-t bg-muted/5">
  <div class="flex items-center justify-between border-b bg-muted/20 px-4 py-2">
    <div class="flex items-center gap-2">
      <span class="text-[10px] font-bold uppercase tracking-widest text-muted-foreground">{$t("SqlEditor.results")}</span>
      {#if isImpersonating}
        <span class="rounded bg-amber-500/10 px-1.5 py-0.5 text-[9px] font-bold uppercase text-amber-600">
          {selectedRole}
        </span>
      {/if}
      {#if activeTab?.durationMs !== null && activeTab?.durationMs !== undefined}
        <span class="text-[10px] tabular-nums text-muted-foreground">
          {$t("SqlEditor.duration")} {formatDuration(activeTab.durationMs)}
        </span>
      {/if}
    </div>
    {#if activeTab?.results}
      {#if activeTab.command && activeTab.results.length === 0}
        <span class="rounded-full bg-primary/15 px-2 py-0.5 text-[10px] font-semibold text-primary">
          ✓ {sqlCommandLabel(activeTab.command)} {$t("SqlEditor.complete")}
          {#if activeTab.statementCount && activeTab.statementCount > 1}
            · {activeTab.statementCount} {$t("SqlEditor.statements_executed")}
          {/if}
        </span>
      {:else}
        <div class="flex items-center gap-2">
          <span class="rounded-full bg-primary/10 px-2 py-0.5 text-[10px] font-bold tabular-nums text-primary">
            {activeTab.results.length} {$t("SqlEditor.rows_returned")}
          </span>
          {#if activeTab.results.length > 0}
            <Button variant="ghost" size="icon-sm" type="button" onclick={onExportCsv} title={$t("SqlEditor.export_csv")}>
              <Download size={14} />
            </Button>
          {/if}
        </div>
      {/if}
    {/if}
  </div>

  <div class="flex-1 overflow-auto p-4">
    {#if activeTab?.error}
      <FeedbackNotice tone="danger" message={`${$t("SqlEditor.execution_error")} ${activeTab.error}`} />
    {:else if isExecutingCurrentTab}
      <div class="flex h-full flex-col items-center justify-center gap-2 text-muted-foreground opacity-50">
        <Loader2 size={24} class="animate-spin text-primary" />
        <p class="text-[10px] font-bold uppercase tracking-[0.2em]">
          {$t("SqlEditor.executing")} {formatDuration(elapsedMs)}
        </p>
      </div>
    {:else if activeTab?.results && activeTab.results.length === 0 && activeTab.command}
      <div class="flex h-full flex-col items-center justify-center gap-3">
        <div class="flex h-12 w-12 items-center justify-center rounded-full bg-primary/10">
          <CheckCircle2 size={24} class="text-primary" />
        </div>
        <div class="text-center">
          <p class="text-sm font-semibold text-foreground">{$t("SqlEditor.success_no_rows")}</p>
          <p class="mt-1 text-xs text-muted-foreground">
            <span class="rounded bg-muted px-1.5 py-0.5 font-mono text-[10px]" title={activeTab.command}>{sqlCommandLabel(activeTab.command)}</span>
            {#if activeTab.rowCount !== null && activeTab.rowCount > 0}
              · {$t("SqlEditor.rows_affected", { values: { count: activeTab.rowCount } })}
            {/if}
          </p>
        </div>
      </div>
    {:else if activeTab?.results}
      <div class="h-full overflow-auto rounded border bg-background">
        <Table.Root class="min-w-max font-mono text-[11px]">
          <Table.Header class="sticky top-0 z-10 bg-muted/60 dark:bg-muted/30">
            <Table.Row>
              <Table.Head class="w-12 border-r border-border/40 text-center font-bold text-muted-foreground/60">#</Table.Head>
              {#if activeTab.results.length > 0}
                {#each Object.keys(activeTab.results[0] ?? {}) as key (key)}
                  <Table.Head class="border-r border-border/40 whitespace-nowrap font-semibold text-foreground/70">{key}</Table.Head>
                {/each}
              {/if}
            </Table.Row>
          </Table.Header>
          <Table.Body>
            {#each activeTab.results as row, idx (`${idx}-${JSON.stringify(row)}`)}
              <Table.Row>
                <Table.Cell class="border-r border-border/30 py-1.5 text-center text-[10px] tabular-nums text-muted-foreground/50 select-none">{idx + 1}</Table.Cell>
                {#each Object.keys(activeTab.results[0] ?? {}) as key, valueIndex (`${idx}-${valueIndex}`)}
                  {let value = $derived(row[key])}
                  <Table.Cell class="max-w-[300px] truncate border-r border-border/20 py-1.5 {getCellClass(value)}" title={formatCellValue(value)}>
                    {formatCellValue(value)}
                  </Table.Cell>
                {/each}
              </Table.Row>
            {/each}
          </Table.Body>
        </Table.Root>
      </div>
    {:else if activeTab?.explainResults}
      <div class="space-y-0 font-mono text-xs">
        {#each activeTab.explainResults as row, idx (`${idx}-${String(row["QUERY PLAN"] || "")}`)}
          {let planLine = $derived(String(row["QUERY PLAN"] || Object.values(row)[0] || ""))}
          {let indent = $derived(planLine.match(/^(\s*)/)?.[1]?.length || 0)}
          {let isSeqScan = $derived(planLine.toLowerCase().includes("seq scan"))}
          {let isIndexScan = $derived(planLine.toLowerCase().includes("index"))}
          {let isSort = $derived(planLine.toLowerCase().includes("sort"))}
          {let isHash = $derived(planLine.toLowerCase().includes("hash"))}
          {let isTime = $derived(planLine.includes("Planning Time") || planLine.includes("Execution Time"))}
          {let borderColor = $derived(isSeqScan ? "border-l-amber-500" : isIndexScan ? "border-l-primary" : isSort ? "border-l-blue-500" : isHash ? "border-l-purple-500" : isTime ? "border-l-transparent" : "border-l-muted-foreground/20")}
          <div class="flex items-stretch border-l-[3px] {borderColor} transition-colors hover:bg-muted/20" style:padding-left="{Math.max(indent * 4, 8)}px">
            <div class="min-w-0 flex-1 px-2 py-1.5">
              <span class="{isTime ? 'font-semibold text-primary' : isSeqScan ? 'text-amber-600' : isIndexScan ? 'text-primary' : 'text-foreground/80'}">{planLine.trim().replace(/^->\s*/, "")}</span>
            </div>
          </div>
        {/each}
      </div>
    {:else}
      <div class="flex h-full flex-col items-center justify-center gap-2 text-muted-foreground opacity-30">
        <History size={32} strokeWidth={1} />
        <p class="text-xs italic">{$t("SqlEditor.run_shortcut")}</p>
      </div>
    {/if}
  </div>
</div>

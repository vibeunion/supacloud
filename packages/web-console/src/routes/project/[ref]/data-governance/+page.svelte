<script lang="ts">
  import Button from "@svadmin/ui/components/ui/button/button.svelte";
  import Input from "@svadmin/ui/components/ui/input/input.svelte";
  import Textarea from "@svadmin/ui/components/ui/textarea/textarea.svelte";
  import * as Table from "@svadmin/ui/components/ui/table/index.js";
  import NativeCustomizableSelect from "@svadmin/ui/components/NativeCustomizableSelect.svelte";
  import { page } from "$app/state";
  import { t } from "svelte-i18n";
  import {
    AlertTriangle,
    ArchiveRestore,
    CheckCircle2,
    FileDiff,
    Inbox,
    Loader2,
    Play,
    RefreshCw,
    Shield,
  } from "lucide-svelte";
  import { apiClient } from "$lib/api";
  import {
    analyzeContractSnapshotPreflight,
    buildOutboxDlqReplaySql,
    buildSoftDeleteRecycleInspectionSql,
    buildSoftDeleteRestoreSql,
    summarizeOutboxBacklog,
    type ContractSnapshotDocument,
    type OutboxQueueStatRow,
  } from "$lib/data-plane-governance";

  type GovernanceTab = "outbox" | "soft_delete" | "preflight";

  interface SoftDeletedRecordRow {
    readonly id: string;
    readonly deletedAt: string;
    readonly previewJson: string;
  }

  const SAMPLE_BASELINE_SNAPSHOT: ContractSnapshotDocument = {
    models: [
      {
        name: "ExpenseClaim",
        table: "expense_claims",
        fields: [
          { name: "id", type: "String" },
          { name: "title", type: "String" },
          { name: "amount", type: "Float" },
        ],
      },
    ],
    routes: [{ method: "GET", path: "/expenses" }],
    commands: [{ name: "expense.submit", idempotency: "required" }],
  };

  const SAMPLE_CANDIDATE_SNAPSHOT: ContractSnapshotDocument = {
    models: [
      {
        name: "ExpenseClaim",
        table: "expense_claims",
        fields: [
          { name: "id", type: "String" },
          { name: "title", type: "String" },
          { name: "amount", type: "Float" },
          { name: "note", type: "String", optional: true },
        ],
      },
    ],
    routes: [
      { method: "GET", path: "/expenses" },
      { method: "POST", path: "/expenses/submit" },
    ],
    commands: [{ name: "expense.submit", idempotency: "required" }],
  };

  const projectRef = $derived(page.params.ref ?? "");
  let activeTab = $state<GovernanceTab>("outbox");

  // Outbox state
  let outboxRows = $state<OutboxQueueStatRow[]>([]);
  let outboxLoading = $state(false);
  let replaying = $state(false);
  let outboxError = $state("");
  let outboxSuccess = $state("");
  let filterQueue = $state("");
  let filterEventIdsRaw = $state("");
  let replayLimit = $state(100);

  // Soft-Delete state
  let softDeleteTables = $state<string[]>([]);
  let selectedSoftTable = $state("");
  let deletedRows = $state<SoftDeletedRecordRow[]>([]);
  let softLoading = $state(false);
  let restoringId = $state<string | null>(null);
  let softError = $state("");
  let softSuccess = $state("");

  // Contract Preflight state
  let baselineJsonText = $state(JSON.stringify(SAMPLE_BASELINE_SNAPSHOT, null, 2));
  let candidateJsonText = $state(JSON.stringify(SAMPLE_CANDIDATE_SNAPSHOT, null, 2));

  const outboxSummary = $derived(summarizeOutboxBacklog(outboxRows));

  const replayPreviewResult = $derived.by(() => {
    const parsedIds = filterEventIdsRaw
      .split(",")
      .map((s) => s.trim())
      .filter((s) => s.length > 0);
    try {
      const sql = buildOutboxDlqReplaySql({
        ...(filterQueue.trim() ? { queueName: filterQueue.trim() } : {}),
        ...(parsedIds.length > 0 ? { eventIds: parsedIds } : {}),
        limit: replayLimit,
      });
      return { ok: true as const, sql, error: "" };
    } catch (cause) {
      return {
        ok: false as const,
        sql: "",
        error: cause instanceof Error ? cause.message : "Invalid replay filter",
      };
    }
  });

  const preflightResult = $derived.by(() => {
    try {
      const baseDoc = JSON.parse(baselineJsonText) as ContractSnapshotDocument;
      const candDoc = JSON.parse(candidateJsonText) as ContractSnapshotDocument;
      return {
        ok: true as const,
        report: analyzeContractSnapshotPreflight(baseDoc, candDoc),
      };
    } catch {
      return { ok: false as const, report: null };
    }
  });

  async function runDatabaseSql(
    sql: string,
    mode: "read" | "migration" = "read",
  ): Promise<Array<Record<string, unknown>>> {
    const response = await apiClient(`/v1/projects/${projectRef}/database/query`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ sql, mode }),
    });
    const payload = (await response.json()) as {
      rows?: Array<Record<string, unknown>>;
      error?: string;
    };
    if (!response.ok) {
      throw new Error(payload.error || $t("data_plane_governance.load_failed"));
    }
    return payload.rows ?? [];
  }

  function formatTime(value: string | null): string {
    if (!value) return "—";
    const parsed = new Date(value);
    return Number.isFinite(parsed.getTime()) ? parsed.toLocaleString() : value;
  }

  function healthBadgeClass(tone: "healthy" | "warning" | "critical"): string {
    if (tone === "critical") return "bg-red-500/10 text-red-700 border-red-500/20";
    if (tone === "warning") return "bg-amber-500/10 text-amber-700 border-amber-500/20";
    return "bg-emerald-500/10 text-emerald-700 border-emerald-500/20";
  }

  function healthLabel(tone: "healthy" | "warning" | "critical"): string {
    if (tone === "critical") return $t("data_plane_governance.health_critical");
    if (tone === "warning") return $t("data_plane_governance.health_warning");
    return $t("data_plane_governance.health_healthy");
  }

  async function loadOutboxMetrics() {
    if (!projectRef) return;
    outboxLoading = true;
    outboxError = "";
    try {
      const probe = await runDatabaseSql(`
        SELECT
          to_regclass('public.supacloud_outbox_events')::text AS events_tbl,
          to_regclass('public.supacloud_outbox_deliveries')::text AS deliveries_tbl;
      `);
      const hasEvents = Boolean(probe[0]?.["events_tbl"]);
      const hasDeliveries = Boolean(probe[0]?.["deliveries_tbl"]);
      if (!hasEvents) {
        outboxRows = [];
        return;
      }

      const statsSql = hasDeliveries
        ? `
          SELECT
            e.queue_name,
            COUNT(*) FILTER (WHERE COALESCE(d.status, 'pending') = 'pending')::int AS pending_count,
            COUNT(*) FILTER (WHERE d.status = 'delivered')::int AS delivered_count,
            COUNT(*) FILTER (WHERE d.status = 'dlq')::int AS dlq_count,
            MIN(e.created_at) FILTER (WHERE COALESCE(d.status, 'pending') = 'pending')::text AS oldest_pending
          FROM public.supacloud_outbox_events e
          LEFT JOIN public.supacloud_outbox_deliveries d ON d.event_id = e.id
          GROUP BY e.queue_name
          ORDER BY e.queue_name;
        `
        : `
          SELECT
            queue_name,
            COUNT(*)::int AS pending_count,
            0::int AS delivered_count,
            0::int AS dlq_count,
            MIN(created_at)::text AS oldest_pending
          FROM public.supacloud_outbox_events
          GROUP BY queue_name
          ORDER BY queue_name;
        `;

      const rows = await runDatabaseSql(statsSql);
      outboxRows = rows.map((r): OutboxQueueStatRow => ({
        queueName: String(r["queue_name"] ?? ""),
        pendingCount: Number(r["pending_count"] ?? 0),
        deliveredCount: Number(r["delivered_count"] ?? 0),
        dlqCount: Number(r["dlq_count"] ?? 0),
        oldestPendingCreatedAt:
          typeof r["oldest_pending"] === "string" ? r["oldest_pending"] : null,
      }));
    } catch (cause) {
      outboxRows = [];
      outboxError = cause instanceof Error ? cause.message : $t("data_plane_governance.load_failed");
    } finally {
      outboxLoading = false;
    }
  }

  async function triggerOutboxDlqReplay() {
    if (!projectRef || !replayPreviewResult.ok) return;
    replaying = true;
    outboxError = "";
    outboxSuccess = "";
    try {
      const replayedRows = await runDatabaseSql(replayPreviewResult.sql, "migration");
      outboxSuccess = `${$t("data_plane_governance.replay_succeeded")} (${replayedRows.length})`;
      await loadOutboxMetrics();
    } catch (cause) {
      outboxError = cause instanceof Error ? cause.message : $t("data_plane_governance.load_failed");
    } finally {
      replaying = false;
    }
  }

  async function discoverSoftDeleteTables() {
    if (!projectRef) return;
    softLoading = true;
    softError = "";
    try {
      const rows = await runDatabaseSql(`
        SELECT table_name
        FROM information_schema.columns
        WHERE table_schema = 'public' AND column_name = 'deleted_at'
        ORDER BY table_name;
      `);
      const discovered = rows
        .map((r) => (typeof r["table_name"] === "string" ? r["table_name"] : ""))
        .filter((name) => name.length > 0);
      softDeleteTables = discovered;
      if (discovered.length > 0 && (!selectedSoftTable || !discovered.includes(selectedSoftTable))) {
        selectedSoftTable = discovered[0] ?? "";
      }
      if (selectedSoftTable) {
        await inspectSoftDeletedRows();
      } else {
        deletedRows = [];
      }
    } catch (cause) {
      softDeleteTables = [];
      softError = cause instanceof Error ? cause.message : $t("data_plane_governance.load_failed");
    } finally {
      softLoading = false;
    }
  }

  async function inspectSoftDeletedRows() {
    if (!projectRef || !selectedSoftTable) {
      deletedRows = [];
      return;
    }
    softLoading = true;
    softError = "";
    try {
      const sql = buildSoftDeleteRecycleInspectionSql({
        table: selectedSoftTable,
        limit: 50,
      });
      const rows = await runDatabaseSql(sql);
      deletedRows = rows.map((row, idx): SoftDeletedRecordRow => {
        const rawId = row["id"] ?? row["uuid"] ?? String(idx + 1);
        const rawDeleted = row["deleted_at"] ?? null;
        return {
          id: String(rawId),
          deletedAt: rawDeleted ? String(rawDeleted) : "",
          previewJson: JSON.stringify(row),
        };
      });
    } catch (cause) {
      deletedRows = [];
      softError = cause instanceof Error ? cause.message : $t("data_plane_governance.load_failed");
    } finally {
      softLoading = false;
    }
  }

  async function restoreDeletedRow(recordId: string) {
    if (!projectRef || !selectedSoftTable) return;
    restoringId = recordId;
    softError = "";
    softSuccess = "";
    try {
      const sql = buildSoftDeleteRestoreSql({
        table: selectedSoftTable,
        recordId,
      });
      await runDatabaseSql(sql, "migration");
      softSuccess = `${$t("data_plane_governance.restore_succeeded")}: ${recordId}`;
      await inspectSoftDeletedRows();
    } catch (cause) {
      softError = cause instanceof Error ? cause.message : $t("data_plane_governance.load_failed");
    } finally {
      restoringId = null;
    }
  }

  function loadSampleContractDiff() {
    baselineJsonText = JSON.stringify(SAMPLE_BASELINE_SNAPSHOT, null, 2);
    candidateJsonText = JSON.stringify(
      {
        models: [
          {
            name: "ExpenseClaim",
            table: "expense_claims",
            fields: [
              { name: "id", type: "String" },
              { name: "title", type: "String" },
              { name: "amount", type: "String" },
              { name: "note", type: "String", optional: true },
            ],
          },
        ],
        routes: [
          { method: "GET", path: "/expenses" },
          { method: "POST", path: "/expenses/submit" },
        ],
        commands: [{ name: "expense.submit", idempotency: "none" }],
      } satisfies ContractSnapshotDocument,
      null,
      2,
    );
  }

  function refreshCurrentTab() {
    if (activeTab === "outbox") {
      void loadOutboxMetrics();
    } else if (activeTab === "soft_delete") {
      void discoverSoftDeleteTables();
    }
  }

  $effect(() => {
    void projectRef;
    void loadOutboxMetrics();
    void discoverSoftDeleteTables();
  });
</script>

<svelte:head>
  <title>{$t("data_plane_governance.title")} | SupaCloud</title>
</svelte:head>

<div class="mx-auto max-w-7xl space-y-5">
  <div class="flex flex-wrap items-start justify-between gap-4">
    <div>
      <div class="mb-2 flex items-center gap-2 text-xs font-semibold uppercase tracking-wider text-primary">
        <Shield class="h-4 w-4" />
        {$t("data_plane_governance.eyebrow")}
      </div>
      <h1 class="text-2xl font-bold tracking-tight">{$t("data_plane_governance.title")}</h1>
      <p class="mt-1 max-w-3xl text-sm text-muted-foreground">{$t("data_plane_governance.subtitle")}</p>
    </div>
    {#if activeTab !== "preflight"}
      <Button variant="outline" type="button" size="sm" onclick={refreshCurrentTab}
        disabled={outboxLoading || softLoading}>
        {#if outboxLoading || softLoading}
          <Loader2 class="h-3.5 w-3.5 animate-spin" />
        {:else}
          <RefreshCw class="h-3.5 w-3.5" />
        {/if}
        {$t("data_plane_governance.refresh")}
      </Button>
    {/if}
  </div>

  <div class="flex flex-wrap gap-2 border-b pb-3">
    <button
      onclick={() => (activeTab = "outbox")}
      class="inline-flex items-center gap-2 rounded-lg px-3 py-2 text-xs font-semibold transition-colors {activeTab === 'outbox' ? 'bg-primary text-primary-foreground' : 'border bg-card hover:bg-muted'}"
    >
      <Inbox class="h-3.5 w-3.5" />
      {$t("data_plane_governance.tab_outbox")}
    </button>
    <button
      onclick={() => (activeTab = "soft_delete")}
      class="inline-flex items-center gap-2 rounded-lg px-3 py-2 text-xs font-semibold transition-colors {activeTab === 'soft_delete' ? 'bg-primary text-primary-foreground' : 'border bg-card hover:bg-muted'}"
    >
      <ArchiveRestore class="h-3.5 w-3.5" />
      {$t("data_plane_governance.tab_soft_delete")}
    </button>
    <button
      onclick={() => (activeTab = "preflight")}
      class="inline-flex items-center gap-2 rounded-lg px-3 py-2 text-xs font-semibold transition-colors {activeTab === 'preflight' ? 'bg-primary text-primary-foreground' : 'border bg-card hover:bg-muted'}"
    >
      <FileDiff class="h-3.5 w-3.5" />
      {$t("data_plane_governance.tab_preflight")}
    </button>
  </div>

  {#if activeTab === "outbox"}
    <section class="space-y-4">
      {#if outboxError}
        <div class="rounded-lg border border-red-500/20 bg-red-500/5 p-3 text-sm text-red-700">{outboxError}</div>
      {/if}
      {#if outboxSuccess}
        <div class="rounded-lg border border-emerald-500/20 bg-emerald-500/5 p-3 text-sm text-emerald-700">{outboxSuccess}</div>
      {/if}

      <div class="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
        <div class="rounded-lg border bg-card p-4">
          <div class="text-xs text-muted-foreground">{$t("data_plane_governance.pending_events")}</div>
          <div class="mt-1 font-mono text-2xl font-bold">{outboxSummary.totalPending}</div>
        </div>
        <div class="rounded-lg border bg-card p-4">
          <div class="text-xs text-muted-foreground">{$t("data_plane_governance.delivered_events")}</div>
          <div class="mt-1 font-mono text-2xl font-bold text-emerald-600">{outboxSummary.totalDelivered}</div>
        </div>
        <div class="rounded-lg border bg-card p-4">
          <div class="text-xs text-muted-foreground">{$t("data_plane_governance.dlq_events")}</div>
          <div class="mt-1 font-mono text-2xl font-bold text-red-600">{outboxSummary.totalDlq}</div>
        </div>
        <div class="rounded-lg border bg-card p-4">
          <div class="flex items-center justify-between gap-2">
            <span class="text-xs text-muted-foreground">{$t("data_plane_governance.max_lag_seconds")}</span>
            <span class="rounded border px-1.5 py-0.5 text-[10px] font-semibold {healthBadgeClass(outboxSummary.healthTone)}">
              {healthLabel(outboxSummary.healthTone)}
            </span>
          </div>
          <div class="mt-1 font-mono text-2xl font-bold">{outboxSummary.maxOldestLagSeconds}</div>
        </div>
      </div>

      <div class="overflow-hidden rounded-lg border bg-card">
        <div class="border-b px-4 py-3 text-sm font-semibold">{$t("data_plane_governance.outbox_title")}</div>
        {#if outboxLoading && outboxSummary.queues.length === 0}
          <div class="flex justify-center py-10"><Loader2 class="h-5 w-5 animate-spin text-muted-foreground" /></div>
        {:else if outboxSummary.queues.length === 0}
          <p class="px-4 py-10 text-center text-xs text-muted-foreground">{$t("data_plane_governance.no_outbox_tables")}</p>
        {:else}
          <div class="overflow-x-auto">
            <Table.Root class="w-full text-left text-xs">
              <Table.Header class="border-b bg-muted/30 text-muted-foreground">
                <Table.Row>
                  <Table.Head class="px-4 py-2.5 font-semibold">{$t("data_plane_governance.queue_name")}</Table.Head>
                  <Table.Head class="px-3 py-2.5 font-semibold">{$t("data_plane_governance.pending_events")}</Table.Head>
                  <Table.Head class="px-3 py-2.5 font-semibold">{$t("data_plane_governance.delivered_events")}</Table.Head>
                  <Table.Head class="px-3 py-2.5 font-semibold">{$t("data_plane_governance.dlq_events")}</Table.Head>
                  <Table.Head class="px-3 py-2.5 font-semibold">{$t("data_plane_governance.oldest_pending")}</Table.Head>
                </Table.Row>
              </Table.Header>
              <Table.Body class="divide-y divide-border/40">
                {#each outboxSummary.queues as q (q.queueName)}
                  <Table.Row class="hover:bg-muted/20">
                    <Table.Cell class="px-4 py-2.5 font-mono font-medium">{q.queueName}</Table.Cell>
                    <Table.Cell class="px-3 py-2.5 font-mono">{q.pendingCount}</Table.Cell>
                    <Table.Cell class="px-3 py-2.5 font-mono text-emerald-700">{q.deliveredCount}</Table.Cell>
                    <Table.Cell class="px-3 py-2.5 font-mono {q.dlqCount > 0 ? 'font-bold text-red-700' : ''}">{q.dlqCount}</Table.Cell>
                    <Table.Cell class="px-3 py-2.5 font-mono text-muted-foreground">{formatTime(q.oldestPendingCreatedAt)}</Table.Cell>
                  </Table.Row>
                {/each}
              </Table.Body>
            </Table.Root>
          </div>
        {/if}
      </div>

      <div class="space-y-3 rounded-lg border bg-card p-4">
        <div class="grid gap-3 md:grid-cols-3">
          <Input
            type="text"
            bind:value={filterQueue}
            placeholder={$t("data_plane_governance.filter_queue_placeholder")}
            class="font-mono text-xs" />
          <Input
            type="text"
            bind:value={filterEventIdsRaw}
            placeholder={$t("data_plane_governance.filter_ids_placeholder")}
            class="font-mono text-xs" />
          <div class="flex items-center gap-2">
            <label for="replay-limit" class="whitespace-nowrap text-xs text-muted-foreground">
              {$t("data_plane_governance.replay_limit_label")}
            </label>
            <input
              id="replay-limit"
              type="number"
              min="1"
              max="1000"
              bind:value={replayLimit}
              class="w-24 rounded-md border bg-background px-2.5 py-2 font-mono text-xs"
            />
            <button
              onclick={triggerOutboxDlqReplay}
              disabled={replaying || !replayPreviewResult.ok}
              class="inline-flex flex-1 items-center justify-center gap-1.5 rounded-lg bg-primary px-3 py-2 text-xs font-semibold text-white hover:bg-primary/90 disabled:opacity-50"
            >
              {#if replaying}<Loader2 class="h-3.5 w-3.5 animate-spin" />{:else}<Play class="h-3.5 w-3.5" />{/if}
              {$t("data_plane_governance.replay_dlq")}
            </button>
          </div>
        </div>

        {#if !replayPreviewResult.ok}
          <div class="rounded border border-red-500/20 bg-red-500/5 px-3 py-2 text-xs text-red-700">
            {replayPreviewResult.error}
          </div>
        {:else}
          <div>
            <div class="mb-1 text-[11px] font-semibold text-muted-foreground">
              {$t("data_plane_governance.replay_sql_preview")}
            </div>
            <pre class="overflow-x-auto rounded-md border bg-muted/30 p-3 font-mono text-[11px] leading-relaxed">{replayPreviewResult.sql}</pre>
          </div>
        {/if}
      </div>
    </section>
  {:else if activeTab === "soft_delete"}
    <section class="space-y-4">
      {#if softError}
        <div class="rounded-lg border border-red-500/20 bg-red-500/5 p-3 text-sm text-red-700">{softError}</div>
      {/if}
      {#if softSuccess}
        <div class="rounded-lg border border-emerald-500/20 bg-emerald-500/5 p-3 text-sm text-emerald-700">{softSuccess}</div>
      {/if}

      <div class="flex flex-wrap items-center justify-between gap-3 rounded-lg border bg-card p-4">
        <div class="flex items-center gap-3">
          <label for="soft-table-select" class="text-xs font-semibold">
            {$t("data_plane_governance.select_table_label")}
          </label>
          {#if softDeleteTables.length > 0}
            <NativeCustomizableSelect
              id="soft-table-select"
              bind:value={selectedSoftTable}
              onchange={() => void inspectSoftDeletedRows()}
              options={softDeleteTables.map((tbl) => ({ value: tbl, label: tbl }))}
              class="font-mono text-xs"
            />
          {:else}
            <span class="text-xs text-muted-foreground">{$t("data_plane_governance.no_soft_delete_tables")}</span>
          {/if}
        </div>
        <Button variant="outline" type="button" size="sm" onclick={inspectSoftDeletedRows}
          disabled={softLoading || !selectedSoftTable}>
          {#if softLoading}<Loader2 class="h-3.5 w-3.5 animate-spin" />{:else}<RefreshCw class="h-3.5 w-3.5" />{/if}
          {$t("data_plane_governance.inspect_recycle")}
        </Button>
      </div>

      <div class="overflow-hidden rounded-lg border bg-card">
        <div class="border-b px-4 py-3 text-sm font-semibold">{$t("data_plane_governance.soft_delete_title")}</div>
        {#if softLoading && deletedRows.length === 0}
          <div class="flex justify-center py-10"><Loader2 class="h-5 w-5 animate-spin text-muted-foreground" /></div>
        {:else if deletedRows.length === 0}
          <p class="px-4 py-10 text-center text-xs text-muted-foreground">{$t("data_plane_governance.no_deleted_rows")}</p>
        {:else}
          <div class="overflow-x-auto">
            <Table.Root class="w-full text-left text-xs">
              <Table.Header class="border-b bg-muted/30 text-muted-foreground">
                <Table.Row>
                  <Table.Head class="px-4 py-2.5 font-semibold">{$t("data_plane_governance.record_id")}</Table.Head>
                  <Table.Head class="px-3 py-2.5 font-semibold">{$t("data_plane_governance.deleted_at")}</Table.Head>
                  <Table.Head class="px-3 py-2.5 font-semibold">{$t("data_plane_governance.row_preview")}</Table.Head>
                  <Table.Head class="px-4 py-2.5 text-right font-semibold">{$t("data_plane_governance.actions")}</Table.Head>
                </Table.Row>
              </Table.Header>
              <Table.Body class="divide-y divide-border/40">
                {#each deletedRows as row (row.id)}
                  <Table.Row class="hover:bg-muted/20">
                    <Table.Cell class="whitespace-nowrap px-4 py-2.5 font-mono font-medium">{row.id}</Table.Cell>
                    <Table.Cell class="whitespace-nowrap px-3 py-2.5 font-mono text-muted-foreground">{formatTime(row.deletedAt)}</Table.Cell>
                    <Table.Cell class="max-w-md truncate px-3 py-2.5 font-mono text-[11px] text-muted-foreground" title={row.previewJson}>
                      {row.previewJson}
                    </Table.Cell>
                    <Table.Cell class="px-4 py-2.5 text-right">
                      <button
                        onclick={() => restoreDeletedRow(row.id)}
                        disabled={restoringId === row.id}
                        class="inline-flex items-center gap-1 rounded-md bg-primary px-2.5 py-1 text-[11px] font-semibold text-white hover:bg-primary/90 disabled:opacity-50"
                      >
                        {#if restoringId === row.id}
                          <Loader2 class="h-3 w-3 animate-spin" />
                        {:else}
                          <ArchiveRestore class="h-3 w-3" />
                        {/if}
                        {$t("data_plane_governance.restore_row")}
                      </button>
                    </Table.Cell>
                  </Table.Row>
                {/each}
              </Table.Body>
            </Table.Root>
          </div>
        {/if}
      </div>
    </section>
  {:else}
    <section class="space-y-4">
      <div class="flex flex-wrap items-center justify-between gap-3 rounded-lg border bg-card px-4 py-3">
        <div class="text-sm font-semibold">{$t("data_plane_governance.contract_preflight_title")}</div>
        <Button variant="outline" type="button" size="sm" onclick={loadSampleContractDiff}>
          <FileDiff class="h-3.5 w-3.5" />
          {$t("data_plane_governance.load_sample_snapshots")}
        </Button>
      </div>

      <div class="grid gap-4 lg:grid-cols-2">
        <div class="space-y-1.5">
          <label for="baseline-json" class="text-xs font-semibold text-muted-foreground">
            {$t("data_plane_governance.baseline_snapshot_label")}
          </label>
          <Textarea
            id="baseline-json"
            rows={12}
            bind:value={baselineJsonText}
            class="w-full rounded-lg border bg-card p-3 font-mono text-xs leading-relaxed"
           />
        </div>
        <div class="space-y-1.5">
          <label for="candidate-json" class="text-xs font-semibold text-muted-foreground">
            {$t("data_plane_governance.candidate_snapshot_label")}
          </label>
          <Textarea
            id="candidate-json"
            rows={12}
            bind:value={candidateJsonText}
            class="w-full rounded-lg border bg-card p-3 font-mono text-xs leading-relaxed"
           />
        </div>
      </div>

      {#if !preflightResult.ok || !preflightResult.report}
        <div class="rounded-lg border border-red-500/20 bg-red-500/5 p-3 text-sm text-red-700">
          {$t("data_plane_governance.invalid_snapshot_json")}
        </div>
      {:else}
        <div class="flex flex-wrap items-center justify-between gap-3 rounded-lg border bg-card p-4">
          <div class="flex items-center gap-2.5">
            {#if preflightResult.report.safeToPromote}
              <CheckCircle2 class="h-5 w-5 text-emerald-600" />
              <span class="text-sm font-semibold text-emerald-700">{$t("data_plane_governance.verdict_safe")}</span>
            {:else}
              <AlertTriangle class="h-5 w-5 text-red-600" />
              <span class="text-sm font-semibold text-red-700">{$t("data_plane_governance.verdict_blocked")}</span>
            {/if}
          </div>
          <div class="flex items-center gap-3 text-xs font-semibold">
            <span class="rounded bg-red-500/10 px-2 py-1 font-mono text-red-700">
              {$t("data_plane_governance.breaking_changes_count")}: {preflightResult.report.breakingCount}
            </span>
            <span class="rounded bg-emerald-500/10 px-2 py-1 font-mono text-emerald-700">
              {$t("data_plane_governance.additive_changes_count")}: {preflightResult.report.additiveCount}
            </span>
          </div>
        </div>

        <div class="overflow-hidden rounded-lg border bg-card">
          {#if preflightResult.report.findings.length === 0}
            <p class="px-4 py-8 text-center text-xs text-muted-foreground">{$t("data_plane_governance.no_contract_changes")}</p>
          {:else}
            <div class="overflow-x-auto">
              <Table.Root class="w-full text-left text-xs">
                <Table.Header class="border-b bg-muted/30 text-muted-foreground">
                  <Table.Row>
                    <Table.Head class="px-4 py-2.5 font-semibold">{$t("data_plane_governance.severity")}</Table.Head>
                    <Table.Head class="px-3 py-2.5 font-semibold">{$t("data_plane_governance.category")}</Table.Head>
                    <Table.Head class="px-3 py-2.5 font-semibold">{$t("data_plane_governance.subject")}</Table.Head>
                    <Table.Head class="px-4 py-2.5 font-semibold">{$t("data_plane_governance.summary")}</Table.Head>
                  </Table.Row>
                </Table.Header>
                <Table.Body class="divide-y divide-border/40">
                  {#each preflightResult.report.findings as finding (`${finding.category}:${finding.subject}:${finding.summaryKey}`)}
                    <Table.Row class="hover:bg-muted/20">
                      <Table.Cell class="px-4 py-2.5">
                        <span class="rounded px-1.5 py-0.5 text-[10px] font-semibold uppercase {finding.severity === 'breaking' ? 'bg-red-500/10 text-red-700' : 'bg-emerald-500/10 text-emerald-700'}">
                          {finding.severity}
                        </span>
                      </Table.Cell>
                      <Table.Cell class="px-3 py-2.5 font-mono">{finding.category}</Table.Cell>
                      <Table.Cell class="px-3 py-2.5 font-mono font-medium">{finding.subject}</Table.Cell>
                      <Table.Cell class="px-4 py-2.5">{$t(finding.summaryKey)}</Table.Cell>
                    </Table.Row>
                  {/each}
                </Table.Body>
              </Table.Root>
            </div>
          {/if}
        </div>
      {/if}
    </section>
  {/if}
</div>

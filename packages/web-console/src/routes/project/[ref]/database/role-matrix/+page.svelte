<script lang="ts">
  import Button from "@svadmin/ui/components/ui/button/button.svelte";
  import Input from "@svadmin/ui/components/ui/input/input.svelte";
  import * as Table from "@svadmin/ui/components/ui/table/index.js";
  import { page } from "$app/state";
  import { untrack } from "svelte";
  import { t } from "svelte-i18n";
  import { AlertTriangle, Loader2, RefreshCw, ShieldCheck } from "lucide-svelte";
  import { apiClient } from "$lib/api";

  type Operation = "select" | "insert" | "update" | "delete";
  interface Cell {
    table: string;
    role: string;
    operation: Operation;
    rlsEnabled: boolean;
    policy: boolean;
    granted: boolean;
    publicGrant: boolean;
    bypassRls: boolean;
    effective: boolean;
  }
  interface Issue {
    severity: "error" | "warn";
    code: string;
    table: string;
    role?: string;
    operation?: Operation;
    message: string;
  }
  interface PolicyDetail {
    name: string;
    command: string;
    permissive: boolean;
    roles: string[];
    usingExpr: string | null;
    checkExpr: string | null;
  }
  interface Report {
    schema: string;
    roles: string[];
    rows: Cell[];
    issues: Issue[];
    tablePolicies?: Record<string, PolicyDetail[]>;
    ok: boolean;
    total: number;
    limit: number;
    offset: number;
    hasMore: boolean;
  }

  const operations: Operation[] = ["select", "insert", "update", "delete"];
  const projectRef = $derived(page.params.ref);
  const pageSize = 50;
  let schema = $state("public");
  let roles = $state("anon,authenticated,service_role");
  let tables = $state("");
  let tableSearch = $state("");
  let anomaliesOnly = $state(false);
  let selectedPolicyTable = $state<string | null>(null);
  let offset = $state(0);
  let report = $state<Report | null>(null);
  let loading = $state(false);
  let error = $state("");

  const selectedPolicies = $derived.by(() => {
    if (!report?.tablePolicies || !selectedPolicyTable) return [];
    return report.tablePolicies[selectedPolicyTable] ?? [];
  });

  const tableSummaries = $derived.by(() => {
    if (!report) return [];
    const q = tableSearch.trim().toLowerCase();
    const issueTables = new Set(report.issues.map((issue) => issue.table));
    const orderedTables: string[] = [];
    for (const row of report.rows) {
      if (!orderedTables.includes(row.table)) orderedTables.push(row.table);
    }
    return orderedTables.filter((table) => {
      if (anomaliesOnly && !issueTables.has(table)) return false;
      if (!q) return true;
      return table.toLowerCase().includes(q);
    });
  });

  const effectiveCellCount = $derived(
    report ? report.rows.filter((row) => row.effective).length : 0,
  );

  function visibleTableCount(): number {
    return new Set(report?.rows.map((row) => row.table) ?? []).size;
  }

  function cell(row: Cell): string {
    if (row.effective) return row.bypassRls ? $t("RoleMatrix.bypass") : $t("RoleMatrix.effective");
    if (row.granted) return $t("RoleMatrix.grant_only");
    if (row.policy) return $t("RoleMatrix.policy_only");
    return "—";
  }

  function cellClass(row: Cell): string {
    if (row.effective) return "text-emerald-600 font-semibold";
    if (row.granted || row.policy) return "text-amber-600";
    return "text-muted-foreground/50";
  }

  async function load() {
    if (!projectRef) return;
    loading = true;
    error = "";
    try {
      const params = new URLSearchParams({
        schema: schema.trim() || "public",
        roles: roles.trim(),
        limit: String(pageSize),
        offset: String(offset),
      });
      if (tables.trim()) params.set("tables", tables.trim());
      const response = await apiClient(`/v1/projects/${projectRef}/database/role-matrix?${params.toString()}`);
      const payload = await response.json() as Report & { message?: string };
      if (!response.ok) throw new Error(payload.message || $t("RoleMatrix.load_failed"));
      report = payload;
    } catch (cause) {
      report = null;
      error = cause instanceof Error ? cause.message : $t("RoleMatrix.load_failed");
    } finally {
      loading = false;
    }
  }

  function resetAndLoad() {
    offset = 0;
    void load();
  }

  $effect(() => {
    void projectRef;
    untrack(() => { void load(); });
  });
</script>

<svelte:head>
  <title>{$t("RoleMatrix.title")} | SupaCloud</title>
</svelte:head>

<div class="h-full space-y-5">
  <div class="flex flex-wrap items-start justify-between gap-4">
    <div>
      <div class="mb-2 flex items-center gap-2 text-xs font-semibold uppercase tracking-wider text-primary">
        <ShieldCheck class="h-4 w-4" />
        {$t("RoleMatrix.eyebrow")}
      </div>
      <h1 class="text-2xl font-bold tracking-tight">{$t("RoleMatrix.title")}</h1>
      <p class="mt-1 max-w-2xl text-sm text-muted-foreground">{$t("RoleMatrix.subtitle")}</p>
    </div>
    <Button variant="outline" type="button" size="sm" onclick={resetAndLoad} disabled={loading}>
      {#if loading}<Loader2 class="h-3.5 w-3.5 animate-spin" />{:else}<RefreshCw class="h-3.5 w-3.5" />{/if}
      {$t("RoleMatrix.refresh")}
    </Button>
  </div>

  <div class="grid gap-3 rounded-lg border bg-card p-4 sm:grid-cols-3">
    <label class="block text-xs">
      <span class="mb-1.5 block font-medium text-muted-foreground">{$t("RoleMatrix.schema")}</span>
      <Input bind:value={schema} class="w-full font-mono text-xs" />
    </label>
    <label class="block text-xs">
      <span class="mb-1.5 block font-medium text-muted-foreground">{$t("RoleMatrix.roles")}</span>
      <Input bind:value={roles} class="w-full font-mono text-xs" />
    </label>
    <label class="block text-xs">
      <span class="mb-1.5 block font-medium text-muted-foreground">{$t("RoleMatrix.tables")}</span>
      <Input bind:value={tables} placeholder={$t("RoleMatrix.tables_hint")}
        class="w-full font-mono text-xs" />
    </label>
  </div>

  {#if error}
    <div class="rounded-lg border border-red-500/20 bg-red-500/5 p-3 text-sm text-red-700">{error}</div>
  {:else if loading && !report}
    <div class="flex items-center justify-center py-20 text-muted-foreground"><Loader2 class="h-6 w-6 animate-spin" /></div>
  {:else if report}
    <div class="grid grid-cols-3 gap-3">
      <div class="rounded-lg border bg-card p-3">
        <div class="text-xs text-muted-foreground">{$t("RoleMatrix.kpi_tables")}</div>
        <div class="mt-1 text-lg font-semibold tabular-nums">{visibleTableCount()}</div>
      </div>
      <div class="rounded-lg border bg-card p-3">
        <div class="text-xs text-muted-foreground">{$t("RoleMatrix.kpi_effective")}</div>
        <div class="mt-1 text-lg font-semibold tabular-nums text-emerald-600">{effectiveCellCount}</div>
      </div>
      <div class="rounded-lg border bg-card p-3">
        <div class="text-xs text-muted-foreground">{$t("RoleMatrix.kpi_issues")}</div>
        <div class="mt-1 text-lg font-semibold tabular-nums {report.issues.length > 0 ? 'text-amber-600' : 'text-foreground'}">{report.issues.length}</div>
      </div>
    </div>

    <div class="flex flex-wrap items-center justify-between gap-3">
      <Input
        type="search"
        bind:value={tableSearch}
        placeholder={$t("RoleMatrix.filter_table_placeholder")}
        class="w-full max-w-xs text-xs" />
      <label class="inline-flex cursor-pointer items-center gap-2 text-xs text-muted-foreground">
        <input type="checkbox" bind:checked={anomaliesOnly} class="rounded border" />
        {$t("RoleMatrix.anomalies_only")}
      </label>
    </div>

    <div class="overflow-hidden rounded-lg border bg-card">
      <div class="overflow-x-auto">
        <Table.Root class="w-full min-w-[52rem] text-left text-xs">
          <Table.Header class="border-b bg-muted/30 text-muted-foreground">
            <Table.Row>
              <Table.Head class="px-4 py-2.5 font-semibold">{$t("RoleMatrix.table")}</Table.Head>
              <Table.Head class="px-4 py-2.5 font-semibold">{$t("RoleMatrix.role")}</Table.Head>
              {#each operations as operation (operation)}
                <Table.Head class="px-3 py-2.5 text-center font-semibold uppercase">{operation}</Table.Head>
              {/each}
              <Table.Head class="px-3 py-2.5 text-right font-semibold">{$t("RoleMatrix.quick_inspect")}</Table.Head>
            </Table.Row>
          </Table.Header>
          <Table.Body class="divide-y divide-border/40">
            {#each report.roles as role (role)}
              {#each report.rows.filter((row) => row.role === role && row.operation === "select" && tableSummaries.includes(row.table)) as row (row.table)}
                <Table.Row class="hover:bg-muted/20">
                  <Table.Cell class="px-4 py-2.5 font-mono">{row.table}</Table.Cell>
                  <Table.Cell class="px-4 py-2.5 font-mono">{row.role}</Table.Cell>
                  {#each operations as operation (operation)}
                    {let current = $derived(report.rows.find((candidate) => candidate.table === row.table && candidate.role === role && candidate.operation === operation))}
                    <Table.Cell class="px-3 py-2.5 text-center {current ? cellClass(current) : ''}">{current ? cell(current) : "—"}</Table.Cell>
                  {/each}
                  <Table.Cell class="px-3 py-2.5 text-right">
                    <div class="inline-flex items-center gap-2">
                      <button
                        type="button"
                        onclick={() => { selectedPolicyTable = selectedPolicyTable === row.table ? null : row.table; }}
                        class="rounded border px-2 py-0.5 text-[11px] font-medium transition-colors {selectedPolicyTable === row.table ? 'border-primary bg-primary/10 text-primary' : 'hover:bg-muted'}"
                      >
                        {$t("RoleMatrix.inspect_policies", { values: { count: (report.tablePolicies?.[row.table] ?? []).length } })}
                      </button>
                      <a href={`/project/${projectRef}/database/rls-tester`} class="text-primary hover:underline">{$t("RoleMatrix.link_rls")}</a>
                      <a href={`/project/${projectRef}/graphql`} class="text-primary hover:underline">{$t("RoleMatrix.link_graphql")}</a>
                      <a href={`/project/${projectRef}/database/column-privileges`} class="text-primary hover:underline">{$t("RoleMatrix.link_columns")}</a>
                      <a href={`/project/${projectRef}/tables/${encodeURIComponent(report.schema)}/${encodeURIComponent(row.table.includes(".") ? row.table.split(".")[1]! : row.table)}`} class="text-primary hover:underline">{$t("RoleMatrix.link_table")}</a>
                    </div>
                  </Table.Cell>
                </Table.Row>
              {/each}
            {/each}
          </Table.Body>
        </Table.Root>
      </div>
    </div>

    <div class="flex flex-wrap items-center justify-between gap-3 text-[11px] text-muted-foreground">
      <div class="flex flex-wrap items-center gap-3">
        <span><strong class="text-emerald-600">{$t("RoleMatrix.effective")}</strong> = {$t("RoleMatrix.effective_hint")}</span>
        <span><strong class="text-amber-600">{$t("RoleMatrix.grant_only")}</strong> = {$t("RoleMatrix.grant_hint")}</span>
        <span><strong class="text-amber-600">{$t("RoleMatrix.policy_only")}</strong> = {$t("RoleMatrix.policy_hint")}</span>
      </div>
      <div class="flex items-center gap-2">
        <span>{report.total === 0 ? 0 : report.offset + 1}-{report.offset + visibleTableCount()} / {report.total}</span>
        <button onclick={() => { offset = Math.max(0, offset - pageSize); void load(); }} disabled={loading || offset === 0}
          class="rounded-md border bg-background px-2 py-1 font-semibold hover:bg-muted disabled:opacity-40">
          {$t("RoleMatrix.prev")}
        </button>
        <button onclick={() => { offset += pageSize; void load(); }} disabled={loading || !report.hasMore}
          class="rounded-md border bg-background px-2 py-1 font-semibold hover:bg-muted disabled:opacity-40">
          {$t("RoleMatrix.next")}
        </button>
      </div>
    </div>
    {#if selectedPolicyTable}
      <section class="rounded-lg border bg-card">
        <div class="flex flex-wrap items-center justify-between gap-2 border-b px-4 py-3">
          <div class="text-sm font-semibold">
            {$t("RoleMatrix.policy_drawer_title", { values: { table: selectedPolicyTable } })}
          </div>
          <button
            type="button"
            onclick={() => { selectedPolicyTable = null; }}
            class="rounded border px-2 py-1 text-xs hover:bg-muted"
          >
            {$t("Common.close")}
          </button>
        </div>
        {#if selectedPolicies.length === 0}
          <p class="px-4 py-4 text-xs text-muted-foreground">{$t("RoleMatrix.no_table_policies")}</p>
        {:else}
          <div class="divide-y">
            {#each selectedPolicies as policy (policy.name + policy.command)}
              <div class="space-y-2 px-4 py-3 text-xs">
                <div class="flex flex-wrap items-center gap-2">
                  <span class="font-mono font-semibold text-foreground">{policy.name}</span>
                  <span class="rounded bg-muted px-1.5 py-0.5 font-mono text-[10px] uppercase">{policy.command}</span>
                  <span class="rounded px-1.5 py-0.5 font-mono text-[10px] {policy.permissive ? 'bg-emerald-500/10 text-emerald-700' : 'bg-amber-500/10 text-amber-700'}">
                    {policy.permissive ? "PERMISSIVE" : "RESTRICTIVE"}
                  </span>
                  <span class="font-mono text-[11px] text-muted-foreground">TO {policy.roles.join(", ") || "PUBLIC"}</span>
                </div>
                {#if policy.usingExpr}
                  <div class="rounded bg-zinc-950 px-3 py-2 font-mono text-[11px] text-zinc-100">
                    <span class="mr-2 text-zinc-400">USING</span>{policy.usingExpr}
                  </div>
                {/if}
                {#if policy.checkExpr}
                  <div class="rounded bg-zinc-950 px-3 py-2 font-mono text-[11px] text-zinc-100">
                    <span class="mr-2 text-zinc-400">WITH CHECK</span>{policy.checkExpr}
                  </div>
                {/if}
              </div>
            {/each}
          </div>
        {/if}
      </section>
    {/if}

    {#if report.issues.length > 0}
      <section class="rounded-lg border bg-card">
        <div class="flex items-center gap-2 border-b px-4 py-3 text-sm font-semibold">
          <AlertTriangle class="h-4 w-4 text-amber-500" />
          {$t("RoleMatrix.issues")} ({report.issues.length})
        </div>
        <ul class="divide-y text-xs">
          {#each report.issues as issue}
            <li class="flex flex-wrap items-start gap-2 px-4 py-2.5">
              <span class="rounded px-1.5 py-0.5 font-mono text-[10px] {issue.severity === 'error' ? 'bg-red-500/10 text-red-700' : 'bg-amber-500/10 text-amber-700'}">{issue.code}</span>
              <span class="font-mono text-muted-foreground">{issue.table}{issue.role ? ` / ${issue.role}` : ""}{issue.operation ? ` / ${issue.operation}` : ""}</span>
              <span class="flex-1">{issue.message}</span>
            </li>
          {/each}
        </ul>
      </section>
    {/if}
  {/if}
</div>

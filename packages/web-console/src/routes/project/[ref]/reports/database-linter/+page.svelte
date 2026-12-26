<script lang="ts">
  import DataPanel from "@svadmin/ui/components/content/DataPanel.svelte";
  import DataState from "@svadmin/ui/components/content/DataState.svelte";
  import FeedbackNotice from "@svadmin/ui/components/content/FeedbackNotice.svelte";
  import FilterToolbar from "@svadmin/ui/components/content/FilterToolbar.svelte";
  import MetricBlock from "@svadmin/ui/components/content/MetricBlock.svelte";
  import StatusBadge from "@svadmin/ui/components/content/StatusBadge.svelte";
  import { apiClient } from "$lib/api";
  import { page } from "$app/state";
  import { t } from "svelte-i18n";
  import { AlertTriangle, Info, ShieldAlert } from "lucide-svelte";
  import { createQuery } from "@tanstack/svelte-query";

  interface LintIssue {
    type: "no_primary_key" | "no_rls" | "no_index_on_fk" | "security_definer_no_search_path" | string;
    severity: "danger" | "warning" | "info";
    category: "security" | "performance" | "integrity";
    schema_name: string;
    object_name: string;
    detail: string;
    recommendation: string;
    fix_sql: string;
    column_name?: string | null;
    column_names?: string[];
    identity_args?: string | null;
  }

  const projectRef = $derived(page.params.ref);
  let lintFilter = $state("");

  const lintQuery = createQuery(() => ({
    queryKey: ["database-lint", projectRef],
    queryFn: async () => {
      const res = await apiClient(`/v1/projects/${projectRef}/database/linter`, {
        method: "GET",
      });
      const data = await res.json();
      if (!res.ok || data.error) throw new Error(data.message || data.error || "Database linter query failed");
      return (data.issues || []) as LintIssue[];
    },
  }));

  const issues = $derived(lintQuery.data || []);
  const isLoading = $derived(lintQuery.isPending);
  const error = $derived(lintQuery.error ? (lintQuery.error instanceof Error ? lintQuery.error.message : String(lintQuery.error)) : null);

  const dangerCount = $derived(issues.filter((item) => item.severity === "danger").length);
  const warningCount = $derived(issues.filter((item) => item.severity === "warning").length);
  const infoCount = $derived(issues.filter((item) => item.severity === "info").length);

  const filteredIssues = $derived.by(() => {
    const q = lintFilter.trim().toLowerCase();
    if (!q) return issues;
    return issues.filter(
      (item) =>
        item.schema_name.toLowerCase().includes(q) ||
        item.object_name.toLowerCase().includes(q) ||
        item.type.toLowerCase().includes(q) ||
        item.detail.toLowerCase().includes(q) ||
        getTypeLabel(item.type).toLowerCase().includes(q),
    );
  });

  function severityTone(severity: string): "danger" | "warning" | "info" {
    if (severity === "danger") return "danger";
    if (severity === "warning") return "warning";
    return "info";
  }

  function getTypeLabel(type: string): string {
    const key = `DatabaseLinter.${type}`;
    const translated = $t(key);
    return translated !== key ? translated : type;
  }

  function getTypeDesc(type: string): string {
    const key = `DatabaseLinter.${type}_desc`;
    const translated = $t(key);
    return translated !== key ? translated : "";
  }

  function getSeverityLabel(severity: string): string {
    if (severity === "danger") return $t("DatabaseLinter.severity_danger");
    if (severity === "warning") return $t("DatabaseLinter.severity_warning");
    return $t("DatabaseLinter.severity_info");
  }
</script>

<div class="flex h-full flex-col space-y-4">
  <div>
    <h1 class="text-2xl font-bold">{$t("DatabaseLinter.title")}</h1>
    <p class="mt-1 text-sm text-muted-foreground">{$t("DatabaseLinter.subtitle")}</p>
  </div>

  {#if isLoading}
    <DataState state="loading" title={$t("DatabaseLinter.loading")} class="flex-1" />
  {:else if error}
    <FeedbackNotice tone="danger" message={error} />
  {:else}
    <div class="grid grid-cols-2 gap-3 md:grid-cols-4">
      <MetricBlock label={$t("DatabaseLinter.issues_found")} value={issues.length} />
      <MetricBlock
        label={$t("DatabaseLinter.severity_danger")}
        value={dangerCount}
        trendTone={dangerCount > 0 ? "negative" : "neutral"}
      />
      <MetricBlock
        label={$t("DatabaseLinter.severity_warning")}
        value={warningCount}
        trendTone={warningCount > 0 ? "warning" : "neutral"}
      />
      <MetricBlock label={$t("DatabaseLinter.severity_info")} value={infoCount} />
    </div>

    <DataPanel title={$t("DatabaseLinter.title")} padding="none" class="flex-1">
      <div class="border-b p-3">
        <FilterToolbar bind:query={lintFilter} placeholder={$t("DatabaseLinter.table")} />
      </div>

      {#if filteredIssues.length === 0}
        <DataState
          state={lintFilter.trim() ? "filtered-empty" : "empty"}
          title={$t("DatabaseLinter.no_issues")}
          class="m-4"
        />
      {:else}
        <div class="divide-y divide-border/30">
          {#each filteredIssues as issue (`${issue.type}-${issue.schema_name}-${issue.object_name}-${issue.column_name || issue.column_names?.join(",") || issue.identity_args || ""}`)}
            <div class="space-y-3 p-4 transition-colors hover:bg-muted/10">
              <div class="flex items-start justify-between gap-4">
                <div class="flex flex-1 items-start gap-3">
                  <div class="mt-0.5 text-muted-foreground">
                    {#if issue.severity === "danger"}
                      <ShieldAlert size={18} class="text-destructive" />
                    {:else if issue.severity === "warning"}
                      <AlertTriangle size={18} class="text-primary" />
                    {:else}
                      <Info size={18} />
                    {/if}
                  </div>
                  <div class="min-w-0 flex-1">
                    <div class="mb-1 flex flex-wrap items-center gap-2">
                      <span class="text-sm font-semibold">{getTypeLabel(issue.type)}</span>
                      <StatusBadge status={severityTone(issue.severity)} label={getSeverityLabel(issue.severity)} />
                    </div>
                    <p class="mb-2 text-xs text-muted-foreground">{getTypeDesc(issue.type) || issue.detail}</p>
                    <div class="flex items-center gap-2 text-xs">
                      <span class="font-medium">{$t("DatabaseLinter.table")}:</span>
                      <code class="rounded bg-muted/50 px-1.5 py-0.5 font-mono text-[11px]">
                        {issue.schema_name}.{issue.object_name}{issue.identity_args ? `(${issue.identity_args})` : ""}
                      </code>
                    </div>
                  </div>
                </div>
              </div>
              {#if issue.fix_sql}
                <div class="border-t border-border/30 pt-3">
                  <p class="mb-1.5 text-[10px] font-bold uppercase tracking-wider text-muted-foreground">
                    {$t("DatabaseLinter.fix_hint")}
                  </p>
                  <code class="block overflow-x-auto whitespace-pre rounded bg-muted/40 p-2 font-mono text-[11px]">
                    {issue.fix_sql}
                  </code>
                </div>
              {/if}
            </div>
          {/each}
        </div>
      {/if}
    </DataPanel>
  {/if}
</div>

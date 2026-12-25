<script lang="ts">
  import * as Table from "@svadmin/ui/components/ui/table/index.js";
  import { apiClient } from "$lib/api";

  import { page } from "$app/state";
  import { t } from "svelte-i18n";
  import { Check, ChevronDown, ChevronRight, Copy, GitCommitVertical } from "lucide-svelte";
  import { createQuery } from "@tanstack/svelte-query";
  import PagePattern from "@svadmin/ui/components/PagePattern.svelte";
  import FilterToolbar from "@svadmin/ui/components/content/FilterToolbar.svelte";
  import DataState from "@svadmin/ui/components/content/DataState.svelte";

  interface Migration {
    version: string;
    name: string | null;
    statements: string[];
    statement_count: number;
    checksum: string;
    applied_at: string | null;
  }

  const projectRef = $derived(page.params.ref);

  const migrationsQuery = createQuery(() => ({
    queryKey: ["database_migrations", projectRef],
    queryFn: async () => {
      const res = await apiClient(`/v1/projects/${projectRef}/database/migrations`);
      const data = await res.json();
      if (!res.ok) throw new Error(data.message || data.error || $t("Migrations.load_failed"));
      return (Array.isArray(data) ? data : []).map((row: Record<string, unknown>): Migration => {
        const statements = Array.isArray(row.statements)
          ? row.statements.filter((statement): statement is string => typeof statement === "string")
          : [];
        const statementCount = typeof row.statement_count === "number" && Number.isFinite(row.statement_count)
          ? row.statement_count
          : statements.length;

        return {
          version: String(row.version || ""),
          name: typeof row.name === "string" ? row.name : null,
          statements,
          statement_count: statementCount,
          checksum: typeof row.checksum === "string" ? row.checksum : "",
          applied_at: typeof row.applied_at === "string" ? row.applied_at : null,
        };
      });
    }
  }));

  const migrations = $derived(migrationsQuery.data || []);
  const isLoading = $derived(migrationsQuery.isPending);
  const error = $derived(migrationsQuery.error?.message || null);
  let migrationQuery = $state("");
  let expandedVersion = $state<string | null>(null);
  let copiedVersion = $state<string | null>(null);

  async function copyStatements(version: string, statements: string[]) {
    const sqlText = statements.join(";\n\n");
    try { await navigator.clipboard.writeText(sqlText); } catch {}
    copiedVersion = version;
    setTimeout(() => { copiedVersion = null; }, 2000);
  }
  const normalizedMigrationQuery = $derived(migrationQuery.trim().toLocaleLowerCase());
  const filteredMigrations = $derived(
    normalizedMigrationQuery
      ? migrations.filter((migration) =>
          [migration.version, migration.name || "", migration.checksum]
            .join(" ")
            .toLocaleLowerCase()
            .includes(normalizedMigrationQuery),
        )
      : migrations,
  );
  const pageState = $derived.by(() => {
    if (isLoading) return "loading" as const;
    if (error) return "error" as const;
    if (migrations.length === 0) return "empty" as const;
    return "ready" as const;
  });

  function formatTime(ts: string | null): string {
    if (!ts) return "—";
    const timestamp = new Date(ts);
    return Number.isNaN(timestamp.getTime()) ? ts : timestamp.toLocaleString();
  }
</script>

<PagePattern
  kind="list"
  pageId="database-migrations"
  title={$t("Migrations.title")}
  description={`${$t("Migrations.subtitle")} ${$t("Migrations.technical_names_note")}`}
  state={pageState}
  stateTitle={pageState === "error" ? $t("Migrations.load_failed") : pageState === "empty" ? $t("Migrations.empty") : $t("Migrations.loading")}
  stateDescription={pageState === "error" ? error || undefined : pageState === "empty" ? $t("Migrations.no_migrations") : undefined}
  retry={() => { void migrationsQuery.refetch(); }}
  class="h-full"
>
  {#snippet actions()}
    {#if !isLoading && migrations.length > 0}
      <span class="px-2.5 py-1 rounded-full bg-primary/10 text-primary text-xs font-bold">{filteredMigrations.length}</span>
    {/if}
  {/snippet}
  {#snippet toolbar()}
    <FilterToolbar bind:query={migrationQuery} placeholder={$t("Migrations.search")} clearLabel={$t("Common.clear_search")} />
  {/snippet}

  {#if filteredMigrations.length === 0}
    <DataState state="filtered-empty" title={$t("Common.no_matches")} description={$t("Common.no_matches_hint")} />
  {:else}
    <div class="rounded-xl border border-border/50 bg-background shadow-sm overflow-hidden">
      <div class="overflow-auto">
        <Table.Root class="w-full text-left text-xs">
          <Table.Header class="bg-muted/30 border-b sticky top-0">
            <Table.Row>
              <Table.Head class="px-4 py-2.5 font-semibold text-muted-foreground">{$t("Migrations.version")}</Table.Head>
              <Table.Head class="px-3 py-2.5 font-semibold text-muted-foreground">{$t("Migrations.name")}</Table.Head>
              <Table.Head class="px-3 py-2.5 font-semibold text-muted-foreground text-right">{$t("Migrations.statements")}</Table.Head>
              <Table.Head class="px-3 py-2.5 font-semibold text-muted-foreground">{$t("Migrations.checksum")}</Table.Head>
              <Table.Head class="px-4 py-2.5 font-semibold text-muted-foreground">{$t("Migrations.applied_at")}</Table.Head>
              <Table.Head class="px-4 py-2.5 text-right font-semibold text-muted-foreground">SQL</Table.Head>
            </Table.Row>
          </Table.Header>
          <Table.Body class="divide-y divide-border/20">
            {#each filteredMigrations as mig (mig.version)}
              {let isExpanded = $derived(expandedVersion === mig.version)}
              <Table.Row class="hover:bg-muted/10 transition-colors">
                <Table.Cell class="px-4 py-2.5">
                  <div class="flex items-center gap-2">
                    <GitCommitVertical size={13} class="text-primary" />
                    <span class="font-mono font-bold text-[11px]">{mig.version}</span>
                  </div>
                </Table.Cell>
                <Table.Cell class="px-3 py-2.5 text-muted-foreground">{mig.name || "—"}</Table.Cell>
                <Table.Cell class="px-3 py-2.5 text-right">
                  <span class="px-1.5 py-0.5 rounded bg-muted text-muted-foreground text-[10px] font-bold tabular-nums">{mig.statement_count}</span>
                </Table.Cell>
                <Table.Cell class="px-3 py-2.5 text-muted-foreground" title={mig.checksum}>
                  <span class="font-mono text-[10px]">{mig.checksum.slice(0, 12)}</span>
                </Table.Cell>
                <Table.Cell class="px-4 py-2.5 text-muted-foreground text-[11px]">{formatTime(mig.applied_at)}</Table.Cell>
                <Table.Cell class="px-4 py-2.5 text-right">
                  <button
                    type="button"
                    onclick={() => { expandedVersion = isExpanded ? null : mig.version; }}
                    class="inline-flex items-center gap-1 rounded border px-2 py-1 text-[11px] font-medium text-muted-foreground hover:border-primary/40 hover:text-foreground"
                  >
                    {#if isExpanded}<ChevronDown size={12} />{$t("MigrationsPreview.hide_sql")}{:else}<ChevronRight size={12} />{$t("MigrationsPreview.view_sql")}{/if}
                  </button>
                </Table.Cell>
              </Table.Row>
              {#if isExpanded}
                <Table.Row class="bg-muted/20">
                  <Table.Cell colspan={6} class="px-4 py-3">
                    <div class="space-y-2">
                      <div class="flex items-center justify-between">
                        <span class="text-xs font-semibold text-foreground">{$t("MigrationsPreview.statements_title")}</span>
                        {#if mig.statements.length > 0}
                          <button
                            type="button"
                            onclick={() => void copyStatements(mig.version, mig.statements)}
                            class="inline-flex items-center gap-1 rounded border bg-background px-2 py-1 text-[11px] font-medium hover:bg-muted/50"
                          >
                            {#if copiedVersion === mig.version}<Check size={12} class="text-green-600" />{$t("Common.copied")}{:else}<Copy size={12} />{$t("Common.copy")}{/if}
                          </button>
                        {/if}
                      </div>
                      {#if mig.statements.length === 0}
                        <p class="text-xs text-muted-foreground">{$t("MigrationsPreview.no_statements")}</p>
                      {:else}
                        <div class="space-y-2">
                          {#each mig.statements as stmt, idx (idx)}
                            <pre class="overflow-x-auto rounded-lg border bg-background p-2.5 font-mono text-[11px] leading-relaxed text-foreground"><code>{stmt}</code></pre>
                          {/each}
                        </div>
                      {/if}
                    </div>
                  </Table.Cell>
                </Table.Row>
              {/if}
            {/each}
          </Table.Body>
        </Table.Root>
      </div>
    </div>
  {/if}
</PagePattern>

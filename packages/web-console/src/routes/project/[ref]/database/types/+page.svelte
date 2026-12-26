<script lang="ts">
  import * as Table from "@svadmin/ui/components/ui/table/index.js";
  import NativeCustomizableSelect from "@svadmin/ui/components/NativeCustomizableSelect.svelte";
  import { apiClient } from "$lib/api";

  import { page } from "$app/state";
  import { t } from "svelte-i18n";
  import { Tag } from "lucide-svelte";
  import { createQuery } from "@tanstack/svelte-query";
  import PagePattern from "@svadmin/ui/components/PagePattern.svelte";
  import FilterToolbar from "@svadmin/ui/components/content/FilterToolbar.svelte";
  import DataState from "@svadmin/ui/components/content/DataState.svelte";

  interface EnumType {
    type_name: string;
    schema_name: string;
    owner: string;
    enum_values: string;
  }

  let searchQuery = $state("");
  let schemaFilter = $state("all");

  const projectRef = $derived(page.params.ref);

  const ENUM_SQL = `
    SELECT 
      t.typname as type_name,
      n.nspname as schema_name,
      pg_catalog.pg_get_userbyid(t.typowner) as owner,
      string_agg(e.enumlabel, ', ' ORDER BY e.enumsortorder) as enum_values
    FROM pg_type t
    JOIN pg_enum e ON t.oid = e.enumtypid
    JOIN pg_namespace n ON t.typnamespace = n.oid
    WHERE n.nspname NOT LIKE 'pg_%'
      AND n.nspname != 'information_schema'
    GROUP BY t.typname, n.nspname, t.typowner
    ORDER BY n.nspname, t.typname;
  `;

  const typesQuery = createQuery(() => ({
    queryKey: ["database_types", projectRef],
    queryFn: async () => {
      const res = await apiClient(`/v1/projects/${projectRef}/database/query`, {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ sql: ENUM_SQL, mode: "read" })
      });
      const data = await res.json();
      if (data.error) throw new Error(data.message || data.error);
      return (data.rows || []) as EnumType[];
    }
  }));

  const types = $derived((typesQuery.data as EnumType[]) || []);
  const isLoading = $derived(typesQuery.isPending);
  const error = $derived(typesQuery.error?.message || null);
  const pageState = $derived.by(() => {
    if (isLoading) return "loading" as const;
    if (error && types.length === 0) return "error" as const;
    if (types.length === 0) return "empty" as const;
    return "ready" as const;
  });
  const schemaOptions = $derived([...new Set(types.map((typ) => typ.schema_name))].sort((a, b) => a.localeCompare(b)));
  const filteredTypes = $derived(types.filter((typ) => {
    const normalizedQuery = searchQuery.trim().toLocaleLowerCase();
    const matchesSchema = schemaFilter === "all" || typ.schema_name === schemaFilter;
    if (!normalizedQuery) return matchesSchema;
    return matchesSchema && [typ.type_name, typ.schema_name, typ.owner, typ.enum_values]
      .some((value) => value.toLocaleLowerCase().includes(normalizedQuery));
  }));
</script>

<PagePattern
  kind="list"
  pageId="database-enum-types"
  title={$t("EnumTypes.title")}
  description={$t("EnumTypes.subtitle")}
  state={pageState}
  stateTitle={pageState === "error" ? (error || $t("Common.error")) : pageState === "empty" ? $t("EnumTypes.no_types") : $t("EnumTypes.loading")}
  stateDescription={pageState === "empty" ? $t("EnumTypes.values_hint") : pageState === "error" ? error || undefined : undefined}
  retry={() => { void typesQuery.refetch(); }}
  class="h-full"
>
  {#snippet actions()}
    {#if !isLoading && types.length > 0}
      <span class="px-2.5 py-1 rounded-full bg-primary/10 text-primary text-xs font-bold">{filteredTypes.length}</span>
    {/if}
  {/snippet}
  {#snippet toolbar()}
    <FilterToolbar
      bind:query={searchQuery}
      placeholder={$t("EnumTypes.search")}
      clearLabel={$t("Common.clear_search")}
      activeFilterCount={schemaFilter === "all" ? 0 : 1}
    >
      {#snippet filters()}
        <NativeCustomizableSelect
          bind:value={schemaFilter}
          ariaLabel={$t("EnumTypes.schema_filter")}
          options={[{ value: "all", label: $t("EnumTypes.all_schemas") }, ...schemaOptions.map((schemaName) => ({ value: schemaName, label: schemaName }))]}
          class="text-xs"
        />
      {/snippet}
    </FilterToolbar>
  {/snippet}

  <p class="text-[10px] text-muted-foreground">{$t("EnumTypes.values_hint")}</p>
  {#if error}
    <div class="p-3 rounded-lg bg-destructive/10 border border-destructive/20 text-destructive text-xs font-mono">{error}</div>
  {/if}
  {#if filteredTypes.length === 0}
    <DataState state="filtered-empty" title={$t("EnumTypes.no_matching_types")} description={$t("Common.no_matches_hint")} />
  {:else}
    <div class="rounded-xl border border-border/50 bg-background shadow-sm overflow-hidden">
      <div class="overflow-auto">
        <Table.Root class="w-full text-left text-xs">
          <Table.Header class="bg-muted/30 border-b sticky top-0">
            <Table.Row>
              <Table.Head class="px-4 py-2.5 font-semibold text-muted-foreground">{$t("EnumTypes.name")}</Table.Head>
              <Table.Head class="px-3 py-2.5 font-semibold text-muted-foreground">{$t("EnumTypes.schema")}</Table.Head>
              <Table.Head class="px-3 py-2.5 font-semibold text-muted-foreground">{$t("EnumTypes.owner")}</Table.Head>
              <Table.Head class="px-4 py-2.5 font-semibold text-muted-foreground">{$t("EnumTypes.values")}</Table.Head>
            </Table.Row>
          </Table.Header>
          <Table.Body class="divide-y divide-border/20">
            {#each filteredTypes as typ}
              <Table.Row class="hover:bg-muted/10 transition-colors">
                <Table.Cell class="px-4 py-2.5">
                  <div class="flex items-center gap-2">
                    <Tag size={13} class="text-violet-500" />
                    <span class="font-mono font-semibold">{typ.type_name}</span>
                  </div>
                </Table.Cell>
                <Table.Cell class="px-3 py-2.5 text-muted-foreground">{typ.schema_name}</Table.Cell>
                <Table.Cell class="px-3 py-2.5 text-muted-foreground">{typ.owner}</Table.Cell>
                <Table.Cell class="px-4 py-2.5">
                  <div class="flex gap-1 flex-wrap">
                    {#each typ.enum_values.split(", ") as val}
                      <span title={val} class="px-1.5 py-0.5 rounded bg-violet-500/10 text-violet-600 text-[10px] font-mono font-medium">{val}</span>
                    {/each}
                  </div>
                </Table.Cell>
              </Table.Row>
            {/each}
          </Table.Body>
        </Table.Root>
      </div>
    </div>
  {/if}
</PagePattern>

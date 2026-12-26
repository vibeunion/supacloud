<script lang="ts">
  import { onDestroy, onMount } from "svelte";
  import { resolve } from "$app/paths";
  import { t } from "svelte-i18n";
  import { ArrowUpRight, Loader2, Plus, RefreshCw } from "lucide-svelte";
  import Button from "@svadmin/ui/components/ui/button/button.svelte";
  import FilterToolbar from "@svadmin/ui/components/content/FilterToolbar.svelte";
  import StatusBadge from "@svadmin/ui/components/content/StatusBadge.svelte";
  import DataState from "@svadmin/ui/components/content/DataState.svelte";
  import { apiClient } from "$lib/api";
  import { loadProjectList, type ProjectListItem } from "$lib/project-list";

  let projects = $state<ProjectListItem[]>([]);
  let status = $state<"loading" | "ready" | "error">("loading");
  let query = $state("");
  let statusFilter = $state<"all" | "running" | "paused" | "other">("all");
  let controller: AbortController | null = null;

  function statusBucket(value: ProjectListItem["status"]): "running" | "paused" | "other" {
    if (value === "ACTIVE_HEALTHY") return "running";
    if (value === "INACTIVE") return "paused";
    return "other";
  }

  function statusTone(value: ProjectListItem["status"]): "success" | "warning" | "info" {
    if (value === "ACTIVE_HEALTHY") return "success";
    if (value === "INACTIVE") return "warning";
    return "info";
  }

  function statusLabel(value: ProjectListItem["status"]): string {
    if (value === "ACTIVE_HEALTHY") return $t("ProjectSettings.status_active");
    if (value === "INACTIVE") return $t("ProjectSettings.status_paused");
    return $t("ProjectSettings.status_creating");
  }

  const counts = $derived.by(() => {
    let running = 0;
    let paused = 0;
    let other = 0;
    for (const p of projects) {
      const bucket = statusBucket(p.status);
      if (bucket === "running") running += 1;
      else if (bucket === "paused") paused += 1;
      else other += 1;
    }
    return { all: projects.length, running, paused, other };
  });

  const filteredProjects = $derived.by(() => {
    const q = query.trim().toLowerCase();
    return projects.filter((p) => {
      if (statusFilter !== "all" && statusBucket(p.status) !== statusFilter) return false;
      if (!q) return true;
      return [p.name, p.ref, p.region].some((field) => field.toLowerCase().includes(q));
    });
  });

  async function load(): Promise<void> {
    controller?.abort();
    const current = new AbortController();
    controller = current;
    projects = [];
    status = "loading";
    try {
      const rows = await loadProjectList(apiClient, current.signal);
      if (controller !== current) return;
      projects = rows;
      status = "ready";
    } catch {
      if (controller === current) status = "error";
    }
  }

  onMount(() => {
    void load();
  });

  onDestroy(() => {
    controller?.abort();
  });
</script>

<div class="space-y-6">
  <div class="flex flex-wrap items-center justify-between gap-3">
    <div>
      <h2 class="text-2xl font-bold tracking-tight">{$t("Projects.title")}</h2>
      <p class="mt-1 text-sm text-muted-foreground">{$t("Projects.subtitle")}</p>
    </div>
    <div class="flex items-center gap-2">
      <button
        type="button"
        title="Refresh"
        aria-label={$t("Common.refresh")}
        onclick={() => void load()}
        class="inline-flex h-10 items-center justify-center gap-2 whitespace-nowrap rounded-md border px-4 py-2 text-sm font-medium hover:bg-muted/50"
      >
        <RefreshCw class="size-3.5" />
        {$t("Common.refresh")}
      </button>
      <a
        href="/projects/create"
        class="inline-flex h-10 items-center justify-center gap-1.5 whitespace-nowrap rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground ring-offset-background transition-colors hover:bg-primary/90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2"
      >
        <Plus class="size-4" />
        {$t("Projects.new_project")}
      </a>
    </div>
  </div>

  {#if status === "ready" && projects.length > 0}
    <div class="flex flex-wrap items-center justify-between gap-3">
      <div class="min-w-64 flex-1 max-w-md">
        <FilterToolbar
          bind:query
          placeholder={$t("Projects.search_placeholder")}
          clearLabel={$t("Common.clear_search")}
        />
      </div>
      <div class="flex flex-wrap items-center gap-1.5" role="group" aria-label={$t("Projects.title")}>
        {#each [
          { id: "all", label: `${$t("Projects.filter_all")} (${counts.all})` },
          { id: "running", label: `${$t("Projects.filter_running")} (${counts.running})` },
          { id: "paused", label: `${$t("Projects.filter_paused")} (${counts.paused})` },
          { id: "other", label: `${$t("Projects.filter_other")} (${counts.other})` },
        ] as pill (pill.id)}
          <Button
            variant={statusFilter === pill.id ? "default" : "outline"}
            size="sm"
            onclick={() => { statusFilter = pill.id as typeof statusFilter; }}
          >
            {pill.label}
          </Button>
        {/each}
      </div>
    </div>
  {/if}

  {#if status === "loading"}
    <div role="status" class="flex items-center justify-center py-12">
      <Loader2 size={24} class="animate-spin text-primary opacity-50" />
    </div>
  {:else if status === "error"}
    <div class="rounded-lg border border-destructive/40 bg-destructive/5 p-6 text-sm" role="alert">
      <p>{$t("Projects.unavailable")}</p>
      <button type="button" class="mt-2 underline" onclick={() => void load()}>{$t("Common.retry")}</button>
    </div>
  {:else if projects.length === 0}
    <div class="col-span-full rounded-lg border border-dashed py-12 text-center text-muted-foreground">
      <p>{$t("Projects.empty_title")}</p>
    </div>
  {:else if filteredProjects.length === 0}
    <DataState state="filtered-empty" title={$t("Projects.filtered_empty")} description={$t("Common.no_matches_hint")} />
  {:else}
    <div class="grid gap-4 md:grid-cols-2 lg:grid-cols-3">
      {#each filteredProjects as project (project.ref)}
        <div class="flex flex-col justify-between rounded-xl border bg-card p-5 transition-colors hover:border-primary/40">
          <div>
            <div class="flex items-start justify-between gap-2">
              <a
                data-project-ref={project.ref}
                href={resolve("/project/[ref]", { ref: project.ref })}
                class="group inline-flex items-center gap-2 font-semibold text-foreground hover:text-primary"
              >
                <span class="h-2 w-2 shrink-0 rounded-full bg-primary"></span>
                <span class="truncate">{project.name}</span>
                <ArrowUpRight class="size-3.5 opacity-0 transition-opacity group-hover:opacity-100" />
              </a>
              <StatusBadge status={statusTone(project.status)} label={statusLabel(project.status)} />
            </div>
            <div class="mt-2 flex items-center justify-between text-xs text-muted-foreground">
              <span class="font-mono">{project.ref}</span>
              <span>{project.region}</span>
            </div>
          </div>

          <div class="mt-4 flex flex-wrap items-center gap-1.5 border-t border-border/50 pt-3">
            <a
              href={resolve("/project/[ref]/sql", { ref: project.ref })}
              class="rounded border px-2 py-1 text-xs font-medium text-muted-foreground transition-colors hover:border-primary/40 hover:text-foreground"
            >{$t("Projects.quick_sql")}</a>
            <a
              href={resolve("/project/[ref]/tables", { ref: project.ref })}
              class="rounded border px-2 py-1 text-xs font-medium text-muted-foreground transition-colors hover:border-primary/40 hover:text-foreground"
            >{$t("Projects.quick_tables")}</a>
            <a
              href={resolve("/project/[ref]/auth", { ref: project.ref })}
              class="rounded border px-2 py-1 text-xs font-medium text-muted-foreground transition-colors hover:border-primary/40 hover:text-foreground"
            >{$t("Projects.quick_auth")}</a>
            <a
              href={resolve("/project/[ref]/logs", { ref: project.ref })}
              class="rounded border px-2 py-1 text-xs font-medium text-muted-foreground transition-colors hover:border-primary/40 hover:text-foreground"
            >{$t("Projects.quick_logs")}</a>
          </div>
        </div>
      {/each}
    </div>
  {/if}
</div>

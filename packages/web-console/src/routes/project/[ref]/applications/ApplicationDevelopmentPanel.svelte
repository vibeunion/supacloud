<script lang="ts">
  import { t } from "svelte-i18n";
  import * as Table from "@svadmin/ui/components/ui/table/index.js";
  import DataState from "@svadmin/ui/components/content/DataState.svelte";
  import DescriptionList from "@svadmin/ui/components/content/DescriptionList.svelte";
  import type { ApplicationDevelopmentResponse } from "$lib/application-development";
  import ApplicationArchitectureGraph from "$lib/components/ApplicationArchitectureGraph.svelte";
  import type { CommandMetricsMap } from "$lib/components/CommandLedgerInspector.svelte";
  import type { ArchGraphNode } from "$lib/application-graph";

  export type TopologyNodeSelection = {
    kind: "route" | "command" | "job" | "module" | "resource";
    key: string;
  } | null;

  interface Props {
    developmentState: string;
    development: ApplicationDevelopmentResponse | null;
    commandMetrics: CommandMetricsMap;
    selectedTopologyNode: TopologyNodeSelection;
    topologyViewMode: "graph" | "list";
    onRetry: () => void;
    onTestNode: (node: ArchGraphNode) => void;
  }

  let {
    developmentState,
    development,
    commandMetrics,
    selectedTopologyNode = $bindable(),
    topologyViewMode = $bindable(),
    onRetry,
    onTestNode,
  }: Props = $props();

  function isTopologyHighlighted(kind: "route" | "command" | "job" | "module" | "resource", key: string): boolean {
    if (!selectedTopologyNode || !development) return false;
    const sel = selectedTopologyNode;
    if (sel.kind === kind && sel.key === key) return true;
    const ctx = development.context;
    if (sel.kind === "module") {
      if (kind === "route") return ctx.routes.some((r) => `${r.method}:${r.path}` === key && r.module === sel.key);
      if (kind === "command") return ctx.commands.some((c) => `${c.module}.${c.name}` === key && c.module === sel.key);
      if (kind === "job") return ctx.jobs.some((j) => `${j.module}.${j.name}` === key && j.module === sel.key);
      if (kind === "resource") {
        return ctx.commands.some((c) => c.module === sel.key && c.resources.some((r) => r.resource === key))
          || ctx.jobs.some((j) => j.module === sel.key && j.resources.some((r) => r.resource === key));
      }
    }
    if (sel.kind === "route") {
      const route = ctx.routes.find((r) => `${r.method}:${r.path}` === sel.key);
      if (!route) return false;
      if (kind === "module") return route.module === key;
      if (kind === "command") return Boolean(route.command) && `${route.module}.${route.command}` === key;
      if (kind === "resource" && route.command) {
        const cmd = ctx.commands.find((c) => c.module === route.module && c.name === route.command);
        return Boolean(cmd?.resources.some((r) => r.resource === key));
      }
    }
    if (sel.kind === "command") {
      const cmd = ctx.commands.find((c) => `${c.module}.${c.name}` === sel.key);
      if (!cmd) return false;
      if (kind === "module") return cmd.module === key;
      if (kind === "route") return ctx.routes.some((r) => `${r.method}:${r.path}` === key && r.module === cmd.module && r.command === cmd.name);
      if (kind === "resource") return cmd.resources.some((r) => r.resource === key);
    }
    if (sel.kind === "job") {
      const job = ctx.jobs.find((j) => `${j.module}.${j.name}` === sel.key);
      if (!job) return false;
      if (kind === "module") return job.module === key;
      if (kind === "resource") return job.resources.some((r) => r.resource === key);
    }
    if (sel.kind === "resource") {
      if (kind === "command") return ctx.commands.some((c) => `${c.module}.${c.name}` === key && c.resources.some((r) => r.resource === sel.key));
      if (kind === "job") return ctx.jobs.some((j) => `${j.module}.${j.name}` === key && j.resources.some((r) => r.resource === sel.key));
      if (kind === "module") {
        return ctx.commands.some((c) => c.module === key && c.resources.some((r) => r.resource === sel.key))
          || ctx.jobs.some((j) => j.module === key && j.resources.some((r) => r.resource === sel.key));
      }
    }
    return false;
  }
</script>

{#if developmentState !== "idle"}
  <section class="space-y-3" aria-busy={developmentState === "loading"}>
    <h2 class="text-base font-semibold">{$t("Applications.development")}</h2>
    {#if developmentState === "loading"}<DataState state="loading" loadingLabel={$t("Applications.loading")} />
    {:else if developmentState === "error"}
      <DataState state="error" title={$t("Applications.development_unavailable")} description="" retryLabel={$t("Common.retry")} retry={onRetry} />
    {:else if development}
      <p class="text-sm font-medium">{$t("Applications.development_verified")}: <span class="font-mono">{development.target}</span> · <span class="break-all font-mono">{development.object_id.slice(0, 12)}</span></p>
      <p class="break-all text-sm">{$t("Applications.release")}: <span class="font-mono">{development.release_id}</span></p>
      <DescriptionList columns={3} items={[
        { label: $t("Applications.modules"), value: development.context.modules.length },
        { label: $t("Applications.routes"), value: development.context.routes.length },
        { label: $t("Applications.commands"), value: development.context.commands.length },
        { label: $t("Applications.jobs"), value: development.context.jobs.length },
        { label: $t("Applications.resources"), value: development.context.resources.length },
      ]} />
      <div class="space-y-3 rounded-lg border bg-muted/20 p-3">
        <div class="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h3 class="text-sm font-semibold">{$t("Applications.topology_title")}</h3>
            <p class="text-xs text-muted-foreground">{$t("Applications.topology_hint")}</p>
          </div>
          <div class="flex items-center gap-2">
            <div class="inline-flex rounded-md border bg-background p-0.5 text-xs">
              <button type="button" onclick={() => { topologyViewMode = "graph"; }} class="rounded px-2 py-1 {topologyViewMode === 'graph' ? 'bg-primary text-primary-foreground' : 'text-muted-foreground hover:text-foreground'}">
                {$t("Applications.topology_view_graph")}
              </button>
              <button type="button" onclick={() => { topologyViewMode = "list"; }} class="rounded px-2 py-1 {topologyViewMode === 'list' ? 'bg-primary text-primary-foreground' : 'text-muted-foreground hover:text-foreground'}">
                {$t("Applications.topology_view_list")}
              </button>
            </div>
            {#if selectedTopologyNode}
              <button type="button" onclick={() => { selectedTopologyNode = null; }} class="rounded border bg-background px-2 py-1 text-xs hover:bg-muted">
                {$t("Applications.topology_clear")}
              </button>
            {/if}
          </div>
        </div>
        {#if topologyViewMode === "graph"}
          <ApplicationArchitectureGraph
            context={development.context}
            {commandMetrics}
            bind:selectedNode={selectedTopologyNode}
            {onTestNode}
          />
        {:else}
          <div class="grid gap-3 md:grid-cols-4">
            <div class="space-y-1.5">
              <div class="text-[11px] font-semibold uppercase text-muted-foreground">{$t("Applications.routes")}</div>
              {#each development.context.routes as route (`topo-route:${route.method}:${route.path}`)}
                {let key = $derived(`${route.method}:${route.path}`)}
                <button type="button" onclick={() => { selectedTopologyNode = { kind: "route", key }; }}
                  class="block w-full truncate rounded border px-2 py-1.5 text-left font-mono text-xs transition-colors {isTopologyHighlighted('route', key) ? 'border-primary bg-primary/10 text-primary' : 'bg-background hover:bg-muted'}">
                  {route.method} {route.path}
                </button>
              {/each}
            </div>
            <div class="space-y-1.5">
              <div class="text-[11px] font-semibold uppercase text-muted-foreground">{$t("Applications.commands")} / {$t("Applications.jobs")}</div>
              {#each development.context.commands as cmd (`topo-cmd:${cmd.module}:${cmd.name}`)}
                {let key = $derived(`${cmd.module}.${cmd.name}`)}
                <button type="button" onclick={() => { selectedTopologyNode = { kind: "command", key }; }}
                  class="block w-full truncate rounded border px-2 py-1.5 text-left font-mono text-xs transition-colors {isTopologyHighlighted('command', key) ? 'border-primary bg-primary/10 text-primary' : 'bg-background hover:bg-muted'}">
                  cmd: {cmd.name}
                </button>
              {/each}
              {#each development.context.jobs as job (`topo-job:${job.module}:${job.name}`)}
                {let key = $derived(`${job.module}.${job.name}`)}
                <button type="button" onclick={() => { selectedTopologyNode = { kind: "job", key }; }}
                  class="block w-full truncate rounded border px-2 py-1.5 text-left font-mono text-xs transition-colors {isTopologyHighlighted('job', key) ? 'border-primary bg-primary/10 text-primary' : 'bg-background hover:bg-muted'}">
                  job: {job.name}
                </button>
              {/each}
            </div>
            <div class="space-y-1.5">
              <div class="text-[11px] font-semibold uppercase text-muted-foreground">{$t("Applications.modules")}</div>
              {#each development.context.modules as mod (`topo-mod:${mod.name}`)}
                <button type="button" onclick={() => { selectedTopologyNode = { kind: "module", key: mod.name }; }}
                  class="block w-full truncate rounded border px-2 py-1.5 text-left font-mono text-xs transition-colors {isTopologyHighlighted('module', mod.name) ? 'border-primary bg-primary/10 text-primary' : 'bg-background hover:bg-muted'}">
                  {mod.name}
                </button>
              {/each}
            </div>
            <div class="space-y-1.5">
              <div class="text-[11px] font-semibold uppercase text-muted-foreground">{$t("Applications.resources")}</div>
              {#each development.context.resources as res (`topo-res:${res.name}`)}
                <button type="button" onclick={() => { selectedTopologyNode = { kind: "resource", key: res.name }; }}
                  class="block w-full truncate rounded border px-2 py-1.5 text-left font-mono text-xs transition-colors {isTopologyHighlighted('resource', res.name) ? 'border-primary bg-primary/10 text-primary' : 'bg-background hover:bg-muted'}">
                  {res.name} ({res.kind})
                </button>
              {/each}
            </div>
          </div>
        {/if}
      </div>
      <div class="space-y-2">
        <h3 class="text-sm font-semibold">{$t("Applications.relationships")}</h3>
        {#if development.context.routes.length === 0 && development.context.jobs.length === 0}
          <DataState state="empty" title={$t("Applications.no_relationships")} description="" />
        {:else}
          <div class="min-w-0 rounded-md border">
            <Table.Root class="w-full min-w-[720px] text-left text-xs">
              <Table.Header class="bg-muted/50">
                <Table.Row>
                  <Table.Head class="p-2 font-medium">{$t("Applications.api")}</Table.Head>
                  <Table.Head class="p-2 font-medium">{$t("Applications.command")}</Table.Head>
                  <Table.Head class="p-2 font-medium">{$t("Applications.job")}</Table.Head>
                  <Table.Head class="p-2 font-medium">{$t("Applications.resources")}</Table.Head>
                </Table.Row>
              </Table.Header>
              <Table.Body class="divide-y">
                {#each development.context.routes as route (`${route.method}:${route.path}`)}
                  {let command = $derived(route.command ? development.context.commands.find(candidate => candidate.module === route.module && candidate.name === route.command) : undefined)}
                  <Table.Row>
                    <Table.Cell class="p-2 font-mono">{route.method} {route.path}</Table.Cell>
                    <Table.Cell class="p-2">{route.command ?? "—"}</Table.Cell>
                    <Table.Cell class="p-2">—</Table.Cell>
                    <Table.Cell class="p-2">{command?.resources.map(resource => resource.resource).join(", ") || "—"}</Table.Cell>
                  </Table.Row>
                {/each}
                {#each development.context.jobs as job (`job:${job.module}:${job.name}`)}
                  <Table.Row>
                    <Table.Cell class="p-2">—</Table.Cell>
                    <Table.Cell class="p-2">—</Table.Cell>
                    <Table.Cell class="p-2 font-mono">{job.module}.{job.name}</Table.Cell>
                    <Table.Cell class="p-2">{job.resources.map(resource => resource.resource).join(", ") || "—"}</Table.Cell>
                  </Table.Row>
                {/each}
              </Table.Body>
            </Table.Root>
          </div>
        {/if}
      </div>
      <h3 class="text-sm font-semibold">{$t("Applications.diagnostics")}</h3>
      {#if development.context.diagnostics.length === 0}<DataState state="empty" title={$t("Applications.no_diagnostics")} description="" />
      {:else}
        <div class="min-w-0">
          <Table.Root class="w-full table-fixed text-left text-sm">
            <Table.Header><Table.Row class="border-b"><Table.Head class="p-2">{$t("Applications.status")}</Table.Head><Table.Head class="p-2">Code</Table.Head><Table.Head class="p-2">File</Table.Head></Table.Row></Table.Header>
            <Table.Body>{#each development.context.diagnostics as diagnostic, index (index)}
              <Table.Row class="border-b"><Table.Cell class="break-all p-2">{diagnostic.severity}</Table.Cell><Table.Cell class="break-all p-2 font-mono">{diagnostic.code}</Table.Cell><Table.Cell class="break-all p-2">{diagnostic.file ?? ""}{diagnostic.line === undefined ? "" : `:${diagnostic.line}`}</Table.Cell></Table.Row>
            {/each}</Table.Body>
          </Table.Root>
        </div>
      {/if}
    {/if}
  </section>
{/if}

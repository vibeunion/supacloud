<script lang="ts">
  import Button from "@svadmin/ui/components/ui/button/button.svelte";
  import { t } from "svelte-i18n";
  import { toast } from "svelte-sonner";
  import { Check, Clipboard, ZoomIn, ZoomOut, RotateCcw, Play } from "lucide-svelte";
  import type { DevelopmentContext } from "$lib/application-development";
  import {
    buildApplicationArchitectureGraph,
    exportArchitectureMermaid,
    type ArchGraphNode,
  } from "$lib/application-graph";

  let {
    context,
    commandMetrics = {},
    selectedNode = $bindable<{ kind: ArchGraphNode["kind"]; key: string } | null>(null),
    onTestNode,
  }: {
    context: DevelopmentContext;
    commandMetrics?: Record<string, { total: number; confirmed: number; rejected: number; pending: number; unknown: number }>;
    selectedNode?: { kind: ArchGraphNode["kind"]; key: string } | null;
    onTestNode?: (node: ArchGraphNode) => void;
  } = $props();

  function nodeMetrics(node: ArchGraphNode) {
    if (node.kind !== "command") return null;
    return commandMetrics[node.key] ?? commandMetrics[node.label] ?? null;
  }

  let zoom = $state(1);
  let copiedMermaid = $state(false);

  const graph = $derived(buildApplicationArchitectureGraph(context));
  const selectedGraphNode = $derived(
    selectedNode
      ? graph.nodes.find((n) => n.kind === selectedNode!.kind && n.key === selectedNode!.key) ?? null
      : null,
  );

  const connectedIds = $derived.by(() => {
    if (!selectedGraphNode) return new Set<string>();
    const ids = new Set<string>([selectedGraphNode.id]);
    for (const edge of graph.edges) {
      if (edge.from === selectedGraphNode.id) ids.add(edge.to);
      if (edge.to === selectedGraphNode.id) ids.add(edge.from);
    }
    return ids;
  });

  function nodeTone(kind: ArchGraphNode["kind"], active: boolean): string {
    if (active) return "border-primary bg-primary/10 ring-2 ring-ring/40";
    switch (kind) {
      case "route":
        return "border-sky-500/40 bg-sky-500/5";
      case "command":
        return "border-violet-500/40 bg-violet-500/5";
      case "job":
        return "border-amber-500/40 bg-amber-500/5";
      case "module":
        return "border-emerald-500/40 bg-emerald-500/5";
      case "resource":
        return "border-zinc-500/40 bg-zinc-500/5";
    }
  }

  function stageBadgeClass(kind: "aspect" | "command" | "rpc" | "runtime"): string {
    switch (kind) {
      case "aspect":
        return "bg-sky-500/15 text-sky-700 dark:text-sky-300 border-sky-500/30";
      case "command":
        return "bg-violet-500/15 text-violet-700 dark:text-violet-300 border-violet-500/30";
      case "rpc":
        return "bg-amber-500/15 text-amber-700 dark:text-amber-300 border-amber-500/30";
      default:
        return "bg-muted text-muted-foreground border-border";
    }
  }

  async function copyMermaid() {
    try {
      await navigator.clipboard.writeText(exportArchitectureMermaid(context));
      copiedMermaid = true;
      toast.success($t("Applications.mermaid_copied"));
      setTimeout(() => { copiedMermaid = false; }, 1500);
    } catch {
      toast.error($t("Applications.mermaid_copy_failed"));
    }
  }
</script>

<div class="grid gap-4 lg:grid-cols-[minmax(0,1fr)_320px]">
  <div class="min-w-0 rounded-lg border bg-muted/10">
    <div class="flex flex-wrap items-center justify-between gap-2 border-b bg-muted/20 px-3 py-2 text-xs">
      <div class="flex flex-wrap items-center gap-3 font-medium text-muted-foreground">
        <span>{$t("Applications.routes")}</span>
        <span>→</span>
        <span>{$t("Applications.commands")} / {$t("Applications.jobs")}</span>
        <span>→</span>
        <span>{$t("Applications.modules")}</span>
        <span>→</span>
        <span>{$t("Applications.resources")}</span>
      </div>
      <div class="flex items-center gap-1.5">
        <button type="button" onclick={() => { zoom = Math.max(0.6, +(zoom - 0.1).toFixed(2)); }} class="rounded border bg-background p-1 hover:bg-muted" title="Zoom out" aria-label="Zoom out">
          <ZoomOut class="h-3.5 w-3.5" />
        </button>
        <span class="w-10 text-center font-mono text-[11px]">{Math.round(zoom * 100)}%</span>
        <button type="button" onclick={() => { zoom = Math.min(1.5, +(zoom + 0.1).toFixed(2)); }} class="rounded border bg-background p-1 hover:bg-muted" title="Zoom in" aria-label="Zoom in">
          <ZoomIn class="h-3.5 w-3.5" />
        </button>
        <button type="button" onclick={() => { zoom = 1; selectedNode = null; }} class="rounded border bg-background p-1 hover:bg-muted" title="Reset" aria-label="Reset">
          <RotateCcw class="h-3.5 w-3.5" />
        </button>
        <Button variant="outline" size="sm" type="button" onclick={copyMermaid}>
          {#if copiedMermaid}<Check class="h-3 w-3 text-emerald-600" />{:else}<Clipboard class="h-3 w-3" />{/if}
          {$t("Applications.copy_mermaid")}
        </Button>
      </div>
    </div>

    <div class="overflow-auto p-3">
      <div
        class="relative origin-top-left"
        style="width: {graph.width}px; height: {graph.height}px; transform: scale({zoom});"
      >
        <svg
          class="pointer-events-none absolute inset-0"
          width={graph.width}
          height={graph.height}
          viewBox="0 0 {graph.width} {graph.height}"
        >
          <defs>
            <marker id="arch-arrow" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse">
              <path d="M 0 1 L 10 5 L 0 9 z" class="fill-muted-foreground/50" />
            </marker>
            <marker id="arch-arrow-active" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse">
              <path d="M 0 1 L 10 5 L 0 9 z" class="fill-primary" />
            </marker>
          </defs>
          {#each graph.edges as edge (edge.id)}
            {let source = $derived(graph.nodes.find((n) => n.id === edge.from))}
            {let target = $derived(graph.nodes.find((n) => n.id === edge.to))}
            {#if source && target}
              {let x1 = $derived(source.x + source.width)}
              {let y1 = $derived(source.y + source.height / 2)}
              {let x2 = $derived(target.x)}
              {let y2 = $derived(target.y + target.height / 2)}
              {let cx = $derived((x1 + x2) / 2)}
              {let isHighlighted = $derived(selectedGraphNode ? (edge.from === selectedGraphNode.id || edge.to === selectedGraphNode.id) : false)}
              <path
                d="M {x1} {y1} C {cx} {y1}, {cx} {y2}, {x2} {y2}"
                fill="none"
                stroke-width={isHighlighted ? 2.2 : 1.3}
                class={isHighlighted ? "stroke-primary" : "stroke-muted-foreground/30"}
                marker-end={isHighlighted ? "url(#arch-arrow-active)" : "url(#arch-arrow)"}
              />
            {/if}
          {/each}
        </svg>

        {#each graph.nodes as node (node.id)}
          {let isSelected = $derived(selectedGraphNode?.id === node.id)}
          {let isRelated = $derived(selectedGraphNode ? connectedIds.has(node.id) : false)}
          {let metrics = $derived(nodeMetrics(node))}
          <button
            type="button"
            onclick={() => { selectedNode = { kind: node.kind, key: node.key }; }}
            style="left: {node.x}px; top: {node.y}px; width: {node.width}px; height: {node.height}px;"
            class="absolute flex flex-col justify-center rounded-md border px-2.5 py-1.5 text-left shadow-xs transition-all {nodeTone(node.kind, isSelected)} {selectedGraphNode && !isRelated ? 'opacity-45' : 'opacity-100'}"
          >
            <div class="flex items-center justify-between gap-1">
              <span class="truncate font-mono text-[11px] font-semibold text-foreground">{node.label}</span>
              <span class="shrink-0 rounded bg-background/80 px-1 py-0.5 text-[9px] uppercase text-muted-foreground">{node.kind}</span>
            </div>
            <div class="flex items-center justify-between gap-1">
              <span class="truncate text-[10px] text-muted-foreground">{node.sublabel}</span>
              {#if metrics && metrics.total > 0}
                <span class="inline-flex shrink-0 items-center gap-1 font-mono text-[9px]">
                  {#if metrics.confirmed > 0}<span class="rounded bg-emerald-500/15 px-1 text-emerald-700 dark:text-emerald-300">✓{metrics.confirmed}</span>{/if}
                  {#if metrics.rejected > 0}<span class="rounded bg-red-500/15 px-1 text-red-700 dark:text-red-300">✗{metrics.rejected}</span>{/if}
                  {#if metrics.pending > 0}<span class="rounded bg-amber-500/15 px-1 text-amber-700 dark:text-amber-300">◷{metrics.pending}</span>{/if}
                </span>
              {/if}
            </div>
          </button>
        {/each}
      </div>
    </div>
  </div>

  <aside class="rounded-lg border bg-card p-3 text-xs">
    <h4 class="font-semibold text-foreground">{$t("Applications.pipeline_inspector_title")}</h4>
    {#if selectedGraphNode}
      <div class="mt-2 space-y-3">
        <div>
          <div class="font-mono text-sm font-semibold break-all">{selectedGraphNode.label}</div>
          <div class="text-[11px] text-muted-foreground">{selectedGraphNode.kind} · {selectedGraphNode.module || "platform"}</div>
          {#if onTestNode && (selectedGraphNode.kind === "route" || selectedGraphNode.kind === "command")}
            <button
              type="button"
              onclick={() => onTestNode(selectedGraphNode)}
              class="mt-2 inline-flex items-center gap-1 rounded border border-primary/30 bg-primary/10 px-2.5 py-1 text-[11px] font-medium text-primary hover:bg-primary/20"
            >
              <Play class="h-3 w-3" />
              {$t("Applications.sandbox_open")}
            </button>
          {/if}
        </div>
        <dl class="space-y-1 border-t pt-2">
          {#each Object.entries(selectedGraphNode.metadata) as [k, v] (k)}
            <div class="flex justify-between gap-2">
              <dt class="text-muted-foreground">{k}</dt>
              <dd class="truncate font-mono text-right" title={v}>{v}</dd>
            </div>
          {/each}
        </dl>
        <div class="border-t pt-2">
          <div class="mb-1.5 text-[11px] font-semibold uppercase text-muted-foreground">
            {$t("Applications.execution_pipeline_stages")}
          </div>
          {#if selectedGraphNode.stages.length === 0}
            <p class="text-muted-foreground">{$t("Applications.no_pipeline_stages")}</p>
          {:else}
            <ol class="space-y-1">
              {#each selectedGraphNode.stages as stage, idx (`${idx}-${stage.label}`)}
                <li class="flex items-center gap-1.5">
                  <span class="w-4 text-right font-mono text-[10px] text-muted-foreground">{idx + 1}.</span>
                  <span class="flex-1 truncate rounded border px-1.5 py-0.5 font-mono text-[11px] {stageBadgeClass(stage.kind)}" title={stage.label}>
                    {stage.label}
                  </span>
                </li>
              {/each}
            </ol>
          {/if}
        </div>
        {#if selectedGraphNode.kind === "command"}
          {let selectedMetrics = $derived(nodeMetrics(selectedGraphNode))}
          {#if selectedMetrics}
            <div class="border-t pt-2">
              <div class="mb-1 text-[11px] font-semibold uppercase text-muted-foreground">
                {$t("Applications.live_receipt_telemetry")}
              </div>
              <div class="flex flex-wrap gap-1.5 font-mono text-[11px]">
                <span class="rounded bg-emerald-500/10 px-1.5 py-0.5 text-emerald-700 dark:text-emerald-300">confirmed: {selectedMetrics.confirmed}</span>
                <span class="rounded bg-red-500/10 px-1.5 py-0.5 text-red-700 dark:text-red-300">rejected: {selectedMetrics.rejected}</span>
                <span class="rounded bg-amber-500/10 px-1.5 py-0.5 text-amber-700 dark:text-amber-300">pending: {selectedMetrics.pending}</span>
              </div>
            </div>
          {/if}
        {/if}
      </div>
    {:else}
      <p class="mt-2 text-muted-foreground">{$t("Applications.pipeline_inspector_empty")}</p>
    {/if}
  </aside>
</div>

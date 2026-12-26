<script lang="ts">
  import { AlertTriangle, Copy, ExternalLink, FileCode2, RefreshCw, Terminal, Trash2 } from "lucide-svelte";
  import Button from "@svadmin/ui/components/ui/button/button.svelte";
  import Input from "@svadmin/ui/components/ui/input/input.svelte";
  import DataPanel from "@svadmin/ui/components/content/DataPanel.svelte";

  interface WorkspaceFileItem {
    path: string;
    size: number;
  }

  interface PreviewTelemetryEvent {
    id?: string;
    kind: string;
    status?: number;
    traceId?: string;
    timestamp: string;
    message: string;
  }

  let {
    previewUrl = $bindable(""),
    iframeSrc,
    showFilesDrawer = false,
    loadingFiles = false,
    workspaceFiles,
    selectedFilePath,
    selectedFileContent,
    showErrorsDrawer = $bindable(true),
    previewEvents,
    onReloadPreview,
    onCopyBridgeSnippet,
    onRefreshWorkspaceFiles,
    onOpenWorkspaceFile,
    onClearTelemetry,
  }: {
    previewUrl: string;
    iframeSrc: string;
    showFilesDrawer?: boolean;
    loadingFiles?: boolean;
    workspaceFiles: WorkspaceFileItem[];
    selectedFilePath: string | null;
    selectedFileContent: string;
    showErrorsDrawer?: boolean;
    previewEvents: PreviewTelemetryEvent[];
    onReloadPreview: () => void;
    onCopyBridgeSnippet: () => void;
    onRefreshWorkspaceFiles: () => void;
    onOpenWorkspaceFile: (path: string) => void;
    onClearTelemetry: () => void;
  } = $props();
</script>

<div class="flex min-h-0 flex-col gap-3 lg:col-span-7">
  <DataPanel padding="none" class="flex min-h-0 flex-1 flex-col overflow-hidden">
    <div class="flex flex-wrap items-center gap-2 border-b border-border/50 px-3 py-2">
      <Input
        type="url"
        bind:value={previewUrl}
        placeholder="https://preview-url or http://127.0.0.1:5173"
        class="min-w-0 flex-1 font-mono text-xs"
      />
      <Button variant="outline" size="sm" type="button" onclick={onReloadPreview} disabled={!iframeSrc} title="Reload preview">
        <RefreshCw class="h-3.5 w-3.5" />
      </Button>
      <Button variant="outline" size="sm" type="button" onclick={onCopyBridgeSnippet} title="Copy Console/Network telemetry bridge script">
        <Copy class="h-3.5 w-3.5" />
        Bridge
      </Button>
      {#if iframeSrc}
        <Button variant="outline" size="sm" href={iframeSrc} target="_blank" rel="noreferrer">
          <ExternalLink class="h-3.5 w-3.5" />
        </Button>
      {/if}
    </div>

    <div class="relative min-h-0 flex-1 bg-background/60">
      {#if iframeSrc}
        <iframe
          title="Live Application Preview"
          src={iframeSrc}
          sandbox="allow-scripts allow-same-origin allow-forms allow-popups"
          class="h-full w-full border-0"
        ></iframe>
      {:else}
        <div class="flex h-full flex-col items-center justify-center gap-2 p-6 text-center text-xs text-muted-foreground">
          <Terminal class="h-6 w-6 opacity-60" />
          <p>Enter a preview URL above (e.g. from <code>supacloud preview</code> or local Vite) to render live preview and capture Console/Network errors.</p>
        </div>
      {/if}
    </div>
  </DataPanel>

  {#if showFilesDrawer}
    <DataPanel padding="none" class="flex max-h-56 flex-col overflow-hidden">
      <div class="flex items-center justify-between border-b border-border/50 px-3 py-2">
        <span class="flex items-center gap-2 text-xs font-semibold uppercase tracking-wider text-muted-foreground">
          <FileCode2 class="h-3.5 w-3.5 text-primary" />
          Workspace Files ({workspaceFiles.length})
        </span>
        <Button variant="ghost" size="sm" type="button" onclick={onRefreshWorkspaceFiles} disabled={loadingFiles}>
          <RefreshCw class={loadingFiles ? "h-3 w-3 animate-spin" : "h-3 w-3"} />
          Refresh
        </Button>
      </div>
      <div class="grid min-h-0 flex-1 grid-cols-12 divide-x divide-border/50">
        <div class="col-span-5 space-y-0.5 overflow-y-auto p-2 font-mono text-[11px]">
          {#if workspaceFiles.length === 0}
            <p class="p-1 text-muted-foreground">No workspace files yet.</p>
          {:else}
            {#each workspaceFiles as file (file.path)}
              <button
                type="button"
                onclick={() => onOpenWorkspaceFile(file.path)}
                class={selectedFilePath === file.path
                  ? "flex w-full items-center justify-between rounded bg-primary/15 px-2 py-1 text-left text-primary"
                  : "flex w-full items-center justify-between rounded px-2 py-1 text-left hover:bg-secondary/60"}
              >
                <span class="truncate">{file.path}</span>
                <span class="ml-2 shrink-0 text-[10px] text-muted-foreground">{file.size}B</span>
              </button>
            {/each}
          {/if}
        </div>
        <div class="col-span-7 overflow-auto bg-background/50 p-2 font-mono text-[11px]">
          {#if selectedFilePath}
            <div class="mb-1 text-[10px] text-muted-foreground">{selectedFilePath}</div>
            <pre class="whitespace-pre-wrap break-words">{selectedFileContent}</pre>
          {:else}
            <p class="text-muted-foreground">Select a file to inspect the active Git workspace tree.</p>
          {/if}
        </div>
      </div>
    </DataPanel>
  {/if}

  <DataPanel padding="none" class="flex flex-col overflow-hidden">
    <div class="flex items-center justify-between border-b border-border/50 px-3 py-2">
      <button
        type="button"
        onclick={() => (showErrorsDrawer = !showErrorsDrawer)}
        class="flex items-center gap-2 text-xs font-semibold uppercase tracking-wider text-muted-foreground"
      >
        <AlertTriangle class={previewEvents.length > 0 ? "h-3.5 w-3.5 text-destructive" : "h-3.5 w-3.5"} />
        Preview Console &amp; Network Errors ({previewEvents.length})
      </button>
      <Button variant="ghost" size="sm" type="button" onclick={onClearTelemetry}>
        <Trash2 class="h-3 w-3" />
        Clear
      </Button>
    </div>

    {#if showErrorsDrawer}
      <div class="max-h-44 space-y-1.5 overflow-y-auto p-3 font-mono text-[11px]">
        {#if previewEvents.length === 0}
          <p class="text-muted-foreground">No Console or Network errors captured from preview.</p>
        {:else}
          {#each previewEvents as ev, idx (ev.id ?? `${ev.timestamp}-${idx}`)}
            <div class="rounded border border-destructive/30 bg-destructive/5 px-2.5 py-1.5 text-destructive">
              <div class="flex flex-wrap items-center gap-2">
                <span class="rounded bg-destructive/15 px-1.5 py-0.5 text-[10px] font-semibold">{ev.kind}</span>
                {#if ev.status !== undefined}
                  <span>HTTP {ev.status}</span>
                {/if}
                {#if ev.traceId}
                  <span class="text-amber-600 dark:text-amber-400">trace:{ev.traceId}</span>
                {/if}
                <span class="ml-auto text-[10px] text-muted-foreground">{ev.timestamp}</span>
              </div>
              <div class="mt-1 break-all">{ev.message}</div>
            </div>
          {/each}
        {/if}
      </div>
    {/if}
  </DataPanel>
</div>

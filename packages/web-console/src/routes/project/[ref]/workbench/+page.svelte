<script lang="ts">
  import { page } from "$app/state";
  import { toast } from "svelte-sonner";
  import {
    AlertTriangle,
    Check,
    Code2,
    Copy,
    ExternalLink,
    FileCode2,
    FolderTree,
    GitBranch,
    History,
    Loader2,
    Play,
    RefreshCw,
    RotateCcw,
    Send,
    ShieldAlert,
    ShieldCheck,
    Sparkles,
    Terminal,
    Trash2,
    Wrench,
  } from "lucide-svelte";
  import { apiClient } from "$lib/api";
  import { parseSseChatDelta } from "$lib/sql-ai-assistant";
  import {
    buildWorkbenchAgentMessages,
    parseAgentFileEdits,
    parsePreviewTelemetryMessage,
    renderPreviewBridgeScript,
    type PreviewTelemetryEvent,
    type WorkbenchActiveCheckpointInfo,
    type WorkbenchChatMessage,
  } from "$lib/workbench-preview-bridge";

  interface SandboxStatus {
    ready: boolean;
    enabled: boolean;
    backend: string | null;
    isolationLevel: string | null;
    reason?: string;
  }

  interface CheckpointItem {
    id: string;
    label: string;
    turnId?: string;
    gitTreeSha: string;
    dbBranchRef: string | null;
    dbCloneStrategy?: string;
    previewUrl: string | null;
    filesChanged: string[];
    createdAt: string;
    status: "active" | "superseded" | "rolled_back";
  }

  interface WorkspaceFileItem {
    path: string;
    size: number;
  }

  const projectRef = $derived(page.params.ref ?? "");
  const sessionId = crypto.randomUUID().slice(0, 12);

  let sandbox = $state<SandboxStatus | null>(null);
  let checkpoints = $state<CheckpointItem[]>([]);
  let previewEvents = $state<PreviewTelemetryEvent[]>([]);
  let previewUrl = $state("");
  let previewReloadNonce = $state(0);
  let autoAttachErrors = $state(true);
  let showErrorsDrawer = $state(true);
  let showFilesDrawer = $state(false);
  let captureDbOnCheckpoint = $state(false);

  let sandboxStderr = $state<string | null>(null);
  let sandboxLastCommand = $state<string | null>(null);
  let runningSandboxCmd = $state<string | null>(null);

  let workspaceFiles = $state<WorkspaceFileItem[]>([]);
  let selectedFilePath = $state<string | null>(null);
  let selectedFileContent = $state("");
  let loadingFiles = $state(false);

  let prompt = $state("");
  let conversation = $state<WorkbenchChatMessage[]>([]);
  let streamingReply = $state("");
  let sending = $state(false);
  let aiUnconfigured = $state(false);
  let chatError = $state<string | null>(null);
  let rollingBackId = $state<string | null>(null);
  let creatingCheckpoint = $state(false);
  let applyingTurnIdx = $state<number | null>(null);

  const activeCheckpoint = $derived<WorkbenchActiveCheckpointInfo | null>(
    checkpoints.find((c) => c.status === "active") ?? checkpoints[0] ?? null,
  );

  const iframeSrc = $derived.by(() => {
    const trimmed = previewUrl.trim();
    if (!trimmed) return "";
    try {
      const url = new URL(trimmed);
      if (url.protocol !== "http:" && url.protocol !== "https:") return "";
      url.searchParams.set("_sc_wb", String(previewReloadNonce));
      url.searchParams.set("_sc_sid", sessionId);
      return url.toString();
    } catch {
      return "";
    }
  });

  const expectedPreviewOrigin = $derived.by(() => {
    try {
      return previewUrl.trim() ? new URL(previewUrl.trim()).origin : "*";
    } catch {
      return "*";
    }
  });

  async function refreshWorkbenchState() {
    if (!projectRef) return;
    try {
      const [statusRes, cpRes, telRes] = await Promise.all([
        apiClient(`/v1/projects/${encodeURIComponent(projectRef)}/workbench/status`),
        apiClient(`/v1/projects/${encodeURIComponent(projectRef)}/workbench/checkpoints`),
        apiClient(`/v1/projects/${encodeURIComponent(projectRef)}/workbench/telemetry?limit=50`),
      ]);
      if (statusRes.ok) {
        const sData = (await statusRes.json()) as { sandbox?: SandboxStatus };
        sandbox = sData.sandbox ?? null;
      }
      if (cpRes.ok) {
        const cData = (await cpRes.json()) as { checkpoints?: CheckpointItem[] };
        checkpoints = Array.isArray(cData.checkpoints) ? cData.checkpoints : [];
        if (!previewUrl) {
          const activeUrl = checkpoints.find((c) => c.previewUrl)?.previewUrl;
          if (activeUrl) previewUrl = activeUrl;
        }
      }
      if (telRes.ok) {
        const tData = (await telRes.json()) as { events?: PreviewTelemetryEvent[] };
        previewEvents = Array.isArray(tData.events) ? tData.events : [];
      }
      if (showFilesDrawer) {
        await refreshWorkspaceFiles();
      }
    } catch {
      // Keep current state when offline/polling
    }
  }

  async function refreshWorkspaceFiles() {
    if (!projectRef || loadingFiles) return;
    loadingFiles = true;
    try {
      const res = await apiClient(`/v1/projects/${encodeURIComponent(projectRef)}/workbench/files`);
      if (res.ok) {
        const data = (await res.json()) as { files?: WorkspaceFileItem[] };
        workspaceFiles = Array.isArray(data.files) ? data.files : [];
        if (selectedFilePath && !workspaceFiles.some((f) => f.path === selectedFilePath)) {
          selectedFilePath = null;
          selectedFileContent = "";
        }
      }
    } catch {
      // Keep current file list
    } finally {
      loadingFiles = false;
    }
  }

  async function openWorkspaceFile(filePath: string) {
    if (!projectRef) return;
    selectedFilePath = filePath;
    try {
      const res = await apiClient(
        `/v1/projects/${encodeURIComponent(projectRef)}/workbench/files/content?path=${encodeURIComponent(filePath)}`,
      );
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = (await res.json()) as { content?: string };
      selectedFileContent = data.content ?? "";
    } catch (err) {
      selectedFileContent = `Failed to read ${filePath}: ${err instanceof Error ? err.message : String(err)}`;
    }
  }

  function toggleFilesDrawer() {
    showFilesDrawer = !showFilesDrawer;
    if (showFilesDrawer) {
      void refreshWorkspaceFiles();
    }
  }

  $effect(() => {
    if (!projectRef) return;
    void refreshWorkbenchState();
  });

  $effect(() => {
    if (typeof window === "undefined" || !projectRef) return;
    const onMessage = (event: MessageEvent) => {
      const parsed = parsePreviewTelemetryMessage(
        event.data,
        event.origin,
        expectedPreviewOrigin,
        sessionId,
      );
      if (!parsed) return;
      previewEvents = [parsed, ...previewEvents].slice(0, 100);
      void apiClient(`/v1/projects/${encodeURIComponent(projectRef)}/workbench/telemetry`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ events: [parsed] }),
      }).catch(() => {});
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  });

  async function sendTurn(overridePrompt?: string) {
    if (sending) return;
    const text = (overridePrompt ?? prompt).trim();
    if (!text) return;
    sending = true;
    aiUnconfigured = false;
    chatError = null;
    streamingReply = "";

    try {
      const messages = buildWorkbenchAgentMessages({
        prompt: text,
        history: conversation,
        previewErrors: autoAttachErrors ? previewEvents : [],
        sandboxStderr: autoAttachErrors ? sandboxStderr : null,
        activeCheckpoint,
        previewUrl: previewUrl.trim() || null,
      });

      const res = await apiClient("/v1/chat/completions", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "text/event-stream, application/json",
        },
        body: JSON.stringify({ messages, stream: true }),
      });

      if (res.status === 503) {
        aiUnconfigured = true;
        return;
      }
      if (!res.ok) {
        const errBody = (await res.json().catch(() => ({}))) as { error?: { message?: string } };
        chatError = errBody.error?.message ?? `HTTP ${res.status}`;
        return;
      }

      const contentType = res.headers.get("content-type") ?? "";
      let assistantText = "";
      if (contentType.includes("text/event-stream") && res.body) {
        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let buffer = "";
        while (true) {
          const { done, value } = await reader.read();
          if (value) {
            buffer += decoder.decode(value, { stream: !done });
            const lines = buffer.split(/\r?\n/);
            buffer = lines.pop() ?? "";
            let finished = false;
            for (const line of lines) {
              const delta = parseSseChatDelta(line);
              if (delta.content) {
                assistantText += delta.content;
                streamingReply = assistantText;
              }
              if (delta.done) {
                finished = true;
                break;
              }
            }
            if (finished) break;
          }
          if (done) break;
        }
      } else {
        const data = (await res.json()) as { choices?: Array<{ message?: { content?: string } }> };
        assistantText = data.choices?.[0]?.message?.content ?? "";
      }

      const edits = parseAgentFileEdits(assistantText);
      conversation = [
        ...conversation,
        { role: "user", content: text },
        {
          role: "assistant",
          content: assistantText,
          appliedFiles: edits.map((e) => e.path),
        },
      ];
      streamingReply = "";
      if (!overridePrompt) prompt = "";
    } catch (err) {
      chatError = err instanceof Error ? err.message : String(err);
    } finally {
      sending = false;
    }
  }

  async function createManualCheckpoint() {
    if (!projectRef || creatingCheckpoint) return;
    creatingCheckpoint = true;
    try {
      const res = await apiClient(`/v1/projects/${encodeURIComponent(projectRef)}/workbench/checkpoints`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          label: `Turn ${Math.floor(conversation.length / 2) + 1} snapshot`,
          preview_url: previewUrl.trim() || null,
          capture_db_branch: captureDbOnCheckpoint,
        }),
      });
      if (!res.ok) {
        const errBody = (await res.json().catch(() => ({}))) as { error?: string };
        throw new Error(errBody.error ?? `HTTP ${res.status}`);
      }
      toast.success("Workspace Git + Checkpoint recorded");
      await refreshWorkbenchState();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Failed to create checkpoint");
    } finally {
      creatingCheckpoint = false;
    }
  }

  async function applyMessageEdits(turnIdx: number) {
    if (!projectRef || applyingTurnIdx !== null) return;
    const msg = conversation[turnIdx];
    if (!msg || msg.role !== "assistant") return;
    const edits = parseAgentFileEdits(msg.content);
    if (edits.length === 0) return;

    applyingTurnIdx = turnIdx;
    try {
      const res = await apiClient(`/v1/projects/${encodeURIComponent(projectRef)}/workbench/files/apply`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          edits: edits.map((e) => ({ path: e.path, content: e.content })),
          label: `Turn ${Math.floor(turnIdx / 2) + 1}: ${edits[0]?.path ?? "edit"}`,
          turn_id: `turn-${turnIdx}`,
          preview_url: previewUrl.trim() || null,
          create_checkpoint: true,
          capture_db_branch: captureDbOnCheckpoint,
        }),
      });
      const data = (await res.json().catch(() => ({}))) as {
        error?: string;
        files_written?: string[];
        checkpoint?: { id?: string } | null;
      };
      if (!res.ok) {
        throw new Error(data.error ?? `HTTP ${res.status}`);
      }
      conversation = conversation.map((item, idx) =>
        idx === turnIdx
          ? { ...item, checkpointId: data.checkpoint?.id }
          : item,
      );
      toast.success(`Applied ${data.files_written?.length ?? edits.length} edit(s) to Git workspace`);
      await refreshWorkbenchState();
      if (showFilesDrawer) {
        await refreshWorkspaceFiles();
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Failed to apply workspace edits");
    } finally {
      applyingTurnIdx = null;
    }
  }

  async function runSandboxVerification(command: string[], label: string) {
    if (!projectRef || runningSandboxCmd) return;
    runningSandboxCmd = label;
    try {
      const res = await apiClient(`/v1/projects/${encodeURIComponent(projectRef)}/workbench/sandbox/exec`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          workspace_dir: projectRef,
          command,
        }),
      });
      const data = (await res.json().catch(() => ({}))) as {
        ok?: boolean;
        exitCode?: number;
        stdout?: string;
        stderr?: string;
        error?: string;
      };
      if (!res.ok) {
        throw new Error(data.error ?? `HTTP ${res.status}`);
      }
      if (data.ok && data.exitCode === 0) {
        sandboxStderr = null;
        sandboxLastCommand = null;
        toast.success(`Sandbox ${label} passed`);
      } else {
        sandboxStderr = [data.stderr, data.stdout].filter(Boolean).join("\n").trim() || `${command.join(" ")} failed with exit ${data.exitCode ?? 1}`;
        sandboxLastCommand = command.join(" ");
        toast.error(`Sandbox ${label} failed (exit ${data.exitCode ?? 1})`);
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      sandboxStderr = msg;
      sandboxLastCommand = command.join(" ");
      toast.error(msg);
    } finally {
      runningSandboxCmd = null;
    }
  }

  async function rollbackCheckpoint(checkpointId: string) {
    if (!projectRef || rollingBackId) return;
    rollingBackId = checkpointId;
    try {
      const res = await apiClient(
        `/v1/projects/${encodeURIComponent(projectRef)}/workbench/checkpoints/${encodeURIComponent(checkpointId)}/rollback`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ create_safety_checkpoint: true }),
        },
      );
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = (await res.json()) as { activePreviewUrl?: string | null };
      if (data.activePreviewUrl) {
        previewUrl = data.activePreviewUrl;
        previewReloadNonce += 1;
      }
      toast.success("Rolled back Code + DB checkpoint");
      await refreshWorkbenchState();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Rollback failed");
    } finally {
      rollingBackId = null;
    }
  }

  async function clearTelemetry() {
    if (!projectRef) return;
    previewEvents = [];
    await apiClient(`/v1/projects/${encodeURIComponent(projectRef)}/workbench/telemetry`, {
      method: "DELETE",
    }).catch(() => {});
  }

  async function copyBridgeSnippet() {
    if (typeof window === "undefined") return;
    const snippet = renderPreviewBridgeScript({
      parentOrigin: window.location.origin,
      sessionId,
    });
    try {
      await navigator.clipboard.writeText(snippet);
      toast.success("Preview telemetry bridge snippet copied");
    } catch {
      toast.error("Failed to copy snippet");
    }
  }
</script>

<div class="flex h-[calc(100vh-4rem)] flex-col gap-3 p-4">
  <!-- Top Status Bar -->
  <div class="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-border/60 bg-card px-4 py-2.5">
    <div class="flex items-center gap-3">
      <div class="flex items-center gap-2 text-sm font-semibold">
        <Sparkles class="h-4 w-4 text-brand" />
        <span>AI Workbench</span>
      </div>

      {#if sandbox?.ready}
        <span class="inline-flex items-center gap-1.5 rounded-full border border-emerald-500/30 bg-emerald-500/10 px-2.5 py-0.5 text-xs font-medium text-emerald-500">
          <ShieldCheck class="h-3.5 w-3.5" />
          Sandbox: {sandbox.backend} ({sandbox.isolationLevel})
        </span>
      {:else}
        <span
          class="inline-flex items-center gap-1.5 rounded-full border border-amber-500/30 bg-amber-500/10 px-2.5 py-0.5 text-xs font-medium text-amber-500"
          title={sandbox?.reason ?? "Isolated container/MicroVM sandbox is disabled"}
        >
          <ShieldAlert class="h-3.5 w-3.5" />
          Sandbox: Fail-Closed (Not Configured)
        </span>
      {/if}

      {#if activeCheckpoint}
        <span class="inline-flex items-center gap-1.5 rounded-full border border-border bg-secondary/50 px-2.5 py-0.5 text-xs text-muted-foreground">
          <GitBranch class="h-3.5 w-3.5 text-brand" />
          {activeCheckpoint.label}
          {#if activeCheckpoint.dbBranchRef}
            · DB: {activeCheckpoint.dbBranchRef}
          {/if}
        </span>
      {/if}
    </div>

    <div class="flex flex-wrap items-center gap-2">
      <label class="flex items-center gap-1.5 text-xs text-muted-foreground cursor-pointer">
        <input type="checkbox" bind:checked={captureDbOnCheckpoint} class="accent-brand" />
        CoW DB Branch
      </label>
      <button
        type="button"
        onclick={toggleFilesDrawer}
        class="inline-flex items-center gap-1.5 rounded-lg border border-border bg-secondary/60 px-2.5 py-1.5 text-xs font-medium hover:bg-secondary"
      >
        <FolderTree class="h-3.5 w-3.5" />
        Files ({workspaceFiles.length})
      </button>
      <button
        type="button"
        onclick={() => void runSandboxVerification(["bun", "run", "check"], "check")}
        disabled={!sandbox?.ready || runningSandboxCmd !== null}
        title={sandbox?.ready ? "Run bun run check inside isolated sandbox" : sandbox?.reason ?? "Sandbox disabled"}
        class="inline-flex items-center gap-1.5 rounded-lg border border-border bg-secondary/60 px-2.5 py-1.5 text-xs font-medium hover:bg-secondary disabled:opacity-50"
      >
        {#if runningSandboxCmd === "check"}
          <Loader2 class="h-3.5 w-3.5 animate-spin" />
        {:else}
          <Wrench class="h-3.5 w-3.5" />
        {/if}
        Run Check
      </button>
      <button
        type="button"
        onclick={() => void runSandboxVerification(["bun", "run", "build"], "build")}
        disabled={!sandbox?.ready || runningSandboxCmd !== null}
        title={sandbox?.ready ? "Run bun run build inside isolated sandbox" : sandbox?.reason ?? "Sandbox disabled"}
        class="inline-flex items-center gap-1.5 rounded-lg border border-border bg-secondary/60 px-2.5 py-1.5 text-xs font-medium hover:bg-secondary disabled:opacity-50"
      >
        {#if runningSandboxCmd === "build"}
          <Loader2 class="h-3.5 w-3.5 animate-spin" />
        {:else}
          <Play class="h-3.5 w-3.5" />
        {/if}
        Run Build
      </button>
      <button
        type="button"
        onclick={createManualCheckpoint}
        disabled={creatingCheckpoint}
        class="inline-flex items-center gap-1.5 rounded-lg border border-border bg-secondary/60 px-3 py-1.5 text-xs font-medium hover:bg-secondary disabled:opacity-50"
      >
        {#if creatingCheckpoint}
          <Loader2 class="h-3.5 w-3.5 animate-spin" />
        {:else}
          <History class="h-3.5 w-3.5" />
        {/if}
        Save Checkpoint
      </button>
    </div>
  </div>

  <!-- Split Workbench -->
  <div class="grid min-h-0 flex-1 grid-cols-1 gap-3 lg:grid-cols-12">
    <!-- Left Column: Agent Chat + Checkpoints -->
    <div class="flex min-h-0 flex-col gap-3 lg:col-span-5">
      <!-- Agent Chat Card -->
      <div class="flex min-h-0 flex-1 flex-col rounded-xl border border-border/60 bg-card">
        <div class="flex items-center justify-between border-b border-border/50 px-4 py-2.5">
          <span class="text-xs font-semibold uppercase tracking-wider text-muted-foreground">Agent Loop</span>
          <label class="flex items-center gap-1.5 text-xs text-muted-foreground cursor-pointer">
            <input type="checkbox" bind:checked={autoAttachErrors} class="accent-brand" />
            Auto-attach Preview Errors ({previewEvents.length})
          </label>
        </div>

        <div class="flex-1 space-y-3 overflow-y-auto p-4 text-sm">
          {#if aiUnconfigured}
            <div class="rounded-lg border border-amber-500/40 bg-amber-500/10 p-3 text-xs text-amber-200">
              AI provider is not configured. Configure <code>ai_api_base</code> and <code>ai_api_key</code> in Platform Settings.
            </div>
          {/if}
          {#if chatError}
            <div class="rounded-lg border border-rose-500/40 bg-rose-500/10 p-3 text-xs text-rose-200">
              {chatError}
            </div>
          {/if}
          {#if conversation.length === 0 && !streamingReply}
            <div class="rounded-lg border border-dashed border-border/70 p-4 text-xs text-muted-foreground">
              Describe the feature, schema change, or UI fix. Captured browser Console/Network errors and trace IDs are attached automatically when enabled.
            </div>
          {/if}

          {#each conversation as msg, idx (idx)}
            <div class={msg.role === "user" ? "ml-8 rounded-xl bg-brand/15 p-3 text-xs" : "mr-4 rounded-xl border border-border/60 bg-secondary/40 p-3 text-xs"}>
              <div class="mb-1 text-[10px] font-semibold uppercase tracking-wider text-muted-foreground">
                {msg.role === "user" ? "You" : "Agent"}
              </div>
              <pre class="whitespace-pre-wrap font-sans leading-relaxed">{msg.content}</pre>
              {#if msg.appliedFiles && msg.appliedFiles.length > 0}
                <div class="mt-2 flex flex-wrap items-center gap-1.5">
                  {#each msg.appliedFiles as filePath (filePath)}
                    <span class="inline-flex items-center gap-1 rounded bg-background/70 px-2 py-0.5 font-mono text-[11px]">
                      <Code2 class="h-3 w-3 text-brand" />
                      {filePath}
                    </span>
                  {/each}
                  {#if msg.checkpointId}
                    <span class="ml-auto inline-flex items-center gap-1 rounded bg-emerald-500/15 px-2 py-0.5 text-[11px] font-medium text-emerald-400">
                      <Check class="h-3 w-3" />
                      Applied ({msg.checkpointId.slice(0, 10)})
                    </span>
                  {:else}
                    <button
                      type="button"
                      onclick={() => void applyMessageEdits(idx)}
                      disabled={applyingTurnIdx !== null}
                      class="ml-auto inline-flex items-center gap-1 rounded border border-brand/40 bg-brand/15 px-2 py-0.5 text-[11px] font-medium text-brand hover:bg-brand/25 disabled:opacity-50"
                    >
                      {#if applyingTurnIdx === idx}
                        <Loader2 class="h-3 w-3 animate-spin" />
                      {:else}
                        <Check class="h-3 w-3" />
                      {/if}
                      Apply {msg.appliedFiles.length} Edit(s) &amp; Checkpoint
                    </button>
                  {/if}
                </div>
              {/if}
            </div>
          {/each}

          {#if streamingReply}
            <div class="mr-4 rounded-xl border border-brand/40 bg-secondary/40 p-3 text-xs">
              <div class="mb-1 text-[10px] font-semibold uppercase tracking-wider text-brand">Agent (streaming)</div>
              <pre class="whitespace-pre-wrap font-sans leading-relaxed">{streamingReply}</pre>
            </div>
          {/if}
        </div>

        {#if previewEvents.length > 0 || sandboxStderr}
          <div class="space-y-1.5 border-t border-border/50 bg-rose-500/5 px-3 py-2">
            {#if previewEvents.length > 0}
              <button
                type="button"
                onclick={() => void sendTurn("Diagnose and fix the captured live preview Console/Network errors.")}
                disabled={sending}
                class="inline-flex w-full items-center justify-center gap-1.5 rounded-lg border border-rose-500/40 bg-rose-500/15 px-3 py-1.5 text-xs font-medium text-rose-300 hover:bg-rose-500/25 disabled:opacity-50"
              >
                <AlertTriangle class="h-3.5 w-3.5" />
                Fix {previewEvents.length} Preview Error(s) with Agent
              </button>
            {/if}
            {#if sandboxStderr}
              <button
                type="button"
                onclick={() => void sendTurn(`Fix the isolated sandbox failure for \`${sandboxLastCommand ?? "build"}\`.`)}
                disabled={sending}
                class="inline-flex w-full items-center justify-center gap-1.5 rounded-lg border border-amber-500/40 bg-amber-500/15 px-3 py-1.5 text-xs font-medium text-amber-200 hover:bg-amber-500/25 disabled:opacity-50"
              >
                <Wrench class="h-3.5 w-3.5" />
                Fix Sandbox Error ({sandboxLastCommand ?? "build"}) with Agent
              </button>
            {/if}
          </div>
        {/if}

        <form
          onsubmit={(e) => {
            e.preventDefault();
            void sendTurn();
          }}
          class="flex gap-2 border-t border-border/50 p-3"
        >
          <input
            type="text"
            bind:value={prompt}
            placeholder="Ask Agent to build, migrate, or fix preview errors..."
            class="flex-1 rounded-lg border border-border bg-background px-3 py-2 text-xs focus:border-brand focus:outline-none"
          />
          <button
            type="submit"
            disabled={sending || !prompt.trim()}
            class="inline-flex items-center gap-1.5 rounded-lg bg-brand px-3.5 py-2 text-xs font-medium text-white hover:opacity-90 disabled:opacity-50"
          >
            {#if sending}
              <Loader2 class="h-3.5 w-3.5 animate-spin" />
            {:else}
              <Send class="h-3.5 w-3.5" />
            {/if}
            Send
          </button>
        </form>
      </div>

      <!-- Checkpoint Time-Travel Timeline -->
      <div class="flex max-h-56 flex-col rounded-xl border border-border/60 bg-card">
        <div class="flex items-center justify-between border-b border-border/50 px-4 py-2">
          <span class="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
            Code + DB Checkpoints ({checkpoints.length})
          </span>
        </div>
        <div class="flex-1 space-y-1.5 overflow-y-auto p-3">
          {#if checkpoints.length === 0}
            <p class="text-xs text-muted-foreground">No checkpoints recorded yet.</p>
          {:else}
            {#each checkpoints as cp (cp.id)}
              <div class="flex items-center justify-between gap-2 rounded-lg border border-border/50 bg-secondary/30 px-2.5 py-2 text-xs">
                <div class="min-w-0">
                  <div class="flex items-center gap-1.5 font-medium">
                    <span class="truncate">{cp.label}</span>
                    {#if cp.status === "active"}
                      <span class="rounded bg-emerald-500/15 px-1.5 py-0.5 text-[10px] text-emerald-400">active</span>
                    {/if}
                  </div>
                  <div class="truncate font-mono text-[10px] text-muted-foreground">
                    tree:{cp.gitTreeSha.slice(0, 8)} · db:{cp.dbBranchRef ?? "none"}
                  </div>
                </div>
                <button
                  type="button"
                  onclick={() => void rollbackCheckpoint(cp.id)}
                  disabled={rollingBackId !== null}
                  class="inline-flex shrink-0 items-center gap-1 rounded border border-border px-2 py-1 text-[11px] hover:bg-secondary disabled:opacity-50"
                >
                  {#if rollingBackId === cp.id}
                    <Loader2 class="h-3 w-3 animate-spin" />
                  {:else}
                    <RotateCcw class="h-3 w-3" />
                  {/if}
                  Rollback
                </button>
              </div>
            {/each}
          {/if}
        </div>
      </div>
    </div>

    <!-- Right Column: Live Preview + Console/Network Error Feedback -->
    <div class="flex min-h-0 flex-col gap-3 lg:col-span-7">
      <div class="flex min-h-0 flex-1 flex-col rounded-xl border border-border/60 bg-card">
        <div class="flex flex-wrap items-center gap-2 border-b border-border/50 px-3 py-2">
          <input
            type="url"
            bind:value={previewUrl}
            placeholder="https://preview-url or http://127.0.0.1:5173"
            class="min-w-0 flex-1 rounded-lg border border-border bg-background px-3 py-1.5 font-mono text-xs focus:border-brand focus:outline-none"
          />
          <button
            type="button"
            onclick={() => (previewReloadNonce += 1)}
            disabled={!iframeSrc}
            class="inline-flex items-center gap-1 rounded-lg border border-border px-2.5 py-1.5 text-xs hover:bg-secondary disabled:opacity-50"
            title="Reload preview"
          >
            <RefreshCw class="h-3.5 w-3.5" />
          </button>
          <button
            type="button"
            onclick={copyBridgeSnippet}
            class="inline-flex items-center gap-1 rounded-lg border border-border px-2.5 py-1.5 text-xs hover:bg-secondary"
            title="Copy Console/Network telemetry bridge script"
          >
            <Copy class="h-3.5 w-3.5" />
            Bridge
          </button>
          {#if iframeSrc}
            <a
              href={iframeSrc}
              target="_blank"
              rel="noreferrer"
              class="inline-flex items-center gap-1 rounded-lg border border-border px-2.5 py-1.5 text-xs hover:bg-secondary"
            >
              <ExternalLink class="h-3.5 w-3.5" />
            </a>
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
      </div>

      {#if showFilesDrawer}
        <!-- Collapsible Agent Git Workspace Files Viewer -->
        <div class="flex max-h-56 flex-col rounded-xl border border-border/60 bg-card">
          <div class="flex items-center justify-between border-b border-border/50 px-3 py-2">
            <span class="flex items-center gap-2 text-xs font-semibold uppercase tracking-wider text-muted-foreground">
              <FileCode2 class="h-3.5 w-3.5 text-brand" />
              Workspace Files ({workspaceFiles.length})
            </span>
            <button
              type="button"
              onclick={() => void refreshWorkspaceFiles()}
              disabled={loadingFiles}
              class="inline-flex items-center gap-1 text-xs text-muted-foreground hover:text-foreground disabled:opacity-50"
            >
              <RefreshCw class={loadingFiles ? "h-3 w-3 animate-spin" : "h-3 w-3"} />
              Refresh
            </button>
          </div>
          <div class="grid min-h-0 flex-1 grid-cols-12 divide-x divide-border/50">
            <div class="col-span-5 space-y-0.5 overflow-y-auto p-2 font-mono text-[11px]">
              {#if workspaceFiles.length === 0}
                <p class="p-1 text-muted-foreground">No workspace files yet.</p>
              {:else}
                {#each workspaceFiles as file (file.path)}
                  <button
                    type="button"
                    onclick={() => void openWorkspaceFile(file.path)}
                    class={selectedFilePath === file.path
                      ? "flex w-full items-center justify-between rounded bg-brand/15 px-2 py-1 text-left text-brand"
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
        </div>
      {/if}

      <!-- Preview Console & Network Error Stream -->
      <div class="flex flex-col rounded-xl border border-border/60 bg-card">
        <div class="flex items-center justify-between border-b border-border/50 px-3 py-2">
          <button
            type="button"
            onclick={() => (showErrorsDrawer = !showErrorsDrawer)}
            class="flex items-center gap-2 text-xs font-semibold uppercase tracking-wider text-muted-foreground"
          >
            <AlertTriangle class={previewEvents.length > 0 ? "h-3.5 w-3.5 text-rose-400" : "h-3.5 w-3.5"} />
            Preview Console &amp; Network Errors ({previewEvents.length})
          </button>
          <button
            type="button"
            onclick={clearTelemetry}
            class="inline-flex items-center gap-1 text-xs text-muted-foreground hover:text-foreground"
          >
            <Trash2 class="h-3 w-3" />
            Clear
          </button>
        </div>

        {#if showErrorsDrawer}
          <div class="max-h-44 space-y-1.5 overflow-y-auto p-3 font-mono text-[11px]">
            {#if previewEvents.length === 0}
              <p class="text-muted-foreground">No Console or Network errors captured from preview.</p>
            {:else}
              {#each previewEvents as ev, idx (ev.id ?? `${ev.timestamp}-${idx}`)}
                <div class="rounded border border-rose-500/30 bg-rose-500/5 px-2.5 py-1.5 text-rose-200">
                  <div class="flex flex-wrap items-center gap-2">
                    <span class="rounded bg-rose-500/20 px-1.5 py-0.5 text-[10px] font-semibold">{ev.kind}</span>
                    {#if ev.status !== undefined}
                      <span>HTTP {ev.status}</span>
                    {/if}
                    {#if ev.traceId}
                      <span class="text-amber-300">trace:{ev.traceId}</span>
                    {/if}
                    <span class="ml-auto text-[10px] text-muted-foreground">{ev.timestamp}</span>
                  </div>
                  <div class="mt-1 break-all">{ev.message}</div>
                </div>
              {/each}
            {/if}
          </div>
        {/if}
      </div>
    </div>
  </div>
</div>

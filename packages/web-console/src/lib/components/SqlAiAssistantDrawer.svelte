<script lang="ts">
  import { t } from "svelte-i18n";
  import { toast } from "svelte-sonner";
  import { Loader2, Sparkles, X, ArrowDownToLine, Replace, Trash2, Copy } from "lucide-svelte";
  import { apiClient } from "$lib/api";
  import {
    buildSqlAssistantMessages,
    extractSqlFromAiResponse,
    parseSseChatDelta,
    type SqlAiMessage,
    type SqlAiPreset,
  } from "$lib/sql-ai-assistant";

  let {
    open = $bindable(false),
    projectRef,
    currentSql = "",
    lastError = null,
    initialPreset,
    initialPrompt,
    extraContext = null,
    onInsertSql,
    onReplaceSql,
  }: {
    open: boolean;
    projectRef: string;
    currentSql?: string;
    lastError?: string | null;
    initialPreset?: SqlAiPreset;
    initialPrompt?: string;
    extraContext?: string | null;
    onInsertSql?: (sql: string) => void;
    onReplaceSql?: (sql: string) => void;
  } = $props();

  let preset = $state<SqlAiPreset>("generate");
  let prompt = $state("");
  let loading = $state(false);
  let streaming = $state(false);
  let unconfigured = $state(false);
  let errorText = $state<string | null>(null);
  let conversation = $state<SqlAiMessage[]>([]);
  let streamingReply = $state("");
  let schemaSummary = $state("");
  let wasOpen = false;

  $effect(() => {
    if (open && !wasOpen) {
      if (initialPreset) preset = initialPreset;
      if (initialPrompt !== undefined) prompt = initialPrompt;
    }
    wasOpen = open;
  });

  $effect(() => {
    if (!open || !projectRef || schemaSummary) return;
    const controller = new AbortController();
    void apiClient(`/v1/projects/${encodeURIComponent(projectRef)}/database/sql`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      signal: controller.signal,
      body: JSON.stringify({
        sql: "SELECT table_schema || '.' || table_name || '(' || string_agg(column_name || ' ' || udt_name, ', ' ORDER BY ordinal_position) || ')' AS sig FROM information_schema.columns WHERE table_schema = 'public' GROUP BY table_schema, table_name ORDER BY table_name LIMIT 25;",
      }),
    })
      .then(async (res) => (res.ok ? ((await res.json()) as { rows?: Array<{ sig?: string }> }) : null))
      .then((payload) => {
        if (!controller.signal.aborted && Array.isArray(payload?.rows)) {
          schemaSummary = payload.rows.map((r) => String(r.sig ?? "")).filter(Boolean).join("\n");
        }
      })
      .catch(() => {});
    return () => controller.abort();
  });

  function clearConversation() {
    conversation = [];
    streamingReply = "";
    errorText = null;
  }

  async function copyMessage(content: string) {
    try {
      await navigator.clipboard.writeText(content);
      toast.success($t("SqlAi.copied"));
    } catch {
      toast.error($t("SchemaCodegen.copy_failed"));
    }
  }

  async function askAssistant() {
    if (loading) return;
    const trimmedPrompt = prompt.trim();
    loading = true;
    streaming = false;
    streamingReply = "";
    unconfigured = false;
    errorText = null;
    try {
      const messages = buildSqlAssistantMessages({
        preset,
        prompt: trimmedPrompt,
        currentSql,
        lastError,
        extraContext: conversation.length === 0 ? extraContext : null,
        schemaSummary: conversation.length === 0 ? schemaSummary : undefined,
        history: conversation,
      });
      const userTurnText = trimmedPrompt || `[${preset}]`;
      const res = await apiClient("/v1/chat/completions", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "text/event-stream, application/json",
        },
        body: JSON.stringify({ messages, stream: true }),
      });
      if (res.status === 503) {
        unconfigured = true;
        return;
      }
      if (!res.ok) {
        const errPayload = (await res.json().catch(() => ({}))) as { error?: { message?: string } };
        errorText = errPayload.error?.message ?? `HTTP ${res.status}`;
        return;
      }

      const contentType = res.headers.get("content-type") ?? "";
      let assistantText = "";

      if (contentType.includes("text/event-stream") && res.body) {
        streaming = true;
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
          if (done) {
            if (buffer.trim()) {
              const delta = parseSseChatDelta(buffer);
              if (delta.content) {
                assistantText += delta.content;
                streamingReply = assistantText;
              }
            }
            break;
          }
        }
      } else {
        const data = (await res.json()) as {
          choices?: Array<{ message?: { content?: string } }>;
          error?: { message?: string };
        };
        if (data.error?.message) {
          errorText = data.error.message;
          return;
        }
        assistantText = data.choices?.[0]?.message?.content ?? "";
      }

      if (!assistantText.trim()) {
        errorText = $t("SqlAi.empty_response");
        return;
      }

      conversation = [
        ...conversation,
        { role: "user", content: userTurnText },
        { role: "assistant", content: assistantText },
      ];
      streamingReply = "";
      prompt = "";
    } catch (err) {
      errorText = err instanceof Error ? err.message : String(err);
    } finally {
      loading = false;
      streaming = false;
    }
  }
</script>

{#if open}
  <div class="fixed inset-0 z-50 flex justify-end bg-black/50" role="dialog" aria-modal="true" aria-label={$t("SqlAi.drawer_title")}>
    <div class="flex h-full w-full max-w-xl flex-col border-l bg-card shadow-xl">
      <div class="flex items-center justify-between border-b px-5 py-4">
        <div>
          <h2 class="flex items-center gap-2 text-base font-semibold">
            <Sparkles class="h-4 w-4 text-brand" />
            {$t("SqlAi.drawer_title")}
          </h2>
          <p class="mt-0.5 text-xs text-muted-foreground">{$t("SqlAi.drawer_subtitle")}</p>
        </div>
        <div class="flex items-center gap-1.5">
          {#if conversation.length > 0}
            <button
              type="button"
              onclick={clearConversation}
              class="inline-flex items-center gap-1 rounded-md border px-2 py-1 text-xs text-muted-foreground hover:bg-muted hover:text-foreground"
            >
              <Trash2 class="h-3.5 w-3.5" />
              {$t("SqlAi.clear_conversation")}
            </button>
          {/if}
          <button
            type="button"
            onclick={() => { open = false; }}
            class="rounded-md border p-1.5 text-muted-foreground hover:bg-muted hover:text-foreground"
            aria-label={$t("Common.close")}
          >
            <X class="h-4 w-4" />
          </button>
        </div>
      </div>

      <div class="flex-1 space-y-4 overflow-y-auto p-5 text-xs">
        <div class="grid grid-cols-2 gap-1.5 sm:grid-cols-5">
          {#each [
            { id: "generate", label: $t("SqlAi.preset_generate") },
            { id: "fix_error", label: $t("SqlAi.preset_fix") },
            { id: "rls_policy", label: $t("SqlAi.preset_rls") },
            { id: "suggest_indexes", label: $t("SqlAi.preset_indexes") },
            { id: "diagnose_trace", label: $t("SqlAi.preset_diagnose_trace") },
          ] as item (item.id)}
            <button
              type="button"
              onclick={() => { preset = item.id as SqlAiPreset; }}
              class="rounded-md border px-2 py-1.5 text-center font-medium transition-colors {preset === item.id ? 'border-brand bg-brand/10 text-brand' : 'bg-background hover:bg-muted'}"
            >
              {item.label}
            </button>
          {/each}
        </div>

        {#if extraContext}
          <div class="rounded-lg border border-sky-500/30 bg-sky-500/5 px-3 py-2 text-[11px] text-sky-700 dark:text-sky-300">
            {$t("SqlAi.trace_context_attached")}
          </div>
        {/if}

        <div class="space-y-1.5">
          <label for="sql-ai-prompt" class="font-medium text-foreground">{$t("SqlAi.prompt_label")}</label>
          <textarea
            id="sql-ai-prompt"
            bind:value={prompt}
            rows={3}
            placeholder={$t("SqlAi.prompt_placeholder")}
            class="w-full rounded-md border bg-background p-2.5 text-xs focus:outline-none focus:ring-1 focus:ring-brand"
          ></textarea>
          {#if lastError}
            <div class="rounded border border-destructive/30 bg-destructive/5 px-2.5 py-1.5 font-mono text-[11px] text-destructive">
              {$t("SqlAi.error_context")}: {lastError}
            </div>
          {/if}
        </div>

        <div class="flex items-center justify-between gap-2">
          <span class="text-[11px] text-muted-foreground">
            {schemaSummary ? $t("SqlAi.schema_loaded") : $t("SqlAi.schema_empty")}
          </span>
          <button
            type="button"
            onclick={askAssistant}
            disabled={loading}
            class="inline-flex items-center gap-1.5 rounded-md bg-brand px-3.5 py-1.5 text-xs font-semibold text-white hover:opacity-95 disabled:opacity-50"
          >
            {#if loading}<Loader2 class="h-3.5 w-3.5 animate-spin" />{:else}<Sparkles class="h-3.5 w-3.5" />{/if}
            {streaming ? $t("SqlAi.streaming") : $t("SqlAi.ask_button")}
          </button>
        </div>

        {#if unconfigured}
          <div class="rounded-lg border border-amber-500/40 bg-amber-500/10 p-3 text-amber-800 dark:text-amber-300">
            <p class="font-medium">{$t("SqlAi.not_configured_title")}</p>
            <p class="mt-1">{$t("SqlAi.not_configured_desc")}</p>
            <a href="/platform/settings" class="mt-2 inline-block font-semibold underline">
              {$t("SqlAi.open_platform_settings")}
            </a>
          </div>
        {:else if errorText}
          <div class="rounded-lg border border-destructive/40 bg-destructive/10 p-3 text-destructive">
            {errorText}
          </div>
        {/if}

        {#each conversation as turn, idx (`turn-${idx}`)}
          {@const turnSql = turn.role === "assistant" ? extractSqlFromAiResponse(turn.content) : ""}
          <div class="space-y-2 rounded-lg border p-3 {turn.role === 'user' ? 'bg-background' : 'bg-muted/20'}">
            <div class="flex flex-wrap items-center justify-between gap-2">
              <span class="font-semibold text-foreground">
                {turn.role === "user" ? $t("SqlAi.user_turn") : $t("SqlAi.assistant_turn")}
              </span>
              {#if turn.role === "assistant"}
                <div class="flex flex-wrap items-center gap-1.5">
                  <button
                    type="button"
                    onclick={() => void copyMessage(turn.content)}
                    class="inline-flex items-center gap-1 rounded border bg-background px-2 py-1 text-[11px] font-medium hover:bg-muted"
                  >
                    <Copy class="h-3 w-3" />
                    {$t("SqlAi.copy_response")}
                  </button>
                  {#if turnSql && onInsertSql}
                    <button
                      type="button"
                      onclick={() => { onInsertSql(turnSql); toast.success($t("SqlAi.inserted")); }}
                      class="inline-flex items-center gap-1 rounded border bg-background px-2 py-1 text-[11px] font-medium hover:bg-muted"
                    >
                      <ArrowDownToLine class="h-3 w-3" />
                      {$t("SqlAi.insert_sql")}
                    </button>
                  {/if}
                  {#if turnSql && onReplaceSql}
                    <button
                      type="button"
                      onclick={() => { onReplaceSql(turnSql); toast.success($t("SqlAi.replaced")); }}
                      class="inline-flex items-center gap-1 rounded border bg-background px-2 py-1 text-[11px] font-medium hover:bg-muted"
                    >
                      <Replace class="h-3 w-3" />
                      {$t("SqlAi.replace_sql")}
                    </button>
                  {/if}
                </div>
              {/if}
            </div>
            {#if turn.role === "user"}
              <p class="whitespace-pre-wrap text-xs text-foreground">{turn.content}</p>
            {:else}
              <pre class="max-h-80 overflow-auto whitespace-pre-wrap rounded bg-zinc-950 p-3 font-mono text-[11px] leading-5 text-zinc-100">{turn.content}</pre>
            {/if}
          </div>
        {/each}

        {#if streamingReply}
          <div class="space-y-2 rounded-lg border border-brand/40 bg-muted/20 p-3">
            <div class="flex items-center justify-between gap-2">
              <span class="font-semibold text-foreground">{$t("SqlAi.streaming")}</span>
              <Loader2 class="h-3.5 w-3.5 animate-spin text-brand" />
            </div>
            <pre class="max-h-80 overflow-auto whitespace-pre-wrap rounded bg-zinc-950 p-3 font-mono text-[11px] leading-5 text-zinc-100">{streamingReply}</pre>
          </div>
        {/if}
      </div>
    </div>
  </div>
{/if}

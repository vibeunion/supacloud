<script lang="ts">
  import { t } from "svelte-i18n";
  import { toast } from "svelte-sonner";
  import { Loader2, Sparkles, ArrowDownToLine, Replace, Trash2, Copy } from "lucide-svelte";
  import Drawer from "@svadmin/ui/components/Drawer.svelte";
  import Button from "@svadmin/ui/components/ui/button/button.svelte";
  import Textarea from "@svadmin/ui/components/ui/textarea/textarea.svelte";
  import FeedbackNotice from "@svadmin/ui/components/content/FeedbackNotice.svelte";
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
    void apiClient(`/v1/projects/${encodeURIComponent(projectRef)}/database/query`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      signal: controller.signal,
      body: JSON.stringify({ sql: "SELECT table_schema || '.' || table_name || '(' || string_agg(column_name || ' ' || udt_name, ', ' ORDER BY ordinal_position) || ')' AS sig FROM information_schema.columns WHERE table_schema = 'public' GROUP BY table_schema, table_name ORDER BY table_name LIMIT 25;",, mode: "read" }),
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

<Drawer bind:open placement="right" width="36rem" footer={false}>
  {#snippet title()}
    <div class="flex w-full items-center justify-between gap-2 pr-2">
      <div>
        <div class="flex items-center gap-2 text-base font-semibold">
          <Sparkles class="h-4 w-4 text-primary" />
          {$t("SqlAi.drawer_title")}
        </div>
        <p class="mt-0.5 text-xs font-normal text-muted-foreground">{$t("SqlAi.drawer_subtitle")}</p>
      </div>
      {#if conversation.length > 0}
        <Button variant="outline" size="sm" type="button" onclick={clearConversation}>
          <Trash2 class="h-3.5 w-3.5" />
          {$t("SqlAi.clear_conversation")}
        </Button>
      {/if}
    </div>
  {/snippet}

  <div class="space-y-4 text-xs">
    <div class="flex flex-wrap gap-1.5">
      {#each [
        { id: "generate", label: $t("SqlAi.preset_generate") },
        { id: "fix_error", label: $t("SqlAi.preset_fix") },
        { id: "rls_policy", label: $t("SqlAi.preset_rls") },
        { id: "suggest_indexes", label: $t("SqlAi.preset_indexes") },
        { id: "diagnose_trace", label: $t("SqlAi.preset_diagnose_trace") },
      ] as item (item.id)}
        <Button
          variant={preset === item.id ? "default" : "outline"}
          size="sm"
          type="button"
          onclick={() => { preset = item.id as SqlAiPreset; }}
        >
          {item.label}
        </Button>
      {/each}
    </div>

    {#if extraContext}
      <FeedbackNotice tone="info" message={$t("SqlAi.trace_context_attached")} />
    {/if}

    <div class="space-y-1.5">
      <label for="sql-ai-prompt" class="block font-medium text-foreground">{$t("SqlAi.prompt_label")}</label>
      <Textarea
        id="sql-ai-prompt"
        bind:value={prompt}
        rows={3}
        placeholder={$t("SqlAi.prompt_placeholder")}
        class="text-xs"
      />
      {#if lastError}
        <FeedbackNotice tone="danger" message={`${$t("SqlAi.error_context")}: ${lastError}`} />
      {/if}
    </div>

    <div class="flex items-center justify-between gap-2">
      <span class="text-[11px] text-muted-foreground">
        {schemaSummary ? $t("SqlAi.schema_loaded") : $t("SqlAi.schema_empty")}
      </span>
      <Button size="sm" type="button" onclick={askAssistant} disabled={loading}>
        {#if loading}<Loader2 class="h-3.5 w-3.5 animate-spin" />{:else}<Sparkles class="h-3.5 w-3.5" />{/if}
        {streaming ? $t("SqlAi.streaming") : $t("SqlAi.ask_button")}
      </Button>
    </div>

    {#if unconfigured}
      <FeedbackNotice tone="warning" message={`${$t("SqlAi.not_configured_title")}: ${$t("SqlAi.not_configured_desc")}`}>
        {#snippet action()}
          <Button variant="outline" size="sm" href="/platform/settings">
            {$t("SqlAi.open_platform_settings")}
          </Button>
        {/snippet}
      </FeedbackNotice>
    {:else if errorText}
      <FeedbackNotice tone="danger" message={errorText} />
    {/if}

    {#each conversation as turn, idx (`turn-${idx}`)}
      {let turnSql = $derived(turn.role === "assistant" ? extractSqlFromAiResponse(turn.content) : "")}
      <div class="space-y-2 rounded-lg border p-3 {turn.role === 'user' ? 'bg-background' : 'bg-muted/20'}">
        <div class="flex flex-wrap items-center justify-between gap-2">
          <span class="font-semibold text-foreground">
            {turn.role === "user" ? $t("SqlAi.user_turn") : $t("SqlAi.assistant_turn")}
          </span>
          {#if turn.role === "assistant"}
            <div class="flex flex-wrap items-center gap-1.5">
              <Button variant="outline" size="sm" type="button" onclick={() => void copyMessage(turn.content)}>
                <Copy class="h-3 w-3" />
                {$t("SqlAi.copy_response")}
              </Button>
              {#if turnSql && onInsertSql}
                <Button variant="outline" size="sm" type="button" onclick={() => { onInsertSql(turnSql); toast.success($t("SqlAi.inserted")); }}>
                  <ArrowDownToLine class="h-3 w-3" />
                  {$t("SqlAi.insert_sql")}
                </Button>
              {/if}
              {#if turnSql && onReplaceSql}
                <Button variant="outline" size="sm" type="button" onclick={() => { onReplaceSql(turnSql); toast.success($t("SqlAi.replaced")); }}>
                  <Replace class="h-3 w-3" />
                  {$t("SqlAi.replace_sql")}
                </Button>
              {/if}
            </div>
          {/if}
        </div>
        {#if turn.role === "user"}
          <p class="whitespace-pre-wrap text-xs text-foreground">{turn.content}</p>
        {:else}
          <pre class="max-h-80 overflow-auto whitespace-pre-wrap rounded border bg-muted/40 p-3 font-mono text-[11px] leading-5">{turn.content}</pre>
        {/if}
      </div>
    {/each}

    {#if streamingReply}
      <div class="space-y-2 rounded-lg border border-primary/40 bg-muted/20 p-3">
        <div class="flex items-center justify-between gap-2">
          <span class="font-semibold text-foreground">{$t("SqlAi.streaming")}</span>
          <Loader2 class="h-3.5 w-3.5 animate-spin text-primary" />
        </div>
        <pre class="max-h-80 overflow-auto whitespace-pre-wrap rounded border bg-muted/40 p-3 font-mono text-[11px] leading-5">{streamingReply}</pre>
      </div>
    {/if}
  </div>
</Drawer>

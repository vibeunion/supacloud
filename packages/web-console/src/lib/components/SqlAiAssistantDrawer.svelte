<script lang="ts">
  import { t } from "svelte-i18n";
  import { toast } from "svelte-sonner";
  import { Loader2, Sparkles, X, ArrowDownToLine, Replace } from "lucide-svelte";
  import { apiClient } from "$lib/api";
  import {
    buildSqlAssistantMessages,
    extractSqlFromAiResponse,
    type SqlAiPreset,
  } from "$lib/sql-ai-assistant";

  let {
    open = $bindable(false),
    projectRef,
    currentSql,
    lastError = null,
    onInsertSql,
    onReplaceSql,
  }: {
    open: boolean;
    projectRef: string;
    currentSql: string;
    lastError?: string | null;
    onInsertSql: (sql: string) => void;
    onReplaceSql: (sql: string) => void;
  } = $props();

  let preset = $state<SqlAiPreset>("generate");
  let prompt = $state("");
  let loading = $state(false);
  let unconfigured = $state(false);
  let errorText = $state<string | null>(null);
  let replyText = $state("");
  let schemaSummary = $state("");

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

  const extractedSql = $derived(replyText ? extractSqlFromAiResponse(replyText) : "");

  async function askAssistant() {
    if (loading) return;
    loading = true;
    unconfigured = false;
    errorText = null;
    try {
      const messages = buildSqlAssistantMessages({
        preset,
        prompt,
        currentSql,
        lastError,
        schemaSummary,
      });
      const res = await apiClient("/v1/chat/completions", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ messages, stream: false }),
      });
      if (res.status === 503) {
        unconfigured = true;
        return;
      }
      const data = (await res.json()) as {
        choices?: Array<{ message?: { content?: string } }>;
        error?: { message?: string };
      };
      if (!res.ok) {
        errorText = data.error?.message ?? `HTTP ${res.status}`;
        return;
      }
      replyText = data.choices?.[0]?.message?.content ?? "";
      if (!replyText) {
        errorText = $t("SqlAi.empty_response");
      }
    } catch (err) {
      errorText = err instanceof Error ? err.message : String(err);
    } finally {
      loading = false;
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
        <button
          type="button"
          onclick={() => { open = false; }}
          class="rounded-md border p-1.5 text-muted-foreground hover:bg-muted hover:text-foreground"
          aria-label={$t("Common.close")}
        >
          <X class="h-4 w-4" />
        </button>
      </div>

      <div class="flex-1 space-y-4 overflow-y-auto p-5 text-xs">
        <div class="grid grid-cols-2 gap-1.5 sm:grid-cols-4">
          {#each [
            { id: "generate", label: $t("SqlAi.preset_generate") },
            { id: "fix_error", label: $t("SqlAi.preset_fix") },
            { id: "rls_policy", label: $t("SqlAi.preset_rls") },
            { id: "suggest_indexes", label: $t("SqlAi.preset_indexes") },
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
            {$t("SqlAi.ask_button")}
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

        {#if replyText}
          <div class="space-y-2 rounded-lg border bg-muted/20 p-3">
            <div class="flex flex-wrap items-center justify-between gap-2">
              <span class="font-semibold text-foreground">{$t("SqlAi.response_title")}</span>
              {#if extractedSql}
                <div class="flex items-center gap-1.5">
                  <button
                    type="button"
                    onclick={() => { onInsertSql(extractedSql); toast.success($t("SqlAi.inserted")); }}
                    class="inline-flex items-center gap-1 rounded border bg-background px-2 py-1 text-[11px] font-medium hover:bg-muted"
                  >
                    <ArrowDownToLine class="h-3 w-3" />
                    {$t("SqlAi.insert_sql")}
                  </button>
                  <button
                    type="button"
                    onclick={() => { onReplaceSql(extractedSql); toast.success($t("SqlAi.replaced")); }}
                    class="inline-flex items-center gap-1 rounded border bg-background px-2 py-1 text-[11px] font-medium hover:bg-muted"
                  >
                    <Replace class="h-3 w-3" />
                    {$t("SqlAi.replace_sql")}
                  </button>
                </div>
              {/if}
            </div>
            <pre class="max-h-80 overflow-auto whitespace-pre-wrap rounded bg-zinc-950 p-3 font-mono text-[11px] leading-5 text-zinc-100">{replyText}</pre>
          </div>
        {/if}
      </div>
    </div>
  </div>
{/if}

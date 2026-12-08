<script lang="ts">
  import { onMount } from "svelte";
  import { apiClient } from "$lib/api";
  import { Save, RefreshCw, Bot, Key, Globe, Cpu, CheckCircle, AlertTriangle, Terminal, Trash2, Shield } from "lucide-svelte";
  import { t } from "svelte-i18n";

  interface SettingItem {
    key: string;
    value: string;
    description: string | null;
    is_secret: boolean;
    configured: boolean;
    updated_at: string;
  }

  interface CliSessionItem {
    id: string;
    username: string;
    scope: "admin" | "project";
    project_ref: string | null;
    label: string;
    created_at: string;
    last_seen_at: string;
    expires_at: string;
    revoked_at: string | null;
    active: boolean;
  }

  // Form state
  let aiApiBase = $state("");
  let aiApiKey = $state("");
  let aiApiKeyConfigured = $state(false);
  let aiModel = $state("");

  // UI state
  let loading = $state(true);
  let saving = $state(false);
  let testing = $state(false);
  let testResult = $state<{ ok: boolean; message: string } | null>(null);
  let saveSuccess = $state(false);
  let loadError = $state("");

  // CLI sessions state
  let cliSessions = $state<CliSessionItem[]>([]);
  let cliSessionsLoading = $state(false);
  let cliSessionsError = $state("");
  let revokingSessionId = $state<string | null>(null);
    
  // Preset providers
  const PROVIDERS = [
    { labelZh: "OpenAI", labelEn: "OpenAI", base: "https://api.openai.com/v1", model: "gpt-4o-mini" },
    { labelZh: "DeepSeek", labelEn: "DeepSeek", base: "https://api.deepseek.com/v1", model: "deepseek-chat" },
    { labelZh: "通义千问", labelEn: "Qwen", base: "https://dashscope.aliyuncs.com/compatible-mode/v1", model: "qwen-plus" },
    { labelZh: "Moonshot", labelEn: "Moonshot", base: "https://api.moonshot.cn/v1", model: "moonshot-v1-8k" },
    { labelZh: "硅基流动", labelEn: "SiliconFlow", base: "https://api.siliconflow.cn/v1", model: "Qwen/Qwen3-8B" },
  ];

  async function loadSettings() {
    loading = true;
    loadError = "";
    try {
      const response = await apiClient("/v1/platform/settings");
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const res = await response.json() as { data?: SettingItem[] };
      const items: SettingItem[] = res.data || [];
      for (const item of items) {
        if (item.key === "ai_api_base") aiApiBase = item.value;
        if (item.key === "ai_api_key") {
          aiApiKey = "";
          aiApiKeyConfigured = item.configured;
        }
        if (item.key === "ai_model") aiModel = item.value;
      }
    } catch (error: unknown) {
      loadError = error instanceof Error ? error.message : String(error);
    } finally {
      loading = false;
    }
  }

  async function saveSettings() {
    saving = true;
    saveSuccess = false;
    const rotatesApiKey = Boolean(aiApiKey);
    try {
      const response = await apiClient("/v1/platform/settings", {
        method: "PUT",
        body: JSON.stringify({
          items: [
            { key: "ai_api_base", value: aiApiBase, description: "AI API Base URL", is_secret: false },
            ...(aiApiKey ? [{ key: "ai_api_key", value: aiApiKey, description: "AI API Key", is_secret: true }] : []),
            { key: "ai_model", value: aiModel, description: "Default AI Model", is_secret: false },
          ],
        }),
      });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      if (rotatesApiKey) {
        aiApiKey = "";
        aiApiKeyConfigured = true;
      }
      saveSuccess = true;
      setTimeout(() => (saveSuccess = false), 3000);
    } catch (err: unknown) {
      alert($t("PlatformSettings.save_failed") + (err instanceof Error ? err.message : String(err)));
    }
    saving = false;
  }

  async function testConnection() {
    testing = true;
    testResult = null;
    try {
      const response = await apiClient("/v1/chat/completions", {
        method: "POST",
        body: JSON.stringify({
          model: aiModel || "gpt-4o-mini",
          messages: [{ role: "user", content: "Say hello in 5 words" }],
          stream: false,
          max_tokens: 30,
        }),
      });
      const res = await response.json() as { choices?: { message?: { content?: string } }[]; error?: { message?: string } };
      if (res?.choices?.[0]?.message?.content) {
        testResult = { ok: true, message: `✅ ${$t("PlatformSettings.connected_successfully_ai_replied")}"${res.choices[0].message.content}"` };
      } else {
        testResult = { ok: false, message: $t("PlatformSettings.unexpected_response_format") + JSON.stringify(res).slice(0, 200) };
      }
    } catch (err: unknown) {
      testResult = { ok: false, message: $t("PlatformSettings.connection_failed") + (err instanceof Error ? err.message : String(err)) };
    }
    testing = false;
  }

  function applyPreset(provider: typeof PROVIDERS[number]) {
    aiApiBase = provider.base;
    aiModel = provider.model;
  }

  async function loadCliSessions() {
    cliSessionsLoading = true;
    cliSessionsError = "";
    try {
      const response = await fetch("/auth/cli/sessions", {
        method: "GET",
        credentials: "include",
        headers: { Accept: "application/json" },
      });
      if (!response.ok) {
        throw new Error(`HTTP ${response.status}`);
      }
      const res = await response.json() as { sessions?: CliSessionItem[] };
      cliSessions = Array.isArray(res.sessions) ? res.sessions : [];
    } catch (error: unknown) {
      cliSessionsError = error instanceof Error ? error.message : String(error);
    } finally {
      cliSessionsLoading = false;
    }
  }

  async function revokeCliSession(id: string) {
    if (revokingSessionId) return;
    revokingSessionId = id;
    cliSessionsError = "";
    try {
      const response = await fetch(`/auth/cli/sessions/${encodeURIComponent(id)}`, {
        method: "DELETE",
        credentials: "include",
        headers: { Accept: "application/json" },
      });
      if (!response.ok) {
        throw new Error(`HTTP ${response.status}`);
      }
      await loadCliSessions();
    } catch (error: unknown) {
      cliSessionsError = error instanceof Error ? error.message : String(error);
    } finally {
      revokingSessionId = null;
    }
  }

  function formatTimestamp(iso: string): string {
    const parsed = new Date(iso);
    return Number.isNaN(parsed.getTime()) ? iso : parsed.toLocaleString();
  }

  onMount(() => {
    void loadSettings();
    void loadCliSessions();
  });
</script>

<div class="max-w-3xl mx-auto space-y-8">
  <!-- Header -->
  <div>
    <h2 class="text-2xl font-bold flex items-center gap-3">
      <div class="w-10 h-10 rounded-xl bg-gradient-to-br from-brand to-purple-600 flex items-center justify-center shadow-lg">
        <Bot size={20} class="text-white" />
      </div>
      {$t("PlatformSettings.ai_service_settings")}
    </h2>
    <p class="text-sm text-muted-foreground mt-2">{$t("PlatformSettings.configure_api_base_url_and")}</p>
  </div>

  {#if loading}
    <div class="flex items-center justify-center py-20 text-muted-foreground">
      <RefreshCw size={20} class="animate-spin mr-2" /> {$t("PlatformSettings.loading_settings")}
    </div>
  {:else if loadError}
    <div class="rounded-xl border border-destructive/30 bg-destructive/5 p-4 text-sm text-destructive">
      {loadError}
    </div>
  {:else}
    <!-- Quick Provider Presets -->
    <div class="space-y-3">
      <span class="text-xs font-semibold text-muted-foreground uppercase tracking-wider">{$t("PlatformSettings.quick_provider_presets")}</span>
      <div class="flex flex-wrap gap-2">
        {#each PROVIDERS as p}
          <button
            onclick={() => applyPreset(p)}
            class="px-4 py-2 text-xs font-medium rounded-xl border transition-all hover:border-brand hover:bg-brand/5 hover:text-brand hover:shadow-sm {aiApiBase === p.base ? 'border-brand bg-brand/10 text-brand shadow-sm' : 'bg-card text-muted-foreground'}"
          >
            {$t("PlatformSettings.provider_" + p.labelEn.toLowerCase())}
          </button>
        {/each}
      </div>
    </div>

    <!-- Form -->
    <div class="space-y-5 rounded-2xl border bg-card p-6 shadow-sm">
      <!-- API Base -->
      <div class="space-y-2">
        <label for="ai-api-base" class="flex items-center gap-2 text-sm font-semibold">
          <Globe size={15} class="text-brand" /> {$t("PlatformSettings.api_base_url")}
        </label>
        <input
          id="ai-api-base"
          bind:value={aiApiBase}
          class="w-full px-4 py-2.5 text-sm font-mono rounded-xl border bg-background focus:outline-none focus:ring-2 focus:ring-brand/50 transition-shadow"
          placeholder="https://api.openai.com/v1"
        />
        <p class="text-[11px] text-muted-foreground">{$t("PlatformSettings.openaicompatible_chat_completions_base_url")}</p>
      </div>

      <!-- API Key -->
      <div class="space-y-2">
        <label for="ai-api-key" class="flex items-center gap-2 text-sm font-semibold">
          <Key size={15} class="text-amber-500" /> {$t("PlatformSettings.api_key")}
        </label>
        <input
          id="ai-api-key"
          type="password"
          bind:value={aiApiKey}
          class="w-full px-4 py-2.5 text-sm font-mono rounded-xl border bg-background focus:outline-none focus:ring-2 focus:ring-brand/50 transition-shadow"
          placeholder={aiApiKeyConfigured ? "******** (unchanged)" : "sk-..."}
        />
        <p class="text-[11px] text-muted-foreground">{$t("PlatformSettings.keys_are_stored_only_in")}</p>
      </div>

      <!-- Model -->
      <div class="space-y-2">
        <label for="ai-model" class="flex items-center gap-2 text-sm font-semibold">
          <Cpu size={15} class="text-purple-500" /> {$t("PlatformSettings.default_model")}
        </label>
        <input
          id="ai-model"
          bind:value={aiModel}
          class="w-full px-4 py-2.5 text-sm font-mono rounded-xl border bg-background focus:outline-none focus:ring-2 focus:ring-brand/50 transition-shadow"
          placeholder="gpt-4o-mini"
        />
        <p class="text-[11px] text-muted-foreground">{$t("PlatformSettings.model_identifier_used_by_the")}</p>
      </div>
    </div>

    <!-- Action buttons -->
    <div class="flex items-center gap-3">
      <button
        onclick={saveSettings}
        disabled={saving}
        class="flex items-center gap-2 px-6 py-2.5 text-sm font-semibold rounded-xl bg-brand text-white shadow-md hover:shadow-lg hover:brightness-110 transition-all disabled:opacity-50"
      >
        {#if saving}
          <RefreshCw size={16} class="animate-spin" />
        {:else if saveSuccess}
          <CheckCircle size={16} />
        {:else}
          <Save size={16} />
        {/if}
        {saveSuccess ? $t("PlatformSettings.saved") : $t("PlatformSettings.save_settings")}
      </button>

      <button
        onclick={testConnection}
        disabled={testing || !aiApiBase}
        class="flex items-center gap-2 px-6 py-2.5 text-sm font-semibold rounded-xl border hover:bg-muted/50 transition-all disabled:opacity-50"
      >
        {#if testing}
          <RefreshCw size={16} class="animate-spin" />
        {:else}
          <Bot size={16} />
        {/if}
        {$t("PlatformSettings.test_connection")}
      </button>
    </div>

    <!-- Test Result -->
    {#if testResult}
      <div class="rounded-xl border p-4 text-sm {testResult.ok ? 'border-green-500/30 bg-green-500/5 text-green-700 dark:text-green-400' : 'border-red-500/30 bg-red-500/5 text-red-700 dark:text-red-400'}">
        <div class="flex items-start gap-2">
          {#if testResult.ok}
            <CheckCircle size={16} class="shrink-0 mt-0.5" />
          {:else}
            <AlertTriangle size={16} class="shrink-0 mt-0.5" />
          {/if}
          <span>{testResult.message}</span>
        </div>
      </div>
    {/if}
  {/if}

  <!-- CLI Sessions Management -->
  <div class="pt-4 border-t space-y-5">
    <div class="flex items-start justify-between gap-4">
      <div>
        <h3 class="text-xl font-bold flex items-center gap-3">
          <div class="w-9 h-9 rounded-xl bg-gradient-to-br from-emerald-500 to-teal-600 flex items-center justify-center shadow-md">
            <Terminal size={18} class="text-white" />
          </div>
          {$t("PlatformSettings.cli_sessions_title") || "CLI 登录会话"}
        </h3>
        <p class="text-sm text-muted-foreground mt-1.5">
          {$t("PlatformSettings.cli_sessions_desc") || "查看并管理通过 `supacloud login` 或 `supacloud-admin login` 签发的长期访问会话，支持一键吊销。"}
        </p>
      </div>
      <button
        type="button"
        onclick={loadCliSessions}
        disabled={cliSessionsLoading}
        class="flex items-center gap-1.5 px-3 py-2 text-xs font-medium rounded-xl border hover:bg-muted/50 transition-all disabled:opacity-50"
      >
        <RefreshCw size={14} class={cliSessionsLoading ? "animate-spin" : ""} />
        {$t("PlatformSettings.cli_sessions_refresh") || "刷新"}
      </button>
    </div>

    {#if cliSessionsError}
      <div class="rounded-xl border border-destructive/30 bg-destructive/5 p-3 text-xs text-destructive">
        {cliSessionsError}
      </div>
    {/if}

    <div class="rounded-2xl border bg-card shadow-sm overflow-hidden">
      {#if cliSessionsLoading && cliSessions.length === 0}
        <div class="flex items-center justify-center py-10 text-sm text-muted-foreground">
          <RefreshCw size={16} class="animate-spin mr-2" />
          {$t("PlatformSettings.cli_sessions_loading") || "正在加载 CLI 会话..."}
        </div>
      {:else if cliSessions.length === 0}
        <div class="py-10 px-6 text-center text-sm text-muted-foreground">
          {$t("PlatformSettings.cli_sessions_empty") || "暂无已记录的 CLI 会话。"}
        </div>
      {:else}
        <div class="divide-y">
          {#each cliSessions as session (session.id)}
            <div class="p-4 flex items-center justify-between gap-4">
              <div class="min-w-0 space-y-1">
                <div class="flex items-center gap-2 flex-wrap">
                  <span class="font-semibold text-sm truncate">
                    {session.label || session.username || "CLI Session"}
                  </span>
                  <span class="inline-flex items-center gap-1 px-2 py-0.5 text-[11px] font-medium rounded-full {session.scope === 'admin' ? 'bg-purple-500/10 text-purple-600 dark:text-purple-400' : 'bg-blue-500/10 text-blue-600 dark:text-blue-400'}">
                    <Shield size={11} />
                    {session.scope === "admin" ? "admin" : `project: ${session.project_ref ?? "-"}`}
                  </span>
                  <span class="px-2 py-0.5 text-[11px] font-medium rounded-full {session.active ? 'bg-emerald-500/10 text-emerald-600 dark:text-emerald-400' : 'bg-zinc-500/10 text-zinc-500'}">
                    {session.active
                      ? ($t("PlatformSettings.cli_session_active") || "有效")
                      : ($t("PlatformSettings.cli_session_revoked") || "已吊销")}
                  </span>
                </div>
                <div class="text-xs text-muted-foreground flex flex-wrap gap-x-4 gap-y-1">
                  <span>{$t("PlatformSettings.cli_session_user") || "用户"}: {session.username}</span>
                  <span>{$t("PlatformSettings.cli_session_last_seen") || "最近使用"}: {formatTimestamp(session.last_seen_at)}</span>
                  <span>{$t("PlatformSettings.cli_session_expires") || "到期时间"}: {formatTimestamp(session.expires_at)}</span>
                </div>
              </div>
              {#if session.active}
                <button
                  type="button"
                  onclick={() => revokeCliSession(session.id)}
                  disabled={revokingSessionId === session.id}
                  class="shrink-0 flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-lg border border-destructive/30 text-destructive hover:bg-destructive/10 transition-colors disabled:opacity-50"
                >
                  <Trash2 size={13} />
                  {$t("PlatformSettings.cli_session_revoke") || "吊销"}
                </button>
              {/if}
            </div>
          {/each}
        </div>
      {/if}
    </div>
  </div>
</div>

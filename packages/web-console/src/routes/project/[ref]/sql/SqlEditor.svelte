<script lang="ts">
  import { apiClient } from "$lib/api";
  import {
    DatabaseSqlError,
    readDatabaseSqlCancellationResponse,
    readDatabaseSqlResponse,
  } from "$lib/database-sql-response";
  import { isSqlTabNameAvailable, nextSqlTabName } from "$lib/sql-tab-names";
  import { parseSqlEditorDrafts, serializeSqlEditorDrafts, sqlRowsToCsv, wrapSqlWithRole } from "$lib/sql-editor-drafts";
  import { requestValidatedJson } from "$lib/validated-json";
  import { decodeNotebook, decodeNotebookPage, notebookResponseStatus, type NotebookSummary } from "$lib/sql-notebooks";
  import { toast } from "svelte-sonner";

  import { onMount } from "svelte";
  import { t } from "svelte-i18n";
  import { Loader2, Play, Database, History, Shield, ChevronDown, Microscope, ChevronRight, Plus, X, CheckCircle2, Download, Save, FolderOpen, Trash2, Upload, RefreshCw, Sparkles, GitFork, Activity, Code2 } from "lucide-svelte";
  import { createMutation } from "@tanstack/svelte-query";
  import SqlExplorer from "./SqlExplorer.svelte";
  import SchemaCodegenDrawer from "$lib/components/SchemaCodegenDrawer.svelte";
  import SqlAiAssistantDrawer from "$lib/components/SqlAiAssistantDrawer.svelte";
  import { parseCreateTableSql, type CodegenTableSpec } from "$lib/schema-codegen";

  import NativeCustomizableSelect from "@svadmin/ui/components/NativeCustomizableSelect.svelte";
  import SqlEditorHeader from "./SqlEditorHeader.svelte";
  import SqlResultsPane from "./SqlResultsPane.svelte";
  import MonacoEditor from "$lib/components/MonacoEditor.svelte";
  import type { QueryTab } from "./sql-templates";

  interface SqlMutationVariables {
    rawSql: string;
    role: string;
    projectRef: string;
    explainMode: boolean;
    tabId: string;
    queryId: string;
    startedAt: number;
  }

  let tabs = $state<QueryTab[]>([]);
  let showExplorer = $state(false);
  let activeTabId = $state("");
  let isSaving = $state(false);
  let saveFailed = $state(false);
  let isCancelling = $state(false);
  let saveTimeout: ReturnType<typeof setTimeout> | undefined;
  let elapsedTimer: ReturnType<typeof setInterval> | undefined;
  let elapsedMs = $state(0);
  let activeQuery = $state<Pick<SqlMutationVariables, "tabId" | "queryId" | "startedAt" | "projectRef"> | null>(null);
  type NotebookBinding = { id: string; name: string; revision: number };
  let notebooks = $state<NotebookSummary[]>([]);
  let notebookBindings = $state<Record<string, NotebookBinding>>({});
  let selectedNotebookId = $state("");
  let notebooksLoading = $state(false);
  let notebookOperation = $state(0);
  let notebookBusy = $state(false);
  let notebookDelete = $state<NotebookBinding | null>(null);
  let nextNotebookOffset = $state<number | null>(null);
  let notebookError = $state<string | null>(null);
  let importInput: HTMLInputElement;
  const notebookController = new AbortController();

  // Explain mode state
  let explainMode = $state(false);

  // Role Impersonation & Templates state
  let selectedRole = $state("postgres");
  let showRoleMenu = $state(false);
  let showTemplateMenu = $state(false);
  let customRoleInput = $state("");
  let showCustomInput = $state(false);
  let showCodegenDrawer = $state(false);
  let codegenSpecs = $state<CodegenTableSpec[]>([]);
  let showAiAssistantDrawer = $state(false);

  function insertSqlFromAi(snippet: string) {
    if (!activeTab) return;
    const prefix = activeTab.sql.trimEnd();
    const nextSql = prefix ? `${prefix}\n\n${snippet}` : snippet;
    tabs = tabs.map((tb) => (tb.id === activeTab.id ? { ...tb, sql: nextSql } : tb));
  }

  function replaceSqlFromAi(snippet: string) {
    if (!activeTab) return;
    tabs = tabs.map((tb) => (tb.id === activeTab.id ? { ...tb, sql: snippet } : tb));
  }

  function openSqlCodegen() {
    const sql = activeTab?.sql ?? "";
    const parsed = parseCreateTableSql(sql);
    if (parsed.length === 0) {
      toast.info($t("Codegen.no_create_table_in_sql"));
    }
    codegenSpecs = parsed;
    showCodegenDrawer = true;
  }


  const PRESET_ROLES = ["postgres", "anon", "authenticated", "service_role"];
  const ROLE_LABEL_KEYS: Record<string, string> = {
    postgres: "SqlEditor.role_default",
    anon: "SqlEditor.role_anon",
    authenticated: "SqlEditor.role_authenticated",
    service_role: "SqlEditor.role_service",
  };

  let { projectRef }: { projectRef: string } = $props();
  let disposed = false;
  const storageKey = $derived(`supacloud_${projectRef}_sql_tabs`);
  const isImpersonating = $derived(selectedRole !== "postgres");
  const activeTab = $derived(tabs.find(tb => tb.id === activeTabId));

  function createTab(name?: string, sqlContent?: string): QueryTab {
    const id = `tab_${crypto.randomUUID()}`;
    return {
      id,
      name: name?.trim() || nextSqlTabName(tabs, $t("SqlEditor.untitled_query")),
      sql: sqlContent || "",
      results: null,
      error: null,
      explainResults: null,
      command: null,
      statementCount: null,
      rowCount: null,
      durationMs: null,
      notebookTitle: "",
    };
  }

  /** Format a cell value for display (Supabase Studio style) */
  function formatCellValue(value: unknown): string {
    if (value === null || value === undefined) return 'NULL';
    if (typeof value === 'boolean') return value ? 'true' : 'false';
    if (typeof value === 'object') {
      try { return JSON.stringify(value, null, 0); } catch { return String(value); }
    }
    return String(value);
  }

  /** Get CSS class for cell value type (dark-mode safe) */
  function getCellClass(value: unknown): string {
    if (value === null || value === undefined) return 'text-muted-foreground italic opacity-50';
    if (typeof value === 'boolean') return 'text-amber-600 dark:text-amber-400';
    if (typeof value === 'number') return 'text-blue-600 dark:text-blue-400';
    return '';
  }

  function addTab() {
    const tab = createTab();
    tabs = [...tabs, tab];
    activeTabId = tab.id;
  }

  function closeTab(id: string) {
    if (tabs.length <= 1) return;
    const idx = tabs.findIndex(tb => tb.id === id);
    if (idx < 0) return;
    tabs = tabs.filter(tb => tb.id !== id);
    notebookBindings = Object.fromEntries(Object.entries(notebookBindings).filter(([tabId]) => tabId !== id));
    if (activeTabId === id) {
      activeTabId = tabs[Math.max(0, idx - 1)]?.id ?? "";
    }
  }

  onMount(() => {
    // Load saved tabs
    try {
      const saved = localStorage.getItem(storageKey);
      if (saved) {
        const parsed: unknown = JSON.parse(saved);
        const drafts = parseSqlEditorDrafts(parsed);
        notebookBindings = Object.fromEntries(drafts.flatMap(draft => draft.notebook ? [[draft.id, draft.notebook]] : []));
        tabs = drafts.map(({ notebook: _notebook, ...draft }) => ({ ...createTab(), ...draft }));
        activeTabId = tabs[0]?.id ?? "";
      } else {
        throw new Error("empty");
      }
    } catch {
      const initial = createTab();
      // Try migrate old single draft
      const oldKey = `supacloud_${projectRef}_sql_draft`;
      try {
        const oldDraft = localStorage.getItem(oldKey);
        if (oldDraft) initial.sql = oldDraft;
      } catch { /* The editor remains usable when browser storage is unavailable. */ }
      tabs = [initial];
      activeTabId = initial.id;
    }
    try {
      const searchParams = typeof window !== "undefined" ? new URLSearchParams(window.location.search) : null;
      const incomingSql = searchParams?.get("sql")?.trim();
      const incomingName = searchParams?.get("name")?.trim();
      if (incomingSql) {
        const existing = tabs.find((tb) => tb.sql.trim() === incomingSql);
        if (existing) {
          activeTabId = existing.id;
        } else {
          const prefilled = createTab(incomingName || undefined, incomingSql);
          tabs = [...tabs, prefilled];
          activeTabId = prefilled.id;
        }
      }
    } catch { /* Ignore malformed query parameters. */ }
    void loadNotebookList(false);

    function handleClickOutside(e: MouseEvent) {
      const target = e.target;
      if (!(target instanceof Element) || !target.closest(".role-menu-container")) {
        showRoleMenu = false;
        showCustomInput = false;
      }
      if (!(target instanceof Element) || !target.closest(".template-menu-container")) {
        showTemplateMenu = false;
      }
    }
    document.addEventListener("click", handleClickOutside);
    return () => {
      disposed = true;
      notebookController.abort();
      document.removeEventListener("click", handleClickOutside);
      clearTimeout(saveTimeout);
      clearInterval(elapsedTimer);
      if (tabs.length) {
        try { localStorage.setItem(storageKey, draftSnapshot()); } catch { /* Storage is optional. */ }
      }
    };
  });

  function draftSnapshot(): string {
    return serializeSqlEditorDrafts(tabs.map(tab => ({ ...tab, notebook: notebookBindings[tab.id] })));
  }

  function saveTabs(key: string, snapshot: string) {
    isSaving = true;
    clearTimeout(saveTimeout);
    saveTimeout = setTimeout(() => {
      try {
        localStorage.setItem(key, snapshot);
        saveFailed = false;
      } catch {
        saveFailed = true;
        toast.error($t("SqlEditor.save_failed"));
      } finally {
        isSaving = false;
      }
    }, 1000);
  }

  $effect(() => {
    if (tabs.length > 0) saveTabs(storageKey, draftSnapshot());
  });

  function formatDuration(durationMs: number): string {
    if (durationMs < 1000) return `${Math.round(durationMs)} ms`;
    return `${(durationMs / 1000).toFixed(durationMs < 10_000 ? 2 : 1)} s`;
  }

  function startElapsedTimer(): void {
    clearInterval(elapsedTimer);
    elapsedMs = 0;
    elapsedTimer = setInterval(() => {
      if (activeQuery) elapsedMs = performance.now() - activeQuery.startedAt;
    }, 100);
  }

  function stopElapsedTimer(): void {
    clearInterval(elapsedTimer);
    elapsedTimer = undefined;
  }

  function exportToCsv() {
    if (!activeTab?.results || activeTab.results.length === 0) return;

    const csvContent = sqlRowsToCsv(activeTab.results);

    // Add BOM for Excel UTF-8 compatibility
    const blob = new Blob(['\uFEFF' + csvContent], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = `results_${projectRef}_${Date.now()}.csv`;
    link.style.display = 'none';
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    URL.revokeObjectURL(url);
  }

  function notebookRequest<T>(url: string, decode: (value: unknown) => T, options: RequestInit = {}): Promise<T> {
    return requestValidatedJson(url, apiClient, (value, status) => {
      notebookResponseStatus(value, status);
      return decode(value);
    }, { ...options, signal: notebookController.signal }, { statuses: [200, 201, 409], maxBytes: 6_100_000 });
  }

  async function loadNotebookList(showToast = false, offset = 0): Promise<void> {
    const operation = ++notebookOperation;
    const requestProjectRef = projectRef;
    notebooksLoading = true;
    notebookError = null;
    try {
      const next = await notebookRequest(`/v1/projects/${encodeURIComponent(requestProjectRef)}/notebooks?offset=${offset}`,
        value => decodeNotebookPage(value, requestProjectRef));
      if (disposed || operation !== notebookOperation || requestProjectRef !== projectRef) return;
      notebooks = offset ? [...new Map([...notebooks, ...next.items].map(item => [item.id, item])).values()] : next.items;
      nextNotebookOffset = next.next_offset;
      if (showToast) toast.success($t("SqlEditor.notebook_loaded_count", { values: { count: notebooks.length } }));
    } catch (cause) {
      if (!disposed && operation === notebookOperation && requestProjectRef === projectRef) {
        notebookError = cause instanceof Error ? cause.message : $t("SqlEditor.notebook_list_failed");
      }
    } finally {
      if (!disposed && operation === notebookOperation && requestProjectRef === projectRef) notebooksLoading = false;
    }
  }

  async function saveNotebook(asNew = false): Promise<void> {
    const tab = activeTab;
    if (!tab || notebookBusy) return;
    const targetTabId = tab.id;
    const requestProjectRef = projectRef;
    const binding = asNew ? undefined : notebookBindings[targetTabId];
    const name = tab.notebookTitle.trim() || binding?.name || tab.name;
    if (!name) return;
    if (new TextEncoder().encode(tab.sql).byteLength > 1_000_000) {
      toast.error($t("SqlEditor.notebook_size_limit"));
      return;
    }
    notebookBusy = true;
    try {
      const payload = await notebookRequest(
        binding
          ? `/v1/projects/${encodeURIComponent(requestProjectRef)}/notebooks/${encodeURIComponent(binding.id)}`
          : `/v1/projects/${encodeURIComponent(requestProjectRef)}/notebooks`,
        value => decodeNotebook(value, requestProjectRef, binding?.id), {
          method: binding ? "PUT" : "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(binding
            ? { name, content: tab.sql, expected_revision: binding.revision }
            : { name, content: tab.sql }),
        },
      );
      const nextBinding = { id: payload.id, name: payload.name, revision: payload.revision };
      if (disposed || requestProjectRef !== projectRef) return;
      if (tabs.some(item => item.id === targetTabId)) {
        notebookBindings = { ...notebookBindings, [targetTabId]: nextBinding };
        tabs = tabs.map(item => item.id === targetTabId ? { ...item, notebookTitle: nextBinding.name } : item);
      }
      await loadNotebookList(false);
      if (!disposed) toast.success($t("SqlEditor.notebook_saved"));
    } catch (cause) {
      if (!disposed) toast.error(cause instanceof Error ? cause.message : $t("SqlEditor.notebook_save_failed"));
    } finally { if (!disposed) notebookBusy = false; }
  }

  async function loadNotebook(): Promise<void> {
    if (notebookBusy) return;
    const summary = notebooks.find((item) => item.id === selectedNotebookId);
    if (!summary) {
      toast.error($t("SqlEditor.notebook_select_required"));
      return;
    }
    const requestProjectRef = projectRef;
    const sourceTab = activeTabId;
    notebookBusy = true;
    try {
      const payload = await notebookRequest(
        `/v1/projects/${encodeURIComponent(requestProjectRef)}/notebooks/${encodeURIComponent(summary.id)}`,
        value => decodeNotebook(value, requestProjectRef, summary.id));
      if (disposed || requestProjectRef !== projectRef) return;
      const tab = createTab(payload.name, payload.content);
      tab.notebookTitle = payload.name;
      tabs = [...tabs, tab];
      if (activeTabId === sourceTab) activeTabId = tab.id;
      notebookBindings = {
        ...notebookBindings,
        [tab.id]: { id: summary.id, name: payload.name, revision: payload.revision },
      };
      toast.success($t("SqlEditor.notebook_loaded"));
    } catch (cause) {
      if (!disposed) toast.error(cause instanceof Error ? cause.message : $t("SqlEditor.notebook_load_failed"));
    } finally { if (!disposed) notebookBusy = false; }
  }

  async function downloadNotebook(): Promise<void> {
    const tab = activeTab;
    if (!tab) return;
    try {
      const blob = new Blob([tab.sql], { type: "text/plain;charset=utf-8" });
      const url = URL.createObjectURL(blob);
      const anchor = document.createElement("a");
      anchor.href = url;
      anchor.download = `${tab.notebookTitle || tab.name || "notebook"}.sql`;
      anchor.click();
      URL.revokeObjectURL(url);
    } catch (cause) {
      toast.error(cause instanceof Error ? cause.message : $t("SqlEditor.notebook_download_failed"));
    }
  }

  async function deleteNotebook(): Promise<void> {
    const binding = notebookDelete;
    if (!binding || notebookBusy) return;
    const ref = projectRef;
    notebookBusy = true;
    try {
      await notebookRequest(`/v1/projects/${encodeURIComponent(ref)}/notebooks/${encodeURIComponent(binding.id)}`, value => {
        if (!value || typeof value !== "object" || !("deleted" in value) || value.deleted !== true) throw new Error($t("SqlEditor.notebook_delete_failed"));
      }, {
        method: "DELETE",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ expected_revision: binding.revision }),
      });
      if (disposed || ref !== projectRef) return;
      notebookBindings = Object.fromEntries(Object.entries(notebookBindings).filter(([, item]) => item.id !== binding.id));
      notebookDelete = null;
      selectedNotebookId = "";
      await loadNotebookList(false);
      if (!disposed) toast.success($t("SqlEditor.notebook_deleted"));
    } catch (cause) {
      if (!disposed) toast.error(cause instanceof Error ? cause.message : $t("SqlEditor.notebook_delete_failed"));
    } finally { if (!disposed) notebookBusy = false; }
  }

  async function importNotebook(event: Event): Promise<void> {
    const input = event.currentTarget;
    if (!(input instanceof HTMLInputElement)) return;
    const file = input.files?.[0];
    input.value = "";
    if (!file) return;
    if (file.size > 1_000_000 || !file.name.toLowerCase().endsWith(".sql")) {
      toast.error($t("SqlEditor.notebook_import_limit"));
      return;
    }
    const ref = projectRef;
    try {
      const text = new TextDecoder("utf-8", { fatal: true }).decode(await file.arrayBuffer());
      if (disposed || ref !== projectRef) return;
      const tab = createTab(file.name.replace(/\.sql$/i, ""), text);
      tab.notebookTitle = tab.name;
      tabs = [...tabs, tab];
      activeTabId = tab.id;
    } catch { if (!disposed) toast.error($t("SqlEditor.notebook_import_encoding")); }
  }

  const runQueryMutation = createMutation(() => ({
    retry: false,
    mutationFn: async ({ rawSql, role, projectRef, explainMode, queryId }: SqlMutationVariables) => {
      let queryToRun = rawSql;
      if (explainMode) {
        queryToRun = `EXPLAIN (ANALYZE, COSTS, VERBOSE, FORMAT TEXT) ${rawSql}`;
      }
      const wrappedSql = wrapSqlWithRole(queryToRun, role);
      const res = await apiClient(`/v1/projects/${projectRef}/database/query`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ sql: wrappedSql, mode: "migration", query_id: queryId }),
        timeoutMs: 0,
      });
      return readDatabaseSqlResponse(res);
    },
    onMutate: (variables) => {
      if (disposed) return;
      activeQuery = variables;
      isCancelling = false;
      tabs = tabs.map(tab => tab.id === variables.tabId
        ? { ...tab, error: null, durationMs: null }
        : tab);
      startElapsedTimer();
    },
    onSuccess: (result, variables) => {
      if (disposed) return;
      tabs = tabs.map(tb => {
        if (tb.id !== variables.tabId) return tb;
        if (variables.explainMode) {
          return { ...tb, explainResults: result.rows, results: null, error: null, command: result.command, statementCount: result.statementCount, rowCount: result.rowCount, durationMs: result.durationMs };
        } else {
          return { ...tb, results: result.rows, explainResults: null, error: null, command: result.command, statementCount: result.statementCount, rowCount: result.rowCount, durationMs: result.durationMs };
        }
      });
    },
    onError: (error: unknown, variables) => {
      if (disposed) return;
      const durationMs = error instanceof DatabaseSqlError && error.durationMs !== null
        ? error.durationMs
        : Math.max(0, Math.round(performance.now() - variables.startedAt));
      const message = error instanceof DatabaseSqlError && error.code === "QUERY_CANCELLED"
        ? $t("SqlEditor.query_cancelled")
        : error instanceof Error ? error.message : String(error);
      tabs = tabs.map(tab => tab.id === variables.tabId
        ? { ...tab, error: message, results: null, explainResults: null, command: null, statementCount: null, rowCount: null, durationMs }
        : tab);
    },
    onSettled: () => {
      if (disposed) return;
      stopElapsedTimer();
      activeQuery = null;
      isCancelling = false;
    },
  }));

  function runQuery() {
    if (!activeTab || !activeTab.sql || runQueryMutation.isPending) return;
    runQueryMutation.mutate({
      rawSql: activeTab.sql,
      role: selectedRole,
      projectRef,
      explainMode,
      tabId: activeTab.id,
      queryId: crypto.randomUUID(),
      startedAt: performance.now(),
    });
  }

  async function cancelQuery() {
    const runningQuery = activeQuery;
    if (!runningQuery || isCancelling) return;
    isCancelling = true;
    try {
      const response = await apiClient(
        `/v1/projects/${runningQuery.projectRef}/database/query/${encodeURIComponent(runningQuery.queryId)}/cancel`,
        { method: "POST" },
      );
      await readDatabaseSqlCancellationResponse(response, runningQuery.queryId);
      if (!disposed && activeQuery?.queryId === runningQuery.queryId) toast.success($t("SqlEditor.cancel_confirmed"));
    } catch (error) {
      if (!disposed && activeQuery?.queryId === runningQuery.queryId) {
        toast.error(error instanceof Error ? error.message : $t("SqlEditor.cancel_failed"));
      }
    } finally {
      if (!disposed && activeQuery?.queryId === runningQuery.queryId) isCancelling = false;
    }
  }

  function selectRole(role: string) {
    selectedRole = role;
    showRoleMenu = false;
    showCustomInput = false;
  }

  function submitCustomRole() {
    if (customRoleInput.trim()) {
      selectedRole = customRoleInput.trim();
      showRoleMenu = false;
      showCustomInput = false;
      customRoleInput = "";
    }
  }

  function getRoleLabel(role: string): string {
    const labelKey = ROLE_LABEL_KEYS[role];
    return labelKey ? $t(labelKey) : role;
  }

  function getSeverityColor(severity?: string): string {
    if (severity === "error") return "text-red-500";
    if (severity === "warning") return "text-amber-500";
    return "text-muted-foreground";
  }

  function sqlCommandLabel(command: string): string {
    return command === "BATCH" ? $t("SqlEditor.batch_command") : command;
  }

  function renameTab(id: string) {
    const tab = tabs.find(tb => tb.id === id);
    if (!tab) return;
    const newName = prompt($t("SqlEditor.rename_tab"), tab.name);
    const trimmedName = newName?.trim();
    if (!trimmedName) return;
    if (!isSqlTabNameAvailable(tabs, id, trimmedName)) {
      toast.error($t("SqlEditor.duplicate_tab_name"));
      return;
    }
    tabs = tabs.map(tb => tb.id === id ? { ...tb, name: trimmedName } : tb);
  }
</script>

<div class="h-[calc(100vh-12rem)] flex flex-col space-y-3">
  <div class="flex flex-wrap items-center justify-between gap-3">
    <div class="flex flex-wrap items-center gap-3">
      <h1 class="text-xl font-semibold">SQL Explorer</h1>
      <span class="px-2 py-0.5 bg-primary/10 text-primary text-[10px] font-mono rounded-full uppercase tracking-wider">{$t("SqlEditor.multi_tab_version")}</span>
    </div>
    <div class="flex flex-wrap items-center gap-3">
      {#if isSaving}
        <span class="text-[10px] text-muted-foreground animate-pulse">{$t("SqlEditor.syncing_draft")}</span>
      {:else if saveFailed}
        <span role="alert" class="text-[10px] text-destructive">{$t("SqlEditor.save_failed")}</span>
      {:else}
        <span class="text-[10px] text-muted-foreground opacity-50">{$t("SqlEditor.local_synced")}</span>
      {/if}
      <button
        onclick={() => { explainMode = !explainMode; }}
        class="flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-md transition-all border {explainMode ? 'bg-violet-500/10 border-violet-500/30 text-violet-600' : 'bg-muted/50 border-transparent text-muted-foreground hover:bg-muted'}"
      >
        <Microscope size={13} />
        {$t("SqlEditor.explain_mode")}
      </button>
      {#if activeTab}
        <input
          bind:value={activeTab.notebookTitle}
          maxlength="160"
          placeholder={activeTab.name}
          aria-label={$t("SqlEditor.notebook_name_aria")}
          class="w-32 px-2 py-1.5 text-xs border rounded-md bg-background"
        />
      {/if}
      <button onclick={() => saveNotebook()} disabled={notebookBusy || !activeTab} class="inline-flex items-center gap-1.5 px-2.5 py-1.5 text-xs border rounded-md text-muted-foreground hover:text-foreground hover:bg-muted disabled:opacity-50" title={$t("SqlEditor.notebook_save_title")}>
        <Save size={13} />
        {$t("Common.save")}
      </button>
      <NativeCustomizableSelect
        bind:value={selectedNotebookId}
        ariaLabel={$t("SqlEditor.notebook_select_aria")}
        disabled={notebooksLoading || notebooks.length === 0}
        options={[{ value: "", label: $t("SqlEditor.notebook_select_placeholder") }, ...notebooks.map((notebook) => ({ value: notebook.id, label: notebook.name }))]}
        class="max-w-44 text-xs"
      />
      <button onclick={loadNotebook} disabled={notebookBusy || notebooksLoading || !selectedNotebookId} class="inline-flex items-center gap-1.5 px-2.5 py-1.5 text-xs border rounded-md text-muted-foreground hover:text-foreground hover:bg-muted disabled:opacity-50" title={$t("SqlEditor.notebook_load_title")}>
        <FolderOpen size={13} />
        {$t("SqlEditor.notebook_load")}
      </button>
      <button onclick={() => loadNotebookList()} disabled={notebooksLoading} class="p-1.5 text-muted-foreground hover:text-foreground disabled:opacity-50" title={$t("SqlEditor.notebook_refresh_title")} aria-label={$t("SqlEditor.notebook_refresh_title")}>
        <RefreshCw size={13} class={notebooksLoading ? "animate-spin" : ""} />
      </button>
      {#if nextNotebookOffset !== null}
        <button onclick={() => loadNotebookList(false, nextNotebookOffset ?? 0)} disabled={notebooksLoading} class="text-xs px-2 py-1">{$t("SqlEditor.notebook_more")}</button>
      {/if}
      <button onclick={() => saveNotebook(true)} disabled={notebookBusy || !activeTab} class="text-xs px-2 py-1.5 disabled:opacity-50">{$t("SqlEditor.notebook_save_as")}</button>
      <button onclick={() => notebookDelete = activeTab ? notebookBindings[activeTab.id] ?? null : null} disabled={notebookBusy || !activeTab || !notebookBindings[activeTab.id]} class="p-1.5 text-muted-foreground hover:text-destructive disabled:opacity-50" title={$t("SqlEditor.notebook_delete_title")} aria-label={$t("SqlEditor.notebook_delete_title")}>
        <Trash2 size={13} />
      </button>
      <input type="file" accept=".sql" bind:this={importInput} onchange={importNotebook} class="hidden" aria-label={$t("SqlEditor.notebook_import_title")} />
      <button onclick={() => importInput.click()} class="p-1.5 text-muted-foreground hover:text-foreground" title={$t("SqlEditor.notebook_import_title")} aria-label={$t("SqlEditor.notebook_import_title")}><Upload size={13} /></button>
      <button onclick={downloadNotebook} disabled={!activeTab} class="p-1.5 text-muted-foreground hover:text-foreground hover:bg-muted disabled:opacity-50" title={$t("SqlEditor.notebook_download_title")} aria-label={$t("SqlEditor.notebook_download_title")}>
        <Download size={13} />
      </button>
      {#if runQueryMutation.isPending}
        <button
          onclick={cancelQuery}
          disabled={isCancelling}
          class="flex items-center gap-2 px-4 py-1.5 bg-destructive text-destructive-foreground text-xs font-semibold rounded-md shadow-lg hover:scale-[1.02] active:scale-[0.98] disabled:opacity-50 transition-all"
        >
          {#if isCancelling}
            <Loader2 size={14} class="animate-spin" />
            {$t("SqlEditor.cancelling")}
          {:else}
            <X size={14} />
            {$t("SqlEditor.cancel_query")} · {formatDuration(elapsedMs)}
          {/if}
        </button>
      {:else}
        <button
          onclick={runQuery}
          disabled={!activeTab?.sql}
          class="flex items-center gap-2 px-4 py-1.5 bg-primary text-primary-foreground text-xs font-semibold rounded-md shadow-lg shadow-primary/20 hover:scale-[1.02] active:scale-[0.98] disabled:opacity-50 disabled:grayscale transition-all"
        >
          <Play size={14} fill="currentColor" />
          {explainMode ? $t("SqlEditor.explain_analyze") : $t("SqlEditor.run_query")}
        </button>
      {/if}
    </div>
  </div>
  {#if notebookError}
    <div role="status" class="text-xs text-destructive">{notebookError}</div>
  {/if}
  {#if notebookDelete}
    <div role="alertdialog" aria-label={$t("SqlEditor.notebook_delete_dialog_aria")} class="flex flex-wrap gap-3 items-center border-y py-3 text-sm">
      <span class="break-all">{$t("SqlEditor.notebook_delete_prompt", { values: { name: notebookDelete.name } })}</span>
      <button onclick={deleteNotebook} disabled={notebookBusy} class="text-destructive px-3 py-1">{$t("SqlEditor.notebook_confirm_delete")}</button>
      <button onclick={() => notebookDelete = null} disabled={notebookBusy} class="px-3 py-1">{$t("Common.cancel")}</button>
    </div>
  {/if}

  <!-- Tab Bar -->
  <div class="flex items-center gap-0.5 border-b border-border/50 overflow-x-auto">
    <button onclick={() => showExplorer = !showExplorer} aria-pressed={showExplorer} title={$t("SqlEditor.explorer_toggle_title")} aria-label={$t("SqlEditor.explorer_toggle_title")} class="p-2 shrink-0 hover:bg-muted">
      <Database size={14} />
    </button>
    {#each tabs as tab (tab.id)}
      <div class="flex items-center group relative">
        <button
          onclick={() => activeTabId = tab.id}
          ondblclick={() => renameTab(tab.id)}
          class="flex items-center gap-1.5 px-3 py-2 text-xs font-medium border-b-2 transition-colors whitespace-nowrap {activeTabId === tab.id ? 'border-primary text-foreground bg-muted/20' : 'border-transparent text-muted-foreground hover:text-foreground hover:bg-muted/10'}"
        >
          <Database size={11} class={activeTabId === tab.id ? 'text-primary' : 'opacity-50'} />
          {tab.name}
        </button>
        {#if tabs.length > 1}
          <button onclick={() => closeTab(tab.id)}
            class="absolute -right-0.5 top-1 p-0.5 rounded-sm hover:bg-destructive/10 hover:text-destructive text-muted-foreground opacity-0 group-hover:opacity-100 transition-opacity"
            title={$t("SqlEditor.close_tab")}
          >
            <X size={10} />
          </button>
        {/if}
      </div>
    {/each}
    <button onclick={addTab} class="px-2 py-2 text-muted-foreground hover:text-foreground hover:bg-muted/20 rounded transition-colors" title={$t("SqlEditor.new_query")}>
      <Plus size={14} />
    </button>
  </div>

  <div class="flex-1 flex flex-col min-h-0 rounded-xl border border-border/50 bg-background shadow-sm overflow-hidden">
    <SqlEditorHeader
      bind:showTemplateMenu
      bind:showRoleMenu
      bind:showCustomInput
      bind:customRoleInput
      {selectedRole}
      {isImpersonating}
      presetRoles={PRESET_ROLES}
      {getRoleLabel}
      onPickTemplate={(labelKey, sql) => {
        if (activeTab && !activeTab.sql.trim()) {
          tabs = tabs.map((tb) => (tb.id === activeTab.id ? { ...tb, sql } : tb));
        } else {
          const tab = createTab($t(labelKey), sql);
          tabs = [...tabs, tab];
          activeTabId = tab.id;
        }
        showTemplateMenu = false;
      }}
      onOpenCodegen={openSqlCodegen}
      onOpenAiAssistant={() => { showAiAssistantDrawer = true; }}
      onSelectRole={selectRole}
      onSubmitCustomRole={submitCustomRole}
    />

    <!-- SQL Textarea -->
    <div class="flex-1 flex min-h-0">
      {#if showExplorer}
        <SqlExplorer {projectRef} openTable={(sql, name) => {
          const tab = createTab(name, sql);
          tabs = [...tabs, tab];
          activeTabId = tab.id;
        }} />
      {/if}
      <div class="flex-1 relative min-w-0">
      {#if activeTab}
        <MonacoEditor
          bind:value={activeTab.sql}
          language="sql"
          placeholder={$t("SqlEditor.placeholder")}
          onRun={runQuery}
        />
      {/if}
      </div>
    </div>

    <SqlResultsPane
      {activeTab}
      {isImpersonating}
      {selectedRole}
      isExecutingCurrentTab={runQueryMutation.isPending && activeQuery?.tabId === activeTabId}
      {elapsedMs}
      {formatDuration}
      {sqlCommandLabel}
      onExportCsv={exportToCsv}
      {getCellClass}
      {formatCellValue}
    />
  </div>
  <SchemaCodegenDrawer
    bind:open={showCodegenDrawer}
    specs={codegenSpecs}
    apiUrl={typeof window !== "undefined" ? window.location.origin : "https://api.supacloud.local"}
  />
  <SqlAiAssistantDrawer
    bind:open={showAiAssistantDrawer}
    {projectRef}
    currentSql={activeTab?.sql ?? ""}
    lastError={activeTab?.error ?? null}
    onInsertSql={insertSqlFromAi}
    onReplaceSql={replaceSqlFromAi}
  />
</div>

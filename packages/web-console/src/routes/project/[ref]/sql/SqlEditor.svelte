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

  interface QueryTab {
    id: string;
    name: string;
    sql: string;
    results: Record<string, unknown>[] | null;
    error: string | null;
    explainResults: Record<string, unknown>[] | null;
    command: string | null;
    statementCount: number | null;
    rowCount: number | null;
    durationMs: number | null;
    notebookTitle: string;
  }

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

  const SQL_TEMPLATES = [
    {
      id: "rls-table",
      labelKey: "SqlEditor.template_rls_table",
      sql: `-- Starter table with Row Level Security (RLS)
CREATE TABLE IF NOT EXISTS public.items (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL DEFAULT auth.uid(),
  title text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE public.items ENABLE ROW LEVEL SECURITY;

CREATE POLICY "items_select_own" ON public.items
  FOR SELECT TO authenticated
  USING (auth.uid() = user_id);

CREATE POLICY "items_insert_own" ON public.items
  FOR INSERT TO authenticated
  WITH CHECK (auth.uid() = user_id);`,
    },
    {
      id: "active-queries",
      labelKey: "SqlEditor.template_active_queries",
      sql: `SELECT pid, usename, state, wait_event_type, wait_event,
       now() - query_start AS duration, left(query, 240) AS query
FROM pg_stat_activity
WHERE datname = current_database()
  AND pid <> pg_backend_pid()
ORDER BY query_start ASC NULLS LAST;`,
    },
    {
      id: "table-sizes",
      labelKey: "SqlEditor.template_table_sizes",
      sql: `SELECT schemaname, relname AS table_name,
       n_live_tup AS estimated_rows,
       pg_size_pretty(pg_total_relation_size(relid)) AS total_size,
       pg_size_pretty(pg_indexes_size(relid)) AS index_size
FROM pg_stat_user_tables
ORDER BY pg_total_relation_size(relid) DESC
LIMIT 30;`,
    },
    {
      id: "slow-queries",
      labelKey: "SqlEditor.template_slow_queries",
      sql: `SELECT calls,
       round(total_exec_time::numeric, 2) AS total_ms,
       round(mean_exec_time::numeric, 2) AS mean_ms,
       rows,
       left(query, 200) AS query
FROM pg_stat_statements
ORDER BY mean_exec_time DESC
LIMIT 20;`,
    },
    {
      id: "extensions",
      labelKey: "SqlEditor.template_extensions",
      sql: `SELECT name, default_version, installed_version, comment
FROM pg_available_extensions
WHERE installed_version IS NOT NULL
ORDER BY name;`,
    },
  ] as const;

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
      if (showToast) toast.success(`已读取 ${notebooks.length} 个笔记本`);
    } catch (cause) {
      if (!disposed && operation === notebookOperation && requestProjectRef === projectRef) {
        notebookError = cause instanceof Error ? cause.message : "笔记本读取失败";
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
      toast.error("笔记本不能超过 1 MB");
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
      if (!disposed) toast.success("笔记本已保存");
    } catch (cause) {
      if (!disposed) toast.error(cause instanceof Error ? cause.message : "笔记本保存失败");
    } finally { if (!disposed) notebookBusy = false; }
  }

  async function loadNotebook(): Promise<void> {
    if (notebookBusy) return;
    const summary = notebooks.find((item) => item.id === selectedNotebookId);
    if (!summary) {
      toast.error("请选择要加载的笔记本");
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
      toast.success("笔记本已加载");
    } catch (cause) {
      if (!disposed) toast.error(cause instanceof Error ? cause.message : "笔记本加载失败");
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
      toast.error(cause instanceof Error ? cause.message : "笔记本下载失败");
    }
  }

  async function deleteNotebook(): Promise<void> {
    const binding = notebookDelete;
    if (!binding || notebookBusy) return;
    const ref = projectRef;
    notebookBusy = true;
    try {
      await notebookRequest(`/v1/projects/${encodeURIComponent(ref)}/notebooks/${encodeURIComponent(binding.id)}`, value => {
        if (!value || typeof value !== "object" || !("deleted" in value) || value.deleted !== true) throw new Error("笔记本删除失败");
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
      if (!disposed) toast.success("笔记本已删除");
    } catch (cause) {
      if (!disposed) toast.error(cause instanceof Error ? cause.message : "笔记本删除失败");
    } finally { if (!disposed) notebookBusy = false; }
  }

  async function importNotebook(event: Event): Promise<void> {
    const input = event.currentTarget;
    if (!(input instanceof HTMLInputElement)) return;
    const file = input.files?.[0];
    input.value = "";
    if (!file) return;
    if (file.size > 1_000_000 || !file.name.toLowerCase().endsWith(".sql")) {
      toast.error("请选择 1 MB 以内的 SQL 文件");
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
    } catch { if (!disposed) toast.error("SQL 文件编码无效"); }
  }

  const runQueryMutation = createMutation(() => ({
    retry: false,
    mutationFn: async ({ rawSql, role, projectRef, explainMode, queryId }: SqlMutationVariables) => {
      let queryToRun = rawSql;
      if (explainMode) {
        queryToRun = `EXPLAIN (ANALYZE, COSTS, VERBOSE, FORMAT TEXT) ${rawSql}`;
      }
      const wrappedSql = wrapSqlWithRole(queryToRun, role);
      const res = await apiClient(`/v1/projects/${projectRef}/database/sql`, {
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
        `/v1/projects/${runningQuery.projectRef}/database/sql/${encodeURIComponent(runningQuery.queryId)}/cancel`,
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
      <span class="px-2 py-0.5 bg-brand/10 text-brand text-[10px] font-mono rounded-full uppercase tracking-wider">{$t("SqlEditor.multi_tab_version")}</span>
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
          aria-label="笔记本名称"
          class="w-32 px-2 py-1.5 text-xs border rounded-md bg-background"
        />
      {/if}
      <button onclick={() => saveNotebook()} disabled={notebookBusy || !activeTab} class="inline-flex items-center gap-1.5 px-2.5 py-1.5 text-xs border rounded-md text-muted-foreground hover:text-foreground hover:bg-muted disabled:opacity-50" title="保存当前 SQL 笔记本">
        <Save size={13} />
        保存
      </button>
      <select
        bind:value={selectedNotebookId}
        aria-label="选择 SQL 笔记本"
        disabled={notebooksLoading || notebooks.length === 0}
        class="max-w-44 px-2 py-1.5 text-xs border rounded-md bg-background disabled:opacity-50"
      >
        <option value="">选择笔记本</option>
        {#each notebooks as notebook (notebook.id)}
          <option value={notebook.id}>{notebook.name}</option>
        {/each}
      </select>
      <button onclick={loadNotebook} disabled={notebookBusy || notebooksLoading || !selectedNotebookId} class="inline-flex items-center gap-1.5 px-2.5 py-1.5 text-xs border rounded-md text-muted-foreground hover:text-foreground hover:bg-muted disabled:opacity-50" title="加载 SQL 笔记本">
        <FolderOpen size={13} />
        加载
      </button>
      <button onclick={() => loadNotebookList()} disabled={notebooksLoading} class="p-1.5 text-muted-foreground hover:text-foreground disabled:opacity-50" title="刷新笔记本" aria-label="刷新笔记本">
        <RefreshCw size={13} class={notebooksLoading ? "animate-spin" : ""} />
      </button>
      {#if nextNotebookOffset !== null}
        <button onclick={() => loadNotebookList(false, nextNotebookOffset ?? 0)} disabled={notebooksLoading} class="text-xs px-2 py-1">更多</button>
      {/if}
      <button onclick={() => saveNotebook(true)} disabled={notebookBusy || !activeTab} class="text-xs px-2 py-1.5 disabled:opacity-50">另存</button>
      <button onclick={() => notebookDelete = activeTab ? notebookBindings[activeTab.id] ?? null : null} disabled={notebookBusy || !activeTab || !notebookBindings[activeTab.id]} class="p-1.5 text-muted-foreground hover:text-destructive disabled:opacity-50" title="删除当前 SQL 笔记本" aria-label="删除当前 SQL 笔记本">
        <Trash2 size={13} />
      </button>
      <input type="file" accept=".sql" bind:this={importInput} onchange={importNotebook} class="hidden" aria-label="导入 SQL 文件" />
      <button onclick={() => importInput.click()} class="p-1.5 text-muted-foreground hover:text-foreground" title="导入 SQL 文件" aria-label="导入 SQL 文件"><Upload size={13} /></button>
      <button onclick={downloadNotebook} disabled={!activeTab} class="p-1.5 text-muted-foreground hover:text-foreground hover:bg-muted disabled:opacity-50" title="下载当前 SQL 笔记本" aria-label="下载当前 SQL 笔记本">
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
          class="flex items-center gap-2 px-4 py-1.5 bg-brand text-white text-xs font-semibold rounded-md shadow-lg shadow-brand/20 hover:scale-[1.02] active:scale-[0.98] disabled:opacity-50 disabled:grayscale transition-all"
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
    <div role="alertdialog" aria-label="确认删除笔记本" class="flex flex-wrap gap-3 items-center border-y py-3 text-sm">
      <span class="break-all">删除“{notebookDelete.name}”？</span>
      <button onclick={deleteNotebook} disabled={notebookBusy} class="text-destructive px-3 py-1">确认删除</button>
      <button onclick={() => notebookDelete = null} disabled={notebookBusy} class="px-3 py-1">取消</button>
    </div>
  {/if}

  <!-- Tab Bar -->
  <div class="flex items-center gap-0.5 border-b border-border/50 overflow-x-auto">
    <button onclick={() => showExplorer = !showExplorer} aria-pressed={showExplorer} title="数据库目录" aria-label="数据库目录" class="p-2 shrink-0 hover:bg-muted">
      <Database size={14} />
    </button>
    {#each tabs as tab (tab.id)}
      <div class="flex items-center group relative">
        <button
          onclick={() => activeTabId = tab.id}
          ondblclick={() => renameTab(tab.id)}
          class="flex items-center gap-1.5 px-3 py-2 text-xs font-medium border-b-2 transition-colors whitespace-nowrap {activeTabId === tab.id ? 'border-brand text-foreground bg-muted/20' : 'border-transparent text-muted-foreground hover:text-foreground hover:bg-muted/10'}"
        >
          <Database size={11} class={activeTabId === tab.id ? 'text-brand' : 'opacity-50'} />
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
    <!-- Editor Header -->
    <div class="flex flex-wrap items-center px-4 py-2 border-b bg-muted/30 gap-4">
      <div class="flex items-center gap-2 text-xs font-medium text-muted-foreground">
        <Database size={14} />
        <span>supabase_db</span>
      </div>
      <div class="h-3 w-[1px] bg-border"></div>
      <div class="flex items-center gap-2 text-[10px] font-mono text-muted-foreground/60 uppercase tracking-widest">
        {$t("SqlEditor.database_engine")}
      </div>

      <div class="relative template-menu-container">
        <button
          type="button"
          onclick={() => { showTemplateMenu = !showTemplateMenu; }}
          class="flex items-center gap-1.5 rounded-md border bg-background px-2.5 py-1 text-xs font-medium text-foreground transition-colors hover:border-brand/40"
        >
          <Sparkles size={12} class="text-brand" />
          <span>{$t("SqlEditor.templates_label")}</span>
          <ChevronDown size={12} />
        </button>
        {#if showTemplateMenu}
          <div class="absolute left-0 top-full z-50 mt-1 w-64 rounded-lg border bg-popover py-1 shadow-lg">
            <div class="border-b px-3 py-1.5 text-[11px] font-medium text-muted-foreground">
              {$t("SqlEditor.templates_hint")}
            </div>
            {#each SQL_TEMPLATES as tpl (tpl.id)}
              <button
                type="button"
                onclick={() => {
                  if (activeTab && !activeTab.sql.trim()) {
                    tabs = tabs.map((tb) => (tb.id === activeTab.id ? { ...tb, sql: tpl.sql } : tb));
                  } else {
                    const tab = createTab($t(tpl.labelKey), tpl.sql);
                    tabs = [...tabs, tab];
                    activeTabId = tab.id;
                  }
                  showTemplateMenu = false;
                }}
                class="block w-full px-3 py-2 text-left text-xs text-foreground transition-colors hover:bg-muted/60"
              >
                {$t(tpl.labelKey)}
              </button>
            {/each}
          </div>
        {/if}
      </div>

      <a
        href={`/project/${projectRef}/reports/query-performance`}
        class="hidden sm:inline-flex items-center gap-1 rounded-md border bg-background px-2.5 py-1 text-xs text-muted-foreground transition-colors hover:border-brand/40 hover:text-foreground"
      >
        <Activity size={12} class="text-brand" />
        <span>{$t("SqlEditor.open_query_perf")}</span>
      </a>
      <button
        type="button"
        onclick={openSqlCodegen}
        class="inline-flex items-center gap-1 rounded-md border bg-background px-2.5 py-1 text-xs font-medium text-foreground transition-colors hover:border-brand/40"
      >
        <Code2 size={12} class="text-brand" />
        <span>{$t("Codegen.generate_button")}</span>
      </button>
      <button
        type="button"
        onclick={() => { showAiAssistantDrawer = true; }}
        class="inline-flex items-center gap-1 rounded-md border bg-background px-2.5 py-1 text-xs font-medium text-foreground transition-colors hover:border-brand/40"
      >
        <Sparkles size={12} class="text-brand" />
        <span>{$t("SqlAi.button")}</span>
      </button>
      <a
        href={`/project/${projectRef}/database/visualizer`}
        class="hidden sm:inline-flex items-center gap-1 rounded-md border bg-background px-2.5 py-1 text-xs text-muted-foreground transition-colors hover:border-brand/40 hover:text-foreground"
      >
        <GitFork size={12} class="text-brand" />
        <span>{$t("SqlEditor.open_visualizer")}</span>
      </a>

      <div class="flex-1"></div>

      <!-- Role Impersonation Selector -->
      <div class="relative role-menu-container min-w-0 max-w-full">
        <button
          onclick={() => { showRoleMenu = !showRoleMenu; }}
          class="flex flex-wrap items-center gap-2 px-3 py-1 rounded-md text-xs font-medium transition-all border max-w-full break-all {isImpersonating ? 'bg-amber-500/10 border-amber-500/30 text-amber-600' : 'bg-muted/50 border-transparent text-muted-foreground hover:bg-muted'}"
        >
          <Shield size={12} class={isImpersonating ? 'text-amber-500' : ''} />
          {#if isImpersonating}
            <span class="text-[9px] font-bold uppercase tracking-wider">{$t("SqlEditor.role_impersonation_active")}</span>
            <span class="font-mono">{selectedRole}</span>
          {:else}
            <span>{$t("SqlEditor.role_label")}: {getRoleLabel(selectedRole)}</span>
          {/if}
          <ChevronDown size={12} />
        </button>

        {#if showRoleMenu}
          <div class="absolute right-0 top-full mt-1 w-56 bg-popover rounded-lg border shadow-lg z-50 py-1 animate-in fade-in slide-in-from-top-2 duration-150">
            {#each PRESET_ROLES as role (role)}
              <button
                onclick={() => selectRole(role)}
                class="flex items-center gap-2 w-full px-4 py-2 text-xs text-left hover:bg-muted/50 transition-colors {selectedRole === role ? 'bg-muted/80 font-semibold text-brand' : 'text-foreground'}"
              >
                {#if selectedRole === role}
                  <div class="w-1.5 h-1.5 rounded-full bg-brand"></div>
                {:else}
                  <div class="w-1.5 h-1.5 rounded-full bg-transparent"></div>
                {/if}
                <span class="font-mono">{getRoleLabel(role)}</span>
              </button>
            {/each}
            <div class="h-px bg-border my-1"></div>
            {#if showCustomInput}
              <div class="px-3 py-2">
                <input
                  bind:value={customRoleInput}
                  onkeydown={(e) => { if (e.key === 'Enter') submitCustomRole(); }}
                  placeholder={$t("SqlEditor.role_custom")}
                  class="w-full px-2 py-1.5 text-xs font-mono rounded border bg-muted/30 focus:outline-none focus:ring-1 focus:ring-brand"

                />
              </div>
            {:else}
              <button
                onclick={() => { showCustomInput = true; }}
                class="flex items-center gap-2 w-full px-4 py-2 text-xs text-left hover:bg-muted/50 transition-colors text-muted-foreground"
              >
                <div class="w-1.5 h-1.5 rounded-full bg-transparent"></div>
                <span>{$t("SqlEditor.role_custom")}</span>
              </button>
            {/if}
          </div>
        {/if}
      </div>
    </div>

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
        <textarea
          bind:value={activeTab.sql}
          spellcheck="false"
          placeholder={$t("SqlEditor.placeholder")}
          class="absolute inset-0 w-full h-full p-6 bg-transparent font-mono text-sm resize-none focus:outline-none leading-relaxed selection:bg-brand/20"
          onkeydown={(e) => { if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') { e.preventDefault(); runQuery(); } }}
        ></textarea>
      {/if}
      </div>
    </div>

    <!-- Results/Error Section -->
    <div class="h-1/3 border-t flex flex-col bg-muted/5 min-h-[150px]">
      <div class="px-4 py-2 border-b flex items-center justify-between bg-muted/20">
        <div class="flex items-center gap-2">
          <span class="text-[10px] font-bold uppercase tracking-widest text-muted-foreground">{$t("SqlEditor.results")}</span>
          {#if isImpersonating}
            <span class="px-1.5 py-0.5 rounded bg-amber-500/10 text-amber-600 text-[9px] font-bold uppercase">
              {selectedRole}
            </span>
          {/if}
          {#if activeTab?.durationMs !== null && activeTab?.durationMs !== undefined}
            <span class="text-[10px] text-muted-foreground tabular-nums">
              {$t("SqlEditor.duration")} {formatDuration(activeTab.durationMs)}
            </span>
          {/if}
        </div>
        {#if activeTab?.results}
          {#if activeTab.command && activeTab.results.length === 0}
            <span class="px-2 py-0.5 rounded-full bg-emerald-500/15 text-emerald-600 dark:text-emerald-400 text-[10px] font-semibold">
              ✓ {sqlCommandLabel(activeTab.command)} {$t("SqlEditor.complete")}
              {#if activeTab.statementCount && activeTab.statementCount > 1}
                · {activeTab.statementCount} {$t("SqlEditor.statements_executed")}
              {/if}
            </span>
          {:else}
            <div class="flex items-center gap-2">
              <span class="px-2 py-0.5 rounded-full bg-brand/10 text-brand text-[10px] font-bold tabular-nums">
                {activeTab.results.length} {$t("SqlEditor.rows_returned")}
              </span>
              {#if activeTab.results.length > 0}
                <button
                  onclick={exportToCsv}
                  class="p-1.5 hover:bg-muted/50 rounded-md text-muted-foreground hover:text-foreground transition-colors group relative"
                  title={$t("SqlEditor.export_csv")}
                >
                  <Download size={14} />
                </button>
              {/if}
            </div>
          {/if}
        {/if}
      </div>

      <div class="flex-1 overflow-auto p-4">
        {#if activeTab?.error}
          <div class="p-4 rounded-lg bg-destructive/10 border border-destructive/20 text-destructive text-xs font-mono">
            <strong>{$t("SqlEditor.execution_error")}</strong> {activeTab.error}
          </div>
        {:else if runQueryMutation.isPending && activeQuery?.tabId === activeTabId}
           <div class="h-full flex flex-col items-center justify-center text-muted-foreground gap-2 opacity-50">
             <Loader2 size={24} class="animate-spin text-brand" />
             <p class="text-[10px] uppercase font-bold tracking-[0.2em]">
               {$t("SqlEditor.executing")} {formatDuration(elapsedMs)}
             </p>
           </div>
        {:else if activeTab?.results && activeTab.results.length === 0 && activeTab.command}
          <!-- DDL/DML Success: No rows returned (matches Supabase Studio behavior) -->
          <div class="h-full flex flex-col items-center justify-center gap-3">
            <div class="w-12 h-12 rounded-full bg-emerald-500/10 flex items-center justify-center">
              <CheckCircle2 size={24} class="text-emerald-500" />
            </div>
            <div class="text-center">
              <p class="text-sm font-semibold text-foreground">{$t("SqlEditor.success_no_rows")}</p>
              <p class="text-xs text-muted-foreground mt-1">
                <span class="font-mono px-1.5 py-0.5 rounded bg-muted text-[10px]" title={activeTab.command}>{sqlCommandLabel(activeTab.command)}</span>
                {#if activeTab.rowCount !== null && activeTab.rowCount > 0}
                  · {$t("SqlEditor.rows_affected", { values: { count: activeTab.rowCount } })}
                {/if}
              </p>
            </div>
          </div>
        {:else if activeTab?.results}
          <!-- Data Grid (Supabase Studio style) -->
          <div class="rounded border bg-background overflow-auto h-full">
            <table class="w-full text-left text-[11px] font-mono border-collapse min-w-max">
              <thead class="bg-muted/60 dark:bg-muted/30 border-b border-border sticky top-0 z-10">
                <tr>
                  <th class="px-2 py-2 font-bold text-muted-foreground/60 text-center border-r border-border/40 w-12 bg-muted/60 dark:bg-muted/30">#</th>
                  {#if activeTab.results.length > 0}
                    {#each Object.keys(activeTab.results[0] ?? {}) as key (key)}
                      <th class="px-3 py-2 font-semibold text-foreground/70 border-r border-border/40 whitespace-nowrap bg-muted/60 dark:bg-muted/30">{key}</th>
                    {/each}
                  {/if}
                </tr>
              </thead>
              <tbody class="divide-y divide-border/30 dark:divide-border/20">
                {#each activeTab.results as row, idx (`${idx}-${JSON.stringify(row)}`)}
                  <tr class="hover:bg-muted/30 dark:hover:bg-muted/10 transition-colors group">
                    <td class="px-2 py-1.5 text-center text-muted-foreground/50 border-r border-border/30 dark:border-border/20 tabular-nums select-none text-[10px]">{idx + 1}</td>
                    {#each Object.keys(activeTab.results[0] ?? {}) as key, valueIndex (`${idx}-${valueIndex}`)}
                      {@const value = row[key]}
                      <td class="px-3 py-1.5 border-r border-border/20 dark:border-border/10 max-w-[300px] truncate {getCellClass(value)}" title={formatCellValue(value)}>
                        {formatCellValue(value)}
                      </td>
                    {/each}
                  </tr>
                {/each}
              </tbody>
            </table>
          </div>
        {:else if activeTab?.explainResults}
          <!-- Explain Visualizer -->
          <div class="space-y-0 font-mono text-xs">
            {#each activeTab.explainResults as row, idx (`${idx}-${String(row["QUERY PLAN"] || "")}`)}
              {@const planLine = String(row["QUERY PLAN"] || Object.values(row)[0] || "")}
              {@const indent = planLine.match(/^(\s*)/)?.[1]?.length || 0}
              {@const isSeqScan = planLine.toLowerCase().includes("seq scan")}
              {@const isIndexScan = planLine.toLowerCase().includes("index")}
              {@const isSort = planLine.toLowerCase().includes("sort")}
              {@const isHash = planLine.toLowerCase().includes("hash")}
              {@const isTime = planLine.includes("Planning Time") || planLine.includes("Execution Time")}
              {@const borderColor = isSeqScan ? 'border-l-amber-500' : isIndexScan ? 'border-l-green-500' : isSort ? 'border-l-blue-500' : isHash ? 'border-l-purple-500' : isTime ? 'border-l-transparent' : 'border-l-muted-foreground/20'}
              <div class="flex items-stretch border-l-[3px] {borderColor} hover:bg-muted/20 transition-colors" style:padding-left="{Math.max(indent * 4, 8)}px">
                <div class="py-1.5 px-2 flex-1 min-w-0">
                  <span class="{isTime ? 'text-brand font-semibold' : isSeqScan ? 'text-amber-600' : isIndexScan ? 'text-green-600' : 'text-foreground/80'}">{planLine.trim().replace(/^->\s*/, '')}</span>
                </div>
              </div>
            {/each}
          </div>
        {:else}
          <div class="h-full flex flex-col items-center justify-center text-muted-foreground gap-2 opacity-30">
            <History size={32} strokeWidth={1} />
            <p class="text-xs italic">{$t("SqlEditor.run_shortcut")}</p>
          </div>
        {/if}
      </div>
    </div>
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

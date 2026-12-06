<script lang="ts">
  import { resolve } from "$app/paths";
  import { page } from "$app/state";
  import { untrack } from "svelte";
  import { t } from "svelte-i18n";
  import { toast } from "svelte-sonner";
  import { AlertCircle, Braces, Check, Clipboard, Loader2, Play, RotateCcw, Shield, ShieldCheck } from "lucide-svelte";
  import { createQuery } from "@tanstack/svelte-query";
  import { apiClient } from "$lib/api";
  import { getProjectApiUrl } from "$lib/project-api-url";
  import { parseGraphqlGovernance, type GraphqlGovernanceSettings } from "$lib/project-audit-vault";

  type Project = {
    anon_key?: string;
    api?: { url?: string };
    endpoint?: string;
  };

  const projectRef = $derived(page.params.ref);
  const projectQuery = createQuery(() => ({
    queryKey: ["v1/projects", "getOne", projectRef],
    enabled: Boolean(projectRef),
    queryFn: async (): Promise<Project> => {
      const response = await apiClient(`/v1/projects/${projectRef}`);
      if (!response.ok) throw new Error("Unable to load project");
      const payload = await response.json() as unknown;
      if (payload && typeof payload === "object" && !Array.isArray(payload)
        && "data" in payload && payload.data && typeof payload.data === "object") {
        return payload.data as Project;
      }
      return payload as Project;
    },
  }));

  let governance = $state<GraphqlGovernanceSettings>(parseGraphqlGovernance({}));
  let governanceLoaded = $state(false);
  let governanceReadOnly = $state(false);
  let savingGovernance = $state(false);
  let showGovernance = $state(false);
  let showPolicies = $state(false);
  let policiesLoading = $state(false);
  let policiesError = $state("");
  type PolicyDetail = {
    name: string;
    command: string;
    permissive: boolean;
    roles: string[];
    usingExpr: string | null;
    checkExpr: string | null;
  };
  let tablePolicies = $state<Record<string, PolicyDetail[]>>({});
  let tableReadAccess = $state<Array<{ table: string; anon: boolean; authenticated: boolean }>>([]);

  async function loadGovernance(ref: string) {
    governanceLoaded = false;
    governanceReadOnly = false;
    try {
      const res = await apiClient(`/v1/projects/${ref}/config/graphql_governance`);
      if (res.status === 403) {
        governanceReadOnly = true;
        return;
      }
      if (!res.ok) return;
      governance = parseGraphqlGovernance(await res.json());
      governanceLoaded = true;
    } catch {
      governanceLoaded = false;
    }
  }

  async function saveGovernance(event: SubmitEvent) {
    event.preventDefault();
    if (!projectRef || savingGovernance) return;
    savingGovernance = true;
    try {
      const res = await apiClient(`/v1/projects/${projectRef}/config/graphql_governance`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(governance),
      });
      if (res.status === 403) {
        governanceReadOnly = true;
        toast.error($t("GraphqlExplorer.governance_forbidden"));
        return;
      }
      if (!res.ok) throw new Error($t("GraphqlExplorer.governance_save_failed"));
      governance = parseGraphqlGovernance(await res.json());
      toast.success($t("GraphqlExplorer.governance_saved"));
    } catch (cause) {
      toast.error(cause instanceof Error ? cause.message : $t("GraphqlExplorer.governance_save_failed"));
    } finally {
      savingGovernance = false;
    }
  }

  $effect(() => {
    const ref = projectRef;
    if (!ref) return;
    untrack(() => { void loadGovernance(ref); });
  });

  async function togglePoliciesPanel() {
    showPolicies = !showPolicies;
    if (!showPolicies || !projectRef || Object.keys(tablePolicies).length > 0) return;
    policiesLoading = true;
    policiesError = "";
    try {
      const res = await apiClient(`/v1/projects/${projectRef}/database/role-matrix?schema=public&roles=anon,authenticated&limit=50`);
      if (!res.ok) throw new Error($t("GraphqlExplorer.policies_load_failed"));
      const payload = await res.json() as {
        rows?: Array<{ table: string; role: string; operation: string; effective: boolean }>;
        tablePolicies?: Record<string, PolicyDetail[]>;
      };
      tablePolicies = payload.tablePolicies ?? {};
      const byTable = new Map<string, { table: string; anon: boolean; authenticated: boolean }>();
      for (const cell of payload.rows ?? []) {
        if (cell.operation !== "select") continue;
        const entry = byTable.get(cell.table) ?? { table: cell.table, anon: false, authenticated: false };
        if (cell.role === "anon") entry.anon = cell.effective;
        if (cell.role === "authenticated") entry.authenticated = cell.effective;
        byTable.set(cell.table, entry);
      }
      tableReadAccess = [...byTable.values()];
    } catch (cause) {
      policiesError = cause instanceof Error ? cause.message : $t("GraphqlExplorer.policies_load_failed");
    } finally {
      policiesLoading = false;
    }
  }

  let query = $state(`query IntrospectionPreview {
  __typename
}`);
  let variables = $state("{}");
  let operationName = $state("");
  let responseText = $state("");
  let error = $state("");
  let running = $state(false);
  let copied = $state(false);

  const project = $derived(projectQuery.data);
  const apiUrl = $derived(getProjectApiUrl(project));

  async function execute() {
    error = "";
    responseText = "";
    running = true;
    try {
      let parsedVariables: unknown = {};
      try {
        parsedVariables = JSON.parse(variables || "{}");
      } catch {
        throw new Error("Variables must be valid JSON");
      }
      if (!parsedVariables || typeof parsedVariables !== "object" || Array.isArray(parsedVariables)) {
        throw new Error("Variables must be a JSON object");
      }
      if (!apiUrl || !project?.anon_key) throw new Error("The project API URL or anon key is unavailable");
      const response = await fetch(`${apiUrl}/graphql/v1`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          apikey: project.anon_key,
          Authorization: `Bearer ${project.anon_key}`,
        },
        body: JSON.stringify({
          query,
          variables: parsedVariables,
          ...(operationName.trim() ? { operationName: operationName.trim() } : {}),
        }),
      });
      const body = await response.text();
      try {
        responseText = JSON.stringify(JSON.parse(body), null, 2);
      } catch {
        responseText = body;
      }
      if (!response.ok) throw new Error(`GraphQL request failed (${response.status})`);
    } catch (cause) {
      error = cause instanceof Error ? cause.message : "GraphQL request failed";
    } finally {
      running = false;
    }
  }

  async function copyResponse() {
    if (!responseText) return;
    try {
      await navigator.clipboard.writeText(responseText);
      copied = true;
      setTimeout(() => copied = false, 1600);
    } catch {
      error = "Unable to copy response";
    }
  }

  function reset() {
    query = `query IntrospectionPreview {
  __typename
}`;
    variables = "{}";
    operationName = "";
    responseText = "";
    error = "";
  }
</script>

<svelte:head>
  <title>{$t("GraphqlExplorer.title")} | SupaCloud</title>
</svelte:head>

<div class="mx-auto max-w-7xl space-y-5">
  <div class="flex flex-wrap items-start justify-between gap-4">
    <div>
      <div class="mb-2 flex items-center gap-2 text-xs font-semibold uppercase tracking-wider text-brand">
        <Braces class="h-4 w-4" />
        {$t("GraphqlExplorer.eyebrow")}
      </div>
      <h1 class="text-2xl font-bold tracking-tight">{$t("GraphqlExplorer.title")}</h1>
      <p class="mt-1 max-w-2xl text-sm text-muted-foreground">{$t("GraphqlExplorer.subtitle")}</p>
    </div>
    <div class="flex flex-wrap items-center gap-2">
      <button
        type="button"
        onclick={togglePoliciesPanel}
        class="inline-flex items-center gap-1.5 rounded-lg border bg-card px-3 py-2 text-xs font-semibold hover:bg-muted"
      >
        <ShieldCheck class="h-3.5 w-3.5 text-brand" />
        {$t("GraphqlExplorer.policies_toggle")}
      </button>
      <button
        type="button"
        onclick={() => { showGovernance = !showGovernance; }}
        class="inline-flex items-center gap-1.5 rounded-lg border bg-card px-3 py-2 text-xs font-semibold hover:bg-muted"
      >
        <Shield class="h-3.5 w-3.5 text-brand" />
        {$t("GraphqlExplorer.governance_toggle")}
        {#if governanceLoaded}
          <span class="rounded bg-muted px-1.5 py-0.5 font-mono text-[10px]">{governance.enabled ? $t("GraphqlExplorer.enabled") : $t("GraphqlExplorer.disabled")}</span>
        {/if}
      </button>
      <div class="rounded-lg border bg-muted/30 px-3 py-2 text-xs text-muted-foreground">
        <div class="flex items-center gap-2 font-medium text-foreground">
          <span>/graphql/v1</span>
          <span class="rounded bg-emerald-500/10 px-1.5 py-0.5 text-[10px] text-emerald-700">{governance.allowMutations ? $t("GraphqlExplorer.mutations_opt_in_badge") : $t("GraphqlExplorer.readonly_badge")}</span>
        </div>
        <div>{apiUrl || "Project API URL unavailable"}</div>
      </div>
    </div>
  </div>

  {#if showPolicies}
    <section class="rounded-xl border bg-card p-4 space-y-3">
      <div class="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h2 class="text-sm font-semibold">{$t("GraphqlExplorer.policies_title")}</h2>
          <p class="text-xs text-muted-foreground">{$t("GraphqlExplorer.policies_desc")}</p>
        </div>
        <a
          href={resolve("/project/[ref]/database/role-matrix", { ref: projectRef ?? "" })}
          class="text-xs font-semibold text-brand hover:underline"
        >
          {$t("GraphqlExplorer.open_role_matrix")}
        </a>
      </div>
      {#if policiesLoading}
        <div class="flex items-center gap-2 py-4 text-xs text-muted-foreground">
          <Loader2 class="h-3.5 w-3.5 animate-spin" />
          {$t("Common.loading")}
        </div>
      {:else if policiesError}
        <p class="text-xs text-destructive">{policiesError}</p>
      {:else if tableReadAccess.length === 0}
        <p class="text-xs text-muted-foreground">{$t("GraphqlExplorer.no_policies_found")}</p>
      {:else}
        <div class="grid gap-2 md:grid-cols-2">
          {#each tableReadAccess as item (item.table)}
            {@const policies = tablePolicies[item.table] ?? []}
            <div class="rounded-lg border bg-background p-3 space-y-2 text-xs">
              <div class="flex flex-wrap items-center justify-between gap-2">
                <span class="font-mono font-semibold">{item.table}</span>
                <div class="flex items-center gap-1.5 text-[10px] font-mono">
                  <span class="rounded px-1.5 py-0.5 {item.anon ? 'bg-emerald-500/10 text-emerald-700' : 'bg-muted text-muted-foreground'}">anon: {item.anon ? "SELECT" : "DENY"}</span>
                  <span class="rounded px-1.5 py-0.5 {item.authenticated ? 'bg-emerald-500/10 text-emerald-700' : 'bg-muted text-muted-foreground'}">auth: {item.authenticated ? "SELECT" : "DENY"}</span>
                </div>
              </div>
              {#each policies as pol (pol.name + pol.command)}
                <div class="rounded border bg-muted/20 px-2.5 py-1.5 space-y-1">
                  <div class="flex flex-wrap items-center gap-1.5">
                    <span class="font-mono font-medium">{pol.name}</span>
                    <span class="rounded bg-muted px-1 text-[10px] uppercase">{pol.command}</span>
                    <span class="text-[10px] text-muted-foreground">{pol.roles.join(", ") || "PUBLIC"}</span>
                  </div>
                  {#if pol.usingExpr}
                    <div class="truncate font-mono text-[11px] text-muted-foreground" title={pol.usingExpr}>USING {pol.usingExpr}</div>
                  {/if}
                </div>
              {/each}
            </div>
          {/each}
        </div>
      {/if}
    </section>
  {/if}

  {#if showGovernance}
    <form onsubmit={saveGovernance} class="rounded-xl border bg-card p-4 space-y-3">
      <div class="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h2 class="text-sm font-semibold">{$t("GraphqlExplorer.governance_title")}</h2>
          <p class="text-xs text-muted-foreground">{$t("GraphqlExplorer.governance_desc")}</p>
        </div>
        {#if governanceReadOnly}
          <span class="rounded bg-amber-500/10 px-2 py-0.5 text-xs text-amber-700">{$t("GraphqlExplorer.governance_forbidden")}</span>
        {/if}
      </div>
      <div class="grid gap-3 sm:grid-cols-2 lg:grid-cols-7">
        <label class="flex items-center gap-2 text-xs font-medium">
          <input type="checkbox" bind:checked={governance.enabled} disabled={governanceReadOnly || savingGovernance} />
          {$t("GraphqlExplorer.enforce_budget")}
        </label>
        <label class="flex items-center gap-2 text-xs font-medium">
          <input type="checkbox" bind:checked={governance.persistedOnly} disabled={governanceReadOnly || savingGovernance} />
          {$t("GraphqlExplorer.persisted_only")}
        </label>
        <label class="flex items-center gap-2 text-xs font-medium" title={$t("GraphqlExplorer.allow_mutations_hint")}>
          <input type="checkbox" bind:checked={governance.allowMutations} disabled={governanceReadOnly || savingGovernance} />
          {$t("GraphqlExplorer.allow_mutations")}
        </label>
        <label class="space-y-1 text-xs">
          <span class="block text-muted-foreground">{$t("GraphqlExplorer.max_depth")}</span>
          <input type="number" min="1" bind:value={governance.maxDepth} disabled={governanceReadOnly || savingGovernance} class="w-full rounded border bg-background px-2 py-1 font-mono" />
        </label>
        <label class="space-y-1 text-xs">
          <span class="block text-muted-foreground">{$t("GraphqlExplorer.max_fields")}</span>
          <input type="number" min="1" bind:value={governance.maxFields} disabled={governanceReadOnly || savingGovernance} class="w-full rounded border bg-background px-2 py-1 font-mono" />
        </label>
        <label class="space-y-1 text-xs">
          <span class="block text-muted-foreground">{$t("GraphqlExplorer.max_complexity")}</span>
          <input type="number" min="1" bind:value={governance.maxComplexity} disabled={governanceReadOnly || savingGovernance} class="w-full rounded border bg-background px-2 py-1 font-mono" />
        </label>
        <label class="space-y-1 text-xs">
          <span class="block text-muted-foreground">{$t("GraphqlExplorer.max_page_size")}</span>
          <input type="number" min="1" bind:value={governance.maxPageSize} disabled={governanceReadOnly || savingGovernance} class="w-full rounded border bg-background px-2 py-1 font-mono" />
        </label>
      </div>
      <div class="flex flex-wrap items-center justify-between gap-2">
        <p class="text-[11px] text-muted-foreground">{$t("GraphqlExplorer.allow_mutations_hint")}</p>
        <button
          type="submit"
          disabled={governanceReadOnly || savingGovernance}
          class="inline-flex items-center gap-1.5 rounded-md bg-brand px-3 py-1.5 text-xs font-semibold text-white hover:bg-brand/90 disabled:opacity-50"
        >
          {#if savingGovernance}<Loader2 class="h-3.5 w-3.5 animate-spin" />{/if}
          {$t("GraphqlExplorer.save_governance")}
        </button>
      </div>
    </form>
  {/if}

  <div class="grid gap-5 xl:grid-cols-[minmax(0,1fr)_minmax(0,1fr)]">
    <section class="overflow-hidden rounded-lg border bg-card">
      <div class="flex items-center justify-between border-b px-4 py-3">
        <div class="text-sm font-semibold">Request</div>
        <div class="flex items-center gap-2">
          <button class="inline-flex items-center gap-1.5 rounded-md border px-2.5 py-1.5 text-xs hover:bg-muted" onclick={reset} title="Reset">
            <RotateCcw class="h-3.5 w-3.5" />
            Reset
          </button>
          <button class="inline-flex items-center gap-1.5 rounded-md bg-brand px-3 py-1.5 text-xs font-semibold text-white hover:bg-brand/90 disabled:opacity-50" onclick={execute} disabled={running || !projectRef}>
            {#if running}<Loader2 class="h-3.5 w-3.5 animate-spin" />{:else}<Play class="h-3.5 w-3.5" />{/if}
            Run
          </button>
        </div>
      </div>
      <div class="space-y-4 p-4">
        <label class="block">
          <span class="mb-1.5 block text-xs font-medium text-muted-foreground">Operation name</span>
          <input bind:value={operationName} class="w-full rounded-md border bg-background px-3 py-2 text-sm outline-none focus:border-brand" placeholder="Optional" />
        </label>
        <label class="block">
          <span class="mb-1.5 block text-xs font-medium text-muted-foreground">Query</span>
          <textarea bind:value={query} class="min-h-72 w-full resize-y rounded-md border bg-zinc-950 p-3 font-mono text-sm leading-6 text-zinc-100 outline-none focus:border-brand" spellcheck="false"></textarea>
        </label>
        <label class="block">
          <span class="mb-1.5 block text-xs font-medium text-muted-foreground">Variables</span>
          <textarea bind:value={variables} class="min-h-28 w-full resize-y rounded-md border bg-zinc-950 p-3 font-mono text-sm leading-6 text-zinc-100 outline-none focus:border-brand" spellcheck="false"></textarea>
        </label>
      </div>
    </section>

    <section class="overflow-hidden rounded-lg border bg-card">
      <div class="flex items-center justify-between border-b px-4 py-3">
        <div class="text-sm font-semibold">Response</div>
        <button class="inline-flex items-center gap-1.5 rounded-md border px-2.5 py-1.5 text-xs hover:bg-muted disabled:opacity-50" onclick={copyResponse} disabled={!responseText} title="Copy">
          {#if copied}<Check class="h-3.5 w-3.5 text-emerald-600" />{:else}<Clipboard class="h-3.5 w-3.5" />{/if}
          Copy
        </button>
      </div>
      <div class="min-h-[38rem] bg-zinc-950 p-4">
        {#if error}
          <div class="mb-3 flex items-start gap-2 rounded-md border border-red-500/30 bg-red-500/10 p-3 text-sm text-red-300">
            <AlertCircle class="mt-0.5 h-4 w-4 shrink-0" />
            <span>{error}</span>
          </div>
        {/if}
        {#if responseText}
          <pre class="overflow-auto whitespace-pre-wrap font-mono text-sm leading-6 text-zinc-100">{responseText}</pre>
        {:else if !error}
          <div class="flex h-full min-h-[32rem] items-center justify-center text-center text-sm text-zinc-500">
            Run a query to inspect the GraphQL response.
          </div>
        {/if}
      </div>
    </section>
  </div>
</div>

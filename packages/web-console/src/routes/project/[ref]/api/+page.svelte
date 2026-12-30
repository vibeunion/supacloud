<script lang="ts">
  import * as Table from "@svadmin/ui/components/ui/table/index.js";
  import { apiClient } from "$lib/api";
  import { getProjectApiUrl } from "$lib/project-api-url";

  import { page } from "$app/state";
  import { t } from "svelte-i18n";
  import { Loader2, Key, Copy, Check, Database, Code2, BookOpen, Globe, Terminal, Table2 } from "lucide-svelte";
  import { createQuery } from "@tanstack/svelte-query";
  import {
    generateDurableCommandSnippet,
    generateTypeBoxContract,
    generateTypedSdkSnippet,
    type CodegenTableSpec,
  } from "$lib/schema-codegen";
  import LegacyApiKeyPolicyCard from "./LegacyApiKeyPolicyCard.svelte";

  interface TableEndpoint {
    table_name: string;
    table_schema: string;
    columns: { name: string; type: string; nullable: boolean; default_val: string | null }[];
  }

  let copiedField = $state<string | null>(null);
  let showLiteGuide = $state(false);
  let selectedEndpoint = $state<TableEndpoint | null>(null);
  let activeTab = $state<"introduction" | "endpoints">("introduction");
  let snippetKind = $state<"curl" | "js" | "typebox" | "command" | "realtime">("js");

  function endpointToCodegenSpec(ep: TableEndpoint): CodegenTableSpec {
    return {
      schema: ep.table_schema || "public",
      table: ep.table_name,
      columns: ep.columns.map((col) => ({
        name: col.name,
        type: col.type,
        nullable: col.nullable,
        hasDefault: Boolean(col.default_val),
        isPrimaryKey: col.name === "id",
      })),
    };
  }

  const projectRef = $derived(page.params.ref);
  const starterTableSql = `CREATE TABLE IF NOT EXISTS public.items (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL DEFAULT auth.uid(),
  title text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE public.items ENABLE ROW LEVEL SECURITY;`;

  const projectQuery = createQuery(() => ({
    queryKey: ["v1/projects", "getOne", projectRef],
    queryFn: async () => {
      const res = await apiClient(`/v1/projects/${projectRef}`);
      if (!res.ok) throw new Error("Failed to fetch project");
      return res.json();
    }
  }));

  const endpointsQuery = createQuery(() => ({
    queryKey: ["api-endpoints", projectRef],
    queryFn: async () => {
      const res = await apiClient(`/v1/projects/${projectRef}/database/query`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          sql: `SELECT t.table_name, t.table_schema,
            json_agg(json_build_object(
              'name', c.column_name,
              'type', c.data_type,
              'nullable', c.is_nullable = 'YES',
              'default_val', c.column_default
            ) ORDER BY c.ordinal_position) as columns
          FROM information_schema.tables t
          JOIN information_schema.columns c ON c.table_schema = t.table_schema AND c.table_name = t.table_name
          WHERE t.table_schema = 'public' AND t.table_type = 'BASE TABLE'
          GROUP BY t.table_name, t.table_schema
          ORDER BY t.table_name`,
          mode: "read"
        })
      });
      if (!res.ok) throw new Error("Failed to fetch endpoints");
      const data = await res.json();
      const rows = data.rows || [];
      return rows.map((r: Record<string, unknown>) => ({
        table_name: r.table_name,
        table_schema: r.table_schema,
        columns: typeof r.columns === "string" ? JSON.parse(r.columns) : r.columns || []
      })) as TableEndpoint[];
    }
  }));

  const project = $derived(projectQuery.data?.data || projectQuery.data || null);
  const apiUrl = $derived(getProjectApiUrl(project));
  const endpoints = $derived(endpointsQuery.data || []);
  const isLoading = $derived(projectQuery.isPending);
  const loadingEndpoints = $derived(endpointsQuery.isPending);
  const envSnippet = $derived(
    `PUBLIC_SUPABASE_URL=${apiUrl}\nPUBLIC_SUPABASE_PUBLISHABLE_KEY=${project?.publishable_key || "YOUR_PUBLISHABLE_KEY"}\nSUPABASE_ANON_KEY=${project?.anon_key || "YOUR_ANON_KEY"}`,
  );

  async function copyToClipboard(text: string, field: string) {
    try { await navigator.clipboard.writeText(text); } catch {}
    copiedField = field;
    setTimeout(() => { copiedField = null; }, 2000);
  }

  function generateCurlExample(ep: TableEndpoint): string {
    return `curl '${apiUrl}/rest/v1/${ep.table_name}?select=*' \\
  -H "apikey: YOUR_ANON_KEY" \\
  -H "Authorization: Bearer YOUR_ANON_KEY"`;
  }

  function generateJsExample(ep: TableEndpoint): string {
    return `import { createClient } from '@supabase/supabase-js'

const supabase = createClient('${apiUrl}', 'YOUR_ANON_KEY')

// SELECT
const { data, error } = await supabase
  .from('${ep.table_name}')
  .select('*')

// INSERT
const { data: newRow } = await supabase
  .from('${ep.table_name}')
  .insert({ ${ep.columns.filter(c => !c.default_val?.includes("nextval")).slice(0, 2).map(c => `${c.name}: 'value'`).join(", ")} })
  .select()

// UPDATE
const { data: updated } = await supabase
  .from('${ep.table_name}')
  .update({ ${ep.columns.filter(c => !c.default_val?.includes("nextval")).slice(0, 1).map(c => `${c.name}: 'new_value'`).join("")} })
  .eq('id', 1)

// DELETE
const { error: delErr } = await supabase
  .from('${ep.table_name}')
  .delete()
  .eq('id', 1)`;
  }
</script>

<div class="h-full flex flex-col space-y-4">
  <div class="flex items-center justify-between">
    <div>
      <h1 class="text-2xl font-bold">{$t("Navigation.api_docs")}</h1>
      <p class="text-sm text-muted-foreground mt-1">{$t("ApiDocs.page_subtitle")}</p>
    </div>
  </div>

  <!-- Tabs -->
  <div class="flex items-center gap-1 border-b border-border/30 pb-0">
    <button
      type="button"
      onclick={() => { activeTab = "introduction"; }}
      class="px-4 py-2 text-xs font-medium border-b-2 transition-colors {activeTab === 'introduction' ? 'border-primary text-foreground' : 'border-transparent text-muted-foreground hover:text-foreground'}"
    >
      {$t("ApiDocs.tab_introduction")}
    </button>
    <button
      type="button"
      onclick={() => { activeTab = "endpoints"; }}
      class="px-4 py-2 text-xs font-medium border-b-2 transition-colors {activeTab === 'endpoints' ? 'border-primary text-foreground' : 'border-transparent text-muted-foreground hover:text-foreground'}"
    >
      {$t("ApiDocs.tab_endpoints")} <span class="ml-1 px-1.5 py-0.5 rounded-full bg-primary/10 text-primary text-[10px]">{endpoints.length}</span>
    </button>
  </div>

  {#if isLoading}
    <div class="flex items-center justify-center py-24"><Loader2 size={32} class="animate-spin text-primary opacity-50" /></div>
  {:else if activeTab === "introduction"}
    <div class="space-y-4 max-w-4xl pb-12">
      <!-- .env.local One-Click Copy + First Table -->
      <div class="rounded-xl border border-primary/20 bg-primary/5 p-5 space-y-3">
        <div class="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h2 class="text-sm font-semibold flex items-center gap-2"><Terminal size={14} class="text-primary" /> {$t("ApiDocs.env_title")}</h2>
            <p class="text-xs text-muted-foreground mt-0.5">{$t("ApiDocs.env_desc")}</p>
          </div>
          <div class="flex items-center gap-2">
            <a
              href={`/project/${projectRef}/sql?sql=${encodeURIComponent(starterTableSql)}&name=${encodeURIComponent("starter_items")}`}
              class="inline-flex items-center gap-1.5 rounded-lg border bg-background px-3 py-1.5 text-xs font-medium text-foreground transition-colors hover:border-primary/40"
            >
              <Table2 size={13} class="text-primary" />
              {$t("ApiDocs.create_first_table")}
            </a>
            <button
              type="button"
              onclick={() => copyToClipboard(envSnippet, "env")}
              class="inline-flex items-center gap-1.5 rounded-lg bg-primary px-3 py-1.5 text-xs font-semibold text-white transition-colors hover:bg-primary/90"
            >
              {#if copiedField === "env"}<Check size={13} />{:else}<Copy size={13} />{/if}
              {$t("ApiDocs.env_copy")}
            </button>
          </div>
        </div>
        <pre class="p-3 rounded-lg bg-background border text-xs font-mono overflow-x-auto leading-relaxed"><code>{envSnippet}</code></pre>
      </div>

      <!-- API URL -->
      <div class="rounded-xl border bg-card p-5 space-y-3">
        <h2 class="text-sm font-semibold flex items-center gap-2"><Globe size={14} /> {$t("ApiDocs.api_url_title")}</h2>
        <div class="flex items-center gap-2">
          <code class="flex-1 p-2.5 rounded-lg bg-muted text-xs font-mono text-primary break-all">{apiUrl}</code>
          <button type="button" onclick={() => copyToClipboard(apiUrl, "url")} class="px-3 py-2 rounded-lg border hover:bg-muted/50 transition-colors">
            {#if copiedField === "url"}<Check size={14} class="text-green-600" />{:else}<Copy size={14} />{/if}
          </button>
        </div>
      </div>

      <!-- Keys -->
      <div class="rounded-xl border bg-card p-5 space-y-3">
        <h2 class="text-sm font-semibold flex items-center gap-2"><Key size={14} /> {$t("ApiDocs.api_keys_title")}</h2>
        <div class="space-y-3">
          <div>
            <div class="flex items-center gap-2 mb-1">
              <span class="px-1.5 py-0.5 rounded text-[10px] font-bold uppercase bg-emerald-500/10 text-emerald-600">publishable</span>
              <span class="text-xs text-muted-foreground">{$t("ApiDocs.publishable_desc")}</span>
            </div>
            <div class="flex items-center gap-2">
              <code class="flex-1 p-2 rounded-lg bg-muted text-xs font-mono break-all max-h-16 overflow-hidden">{project?.publishable_key || "N/A"}</code>
              <button type="button" onclick={() => copyToClipboard(String(project?.publishable_key || ""), "publishable")} class="px-2 py-1.5 rounded border hover:bg-muted/50">
                {#if copiedField === "publishable"}<Check size={12} class="text-green-600" />{:else}<Copy size={12} />{/if}
              </button>
            </div>
          </div>
          <div>
            <div class="flex items-center gap-2 mb-1">
              <span class="px-1.5 py-0.5 rounded text-[10px] font-bold uppercase bg-red-500/10 text-red-600">secret</span>
              <span class="text-xs text-muted-foreground">{$t("ApiDocs.secret_desc")}</span>
            </div>
            <code class="block p-2 rounded-lg bg-muted text-xs font-mono text-muted-foreground">sb_secret_••••••••••••••••••••••••</code>
          </div>
          <div>
            <div class="flex items-center gap-2 mb-1">
              <span class="px-1.5 py-0.5 rounded text-[10px] font-bold uppercase bg-green-500/10 text-green-600">anon legacy</span>
              <span class="text-xs text-muted-foreground">{$t("ApiDocs.anon_legacy_desc")}</span>
            </div>
            <div class="flex items-center gap-2">
              <code class="flex-1 p-2 rounded-lg bg-muted text-xs font-mono break-all max-h-16 overflow-hidden">{project?.anon_key || "N/A"}</code>
              <button type="button" onclick={() => copyToClipboard(String(project?.anon_key || ""), "anon")} class="px-2 py-1.5 rounded border hover:bg-muted/50">
                {#if copiedField === "anon"}<Check size={12} class="text-green-600" />{:else}<Copy size={12} />{/if}
              </button>
            </div>
          </div>
          <div>
            <div class="flex items-center gap-2 mb-1">
              <span class="px-1.5 py-0.5 rounded text-[10px] font-bold uppercase bg-red-500/10 text-red-600">service_role legacy</span>
              <span class="text-xs text-muted-foreground">{$t("ApiDocs.service_legacy_desc")}</span>
            </div>
            <div class="flex items-center gap-2">
              <code class="flex-1 p-2 rounded-lg bg-muted text-xs font-mono break-all max-h-16 overflow-hidden" style="-webkit-text-security: disc;">{project?.service_role_key || project?.service_key || "N/A"}</code>
              <button type="button" onclick={() => copyToClipboard(String(project?.service_role_key || project?.service_key || ""), "service")} class="px-2 py-1.5 rounded border hover:bg-muted/50">
                {#if copiedField === "service"}<Check size={12} class="text-green-600" />{:else}<Copy size={12} />{/if}
              </button>
            </div>
          </div>
        </div>
      </div>

      <LegacyApiKeyPolicyCard {projectRef} />

      <!-- Quick Start + CLI -->
      <div class="grid gap-4 md:grid-cols-2">
        <div class="rounded-xl border bg-card p-5 space-y-3">
          <h2 class="text-sm font-semibold flex items-center gap-2"><Code2 size={14} /> {$t("ApiDocs.quickstart_title")}</h2>
          <p class="text-xs text-muted-foreground">{$t("ApiDocs.install_client")}</p>
          <pre class="p-3 rounded-lg bg-muted text-xs font-mono overflow-x-auto"><code>npm install @supabase/supabase-js</code></pre>
          <p class="text-xs text-muted-foreground">{$t("ApiDocs.init_client")}</p>
          <pre class="p-3 rounded-lg bg-muted text-xs font-mono overflow-x-auto"><code>{`import { createClient } from '@supabase/supabase-js'

const supabase = createClient(
  '${apiUrl}',
  'YOUR_PUBLISHABLE_KEY'
)`}</code></pre>
        </div>

        <div class="rounded-xl border bg-card p-5 space-y-3">
          <h2 class="text-sm font-semibold flex items-center gap-2"><Terminal size={14} /> {$t("ApiDocs.cli_title")}</h2>
          <p class="text-xs text-muted-foreground">{$t("ApiDocs.cli_desc")}</p>
          <pre class="p-3 rounded-lg bg-muted text-xs font-mono overflow-x-auto"><code>bunx @supacloud/cli app init my-app --template minimal</code></pre>
          <pre class="p-3 rounded-lg bg-muted text-xs font-mono overflow-x-auto"><code>bunx @supacloud/cli app init my-cmd-app --template model-command</code></pre>
        </div>
      </div>

      <!-- Local SupaCloud Lite & Migration Sync -->
      <div class="rounded-xl border bg-card p-5 space-y-3">
        <div class="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h2 class="text-sm font-semibold flex items-center gap-2"><Terminal size={14} class="text-primary" /> {$t("ApiDocs.lite_title")}</h2>
            <p class="mt-0.5 text-xs text-muted-foreground">{$t("ApiDocs.lite_desc")}</p>
          </div>
          <button
            type="button"
            onclick={() => { showLiteGuide = !showLiteGuide; }}
            class="rounded-lg border px-3 py-1.5 text-xs font-medium hover:bg-muted/50"
          >
            {showLiteGuide ? $t("ApiDocs.lite_hide") : $t("ApiDocs.lite_toggle")}
          </button>
        </div>
        {#if showLiteGuide}
          {let liteScript = $derived(`supacloud-standalone start\nsupacloud-standalone migrate\nbun run db:check\nbunx @supacloud/cli db plan --project-ref ${projectRef} --dir migrations`)}
          <div class="space-y-2">
            <pre class="p-3 rounded-lg bg-muted text-xs font-mono overflow-x-auto leading-relaxed"><code>{liteScript}</code></pre>
            <button
              type="button"
              onclick={() => copyToClipboard(liteScript, "lite")}
              class="inline-flex items-center gap-1.5 rounded-lg border px-3 py-1.5 text-xs font-medium hover:bg-muted/50"
            >
              {#if copiedField === "lite"}<Check size={12} class="text-green-600" />{:else}<Copy size={12} />{/if}
              {$t("ApiDocs.lite_copy")}
            </button>
          </div>
        {/if}
      </div>
    </div>
  {:else}
    <!-- Endpoints -->
    <div class="flex-1 flex overflow-hidden gap-4 min-h-0">
      <div class="w-56 border rounded-xl bg-card overflow-hidden flex flex-col shrink-0">
        <div class="px-3 py-2 border-b bg-muted/20 text-xs font-semibold text-muted-foreground">{$t("ApiDocs.public_tables")}</div>
        <div class="flex-1 overflow-y-auto p-1.5 space-y-0.5">
          {#if loadingEndpoints}
            <div class="flex items-center justify-center py-8"><Loader2 size={14} class="animate-spin text-primary opacity-50" /></div>
          {:else}
            {#each endpoints as ep (ep.table_name)}
              <button
                type="button"
                onclick={() => { selectedEndpoint = ep; }}
                class="w-full text-left px-3 py-2 rounded-md text-xs transition-colors {selectedEndpoint?.table_name === ep.table_name ? 'bg-primary/10 text-primary font-semibold' : 'text-muted-foreground hover:bg-muted hover:text-foreground'}"
              >
                <Database size={10} class="inline mr-1.5 opacity-60" />{ep.table_name}
              </button>
            {/each}
          {/if}
        </div>
      </div>

      <div class="flex-1 border rounded-xl bg-card overflow-auto">
        {#if !selectedEndpoint}
          <div class="flex flex-col items-center justify-center h-full text-muted-foreground gap-3 opacity-50">
            <BookOpen size={40} />
            <p class="text-sm">{$t("ApiDocs.select_table_hint")}</p>
          </div>
        {:else}
          <div class="p-5 space-y-5">
            <div>
              <h2 class="text-lg font-bold flex items-center gap-2"><Database size={16} /> {selectedEndpoint.table_name}</h2>
              <p class="text-xs text-muted-foreground mt-1">{$t("ApiDocs.rest_auto_desc")} <code class="font-mono">{selectedEndpoint.table_name}</code></p>
            </div>

            <div class="space-y-2">
              <h3 class="text-xs font-semibold text-muted-foreground uppercase">{$t("ApiDocs.available_methods")}</h3>
              <div class="flex flex-wrap gap-2">
                {#each ["GET", "POST", "PATCH", "DELETE"] as method (method)}
                  <div class="flex items-center gap-1.5 px-3 py-1.5 rounded-lg border text-xs font-mono">
                    <span class="font-bold {method === 'GET' ? 'text-green-600' : method === 'POST' ? 'text-blue-600' : method === 'PATCH' ? 'text-amber-600' : 'text-red-600'}">{method}</span>
                    <span class="text-muted-foreground">/rest/v1/{selectedEndpoint.table_name}</span>
                  </div>
                {/each}
              </div>
            </div>

            <div class="space-y-2">
              <h3 class="text-xs font-semibold text-muted-foreground uppercase">{$t("ApiDocs.columns_title")} ({selectedEndpoint.columns.length})</h3>
              <div class="overflow-x-auto">
                <Table.Root class="w-full text-xs">
                  <Table.Header class="bg-muted/30">
                    <Table.Row>
                      <Table.Head class="px-3 py-2 text-left font-semibold text-muted-foreground">{$t("ApiDocs.col_name")}</Table.Head>
                      <Table.Head class="px-3 py-2 text-left font-semibold text-muted-foreground">{$t("ApiDocs.col_type")}</Table.Head>
                      <Table.Head class="px-3 py-2 text-left font-semibold text-muted-foreground">{$t("ApiDocs.col_nullable")}</Table.Head>
                      <Table.Head class="px-3 py-2 text-left font-semibold text-muted-foreground">{$t("ApiDocs.col_default")}</Table.Head>
                    </Table.Row>
                  </Table.Header>
                  <Table.Body class="divide-y divide-border/20 font-mono">
                    {#each selectedEndpoint.columns as col (col.name)}
                      <Table.Row class="hover:bg-muted/10">
                        <Table.Cell class="px-3 py-1.5 font-semibold">{col.name}</Table.Cell>
                        <Table.Cell class="px-3 py-1.5 text-primary">{col.type}</Table.Cell>
                        <Table.Cell class="px-3 py-1.5">{col.nullable ? "✓" : "✗"}</Table.Cell>
                        <Table.Cell class="px-3 py-1.5 text-muted-foreground text-xs max-w-[200px] truncate">{col.default_val || "-"}</Table.Cell>
                      </Table.Row>
                    {/each}
                  </Table.Body>
                </Table.Root>
              </div>
            </div>

            <div class="space-y-2">
              <div class="flex flex-wrap items-center justify-between gap-2">
                <div class="flex flex-wrap items-center gap-1.5">
                  {#each [
                    { id: "js", label: $t("ApiDocs.js_example") },
                    { id: "curl", label: $t("ApiDocs.curl_example") },
                    { id: "typebox", label: $t("Codegen.tab_typebox") },
                    { id: "command", label: $t("Codegen.tab_command") },
                    { id: "realtime", label: $t("Codegen.tab_sdk") },
                  ] as const as opt (opt.id)}
                    <button
                      type="button"
                      onclick={() => { snippetKind = opt.id; }}
                      class="rounded-md px-2.5 py-1 text-xs font-medium {snippetKind === opt.id ? 'bg-primary text-primary-foreground' : 'border bg-background hover:bg-muted'}"
                    >
                      {opt.label}
                    </button>
                  {/each}
                </div>
                <button
                  type="button"
                  onclick={() => {
                    const spec = endpointToCodegenSpec(selectedEndpoint!);
                    const text = snippetKind === "curl"
                      ? generateCurlExample(selectedEndpoint!)
                      : snippetKind === "js"
                        ? generateJsExample(selectedEndpoint!)
                        : snippetKind === "typebox"
                          ? generateTypeBoxContract(spec)
                          : snippetKind === "command"
                            ? generateDurableCommandSnippet(spec)
                            : generateTypedSdkSnippet(spec, apiUrl);
                    void copyToClipboard(text, `ep-${snippetKind}`);
                  }}
                  class="inline-flex items-center gap-1 rounded border px-2 py-1 text-xs hover:bg-muted"
                >
                  {#if copiedField === `ep-${snippetKind}`}<Check size={12} class="text-green-600" />{:else}<Copy size={12} />{/if}
                  {$t("Common.copy")}
                </button>
              </div>
              <pre class="p-3 rounded-lg bg-zinc-950 text-zinc-100 text-xs font-mono overflow-x-auto whitespace-pre-wrap"><code>{snippetKind === "curl"
                ? generateCurlExample(selectedEndpoint)
                : snippetKind === "js"
                  ? generateJsExample(selectedEndpoint)
                  : snippetKind === "typebox"
                    ? generateTypeBoxContract(endpointToCodegenSpec(selectedEndpoint))
                    : snippetKind === "command"
                      ? generateDurableCommandSnippet(endpointToCodegenSpec(selectedEndpoint))
                      : generateTypedSdkSnippet(endpointToCodegenSpec(selectedEndpoint), apiUrl)}</code></pre>
            </div>
          </div>
        {/if}
      </div>
    </div>
  {/if}
</div>

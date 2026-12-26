<script lang="ts">
  import PagePattern from "@svadmin/ui/components/PagePattern.svelte";
  import AutoTable from "@svadmin/ui/components/AutoTable.svelte";
  import DataPanel from "@svadmin/ui/components/content/DataPanel.svelte";
  import FeedbackNotice from "@svadmin/ui/components/content/FeedbackNotice.svelte";
  import StatusBadge from "@svadmin/ui/components/content/StatusBadge.svelte";
  import ProForm from "@svadmin/ui/components/pro-form/ProForm.svelte";
  import ProFormText from "@svadmin/ui/components/pro-form/ProFormText.svelte";
  import ProFormSelect from "@svadmin/ui/components/pro-form/ProFormSelect.svelte";
  import ProFormTextArea from "@svadmin/ui/components/pro-form/ProFormTextArea.svelte";
  import Button from "@svadmin/ui/components/ui/button/button.svelte";
  import Input from "@svadmin/ui/components/ui/input/input.svelte";
  import { apiClient } from "$lib/api";
  import { readDatabaseSqlResponse } from "$lib/database-sql-response";
  import { page } from "$app/state";
  import { t } from "svelte-i18n";
  import { Loader2, Plus, Search, Shield, Trash2, X } from "lucide-svelte";
  import { toast } from "svelte-sonner";
  import { createMutation, createQuery, useQueryClient } from "@tanstack/svelte-query";
  import type { FieldDefinition } from "@svadmin/core";

  interface RlsPolicy {
    policyname: string;
    tablename: string;
    schemaname: string;
    cmd: string;
    roles: string;
    permissive: string;
    qual: string;
  }

  function isRlsPolicy(value: unknown): value is RlsPolicy {
    if (!value || typeof value !== "object" || Array.isArray(value)) return false;
    const data = Object.fromEntries(Object.entries(value));
    return ["policyname", "tablename", "schemaname", "cmd", "roles", "permissive", "qual"]
      .every((key) => typeof data[key] === "string");
  }

  const POLICY_ACTION_KEYS: Record<string, string> = {
    SELECT: "AuthPolicies.action_select",
    INSERT: "AuthPolicies.action_insert",
    UPDATE: "AuthPolicies.action_update",
    DELETE: "AuthPolicies.action_delete",
    ALL: "AuthPolicies.action_all",
  };

  let showAdd = $state(false);
  let addError = $state<string | null>(null);
  let newPolName = $state("");
  let newPolTable = $state("");
  let newPolAction = $state("ALL");
  let newPolRoles = $state("public");
  let newPolUsing = $state("");
  let newPolWithCheck = $state("");
  let searchQuery = $state("");

  const projectRef = $derived(page.params.ref);
  const queryClient = useQueryClient();

  const POLICIES_SQL = `
    SELECT
      pol.polname as policyname,
      c.relname as tablename,
      n.nspname as schemaname,
      CASE pol.polcmd
        WHEN 'r' THEN 'SELECT'
        WHEN 'a' THEN 'INSERT'
        WHEN 'w' THEN 'UPDATE'
        WHEN 'd' THEN 'DELETE'
        WHEN '*' THEN 'ALL'
      END as cmd,
      CASE pol.polpermissive
        WHEN true THEN 'PERMISSIVE'
        ELSE 'RESTRICTIVE'
      END as permissive,
      pg_catalog.array_to_string(ARRAY(SELECT rolname FROM pg_catalog.pg_roles WHERE oid = ANY(pol.polroles)), ', ') as roles,
      COALESCE(pg_catalog.pg_get_expr(pol.polqual, pol.polrelid), '') as qual
    FROM pg_catalog.pg_policy pol
    JOIN pg_catalog.pg_class c ON c.oid = pol.polrelid
    JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname NOT IN ('pg_catalog', 'information_schema')
    ORDER BY n.nspname, c.relname, pol.polname;
  `;

  const policiesQuery = createQuery(() => ({
    queryKey: ["auth_policies", projectRef],
    queryFn: async () => {
      const res = await apiClient(`/v1/projects/${projectRef}/database/query`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ sql: POLICIES_SQL, mode: "read" }),
      });
      const data = await readDatabaseSqlResponse(res);
      const rows: RlsPolicy[] = [];
      for (const row of data.rows) if (isRlsPolicy(row)) rows.push(row);
      return rows;
    },
  }));

  const metaQuery = createQuery(() => ({
    queryKey: ["auth_policies_meta", projectRef],
    queryFn: async () => {
      const tblRes = await apiClient(`/v1/projects/${projectRef}/database/query`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ sql: "SELECT tablename FROM pg_catalog.pg_tables WHERE schemaname = 'public' ORDER BY tablename;", mode: "read" }),
      });
      const tblData = await tblRes.json();
      const tables: string[] = !tblData.error
        ? (tblData.rows || []).map((r: Record<string, unknown>) => String(r.tablename ?? ""))
        : [];
      return { tables };
    },
  }));

  const policies = $derived(policiesQuery.data || []);
  const tables = $derived(metaQuery.data?.tables || []);
  const isLoading = $derived(policiesQuery.isPending);

  const filteredPolicies = $derived(
    (searchQuery.trim()
      ? policies.filter(
          (p) =>
            p.policyname.toLowerCase().includes(searchQuery.toLowerCase()) ||
            p.tablename.toLowerCase().includes(searchQuery.toLowerCase()),
        )
      : policies
    ).map((policy) => ({
      ...policy,
      _key: `${policy.schemaname}.${policy.tablename}.${policy.policyname}`,
    })),
  );

  const fieldDefs = $derived<FieldDefinition[]>([
    { key: "policyname", label: $t("AuthPolicies.policy_name"), type: "text", sortable: true },
    { key: "tablename", label: $t("AuthPolicies.table"), type: "text", sortable: true },
    { key: "cmd", label: $t("AuthPolicies.action"), type: "text" },
    { key: "permissive", label: $t("AuthPolicies.type"), type: "text" },
    { key: "roles", label: $t("AuthPolicies.roles"), type: "text" },
    { key: "qual", label: $t("AuthPolicies.condition"), type: "code" },
  ]);

  const saveMutation = createMutation(() => ({
    mutationFn: async () => {
      let sql = `CREATE POLICY "${newPolName}" ON public."${newPolTable}" FOR ${newPolAction} TO ${newPolRoles}`;
      if (newPolUsing) sql += ` USING (${newPolUsing})`;
      if (newPolWithCheck && (newPolAction === "ALL" || newPolAction === "INSERT" || newPolAction === "UPDATE")) {
        sql += ` WITH CHECK (${newPolWithCheck})`;
      }
      sql += ";";

      const res = await apiClient(`/v1/projects/${projectRef}/database/query`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ sql, mode: "migration" }),
      });
      return readDatabaseSqlResponse(res);
    },
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: ["auth_policies", projectRef] });
      showAdd = false;
      newPolName = "";
      newPolUsing = "";
      newPolWithCheck = "";
      toast.success($t("AuthPolicies.created"));
    },
    onError: (err: unknown) => {
      addError = (err instanceof Error ? err.message : String(err)) || $t("AuthPolicies.create_failed");
    },
  }));

  function savePolicy() {
    if (!newPolName || !newPolTable) {
      addError = $t("AuthPolicies.name_and_table_required");
      return;
    }
    addError = null;
    saveMutation.mutate();
  }

  const deleteMutation = createMutation(() => ({
    mutationFn: async (policy: RlsPolicy) => {
      const sql = `DROP POLICY IF EXISTS "${policy.policyname}" ON "${policy.schemaname}"."${policy.tablename}";`;
      const res = await apiClient(`/v1/projects/${projectRef}/database/query`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ sql, mode: "migration" }),
      });
      return readDatabaseSqlResponse(res);
    },
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: ["auth_policies", projectRef] });
      toast.success($t("AuthPolicies.deleted"));
    },
    onError: (err: unknown) => {
      toast.error((err instanceof Error ? err.message : String(err)) || $t("AuthPolicies.delete_failed"));
    },
  }));

  function deletePolicy(policy: RlsPolicy) {
    if (!confirm($t("AuthPolicies.delete_confirmation", { values: { name: policy.policyname } }))) return;
    deleteMutation.mutate(policy);
  }

  function policyActionLabel(command: string): string {
    const translationKey = POLICY_ACTION_KEYS[command];
    return translationKey ? $t(translationKey) : command;
  }

  function policyTypeLabel(permissive: string): string {
    if (permissive === "PERMISSIVE") return $t("AuthPolicies.type_permissive");
    if (permissive === "RESTRICTIVE") return $t("AuthPolicies.type_restrictive");
    return permissive;
  }
</script>

{#snippet policyNameCell({ record }: { value: unknown; record: Record<string, unknown> })}
    <div class="flex items-center gap-2 font-mono text-xs font-semibold">
      <Shield size={13} class="text-primary" />
      <span>{String(record.policyname ?? "")}</span>
    </div>
  {/snippet}

{#snippet policyTableCell({ record }: { value: unknown; record: Record<string, unknown> })}
    <span class="font-mono text-xs">
      <span class="text-muted-foreground">{String(record.schemaname ?? "")}.</span>{String(record.tablename ?? "")}
    </span>
  {/snippet}

{#snippet policyCmdCell({ record }: { value: unknown; record: Record<string, unknown> })}
    {let policy = $derived(record as unknown as RlsPolicy)}
    <span title={policy.cmd} class="rounded bg-primary/10 px-1.5 py-0.5 font-mono text-[10px] font-bold text-primary">
      {policyActionLabel(policy.cmd)}
    </span>
  {/snippet}

{#snippet policyPermissiveCell({ record }: { value: unknown; record: Record<string, unknown> })}
    {let policy = $derived(record as unknown as RlsPolicy)}
    <span title={policy.permissive}>
      <StatusBadge
        status={policy.permissive === "PERMISSIVE" ? "success" : "danger"}
        label={policyTypeLabel(policy.permissive)}
      />
    </span>
  {/snippet}

{#snippet policyQualCell({ record }: { value: unknown; record: Record<string, unknown> })}
    <span class="block max-w-xs truncate font-mono text-xs text-muted-foreground" title={String(record.qual ?? "")}>
      {String(record.qual || "-")}
    </span>
  {/snippet}

{#snippet policyActions({ record }: { record: Record<string, unknown>; id: string | number })}
    <Button
      variant="ghost"
      size="icon-sm"
      type="button"
      onclick={() => deletePolicy(record as unknown as RlsPolicy)}
      disabled={deleteMutation.isPending}
      title={$t("AuthPolicies.delete")}
    >
      <Trash2 size={14} class="text-destructive" />
    </Button>
  {/snippet}

{#snippet policyEmpty()}
    <div class="flex flex-col items-center justify-center gap-2 py-16 text-muted-foreground">
      <Shield size={36} class="opacity-25" />
      <p class="text-sm font-medium">{$t("AuthPolicies.empty")}</p>
      <p class="text-xs">{$t("AuthPolicies.empty_description")}</p>
    </div>
  {/snippet}

<PagePattern
  kind="list"
  title={$t("AuthPolicies.title")}
  description={$t("AuthPolicies.subtitle")}
  state={isLoading && policies.length === 0 ? "loading" : "ready"}
  stateTitle={$t("AuthPolicies.loading")}
>
  {#snippet actions()}
    <StatusBadge status="info" label={$t("AuthPolicies.policy_count", { values: { count: policies.length } })} />
    <Button type="button" size="sm" onclick={() => { showAdd = !showAdd; }}>
      {#if showAdd}<X size={14} />{:else}<Plus size={14} />{/if}
      {$t(showAdd ? "Common.cancel" : "AuthPolicies.create")}
    </Button>
  {/snippet}

  {#snippet toolbar()}
    <div class="relative max-w-sm">
      <Search size={14} class="pointer-events-none absolute top-1/2 left-3 -translate-y-1/2 text-muted-foreground" />
      <Input
        type="search"
        bind:value={searchQuery}
        placeholder={$t("AuthPolicies.search_placeholder")}
        class="w-full pl-9 text-xs"
      />
    </div>
  {/snippet}

  {#if showAdd}
    <DataPanel title={$t("AuthPolicies.new_policy")}>
      {#if addError}
        <div class="mb-3">
          <FeedbackNotice tone="danger" message={addError} />
        </div>
      {/if}
      <ProForm grid={true} rowProps={{ gutter: 16 }} submitter={false} onFinish={savePolicy}>
        <ProFormText
          name="policyname"
          label={$t("AuthPolicies.policy_name")}
          bind:value={newPolName}
          placeholder={$t("AuthPolicies.policy_name_placeholder")}
          required={true}
          colProps={{ span: 12 }}
        />
        <ProFormSelect
          name="tablename"
          label={$t("AuthPolicies.target_table")}
          value={newPolTable}
          onchange={(next) => { newPolTable = String(next ?? ""); }}
          placeholder={$t("AuthPolicies.select_table")}
          options={tables.map((tbl) => ({ value: tbl, label: tbl }))}
          required={true}
          colProps={{ span: 12 }}
        />
        <ProFormSelect
          name="cmd"
          label={$t("AuthPolicies.action")}
          value={newPolAction}
          onchange={(next) => { newPolAction = String(next || "ALL"); }}
          options={["ALL", "SELECT", "INSERT", "UPDATE", "DELETE"].map((act) => ({ value: act, label: act }))}
          colProps={{ span: 12 }}
        />
        <ProFormText
          name="roles"
          label={$t("AuthPolicies.target_roles")}
          bind:value={newPolRoles}
          placeholder={$t("AuthPolicies.roles_placeholder")}
          colProps={{ span: 12 }}
        />
        <ProFormTextArea
          name="qual"
          label={$t("AuthPolicies.using_expression")}
          bind:value={newPolUsing}
          placeholder={$t("AuthPolicies.using_placeholder")}
          rows={2}
          colProps={{ span: 24 }}
        />
        {#if newPolAction === "ALL" || newPolAction === "INSERT" || newPolAction === "UPDATE"}
          <ProFormTextArea
            name="with_check"
            label={$t("AuthPolicies.with_check_expression")}
            bind:value={newPolWithCheck}
            placeholder={$t("AuthPolicies.with_check_placeholder")}
            rows={2}
            colProps={{ span: 24 }}
          />
        {/if}
        <div class="col-span-full flex justify-end gap-2 pt-2">
          <Button variant="outline" type="button" size="sm" onclick={() => { showAdd = false; }}>
            {$t("Common.cancel")}
          </Button>
          <Button type="submit" size="sm" disabled={saveMutation.isPending || !newPolName || !newPolTable}>
            {#if saveMutation.isPending}<Loader2 size={12} class="animate-spin" />{/if}
            {$t("AuthPolicies.confirm_create")}
          </Button>
        </div>
      </ProForm>
    </DataPanel>
  {/if}








  <AutoTable
    resourceName="auth-policies"
    primaryKey="_key"
    {fieldDefs}
    dataSource={filteredPolicies}
    selectable={false}
    syncWithLocation={false}
    showHeader={false}
    pagination={{ pageSize: 25, hideOnSinglePage: true }}
    columns={{
      policyname: policyNameCell,
      tablename: policyTableCell,
      cmd: policyCmdCell,
      permissive: policyPermissiveCell,
      qual: policyQualCell,
    }}
    rowActions={policyActions}
    emptyState={policyEmpty}
  />
</PagePattern>

<script lang="ts">
  import PagePattern from "@svadmin/ui/components/PagePattern.svelte";
  import AutoTable from "@svadmin/ui/components/AutoTable.svelte";
  import DataPanel from "@svadmin/ui/components/content/DataPanel.svelte";
  import FeedbackNotice from "@svadmin/ui/components/content/FeedbackNotice.svelte";
  import StatusBadge from "@svadmin/ui/components/content/StatusBadge.svelte";
  import ProForm from "@svadmin/ui/components/pro-form/ProForm.svelte";
  import ProFormText from "@svadmin/ui/components/pro-form/ProFormText.svelte";
  import ProFormPassword from "@svadmin/ui/components/pro-form/ProFormPassword.svelte";
  import ProFormSwitch from "@svadmin/ui/components/pro-form/ProFormSwitch.svelte";
  import Button from "@svadmin/ui/components/ui/button/button.svelte";
  import { apiClient } from "$lib/api";
  import { page } from "$app/state";
  import { t } from "svelte-i18n";
  import { Loader2, Plus, Save, Shield, Trash2, User, X } from "lucide-svelte";
  import { createQuery, useQueryClient } from "@tanstack/svelte-query";
  import type { FieldDefinition } from "@svadmin/core";

  interface Role {
    rolname: string;
    rolsuper: boolean;
    rolcanlogin: boolean;
    rolcreatedb: boolean;
    rolcreaterole: boolean;
    rolreplication: boolean;
    rolconnlimit: number;
    active_connections: number;
    member_of: string;
  }

  const projectRef = $derived(page.params.ref);
  const queryClient = useQueryClient();

  const SUPABASE_ROLES = [
    "postgres", "supabase_admin", "supabase_auth_admin", "supabase_storage_admin",
    "supabase_functions_admin", "supabase_read_only_user", "supabase_replication_admin",
    "authenticator", "anon", "authenticated", "service_role", "dashboard_user",
    "pgbouncer", "pgsodium_keyholder", "pgsodium_keyiduser", "pgsodium_keymaker",
  ];

  const ROLE_DESCRIPTION_KEYS: Record<string, string> = {
    anon: "Roles.role_anon",
    authenticated: "Roles.role_authenticated",
    authenticator: "Roles.role_authenticator",
    dashboard_user: "Roles.role_dashboard_user",
    postgres: "Roles.role_postgres",
    service_role: "Roles.role_service_role",
    supabase_read_only_user: "Roles.role_read_only",
  };

  const ROLES_SQL = `
    SELECT
      r.rolname,
      r.rolsuper,
      r.rolcanlogin,
      r.rolcreatedb,
      r.rolcreaterole,
      r.rolreplication,
      r.rolconnlimit,
      COALESCE(s.numbackends, 0)::int as active_connections,
      COALESCE(string_agg(am.rolname, ', '), '') as member_of
    FROM pg_roles r
    LEFT JOIN pg_stat_database s ON s.datname = current_database() AND EXISTS (
      SELECT 1 FROM pg_stat_activity sa WHERE sa.usename = r.rolname AND sa.datname = current_database()
    )
    LEFT JOIN pg_auth_members m ON m.member = r.oid
    LEFT JOIN pg_roles am ON am.oid = m.roleid
    WHERE r.rolname NOT LIKE 'pg_%'
    GROUP BY r.rolname, r.rolsuper, r.rolcanlogin, r.rolcreatedb, r.rolcreaterole, r.rolreplication, r.rolconnlimit, s.numbackends
    ORDER BY r.rolname;
  `;

  const rolesQuery = createQuery(() => ({
    queryKey: ["database_roles", projectRef],
    queryFn: async () => {
      const res = await apiClient(`/v1/projects/${projectRef}/database/query`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ sql: ROLES_SQL, mode: "read" }),
      });
      const data = await res.json();
      if (data.error) throw new Error(data.message || data.error);
      return (data.rows || []) as Role[];
    },
  }));

  const roles = $derived((rolesQuery.data as Role[]) || []);
  const isLoading = $derived(rolesQuery.isPending);
  const error = $derived(rolesQuery.error?.message || null);

  let showCreateRole = $state(false);
  let newRoleName = $state("");
  let newRoleLogin = $state(true);
  let newRoleSuper = $state(false);
  let newRoleCreateDb = $state(false);
  let newRolePassword = $state("");
  let isCreating = $state(false);
  let roleMsg = $state<string | null>(null);

  async function createRole() {
    if (!newRoleName.trim()) {
      roleMsg = `❌ ${$t("Roles.name_required")}`;
      setTimeout(() => (roleMsg = null), 3000);
      return;
    }
    isCreating = true;
    const opts: string[] = [];
    if (newRoleLogin) opts.push("LOGIN");
    if (newRoleSuper) opts.push("SUPERUSER");
    if (newRoleCreateDb) opts.push("CREATEDB");
    if (newRolePassword) opts.push(`PASSWORD '${newRolePassword.replace(/'/g, "''")}'`);
    const sql = `CREATE ROLE "${newRoleName.trim()}" ${opts.join(" ")};`;
    try {
      const res = await apiClient(`/v1/projects/${projectRef}/database/query`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ sql, mode: "migration" }),
      });
      const data = await res.json();
      if (data.error) {
        roleMsg = `❌ ${data.message || data.error}`;
      } else {
        roleMsg = `✅ ${$t("Roles.created", { values: { name: newRoleName } })}`;
        showCreateRole = false;
        newRoleName = "";
        newRolePassword = "";
        queryClient.invalidateQueries({ queryKey: ["database_roles", projectRef] });
      }
    } catch (err: unknown) {
      roleMsg = `❌ ${err instanceof Error ? err.message : String(err)}`;
    } finally {
      isCreating = false;
      setTimeout(() => (roleMsg = null), 4000);
    }
  }

  async function deleteRole(rolename: string) {
    if (!confirm($t("Roles.delete_confirmation", { values: { name: rolename } }))) return;
    try {
      const res = await apiClient(`/v1/projects/${projectRef}/database/query`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ sql: `DROP ROLE IF EXISTS "${rolename}";`, mode: "migration" }),
      });
      const data = await res.json();
      if (data.error) {
        roleMsg = `❌ ${data.message || data.error}`;
      } else {
        roleMsg = $t("Roles.deleted", { values: { name: rolename } });
        queryClient.invalidateQueries({ queryKey: ["database_roles", projectRef] });
      }
    } catch (err: unknown) {
      roleMsg = `❌ ${err instanceof Error ? err.message : String(err)}`;
    } finally {
      setTimeout(() => (roleMsg = null), 4000);
    }
  }

  const supabaseRoles = $derived(roles.filter((r) => SUPABASE_ROLES.includes(r.rolname)));
  const customRoles = $derived(roles.filter((r) => !SUPABASE_ROLES.includes(r.rolname)));

  const managedFields = $derived<FieldDefinition[]>([
    { key: "rolname", label: $t("Roles.name"), type: "text", sortable: true },
    { key: "rolsuper", label: $t("Roles.superuser"), type: "boolean", align: "center" },
    { key: "rolcanlogin", label: $t("Roles.can_login"), type: "boolean", align: "center" },
    { key: "rolcreatedb", label: $t("Roles.can_create_db"), type: "boolean", align: "center" },
    { key: "rolreplication", label: $t("Roles.replication"), type: "boolean", align: "center" },
    { key: "rolconnlimit", label: $t("Roles.connections"), type: "text", align: "center" },
  ]);

  const customFields = $derived<FieldDefinition[]>([
    ...managedFields,
    { key: "member_of", label: $t("Roles.member_of"), type: "text" },
  ]);

  function roleDescription(roleName: string): string {
    const descriptionKey = ROLE_DESCRIPTION_KEYS[roleName];
    return descriptionKey ? $t(descriptionKey) : $t("Roles.role_managed_generic");
  }
</script>

{#snippet managedNameCell({ record }: { value: unknown; record: Record<string, unknown> })}
    <div class="flex items-center gap-2">
      <Shield size={13} class="text-muted-foreground/60" />
      <div>
        <span class="font-mono text-xs font-medium">{String(record.rolname ?? "")}</span>
        <p class="mt-0.5 text-[10px] text-muted-foreground">{roleDescription(String(record.rolname ?? ""))}</p>
      </div>
    </div>
  {/snippet}

{#snippet connLimitCell({ value }: { value: unknown; record: Record<string, unknown> })}
    <span class="font-mono text-xs tabular-nums">{Number(value) === -1 ? "∞" : String(value ?? 0)}</span>
  {/snippet}

{#snippet headerActions()}
      <StatusBadge status="success" label={$t("Roles.protected")} />
    {/snippet}

{#snippet customNameCell({ record }: { value: unknown; record: Record<string, unknown> })}
      <div class="flex items-center gap-2">
        <User size={13} class="text-primary" />
        <span class="font-mono text-xs font-medium">{String(record.rolname ?? "")}</span>
      </div>
    {/snippet}

{#snippet customRoleActions({ record }: { record: Record<string, unknown>; id: string | number })}
      <Button
        variant="ghost"
        size="icon-sm"
        type="button"
        onclick={() => void deleteRole(String(record.rolname ?? ""))}
        title={$t("Roles.delete_action")}
      >
        <Trash2 size={13} class="text-destructive" />
      </Button>
    {/snippet}

<PagePattern
  kind="list"
  title={$t("Roles.title")}
  description={$t("Roles.subtitle")}
  state={isLoading && roles.length === 0 ? "loading" : error ? "error" : "ready"}
  stateTitle={$t("Roles.loading")}
  stateDescription={error ?? undefined}
>
  {#snippet actions()}
    <Button type="button" size="sm" onclick={() => { showCreateRole = !showCreateRole; }}>
      {#if showCreateRole}<X size={14} />{:else}<Plus size={14} />{/if}
      {$t("Roles.create_role")}
    </Button>
  {/snippet}

  {#if roleMsg}
    <FeedbackNotice tone={roleMsg.startsWith("❌") ? "danger" : "info"} message={roleMsg} />
  {/if}

  {#if showCreateRole}
    <DataPanel title={$t("Roles.create_new")}>
      <ProForm grid={true} rowProps={{ gutter: 16 }} submitter={false} onFinish={() => void createRole()}>
        <ProFormText
          name="rolname"
          label={$t("Roles.name")}
          bind:value={newRoleName}
          placeholder="my_role"
          required={true}
          colProps={{ span: 12 }}
        />
        <ProFormPassword
          name="password"
          label={$t("Roles.password_optional")}
          bind:value={newRolePassword}
          placeholder={$t("Roles.optional")}
          colProps={{ span: 12 }}
        />
        <ProFormSwitch name="login" label={`${$t("Roles.allow_login")} (LOGIN)`} bind:checked={newRoleLogin} colProps={{ span: 8 }} />
        <ProFormSwitch name="createdb" label={`${$t("Roles.create_database")} (CREATEDB)`} bind:checked={newRoleCreateDb} colProps={{ span: 8 }} />
        <div class="col-span-full flex justify-end gap-2 pt-2">
          <Button type="submit" size="sm" disabled={isCreating}>
            {#if isCreating}<Loader2 size={12} class="animate-spin" />{:else}<Save size={12} />{/if}
            {$t("Roles.create")}
          </Button>
        </div>
      </ProForm>
    </DataPanel>
  {/if}



  <AutoTable
    resourceName="database-managed-roles"
    primaryKey="rolname"
    fieldDefs={managedFields}
    dataSource={supabaseRoles as unknown as Record<string, unknown>[]}
    selectable={false}
    syncWithLocation={false}
    title={$t("Roles.supabase_managed")}
    pagination={false}
    columns={{ rolname: managedNameCell, rolconnlimit: connLimitCell }}
  >
    </AutoTable>

  {#if customRoles.length > 0}


    <AutoTable
      resourceName="database-custom-roles"
      primaryKey="rolname"
      fieldDefs={customFields}
      dataSource={customRoles as unknown as Record<string, unknown>[]}
      selectable={false}
      syncWithLocation={false}
      title={`${$t("Roles.custom_roles")} (${customRoles.length})`}
      pagination={false}
      columns={{ rolname: customNameCell, rolconnlimit: connLimitCell }}
      rowActions={customRoleActions}
    />
  {/if}
</PagePattern>

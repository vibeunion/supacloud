<script lang="ts">
  import DataPanel from "@svadmin/ui/components/content/DataPanel.svelte";
  import DataState from "@svadmin/ui/components/content/DataState.svelte";
  import FilterToolbar from "@svadmin/ui/components/content/FilterToolbar.svelte";
  import MetricBlock from "@svadmin/ui/components/content/MetricBlock.svelte";
  import StatusBadge from "@svadmin/ui/components/content/StatusBadge.svelte";
  import * as Table from "@svadmin/ui/components/ui/table/index.js";
  import { apiClient } from "$lib/api";
  import { page } from "$app/state";
  import { t } from "svelte-i18n";
  import { ArrowLeft } from "lucide-svelte";
  import { createQuery } from "@tanstack/svelte-query";

  const projectRef = $derived(page.params.ref);
  let userQuery = $state("");

  const authStatsQuery = createQuery(() => ({
    queryKey: ["auth-stats", projectRef],
    queryFn: async () => {
      const accessRes = await apiClient(`/v1/projects/${projectRef}/database/query`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          sql: `SELECT
            has_schema_privilege(current_user, 'auth', 'USAGE') as schema_usage,
            has_table_privilege('auth.users', 'SELECT') as can_select;`,
          mode: "read"
        }),
      });
      const accessData = await accessRes.json();
      const access = accessData.rows?.[0];
      if (!accessRes.ok || !access?.schema_usage || !access?.can_select) {
        return { stats: null, users: [] as Record<string, unknown>[] };
      }

      const res = await apiClient(`/v1/projects/${projectRef}/database/query`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          sql: `SELECT
            count(*) as total_users,
            count(*) FILTER (WHERE created_at > now() - interval '24 hours') as signups_24h,
            count(*) FILTER (WHERE created_at > now() - interval '7 days') as signups_7d,
            count(*) FILTER (WHERE last_sign_in_at > now() - interval '24 hours') as logins_24h,
            count(*) FILTER (WHERE last_sign_in_at > now() - interval '7 days') as logins_7d,
            count(*) FILTER (WHERE confirmed_at IS NOT NULL) as confirmed_users
          FROM auth.users;`,
          mode: "read"
        }),
      });
      if (!res.ok) throw new Error("Failed to fetch auth stats");
      const data = await res.json();
      const rows = data.rows || [];
      const stats = rows.length > 0 ? rows[0] : null;

      const res2 = await apiClient(`/v1/projects/${projectRef}/database/query`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          sql: `SELECT id, email, created_at::text, last_sign_in_at::text,
                confirmed_at IS NOT NULL as confirmed
                FROM auth.users ORDER BY created_at DESC LIMIT 20;`,
          mode: "read"
        }),
      });
      if (!res2.ok) throw new Error("Failed to fetch recent users");
      const data2 = await res2.json();
      const users = (data2.rows || []) as Record<string, unknown>[];

      return { stats, users };
    },
  }));

  const authStats = $derived(authStatsQuery.data?.stats || null);
  const recentUsers = $derived(authStatsQuery.data?.users || []);
  const isLoading = $derived(authStatsQuery.isPending);

  const filteredUsers = $derived.by(() => {
    const q = userQuery.trim().toLowerCase();
    if (!q) return recentUsers;
    return recentUsers.filter(
      (user) =>
        String(user.email || "").toLowerCase().includes(q) ||
        String(user.id || "").toLowerCase().includes(q),
    );
  });
</script>

<div class="flex h-full flex-col space-y-4">
  <div class="flex items-center gap-3">
    <a href={`/project/${projectRef}/reports`} class="rounded-lg p-2 transition-colors hover:bg-muted/50">
      <ArrowLeft size={18} />
    </a>
    <div>
      <h1 class="text-2xl font-bold">{$t("Reports.auth_report_title")}</h1>
      <p class="mt-1 text-sm text-muted-foreground">{$t("Reports.auth_report_subtitle")}</p>
    </div>
  </div>

  {#if isLoading}
    <DataState state="loading" class="flex-1" />
  {:else}
    {#if authStats}
      <div class="grid grid-cols-2 gap-3 md:grid-cols-3 lg:grid-cols-6">
        <MetricBlock label={$t("Reports.total_users")} value={authStats.total_users} />
        <MetricBlock label={$t("Reports.signups_24h")} value={authStats.signups_24h} />
        <MetricBlock label={$t("Reports.signups_7d")} value={authStats.signups_7d} />
        <MetricBlock label={$t("Reports.logins_24h")} value={authStats.logins_24h} />
        <MetricBlock label={$t("Reports.logins_7d")} value={authStats.logins_7d} />
        <MetricBlock label={$t("Reports.confirmed_users")} value={authStats.confirmed_users} />
      </div>
    {/if}

    <DataPanel title={$t("Reports.recent_signups")} padding="none" class="flex-1">
      <div class="border-b p-3">
        <FilterToolbar bind:query={userQuery} placeholder={$t("Reports.email")} />
      </div>
      {#if filteredUsers.length === 0}
        <DataState
          state={userQuery.trim() ? "filtered-empty" : "empty"}
          title={$t("Reports.no_user_data")}
          class="m-4"
        />
      {:else}
        <div class="max-h-[55vh] overflow-auto">
          <Table.Root class="w-full text-left text-xs">
            <Table.Header class="sticky top-0 border-b bg-muted/30">
              <Table.Row>
                <Table.Head class="px-4 py-2 font-semibold text-muted-foreground">{$t("Reports.email")}</Table.Head>
                <Table.Head class="px-4 py-2 font-semibold text-muted-foreground">{$t("Reports.signed_up_at")}</Table.Head>
                <Table.Head class="px-4 py-2 font-semibold text-muted-foreground">{$t("Reports.last_sign_in")}</Table.Head>
                <Table.Head class="px-4 py-2 font-semibold text-muted-foreground">{$t("Reports.status")}</Table.Head>
              </Table.Row>
            </Table.Header>
            <Table.Body class="divide-y divide-border/20 font-mono">
              {#each filteredUsers as user (String(user.id || user.email))}
                <Table.Row class="transition-colors hover:bg-muted/10">
                  <Table.Cell class="px-4 py-2 text-[11px]">{user.email || "-"}</Table.Cell>
                  <Table.Cell class="px-4 py-2 text-[10px] text-muted-foreground">
                    {String(user.created_at || "").substring(0, 19) || "-"}
                  </Table.Cell>
                  <Table.Cell class="px-4 py-2 text-[10px] text-muted-foreground">
                    {String(user.last_sign_in_at || "").substring(0, 19) || "-"}
                  </Table.Cell>
                  <Table.Cell class="px-4 py-2">
                    <StatusBadge
                      status={user.confirmed ? "success" : "warning"}
                      label={user.confirmed ? $t("Reports.confirmed") : $t("Reports.unconfirmed")}
                    />
                  </Table.Cell>
                </Table.Row>
              {/each}
            </Table.Body>
          </Table.Root>
        </div>
      {/if}
    </DataPanel>
  {/if}
</div>

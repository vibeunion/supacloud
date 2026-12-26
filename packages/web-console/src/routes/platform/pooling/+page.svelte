<script lang="ts">
  import DataPanel from "@svadmin/ui/components/content/DataPanel.svelte";
  import DataState from "@svadmin/ui/components/content/DataState.svelte";
  import FeedbackNotice from "@svadmin/ui/components/content/FeedbackNotice.svelte";
  import FilterToolbar from "@svadmin/ui/components/content/FilterToolbar.svelte";
  import MetricBlock from "@svadmin/ui/components/content/MetricBlock.svelte";
  import StatusBadge from "@svadmin/ui/components/content/StatusBadge.svelte";
  import Button from "@svadmin/ui/components/ui/button/button.svelte";
  import * as Table from "@svadmin/ui/components/ui/table/index.js";
  import { apiClient } from "$lib/api";
  import { onMount } from "svelte";
  import { RefreshCw, Trash2 } from "lucide-svelte";
  import { t } from "svelte-i18n";

  let projectRef = $state("");

  async function resolveProjectRef() {
    try {
      const res = await apiClient("/v1/projects");
      const projects: unknown = await res.json();
      if (Array.isArray(projects) && projects.length > 0) {
        const first = projects[0] as Record<string, unknown>;
        if (typeof first.ref === "string") projectRef = first.ref;
      }
    } catch {}
  }

  interface PoolInfo {
    database: string;
    user: string;
    cl_active: string;
    cl_waiting: string;
    sv_active: string;
    sv_idle: string;
    sv_used: string;
    pool_mode: string;
  }

  interface ClientInfo {
    type: string;
    user: string;
    database: string;
    state: string;
    addr: string;
    port: string;
    connect_time: string;
  }

  let pools: PoolInfo[] = $state.raw([]);
  let clients: ClientInfo[] = $state.raw([]);
  let isLoading = $state(true);
  let actionMsg: { tone: "info" | "danger"; text: string } | null = $state.raw(null);
  let searchQuery = $state("");

  async function runBouncerSql(sql: string): Promise<Record<string, unknown>[]> {
    if (!projectRef || projectRef === "default") {
      await resolveProjectRef();
    }
    if (!projectRef || projectRef === "default") {
      return [];
    }
    try {
      const res = await apiClient(`/v1/projects/${projectRef}/database/query`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ sql, mode: "read" }),
      });
      const data = (await res.json()) as { rows?: Record<string, unknown>[] };
      return data.rows || [];
    } catch {
      return [];
    }
  }

  async function fetchDiagnostics() {
    isLoading = true;
    const [poolData, clientData] = await Promise.all([
      runBouncerSql(`SELECT
        datname as database, usename as "user",
        count(*) FILTER (WHERE state = 'active') as cl_active,
        count(*) FILTER (WHERE wait_event IS NOT NULL AND state != 'active') as cl_waiting,
        count(*) FILTER (WHERE state = 'idle') as sv_idle,
        count(*) as sv_used,
        count(*) FILTER (WHERE state = 'active') as sv_active,
        'transaction' as pool_mode
        FROM pg_stat_activity WHERE backend_type = 'client backend'
        GROUP BY datname, usename;`),
      runBouncerSql(`SELECT
        'client' as type, usename as "user", datname as database,
        state, client_addr as addr, client_port::text as port,
        backend_start::text as connect_time
        FROM pg_stat_activity WHERE backend_type = 'client backend'
        ORDER BY backend_start DESC LIMIT 50;`),
    ]);
    pools = poolData as unknown as PoolInfo[];
    clients = clientData as unknown as ClientInfo[];
    isLoading = false;
  }

  async function killIdleConnections() {
    if (!confirm($t("PlatformPooling.disconnect_all_idle_connections_this"))) return;
    actionMsg = null;
    try {
      const result = await runBouncerSql(
        `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE state = 'idle' AND backend_type = 'client backend' AND pid != pg_backend_pid();`,
      );
      actionMsg = {
        tone: "info",
        text: `${$t("PlatformPooling.disconnected")} ${result.length} ${$t("PlatformPooling.idle_connections")}`,
      };
    } catch (err: unknown) {
      actionMsg = { tone: "danger", text: err instanceof Error ? err.message : String(err) };
    }
    setTimeout(() => { actionMsg = null; }, 5000);
    await fetchDiagnostics();
  }

  async function terminateConnection(addr: string, port: string) {
    try {
      await runBouncerSql(`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE client_addr = '${addr}' AND client_port = ${port};`);
      actionMsg = { tone: "info", text: `${$t("PlatformPooling.disconnected_connection_from")} ${addr}:${port}` };
      setTimeout(() => { actionMsg = null; }, 4000);
      await fetchDiagnostics();
    } catch {}
  }

  onMount(async () => {
    await resolveProjectRef();
    if (projectRef) await fetchDiagnostics();
    else isLoading = false;
  });

  const totalActive = $derived(pools.reduce((a, p) => a + parseInt(p.cl_active || "0"), 0));
  const totalWaiting = $derived(pools.reduce((a, p) => a + parseInt(p.cl_waiting || "0"), 0));
  const totalIdle = $derived(pools.reduce((a, p) => a + parseInt(p.sv_idle || "0"), 0));
  const totalUsed = $derived(pools.reduce((a, p) => a + parseInt(p.sv_used || "0"), 0));

  const filteredPools = $derived.by(() => {
    const q = searchQuery.trim().toLowerCase();
    return q
      ? pools.filter(
          (item) =>
            String(item.database ?? "").toLowerCase().includes(q) ||
            String(item.user ?? "").toLowerCase().includes(q),
        )
      : pools;
  });

  const filteredClients = $derived.by(() => {
    const q = searchQuery.trim().toLowerCase();
    return q
      ? clients.filter(
          (item) =>
            String(item.database ?? "").toLowerCase().includes(q) ||
            String(item.user ?? "").toLowerCase().includes(q) ||
            String(item.addr ?? "").toLowerCase().includes(q),
        )
      : clients;
  });

  function poolModeLabel(mode: string): string {
    return mode === "transaction" ? $t("PlatformPooling.transaction_mode") : mode;
  }

  function clientStateLabel(state: string): string {
    if (state === "active") return $t("PlatformPooling.state_active");
    if (state === "idle") return $t("PlatformPooling.state_idle");
    if (state === "waiting") return $t("PlatformPooling.state_waiting");
    return state;
  }

  function formatConnectionTime(connectionTime: string): string {
    return connectionTime
      .replace("T", " ")
      .replace(/\.\d+(?:Z|[+-]\d{2}(?::?\d{2})?)?$/, "")
      .replace(/(?:Z|[+-]\d{2}(?::?\d{2})?)$/, "");
  }
</script>

<div class="space-y-4">
  <div class="flex flex-wrap items-center justify-between gap-3">
    <div>
      <h2 class="text-xl font-bold">{$t("PlatformPooling.connection_pool_diagnostics")}</h2>
      <p class="mt-1 text-xs text-muted-foreground">{$t("PlatformPooling.monitor_pgbouncer_postgresql_pooling_status")}</p>
    </div>
    <div class="flex items-center gap-2">
      <Button variant="destructive" size="sm" type="button" onclick={() => void killIdleConnections()}>
        <Trash2 size={12} />
        {$t("PlatformPooling.disconnect_idle")}
      </Button>
      <Button variant="outline" size="sm" type="button" onclick={() => void fetchDiagnostics()}>
        <RefreshCw size={12} />
        {$t("PlatformPooling.refresh")}
      </Button>
    </div>
  </div>

  {#if actionMsg}
    <FeedbackNotice tone={actionMsg.tone} message={actionMsg.text} />
  {/if}

  {#if isLoading}
    <DataState state="loading" />
  {:else}
    <div class="grid grid-cols-2 gap-3 md:grid-cols-4">
      <MetricBlock label={$t("PlatformPooling.active_1")} value={totalActive} trendTone="positive" />
      <MetricBlock
        label={$t("PlatformPooling.waiting_1")}
        value={totalWaiting}
        trendTone={totalWaiting > 0 ? "warning" : "neutral"}
      />
      <MetricBlock label={$t("PlatformPooling.idle_1")} value={totalIdle} />
      <MetricBlock label={$t("PlatformPooling.total_1")} value={totalUsed} />
    </div>

    <FilterToolbar bind:query={searchQuery} placeholder={$t("PlatformPooling.database_1")} />

    <DataPanel title={$t("PlatformPooling.pool_distribution")} padding="none" headingLevel="h3">
      {#if filteredPools.length === 0}
        <DataState
          state={searchQuery.trim() ? "filtered-empty" : "empty"}
          title={$t("PlatformPooling.no_active_pool_data_yet")}
          class="m-4"
        />
      {:else}
        <div class="overflow-auto">
          <Table.Root class="w-full text-left text-xs">
            <Table.Header class="border-b bg-muted/30">
              <Table.Row>
                <Table.Head class="px-4 py-2.5 font-semibold text-muted-foreground">{$t("PlatformPooling.database_1")}</Table.Head>
                <Table.Head class="px-3 py-2.5 font-semibold text-muted-foreground">{$t("PlatformPooling.user_1")}</Table.Head>
                <Table.Head class="px-3 py-2.5 text-center font-semibold text-muted-foreground">{$t("PlatformPooling.active_1")}</Table.Head>
                <Table.Head class="px-3 py-2.5 text-center font-semibold text-muted-foreground">{$t("PlatformPooling.waiting_1")}</Table.Head>
                <Table.Head class="px-3 py-2.5 text-center font-semibold text-muted-foreground">{$t("PlatformPooling.idle_1")}</Table.Head>
                <Table.Head class="px-3 py-2.5 text-center font-semibold text-muted-foreground">{$t("PlatformPooling.total_1")}</Table.Head>
                <Table.Head class="px-3 py-2.5 font-semibold text-muted-foreground">{$t("PlatformPooling.mode")}</Table.Head>
              </Table.Row>
            </Table.Header>
            <Table.Body class="divide-y divide-border/20">
              {#each filteredPools as pool (`${pool.database}:${pool.user}`)}
                <Table.Row class="transition-colors hover:bg-muted/10">
                  <Table.Cell class="px-4 py-2.5 font-mono font-medium">{pool.database}</Table.Cell>
                  <Table.Cell class="px-3 py-2.5 font-mono text-muted-foreground">{pool.user}</Table.Cell>
                  <Table.Cell class="px-3 py-2.5 text-center font-bold">{pool.cl_active}</Table.Cell>
                  <Table.Cell class="px-3 py-2.5 text-center font-bold">{pool.cl_waiting}</Table.Cell>
                  <Table.Cell class="px-3 py-2.5 text-center text-muted-foreground">{pool.sv_idle}</Table.Cell>
                  <Table.Cell class="px-3 py-2.5 text-center font-bold">{pool.sv_used}</Table.Cell>
                  <Table.Cell class="px-3 py-2.5">
                    <StatusBadge status="info" label={poolModeLabel(pool.pool_mode)} />
                  </Table.Cell>
                </Table.Row>
              {/each}
            </Table.Body>
          </Table.Root>
        </div>
      {/if}
    </DataPanel>

    <DataPanel title={$t("PlatformPooling.client_connection_details_latest_50")} padding="none" headingLevel="h3">
      {#if filteredClients.length === 0}
        <DataState
          state={searchQuery.trim() ? "filtered-empty" : "empty"}
          title={$t("PlatformPooling.no_active_client_connections")}
          class="m-4"
        />
      {:else}
        <div class="max-h-80 overflow-auto">
          <Table.Root class="w-full text-left text-xs">
            <Table.Header class="sticky top-0 border-b bg-muted/30">
              <Table.Row>
                <Table.Head class="px-4 py-2.5 font-semibold text-muted-foreground">{$t("PlatformPooling.user_1")}</Table.Head>
                <Table.Head class="px-3 py-2.5 font-semibold text-muted-foreground">{$t("PlatformPooling.database_1")}</Table.Head>
                <Table.Head class="px-3 py-2.5 font-semibold text-muted-foreground">{$t("PlatformPooling.status")}</Table.Head>
                <Table.Head class="px-3 py-2.5 font-semibold text-muted-foreground">{$t("PlatformPooling.source_ip")}</Table.Head>
                <Table.Head class="px-3 py-2.5 font-semibold text-muted-foreground">{$t("PlatformPooling.connected_at")}</Table.Head>
                <Table.Head class="px-3 py-2.5 text-right font-semibold text-muted-foreground">{$t("PlatformPooling.actions")}</Table.Head>
              </Table.Row>
            </Table.Header>
            <Table.Body class="divide-y divide-border/20">
              {#each filteredClients as client (`${client.user}:${client.database}:${client.addr}:${client.port}:${client.connect_time}`)}
                <Table.Row class="transition-colors hover:bg-muted/10">
                  <Table.Cell class="px-4 py-2.5 font-mono">{client.user}</Table.Cell>
                  <Table.Cell class="px-3 py-2.5 font-mono text-muted-foreground">{client.database}</Table.Cell>
                  <Table.Cell class="px-3 py-2.5">
                    <StatusBadge
                      status={client.state === "active" ? "success" : client.state === "idle" ? "neutral" : "warning"}
                      label={clientStateLabel(client.state)}
                    />
                  </Table.Cell>
                  <Table.Cell class="px-3 py-2.5 font-mono text-muted-foreground">{client.addr || "-"}:{client.port || "-"}</Table.Cell>
                  <Table.Cell class="px-3 py-2.5 text-[10px] text-muted-foreground">{formatConnectionTime(client.connect_time)}</Table.Cell>
                  <Table.Cell class="px-3 py-2.5 text-right">
                    {#if client.state === "idle" && client.addr}
                      <Button variant="outline" size="sm" type="button" onclick={() => void terminateConnection(client.addr, client.port)}>
                        {$t("PlatformPooling.disconnect")}
                      </Button>
                    {/if}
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

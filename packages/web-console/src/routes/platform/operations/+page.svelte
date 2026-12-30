<script lang="ts">
  import DataPanel from "@svadmin/ui/components/content/DataPanel.svelte";
  import DataState from "@svadmin/ui/components/content/DataState.svelte";
  import FeedbackNotice from "@svadmin/ui/components/content/FeedbackNotice.svelte";
  import FilterToolbar from "@svadmin/ui/components/content/FilterToolbar.svelte";
  import MetricBlock from "@svadmin/ui/components/content/MetricBlock.svelte";
  import StatusBadge from "@svadmin/ui/components/content/StatusBadge.svelte";
  import Button from "@svadmin/ui/components/ui/button/button.svelte";
  import Input from "@svadmin/ui/components/ui/input/input.svelte";
  import * as Table from "@svadmin/ui/components/ui/table/index.js";
  import { apiClient } from "$lib/api";
  import { onMount } from "svelte";
  import { AlertTriangle, ArrowRightLeft, CheckCircle2, Loader2, Play, Plus, RefreshCw } from "lucide-svelte";
  import { t } from "svelte-i18n";
  import PlatformCutoverPanel from "./PlatformCutoverPanel.svelte";

  interface Operation {
    id: string;
    name: string;
    desc: string;
    icon: typeof RefreshCw;
    danger: boolean;
    fields: { key: string; label: string; placeholder: string; required: boolean }[];
    action: (params: Record<string, string>) => Promise<string>;
  }

  interface HealthReport {
    status: "OK" | "WARN" | "ERROR";
    component: string;
    message: string;
  }

  let activeOp: string | null = $state.raw(null);
  let confirmDangerOpId: string | null = $state.raw(null);
  let opParams = $state<Record<string, string>>({});
  let isExecuting = $state(false);
  let logs: { time: string; op: string; result: string; success: boolean }[] = $state.raw([]);
  let logQuery = $state("");

  let healthStatus = $state.raw<HealthReport[] | null>(null);
  let isCheckingHealth = $state(false);

  const HEALTH_MESSAGE_KEYS: Record<string, string> = {
    Running: "PlatformOperations.service_running",
    "Service stopped": "PlatformOperations.service_stopped",
    "System not booted by Systemd": "PlatformOperations.systemd_unavailable",
    "Generic PostgreSQL profile active; Pigsty not configured": "PlatformOperations.generic_postgres_profile",
    "Cloud-native storage backend not mounted": "PlatformOperations.storage_not_mounted",
    "Cannot detect storage mount status": "PlatformOperations.storage_mount_unknown",
    "Cannot get disk info": "PlatformOperations.disk_info_unavailable",
    "Database not accepting connections": "PlatformOperations.database_unavailable",
    "Cannot access service status": "PlatformOperations.service_status_unavailable",
    "Standard Mode (Local Storage)": "PlatformOperations.standard_local_storage",
  };

  async function apiCall(url: string, method: string = "GET", body?: unknown): Promise<Record<string, unknown>> {
    const opts: RequestInit = { method, headers: { "Content-Type": "application/json" } };
    if (body) opts.body = JSON.stringify(body);
    const res = await apiClient(url, opts);
    return (await res.json()) as Record<string, unknown>;
  }

  function isHealthReportList(payload: unknown): payload is HealthReport[] {
    return (
      Array.isArray(payload) &&
      payload.every(
        (report) =>
          report &&
          typeof report === "object" &&
          ["OK", "WARN", "ERROR"].includes((report as HealthReport).status) &&
          typeof (report as HealthReport).component === "string" &&
          typeof (report as HealthReport).message === "string",
      )
    );
  }

  const OPERATIONS: Operation[] = $derived([
    {
      id: "reload",
      name: $t("PlatformOperations.reload_configuration"),
      desc: $t("PlatformOperations.reload_postgresql_configuration_postgresqlconf_without"),
      icon: RefreshCw,
      danger: false,
      fields: [{ key: "ip", label: $t("PlatformOperations.node_ip"), placeholder: "127.0.0.1", required: true }],
      action: async (params) => {
        const data = await apiCall("/v1/maintenance/reload", "POST", { ip: params.ip });
        return String(data.message || JSON.stringify(data));
      },
    },
    {
      id: "switchover",
      name: $t("PlatformOperations.primary_switchover"),
      desc: $t("PlatformOperations.switch_the_primary_to_a"),
      icon: ArrowRightLeft,
      danger: true,
      fields: [
        { key: "cluster", label: $t("PlatformOperations.cluster_name"), placeholder: "db-main", required: false },
        { key: "candidate", label: $t("PlatformOperations.candidate_replica"), placeholder: $t("PlatformOperations.leave_blank_to_autoselect"), required: false },
      ],
      action: async (params) => {
        const data = await apiCall("/v1/maintenance/switchover", "POST", {
          cluster: params.cluster || "db-main",
          candidate: params.candidate || undefined,
        });
        return String(data.message || JSON.stringify(data));
      },
    },
    {
      id: "add_replica",
      name: $t("PlatformOperations.add_replica"),
      desc: $t("PlatformOperations.add_a_new_node_as"),
      icon: Plus,
      danger: false,
      fields: [{ key: "ip", label: $t("PlatformOperations.new_node_ip"), placeholder: "10.10.10.12", required: true }],
      action: async (params) => {
        const data = await apiCall("/v1/maintenance/replicas", "POST", { ip: params.ip });
        return String(data.message || JSON.stringify(data));
      },
    },
  ]);

  const okCount = $derived((healthStatus ?? []).filter((item) => item.status === "OK").length);
  const warnCount = $derived((healthStatus ?? []).filter((item) => item.status === "WARN").length);
  const errorCount = $derived((healthStatus ?? []).filter((item) => item.status === "ERROR").length);

  const filteredLogs = $derived.by(() => {
    const q = logQuery.trim().toLowerCase();
    return q
      ? logs.filter(
          (item) =>
            item.op.toLowerCase().includes(q) ||
            item.result.toLowerCase().includes(q),
        )
      : logs;
  });

  async function executeOp(op: Operation) {
    for (const field of op.fields) {
      if (field.required && !opParams[field.key]?.trim()) {
        addLog(op.name, `${$t("PlatformOperations.please_fill_in")} ${field.label}`, false);
        return;
      }
    }
    if (op.danger && confirmDangerOpId !== op.id) {
      confirmDangerOpId = op.id;
      return;
    }
    confirmDangerOpId = null;

    isExecuting = true;
    try {
      const result = await op.action(opParams);
      addLog(op.name, result, true);
    } catch (err: unknown) {
      addLog(op.name, err instanceof Error ? err.message : String(err), false);
    } finally {
      isExecuting = false;
    }
  }

  function addLog(operation: string, message: string, success: boolean) {
    logs = [{ time: new Date().toLocaleString(), op: operation, result: message, success }, ...logs].slice(0, 50);
  }

  async function checkHealth() {
    isCheckingHealth = true;
    try {
      const response = await apiClient("/monitor/health");
      const payload: unknown = await response.json();
      if (!response.ok || !isHealthReportList(payload)) throw new Error($t("PlatformOperations.health_check_failed"));
      healthStatus = payload;
      addLog($t("PlatformOperations.health_check_1"), $t("PlatformOperations.completed"), true);
    } catch (err: unknown) {
      addLog($t("PlatformOperations.health_check_1"), err instanceof Error ? err.message : String(err), false);
    }
    isCheckingHealth = false;
  }

  function selectOp(id: string) {
    activeOp = activeOp === id ? null : id;
    confirmDangerOpId = null;
    opParams = {};
  }

  function healthStatusLabel(status: HealthReport["status"]): string {
    const labels: Record<HealthReport["status"], string> = {
      OK: "PlatformOperations.health_ok",
      WARN: "PlatformOperations.health_warning",
      ERROR: "PlatformOperations.health_error",
    };
    return $t(labels[status]);
  }

  function localizeHealthComponent(component: string) {
    const map: Record<string, string> = {
      "Storage Space": $t("PlatformOperations.storage_space"),
      "Memory Status": $t("PlatformOperations.memory_status"),
      "Management API": $t("PlatformOperations.supacloud_management_api"),
      "Pigsty Infrastructure": $t("PlatformOperations.pigsty_infrastructure"),
      "Database Infrastructure": $t("PlatformOperations.database_infrastructure"),
      "Database (PostgreSQL)": $t("PlatformOperations.database_postgresql"),
      "Cloud-native Storage": $t("PlatformOperations.cloudnative_storage"),
      "Cloud-native Storage (JuiceFS)": $t("PlatformOperations.cloudnative_storage_juicefs"),
      "Database Connection": $t("PlatformOperations.database_connection"),
      "Database Cluster (HA)": $t("PlatformOperations.database_cluster_ha"),
      "Pigsty Engine": $t("PlatformOperations.pigsty_engine"),
    };
    return map[component] || component;
  }

  function localizeDatabaseHealthMessage(message: string): string | null {
    const postgresReady = /^PostgreSQL (.+?) ready \(Active replicas: (\d+)\)$/.exec(message);
    if (postgresReady) {
      return $t("PlatformOperations.postgresql_ready", { values: { version: postgresReady[1], replicas: postgresReady[2] } });
    }

    const pigstyReady = /^Ready \(pig version (v?\S+) (\S+)\)$/i.exec(message);
    if (pigstyReady) {
      const version = pigstyReady[1].startsWith("v") ? pigstyReady[1] : `v${pigstyReady[1]}`;
      const platform = pigstyReady[2].replace(/^linux\//i, "Linux/");
      return $t("PlatformOperations.pigsty_ready", { values: { version, platform } });
    }

    const standalonePostgres = /^PG (.*?) running in single-node mode$/.exec(message);
    if (standalonePostgres) return $t("PlatformOperations.postgresql_single_node", { values: { version: standalonePostgres[1] } });

    return null;
  }

  function localizeResourceHealthMessage(message: string): string | null {
    const availableSpace = /^Available:\s*(.*)/.exec(message);
    if (availableSpace) return $t("PlatformOperations.available_space", { values: { value: availableSpace[1] } });
    const mountedStorage = /^Mounted:\s*(.*)/.exec(message);
    if (mountedStorage) return $t("PlatformOperations.mounted_storage", { values: { value: mountedStorage[1] } });
    const memoryStatus = /^Free (.*?) \/ Total (.*?)$/.exec(message);
    if (memoryStatus) return $t("PlatformOperations.memory_available", { values: { free: memoryStatus[1], total: memoryStatus[2] } });
    const readyDetail = /^Ready \((.+?)\)$/.exec(message);
    if (readyDetail) return $t("PlatformOperations.ready_detail", { values: { detail: readyDetail[1] } });

    return null;
  }

  function localizeHealthMessage(message: string): string {
    const exactMessageKey = HEALTH_MESSAGE_KEYS[message];
    if (exactMessageKey) return $t(exactMessageKey);
    return localizeDatabaseHealthMessage(message) || localizeResourceHealthMessage(message) || message;
  }

  onMount(() => {
    void checkHealth();
  });
</script>

<div class="space-y-4 pb-24">
  <div>
    <h2 class="text-xl font-bold">{$t("PlatformOperations.operations")}</h2>
    <p class="mt-1 text-xs text-muted-foreground">{$t("PlatformOperations.curated_pigsty_patroni_operations_executed")}</p>
  </div>

  {#if healthStatus}
    <div class="grid grid-cols-3 gap-3">
      <MetricBlock label={$t("PlatformOperations.health_ok")} value={okCount} trendTone="positive" />
      <MetricBlock label={$t("PlatformOperations.health_warning")} value={warnCount} trendTone={warnCount > 0 ? "warning" : "neutral"} />
      <MetricBlock label={$t("PlatformOperations.health_error")} value={errorCount} trendTone={errorCount > 0 ? "negative" : "neutral"} />
    </div>
  {/if}

  <DataPanel title={$t("PlatformOperations.cluster_health_check")} headingLevel="h3">
    {#snippet actions()}
      <Button type="button" size="sm" onclick={() => void checkHealth()} disabled={isCheckingHealth}>
        {#if isCheckingHealth}<Loader2 size={12} class="animate-spin" />{:else}<RefreshCw size={12} />{/if}
        {$t("PlatformOperations.run_check")}
      </Button>
    {/snippet}

    {#if !healthStatus}
      <DataState state="loading" title={$t("PlatformOperations.health_check_in_progress")} />
    {:else}
      <div class="grid grid-cols-2 gap-3 md:grid-cols-3">
        {#each healthStatus as report (report.component)}
          <div class="flex flex-col justify-between rounded-lg border p-3">
            <div class="mb-1 text-[10px] font-bold uppercase text-muted-foreground">{localizeHealthComponent(report.component)}</div>
            <div class="mt-1">
              <StatusBadge
                status={report.status === "OK" ? "success" : report.status === "ERROR" ? "danger" : "warning"}
                label={healthStatusLabel(report.status)}
              />
            </div>
            <div class="mt-2 line-clamp-2 text-xs text-muted-foreground" title={localizeHealthMessage(report.message)}>
              {localizeHealthMessage(report.message)}
            </div>
          </div>
        {/each}
      </div>
    {/if}
  </DataPanel>

  <div class="grid grid-cols-1 gap-3 md:grid-cols-3">
    {#each OPERATIONS as op (op.id)}
      <DataPanel padding="none" class={activeOp === op.id ? "ring-2 ring-ring" : ""}>
        <button
          type="button"
          onclick={() => selectOp(op.id)}
          class="w-full border-b px-5 py-4 text-left transition-colors hover:bg-muted/20"
        >
          <div class="flex items-center gap-3">
            <div class="flex h-10 w-10 items-center justify-center rounded-lg {op.danger ? 'bg-destructive/10 text-destructive' : 'bg-primary/10 text-primary'}">
              <op.icon size={20} />
            </div>
            <div>
              <div class="flex items-center gap-2">
                <span class="text-sm font-bold">{op.name}</span>
                {#if op.danger}
                  <StatusBadge status="danger" label={$t("PlatformOperations.danger")} />
                {/if}
              </div>
              <p class="mt-0.5 text-[10px] text-muted-foreground">{op.desc}</p>
            </div>
          </div>
        </button>

        {#if activeOp === op.id}
          <div class="space-y-3 p-4">
            {#each op.fields as field (field.key)}
              <div>
                <label for="op-{op.id}-{field.key}" class="mb-1 block text-xs font-semibold text-muted-foreground">
                  {field.label} {#if field.required}<span class="text-destructive">*</span>{/if}
                </label>
                <Input
                  id="op-{op.id}-{field.key}"
                  bind:value={opParams[field.key]}
                  placeholder={field.placeholder}
                  class="w-full font-mono text-xs"
                />
              </div>
            {/each}
            {#if confirmDangerOpId === op.id}
              <div class="flex items-center gap-2">
                <Button
                  variant="destructive"
                  size="sm"
                  type="button"
                  onclick={() => void executeOp(op)}
                  disabled={isExecuting}
                  class="flex-1"
                >
                  {#if isExecuting}<Loader2 size={14} class="animate-spin" />{:else}<Play size={14} />{/if}
                  {$t("PlatformOperations.confirm_danger_op")}
                </Button>
                <Button variant="ghost" size="sm" type="button" onclick={() => { confirmDangerOpId = null; }}>
                  {$t("Common.cancel")}
                </Button>
              </div>
            {:else}
              <Button
                variant={op.danger ? "destructive" : "default"}
                size="sm"
                type="button"
                onclick={() => void executeOp(op)}
                disabled={isExecuting}
                class="w-full"
              >
                {#if isExecuting}<Loader2 size={14} class="animate-spin" />{:else}<Play size={14} />{/if}
                {$t("PlatformOperations.execute")}
              </Button>
            {/if}
          </div>
        {/if}
      </DataPanel>
    {/each}
  </div>

  <PlatformCutoverPanel onLog={addLog} />

  <DataPanel title={$t("PlatformOperations.operation_logs")} padding="none" headingLevel="h3">
    {#snippet actions()}
      {#if logs.length > 0}
        <Button variant="ghost" size="sm" type="button" onclick={() => { logs = []; }}>
          {$t("PlatformOperations.clear")}
        </Button>
      {/if}
    {/snippet}

    {#if logs.length > 0}
      <div class="border-b p-3">
        <FilterToolbar bind:query={logQuery} placeholder={$t("PlatformOperations.operation")} />
      </div>
    {/if}

    {#if filteredLogs.length === 0}
      <DataState
        state={logQuery.trim() ? "filtered-empty" : "empty"}
        title={$t("PlatformOperations.no_operations_have_been_executed")}
        class="m-4"
      />
    {:else}
      <div class="max-h-64 overflow-auto">
        <Table.Root class="w-full text-left text-xs">
          <Table.Header class="sticky top-0 border-b bg-muted/30">
            <Table.Row>
              <Table.Head class="w-28 px-4 py-2 font-semibold text-muted-foreground">{$t("PlatformOperations.time")}</Table.Head>
              <Table.Head class="w-32 px-3 py-2 font-semibold text-muted-foreground">{$t("PlatformOperations.operation")}</Table.Head>
              <Table.Head class="w-16 px-3 py-2 font-semibold text-muted-foreground">{$t("PlatformOperations.status")}</Table.Head>
              <Table.Head class="px-3 py-2 font-semibold text-muted-foreground">{$t("PlatformOperations.result")}</Table.Head>
            </Table.Row>
          </Table.Header>
          <Table.Body class="divide-y divide-border/20 font-mono">
            {#each filteredLogs as log (`${log.time}-${log.op}-${log.result}-${log.success}`)}
              <Table.Row class="hover:bg-muted/10">
                <Table.Cell class="px-4 py-2 text-muted-foreground">{log.time}</Table.Cell>
                <Table.Cell class="px-3 py-2 font-medium">{log.op}</Table.Cell>
                <Table.Cell class="px-3 py-2">
                  {#if log.success}
                    <CheckCircle2 size={14} class="text-primary" />
                  {:else}
                    <AlertTriangle size={14} class="text-destructive" />
                  {/if}
                </Table.Cell>
                <Table.Cell class="max-w-sm truncate px-3 py-2 text-muted-foreground">{log.result}</Table.Cell>
              </Table.Row>
            {/each}
          </Table.Body>
        </Table.Root>
      </div>
    {/if}
  </DataPanel>

  <FeedbackNotice
    tone="info"
    message={`${$t("PlatformOperations.safety_note")} ${$t("PlatformOperations.only_safetyreviewed_operations_are_exposed")} ${$t("PlatformOperations.all_actions_are_logged_above")}`}
  />
</div>

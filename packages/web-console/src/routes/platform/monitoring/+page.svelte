<script lang="ts">
  import { onMount } from "svelte";
  import { BarChart3, ExternalLink, Maximize2, RefreshCw } from "lucide-svelte";
  import Button from "@svadmin/ui/components/ui/button/button.svelte";
  import Input from "@svadmin/ui/components/ui/input/input.svelte";
  import DataPanel from "@svadmin/ui/components/content/DataPanel.svelte";
  import FeedbackNotice from "@svadmin/ui/components/content/FeedbackNotice.svelte";
  import FilterToolbar from "@svadmin/ui/components/content/FilterToolbar.svelte";
  import MetricBlock from "@svadmin/ui/components/content/MetricBlock.svelte";
  import Modal from "@svadmin/ui/components/Modal.svelte";
  import { t } from "svelte-i18n";
  import { toast } from "svelte-sonner";

  let grafanaHost = $state("");
  let grafanaAvailable = $state(false);
  let grafanaChecking = $state(false);
  let grafanaCheckError = $state<string | null>(null);
  let selectedDashboard = $state("pgsql-overview");
  let dashboardQuery = $state("");
  let isFullscreen = $state(false);
  let iframeLoadFailed = $state(false);

  const DASHBOARDS = [
    { id: "pgsql-overview", label: "PG Overview" },
    { id: "pgsql-instance", label: "PG Instance" },
    { id: "pgsql-database", label: "PG Database" },
    { id: "pgsql-query", label: "PG Query" },
    { id: "pgsql-table", label: "PG Table" },
    { id: "pgsql-activity", label: "PG Activity" },
    { id: "pgsql-replication", label: "PG Replication" },
    { id: "pgsql-persist", label: "PG Persist" },
    { id: "pgcat-overview", label: "Pgbouncer" },
    { id: "node", label: "Node" },
  ];

  const filteredDashboards = $derived.by(() => {
    const q = dashboardQuery.trim().toLowerCase();
    return q
      ? DASHBOARDS.filter((db) => db.label.toLowerCase().includes(q) || db.id.toLowerCase().includes(q))
      : DASHBOARDS;
  });

  const activeDashboardLabel = $derived(
    DASHBOARDS.find((db) => db.id === selectedDashboard)?.label ?? selectedDashboard,
  );

  async function checkGrafanaHealth(url: string) {
    const trimmed = url.trim().replace(/\/+$/, "");
    grafanaCheckError = null;
    if (!trimmed) {
      grafanaAvailable = false;
      grafanaCheckError = $t("PlatformMonitoring.enter_grafana_url");
      return;
    }

    grafanaChecking = true;
    try {
      const healthUrl = new URL(`${trimmed}/api/health`);
      const isSameOrigin = healthUrl.origin === window.location.origin;
      if (!isSameOrigin) {
        grafanaAvailable = true;
        return;
      }

      const res = await fetch(healthUrl, {
        headers: { Accept: "application/json" },
        cache: "no-store",
        signal: AbortSignal.timeout(5000),
      });
      const contentType = res.headers.get("content-type") || "";
      grafanaAvailable = res.ok && contentType.includes("application/json");
      if (!grafanaAvailable) {
        grafanaCheckError = res.ok
          ? $t("PlatformMonitoring.health_not_json")
          : $t("PlatformMonitoring.health_http_error", { values: { status: res.status } });
      }
    } catch {
      grafanaAvailable = false;
      grafanaCheckError = $t("PlatformMonitoring.connection_failed");
    } finally {
      grafanaChecking = false;
    }
  }

  async function runGrafanaHealthCheck() {
    await checkGrafanaHealth(grafanaHost);
    if (grafanaAvailable) {
      toast.success($t("PlatformMonitoring.health_check_succeeded"));
      return;
    }
    toast.error(grafanaCheckError || $t("PlatformMonitoring.health_check_failed"));
  }

  function resetGrafanaHealth() {
    grafanaAvailable = false;
    grafanaCheckError = null;
    iframeLoadFailed = false;
  }

  function selectDashboard(id: string) {
    selectedDashboard = id;
    iframeLoadFailed = false;
  }

  function handleGrafanaFrameError() {
    iframeLoadFailed = true;
    toast.error($t("PlatformMonitoring.dashboard_load_failed"));
  }

  async function detectGrafanaHost() {
    const protocol = window.location.protocol;
    const host = window.location.hostname;
    if (host === "localhost" || host === "127.0.0.1") {
      grafanaHost = `${protocol}//${host}:3000/grafana`;
    } else {
      grafanaHost = `${protocol}//${host}/grafana`;
    }
    await checkGrafanaHealth(grafanaHost);
  }

  const grafanaUrl = $derived(`${grafanaHost}/d/${selectedDashboard}?orgId=1&kiosk=tv&theme=dark`);

  onMount(() => {
    void detectGrafanaHost();
  });
</script>

<div class="space-y-4">
  <div class="grid grid-cols-1 gap-3 sm:grid-cols-3">
    <MetricBlock
      label={$t("PlatformMonitoring.health_check")}
      value={grafanaChecking ? $t("PlatformMonitoring.health_checking") : grafanaAvailable ? $t("Common.healthy") : $t("Common.unhealthy")}
      detail={grafanaHost || "—"}
      trendTone={grafanaAvailable ? "positive" : "warning"}
    />
    <MetricBlock
      label={$t("PlatformMonitoring.grafana_monitoring_dashboard")}
      value={activeDashboardLabel}
      detail={selectedDashboard}
    />
    <MetricBlock
      label="Prometheus / Pigsty"
      value={`${filteredDashboards.length} / ${DASHBOARDS.length}`}
    />
  </div>

  <DataPanel
    title={$t("PlatformMonitoring.grafana_monitoring_dashboard")}
    description={$t("PlatformMonitoring.embedded_pigsty_prometheus_grafana_dashboards")}
  >
    {#snippet actions()}
      <div class="flex items-center gap-2">
        <Button variant="outline" size="sm" href={grafanaHost} target="_blank" rel="noopener noreferrer">
          <ExternalLink size={12} />
          {$t("PlatformMonitoring.open_in_new_window")}
        </Button>
        <Button variant="outline" size="sm" type="button" onclick={() => (isFullscreen = !isFullscreen)}>
          <Maximize2 size={12} />
          {isFullscreen ? $t("PlatformMonitoring.exit_fullscreen") : $t("PlatformMonitoring.fullscreen")}
        </Button>
      </div>
    {/snippet}

    <div class="space-y-4">
      <div class="space-y-2">
        <FilterToolbar bind:query={dashboardQuery} placeholder="PG Overview / Pgbouncer / Node">
          {#snippet filters()}
            <div class="flex flex-wrap items-center gap-2">
              <label for="grafana-host-input" class="shrink-0 text-xs font-medium text-muted-foreground">
                {$t("PlatformMonitoring.grafana_url")}
              </label>
              <Input
                id="grafana-host-input"
                bind:value={grafanaHost}
                oninput={resetGrafanaHealth}
                class="w-64 font-mono text-xs"
                placeholder={$t("PlatformMonitoring.grafana_url_placeholder")}
              />
            </div>
          {/snippet}
          {#snippet actions()}
            <Button variant="outline" size="sm" type="button" onclick={runGrafanaHealthCheck} disabled={grafanaChecking} aria-busy={grafanaChecking}>
              <RefreshCw size={12} class={grafanaChecking ? "animate-spin" : ""} />
              {grafanaChecking ? $t("PlatformMonitoring.health_checking") : $t("PlatformMonitoring.health_check")}
            </Button>
          {/snippet}
        </FilterToolbar>
        {#if grafanaCheckError}
          <FeedbackNotice tone="danger" message={grafanaCheckError} />
        {/if}
      </div>

      <div class="flex items-center gap-2 overflow-x-auto pb-1">
        {#each filteredDashboards as db (db.id)}
          <Button
            variant={selectedDashboard === db.id ? "default" : "outline"}
            size="sm"
            type="button"
            onclick={() => selectDashboard(db.id)}
            title={$t("PlatformMonitoring.dashboard_" + db.id)}
          >
            {db.label}
          </Button>
        {/each}
      </div>

      <div class="overflow-hidden rounded-lg border bg-card">
        {#if grafanaHost && grafanaAvailable && !iframeLoadFailed}
          <iframe
            src={grafanaUrl}
            title={$t("PlatformMonitoring.grafana_monitoring_dashboard")}
            class="h-[70vh] w-full border-0"
            allow="fullscreen"
            onerror={handleGrafanaFrameError}
          ></iframe>
        {:else}
          <div class="flex flex-col items-center justify-center gap-3 py-24 text-muted-foreground">
            <BarChart3 size={40} class="opacity-30" />
            <p class="text-sm">
              {grafanaChecking
                ? $t("PlatformMonitoring.health_checking")
                : iframeLoadFailed
                  ? $t("PlatformMonitoring.dashboard_load_failed_desc")
                  : $t("PlatformMonitoring.please_enter_the_grafana_server")}
            </p>
            <p class="text-xs opacity-70">
              {iframeLoadFailed
                ? $t("PlatformMonitoring.dashboard_load_failed_hint")
                : $t("PlatformMonitoring.invalid_health_hint")}
            </p>
            {#if iframeLoadFailed}
              <Button variant="outline" size="sm" type="button" onclick={runGrafanaHealthCheck}>
                <RefreshCw size={12} />
                {$t("PlatformMonitoring.retry_health_check")}
              </Button>
            {/if}
          </div>
        {/if}
      </div>
    </div>
  </DataPanel>
</div>

<Modal
  bind:open={isFullscreen}
  title={$t("PlatformMonitoring.grafana_monitoring_dashboard")}
  width="96vw"
  footer={false}
  onCancel={() => { isFullscreen = false; }}
>
  {#if grafanaHost && grafanaAvailable && !iframeLoadFailed}
    <iframe
      src={grafanaUrl}
      title={$t("PlatformMonitoring.grafana_monitoring_dashboard")}
      class="h-[82vh] w-full rounded border-0"
      allow="fullscreen"
      onerror={handleGrafanaFrameError}
    ></iframe>
  {/if}
</Modal>

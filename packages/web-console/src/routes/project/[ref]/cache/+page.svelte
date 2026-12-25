<script lang="ts">
  import DataPanel from "@svadmin/ui/components/content/DataPanel.svelte";
  import DataState from "@svadmin/ui/components/content/DataState.svelte";
  import FeedbackNotice from "@svadmin/ui/components/content/FeedbackNotice.svelte";
  import MetricBlock from "@svadmin/ui/components/content/MetricBlock.svelte";
  import Button from "@svadmin/ui/components/ui/button/button.svelte";
  import Input from "@svadmin/ui/components/ui/input/input.svelte";
  import Textarea from "@svadmin/ui/components/ui/textarea/textarea.svelte";
  import NativeCustomizableSelect from "@svadmin/ui/components/NativeCustomizableSelect.svelte";
  import { page } from "$app/state";
  import { apiClient } from "$lib/api";
  import { onMount } from "svelte";
  import { Loader2, MemoryStick, RefreshCw } from "lucide-svelte";
  import { t } from "svelte-i18n";
  import { toast } from "svelte-sonner";

  type CacheOperation = "get" | "set" | "delete" | "ttl" | "getset" | "getdel";

  type ProjectCacheStatus = {
    projectRef: string;
    configured: boolean;
    active: boolean;
    configurationCurrent: boolean;
    leases: number;
    lastUsedAt: string | null;
  };

  const projectRef = $derived(page.params.ref ?? "");
  let status = $state<ProjectCacheStatus | null>(null);
  let operation = $state<CacheOperation>("get");
  const requiresValue = $derived(operation === "set" || operation === "getset");
  let key = $state("");
  let valueInput = $state("{}");
  let ttlInput = $state("");
  let operationResult = $state<unknown>(null);
  let hasResult = $state(false);
  let confirmation = $state("");
  let loading = $state(true);
  let refreshing = $state(false);
  let executing = $state(false);
  let flushing = $state(false);
  let loadError = $state<string | null>(null);

  async function readPayload(response: Response): Promise<Record<string, unknown>> {
    const value: unknown = await response.json().catch(() => ({}));
    return value && typeof value === "object" && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : {};
  }

  function responseMessage(payload: Record<string, unknown>, fallback: string) {
    if (typeof payload.message === "string") return payload.message;
    if (typeof payload.error === "string") return payload.error;
    return fallback;
  }

  function errorMessage(error: unknown) {
    return error instanceof Error ? error.message : $t("Cache.request_failed");
  }

  function formatJson(jsonValue: unknown) {
    return JSON.stringify(jsonValue, null, 2) ?? "null";
  }

  function formatDate(value: string | null) {
    return value ? new Date(value).toLocaleString() : $t("Cache.never_used");
  }

  async function loadStatus(silent = false) {
    if (silent) refreshing = true;
    else {
      loading = true;
      loadError = null;
    }
    try {
      const response = await apiClient(`/v1/projects/${encodeURIComponent(projectRef)}/cache`);
      const payload = await readPayload(response);
      if (!response.ok) throw new Error(responseMessage(payload, $t("Cache.request_failed")));
      status = payload as unknown as ProjectCacheStatus;
      if (!status.configurationCurrent && !refreshing) void refreshConfiguration();
    } catch (error) {
      const message = errorMessage(error);
      if (!silent) loadError = message;
      toast.error(message);
    } finally {
      loading = false;
      refreshing = false;
    }
  }

  async function refreshConfiguration() {
    if (refreshing) return;
    refreshing = true;
    try {
      await postCacheRequest("refresh", {});
      await loadStatus(true);
    } catch (error) {
      toast.error(errorMessage(error));
    } finally {
      refreshing = false;
    }
  }

  function buildOperationPayload() {
    const normalizedKey = key.trim();
    if (!normalizedKey) {
      throw new Error($t("Cache.key_required"));
    }

    const requestPayload: Record<string, unknown> = { op: operation, key: normalizedKey };
    if (requiresValue) {
      try {
        requestPayload.value = JSON.parse(valueInput);
      } catch {
        throw new Error($t("Cache.invalid_json"));
      }
    }
    if (operation === "set" && ttlInput.trim()) {
      const ttl = Number(ttlInput);
      if (!Number.isSafeInteger(ttl) || ttl < 0) {
        throw new Error($t("Cache.invalid_ttl"));
      }
      requestPayload.ttl_ms = ttl;
    }
    return requestPayload;
  }

  async function postCacheRequest(pathSuffix: string, requestPayload: Record<string, unknown>) {
    const response = await apiClient(
      `/v1/projects/${encodeURIComponent(projectRef)}/cache/${pathSuffix}`,
      { method: "POST", body: JSON.stringify(requestPayload) },
    );
    const responsePayload = await readPayload(response);
    if (!response.ok) throw new Error(responseMessage(responsePayload, $t("Cache.request_failed")));
    return responsePayload;
  }

  async function executeOperation() {
    let requestPayload: Record<string, unknown>;
    try {
      requestPayload = buildOperationPayload();
    } catch (error) {
      toast.error(errorMessage(error));
      return;
    }
    executing = true;
    try {
      const responsePayload = await postCacheRequest("operations", requestPayload);
      operationResult = responsePayload;
      hasResult = true;
      toast.success($t("Cache.operation_success"));
      await loadStatus(true);
    } catch (error) {
      toast.error(errorMessage(error));
    } finally {
      executing = false;
    }
  }

  async function flushProjectCache() {
    if (confirmation !== projectRef) return;
    if (!window.confirm($t("Cache.flush_confirm", { values: { projectRef } }))) return;

    flushing = true;
    try {
      const responsePayload = await postCacheRequest("flush", { confirmation: projectRef });
      const deleted = typeof responsePayload.deleted === "number" ? responsePayload.deleted : 0;
      confirmation = "";
      operationResult = responsePayload;
      hasResult = true;
      toast.success($t("Cache.flush_success", { values: { count: deleted } }));
      await loadStatus(true);
    } catch (error) {
      toast.error(errorMessage(error));
    } finally {
      flushing = false;
    }
  }

  onMount(() => {
    void loadStatus();
  });
</script>

<div class="space-y-6">
  <div class="flex flex-wrap items-start justify-between gap-4">
    <div>
      <div class="flex items-center gap-2">
        <MemoryStick class="h-6 w-6 text-primary" />
        <h1 class="text-2xl font-bold">{$t("Cache.title")}</h1>
      </div>
      <p class="mt-1 text-sm text-muted-foreground">{$t("Cache.project_subtitle")}</p>
    </div>
    <Button
      variant="outline"
      size="sm"
      type="button"
      onclick={() => (status && !status.configurationCurrent ? void refreshConfiguration() : void loadStatus(true))}
      disabled={refreshing}
    >
      <RefreshCw class={refreshing ? "h-4 w-4 animate-spin" : "h-4 w-4"} />
      {$t("Cache.refresh")}
    </Button>
  </div>

  {#if loading}
    <DataState state="loading" title={$t("Cache.loading")} />
  {:else if loadError}
    <FeedbackNotice tone="danger" message={loadError} />
  {:else if status}
    <div class="grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
      <MetricBlock
        label={$t("Cache.data_plane")}
        value={status.configured ? $t("Cache.configured") : $t("Cache.not_configured")}
        trendTone={status.configured ? "positive" : "warning"}
      />
      <MetricBlock
        label={$t("Cache.active")}
        value={status.active ? $t("Cache.active") : $t("Cache.inactive")}
        trendTone={status.active ? "positive" : "neutral"}
      />
      <MetricBlock label={$t("Cache.leases")} value={status.leases} />
      <MetricBlock label={$t("Cache.last_used")} value={formatDate(status.lastUsedAt)} />
    </div>

    <FeedbackNotice
      tone={status.configurationCurrent ? "info" : "warning"}
      message={status.configurationCurrent ? $t("Cache.config_current") : refreshing ? $t("Cache.config_syncing") : $t("Cache.config_stale")}
    />
    {#if !status.configurationCurrent}
      <div class="flex justify-end">
        <Button variant="outline" size="sm" type="button" onclick={() => void refreshConfiguration()} disabled={refreshing}>
          <RefreshCw class={refreshing ? "h-3.5 w-3.5 animate-spin" : "h-3.5 w-3.5"} />
          {$t("Cache.refresh")}
        </Button>
      </div>
    {/if}
  {/if}

  <div class="grid gap-6 xl:grid-cols-[minmax(0,1.25fr)_minmax(320px,0.75fr)]">
    <DataPanel title={$t("Cache.exact_key_title")} description={$t("Cache.exact_key_desc")}>
      <div class="grid gap-4 md:grid-cols-[180px_minmax(0,1fr)]">
        <label class="space-y-1.5 text-sm">
          <span class="font-medium">{$t("Cache.operation")}</span>
          <NativeCustomizableSelect
            value={operation}
            onchange={(next) => { operation = next as CacheOperation; }}
            options={[
              { value: "get", label: $t("Cache.operation_get") },
              { value: "set", label: $t("Cache.operation_set") },
              { value: "delete", label: $t("Cache.operation_delete") },
              { value: "ttl", label: $t("Cache.operation_ttl") },
              { value: "getset", label: $t("Cache.operation_getset") },
              { value: "getdel", label: $t("Cache.operation_getdel") },
            ]}
            class="w-full font-mono text-sm"
          />
        </label>
        <label class="space-y-1.5 text-sm">
          <span class="font-medium">{$t("Cache.key")}</span>
          <Input bind:value={key} maxlength={512} placeholder="session:user:42" class="w-full font-mono text-sm" />
        </label>
      </div>

      {#if requiresValue}
        <label class="mt-4 block space-y-1.5 text-sm">
          <span class="font-medium">{$t("Cache.value_json")}</span>
          <Textarea bind:value={valueInput} rows={7} spellcheck={false} class="w-full rounded-lg border bg-background px-3 py-2.5 font-mono text-sm" />
        </label>
      {/if}

      {#if operation === "set"}
        <label class="mt-4 block max-w-xs space-y-1.5 text-sm">
          <span class="font-medium">{$t("Cache.ttl_ms")}</span>
          <Input bind:value={ttlInput} inputmode="numeric" placeholder="60000" class="w-full font-mono text-sm" />
        </label>
      {/if}

      <div class="mt-5">
        <Button type="button" onclick={() => void executeOperation()} disabled={executing || !status?.configured}>
          {#if executing}<Loader2 class="h-4 w-4 animate-spin" />{/if}
          {executing ? $t("Cache.executing") : $t("Cache.execute")}
        </Button>
      </div>
    </DataPanel>

    <DataPanel title={$t("Cache.result")}>
      {#if hasResult}
        <pre class="max-h-[420px] overflow-auto rounded-lg border bg-muted/40 p-4 font-mono text-xs leading-5">{formatJson(operationResult)}</pre>
      {:else}
        <DataState state="empty" title={$t("Cache.no_result")} />
      {/if}
    </DataPanel>
  </div>

  <DataPanel title={$t("Cache.flush_title")} description={$t("Cache.flush_desc")}>
    <div class="flex flex-col gap-3 sm:flex-row">
      <Input
        bind:value={confirmation}
        aria-label={$t("Cache.confirmation")}
        placeholder={$t("Cache.confirmation_placeholder", { values: { projectRef } })}
        class="min-w-0 flex-1 font-mono text-sm"
      />
      <Button
        variant="destructive"
        type="button"
        onclick={() => void flushProjectCache()}
        disabled={flushing || confirmation !== projectRef || !status?.configured}
      >
        {#if flushing}<Loader2 class="h-4 w-4 animate-spin" />{/if}
        {flushing ? $t("Cache.flushing") : $t("Cache.flush")}
      </Button>
    </div>
  </DataPanel>
</div>

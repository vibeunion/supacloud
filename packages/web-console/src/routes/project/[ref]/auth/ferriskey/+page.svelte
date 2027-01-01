<script lang="ts">
  import { resolve } from "$app/paths";
  import { page } from "$app/state";
  import PagePattern from "@svadmin/ui/components/PagePattern.svelte";
  import DataPanel from "@svadmin/ui/components/content/DataPanel.svelte";
  import StatusBadge from "@svadmin/ui/components/content/StatusBadge.svelte";
  import Button from "@svadmin/ui/components/ui/button/button.svelte";
  import Input from "@svadmin/ui/components/ui/input/input.svelte";
  import * as Table from "@svadmin/ui/components/ui/table/index.js";
  import { t } from "svelte-i18n";
  import { Copy, ExternalLink, Loader2, RefreshCw, Shield, Sparkles, Zap } from "lucide-svelte";
  import { toast } from "svelte-sonner";
  import {
    loadFerrisKeyStatus,
    provisionFerrisKeyRealm,
    type DomesticChannelAlias,
    type FerrisKeyBlueprintSummary,
    type FerrisKeyStatusSnapshot,
  } from "$lib/auth-ferriskey";
  import FerrisKeyMigrationPanel from "./FerrisKeyMigrationPanel.svelte";

  const projectRef = $derived(page.params.ref ?? "");

  let loading = $state(true);
  let loadError = $state<string | null>(null);
  let status = $state.raw<FerrisKeyStatusSnapshot | null>(null);
  let activeBlueprint = $state.raw<FerrisKeyBlueprintSummary | null>(null);
  let redirectUrisText = $state("");
  let provisioning = $state<"preview" | "live" | null>(null);
  let refreshNonce = $state(0);

  $effect(() => {
    const ref = projectRef;
    refreshNonce;
    const controller = new AbortController();
    loading = Boolean(ref);
    loadError = null;
    if (!ref) return () => controller.abort();

    void (async () => {
      try {
        const snapshot = await loadFerrisKeyStatus(ref, undefined, controller.signal);
        if (controller.signal.aborted || projectRef !== ref) return;
        status = snapshot;
        activeBlueprint = snapshot.blueprint;
        if (!redirectUrisText.trim()) {
          redirectUrisText = snapshot.blueprint.web_client.redirect_uris.join(", ");
        }
      } catch (error: unknown) {
        if (!controller.signal.aborted && projectRef === ref) {
          loadError = error instanceof Error ? error.message : $t("FerrisKey.load_failed");
        }
      } finally {
        if (!controller.signal.aborted && projectRef === ref) {
          loading = false;
        }
      }
    })();

    return () => controller.abort();
  });

  function reloadStatus() {
    refreshNonce += 1;
  }

  async function copyValue(value: string) {
    try {
      if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(value);
      }
      toast.success($t("FerrisKey.copied"));
    } catch {
      toast.error($t("FerrisKey.copy_failed"));
    }
  }

  async function runProvision(applyLive: boolean) {
    const ref = projectRef;
    if (!ref || provisioning) return;
    provisioning = applyLive ? "live" : "preview";
    try {
      const uris = redirectUrisText
        .split(/[\n,]+/)
        .map((item) => item.trim())
        .filter(Boolean);
      const receipt = await provisionFerrisKeyRealm(ref, {
        allowed_redirect_uris: uris,
        apply_live: applyLive,
      });
      if (projectRef !== ref) return;
      activeBlueprint = receipt.blueprint;
      if (receipt.applied_live) {
        toast.success($t("FerrisKey.provision_live_ok"));
        reloadStatus();
      } else {
        toast.success(
          $t("FerrisKey.provision_preview_ok", { values: { count: receipt.abyss_provider_count } }),
        );
      }
    } catch (error: unknown) {
      if (projectRef === ref) {
        toast.error(error instanceof Error ? error.message : $t("FerrisKey.provision_failed"));
      }
    } finally {
      if (projectRef === ref) provisioning = null;
    }
  }

  const CHANNEL_LABEL_KEYS: Record<DomesticChannelAlias, string> = {
    wechat_open: "FerrisKey.channel_wechat_open",
    wechat_mp: "FerrisKey.channel_wechat_mp",
    alipay: "FerrisKey.channel_alipay",
    dingtalk: "FerrisKey.channel_dingtalk",
    wecom: "FerrisKey.channel_wecom",
    feishu: "FerrisKey.channel_feishu",
    wechat_miniprogram: "FerrisKey.channel_wechat_miniprogram",
    tencent_sms: "FerrisKey.channel_tencent_sms",
  };

  function channelSettingsHref(route: "providers" | "sms"): string {
    return route === "sms"
      ? resolve("/project/[ref]/auth/sms", { ref: projectRef })
      : resolve("/project/[ref]/auth/providers", { ref: projectRef });
  }
</script>

<PagePattern
  kind="detail"
  title={$t("FerrisKey.title")}
  description={$t("FerrisKey.subtitle")}
  state={loading && !status ? "loading" : "ready"}
>
  {#snippet actions()}
    <Button type="button" variant="outline" size="sm" onclick={reloadStatus} disabled={loading}>
      <RefreshCw class="h-3.5 w-3.5 {loading ? 'animate-spin' : ''}" />
      {$t("FerrisKey.refresh")}
    </Button>
  {/snippet}

  {#if loadError}
    <div role="alert" class="rounded-xl border border-destructive/30 bg-destructive/5 px-4 py-3 text-xs text-destructive flex items-center justify-between gap-3">
      <span>{loadError}</span>
      <Button type="button" variant="outline" size="sm" onclick={reloadStatus}>
        {$t("Common.retry")}
      </Button>
    </div>
  {:else if status}
    {@const blueprint = activeBlueprint ?? status.blueprint}
    <div class="space-y-5">
      <div class="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
        <div class="rounded-xl border bg-card p-4">
          <div class="text-xs text-muted-foreground">{$t("FerrisKey.kpi_engine")}</div>
          <div class="mt-1.5 flex items-center gap-2 text-sm font-bold">
            <Shield class="h-4 w-4 text-primary" />
            <span>{$t("FerrisKey.kpi_engine_val")}</span>
          </div>
        </div>
        <div class="rounded-xl border bg-card p-4">
          <div class="text-xs text-muted-foreground">{$t("FerrisKey.kpi_realm")}</div>
          <div class="mt-1.5 font-mono text-sm font-bold text-primary">/realms/{status.realm}</div>
        </div>
        <div class="rounded-xl border bg-card p-4">
          <div class="text-xs text-muted-foreground">{$t("FerrisKey.kpi_daemon")}</div>
          <div class="mt-1.5">
            <StatusBadge
              status={status.ferriskey_configured ? "success" : "warning"}
              label={$t(status.ferriskey_configured ? "FerrisKey.kpi_daemon_ready" : "FerrisKey.kpi_daemon_blueprint")}
            />
          </div>
        </div>
        <div class="rounded-xl border bg-card p-4">
          <div class="text-xs text-muted-foreground">{$t("FerrisKey.kpi_projected_users")}</div>
          <div class="mt-1.5 text-xl font-bold tabular-nums">{status.projected_users_count}</div>
        </div>
      </div>

      <DataPanel title={$t("FerrisKey.endpoints_title")}>
        <div class="grid grid-cols-1 gap-3 md:grid-cols-2">
          {#each [
            { label: $t("FerrisKey.issuer_label"), value: status.issuer },
            { label: $t("FerrisKey.discovery_label"), value: status.oidc_discovery_url },
            { label: $t("FerrisKey.jwks_label"), value: status.jwks_url },
            { label: $t("FerrisKey.webhook_label"), value: status.webhook_endpoint },
          ] as item (item.label)}
            <div class="rounded-lg border border-border/60 bg-muted/20 p-3 space-y-1">
              <div class="flex items-center justify-between gap-2">
                <span class="text-[11px] font-semibold text-muted-foreground uppercase">{item.label}</span>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-sm"
                  onclick={() => void copyValue(item.value)}
                  aria-label={`${$t("Common.copy")} ${item.label}`}
                >
                  <Copy class="h-3.5 w-3.5" />
                </Button>
              </div>
              <code class="block break-all font-mono text-xs text-foreground">{item.value}</code>
            </div>
          {/each}
        </div>
      </DataPanel>

      <DataPanel title={$t("FerrisKey.provision_title")} description={$t("FerrisKey.provision_desc")}>
        <div class="space-y-4">
          <div class="grid grid-cols-1 gap-3 md:grid-cols-2 lg:grid-cols-4">
            <div class="rounded-lg border bg-muted/15 p-3">
              <div class="text-[11px] text-muted-foreground">{$t("FerrisKey.web_client_label")}</div>
              <div class="mt-1 font-mono text-xs font-semibold">{blueprint.web_client.client_id}</div>
              <div class="mt-0.5 text-[10px] text-muted-foreground">PKCE · Public · {blueprint.default_signing_algorithm}</div>
            </div>
            <div class="rounded-lg border bg-muted/15 p-3">
              <div class="text-[11px] text-muted-foreground">{$t("FerrisKey.broker_client_label")}</div>
              <div class="mt-1 font-mono text-xs font-semibold">{blueprint.broker_client.client_id}</div>
              <div class="mt-0.5 text-[10px] text-muted-foreground">Confidential · RFC 8693</div>
            </div>
            <div class="rounded-lg border bg-muted/15 p-3">
              <div class="text-[11px] text-muted-foreground">{$t("FerrisKey.aegis_scope_label")}</div>
              <div class="mt-1 font-mono text-xs font-semibold">{blueprint.aegis_rls_scope.name}</div>
              <div class="mt-0.5 text-[10px] text-muted-foreground">{blueprint.aegis_rls_scope.default_scope_type} · sub / role / aal</div>
            </div>
            <div class="rounded-lg border bg-muted/15 p-3">
              <div class="text-[11px] text-muted-foreground">{$t("FerrisKey.webhook_events_label")}</div>
              <div class="mt-1 flex flex-wrap gap-1">
                {#each blueprint.webhook.events as ev (ev)}
                  <span class="rounded bg-primary/10 px-1.5 py-0.5 font-mono text-[10px] text-primary">{ev}</span>
                {/each}
              </div>
            </div>
          </div>

          <div class="flex flex-col gap-3 sm:flex-row sm:items-end">
            <label class="flex-1 space-y-1">
              <span class="text-xs font-medium text-foreground">{$t("FerrisKey.redirect_uris_label")}</span>
              <Input
                type="text"
                bind:value={redirectUrisText}
                placeholder={$t("FerrisKey.redirect_uris_placeholder")}
                class="w-full font-mono text-xs"
              />
            </label>
            <div class="flex flex-wrap items-center gap-2">
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={provisioning !== null}
                onclick={() => void runProvision(false)}
              >
                {#if provisioning === "preview"}
                  <Loader2 class="h-3.5 w-3.5 animate-spin" />
                  {$t("FerrisKey.provisioning")}
                {:else}
                  <Sparkles class="h-3.5 w-3.5" />
                  {$t("FerrisKey.preview_blueprint")}
                {/if}
              </Button>
              <Button
                type="button"
                size="sm"
                disabled={provisioning !== null || !status.ferriskey_configured}
                onclick={() => void runProvision(true)}
              >
                {#if provisioning === "live"}
                  <Loader2 class="h-3.5 w-3.5 animate-spin" />
                  {$t("FerrisKey.provisioning")}
                {:else}
                  <Zap class="h-3.5 w-3.5" />
                  {$t("FerrisKey.apply_live")}
                {/if}
              </Button>
            </div>
          </div>
        </div>
      </DataPanel>

      <DataPanel title={$t("FerrisKey.domestic_title")} description={$t("FerrisKey.domestic_desc")}>
        <div class="rounded-lg border overflow-hidden">
          <Table.Root>
            <Table.Header>
              <Table.Row>
                <Table.Head>{$t("FerrisKey.col_channel")}</Table.Head>
                <Table.Head>{$t("FerrisKey.col_protocol")}</Table.Head>
                <Table.Head>{$t("FerrisKey.col_status")}</Table.Head>
                <Table.Head>{$t("FerrisKey.col_client")}</Table.Head>
                <Table.Head>{$t("FerrisKey.col_endpoint")}</Table.Head>
                <Table.Head class="text-right">{$t("FerrisKey.col_action")}</Table.Head>
              </Table.Row>
            </Table.Header>
            <Table.Body>
              {#each status.domestic_channels as ch (ch.alias)}
                <Table.Row>
                  <Table.Cell class="text-xs font-medium">
                    <div>{$t(CHANNEL_LABEL_KEYS[ch.alias])}</div>
                    <div class="font-mono text-[10px] text-muted-foreground">{ch.alias}</div>
                  </Table.Cell>
                  <Table.Cell>
                    <span class="rounded px-2 py-0.5 font-mono text-[10px] {ch.protocol === 'abyss_oidc_federation' ? 'bg-primary/10 text-primary' : 'bg-amber-500/10 text-amber-700 dark:text-amber-300'}">
                      {$t(ch.protocol === "abyss_oidc_federation" ? "FerrisKey.proto_abyss" : "FerrisKey.proto_rfc8693")}
                    </span>
                  </Table.Cell>
                  <Table.Cell>
                    <StatusBadge
                      status={ch.configured ? "success" : "neutral"}
                      label={$t(ch.configured ? "FerrisKey.status_configured" : "FerrisKey.status_unconfigured")}
                    />
                  </Table.Cell>
                  <Table.Cell class="font-mono text-xs text-muted-foreground">
                    {ch.client_id || "-"}
                  </Table.Cell>
                  <Table.Cell class="font-mono text-[11px]">
                    <div>{ch.endpoint}</div>
                    {#if ch.abyss_callback_path}
                      <div class="text-[10px] text-muted-foreground">{ch.abyss_callback_path}</div>
                    {/if}
                  </Table.Cell>
                  <Table.Cell class="text-right">
                    <a
                      href={channelSettingsHref(ch.settings_route)}
                      class="inline-flex items-center gap-1 rounded-md border border-border px-2.5 py-1 text-xs font-medium hover:bg-muted"
                    >
                      {$t("FerrisKey.configure_link")}
                      <ExternalLink class="h-3 w-3" />
                    </a>
                  </Table.Cell>
                </Table.Row>
              {/each}
            </Table.Body>
          </Table.Root>
        </div>
      </DataPanel>

      <FerrisKeyMigrationPanel
        {projectRef}
        ferriskeyConfigured={status.ferriskey_configured}
        onImported={reloadStatus}
      />
    </div>
  {/if}
</PagePattern>

<script lang="ts">
  import PagePattern from "@svadmin/ui/components/PagePattern.svelte";
  import AutoTable from "@svadmin/ui/components/AutoTable.svelte";
  import DataPanel from "@svadmin/ui/components/content/DataPanel.svelte";
  import FeedbackNotice from "@svadmin/ui/components/content/FeedbackNotice.svelte";
  import StatusBadge from "@svadmin/ui/components/content/StatusBadge.svelte";
  import ProForm from "@svadmin/ui/components/pro-form/ProForm.svelte";
  import ProFormDigit from "@svadmin/ui/components/pro-form/ProFormDigit.svelte";
  import ProFormSwitch from "@svadmin/ui/components/pro-form/ProFormSwitch.svelte";
  import ProFormText from "@svadmin/ui/components/pro-form/ProFormText.svelte";
  import Button from "@svadmin/ui/components/ui/button/button.svelte";
  import { onMount } from "svelte";
  import { page } from "$app/state";
  import { apiClient } from "$lib/api";
  import type { BaseRecord, FieldDefinition } from "@svadmin/core";
  import { t } from "svelte-i18n";
  import { Clock, KeyRound, Loader2, Plus, ShieldOff } from "lucide-svelte";
  import { toast } from "svelte-sonner";

  type AllowedNetworks = {
    allowed_cidrs?: Array<{ cidr: string }>;
    allowed_cidrs_v6?: Array<{ cidr: string }>;
  };

  interface RawRule {
    user_id: string;
    role: string;
    expires_at: number | string;
    allowed_networks?: AllowedNetworks;
    branches_only?: boolean;
    inherited_from?: string;
  }

  interface Rule extends RawRule, BaseRecord {
    id: string;
  }

  type Credential = {
    id: string;
    login_role: string;
    role: string;
    password: string;
    expires_at: number;
    connection_string: string;
  };

  const projectRef = $derived(page.params.ref);
  let accessState = $state<"enabled" | "disabled">("disabled");
  let rules = $state.raw<Rule[]>([]);
  let loading = $state(true);
  let saving = $state(false);
  let userId = $state("");
  let role = $state("app_reader");
  let ttlDays = $state(1);
  let ipv4Cidrs = $state("");
  let ipv6Cidrs = $state("");
  let branchesOnly = $state(false);
  let credential = $state<Credential | null>(null);

  const fieldDefs = $derived<FieldDefinition[]>([
    { key: "user_id", label: $t("TemporaryAccess.member_id"), type: "code", sortable: true },
    { key: "role", label: $t("TemporaryAccess.postgres_role"), type: "code", sortable: true },
    { key: "expires_at", label: $t("TemporaryAccess.ttl_days"), type: "text", sortable: true },
    { key: "allowed_networks", label: $t("TemporaryAccess.ipv4_cidrs"), type: "code" },
  ]);

  async function request(path: string, init?: RequestInit) {
    const response = await apiClient(`/v1/projects/${projectRef}/database${path}`, init);
    const body = (await response.json()) as Record<string, unknown>;
    if (!response.ok) throw new Error(typeof body.message === "string" ? body.message : $t("TemporaryAccess.request_failed"));
    return body;
  }

  async function load() {
    loading = true;
    try {
      const [stateBody, rulesBody] = await Promise.all([request("/jit-access"), request("/jit")]);
      accessState = stateBody.state === "enabled" ? "enabled" : "disabled";
      const rawRules = Array.isArray(rulesBody.user_roles) ? (rulesBody.user_roles as RawRule[]) : [];
      rules = rawRules.map((item) => ({
        ...item,
        id: `${item.user_id}:${item.role}`,
      }));
    } catch (error) {
      toast.error(error instanceof Error ? error.message : $t("TemporaryAccess.load_failed"));
    } finally {
      loading = false;
    }
  }

  async function toggleAccess() {
    saving = true;
    try {
      const next = accessState === "enabled" ? "disabled" : "enabled";
      await request("/jit-access", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ state: next }),
      });
      accessState = next;
      if (next === "disabled") credential = null;
      toast.success(next === "enabled" ? $t("TemporaryAccess.enabled_success") : $t("TemporaryAccess.disabled_success"));
    } catch (error) {
      toast.error(error instanceof Error ? error.message : $t("TemporaryAccess.update_failed"));
    } finally {
      saving = false;
    }
  }

  async function addRule() {
    if (!userId || !role) return;
    saving = true;
    try {
      const expiresAt = Date.now() + Math.max(1, Math.min(90, ttlDays)) * 86_400_000;
      const existing = rules.filter((item) => item.user_id === userId && item.role !== role);
      const splitCidrs = (value: string) => value.split(/[\s,]+/).map((item) => item.trim()).filter(Boolean);
      const allowedNetworks = {
        allowed_cidrs: splitCidrs(ipv4Cidrs).map((cidr) => ({ cidr })),
        allowed_cidrs_v6: splitCidrs(ipv6Cidrs).map((cidr) => ({ cidr })),
      };
      await request("/jit", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          user_id: userId,
          user_roles: [
            ...existing.map((item) => ({
              role: item.role,
              expires_at: Number(item.expires_at),
              allowed_networks: item.allowed_networks,
              branches_only: item.branches_only,
            })),
            { role, expires_at: expiresAt, allowed_networks: allowedNetworks, branches_only: branchesOnly },
          ],
        }),
      });
      await load();
      toast.success($t("TemporaryAccess.rule_saved"));
    } catch (error) {
      toast.error(error instanceof Error ? error.message : $t("TemporaryAccess.rule_save_failed"));
    } finally {
      saving = false;
    }
  }

  async function issue(rule: Rule) {
    saving = true;
    try {
      credential = (await request("/jit/credentials", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ user_id: rule.user_id, role: rule.role }),
      })) as unknown as Credential;
      toast.success($t("TemporaryAccess.credential_issued"));
    } catch (error) {
      toast.error(error instanceof Error ? error.message : $t("TemporaryAccess.credential_issue_failed"));
    } finally {
      saving = false;
    }
  }

  function formatRuleNetworks(networks: AllowedNetworks | undefined): string {
    if (!networks) return $t("TemporaryAccess.any_source");
    const cidrs = [...(networks.allowed_cidrs || []), ...(networks.allowed_cidrs_v6 || [])].map((entry) => entry.cidr);
    return cidrs.length > 0 ? cidrs.join(", ") : $t("TemporaryAccess.any_source");
  }

  onMount(() => {
    void load();
  });
</script>

<svelte:head><title>{$t("TemporaryAccess.page_title")}</title></svelte:head>

{#snippet roleCell({ record }: { value: unknown; record: Record<string, unknown> })}
  <div class="flex flex-wrap items-center gap-1.5">
    <StatusBadge status="info" label={String(record.role ?? "")} />
    {#if record.branches_only}
      <StatusBadge status="neutral" label={$t("TemporaryAccess.branches_only_badge")} />
    {/if}
    {#if record.inherited_from}
      <StatusBadge status="neutral" label={$t("TemporaryAccess.inherited_from", { values: { source: String(record.inherited_from) } })} />
    {/if}
  </div>
{/snippet}

{#snippet expiresCell({ record }: { value: unknown; record: Record<string, unknown> })}
  <span class="inline-flex items-center gap-1 text-xs text-muted-foreground">
    <Clock size={12} />
    {new Date(Number(record.expires_at)).toLocaleString()}
  </span>
{/snippet}

{#snippet networkCell({ record }: { value: unknown; record: Record<string, unknown> })}
  <span class="font-mono text-xs text-muted-foreground">
    {formatRuleNetworks(record.allowed_networks as AllowedNetworks | undefined)}
  </span>
{/snippet}

{#snippet ruleActions({ record }: { record: Record<string, unknown>; id: string | number })}
  <Button
    variant="outline"
    size="sm"
    type="button"
    onclick={() => void issue(record as unknown as Rule)}
    disabled={saving || accessState !== "enabled"}
  >
    {$t("TemporaryAccess.issue_credential")}
  </Button>
{/snippet}

{#snippet rulesEmpty()}
  <div class="py-12 text-center text-sm text-muted-foreground">{$t("TemporaryAccess.no_rules")}</div>
{/snippet}

<PagePattern
  kind="list"
  title={$t("TemporaryAccess.title")}
  description={$t("TemporaryAccess.subtitle")}
  state={loading ? "loading" : "ready"}
  stateTitle={$t("Common.loading")}
>
  {#snippet actions()}
    <Button
      variant={accessState === "enabled" ? "outline" : "default"}
      size="sm"
      type="button"
      onclick={() => void toggleAccess()}
      disabled={loading || saving}
    >
      {#if saving}<Loader2 size={14} class="animate-spin" />{:else if accessState === "enabled"}<ShieldOff size={14} />{:else}<KeyRound size={14} />{/if}
      {accessState === "enabled" ? $t("TemporaryAccess.disable_and_revoke") : $t("TemporaryAccess.enable")}
    </Button>
  {/snippet}

  <FeedbackNotice
    tone="info"
    message={`${$t("TemporaryAccess.status")}: ${accessState === "enabled" ? $t("TemporaryAccess.enabled") : $t("TemporaryAccess.disabled")}. ${$t("TemporaryAccess.login_role_note")}`}
  />

  {#if accessState === "enabled"}
    <DataPanel title={$t("TemporaryAccess.rule_form_title")} description={$t("TemporaryAccess.cidr_note")}>
      <ProForm grid={true} rowProps={{ gutter: 16 }} submitter={false} onFinish={() => void addRule()}>
        <ProFormText
          name="user_id"
          label={$t("TemporaryAccess.member_id")}
          bind:value={userId}
          placeholder="GoTrue user UUID"
          required={true}
          colProps={{ span: 9 }}
        />
        <ProFormText
          name="role"
          label={$t("TemporaryAccess.postgres_role")}
          bind:value={role}
          placeholder="postgres / app_reader"
          required={true}
          colProps={{ span: 9 }}
        />
        <ProFormDigit
          name="ttl_days"
          label={$t("TemporaryAccess.ttl_days")}
          value={ttlDays}
          onchange={(next) => { if (next !== null) ttlDays = next; }}
          min={1}
          max={90}
          colProps={{ span: 6 }}
        />
        <ProFormText
          name="ipv4_cidrs"
          label={$t("TemporaryAccess.ipv4_cidrs")}
          bind:value={ipv4Cidrs}
          placeholder="203.0.113.7/32"
          colProps={{ span: 12 }}
        />
        <ProFormText
          name="ipv6_cidrs"
          label={$t("TemporaryAccess.ipv6_cidrs")}
          bind:value={ipv6Cidrs}
          placeholder="2001:db8::/32"
          colProps={{ span: 12 }}
        />
        <div class="col-span-full flex flex-wrap items-center justify-between gap-3 pt-1">
          <ProFormSwitch
            name="branches_only"
            label={$t("TemporaryAccess.branches_only")}
            bind:checked={branchesOnly}
          />
          <Button type="submit" size="sm" disabled={saving || !userId || !role}>
            <Plus size={14} />
            {$t("Common.save")}
          </Button>
        </div>
      </ProForm>
    </DataPanel>
  {/if}

  <DataPanel title={$t("TemporaryAccess.rules")}>
    <AutoTable
      resourceName="temporary-access-rules"
      primaryKey="id"
      {fieldDefs}
      dataSource={rules}
      selectable={false}
      syncWithLocation={false}
      showHeader={false}
      pagination={false}
      columns={{ role: roleCell, expires_at: expiresCell, allowed_networks: networkCell }}
      rowActions={ruleActions}
      emptyState={rulesEmpty}
    />
  </DataPanel>

  {#if credential}
    <DataPanel title={$t("TemporaryAccess.one_time_credential")} description={$t("TemporaryAccess.one_time_credential_note")}>
      <div class="space-y-3 text-xs">
        <div class="grid gap-3 md:grid-cols-2">
          <div>
            <span class="text-muted-foreground">{$t("TemporaryAccess.login_role")}</span>
            <pre class="mt-1 overflow-auto rounded border bg-muted/30 p-3">{credential.login_role}</pre>
          </div>
          <div>
            <span class="text-muted-foreground">{$t("TemporaryAccess.target_role")}</span>
            <pre class="mt-1 overflow-auto rounded border bg-muted/30 p-3">{credential.role}</pre>
          </div>
        </div>
        <div>
          <span class="text-muted-foreground">{$t("TemporaryAccess.connection_string")}</span>
          <pre class="mt-1 overflow-auto rounded border bg-muted/30 p-3">{credential.connection_string}</pre>
        </div>
      </div>
    </DataPanel>
  {/if}
</PagePattern>

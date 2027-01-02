<script lang="ts">
  import PagePattern from "@svadmin/ui/components/PagePattern.svelte";
  import DataPanel from "@svadmin/ui/components/content/DataPanel.svelte";
  import FeedbackNotice from "@svadmin/ui/components/content/FeedbackNotice.svelte";
  import StatusBadge from "@svadmin/ui/components/content/StatusBadge.svelte";
  import ProForm from "@svadmin/ui/components/pro-form/ProForm.svelte";
  import ProFormGroup from "@svadmin/ui/components/ProFormGroup.svelte";
  import ProFormSwitch from "@svadmin/ui/components/pro-form/ProFormSwitch.svelte";
  import ProFormText from "@svadmin/ui/components/pro-form/ProFormText.svelte";
  import Button from "@svadmin/ui/components/ui/button/button.svelte";
  import { apiClient } from "$lib/api";
  import { page } from "$app/state";
  import { untrack } from "svelte";
  import { Loader2, Save } from "lucide-svelte";
  import { createMutation, createQuery, useQueryClient } from "@tanstack/svelte-query";
  import { t } from "svelte-i18n";

  interface AuthHook {
    id: string;
    name: string;
    descriptionKey: string;
    hook_type: "pg_function" | "http";
    enabledKey: string;
    uriKey: string;
    enabled: boolean;
    uri: string;
  }

  const HOOKS_DEF: Array<Omit<AuthHook, "enabled" | "uri">> = [
    { id: "custom_access_token", name: "Custom Access Token", descriptionKey: "AuthHooks.desc_custom_access_token", hook_type: "pg_function", enabledKey: "GOTRUE_HOOK_CUSTOM_ACCESS_TOKEN_ENABLED", uriKey: "GOTRUE_HOOK_CUSTOM_ACCESS_TOKEN_URI" },
    { id: "mfa_verification", name: "MFA Verification Attempt", descriptionKey: "AuthHooks.desc_mfa_verification", hook_type: "pg_function", enabledKey: "GOTRUE_HOOK_MFA_VERIFICATION_ATTEMPT_ENABLED", uriKey: "GOTRUE_HOOK_MFA_VERIFICATION_ATTEMPT_URI" },
    { id: "password_verification", name: "Password Verification Attempt", descriptionKey: "AuthHooks.desc_password_verification", hook_type: "pg_function", enabledKey: "GOTRUE_HOOK_PASSWORD_VERIFICATION_ATTEMPT_ENABLED", uriKey: "GOTRUE_HOOK_PASSWORD_VERIFICATION_ATTEMPT_URI" },
    { id: "send_sms", name: "Send SMS", descriptionKey: "AuthHooks.desc_send_sms", hook_type: "http", enabledKey: "GOTRUE_HOOK_SEND_SMS_ENABLED", uriKey: "GOTRUE_HOOK_SEND_SMS_URI" },
    { id: "send_email", name: "Send Email", descriptionKey: "AuthHooks.desc_send_email", hook_type: "http", enabledKey: "GOTRUE_HOOK_SEND_EMAIL_ENABLED", uriKey: "GOTRUE_HOOK_SEND_EMAIL_URI" },
  ];

  let saveMsg = $state<{ tone: "info" | "danger"; text: string } | null>(null);

  const projectRef = $derived(page.params.ref);
  const queryClient = useQueryClient();

  const configQuery = createQuery(() => ({
    queryKey: ["auth_config", projectRef],
    queryFn: async () => {
      const res = await apiClient(`/v1/projects/${projectRef}/auth/config`);
      if (!res.ok) throw new Error("Failed to load config");
      return (await res.json()) as Record<string, unknown>;
    },
  }));

  let hooks = $state<AuthHook[]>([]);

  $effect(() => {
    if (configQuery.data) {
      const config = configQuery.data;
      const previousHooks = untrack(() => hooks);
      hooks = HOOKS_DEF.map((h) => {
        const existing = previousHooks.find((e) => e.id === h.id);
        return {
          ...h,
          enabled: String(config[h.enabledKey]) === "true",
          uri: typeof config[h.uriKey] === "string" ? String(config[h.uriKey]) : existing?.uri || "",
        };
      });
    } else if (configQuery.isError || (untrack(() => hooks.length) === 0 && !configQuery.isPending)) {
      hooks = HOOKS_DEF.map((h) => ({ ...h, enabled: false, uri: "" }));
    }
  });

  const isLoading = $derived(configQuery.isPending);
  const saveMutation = createMutation(() => ({
    mutationFn: async () => {
      const payload: Record<string, string> = {};
      for (const h of hooks) {
        payload[h.enabledKey] = h.enabled ? "true" : "false";
        payload[h.uriKey] = h.enabled ? h.uri : "";
      }
      const res = await apiClient(`/v1/projects/${projectRef}/auth/config`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      if (!res.ok) throw new Error($t("AuthHooks.save_failed"));
      return res.json();
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["auth_config", projectRef] });
      saveMsg = { tone: "info", text: $t("AuthHooks.saved") };
      setTimeout(() => { saveMsg = null; }, 4000);
    },
    onError: (err: unknown) => {
      saveMsg = { tone: "danger", text: $t("AuthHooks.save_failed_detail", { values: { message: err instanceof Error ? err.message : String(err) } }) };
      setTimeout(() => { saveMsg = null; }, 4000);
    },
  }));

  function saveHooks() {
    saveMsg = null;
    saveMutation.mutate();
  }
</script>

<PagePattern
  kind="form"
  width="wide"
  title={$t("AuthHooks.title")}
  description={$t("AuthHooks.description")}
  state={isLoading ? "loading" : "ready"}
  stateTitle={$t("AuthHooks.loading")}
>
  {#snippet actions()}
    <Button type="button" size="sm" onclick={saveHooks} disabled={saveMutation.isPending || isLoading}>
      {#if saveMutation.isPending}<Loader2 size={14} class="animate-spin" />{:else}<Save size={14} />{/if}
      {$t("AuthHooks.save")}
    </Button>
  {/snippet}

  {#if saveMsg}
    <FeedbackNotice tone={saveMsg.tone} message={saveMsg.text} />
  {/if}

  <FeedbackNotice
    tone="info"
    message={$t("AuthHooks.intro_notice")}
  />

  <ProForm submitter={false} onFinish={saveHooks}>
    <div class="space-y-4">
      {#each hooks as hook (hook.id)}
        <DataPanel>
          <ProFormGroup
            title={`${hook.name} (${hook.hook_type.toUpperCase()})`}
            subTitle={$t(hook.descriptionKey)}
            collapsible={true}
            defaultCollapsed={!hook.enabled}
          >
            <div class="space-y-4">
              <div class="flex items-center justify-between gap-3">
                <ProFormSwitch
                  name={`${hook.id}_enabled`}
                  label={$t("AuthHooks.enable_hook")}
                  bind:checked={hook.enabled}
                />
                <StatusBadge status={hook.enabled ? "success" : "neutral"} label={hook.enabled ? $t("AuthHooks.enabled") : $t("AuthHooks.disabled")} />
              </div>
              <ProFormText
                name={`${hook.id}_uri`}
                label="Hook URI"
                tooltip={$t("AuthHooks.uri_tooltip")}
                bind:value={hook.uri}
                disabled={!hook.enabled}
                placeholder={hook.hook_type === "http" ? "https://..." : "pg-functions://postgres/public/custom_hook"}
              />
            </div>
          </ProFormGroup>
        </DataPanel>
      {/each}
    </div>
  </ProForm>
</PagePattern>

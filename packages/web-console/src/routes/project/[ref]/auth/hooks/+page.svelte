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

  interface AuthHook {
    id: string;
    name: string;
    description: string;
    hook_type: "pg_function" | "http";
    enabledKey: string;
    uriKey: string;
    enabled: boolean;
    uri: string;
  }

  const HOOKS_DEF: Array<Omit<AuthHook, "enabled" | "uri">> = [
    { id: "custom_access_token", name: "Custom Access Token", description: "在签发 JWT 前修改 Access Token 的 claims", hook_type: "pg_function", enabledKey: "GOTRUE_HOOK_CUSTOM_ACCESS_TOKEN_ENABLED", uriKey: "GOTRUE_HOOK_CUSTOM_ACCESS_TOKEN_URI" },
    { id: "mfa_verification", name: "MFA Verification Attempt", description: "在 MFA 验证尝试时触发自定义逻辑", hook_type: "pg_function", enabledKey: "GOTRUE_HOOK_MFA_VERIFICATION_ATTEMPT_ENABLED", uriKey: "GOTRUE_HOOK_MFA_VERIFICATION_ATTEMPT_URI" },
    { id: "password_verification", name: "Password Verification Attempt", description: "自定义密码验证逻辑（如接入外部密码策略）", hook_type: "pg_function", enabledKey: "GOTRUE_HOOK_PASSWORD_VERIFICATION_ATTEMPT_ENABLED", uriKey: "GOTRUE_HOOK_PASSWORD_VERIFICATION_ATTEMPT_URI" },
    { id: "send_sms", name: "Send SMS", description: "自定义短信发送逻辑（替代内置 SMS 提供商）", hook_type: "http", enabledKey: "GOTRUE_HOOK_SEND_SMS_ENABLED", uriKey: "GOTRUE_HOOK_SEND_SMS_URI" },
    { id: "send_email", name: "Send Email", description: "自定义邮件发送逻辑（替代内置邮件服务）", hook_type: "http", enabledKey: "GOTRUE_HOOK_SEND_EMAIL_ENABLED", uriKey: "GOTRUE_HOOK_SEND_EMAIL_URI" },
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
      if (!res.ok) throw new Error("保存失败");
      return res.json();
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["auth_config", projectRef] });
      saveMsg = { tone: "info", text: "Auth Hooks 配置已保存（GoTrue 将重启）" };
      setTimeout(() => { saveMsg = null; }, 4000);
    },
    onError: (err: unknown) => {
      saveMsg = { tone: "danger", text: `保存失败: ${err instanceof Error ? err.message : String(err)}` };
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
  title="Auth Hooks"
  description="在认证流程的关键节点插入自定义逻辑"
  state={isLoading ? "loading" : "ready"}
  stateTitle="正在加载 Auth Hooks..."
>
  {#snippet actions()}
    <Button type="button" size="sm" onclick={saveHooks} disabled={saveMutation.isPending || isLoading}>
      {#if saveMutation.isPending}<Loader2 size={14} class="animate-spin" />{:else}<Save size={14} />{/if}
      保存配置
    </Button>
  {/snippet}

  {#if saveMsg}
    <FeedbackNotice tone={saveMsg.tone} message={saveMsg.text} />
  {/if}

  <FeedbackNotice
    tone="info"
    message="Auth Hooks 允许你在认证流程中注入自定义代码。支持使用 PostgreSQL 函数 pg-functions://... 或 HTTP 端点 https://...。保存后你的配置将被注入环境变量，并触发服务热重启。"
  />

  <ProForm submitter={false} onFinish={saveHooks}>
    <div class="space-y-4">
      {#each hooks as hook (hook.id)}
        <DataPanel>
          <ProFormGroup
            title={`${hook.name} (${hook.hook_type.toUpperCase()})`}
            subTitle={hook.description}
            collapsible={true}
            defaultCollapsed={!hook.enabled}
          >
            <div class="space-y-4">
              <div class="flex items-center justify-between gap-3">
                <ProFormSwitch
                  name={`${hook.id}_enabled`}
                  label="启用该 Hook"
                  bind:checked={hook.enabled}
                />
                <StatusBadge status={hook.enabled ? "success" : "neutral"} label={hook.enabled ? "已启用" : "未启用"} />
              </div>
              <ProFormText
                name={`${hook.id}_uri`}
                label="Hook URI"
                tooltip="例如: pg-functions://postgres/public/your_function_name 或 https://..."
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

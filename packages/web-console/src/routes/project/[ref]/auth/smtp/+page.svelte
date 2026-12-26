<script lang="ts">
  import PagePattern from "@svadmin/ui/components/PagePattern.svelte";
  import DataPanel from "@svadmin/ui/components/content/DataPanel.svelte";
  import FeedbackNotice from "@svadmin/ui/components/content/FeedbackNotice.svelte";
  import ProForm from "@svadmin/ui/components/pro-form/ProForm.svelte";
  import ProFormSwitch from "@svadmin/ui/components/pro-form/ProFormSwitch.svelte";
  import ProFormText from "@svadmin/ui/components/pro-form/ProFormText.svelte";
  import ProFormPassword from "@svadmin/ui/components/pro-form/ProFormPassword.svelte";
  import Button from "@svadmin/ui/components/ui/button/button.svelte";
  import { apiClient } from "$lib/api";
  import { page } from "$app/state";
  import { untrack } from "svelte";
  import { Loader2, Save } from "lucide-svelte";
  import { createMutation, createQuery, useQueryClient } from "@tanstack/svelte-query";

  interface SmtpField {
    key: string;
    label: string;
    description: string;
    value: string;
    type: "text" | "number" | "password";
  }

  const SMTP_FIELDS: SmtpField[] = [
    { key: "SMTP_HOST", label: "SMTP Host", description: "SMTP 服务器地址", value: "", type: "text" },
    { key: "SMTP_PORT", label: "SMTP Port", description: "SMTP 服务器端口", value: "587", type: "number" },
    { key: "SMTP_USER", label: "SMTP Username", description: "SMTP 认证用户名", value: "", type: "text" },
    { key: "SMTP_PASS", label: "SMTP Password", description: "SMTP 认证密码", value: "", type: "password" },
    { key: "SMTP_ADMIN_EMAIL", label: "Sender Email", description: "发件人邮箱地址", value: "", type: "text" },
    { key: "SMTP_SENDER_NAME", label: "Sender Name", description: "发件人显示名称", value: "SupaCloud", type: "text" },
    { key: "MAILER_SECURE_EMAIL_CHANGE_ENABLED", label: "Secure Email Change", description: "变更邮箱时要求双重确认", value: "true", type: "text" },
    { key: "RATE_LIMIT_EMAIL_SENT", label: "Rate Limit (per hour)", description: "每小时最大发送量", value: "30", type: "number" },
  ];

  let fields = $state<SmtpField[]>(SMTP_FIELDS.map((f) => ({ ...f })));
  let smtpEnabled = $state(false);
  let saveMsg = $state<string | null>(null);

  const projectRef = $derived(page.params.ref);
  const queryClient = useQueryClient();

  const configQuery = createQuery(() => ({
    queryKey: ["auth_config", projectRef],
    queryFn: async () => {
      const res = await apiClient(`/v1/projects/${projectRef}/auth/config`);
      if (!res.ok) throw new Error("Failed to load config");
      return await res.json();
    },
  }));

  $effect(() => {
    if (configQuery.data) {
      const config = configQuery.data;
      smtpEnabled = Boolean(config.SMTP_HOST);
      const previousFields = untrack(() => fields);
      fields = previousFields.map((f) =>
        config[f.key] !== undefined && config[f.key] !== null ? { ...f, value: String(config[f.key]) } : f,
      );
    }
  });

  const isLoading = $derived(configQuery.isPending);

  const saveMutation = createMutation(() => ({
    mutationFn: async () => {
      const configPayload: Record<string, string> = {};
      for (const f of fields) configPayload[f.key] = f.value;
      if (!smtpEnabled) configPayload.SMTP_HOST = "";
      const res = await apiClient(`/v1/projects/${projectRef}/auth/config`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(configPayload),
      });
      if (!res.ok) {
        const err = await res.json();
        throw new Error(err.error || res.statusText);
      }
      return res.json();
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["auth_config", projectRef] });
      saveMsg = "✅ SMTP 配置已保存（GoTrue 服务已重启）";
      setTimeout(() => (saveMsg = null), 4000);
    },
    onError: (err: unknown) => {
      saveMsg = `❌ 保存失败: ${err instanceof Error ? err.message : String(err)}`;
      setTimeout(() => (saveMsg = null), 4000);
    },
  }));

  function saveConfig() {
    saveMsg = null;
    saveMutation.mutate();
  }
</script>

<PagePattern
  kind="form"
  width="wide"
  title="SMTP 设置"
  description="配置自定义 SMTP 服务器，用于发送认证相关邮件"
  state={isLoading ? "loading" : "ready"}
>
  {#snippet actions()}
    <Button
      type="button"
      size="sm"
      onclick={saveConfig}
      disabled={saveMutation.isPending || (smtpEnabled && fields.some((f) => !f.value && f.key !== "SMTP_PASS"))}
    >
      {#if saveMutation.isPending}<Loader2 size={14} class="animate-spin" />{:else}<Save size={14} />{/if}
      保存配置
    </Button>
  {/snippet}

  {#if saveMsg}
    <FeedbackNotice tone={saveMsg.startsWith("❌") ? "danger" : "info"} message={saveMsg} />
  {/if}

  <FeedbackNotice
    tone="warning"
    message="启用自定义 SMTP 后，所有认证邮件（确认、重置密码、Magic Link 等）将通过你配置的 SMTP 服务器发送。保存即自动重启 GoTrue 服务。"
  />

  <DataPanel title="SMTP 服务器参数">
    <ProForm grid={true} rowProps={{ gutter: 16 }} submitter={false} onFinish={saveConfig}>
      <ProFormSwitch name="smtp_enabled" label="启用自定义 SMTP" tooltip="使用自己的邮件服务器替代默认内置邮件" bind:checked={smtpEnabled} colProps={{ span: 24 }} />
      {#each fields as cfg (cfg.key)}
        {#if cfg.type === "password"}
          <ProFormPassword
            name={cfg.key}
            label={cfg.label}
            tooltip={cfg.description}
            bind:value={cfg.value}
            placeholder={cfg.label}
            disabled={!smtpEnabled}
            colProps={{ span: 12 }}
          />
        {:else}
          <ProFormText
            name={cfg.key}
            label={cfg.label}
            tooltip={cfg.description}
            bind:value={cfg.value}
            placeholder={cfg.label}
            disabled={!smtpEnabled}
            colProps={{ span: 12 }}
          />
        {/if}
      {/each}
    </ProForm>
  </DataPanel>
</PagePattern>

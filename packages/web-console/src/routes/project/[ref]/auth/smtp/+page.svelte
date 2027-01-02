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
  import { t } from "svelte-i18n";

  interface SmtpField {
    key: string;
    label: string;
    descriptionKey: string;
    value: string;
    type: "text" | "number" | "password";
  }

  const SMTP_FIELDS: SmtpField[] = [
    { key: "SMTP_HOST", label: "SMTP Host", descriptionKey: "AuthSmtp.desc_host", value: "", type: "text" },
    { key: "SMTP_PORT", label: "SMTP Port", descriptionKey: "AuthSmtp.desc_port", value: "587", type: "number" },
    { key: "SMTP_USER", label: "SMTP Username", descriptionKey: "AuthSmtp.desc_user", value: "", type: "text" },
    { key: "SMTP_PASS", label: "SMTP Password", descriptionKey: "AuthSmtp.desc_pass", value: "", type: "password" },
    { key: "SMTP_ADMIN_EMAIL", label: "Sender Email", descriptionKey: "AuthSmtp.desc_sender_email", value: "", type: "text" },
    { key: "SMTP_SENDER_NAME", label: "Sender Name", descriptionKey: "AuthSmtp.desc_sender_name", value: "SupaCloud", type: "text" },
    { key: "MAILER_SECURE_EMAIL_CHANGE_ENABLED", label: "Secure Email Change", descriptionKey: "AuthSmtp.desc_secure_change", value: "true", type: "text" },
    { key: "RATE_LIMIT_EMAIL_SENT", label: "Rate Limit (per hour)", descriptionKey: "AuthSmtp.desc_rate_limit", value: "30", type: "number" },
  ];

  let fields = $state<SmtpField[]>(SMTP_FIELDS.map((f) => ({ ...f })));
  let smtpEnabled = $state(false);
  let saveMsg = $state<{ tone: "info" | "danger"; text: string } | null>(null);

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
      saveMsg = { tone: "info", text: $t("AuthSmtp.saved") };
      setTimeout(() => (saveMsg = null), 4000);
    },
    onError: (err: unknown) => {
      saveMsg = { tone: "danger", text: $t("AuthSmtp.save_failed", { values: { message: err instanceof Error ? err.message : String(err) } }) };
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
  title={$t("AuthSmtp.title")}
  description={$t("AuthSmtp.description")}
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
      {$t("AuthSmtp.save")}
    </Button>
  {/snippet}

  {#if saveMsg}
    <FeedbackNotice tone={saveMsg.tone} message={saveMsg.text} />
  {/if}

  <FeedbackNotice
    tone="warning"
    message={$t("AuthSmtp.restart_notice")}
  />

  <DataPanel title={$t("AuthSmtp.panel_title")}>
    <ProForm grid={true} rowProps={{ gutter: 16 }} submitter={false} onFinish={saveConfig}>
      <ProFormSwitch name="smtp_enabled" label={$t("AuthSmtp.enable_label")} tooltip={$t("AuthSmtp.enable_tooltip")} bind:checked={smtpEnabled} colProps={{ span: 24 }} />
      {#each fields as cfg (cfg.key)}
        {#if cfg.type === "password"}
          <ProFormPassword
            name={cfg.key}
            label={cfg.label}
            tooltip={$t(cfg.descriptionKey)}
            bind:value={cfg.value}
            placeholder={cfg.label}
            disabled={!smtpEnabled}
            colProps={{ span: 12 }}
          />
        {:else}
          <ProFormText
            name={cfg.key}
            label={cfg.label}
            tooltip={$t(cfg.descriptionKey)}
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

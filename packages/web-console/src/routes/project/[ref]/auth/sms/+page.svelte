<script lang="ts">
  import PagePattern from "@svadmin/ui/components/PagePattern.svelte";
  import DataPanel from "@svadmin/ui/components/content/DataPanel.svelte";
  import FeedbackNotice from "@svadmin/ui/components/content/FeedbackNotice.svelte";
  import ProForm from "@svadmin/ui/components/pro-form/ProForm.svelte";
  import ProFormGroup from "@svadmin/ui/components/ProFormGroup.svelte";
  import ProFormSelect from "@svadmin/ui/components/pro-form/ProFormSelect.svelte";
  import ProFormText from "@svadmin/ui/components/pro-form/ProFormText.svelte";
  import ProFormPassword from "@svadmin/ui/components/pro-form/ProFormPassword.svelte";
  import ProFormDigit from "@svadmin/ui/components/pro-form/ProFormDigit.svelte";
  import Button from "@svadmin/ui/components/ui/button/button.svelte";
  import { page } from "$app/state";
  import { apiClient } from "$lib/api";
  import { Loader2, Save, Send } from "lucide-svelte";

  type SmsConfig = {
    provider: "none" | "tencent_cloud";
    enabled: boolean;
    region: string;
    sms_sdk_app_id: string;
    sign_name: string;
    template_id: string;
    international_template_id: string;
    international_sign_name: string;
    international_sender_id: string;
    otp_validity_minutes: number | null;
    secret_id_configured: boolean;
    secret_key_configured: boolean;
    hook_configured: boolean;
  };

  const projectRef = $derived(page.params.ref ?? "");
  let config = $state<SmsConfig>({
    provider: "none",
    enabled: false,
    region: "ap-guangzhou",
    sms_sdk_app_id: "",
    sign_name: "",
    template_id: "",
    international_template_id: "",
    international_sign_name: "",
    international_sender_id: "",
    otp_validity_minutes: null,
    secret_id_configured: false,
    secret_key_configured: false,
    hook_configured: false,
  });
  let secretId = $state("");
  let secretKey = $state("");
  let testPhone = $state("");
  let loading = $state(true);
  let saving = $state(false);
  let testing = $state(false);
  let message = $state<{ success: boolean; text: string } | null>(null);

  async function loadConfig() {
    loading = true;
    try {
      const response = await apiClient(`/v1/projects/${encodeURIComponent(projectRef)}/auth/sms`);
      if (!response.ok) throw new Error("加载短信配置失败");
      const loaded = (await response.json()) as Partial<SmsConfig>;
      config = {
        ...config,
        ...loaded,
        international_template_id: loaded.international_template_id ?? "",
        international_sign_name: loaded.international_sign_name ?? "",
        international_sender_id: loaded.international_sender_id ?? "",
      };
    } catch (error) {
      message = { success: false, text: error instanceof Error ? error.message : "加载短信配置失败" };
    } finally {
      loading = false;
    }
  }

  $effect(() => {
    if (projectRef) void loadConfig();
  });

  async function saveConfig() {
    if (saving) return;
    saving = true;
    message = null;
    try {
      const body: Record<string, string | null> = {
        provider: config.provider,
        region: config.region,
        sms_sdk_app_id: config.sms_sdk_app_id,
        sign_name: config.sign_name,
        template_id: config.template_id,
        international_template_id: config.international_template_id,
        international_sign_name: config.international_sign_name,
        international_sender_id: config.international_sender_id,
        otp_validity_minutes: config.otp_validity_minutes === null ? null : String(config.otp_validity_minutes),
      };
      if (secretId.trim()) body.secret_id = secretId.trim();
      if (secretKey.trim()) body.secret_key = secretKey.trim();
      const response = await apiClient(`/v1/projects/${encodeURIComponent(projectRef)}/auth/sms`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      const result = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(result.message || "保存短信配置失败");
      const saved = result as Partial<SmsConfig>;
      config = {
        ...config,
        ...saved,
        international_template_id: saved.international_template_id ?? "",
        international_sign_name: saved.international_sign_name ?? "",
        international_sender_id: saved.international_sender_id ?? "",
      };
      secretId = "";
      secretKey = "";
      message = {
        success: true,
        text:
          config.provider === "none"
            ? "短信服务商已停用，手机 OTP 已同步关闭"
            : "腾讯云短信配置已保存，手机 OTP 已同步启用",
      };
    } catch (error) {
      message = { success: false, text: error instanceof Error ? error.message : "保存短信配置失败" };
    } finally {
      saving = false;
    }
  }

  async function sendTest() {
    if (testing || !testPhone.trim()) return;
    testing = true;
    message = null;
    try {
      const response = await apiClient(`/v1/projects/${encodeURIComponent(projectRef)}/auth/sms/test`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ phone: testPhone.trim() }),
      });
      const result = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(result.message || "测试短信发送失败");
      message = { success: true, text: "测试短信已提交，验证码为 123456" };
    } catch (error) {
      message = { success: false, text: error instanceof Error ? error.message : "测试短信发送失败" };
    } finally {
      testing = false;
    }
  }
</script>

<PagePattern
  kind="form"
  width="wide"
  title="短信 OTP"
  description="配置平台托管的腾讯云短信，用于手机号注册、登录和验证。"
  state={loading ? "loading" : "ready"}
>
  {#snippet actions()}
    <Button type="button" size="sm" onclick={saveConfig} disabled={saving || loading}>
      {#if saving}<Loader2 size={14} class="animate-spin" />{:else}<Save size={14} />{/if}
      保存配置
    </Button>
  {/snippet}

  {#if message}
    <FeedbackNotice tone={message.success ? "info" : "danger"} message={message.text} />
  {/if}

  <FeedbackNotice
    tone="info"
    message="默认发送一个验证码变量；如果腾讯云模板包含“有效分钟数”变量，请填写下方分钟数。保存后平台会自动配置 GoTrue Send SMS Hook，短信密钥仅保存在加密控制平面中。"
  />

  <DataPanel title="短信服务商配置">
    <ProForm grid={true} rowProps={{ gutter: 16 }} submitter={false} onFinish={() => void saveConfig()}>
      <ProFormSelect
        name="provider"
        label="短信服务商"
        value={config.provider}
        onchange={(next) => { config.provider = next === "tencent_cloud" ? "tencent_cloud" : "none"; }}
        options={[
          { value: "none", label: "未启用" },
          { value: "tencent_cloud", label: "腾讯云 SMS" },
        ]}
        colProps={{ span: 24 }}
      />

      {#if config.provider === "tencent_cloud"}
        <div class="col-span-full space-y-4">
          <ProFormGroup title="基础与国内短信（+86）" grid={true} rowProps={{ gutter: 16 }}>
            <ProFormText name="region" label="地域" bind:value={config.region} placeholder="ap-guangzhou" colProps={{ span: 12 }} />
            <ProFormText name="sms_sdk_app_id" label="SmsSdkAppId" bind:value={config.sms_sdk_app_id} placeholder="1400xxxxxx" colProps={{ span: 12 }} />
            <ProFormText name="sign_name" label="国内短信签名" bind:value={config.sign_name} placeholder="我的应用" colProps={{ span: 12 }} />
            <ProFormText name="template_id" label="国内模板 ID" bind:value={config.template_id} placeholder="1234567" colProps={{ span: 12 }} />
            <ProFormDigit
              name="otp_validity_minutes"
              label="有效分钟数（可选）"
              tooltip="仅用于模板包含第二个“分钟数”变量时"
              bind:value={config.otp_validity_minutes}
              min={1}
              max={60}
              step={1}
              placeholder="5"
              colProps={{ span: 8 }}
            />
            <ProFormPassword
              name="secret_id"
              label={`SecretId ${config.secret_id_configured ? "（已配置）" : ""}`}
              bind:value={secretId}
              placeholder={config.secret_id_configured ? "留空以保留现有密钥" : "请输入 SecretId"}
              colProps={{ span: 8 }}
            />
            <ProFormPassword
              name="secret_key"
              label={`SecretKey ${config.secret_key_configured ? "（已配置）" : ""}`}
              bind:value={secretKey}
              placeholder={config.secret_key_configured ? "留空以保留现有密钥" : "请输入 SecretKey"}
              colProps={{ span: 8 }}
            />
          </ProFormGroup>

          <ProFormGroup title="国际 / 港澳台短信（非 +86，可选）" grid={true} rowProps={{ gutter: 16 }}>
            <ProFormText
              name="international_template_id"
              label="国际/港澳台模板 ID"
              tooltip="发往 +82、港澳台、新加坡、欧美等境外号码时自动分流至该模板"
              bind:value={config.international_template_id}
              placeholder="2345678"
              colProps={{ span: 24 }}
            />
            <ProFormText
              name="international_sign_name"
              label="国际短信签名（可选）"
              bind:value={config.international_sign_name}
              placeholder="留空则不传 SignName"
              colProps={{ span: 12 }}
            />
            <ProFormText
              name="international_sender_id"
              label="国际 Sender ID（可选）"
              bind:value={config.international_sender_id}
              placeholder="数字或已注册 Sender ID"
              colProps={{ span: 12 }}
            />
          </ProFormGroup>

          <FeedbackNotice
            tone="warning"
            message="测试发送会使用验证码 123456；如果模板有第二个分钟数变量，请先填写有效分钟数，并确认签名和模板已审核通过。"
          />

          <div class="flex flex-col gap-2 sm:flex-row sm:items-end">
            <div class="flex-1">
              <ProFormText name="test_phone" label="测试手机号（E.164）" bind:value={testPhone} placeholder="+8613800138000 或 +821012345678" />
            </div>
            <Button
              variant="outline"
              type="button"
              onclick={sendTest}
              disabled={testing || !config.secret_id_configured || !config.secret_key_configured}
            >
              {#if testing}<Loader2 size={14} class="animate-spin" />{:else}<Send size={14} />{/if}
              发送测试短信
            </Button>
          </div>
        </div>
      {/if}
    </ProForm>
  </DataPanel>
</PagePattern>

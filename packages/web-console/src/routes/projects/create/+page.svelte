<script lang="ts">
  import PagePattern from "@svadmin/ui/components/PagePattern.svelte";
  import DataPanel from "@svadmin/ui/components/content/DataPanel.svelte";
  import FeedbackNotice from "@svadmin/ui/components/content/FeedbackNotice.svelte";
  import ProForm from "@svadmin/ui/components/pro-form/ProForm.svelte";
  import ProFormText from "@svadmin/ui/components/pro-form/ProFormText.svelte";
  import Button from "@svadmin/ui/components/ui/button/button.svelte";
  import { apiClient } from "$lib/api";
  import { ArrowLeft, Loader2 } from "lucide-svelte";

  let name = $state("");
  let isCreating = $state(false);
  let error = $state<string | null>(null);

  function errorMessage(payload: unknown, fallback: string): string {
    if (!payload || typeof payload !== "object") return fallback;
    const message = (payload as Record<string, unknown>).message;
    return typeof message === "string" && message.trim() ? message : fallback;
  }

  async function submitProjectCreation(projectName: string): Promise<string> {
    const response = await apiClient("/v1/projects", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: projectName }),
    });
    const project: unknown = await response.json().catch(() => null);
    if (!response.ok) throw new Error(errorMessage(project, "创建项目失败"));

    const ref = (project as Record<string, unknown> | null)?.ref;
    if (typeof ref !== "string" || !ref) throw new Error("创建项目响应缺少项目标识");
    return ref;
  }

  async function createProject() {
    const projectName = name.trim();
    if (!projectName) {
      error = "请输入项目名称";
      return;
    }

    isCreating = true;
    error = null;
    try {
      const ref = await submitProjectCreation(projectName);
      window.location.assign(`/project/${encodeURIComponent(ref)}`);
    } catch (caught) {
      error = caught instanceof Error ? caught.message : "创建项目失败";
    } finally {
      isCreating = false;
    }
  }
</script>

<PagePattern kind="form" title="新建项目" description="创建后会在后台初始化数据库与服务。">
  {#snippet actions()}
    <Button variant="outline" size="sm" href="/projects" aria-label="返回项目列表">
      <ArrowLeft size={15} />
      返回项目列表
    </Button>
  {/snippet}

  <DataPanel>
    <ProForm submitter={false} onFinish={() => void createProject()}>
      <ProFormText
        name="name"
        label="项目名称"
        bind:value={name}
        required={true}
        maxLength={100}
        placeholder="my-project"
      />

      {#if error}
        <FeedbackNotice tone="danger" message={error} />
      {/if}

      <div class="flex justify-end gap-2 pt-3">
        <Button variant="outline" href="/projects">取消</Button>
        <Button type="submit" disabled={isCreating}>
          {#if isCreating}
            <Loader2 size={16} class="animate-spin" />
            正在创建…
          {:else}
            创建项目
          {/if}
        </Button>
      </div>
    </ProForm>
  </DataPanel>
</PagePattern>

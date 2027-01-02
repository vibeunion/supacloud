<script lang="ts">
  import PagePattern from "@svadmin/ui/components/PagePattern.svelte";
  import DataPanel from "@svadmin/ui/components/content/DataPanel.svelte";
  import FeedbackNotice from "@svadmin/ui/components/content/FeedbackNotice.svelte";
  import ProForm from "@svadmin/ui/components/pro-form/ProForm.svelte";
  import ProFormText from "@svadmin/ui/components/pro-form/ProFormText.svelte";
  import Button from "@svadmin/ui/components/ui/button/button.svelte";
  import { apiClient } from "$lib/api";
  import { ArrowLeft, Loader2 } from "lucide-svelte";
  import { t } from "svelte-i18n";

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
    if (!response.ok) throw new Error(errorMessage(project, $t("Projects.create_failed")));

    const ref = (project as Record<string, unknown> | null)?.ref;
    if (typeof ref !== "string" || !ref) throw new Error($t("Projects.create_missing_ref"));
    return ref;
  }

  async function createProject() {
    const projectName = name.trim();
    if (!projectName) {
      error = $t("Projects.create_name_required");
      return;
    }

    isCreating = true;
    error = null;
    try {
      const ref = await submitProjectCreation(projectName);
      window.location.assign(`/project/${encodeURIComponent(ref)}`);
    } catch (caught) {
      error = caught instanceof Error ? caught.message : $t("Projects.create_failed");
    } finally {
      isCreating = false;
    }
  }
</script>

<PagePattern kind="form" title={$t("Projects.create_title")} description={$t("Projects.create_desc")}>
  {#snippet actions()}
    <Button variant="outline" size="sm" href="/projects" aria-label={$t("Projects.create_back_to_list")}>
      <ArrowLeft size={15} />
      {$t("Projects.create_back_to_list")}
    </Button>
  {/snippet}

  <DataPanel>
    <ProForm submitter={false} onFinish={() => void createProject()}>
      <ProFormText
        name="name"
        label={$t("Projects.create_name_label")}
        bind:value={name}
        required={true}
        maxLength={100}
        placeholder="my-project"
      />

      {#if error}
        <FeedbackNotice tone="danger" message={error} />
      {/if}

      <div class="flex justify-end gap-2 pt-3">
        <Button variant="outline" href="/projects">{$t("Common.cancel")}</Button>
        <Button type="submit" disabled={isCreating}>
          {#if isCreating}
            <Loader2 size={16} class="animate-spin" />
            {$t("Projects.create_submitting")}
          {:else}
            {$t("Projects.create_submit")}
          {/if}
        </Button>
      </div>
    </ProForm>
  </DataPanel>
</PagePattern>

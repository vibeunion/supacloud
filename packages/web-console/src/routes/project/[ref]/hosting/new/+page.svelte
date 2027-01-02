<script lang="ts">
  import PagePattern from "@svadmin/ui/components/PagePattern.svelte";
  import DataPanel from "@svadmin/ui/components/content/DataPanel.svelte";
  import FeedbackNotice from "@svadmin/ui/components/content/FeedbackNotice.svelte";
  import StatusBadge from "@svadmin/ui/components/content/StatusBadge.svelte";
  import ProForm from "@svadmin/ui/components/pro-form/ProForm.svelte";
  import ProFormGroup from "@svadmin/ui/components/ProFormGroup.svelte";
  import ProFormText from "@svadmin/ui/components/pro-form/ProFormText.svelte";
  import Button from "@svadmin/ui/components/ui/button/button.svelte";
  import { apiClient } from "$lib/api";
  import { page } from "$app/state";
  import { goto } from "$app/navigation";
  import { resolve } from "$app/paths";
  import { FolderGit2, Loader2, Rocket, Upload } from "lucide-svelte";
  import { t } from "svelte-i18n";

  const projectRef = $derived(page.params.ref ?? "");

  const FRAMEWORKS = $derived([
    { id: "static", label: $t("Hosting.fw_static"), desc: $t("Hosting.fw_static_desc"), ssr: false },
    { id: "react", label: "React (Vite)", desc: "npm run build → dist", ssr: false },
    { id: "vue", label: "Vue (Vite)", desc: "npm run build → dist", ssr: false },
    { id: "svelte", label: "Svelte (Vite)", desc: "npm run build → dist", ssr: false },
    { id: "nextjs", label: "Next.js", desc: "SSR/SSG/ISR", ssr: true },
    { id: "nuxt", label: "Nuxt", desc: "SSR · npm run build → .output", ssr: true },
    { id: "sveltekit", label: "SvelteKit SSR", desc: "adapter-node → build", ssr: true },
    { id: "sveltekit-static", label: "SvelteKit Static", desc: "adapter-static → build", ssr: false },
    { id: "astro", label: "Astro", desc: "SSG/SSR · npm run build → dist", ssr: false },
    { id: "remix", label: "Remix", desc: "SSR · npm run build → build", ssr: true },
  ]);

  let name = $state("");
  let framework = $state("static");
  let gitUrl = $state("");
  let gitBranch = $state("main");
  let buildCommand = $state("");
  let outputDir = $state("");
  let installCommand = $state("");
  let healthCheckPath = $state("/");
  let deployMode = $state<"git" | "upload">("git");
  let isCreating = $state(false);
  let error: string | null = $state.raw(null);

  const selectedFw = $derived(FRAMEWORKS.find((f) => f.id === framework));

  async function createDeploy() {
    if (!name.trim()) {
      error = $t("Hosting.new_name_required");
      return;
    }
    isCreating = true;
    error = null;

    try {
      const res = await apiClient(`/v1/projects/${projectRef}/frontend/deployments`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name: name.trim(),
          framework,
          build_command: buildCommand || undefined,
          output_dir: outputDir || undefined,
          install_command: installCommand || undefined,
          health_check_path: selectedFw?.ssr ? healthCheckPath || "/" : undefined,
        }),
      });
      const dep = await res.json();
      if (!res.ok) {
        error = dep.error || $t("Hosting.new_create_failed");
        isCreating = false;
        return;
      }

      if (deployMode === "git" && gitUrl.trim()) {
        await apiClient(`/v1/projects/${projectRef}/frontend/deployments/${dep.id}/git`, {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ git_url: gitUrl.trim(), branch: gitBranch || "main" }),
        });

        await apiClient(`/v1/projects/${projectRef}/frontend/deployments/${dep.id}/deploy/git`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ git_url: gitUrl.trim(), branch: gitBranch || "main" }),
        });
      }

      goto(resolve("/project/[ref]/hosting", { ref: projectRef }));
    } catch (err: unknown) {
      error = err instanceof Error ? err.message : String(err);
    } finally {
      isCreating = false;
    }
  }
</script>

<PagePattern kind="form" title={$t("Hosting.new_title")} description={$t("Hosting.new_desc")}>
  {#if error}
    <FeedbackNotice tone="danger" message={error} />
  {/if}

  <ProForm submitter={false} onFinish={() => void createDeploy()}>
    <DataPanel title={$t("Hosting.new_basic_info")}>
      <ProFormText name="name" label={$t("Hosting.new_site_name")} bind:value={name} placeholder="my-awesome-site" required={true} />
    </DataPanel>

    <DataPanel title={$t("Hosting.new_select_framework")} class="mt-4">
      <div class="grid grid-cols-2 gap-2 sm:grid-cols-3">
        {#each FRAMEWORKS as fw (fw.id)}
          <button
            type="button"
            onclick={() => { framework = fw.id; }}
            class="flex flex-col items-start rounded-lg border p-3 text-left transition-all {framework === fw.id ? 'border-primary bg-primary/5 ring-1 ring-ring' : 'hover:border-primary/30 hover:bg-muted/30'}"
          >
            <div class="flex items-center gap-2">
              <span class="text-xs font-bold">{fw.label}</span>
              {#if fw.ssr}<StatusBadge status="info" label="SSR" />{/if}
            </div>
            <span class="mt-0.5 text-[10px] text-muted-foreground">{fw.desc}</span>
          </button>
        {/each}
      </div>
    </DataPanel>

    <DataPanel title={$t("Hosting.new_deploy_mode")} class="mt-4">
      <div class="mb-4 flex gap-2">
        <Button variant={deployMode === "git" ? "default" : "outline"} type="button" class="flex-1" onclick={() => { deployMode = "git"; }}>
          <FolderGit2 size={15} /> {$t("Hosting.new_mode_git")}
        </Button>
        <Button variant={deployMode === "upload" ? "default" : "outline"} type="button" class="flex-1" onclick={() => { deployMode = "upload"; }}>
          <Upload size={15} /> {$t("Hosting.new_mode_upload")}
        </Button>
      </div>

      {#if deployMode === "git"}
        <ProFormText
          name="git_url"
          label={$t("Hosting.new_git_url")}
          tooltip={$t("Hosting.new_git_url_tooltip")}
          bind:value={gitUrl}
          placeholder="https://github.com/user/repo.git"
        />
        <ProFormText name="git_branch" label={$t("Hosting.branch")} bind:value={gitBranch} placeholder="main" />
      {:else}
        <p class="py-3 text-center text-xs text-muted-foreground">{$t("Hosting.new_upload_hint")}</p>
      {/if}
    </DataPanel>

    <DataPanel class="mt-4">
      <ProFormGroup title={$t("Hosting.new_advanced_title")} subTitle={$t("Hosting.new_advanced_desc")} collapsible={true} defaultCollapsed={true}>
        <ProFormText name="build_command" label={$t("Hosting.build_command")} bind:value={buildCommand} placeholder={selectedFw?.id === "static" ? $t("Hosting.new_no_build") : "npm run build"} />
        <ProFormText name="output_dir" label={$t("Hosting.output_dir")} bind:value={outputDir} placeholder="dist" />
        <ProFormText name="install_command" label={$t("Hosting.install_command")} bind:value={installCommand} placeholder="npm install" />
        {#if selectedFw?.ssr}
          <ProFormText name="health_check_path" label={$t("Hosting.health_check_path")} tooltip={$t("Hosting.health_check_tooltip")} bind:value={healthCheckPath} placeholder="/" />
        {/if}
      </ProFormGroup>
    </DataPanel>

    <Button type="submit" disabled={isCreating || !name.trim()} class="mt-4 w-full">
      {#if isCreating}<Loader2 size={16} class="animate-spin" />{:else}<Rocket size={16} />{/if}
      {$t("Hosting.new_submit")}
    </Button>
  </ProForm>
</PagePattern>

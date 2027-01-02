<script lang="ts">
  import Button from "@svadmin/ui/components/ui/button/button.svelte";
  import Input from "@svadmin/ui/components/ui/input/input.svelte";
  import * as Table from "@svadmin/ui/components/ui/table/index.js";



  import { page } from "$app/state";
  import { apiClient } from "$lib/api";
  import { getProjectApiUrl } from "$lib/project-api-url";
  import { Loader2, Copy, Eye, EyeOff, Tag, Link2, ShieldAlert, Trash2, Plus } from "lucide-svelte";
  import { toast } from "svelte-sonner";
  import { t } from "svelte-i18n";

  import { useShow } from "$lib/admin/unsafe";

  let showAnonKey = $state(false);
  let showServiceKey = $state(false);

  let newPath = $state("");
  let newSecond = $state<number | "">("");
  let newMinute = $state<number | "">("");
  let newHour = $state<number | "">("");
  let isSubmittingLimit = $state(false);

  const projectRef = $derived(page.params.ref);

  const query = useShow({
    get resource() { return "v1/projects"; },
    get id() { return projectRef; }
  });

  function record(value: unknown): Record<string, unknown> {
    return value !== null && typeof value === "object" && !Array.isArray(value)
      ? value as Record<string, unknown> : {};
  }

  function rateLimits(value: unknown): Record<string, { second?: number; minute?: number; hour?: number }> {
    const entries: Array<[string, { second?: number; minute?: number; hour?: number }]> = [];
    for (const [path, raw] of Object.entries(record(value))) {
      const limits = record(raw);
      entries.push([path, {
        ...(typeof limits["second"] === "number" ? { second: limits["second"] } : {}),
        ...(typeof limits["minute"] === "number" ? { minute: limits["minute"] } : {}),
        ...(typeof limits["hour"] === "number" ? { hour: limits["hour"] } : {}),
      }]);
    }
    return Object.fromEntries(entries);
  }

  const project = $derived.by(() => {
    const data = record(query.data?.data);
    return {
      api: record(data["api"]),
      endpoint: data["endpoint"],
      publishable_key: String(data["publishable_key"] ?? ""),
      anon_key: String(data["anon_key"] ?? ""),
      service_role_key: String(data["service_role_key"] ?? ""),
      rate_limits: rateLimits(data["rate_limits"]),
    };
  });
  const apiUrl = $derived(getProjectApiUrl(project));
  const publishableKey = $derived(String((project as Record<string, unknown>)?.publishable_key || ""));
  const isLoading = $derived(query.isLoading);

  async function copyToClipboard(text: string) {
    try { await navigator.clipboard.writeText(text); } catch {}
  }

  const { refetch } = query;

  async function addCustomRateLimit() {
    if (!newPath) return toast.error($t("Settings.api_path_required"));
    
    // Auto-fix path prefix if missing
    let targetPath = newPath.trim();
    if (!targetPath.startsWith("/")) {
        targetPath = "/" + targetPath;
    }

    try {
      isSubmittingLimit = true;
      const res = await apiClient(`/v1/projects/${projectRef}/gateway/custom-rate-limits`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          path: targetPath,
          second: newSecond || undefined,
          minute: newMinute || undefined,
          hour: newHour || undefined
        })
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || $t("Settings.api_add_limit_failed"));
      toast.success($t("Settings.api_add_limit_success"));
      newPath = "";
      newSecond = "";
      newMinute = "";
      newHour = "";
      refetch();
    } catch (err: unknown) {
      toast.error(err instanceof Error ? err.message : String(err));
    } finally {
      isSubmittingLimit = false;
    }
  }

  async function removeCustomRateLimit(path: string) {
    if (!confirm($t("Settings.api_delete_limit_confirm", { values: { path } }))) return;
    try {
      const res = await apiClient(`/v1/projects/${projectRef}/gateway/custom-rate-limits`, {
        method: "DELETE",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ path })
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || $t("Settings.api_delete_limit_failed"));
      toast.success($t("Settings.api_delete_limit_success"));
      refetch();
    } catch (err: unknown) {
      toast.error(err instanceof Error ? err.message : String(err));
    }
  }
</script>

<div class="flex flex-col space-y-6">
  <p class="text-sm text-muted-foreground">{$t("Settings.api_page_desc")}</p>

  {#if isLoading}
    <div class="flex items-center justify-center py-24">
      <Loader2 size={32} class="animate-spin text-primary opacity-50" />
    </div>
  {:else if query.isSuccess}
    <div class="space-y-6">
      <!-- Project URL -->
      <div class="border rounded-xl bg-card overflow-hidden">
        <div class="border-b px-6 py-4 bg-muted/20">
          <h2 class="text-lg font-semibold flex items-center gap-2">
            <Link2 size={18} />
            {$t("Settings.api_project_url")}
          </h2>
          <p class="text-xs text-muted-foreground mt-1">{$t("Settings.api_project_url_desc")}</p>
        </div>
        <div class="p-6">
          <div class="flex items-center gap-2">
            <div class="flex-1 px-3 py-2 text-sm font-mono rounded-lg border bg-muted/30 text-foreground overflow-hidden text-ellipsis">
              {apiUrl}
            </div>
            <button
              onclick={() => copyToClipboard(apiUrl)}
              class="px-4 py-2 text-sm font-medium rounded-lg border bg-background hover:bg-muted/50 transition-colors flex items-center gap-2"
            >
              <Copy size={16} />
              {$t("Common.copy")}
            </button>
          </div>
        </div>
      </div>

      <!-- API Keys -->
      <div class="border rounded-xl bg-card overflow-hidden">
        <div class="border-b px-6 py-4 bg-muted/20">
          <h2 class="text-lg font-semibold flex items-center gap-2">
            <Tag size={18} />
            {$t("Settings.api_keys_title")}
          </h2>
          <p class="text-xs text-muted-foreground mt-1">{$t("Settings.api_keys_desc")}</p>
        </div>

        <div class="divide-y divide-border/50">
          <!-- publishable opaque key -->
          <div class="p-6 space-y-3">
            <div class="flex items-center gap-2">
              <span class="px-2 py-0.5 rounded text-[10px] font-bold uppercase bg-emerald-500/10 text-emerald-600">publishable</span>
              <span class="px-2 py-0.5 rounded text-[10px] font-bold uppercase bg-blue-500/10 text-blue-600">recommended</span>
            </div>
            <p class="text-xs text-muted-foreground">{$t("Settings.api_publishable_desc")}</p>
            <div class="flex items-start gap-2">
              <textarea readonly rows="2"
                class="w-full flex-1 px-3 py-2 text-xs font-mono rounded-lg border bg-muted/30 text-foreground resize-none focus:outline-none"
              >{publishableKey || $t("Settings.api_publishable_placeholder")}</textarea>
              <button onclick={() => copyToClipboard(publishableKey)} disabled={!publishableKey}
                class="px-3 py-2 text-xs rounded-lg border hover:bg-muted/50 transition-colors disabled:opacity-40" title={$t("Common.copy")}>
                <Copy size={14} />
              </button>
            </div>
          </div>

          <!-- secret opaque key -->
          <div class="p-6 space-y-3">
            <div class="flex items-center gap-2">
              <span class="px-2 py-0.5 rounded text-[10px] font-bold uppercase bg-red-500/10 text-red-600">secret</span>
              <span class="px-2 py-0.5 rounded text-[10px] font-bold uppercase bg-amber-500/10 text-amber-600">server only</span>
            </div>
            <p class="text-xs text-muted-foreground">{$t("Settings.api_secret_desc")}</p>
            <div class="px-3 py-2 text-xs font-mono rounded-lg border bg-muted/30 text-muted-foreground">sb_secret_••••••••••••••••••••••••</div>
          </div>

          <!-- anon public -->
          <div class="p-6 space-y-3">
            <div class="flex items-center gap-2">
              <span class="px-2 py-0.5 rounded text-[10px] font-bold uppercase bg-green-500/10 text-green-600">anon</span>
              <span class="px-2 py-0.5 rounded text-[10px] font-bold uppercase bg-blue-500/10 text-blue-600">legacy</span>
            </div>
            <p class="text-xs text-muted-foreground">{$t("Settings.api_anon_desc")}</p>
            <div class="flex items-start gap-2">
              <div class="flex-1">
                <textarea readonly rows="3"
                  class="w-full px-3 py-2 text-xs font-mono rounded-lg border bg-muted/30 text-foreground resize-none focus:outline-none"
                  style={!showAnonKey ? "-webkit-text-security: disc;" : ""}
                >{project.anon_key || "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9..."}</textarea>
              </div>
              <div class="flex flex-col gap-2 shrink-0">
                <button onclick={() => copyToClipboard(String((project as Record<string, unknown>)?.anon_key || ""))}
                  class="px-3 py-2 text-xs rounded-lg border hover:bg-muted/50 transition-colors" title={$t("Common.copy")}>
                  <Copy size={14} />
                </button>
                <button onclick={() => showAnonKey = !showAnonKey}
                  class="px-3 py-2 text-xs rounded-lg border hover:bg-muted/50 transition-colors"
                  title={showAnonKey ? $t("Settings.api_hide") : $t("Settings.api_show")}>
                  {#if showAnonKey}<EyeOff size={14} />{:else}<Eye size={14} />{/if}
                </button>
              </div>
            </div>
          </div>

          <!-- service_role secret -->
          <div class="p-6 space-y-3">
            <div class="flex items-center gap-2">
              <span class="px-2 py-0.5 rounded text-[10px] font-bold uppercase bg-amber-500/10 text-amber-600">service_role</span>
              <span class="px-2 py-0.5 rounded text-[10px] font-bold uppercase bg-red-500/10 text-red-600">legacy secret</span>
            </div>
            <p class="text-xs text-muted-foreground">{$t("Settings.api_service_role_desc")}</p>
            <div class="flex items-start gap-2">
              <div class="flex-1">
                <textarea readonly rows="3"
                  class="w-full px-3 py-2 text-xs font-mono rounded-lg border bg-muted/30 text-foreground resize-none focus:outline-none"
                  style={!showServiceKey ? "-webkit-text-security: disc;" : ""}
                >{project.service_role_key || "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9..."}</textarea>
              </div>
              <div class="flex flex-col gap-2 shrink-0">
                <button onclick={() => copyToClipboard(String((project as Record<string, unknown>)?.service_role_key || ""))}
                  class="px-3 py-2 text-xs rounded-lg border hover:bg-muted/50 transition-colors" title={$t("Common.copy")}>
                  <Copy size={14} />
                </button>
                <button onclick={() => showServiceKey = !showServiceKey}
                  class="px-3 py-2 text-xs rounded-lg border hover:bg-muted/50 transition-colors"
                  title={showServiceKey ? $t("Settings.api_hide") : $t("Settings.api_show")}>
                  {#if showServiceKey}<EyeOff size={14} />{:else}<Eye size={14} />{/if}
                </button>
              </div>
            </div>
          </div>
        </div>
      </div>

      <!-- Custom Rate Limits -->
      <div class="border rounded-xl bg-card overflow-hidden">
        <div class="border-b px-6 py-4 bg-muted/20">
          <h2 class="text-lg font-semibold flex items-center gap-2">
            <ShieldAlert size={18} />
            {$t("Settings.api_rate_limits_title")}
          </h2>
          <p class="text-xs text-muted-foreground mt-1">{$t("Settings.api_rate_limits_desc")}</p>
        </div>

        <div class="p-6 space-y-4">
          <!-- Existing Limits -->
          {#if Object.keys((project.rate_limits || {})).length > 0}
            <div class="rounded-lg border overflow-hidden">
              <Table.Root class="w-full text-sm text-left">
                <Table.Header class="bg-muted/50 text-xs uppercase text-muted-foreground">
                  <Table.Row>
                    <Table.Head class="px-4 py-3 font-medium">{$t("Settings.api_col_path")}</Table.Head>
                    <Table.Head class="px-4 py-3 font-medium">{$t("Settings.api_col_second")}</Table.Head>
                    <Table.Head class="px-4 py-3 font-medium">{$t("Settings.api_col_minute")}</Table.Head>
                    <Table.Head class="px-4 py-3 font-medium">{$t("Settings.api_col_hour")}</Table.Head>
                    <Table.Head class="px-4 py-3 font-medium text-right">{$t("Settings.api_col_actions")}</Table.Head>
                  </Table.Row>
                </Table.Header>
                <Table.Body class="divide-y">
                  {#each Object.entries(project.rate_limits || {}) as [path, limits] (path)}
                    <Table.Row class="hover:bg-muted/20">
                      <Table.Cell class="px-4 py-3 font-mono text-xs">{path}</Table.Cell>
                      <Table.Cell class="px-4 py-3">{limits.second || "-"}</Table.Cell>
                      <Table.Cell class="px-4 py-3">{limits.minute || "-"}</Table.Cell>
                      <Table.Cell class="px-4 py-3">{limits.hour || "-"}</Table.Cell>
                      <Table.Cell class="px-4 py-3 text-right">
                        <button onclick={() => removeCustomRateLimit(path)} class="text-red-500 hover:text-red-700 transition-colors" title={$t("Settings.api_delete_rule")}>
                          <Trash2 size={16} />
                        </button>
                      </Table.Cell>
                    </Table.Row>
                  {/each}
                </Table.Body>
              </Table.Root>
            </div>
          {:else}
            <div class="px-4 py-8 text-center border rounded-lg border-dashed bg-muted/10 text-muted-foreground text-sm">
              {$t("Settings.api_rate_limits_empty")}
            </div>
          {/if}

          <!-- Add New Limit Form -->
          <div class="flex items-end gap-3 mt-4 pt-4 border-t border-border/50">
            <div class="flex-1 space-y-1">
              <span class="block text-xs font-semibold text-muted-foreground">{$t("Settings.api_match_path")}</span>
              <Input type="text" bind:value={newPath} placeholder="/rest/v1/payments" class="w-full text-sm" />
            </div>
            <div class="w-24 space-y-1">
              <span class="block text-xs font-semibold text-muted-foreground">{$t("Settings.api_per_second")}</span>
              <input type="number" bind:value={newSecond} placeholder="10" class="w-full px-3 py-2 text-sm rounded border bg-background" />
            </div>
            <div class="w-24 space-y-1">
              <span class="block text-xs font-semibold text-muted-foreground">{$t("Settings.api_per_minute")}</span>
              <input type="number" bind:value={newMinute} placeholder="100" class="w-full px-3 py-2 text-sm rounded border bg-background" />
            </div>
            <div class="w-24 space-y-1">
              <span class="block text-xs font-semibold text-muted-foreground">{$t("Settings.api_per_hour")}</span>
              <input type="number" bind:value={newHour} placeholder="1000" class="w-full px-3 py-2 text-sm rounded border bg-background" />
            </div>
            <Button type="button" onclick={addCustomRateLimit}
              disabled={isSubmittingLimit}>
              {#if isSubmittingLimit}
                <Loader2 size={16} class="animate-spin" />
              {:else}
                <Plus size={16} /> {$t("Settings.api_add")}
              {/if}
            </Button>
          </div>
        </div>
      </div>
    </div>
  {/if}
</div>

<script lang="ts">
  import Button from "@svadmin/ui/components/ui/button/button.svelte";
  import { apiClient } from "$lib/api";
  import { t } from "svelte-i18n";
  import { Loader2, Trash2, X } from "lucide-svelte";
  import { toast } from "svelte-sonner";

  let {
    open = $bindable(false),
    projectRef,
    user,
    onDeleted,
  }: {
    open?: boolean;
    projectRef: string;
    user: Record<string, unknown> | null;
    onDeleted?: () => void;
  } = $props();

  let deleting = $state(false);
  const userId = $derived(String(user?.id ?? ""));

  async function deleteUser() {
    if (!userId || deleting) return;
    if (!confirm($t("AuthUsers.delete_confirm", { values: { id: userId } }))) return;
    deleting = true;
    try {
      const res = await apiClient(
        `/v1/projects/${encodeURIComponent(projectRef)}/auth/users/${encodeURIComponent(userId)}`,
        { method: "DELETE" },
      );
      if (!res.ok) {
        const body = (await res.json().catch(() => ({}))) as { message?: string };
        throw new Error(body.message || `HTTP ${res.status}`);
      }
      toast.success($t("AuthUsers.delete_success"));
      open = false;
      onDeleted?.();
    } catch (err: unknown) {
      toast.error(err instanceof Error ? err.message : $t("AuthUsers.delete_failed"));
    } finally {
      deleting = false;
    }
  }
</script>

{#if open && user}
  <div class="fixed inset-0 z-50 flex justify-end bg-background/60 backdrop-blur-xs">
    <div class="flex h-full w-full max-w-md flex-col border-l bg-card shadow-xl">
      <div class="flex items-center justify-between border-b px-5 py-4">
        <div>
          <h2 class="text-sm font-semibold">{$t("AuthUsers.detail_title")}</h2>
          <p class="font-mono text-[11px] text-muted-foreground">{userId}</p>
        </div>
        <button type="button" onclick={() => { open = false; }} class="text-muted-foreground hover:text-foreground">
          <X size={16} />
        </button>
      </div>
      <div class="flex-1 overflow-y-auto p-5 space-y-4 text-xs">
        <div class="space-y-1">
          <p class="text-muted-foreground">{$t("AuthUsers.email_label")}</p>
          <p class="font-medium">{String(user.email ?? "—")}</p>
        </div>
        <div class="space-y-1">
          <p class="text-muted-foreground">{$t("AuthUsers.role_label")}</p>
          <p class="font-mono">{String(user.role ?? "authenticated")}</p>
        </div>
        <div class="space-y-1">
          <p class="text-muted-foreground">{$t("AuthUsers.raw_json_label")}</p>
          <pre class="overflow-x-auto rounded-lg border bg-muted/30 p-3 font-mono text-[11px] leading-relaxed">{JSON.stringify(user, null, 2)}</pre>
        </div>
      </div>
      <div class="flex items-center justify-between border-t px-5 py-3">
        <Button type="button" variant="destructive" size="sm" disabled={deleting} onclick={() => void deleteUser()}>
          {#if deleting}<Loader2 size={12} class="animate-spin" />{:else}<Trash2 size={12} />{/if}
          {$t("AuthUsers.delete_user")}
        </Button>
        <Button type="button" variant="outline" size="sm" onclick={() => { open = false; }}>{$t("Common.close")}</Button>
      </div>
    </div>
  </div>
{/if}

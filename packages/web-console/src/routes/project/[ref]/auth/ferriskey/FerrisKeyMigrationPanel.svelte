<script lang="ts">
  import DataPanel from "@svadmin/ui/components/content/DataPanel.svelte";
  import StatusBadge from "@svadmin/ui/components/content/StatusBadge.svelte";
  import Button from "@svadmin/ui/components/ui/button/button.svelte";
  import * as Table from "@svadmin/ui/components/ui/table/index.js";
  import { t } from "svelte-i18n";
  import { ArrowRightLeft, Copy, Loader2, Play, Terminal } from "lucide-svelte";
  import { toast } from "svelte-sonner";
  import {
    migrateProjectToFerrisKey,
    type MigrateFerrisKeyResult,
    type MigratedPasswordStrategy,
  } from "$lib/auth-ferriskey";

  interface Props {
    projectRef: string;
    ferriskeyConfigured: boolean;
    onImported?: () => void;
  }

  let { projectRef, ferriskeyConfigured, onImported }: Props = $props();

  let includeUnconfirmed = $state(true);
  let includeDeleted = $state(false);
  let includeAnonymous = $state(false);
  let running = $state<"preview" | "execute" | null>(null);
  let errorMessage = $state<string | null>(null);
  let result = $state.raw<MigrateFerrisKeyResult | null>(null);

  $effect(() => {
    projectRef;
    result = null;
    errorMessage = null;
    running = null;
  });

  async function runMigration(executeOnline: boolean) {
    const ref = projectRef;
    if (!ref || running) return;
    running = executeOnline ? "execute" : "preview";
    errorMessage = null;
    try {
      const next = await migrateProjectToFerrisKey(ref, {
        dry_run: !executeOnline,
        execute_online: executeOnline,
        include_unconfirmed: includeUnconfirmed,
        include_deleted: includeDeleted,
        include_anonymous: includeAnonymous,
      });
      if (projectRef !== ref) return;
      result = next;
      if (executeOnline) {
        toast.success($t("FerrisKey.mig_execute_ok", { values: { count: next.online_imported } }));
        onImported?.();
      } else {
        toast.success($t("FerrisKey.mig_preview_ok", { values: { count: next.summary.migrated_users } }));
      }
    } catch (error: unknown) {
      if (projectRef === ref) {
        const msg = error instanceof Error ? error.message : $t("FerrisKey.mig_failed");
        errorMessage = msg;
        toast.error(msg);
      }
    } finally {
      if (projectRef === ref) running = null;
    }
  }

  async function copyCliCommand() {
    if (!result || result.ferris_ctl_command.length === 0) return;
    const cmd = result.ferris_ctl_command.join(" ");
    try {
      if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(cmd);
      }
      toast.success($t("FerrisKey.copied"));
    } catch {
      toast.error($t("FerrisKey.copy_failed"));
    }
  }

  function strategyBadge(strategy: MigratedPasswordStrategy): {
    status: "success" | "warning" | "neutral";
    labelKey: string;
  } {
    if (strategy === "bcrypt_preserved_auto_argon2id") {
      return { status: "success", labelKey: "FerrisKey.mig_strategy_bcrypt" };
    }
    if (strategy === "no_password_social_or_otp") {
      return { status: "neutral", labelKey: "FerrisKey.mig_strategy_social" };
    }
    return { status: "warning", labelKey: "FerrisKey.mig_strategy_reset" };
  }
</script>

<div id="migration" class="scroll-mt-4">
  <DataPanel title={$t("FerrisKey.mig_title")} description={$t("FerrisKey.mig_desc")}>
    <div class="space-y-4">
      <div class="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-border/60 bg-muted/20 px-4 py-3">
        <div class="flex flex-wrap items-center gap-4 text-xs">
          <label class="inline-flex items-center gap-2 cursor-pointer">
            <input type="checkbox" bind:checked={includeUnconfirmed} class="rounded border-border" />
            <span>{$t("FerrisKey.mig_include_unconfirmed")}</span>
          </label>
          <label class="inline-flex items-center gap-2 cursor-pointer">
            <input type="checkbox" bind:checked={includeDeleted} class="rounded border-border" />
            <span>{$t("FerrisKey.mig_include_deleted")}</span>
          </label>
          <label class="inline-flex items-center gap-2 cursor-pointer">
            <input type="checkbox" bind:checked={includeAnonymous} class="rounded border-border" />
            <span>{$t("FerrisKey.mig_include_anonymous")}</span>
          </label>
        </div>

        <div class="flex flex-wrap items-center gap-2">
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={running !== null}
            onclick={() => void runMigration(false)}
          >
            {#if running === "preview"}
              <Loader2 class="h-3.5 w-3.5 animate-spin" />
              {$t("FerrisKey.mig_running")}
            {:else}
              <ArrowRightLeft class="h-3.5 w-3.5" />
              {$t("FerrisKey.mig_preview_btn")}
            {/if}
          </Button>
          <Button
            type="button"
            size="sm"
            disabled={running !== null || !ferriskeyConfigured}
            onclick={() => void runMigration(true)}
          >
            {#if running === "execute"}
              <Loader2 class="h-3.5 w-3.5 animate-spin" />
              {$t("FerrisKey.mig_running")}
            {:else}
              <Play class="h-3.5 w-3.5" />
              {$t("FerrisKey.mig_execute_btn")}
            {/if}
          </Button>
        </div>
      </div>

      {#if errorMessage}
        <div role="alert" class="rounded-lg border border-destructive/30 bg-destructive/5 px-4 py-2.5 text-xs text-destructive">
          {errorMessage}
        </div>
      {/if}

      {#if result}
        <div class="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-6">
          <div class="rounded-lg border bg-card p-3">
            <div class="text-[11px] text-muted-foreground">{$t("FerrisKey.mig_stat_total")}</div>
            <div class="mt-1 text-lg font-bold tabular-nums">{result.summary.total_source_users}</div>
          </div>
          <div class="rounded-lg border bg-card p-3">
            <div class="text-[11px] text-muted-foreground">{$t("FerrisKey.mig_stat_migrated")}</div>
            <div class="mt-1 text-lg font-bold tabular-nums text-primary">{result.summary.migrated_users}</div>
          </div>
          <div class="rounded-lg border bg-card p-3">
            <div class="text-[11px] text-muted-foreground">{$t("FerrisKey.mig_stat_bcrypt")}</div>
            <div class="mt-1 text-lg font-bold tabular-nums text-emerald-600">{result.summary.bcrypt_preserved_count}</div>
          </div>
          <div class="rounded-lg border bg-card p-3">
            <div class="text-[11px] text-muted-foreground">{$t("FerrisKey.mig_stat_social")}</div>
            <div class="mt-1 text-lg font-bold tabular-nums">{result.summary.no_password_count}</div>
          </div>
          <div class="rounded-lg border bg-card p-3">
            <div class="text-[11px] text-muted-foreground">{$t("FerrisKey.mig_stat_reset")}</div>
            <div class="mt-1 text-lg font-bold tabular-nums text-amber-600">{result.summary.password_reset_required_count}</div>
          </div>
          <div class="rounded-lg border bg-card p-3">
            <div class="text-[11px] text-muted-foreground">{$t("FerrisKey.mig_stat_roles")}</div>
            <div class="mt-1 text-lg font-bold tabular-nums">{result.summary.sanitized_colon_roles}</div>
          </div>
        </div>

        {#if result.ferris_ctl_command.length > 0}
          <div class="rounded-lg border border-border/60 bg-muted/30 p-3 space-y-2">
            <div class="flex items-center justify-between gap-2">
              <div class="flex items-center gap-1.5 text-xs font-semibold text-foreground">
                <Terminal class="h-3.5 w-3.5 text-primary" />
                {$t("FerrisKey.mig_cli_label")}
              </div>
              <Button type="button" variant="ghost" size="sm" onclick={() => void copyCliCommand()}>
                <Copy class="h-3.5 w-3.5" />
                {$t("FerrisKey.mig_copy_cli")}
              </Button>
            </div>
            <pre class="overflow-x-auto rounded bg-background px-3 py-2 font-mono text-[11px] text-foreground border border-border/40">{result.ferris_ctl_command.join(" ")}</pre>
          </div>
        {/if}

        <div class="rounded-lg border overflow-hidden">
          <Table.Root>
            <Table.Header>
              <Table.Row>
                <Table.Head>{$t("FerrisKey.mig_col_uuid")}</Table.Head>
                <Table.Head>{$t("FerrisKey.mig_col_identity")}</Table.Head>
                <Table.Head>{$t("FerrisKey.mig_col_strategy")}</Table.Head>
                <Table.Head>{$t("FerrisKey.mig_col_roles")}</Table.Head>
              </Table.Row>
            </Table.Header>
            <Table.Body>
              {#each result.users as user (user.id)}
                {@const badge = strategyBadge(user.password_strategy)}
                <Table.Row>
                  <Table.Cell class="font-mono text-xs">{user.id}</Table.Cell>
                  <Table.Cell class="text-xs">
                    <div class="font-medium">{user.email ?? user.phone ?? user.username}</div>
                    {#if user.email && user.phone}
                      <div class="text-[11px] text-muted-foreground">{user.phone}</div>
                    {/if}
                  </Table.Cell>
                  <Table.Cell>
                    <StatusBadge status={badge.status} label={$t(badge.labelKey)} />
                  </Table.Cell>
                  <Table.Cell>
                    <div class="flex flex-wrap gap-1">
                      {#each user.roles as role (role)}
                        <span class="rounded bg-muted px-1.5 py-0.5 font-mono text-[10px]">{role}</span>
                      {/each}
                    </div>
                  </Table.Cell>
                </Table.Row>
              {/each}
            </Table.Body>
          </Table.Root>
        </div>
      {:else}
        <div class="rounded-lg border border-dashed border-border/70 py-8 text-center text-xs text-muted-foreground">
          {$t("FerrisKey.mig_empty")}
        </div>
      {/if}
    </div>
  </DataPanel>
</div>

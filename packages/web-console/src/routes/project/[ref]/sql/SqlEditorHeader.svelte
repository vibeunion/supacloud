<script lang="ts">
  import { t } from "svelte-i18n";
  import { ChevronDown, Code2, Database, Shield, Sparkles } from "lucide-svelte";
  import Button from "@svadmin/ui/components/ui/button/button.svelte";
  import Input from "@svadmin/ui/components/ui/input/input.svelte";
  import { SQL_TEMPLATES } from "./sql-templates";

  let {
    showTemplateMenu = $bindable(false),
    showRoleMenu = $bindable(false),
    showCustomInput = $bindable(false),
    customRoleInput = $bindable(""),
    selectedRole,
    isImpersonating = false,
    presetRoles,
    getRoleLabel,
    onPickTemplate,
    onOpenCodegen,
    onOpenAiAssistant,
    onSelectRole,
    onSubmitCustomRole,
  }: {
    showTemplateMenu: boolean;
    showRoleMenu: boolean;
    showCustomInput: boolean;
    customRoleInput: string;
    selectedRole: string;
    isImpersonating?: boolean;
    presetRoles: readonly string[];
    getRoleLabel: (role: string) => string;
    onPickTemplate: (labelKey: string, sql: string) => void;
    onOpenCodegen: () => void;
    onOpenAiAssistant: () => void;
    onSelectRole: (role: string) => void;
    onSubmitCustomRole: () => void;
  } = $props();
</script>

<div class="flex flex-wrap items-center gap-4 border-b bg-muted/30 px-4 py-2">
  <div class="flex items-center gap-2 text-xs font-medium text-muted-foreground">
    <Database size={14} />
    <span>supabase_db</span>
  </div>
  <div class="h-3 w-px bg-border"></div>
  <div class="flex items-center gap-2 font-mono text-[10px] uppercase tracking-widest text-muted-foreground/60">
    {$t("SqlEditor.database_engine")}
  </div>

  <div class="template-menu-container relative">
    <Button
      variant="outline"
      size="sm"
      type="button"
      onclick={() => { showTemplateMenu = !showTemplateMenu; }}
      class="h-7 text-xs"
    >
      <Sparkles size={12} class="text-primary" />
      <span>{$t("SqlEditor.templates_label")}</span>
      <ChevronDown size={12} />
    </Button>
    {#if showTemplateMenu}
      <div class="absolute top-full left-0 z-50 mt-1 w-64 rounded-lg border bg-popover py-1 shadow-lg">
        <div class="border-b px-3 py-1.5 text-[11px] font-medium text-muted-foreground">
          {$t("SqlEditor.templates_hint")}
        </div>
        {#each SQL_TEMPLATES as tpl (tpl.id)}
          <button
            type="button"
            onclick={() => onPickTemplate(tpl.labelKey, tpl.sql)}
            class="flex w-full items-center gap-2 px-3 py-2 text-left text-xs text-foreground transition-colors hover:bg-muted/60"
          >
            <Database size={12} class="shrink-0 text-primary" />
            <span>{$t(tpl.labelKey)}</span>
          </button>
        {/each}
      </div>
    {/if}
  </div>

  <Button variant="outline" size="sm" type="button" onclick={onOpenCodegen} class="h-7 text-xs">
    <Code2 size={12} class="text-primary" />
    <span>{$t("Codegen.generate_contracts")}</span>
  </Button>

  <Button variant="outline" size="sm" type="button" onclick={onOpenAiAssistant} class="h-7 text-xs">
    <Sparkles size={12} class="text-primary" />
    <span>{$t("SqlAi.open_button")}</span>
  </Button>

  <div class="flex-1"></div>

  <div class="role-menu-container relative max-w-full min-w-0">
    <button
      type="button"
      onclick={() => { showRoleMenu = !showRoleMenu; }}
      class="flex max-w-full flex-wrap items-center gap-2 rounded-md border px-3 py-1 text-xs font-medium break-all transition-all {isImpersonating ? 'border-amber-500/30 bg-amber-500/10 text-amber-600' : 'border-transparent bg-muted/50 text-muted-foreground hover:bg-muted'}"
    >
      <Shield size={12} class={isImpersonating ? "text-amber-500" : ""} />
      {#if isImpersonating}
        <span class="text-[9px] font-bold uppercase tracking-wider">{$t("SqlEditor.role_impersonation_active")}</span>
        <span class="font-mono">{selectedRole}</span>
      {:else}
        <span>{$t("SqlEditor.role_label")}: {getRoleLabel(selectedRole)}</span>
      {/if}
      <ChevronDown size={12} />
    </button>

    {#if showRoleMenu}
      <div class="absolute top-full right-0 z-50 mt-1 w-56 rounded-lg border bg-popover py-1 shadow-lg">
        {#each presetRoles as role (role)}
          <button
            type="button"
            onclick={() => onSelectRole(role)}
            class="flex w-full items-center gap-2 px-4 py-2 text-left text-xs transition-colors hover:bg-muted/50 {selectedRole === role ? 'bg-muted/80 font-semibold text-primary' : 'text-foreground'}"
          >
            <div class="h-1.5 w-1.5 rounded-full {selectedRole === role ? 'bg-primary' : 'bg-transparent'}"></div>
            <span class="font-mono">{getRoleLabel(role)}</span>
          </button>
        {/each}
        <div class="my-1 h-px bg-border"></div>
        {#if showCustomInput}
          <div class="px-3 py-2">
            <Input
              bind:value={customRoleInput}
              onkeydown={(e) => { if (e.key === "Enter") onSubmitCustomRole(); }}
              placeholder={$t("SqlEditor.role_custom")}
              class="h-7 font-mono text-xs"
            />
          </div>
        {:else}
          <button
            type="button"
            onclick={() => { showCustomInput = true; }}
            class="flex w-full items-center gap-2 px-4 py-2 text-left text-xs text-muted-foreground transition-colors hover:bg-muted/50"
          >
            <div class="h-1.5 w-1.5 rounded-full bg-transparent"></div>
            <span>{$t("SqlEditor.role_custom")}</span>
          </button>
        {/if}
      </div>
    {/if}
  </div>
</div>

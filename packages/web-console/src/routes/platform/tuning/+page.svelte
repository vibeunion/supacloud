<script lang="ts">
  import PagePattern from "@svadmin/ui/components/PagePattern.svelte";
  import DataPanel from "@svadmin/ui/components/content/DataPanel.svelte";
  import FeedbackNotice from "@svadmin/ui/components/content/FeedbackNotice.svelte";
  import StatusBadge from "@svadmin/ui/components/content/StatusBadge.svelte";
  import ProForm from "@svadmin/ui/components/pro-form/ProForm.svelte";
  import ProFormGroup from "@svadmin/ui/components/ProFormGroup.svelte";
  import ProFormFieldShell from "@svadmin/ui/components/pro-form/ProFormFieldShell.svelte";
  import Input from "@svadmin/ui/components/ui/input/input.svelte";
  import Button from "@svadmin/ui/components/ui/button/button.svelte";
  import { apiClient } from "$lib/api";
  import { onMount } from "svelte";
  import { Loader2, RefreshCw, Save } from "lucide-svelte";
  import { t } from "svelte-i18n";

  let projectRef = $state("");

  async function resolveProjectRef() {
    try {
      const res = await apiClient("/v1/projects");
      const projects: unknown = await res.json();
      if (Array.isArray(projects) && projects.length > 0) {
        const first = projects[0] as Record<string, unknown>;
        if (typeof first.ref === "string") projectRef = first.ref;
      }
    } catch {}
  }

  interface PgSetting {
    name: string;
    setting: string;
    unit: string | null;
    category: string;
    short_desc: string;
    context: string;
    vartype: string;
    min_val: string | null;
    max_val: string | null;
  }

  const TUNING_PARAMS = [
    { name: "shared_buffers", groupKey: "memory" },
    { name: "work_mem", groupKey: "memory" },
    { name: "maintenance_work_mem", groupKey: "memory" },
    { name: "effective_cache_size", groupKey: "memory" },
    { name: "max_connections", groupKey: "connections" },
    { name: "max_parallel_workers_per_gather", groupKey: "execution" },
    { name: "random_page_cost", groupKey: "execution" },
    { name: "effective_io_concurrency", groupKey: "execution" },
    { name: "wal_buffers", groupKey: "wal" },
    { name: "checkpoint_completion_target", groupKey: "wal" },
    { name: "log_min_duration_statement", groupKey: "logging" },
  ];

  let settings = $state<Record<string, PgSetting>>({});
  let editValues = $state<Record<string, string>>({});
  let isLoading = $state(true);
  let isSaving = $state(false);
  let saveMsg: { tone: "info" | "warning" | "danger"; text: string } | null = $state.raw(null);

  function groupLabel(groupKey: string) {
    return $t(`PlatformTuning.group_${groupKey}`);
  }

  function usesPageUnits(setting: PgSetting | undefined): boolean {
    return setting?.unit === "8kB";
  }

  function settingInputValue(setting: PgSetting): string {
    if (!usesPageUnits(setting) || setting.setting === "-1") return setting.setting;
    const pageCount = Number(setting.setting);
    return Number.isSafeInteger(pageCount) && pageCount >= 0 ? String(Math.round(pageCount / 128)) : setting.setting;
  }

  function settingInputUnit(setting: PgSetting | undefined, inputValue: string): string | null {
    if (!setting?.unit) return null;
    return usesPageUnits(setting) && inputValue !== "-1" ? "MB" : setting.unit;
  }

  function settingSqlValue(setting: PgSetting | undefined, inputValue: string): string | null {
    if (!usesPageUnits(setting) || inputValue === "-1") return inputValue;
    return /^\d+$/.test(inputValue) ? `${inputValue}MB` : null;
  }

  function sqlLiteral(literalValue: string): string {
    return literalValue.replaceAll("'", "''");
  }

  async function runSql(
    sql: string,
    mode: "read" | "admin" = "read",
  ): Promise<Record<string, unknown>[]> {
    if (!projectRef || projectRef === "default") {
      await resolveProjectRef();
    }
    if (!projectRef || projectRef === "default") {
      return [];
    }
    try {
      const res = await apiClient(`/v1/projects/${projectRef}/database/query`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          sql,
          mode,
          ...(mode === "admin" ? { admin: true } : {}),
        }),
      });
      const data = (await res.json()) as { rows?: Record<string, unknown>[] };
      return data.rows || [];
    } catch {
      return [];
    }
  }

  async function fetchSettings() {
    isLoading = true;
    const names = TUNING_PARAMS.map((p) => `'${p.name}'`).join(",");
    const rows = await runSql(
      `SELECT name, setting, unit, category, short_desc, context, vartype, min_val, max_val FROM pg_settings WHERE name IN (${names});`,
    );
    const map: Record<string, PgSetting> = {};
    const vals: Record<string, string> = {};
    for (const row of rows) {
      const setting = row as unknown as PgSetting;
      map[setting.name] = setting;
      vals[setting.name] = settingInputValue(setting);
    }
    settings = map;
    editValues = vals;
    isLoading = false;
  }

  function changedSettingStatements(): string[] | null {
    const stmts: string[] = [];
    for (const param of TUNING_PARAMS) {
      const setting = settings[param.name];
      const current = setting ? settingInputValue(setting) : undefined;
      const newVal = editValues[param.name];
      if (newVal !== undefined && newVal !== current) {
        const sqlValue = settingSqlValue(setting, newVal);
        if (sqlValue === null) {
          return null;
        }
        stmts.push(`ALTER SYSTEM SET ${param.name} = '${sqlLiteral(sqlValue)}';`);
      }
    }
    return stmts;
  }

  async function saveAll() {
    isSaving = true;
    saveMsg = null;
    const stmts = changedSettingStatements();
    if (stmts === null) {
      saveMsg = { tone: "danger", text: $t("PlatformTuning.memory_value_invalid") };
      isSaving = false;
      return;
    }
    if (stmts.length === 0) {
      saveMsg = { tone: "warning", text: $t("PlatformTuning.no_parameter_changes_detected") };
      setTimeout(() => { saveMsg = null; }, 3000);
      isSaving = false;
      return;
    }
    stmts.push("SELECT pg_reload_conf();");
    for (const stmt of stmts) {
      await runSql(stmt, "admin");
    }
    saveMsg = {
      tone: "info",
      text: `${$t("PlatformTuning.saved")} ${stmts.length - 1} ${$t("PlatformTuning.parameter_changes_and_reloaded_configuration")}`,
    };
    await fetchSettings();
    isSaving = false;
    setTimeout(() => { saveMsg = null; }, 5000);
  }

  function paramSummary(param: (typeof TUNING_PARAMS)[number]): string {
    const s = settings[param.name];
    const desc = $t(`PlatformTuning.param_${param.name}_desc`);
    if (!s) return desc;
    const val = settingInputValue(s);
    const unit = settingInputUnit(s, val);
    return `${desc} · ${$t("PlatformTuning.current")}: ${val}${unit ? ` ${unit}` : ""}`;
  }

  onMount(async () => {
    await resolveProjectRef();
    if (projectRef) await fetchSettings();
    else isLoading = false;
  });

  const groups = $derived([...new Set(TUNING_PARAMS.map((p) => p.groupKey))]);
</script>

<PagePattern
  kind="form"
  width="wide"
  title={$t("PlatformTuning.engine_tuning")}
  description={$t("PlatformTuning.adjust_core_postgresql_runtime_parameters")}
  state={isLoading ? "loading" : "ready"}
>
  {#snippet actions()}
    <Button variant="outline" size="sm" type="button" onclick={() => void fetchSettings()} disabled={isLoading}>
      <RefreshCw size={12} />
      {$t("PlatformTuning.refresh")}
    </Button>
    <Button type="button" size="sm" onclick={() => void saveAll()} disabled={isSaving || isLoading}>
      {#if isSaving}<Loader2 size={14} class="animate-spin" />{:else}<Save size={14} />{/if}
      {$t("PlatformTuning.save_changes")}
    </Button>
  {/snippet}

  {#if saveMsg}
    <FeedbackNotice tone={saveMsg.tone} message={saveMsg.text} />
  {/if}

  <FeedbackNotice
    tone="info"
    message={`${$t("PlatformTuning.after_editing_parameters_clicking_save_changes_will_execute")} ALTER SYSTEM SET ${$t("PlatformTuning.and_call")} pg_reload_conf(). ${$t("PlatformTuning.parameters_marked")} ${$t("PlatformTuning.restart_required")} ${$t("PlatformTuning.require_postgresql_restart_to_take")}`}
  />

  <ProForm submitter={false} onFinish={() => void saveAll()}>
    <div class="space-y-4">
      {#each groups as group (group)}
        <DataPanel>
          <ProFormGroup title={groupLabel(group)}>
            <div class="space-y-4">
              {#each TUNING_PARAMS.filter((p) => p.groupKey === group).map((param) => ({ param, s: settings[param.name] })) as { param, s } (param.name)}
                <div class="grid gap-2 border-b border-border/30 pb-3 last:border-b-0 last:pb-0 md:grid-cols-[1fr_240px] md:items-center">
                  <div class="space-y-1">
                    <div class="flex flex-wrap items-center gap-2">
                      <span class="font-mono text-xs font-semibold">{param.name}</span>
                      {#if s?.context === "postmaster"}
                        <StatusBadge status="danger" label={$t("PlatformTuning.restart_required_1")} />
                      {:else}
                        <StatusBadge status="success" label={$t("PlatformTuning.hot_reload")} />
                      {/if}
                      {#if s && editValues[param.name] !== settingInputValue(s)}
                        <StatusBadge status="warning" label={$t("PlatformTuning.modified")} />
                      {/if}
                    </div>
                    <p class="text-xs text-muted-foreground">{paramSummary(param)}</p>
                  </div>
                  <ProFormFieldShell
                    name={param.name}
                    label={settingInputUnit(s, editValues[param.name] || "")
                      ? `${$t(`PlatformTuning.param_${param.name}_label`)} (${settingInputUnit(s, editValues[param.name] || "")})`
                      : $t(`PlatformTuning.param_${param.name}_label`)}
                    value={editValues[param.name]}
                  >
                    {#snippet children({ controlId, disabled: fieldDisabled })}
                      <Input
                        id={controlId}
                        bind:value={editValues[param.name]}
                        disabled={fieldDisabled}
                        inputmode={usesPageUnits(s) ? "numeric" : "text"}
                        class="text-right font-mono text-xs"
                      />
                    {/snippet}
                  </ProFormFieldShell>
                </div>
              {/each}
            </div>
          </ProFormGroup>
        </DataPanel>
      {/each}
    </div>
  </ProForm>
</PagePattern>

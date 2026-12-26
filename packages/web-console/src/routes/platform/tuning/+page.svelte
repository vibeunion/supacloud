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
  import { locale, t } from "svelte-i18n";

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
    { name: "shared_buffers", labelZh: "共享缓冲区", labelEn: "Shared Buffers", groupZh: "内存", groupEn: "Memory", descZh: "PostgreSQL 用于缓存表数据的内存大小", descEn: "Memory used by PostgreSQL to cache table data" },
    { name: "work_mem", labelZh: "工作内存", labelEn: "Work Mem", groupZh: "内存", groupEn: "Memory", descZh: "排序和哈希操作的工作内存", descEn: "Working memory for sort and hash operations" },
    { name: "maintenance_work_mem", labelZh: "维护内存", labelEn: "Maintenance Work Mem", groupZh: "内存", groupEn: "Memory", descZh: "VACUUM、CREATE INDEX 等维护操作的内存", descEn: "Memory used for maintenance operations like VACUUM and CREATE INDEX" },
    { name: "effective_cache_size", labelZh: "有效缓存大小", labelEn: "Effective Cache Size", groupZh: "内存", groupEn: "Memory", descZh: "操作系统和 PostgreSQL 缓存的总估计大小", descEn: "Estimated total cache available to the OS and PostgreSQL" },
    { name: "max_connections", labelZh: "最大连接数", labelEn: "Max Connections", groupZh: "连接", groupEn: "Connections", descZh: "允许的最大并发连接数", descEn: "Maximum number of concurrent connections allowed" },
    { name: "max_parallel_workers_per_gather", labelZh: "并行查询工作进程", labelEn: "Parallel Workers Per Gather", groupZh: "执行", groupEn: "Execution", descZh: "每个查询可使用的最大并行工作进程数", descEn: "Maximum parallel worker processes a single query can use" },
    { name: "random_page_cost", labelZh: "随机页面代价", labelEn: "Random Page Cost", groupZh: "执行", groupEn: "Execution", descZh: "随机 I/O 的相对代价估计（SSD 建议 1.1）", descEn: "Relative cost of random I/O (1.1 recommended for SSDs)" },
    { name: "effective_io_concurrency", labelZh: "I/O 并发度", labelEn: "I/O Concurrency", groupZh: "执行", groupEn: "Execution", descZh: "磁盘 I/O 并发请求数（SSD 建议 200）", descEn: "Concurrent disk I/O requests (200 recommended for SSDs)" },
    { name: "wal_buffers", labelZh: "WAL 缓冲区", labelEn: "WAL Buffers", groupZh: "WAL", groupEn: "WAL", descZh: "WAL 日志使用的共享内存", descEn: "Shared memory used by WAL" },
    { name: "checkpoint_completion_target", labelZh: "检查点完成目标", labelEn: "Checkpoint Completion Target", groupZh: "WAL", groupEn: "WAL", descZh: "检查点写入在间隔中的目标比例", descEn: "Target proportion of the checkpoint write interval" },
    { name: "log_min_duration_statement", labelZh: "慢查询阈值 (ms)", labelEn: "Slow Query Threshold (ms)", groupZh: "日志", groupEn: "Logging", descZh: "超过此耗时的语句将被记录（-1 禁用）", descEn: "Statements slower than this are logged (-1 disables)" },
  ];

  let settings = $state<Record<string, PgSetting>>({});
  let editValues = $state<Record<string, string>>({});
  let isLoading = $state(true);
  let isSaving = $state(false);
  let saveMsg: { tone: "info" | "warning" | "danger"; text: string } | null = $state.raw(null);
  const isZh = $derived(($locale ?? "").toLowerCase().startsWith("zh"));

  function groupLabel(group: string) {
    const map: Record<string, string> = {
      "内存": "Memory",
      "连接": "Connections",
      "执行": "Execution",
      WAL: "WAL",
      "日志": "Logging",
    };
    return isZh ? group : map[group] || group;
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
    const desc = isZh ? param.descZh : param.descEn;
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

  const groups = $derived([...new Set(TUNING_PARAMS.map((p) => p.groupZh))]);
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
              {#each TUNING_PARAMS.filter((p) => p.groupZh === group).map((param) => ({ param, s: settings[param.name] })) as { param, s } (param.name)}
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
                      ? `${isZh ? param.labelZh : param.labelEn} (${settingInputUnit(s, editValues[param.name] || "")})`
                      : (isZh ? param.labelZh : param.labelEn)}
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

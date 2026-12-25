<script lang="ts">
  import * as Table from "@svadmin/ui/components/ui/table/index.js";
  import { apiClient } from "$lib/api";
  import { onMount } from "svelte";
  import { t } from "svelte-i18n";
  import {
    AlertTriangle,
    CheckCircle2,
    Cpu,
    HardDrive,
    History,
    Layers,
    Loader2,
    Package,
    Play,
    Puzzle,
    RefreshCw,
    RotateCcw,
    ShieldCheck,
    Terminal,
    Upload,
  } from "lucide-svelte";

  type RiskClass = "class-a" | "class-b" | "class-c";

  interface LinuxDistroCompatibilityReport {
    supported: boolean;
    distroId: string;
    distroFamily: string;
    versionId: string;
    prettyName: string;
    architecture: string;
    pageSizeBytes: number;
    requires64kPageCompatibleRuntime: boolean;
    selinuxMode: string;
    containerRuntime: string;
    systemdUnitStrategy: string;
    hostRepoIsolation: string;
    warnings: string[];
    blockers: string[];
  }

  interface InstalledComponentSnapshot {
    id: string;
    category: "core" | "addon";
    version: string | null;
    installed: boolean;
    enabled: boolean;
    status: "healthy" | "stopped" | "not_installed";
    upgradeClass: RiskClass;
    patchStamp: string | null;
    binaryOrUnit: string;
  }

  interface StagedBundleItem {
    bundleId: string;
    fileName: string;
    archiveSha256: string;
    archiveBytes: number;
    stagedAt: string;
    signatureVerified: boolean;
    artifactDigestsVerified: boolean;
    manifestSha256: string;
    manifest: {
      bundle_kind: "core" | "addon" | "patch";
      release_version: string;
      architecture: string;
      components: Array<{ id: string; version: string; upgrade_class: RiskClass }>;
    };
  }

  interface RetainedReleaseSummary {
    releaseId: string;
    version: string;
    installedAt: string;
    active: boolean;
    path: string;
  }

  interface OfflineTransactionStepEvent {
    timestamp: string;
    stage: string;
    status: "running" | "succeeded" | "failed" | "rolled_back";
    message: string;
  }

  interface OfflineTransactionStatus {
    transactionId: string;
    action: "apply_bundle" | "rollback_release";
    targetVersion: string;
    bundleId: string | null;
    riskClass: RiskClass;
    lifecycle: "running" | "succeeded" | "failed" | "rolled_back";
    backupDirectory: string | null;
    startedAt: string;
    updatedAt: string;
    events: OfflineTransactionStepEvent[];
  }

  interface OfflinePlatformOverview {
    currentVersion: string;
    activeReleaseId: string | null;
    hostAgentMode: string;
    hostCompatibility: LinuxDistroCompatibilityReport;
    diskAvailableBytes: number;
    coreComponents: InstalledComponentSnapshot[];
    optionalAddons: InstalledComponentSnapshot[];
    stagedBundles: StagedBundleItem[];
    retainedReleases: RetainedReleaseSummary[];
    recentTransactions: OfflineTransactionStatus[];
  }

  interface OfflineUpgradeComponentDiff {
    id: string;
    previousVersion: string | null;
    targetVersion: string;
    changeType: "install" | "upgrade" | "unchanged" | "patch";
    upgradeClass: RiskClass;
    requiresDbBackup: boolean;
  }

  interface OfflineUpgradePreflightReport {
    ready: boolean;
    signatureVerified: boolean;
    artifactDigestsVerified: boolean;
    manifestSha256: string;
    bundleId: string;
    bundleKind: string;
    targetReleaseVersion: string;
    highestRiskClass: RiskClass;
    requiresPreUpgradeBackup: boolean;
    requiredDiskBytes: number;
    availableDiskBytes: number;
    componentDiffs: OfflineUpgradeComponentDiff[];
    warnings: string[];
    blockers: string[];
  }

  const CHUNK_SIZE_BYTES = 4 * 1024 * 1024; // 4 MiB chunks for bastion/proxy resilience

  let overview: OfflinePlatformOverview | null = $state.raw(null);
  let isLoading = $state(true);
  let errorBanner: string | null = $state(null);
  let noticeBanner: string | null = $state(null);

  let isUploading = $state(false);
  let uploadProgressLabel = $state("");
  let uploadPercent = $state(0);

  let activePreflight: OfflineUpgradePreflightReport | null = $state.raw(null);
  let isEvaluatingPreflight = $state(false);
  let isApplying = $state(false);
  let activeTransaction: OfflineTransactionStatus | null = $state.raw(null);

  function formatBytes(bytes: number): string {
    if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
    const gib = bytes / 1024 / 1024 / 1024;
    if (gib >= 1) return `${gib.toFixed(2)} GiB`;
    const mib = bytes / 1024 / 1024;
    if (mib >= 1) return `${mib.toFixed(1)} MiB`;
    return `${Math.round(bytes / 1024)} KiB`;
  }

  function riskBadgeLabel(risk: RiskClass): string {
    if (risk === "class-c") return $t("PlatformPackages.risk_class_c");
    if (risk === "class-b") return $t("PlatformPackages.risk_class_b");
    return $t("PlatformPackages.risk_class_a");
  }

  function riskBadgeClass(risk: RiskClass): string {
    if (risk === "class-c") return "bg-red-500/15 text-red-600 border-red-500/30";
    if (risk === "class-b") return "bg-amber-500/15 text-amber-600 border-amber-500/30";
    return "bg-emerald-500/15 text-emerald-600 border-emerald-500/30";
  }

  function statusLabel(status: InstalledComponentSnapshot["status"]): string {
    if (status === "healthy") return $t("PlatformPackages.status_healthy");
    if (status === "stopped") return $t("PlatformPackages.status_stopped");
    return $t("PlatformPackages.status_not_installed");
  }

  async function sha256HexFromBuffer(buffer: ArrayBuffer): Promise<string> {
    const digest = await crypto.subtle.digest("SHA-256", buffer);
    return Array.from(new Uint8Array(digest))
      .map((b) => b.toString(16).padStart(2, "0"))
      .join("");
  }

  async function loadOverview() {
    isLoading = true;
    errorBanner = null;
    try {
      const res = await apiClient("/v1/system/offline-packages/overview");
      const data = (await res.json()) as OfflinePlatformOverview & { message?: string };
      if (!res.ok) {
        throw new Error(data.message || $t("PlatformPackages.load_failed"));
      }
      overview = data;
      if (data.recentTransactions.length > 0 && !activeTransaction) {
        activeTransaction = data.recentTransactions[0] ?? null;
      }
    } catch (err: unknown) {
      errorBanner = err instanceof Error ? err.message : String(err);
    } finally {
      isLoading = false;
    }
  }

  async function handleFileSelect(event: Event) {
    const input = event.currentTarget as HTMLInputElement;
    const file = input.files?.[0];
    if (!file) return;

    isUploading = true;
    errorBanner = null;
    noticeBanner = null;
    uploadPercent = 0;

    try {
      const totalBytes = file.size;
      const totalChunks = Math.max(1, Math.ceil(totalBytes / CHUNK_SIZE_BYTES));
      const fullBuffer = await file.arrayBuffer();
      const expectedSha256 = await sha256HexFromBuffer(fullBuffer);

      const initRes = await apiClient("/v1/system/offline-packages/uploads", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          file_name: file.name,
          total_bytes: totalBytes,
          total_chunks: totalChunks,
          expected_sha256: expectedSha256,
        }),
      });
      const session = (await initRes.json()) as { uploadId?: string; message?: string };
      if (!initRes.ok || !session.uploadId) {
        throw new Error(session.message || $t("PlatformPackages.upload_failed"));
      }

      for (let idx = 0; idx < totalChunks; idx += 1) {
        uploadProgressLabel = $t("PlatformPackages.uploading_progress", {
          values: { done: idx + 1, total: totalChunks },
        });
        const start = idx * CHUNK_SIZE_BYTES;
        const end = Math.min(totalBytes, start + CHUNK_SIZE_BYTES);
        const slice = fullBuffer.slice(start, end);

        const chunkRes = await apiClient(
          `/v1/system/offline-packages/uploads/${session.uploadId}/chunks/${idx}`,
          {
            method: "PUT",
            headers: { "Content-Type": "application/octet-stream" },
            body: slice,
          },
        );
        if (!chunkRes.ok) {
          const errJson = (await chunkRes.json().catch(() => ({}))) as { message?: string };
          throw new Error(errJson.message || $t("PlatformPackages.upload_failed"));
        }
        uploadPercent = Math.round(((idx + 1) / totalChunks) * 90);
      }

      uploadProgressLabel = $t("PlatformPackages.verifying_signature");
      const completeRes = await apiClient(
        `/v1/system/offline-packages/uploads/${session.uploadId}/complete`,
        { method: "POST" },
      );
      const staged = (await completeRes.json()) as { bundleId?: string; message?: string };
      if (!completeRes.ok || !staged.bundleId) {
        throw new Error(staged.message || $t("PlatformPackages.upload_failed"));
      }

      uploadPercent = 100;
      noticeBanner = `${$t("PlatformPackages.upload_verified")}: ${staged.bundleId}`;
      await loadOverview();
      await runPreflight(staged.bundleId);
    } catch (err: unknown) {
      errorBanner = err instanceof Error ? err.message : String(err);
    } finally {
      isUploading = false;
      uploadProgressLabel = "";
      input.value = "";
    }
  }

  async function runPreflight(bundleId: string) {
    isEvaluatingPreflight = true;
    errorBanner = null;
    try {
      const res = await apiClient(`/v1/system/offline-packages/bundles/${encodeURIComponent(bundleId)}/preflight`, {
        method: "POST",
      });
      const report = (await res.json()) as OfflineUpgradePreflightReport & { message?: string };
      if (!res.ok) {
        throw new Error(report.message || $t("PlatformPackages.load_failed"));
      }
      activePreflight = report;
    } catch (err: unknown) {
      errorBanner = err instanceof Error ? err.message : String(err);
    } finally {
      isEvaluatingPreflight = false;
    }
  }

  async function pollTransactionResilient(transactionId: string) {
    for (let attempt = 0; attempt < 15; attempt += 1) {
      try {
        const res = await apiClient(`/v1/system/offline-packages/transactions/${transactionId}`);
        if (res.ok) {
          const tx = (await res.json()) as OfflineTransactionStatus;
          activeTransaction = tx;
          if (tx.lifecycle !== "running") {
            return;
          }
        }
      } catch {
        // Control-plane API may briefly restart during self-upgrade; keep polling resiliently
      }
      await new Promise((resolve) => setTimeout(resolve, 1000));
    }
  }

  async function applyBundle(bundleId: string, dryRun: boolean) {
    isApplying = true;
    errorBanner = null;
    noticeBanner = null;
    try {
      const res = await apiClient(`/v1/system/offline-packages/bundles/${encodeURIComponent(bundleId)}/apply`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ dry_run: dryRun }),
      });
      const tx = (await res.json()) as OfflineTransactionStatus & { message?: string };
      if (!res.ok) {
        throw new Error(tx.message || "Apply failed");
      }
      activeTransaction = tx;
      if (tx.transactionId) {
        await pollTransactionResilient(tx.transactionId);
      }
      await loadOverview();
    } catch (err: unknown) {
      errorBanner = err instanceof Error ? err.message : String(err);
    } finally {
      isApplying = false;
    }
  }

  async function toggleAddon(addonId: string, enabled: boolean) {
    errorBanner = null;
    try {
      const res = await apiClient(`/v1/system/offline-packages/addons/${encodeURIComponent(addonId)}/toggle`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ enabled }),
      });
      if (!res.ok) {
        const payload = (await res.json().catch(() => ({}))) as { message?: string };
        throw new Error(payload.message || "Addon toggle failed");
      }
      await loadOverview();
    } catch (err: unknown) {
      errorBanner = err instanceof Error ? err.message : String(err);
    }
  }

  async function rollbackToRelease(releaseId: string) {
    if (!confirm($t("PlatformPackages.rollback_confirm", { values: { releaseId } }))) return;
    isApplying = true;
    errorBanner = null;
    try {
      const res = await apiClient("/v1/system/offline-packages/rollback", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ target_release_id: releaseId }),
      });
      const tx = (await res.json()) as OfflineTransactionStatus & { message?: string };
      if (!res.ok) {
        throw new Error(tx.message || "Rollback failed");
      }
      activeTransaction = tx;
      await loadOverview();
    } catch (err: unknown) {
      errorBanner = err instanceof Error ? err.message : String(err);
    } finally {
      isApplying = false;
    }
  }

  onMount(() => {
    void loadOverview();
  });
</script>

<div class="space-y-5 pb-24">
  <div class="flex flex-wrap items-center justify-between gap-3">
    <div>
      <h2 class="text-xl font-bold flex items-center gap-2">
        <Package size={20} class="text-primary" />
        {$t("PlatformPackages.title")}
      </h2>
      <p class="text-xs text-muted-foreground mt-1">{$t("PlatformPackages.subtitle")}</p>
    </div>
    <button
      type="button"
      onclick={loadOverview}
      disabled={isLoading}
      class="flex items-center gap-2 rounded-md bg-primary px-3 py-1.5 text-xs font-semibold text-white hover:bg-primary/90 transition-colors disabled:opacity-50"
    >
      {#if isLoading}<Loader2 size={13} class="animate-spin" />{:else}<RefreshCw size={13} />{/if}
      {$t("PlatformPackages.refresh")}
    </button>
  </div>

  {#if errorBanner}
    <div class="rounded-lg border border-red-500/30 bg-red-500/10 px-4 py-3 text-xs text-red-600 flex items-center gap-2">
      <AlertTriangle size={15} class="shrink-0" />
      <span>{errorBanner}</span>
    </div>
  {/if}

  {#if noticeBanner}
    <div class="rounded-lg border border-emerald-500/30 bg-emerald-500/10 px-4 py-3 text-xs text-emerald-600 flex items-center gap-2">
      <CheckCircle2 size={15} class="shrink-0" />
      <span>{noticeBanner}</span>
    </div>
  {/if}

  {#if isLoading && !overview}
    <div class="rounded-xl border bg-card p-8 text-center text-xs text-muted-foreground">
      {$t("PlatformPackages.loading")}
    </div>
  {:else if overview}
    <!-- 1. Host Linux & Domestic OS Compatibility Baseline -->
    <div class="rounded-xl border bg-card overflow-hidden">
      <div class="border-b px-5 py-3 bg-muted/20 flex items-center justify-between">
        <h3 class="text-sm font-semibold flex items-center gap-2">
          <Cpu size={16} />
          {$t("PlatformPackages.host_compatibility_title")}
        </h3>
        <span
          class="rounded-full px-2.5 py-0.5 text-[11px] font-bold {overview.hostCompatibility.supported
            ? 'bg-emerald-500/15 text-emerald-600'
            : 'bg-red-500/15 text-red-600'}"
        >
          {overview.hostCompatibility.supported
            ? $t("PlatformPackages.host_supported")
            : $t("PlatformPackages.host_blocked")}
        </span>
      </div>
      <div class="p-4 grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-5">
        <div class="rounded-lg border p-3">
          <div class="text-[10px] font-bold uppercase text-muted-foreground">{$t("PlatformPackages.host_os")}</div>
          <div class="mt-1 text-xs font-bold">{overview.hostCompatibility.prettyName}</div>
          <div class="text-[11px] text-muted-foreground font-mono">{overview.hostCompatibility.distroFamily}</div>
        </div>
        <div class="rounded-lg border p-3">
          <div class="text-[10px] font-bold uppercase text-muted-foreground">{$t("PlatformPackages.host_arch_page")}</div>
          <div class="mt-1 text-xs font-bold font-mono">
            {overview.hostCompatibility.architecture} · {Math.round(overview.hostCompatibility.pageSizeBytes / 1024)}KB Page
          </div>
          <div class="text-[11px] text-muted-foreground">v{overview.currentVersion}</div>
        </div>
        <div class="rounded-lg border p-3">
          <div class="text-[10px] font-bold uppercase text-muted-foreground">{$t("PlatformPackages.host_runtime")}</div>
          <div class="mt-1 text-xs font-bold font-mono">{overview.hostCompatibility.containerRuntime}</div>
          <div class="text-[11px] text-muted-foreground">{overview.hostCompatibility.systemdUnitStrategy}</div>
        </div>
        <div class="rounded-lg border p-3">
          <div class="text-[10px] font-bold uppercase text-muted-foreground">{$t("PlatformPackages.host_selinux_isolation")}</div>
          <div class="mt-1 text-xs font-bold font-mono">SELinux: {overview.hostCompatibility.selinuxMode}</div>
          <div class="text-[11px] text-emerald-600 font-medium">{$t("PlatformPackages.zero_repo_mutation")}</div>
        </div>
        <div class="rounded-lg border p-3">
          <div class="text-[10px] font-bold uppercase text-muted-foreground">{$t("PlatformPackages.host_free_disk")}</div>
          <div class="mt-1 text-xs font-bold font-mono flex items-center gap-1.5">
            <HardDrive size={13} class="text-primary" />
            {formatBytes(overview.diskAvailableBytes)}
          </div>
          <div class="text-[11px] text-muted-foreground font-mono">{overview.hostAgentMode}</div>
        </div>
      </div>
    </div>

    <!-- 2. Chunked Resumable Offline Bundle Uploader & Staged Bundles -->
    <div class="rounded-xl border bg-card overflow-hidden">
      <div class="border-b px-5 py-3 bg-muted/20 flex flex-wrap items-center justify-between gap-2">
        <div>
          <h3 class="text-sm font-semibold flex items-center gap-2">
            <Upload size={16} />
            {$t("PlatformPackages.upload_title")}
          </h3>
          <p class="text-[11px] text-muted-foreground mt-0.5">{$t("PlatformPackages.upload_subtitle")}</p>
        </div>
        <label class="cursor-pointer inline-flex items-center gap-2 rounded-md bg-primary px-3.5 py-2 text-xs font-semibold text-white hover:bg-primary/90 transition-colors">
          {#if isUploading}<Loader2 size={14} class="animate-spin" />{:else}<Upload size={14} />{/if}
          <span>{$t("PlatformPackages.select_bundle")}</span>
          <input
            type="file"
            accept=".xz,.zst,.gz,.tar.xz,.tar.zst,.tar.gz"
            class="hidden"
            disabled={isUploading}
            onchange={handleFileSelect}
          />
        </label>
      </div>

      {#if isUploading}
        <div class="px-5 py-3 border-b bg-primary/5">
          <div class="flex items-center justify-between text-xs font-medium mb-1.5">
            <span>{uploadProgressLabel}</span>
            <span class="font-mono">{uploadPercent}%</span>
          </div>
          <div class="h-2 w-full rounded-full bg-muted overflow-hidden">
            <div class="h-full bg-primary transition-all" style="width: {uploadPercent}%"></div>
          </div>
        </div>
      {/if}

      <div class="p-4 space-y-3">
        <div class="text-xs font-semibold text-muted-foreground">{$t("PlatformPackages.staged_bundles_title")}</div>
        {#if overview.stagedBundles.length === 0}
          <div class="rounded-lg border border-dashed p-5 text-center text-xs text-muted-foreground">
            {$t("PlatformPackages.no_staged_bundles")}
          </div>
        {:else}
          <div class="space-y-2">
            {#each overview.stagedBundles as bundle (bundle.bundleId)}
              <div class="rounded-lg border p-3.5 flex flex-wrap items-center justify-between gap-3">
                <div class="space-y-1">
                  <div class="flex items-center gap-2">
                    <span class="text-xs font-bold font-mono">{bundle.bundleId}</span>
                    <span class="rounded bg-primary/10 px-2 py-0.5 text-[10px] font-bold uppercase text-primary">
                      {bundle.manifest.bundle_kind}
                    </span>
                    {#if bundle.signatureVerified}
                      <span class="inline-flex items-center gap-1 rounded bg-emerald-500/10 px-2 py-0.5 text-[10px] font-semibold text-emerald-600">
                        <ShieldCheck size={11} /> Ed25519 + SHA-256
                      </span>
                    {/if}
                  </div>
                  <div class="text-[11px] text-muted-foreground font-mono">
                    v{bundle.manifest.release_version} · {bundle.manifest.architecture} · {formatBytes(bundle.archiveBytes)} · sha256:{bundle.archiveSha256.slice(0, 16)}…
                  </div>
                </div>
                <div class="flex items-center gap-2">
                  <button
                    type="button"
                    onclick={() => runPreflight(bundle.bundleId)}
                    disabled={isEvaluatingPreflight || isApplying}
                    class="rounded-md border px-3 py-1.5 text-xs font-semibold hover:bg-muted transition-colors disabled:opacity-50"
                  >
                    {$t("PlatformPackages.run_preflight")}
                  </button>
                  <button
                    type="button"
                    onclick={() => applyBundle(bundle.bundleId, true)}
                    disabled={isApplying}
                    class="rounded-md border px-3 py-1.5 text-xs font-semibold hover:bg-muted transition-colors disabled:opacity-50"
                  >
                    {$t("PlatformPackages.dry_run")}
                  </button>
                  <button
                    type="button"
                    onclick={() => applyBundle(bundle.bundleId, false)}
                    disabled={isApplying}
                    class="inline-flex items-center gap-1.5 rounded-md bg-primary px-3 py-1.5 text-xs font-semibold text-white hover:bg-primary/90 transition-colors disabled:opacity-50"
                  >
                    {#if isApplying}<Loader2 size={12} class="animate-spin" />{:else}<Play size={12} />{/if}
                    {$t("PlatformPackages.apply_upgrade")}
                  </button>
                </div>
              </div>
            {/each}
          </div>
        {/if}
      </div>
    </div>

    <!-- 3. Visual Preflight & Class A/B/C Component Diff -->
    {#if activePreflight}
      <div class="rounded-xl border bg-card overflow-hidden">
        <div class="border-b px-5 py-3 bg-muted/20 flex flex-wrap items-center justify-between gap-2">
          <h3 class="text-sm font-semibold flex items-center gap-2">
            <ShieldCheck size={16} />
            {$t("PlatformPackages.preflight_report_title")} — <span class="font-mono">{activePreflight.bundleId}</span>
          </h3>
          <div class="flex items-center gap-2">
            <span class="rounded-full border px-2.5 py-0.5 text-[11px] font-bold {riskBadgeClass(activePreflight.highestRiskClass)}">
              {riskBadgeLabel(activePreflight.highestRiskClass)}
            </span>
            <span class="rounded-full px-2.5 py-0.5 text-[11px] font-bold {activePreflight.ready ? 'bg-emerald-500/15 text-emerald-600' : 'bg-red-500/15 text-red-600'}">
              {activePreflight.ready ? $t("PlatformPackages.preflight_ready") : $t("PlatformPackages.preflight_blocked")}
            </span>
          </div>
        </div>
        <div class="p-4 space-y-3">
          {#if activePreflight.blockers.length > 0}
            <div class="rounded-lg border border-red-500/30 bg-red-500/10 p-3 text-xs text-red-600 space-y-1">
              {#each activePreflight.blockers as blocker (blocker)}
                <div>• {blocker}</div>
              {/each}
            </div>
          {/if}
          {#if activePreflight.warnings.length > 0}
            <div class="rounded-lg border border-amber-500/30 bg-amber-500/10 p-3 text-xs text-amber-700 space-y-1">
              {#each activePreflight.warnings as warning (warning)}
                <div>• {warning}</div>
              {/each}
            </div>
          {/if}
          <div class="overflow-x-auto">
            <Table.Root class="w-full text-left text-xs">
              <Table.Header class="border-b bg-muted/30">
                <Table.Row>
                  <Table.Head class="px-3 py-2 font-semibold">Component</Table.Head>
                  <Table.Head class="px-3 py-2 font-semibold">Installed</Table.Head>
                  <Table.Head class="px-3 py-2 font-semibold">Target</Table.Head>
                  <Table.Head class="px-3 py-2 font-semibold">Action</Table.Head>
                  <Table.Head class="px-3 py-2 font-semibold">Risk Class</Table.Head>
                </Table.Row>
              </Table.Header>
              <Table.Body class="divide-y font-mono">
                {#each activePreflight.componentDiffs as diff (diff.id)}
                  <Table.Row>
                    <Table.Cell class="px-3 py-2 font-bold">{diff.id}</Table.Cell>
                    <Table.Cell class="px-3 py-2 text-muted-foreground">{diff.previousVersion ?? "—"}</Table.Cell>
                    <Table.Cell class="px-3 py-2">{diff.targetVersion}</Table.Cell>
                    <Table.Cell class="px-3 py-2 uppercase">{diff.changeType}</Table.Cell>
                    <Table.Cell class="px-3 py-2">
                      <span class="rounded border px-1.5 py-0.5 text-[10px] font-sans font-semibold {riskBadgeClass(diff.upgradeClass)}">
                        {diff.upgradeClass.toUpperCase()}
                      </span>
                    </Table.Cell>
                  </Table.Row>
                {/each}
              </Table.Body>
            </Table.Root>
          </div>
        </div>
      </div>
    {/if}

    <!-- 4. Core 12 Components & Optional Add-ons Panorama -->
    <div class="grid grid-cols-1 lg:grid-cols-2 gap-4">
      <div class="rounded-xl border bg-card overflow-hidden">
        <div class="border-b px-5 py-3 bg-muted/20">
          <h3 class="text-sm font-semibold flex items-center gap-2">
            <Layers size={16} />
            {$t("PlatformPackages.core_components_title")}
          </h3>
        </div>
        <div class="p-4 grid grid-cols-1 sm:grid-cols-2 gap-2.5">
          {#each overview.coreComponents as comp (comp.id)}
            <div class="rounded-lg border p-3 flex items-center justify-between gap-2">
              <div class="min-w-0">
                <div class="text-xs font-bold font-mono truncate">{comp.id}</div>
                <div class="text-[11px] text-muted-foreground font-mono truncate">
                  {comp.version ?? "—"} · {comp.upgradeClass.toUpperCase()}
                </div>
              </div>
              <span class="shrink-0 rounded px-2 py-0.5 text-[10px] font-bold {comp.status === 'healthy' ? 'bg-emerald-500/15 text-emerald-600' : 'bg-muted text-muted-foreground'}">
                {statusLabel(comp.status)}
              </span>
            </div>
          {/each}
        </div>
      </div>

      <div class="rounded-xl border bg-card overflow-hidden">
        <div class="border-b px-5 py-3 bg-muted/20">
          <h3 class="text-sm font-semibold flex items-center gap-2">
            <Puzzle size={16} />
            {$t("PlatformPackages.optional_addons_title")}
          </h3>
        </div>
        <div class="p-4 space-y-2.5">
          {#each overview.optionalAddons as addon (addon.id)}
            <div class="rounded-lg border p-3 flex items-center justify-between gap-3">
              <div class="min-w-0">
                <div class="text-xs font-bold font-mono truncate">{addon.id}</div>
                <div class="text-[11px] text-muted-foreground font-mono truncate">
                  {addon.binaryOrUnit} · {statusLabel(addon.status)}
                </div>
              </div>
              <button
                type="button"
                onclick={() => toggleAddon(addon.id, !addon.enabled)}
                class="shrink-0 rounded-md border px-3 py-1 text-xs font-semibold transition-colors {addon.enabled
                  ? 'border-red-500/30 text-red-600 hover:bg-red-500/10'
                  : 'border-primary/30 text-primary hover:bg-primary/10'}"
              >
                {addon.enabled ? $t("PlatformPackages.addon_disable") : $t("PlatformPackages.addon_enable")}
              </button>
            </div>
          {/each}
        </div>
      </div>
    </div>

    <!-- 5. Retained Atomic Releases & Transaction Ledger -->
    <div class="grid grid-cols-1 lg:grid-cols-2 gap-4">
      <div class="rounded-xl border bg-card overflow-hidden">
        <div class="border-b px-5 py-3 bg-muted/20">
          <h3 class="text-sm font-semibold flex items-center gap-2">
            <RotateCcw size={16} />
            {$t("PlatformPackages.releases_rollback_title")}
          </h3>
        </div>
        <div class="p-4">
          {#if overview.retainedReleases.length === 0}
            <div class="text-xs text-muted-foreground py-4 text-center">{$t("PlatformPackages.no_retained_releases")}</div>
          {:else}
            <div class="space-y-2">
              {#each overview.retainedReleases as rel (rel.releaseId)}
                <div class="rounded-lg border p-3 flex items-center justify-between gap-2">
                  <div>
                    <div class="flex items-center gap-2">
                      <span class="text-xs font-bold font-mono">{rel.releaseId}</span>
                      {#if rel.active}
                        <span class="rounded bg-emerald-500/15 px-2 py-0.5 text-[10px] font-bold text-emerald-600">
                          {$t("PlatformPackages.active_release")}
                        </span>
                      {/if}
                    </div>
                    <div class="text-[11px] text-muted-foreground font-mono mt-0.5">{rel.path}</div>
                  </div>
                  {#if !rel.active}
                    <button
                      type="button"
                      onclick={() => rollbackToRelease(rel.releaseId)}
                      disabled={isApplying}
                      class="rounded-md border border-amber-500/40 bg-amber-500/10 px-3 py-1.5 text-xs font-semibold text-amber-700 hover:bg-amber-500/20 transition-colors disabled:opacity-50"
                    >
                      {$t("PlatformPackages.rollback_here")}
                    </button>
                  {/if}
                </div>
              {/each}
            </div>
          {/if}
        </div>
      </div>

      <div class="rounded-xl border bg-card overflow-hidden">
        <div class="border-b px-5 py-3 bg-muted/20">
          <h3 class="text-sm font-semibold flex items-center gap-2">
            <History size={16} />
            {$t("PlatformPackages.transactions_title")}
          </h3>
        </div>
        <div class="p-4">
          {#if overview.recentTransactions.length === 0}
            <div class="text-xs text-muted-foreground py-4 text-center">{$t("PlatformPackages.no_transactions")}</div>
          {:else}
            <div class="space-y-2 max-h-64 overflow-y-auto">
              {#each overview.recentTransactions as tx (tx.transactionId)}
                <div class="rounded-lg border p-3 space-y-1.5">
                  <div class="flex items-center justify-between">
                    <span class="text-xs font-bold font-mono">{tx.action} → v{tx.targetVersion}</span>
                    <span class="rounded px-2 py-0.5 text-[10px] font-bold uppercase {tx.lifecycle === 'succeeded' || tx.lifecycle === 'rolled_back' ? 'bg-emerald-500/15 text-emerald-600' : tx.lifecycle === 'failed' ? 'bg-red-500/15 text-red-600' : 'bg-amber-500/15 text-amber-600'}">
                      {tx.lifecycle}
                    </span>
                  </div>
                  {#each tx.events as ev (`${ev.timestamp}-${ev.stage}`)}
                    <div class="text-[11px] text-muted-foreground font-mono">
                      [{ev.stage}] {ev.message}
                    </div>
                  {/each}
                </div>
              {/each}
            </div>
          {/if}
        </div>
      </div>
    </div>

    <div class="rounded-lg border bg-primary/5 border-primary/20 p-3.5 flex items-start gap-2.5">
      <Terminal size={15} class="text-primary mt-0.5 shrink-0" />
      <div class="text-xs">
        <b>{$t("PlatformPackages.cli_hint_title")}：</b>
        <span class="text-muted-foreground">{$t("PlatformPackages.cli_hint_desc")}</span>
      </div>
    </div>
  {/if}
</div>

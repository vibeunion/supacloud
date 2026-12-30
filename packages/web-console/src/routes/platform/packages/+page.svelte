<script lang="ts">
  import { apiClient } from "$lib/api";
  import { onMount } from "svelte";
  import { t } from "svelte-i18n";
  import {
    AlertTriangle,
    CheckCircle2,
    Cpu,
    HardDrive,
    Loader2,
    Package,
    Play,
    RefreshCw,
    ShieldCheck,
    Upload,
  } from "lucide-svelte";
  import PlatformPackagesCatalogPanels from "./PlatformPackagesCatalogPanels.svelte";
  import {
    formatPackageBytes,
    sha256HexFromBuffer,
    type OfflinePlatformOverview,
    type OfflineTransactionStatus,
    type OfflineUpgradePreflightReport,
  } from "./platform-packages-types";

  const CHUNK_SIZE_BYTES = 4 * 1024 * 1024;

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
      <h2 class="flex items-center gap-2 text-xl font-bold">
        <Package size={20} class="text-primary" />
        {$t("PlatformPackages.title")}
      </h2>
      <p class="mt-1 text-xs text-muted-foreground">{$t("PlatformPackages.subtitle")}</p>
    </div>
    <button
      type="button"
      onclick={loadOverview}
      disabled={isLoading}
      class="flex items-center gap-2 rounded-md bg-primary px-3 py-1.5 text-xs font-semibold text-white transition-colors hover:bg-primary/90 disabled:opacity-50"
    >
      {#if isLoading}<Loader2 size={13} class="animate-spin" />{:else}<RefreshCw size={13} />{/if}
      {$t("PlatformPackages.refresh")}
    </button>
  </div>

  {#if errorBanner}
    <div class="flex items-center gap-2 rounded-lg border border-red-500/30 bg-red-500/10 px-4 py-3 text-xs text-red-600">
      <AlertTriangle size={15} class="shrink-0" />
      <span>{errorBanner}</span>
    </div>
  {/if}

  {#if noticeBanner}
    <div class="flex items-center gap-2 rounded-lg border border-emerald-500/30 bg-emerald-500/10 px-4 py-3 text-xs text-emerald-600">
      <CheckCircle2 size={15} class="shrink-0" />
      <span>{noticeBanner}</span>
    </div>
  {/if}

  {#if isLoading && !overview}
    <div class="rounded-xl border bg-card p-8 text-center text-xs text-muted-foreground">
      {$t("PlatformPackages.loading")}
    </div>
  {:else if overview}
    <div class="overflow-hidden rounded-xl border bg-card">
      <div class="flex items-center justify-between border-b bg-muted/20 px-5 py-3">
        <h3 class="flex items-center gap-2 text-sm font-semibold">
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
      <div class="grid grid-cols-1 gap-3 p-4 sm:grid-cols-2 lg:grid-cols-5">
        <div class="rounded-lg border p-3">
          <div class="text-[10px] font-bold uppercase text-muted-foreground">{$t("PlatformPackages.host_os")}</div>
          <div class="mt-1 text-xs font-bold">{overview.hostCompatibility.prettyName}</div>
          <div class="font-mono text-[11px] text-muted-foreground">{overview.hostCompatibility.distroFamily}</div>
        </div>
        <div class="rounded-lg border p-3">
          <div class="text-[10px] font-bold uppercase text-muted-foreground">{$t("PlatformPackages.host_arch_page")}</div>
          <div class="mt-1 font-mono text-xs font-bold">
            {overview.hostCompatibility.architecture} · {Math.round(overview.hostCompatibility.pageSizeBytes / 1024)}KB Page
          </div>
          <div class="text-[11px] text-muted-foreground">v{overview.currentVersion}</div>
        </div>
        <div class="rounded-lg border p-3">
          <div class="text-[10px] font-bold uppercase text-muted-foreground">{$t("PlatformPackages.host_runtime")}</div>
          <div class="mt-1 font-mono text-xs font-bold">{overview.hostCompatibility.containerRuntime}</div>
          <div class="text-[11px] text-muted-foreground">{overview.hostCompatibility.systemdUnitStrategy}</div>
        </div>
        <div class="rounded-lg border p-3">
          <div class="text-[10px] font-bold uppercase text-muted-foreground">{$t("PlatformPackages.host_selinux_isolation")}</div>
          <div class="mt-1 font-mono text-xs font-bold">SELinux: {overview.hostCompatibility.selinuxMode}</div>
          <div class="text-[11px] font-medium text-emerald-600">{$t("PlatformPackages.zero_repo_mutation")}</div>
        </div>
        <div class="rounded-lg border p-3">
          <div class="text-[10px] font-bold uppercase text-muted-foreground">{$t("PlatformPackages.host_free_disk")}</div>
          <div class="mt-1 flex items-center gap-1.5 font-mono text-xs font-bold">
            <HardDrive size={13} class="text-primary" />
            {formatPackageBytes(overview.diskAvailableBytes)}
          </div>
          <div class="font-mono text-[11px] text-muted-foreground">{overview.hostAgentMode}</div>
        </div>
      </div>
    </div>

    <div class="overflow-hidden rounded-xl border bg-card">
      <div class="flex flex-wrap items-center justify-between gap-2 border-b bg-muted/20 px-5 py-3">
        <div>
          <h3 class="flex items-center gap-2 text-sm font-semibold">
            <Upload size={16} />
            {$t("PlatformPackages.upload_title")}
          </h3>
          <p class="mt-0.5 text-[11px] text-muted-foreground">{$t("PlatformPackages.upload_subtitle")}</p>
        </div>
        <label class="inline-flex cursor-pointer items-center gap-2 rounded-md bg-primary px-3.5 py-2 text-xs font-semibold text-white transition-colors hover:bg-primary/90">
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
        <div class="border-b bg-primary/5 px-5 py-3">
          <div class="mb-1.5 flex items-center justify-between text-xs font-medium">
            <span>{uploadProgressLabel}</span>
            <span class="font-mono">{uploadPercent}%</span>
          </div>
          <div class="h-2 w-full overflow-hidden rounded-full bg-muted">
            <div class="h-full bg-primary transition-all" style="width: {uploadPercent}%"></div>
          </div>
        </div>
      {/if}

      <div class="space-y-3 p-4">
        <div class="text-xs font-semibold text-muted-foreground">{$t("PlatformPackages.staged_bundles_title")}</div>
        {#if overview.stagedBundles.length === 0}
          <div class="rounded-lg border border-dashed p-5 text-center text-xs text-muted-foreground">
            {$t("PlatformPackages.no_staged_bundles")}
          </div>
        {:else}
          <div class="space-y-2">
            {#each overview.stagedBundles as bundle (bundle.bundleId)}
              <div class="flex flex-wrap items-center justify-between gap-3 rounded-lg border p-3.5">
                <div class="space-y-1">
                  <div class="flex items-center gap-2">
                    <span class="font-mono text-xs font-bold">{bundle.bundleId}</span>
                    <span class="rounded bg-primary/10 px-2 py-0.5 text-[10px] font-bold uppercase text-primary">
                      {bundle.manifest.bundle_kind}
                    </span>
                    {#if bundle.signatureVerified}
                      <span class="inline-flex items-center gap-1 rounded bg-emerald-500/10 px-2 py-0.5 text-[10px] font-semibold text-emerald-600">
                        <ShieldCheck size={11} /> Ed25519 + SHA-256
                      </span>
                    {/if}
                  </div>
                  <div class="font-mono text-[11px] text-muted-foreground">
                    v{bundle.manifest.release_version} · {bundle.manifest.architecture} · {formatPackageBytes(bundle.archiveBytes)} · sha256:{bundle.archiveSha256.slice(0, 16)}…
                  </div>
                </div>
                <div class="flex items-center gap-2">
                  <button
                    type="button"
                    onclick={() => runPreflight(bundle.bundleId)}
                    disabled={isEvaluatingPreflight || isApplying}
                    class="rounded-md border px-3 py-1.5 text-xs font-semibold transition-colors hover:bg-muted disabled:opacity-50"
                  >
                    {$t("PlatformPackages.run_preflight")}
                  </button>
                  <button
                    type="button"
                    onclick={() => applyBundle(bundle.bundleId, true)}
                    disabled={isApplying}
                    class="rounded-md border px-3 py-1.5 text-xs font-semibold transition-colors hover:bg-muted disabled:opacity-50"
                  >
                    {$t("PlatformPackages.dry_run")}
                  </button>
                  <button
                    type="button"
                    onclick={() => applyBundle(bundle.bundleId, false)}
                    disabled={isApplying}
                    class="inline-flex items-center gap-1.5 rounded-md bg-primary px-3 py-1.5 text-xs font-semibold text-white transition-colors hover:bg-primary/90 disabled:opacity-50"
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

    <PlatformPackagesCatalogPanels
      {overview}
      {activePreflight}
      {isApplying}
      onToggleAddon={(addonId, enabled) => void toggleAddon(addonId, enabled)}
      onRollbackToRelease={(releaseId) => void rollbackToRelease(releaseId)}
    />
  {/if}
</div>

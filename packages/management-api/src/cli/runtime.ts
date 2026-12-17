import * as p from "@clack/prompts";
import { config } from "../config";
import type {
    ReconcilableRuntimeComponent,
    TenantRuntimeReconcileReport,
} from "../services/tenant-runtime-reconcile";

const API_URL = config.supacloudApiUrl;
const RECONCILE_REF_PATTERN = /^[a-z0-9-]{1,64}$/;
const ALLOWED_COMPONENTS = ["postrust", "gotrue", "dataplane"] as const;

export interface ParsedRuntimeReconcileCliArgs {
    refs?: string[];
    components?: ReconcilableRuntimeComponent[];
    dry_run: boolean;
    force: boolean;
    canary_count?: number;
    concurrency?: number;
    soak_ms?: number;
    max_failures?: number;
    json: boolean;
}

function parseBoundedIntFlag(
    flagName: string,
    raw: string | undefined,
    min: number,
    max: number,
): number {
    if (raw === undefined || !/^\d+$/.test(raw)) {
        throw new Error(`Flag '${flagName}' requires an integer between ${min} and ${max}`);
    }
    const parsed = Number(raw);
    if (!Number.isSafeInteger(parsed) || parsed < min || parsed > max) {
        throw new Error(`Flag '${flagName}' must be between ${min} and ${max}`);
    }
    return parsed;
}

export function parseRuntimeReconcileCliArgs(
    args: readonly string[],
): ParsedRuntimeReconcileCliArgs {
    const refs = new Set<string>();
    const components = new Set<ReconcilableRuntimeComponent>();
    let dryRun = false;
    let force = false;
    let canaryCount: number | undefined;
    let concurrency: number | undefined;
    let soakMs: number | undefined;
    let maxFailures: number | undefined;
    let json = false;

    for (let index = 0; index < args.length; index += 1) {
        const arg = args[index];
        if (arg === undefined) break;

        if (arg === "--dry-run") {
            dryRun = true;
            continue;
        }
        if (arg === "--force") {
            force = true;
            continue;
        }
        if (arg === "--json") {
            json = true;
            continue;
        }
        if (arg === "--ref" || arg === "--refs") {
            const rawValue = args[index + 1];
            if (!rawValue || rawValue.startsWith("-")) {
                throw new Error(`Flag '${arg}' requires a project ref value`);
            }
            index += 1;
            for (const candidate of rawValue.split(",")) {
                const trimmed = candidate.trim();
                if (!trimmed) continue;
                if (!RECONCILE_REF_PATTERN.test(trimmed)) {
                    throw new Error(`Invalid project ref '${trimmed}'`);
                }
                refs.add(trimmed);
            }
            continue;
        }
        if (arg === "--component" || arg === "--components") {
            const rawValue = args[index + 1];
            if (!rawValue || rawValue.startsWith("-")) {
                throw new Error(`Flag '${arg}' requires one or more of: ${ALLOWED_COMPONENTS.join(", ")}`);
            }
            index += 1;
            for (const candidate of rawValue.split(",")) {
                const normalized = candidate.trim().toLowerCase();
                if (!normalized) continue;
                const mapped = normalized === "rest"
                    ? "postrust"
                    : normalized === "auth"
                        ? "gotrue"
                        : normalized;
                if (!(ALLOWED_COMPONENTS as readonly string[]).includes(mapped)) {
                    throw new Error(
                        `Unsupported component '${candidate}'. Expected: ${ALLOWED_COMPONENTS.join(", ")}`,
                    );
                }
                components.add(mapped as ReconcilableRuntimeComponent);
            }
            continue;
        }
        if (arg === "--canary" || arg === "--canary-count") {
            canaryCount = parseBoundedIntFlag(arg, args[index + 1], 0, 50);
            index += 1;
            continue;
        }
        if (arg === "--concurrency") {
            concurrency = parseBoundedIntFlag(arg, args[index + 1], 1, 4);
            index += 1;
            continue;
        }
        if (arg === "--soak-ms") {
            soakMs = parseBoundedIntFlag(arg, args[index + 1], 0, 30_000);
            index += 1;
            continue;
        }
        if (arg === "--max-failures") {
            maxFailures = parseBoundedIntFlag(arg, args[index + 1], 1, 50);
            index += 1;
            continue;
        }
        throw new Error(`Unknown argument '${arg}' for 'supacloud runtime reconcile'`);
    }

    return {
        ...(refs.size > 0 ? { refs: [...refs] } : {}),
        ...(components.size > 0 ? { components: [...components] } : {}),
        dry_run: dryRun,
        force,
        ...(canaryCount !== undefined ? { canary_count: canaryCount } : {}),
        ...(concurrency !== undefined ? { concurrency } : {}),
        ...(soak_ms_value(soakMs)),
        ...(maxFailures !== undefined ? { max_failures: maxFailures } : {}),
        json,
    };
}

function soak_ms_value(soakMs: number | undefined): { soak_ms?: number } {
    return soakMs !== undefined ? { soak_ms: soakMs } : {};
}

async function getMasterToken(): Promise<string> {
    if (config.masterToken && config.masterToken !== "dev-master-token") {
        return config.masterToken;
    }
    console.error("Error: MASTER_TOKEN environment variable is required");
    console.error("Set it with: export MASTER_TOKEN=your-token");
    process.exit(1);
}

export async function handleRuntimeReconcile(args: string[]) {
    if (args.includes("--help") || args.includes("-h")) {
        printRuntimeHelp();
        return;
    }

    let parsed: ParsedRuntimeReconcileCliArgs;
    try {
        parsed = parseRuntimeReconcileCliArgs(args);
    } catch (error: unknown) {
        console.error(`Error: ${error instanceof Error ? error.message : String(error)}`);
        process.exit(1);
    }

    const token = await getMasterToken();
    const requestBody = {
        ...(parsed.refs ? { refs: parsed.refs } : {}),
        ...(parsed.components ? { components: parsed.components } : {}),
        dry_run: parsed.dry_run,
        force: parsed.force,
        ...(parsed.canary_count !== undefined ? { canary_count: parsed.canary_count } : {}),
        ...(parsed.concurrency !== undefined ? { concurrency: parsed.concurrency } : {}),
        ...(parsed.soak_ms !== undefined ? { soak_ms: parsed.soak_ms } : {}),
        ...(parsed.max_failures !== undefined ? { max_failures: parsed.max_failures } : {}),
    };

    if (!parsed.json) {
        p.intro(
            parsed.dry_run
                ? "🔍 Planning tenant runtime reconciliation (dry-run)..."
                : "🔄 Reconciling tenant runtimes (4D spec attestation + canary gating)...",
        );
    }
    const s = parsed.json ? null : p.spinner();
    s?.start("Inspecting and reconciling tenant runtime units...");

    try {
        const response = await fetch(`${API_URL}/v1/system/runtimes/reconcile`, {
            method: "POST",
            headers: {
                "Content-Type": "application/json",
                "Authorization": `Bearer ${token}`,
            },
            body: JSON.stringify(requestBody),
        });
        if (!response.ok) {
            const errorText = await response.text();
            throw new Error(`API error: ${response.status} - ${errorText}`);
        }
        const report = await response.json() as TenantRuntimeReconcileReport;
        s?.stop(
            report.aborted
                ? `Reconciliation circuit-broken: ${report.abort_reason || "aborted"}`
                : `Checked ${report.checked} tenant(s): ${report.drifted} drifted, ${report.in_sync} in sync`,
        );

        if (parsed.json) {
            console.log(JSON.stringify(report, null, 2));
        } else {
            console.log("");
            if (report.host_spec_sha256) {
                console.log(`  Host Spec SHA-256: ${report.host_spec_sha256}`);
            }
            console.log(
                `  Summary: checked=${report.checked} drifted=${report.drifted} in_sync=${report.in_sync} `
                + `started=${report.started} updated=${report.updated} stopped=${report.stopped} `
                + `rolled_back=${report.rolled_back} skipped=${report.skipped} errors=${report.errors}`,
            );
            const notableItems = report.items.filter((item) => item.outcome !== "in_sync");
            if (notableItems.length > 0) {
                console.log("");
                for (const item of notableItems) {
                    const reasons = item.drift_reasons.length > 0
                        ? ` [${item.drift_reasons.join(", ")}]`
                        : "";
                    const actions = item.actions.length > 0
                        ? ` -> ${item.actions.join(", ")}`
                        : "";
                    const errSuffix = item.error ? ` (${item.error})` : "";
                    console.log(`  • ${item.ref} (${item.phase}): ${item.outcome}${reasons}${actions}${errSuffix}`);
                }
            }
            console.log("");
            p.outro(
                report.aborted || report.errors > 0 || report.rolled_back > 0
                    ? "❌ Runtime reconciliation completed with failures or circuit-breaker abort"
                    : "✅ Runtime reconciliation completed",
            );
        }

        if (report.aborted || report.errors > 0 || report.rolled_back > 0) {
            process.exit(1);
        }
    } catch (error: unknown) {
        s?.stop("Runtime reconciliation failed");
        const message = error instanceof Error ? error.message : String(error);
        if (parsed.json) {
            console.error(JSON.stringify({ ok: false, error: message }));
        } else {
            p.log.error(message);
        }
        process.exit(1);
    }
}

export function printRuntimeHelp() {
    console.log(`
    SupaCloud Tenant Runtime Reconciliation CLI

    Usage:
      supacloud runtime reconcile [options]

    Options:
      --ref <ref[,ref2]>              Filter to specific project ref(s)
      --component <list>              Comma-separated subset: postrust,gotrue,dataplane (default: postrust,gotrue)
      --dry-run                       Scan 4D runtime spec drift and plan wave without restarting units
      --force                         Force rolling restart & spec re-attestation even when in sync
      --canary <0..50>                Canary batch size before rolling wave (default: 1)
      --concurrency <1..4>            Rolling wave concurrency after canary passes (default: 1)
      --soak-ms <0..30000>            Canary post-restart health soak window in milliseconds (default: 0)
      --max-failures <1..50>          Circuit-breaker failure threshold before aborting wave (default: 1)
      --json                          Emit machine-readable JSON report

    Examples:
      supacloud runtime reconcile --dry-run
      supacloud runtime reconcile --canary 1 --soak-ms 3000 --concurrency 2
      supacloud runtime reconcile --ref abcdefghijklmnopqrst --component postrust --force
  `);
}

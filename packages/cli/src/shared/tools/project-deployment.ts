import { Type } from "typebox";
import { Value } from "typebox/value";
import {
    ApplicationDeployRequestSchema, ApplicationIdSchema, parseApplicationDeployResult,
} from "@supacloud/delivery";
import type { ToolResult } from "../tool-server";
import type { HttpTransport } from "../transports/http";
import { releaseControlFailure, releaseControlMutationFailure, releaseControlSuccess } from "./release-control-response";
import { mutationRequestFingerprint } from "../mutation-protocol";

export async function requireProjectDeploymentProtocol(
    http: Pick<HttpTransport, "get">,
    projectRef: string,
    environmentId: string,
): Promise<void> {
    const response = await http.get(
        `/v1/projects/${encodeURIComponent(projectRef)}/environments/${encodeURIComponent(environmentId)}/deployments/protocol`,
        { retry: false, totalTimeoutMs: 5_000, maxJsonBytes: 4_096 },
    );
    if (response.transportError || response.responseReadError || response.status >= 500
        || response.status === 401 || response.status === 403 || response.status === 429) {
        throw new Error(`DEPLOYMENT_PROTOCOL_UNAVAILABLE: Cannot verify the selected server (HTTP ${response.status}). Check connectivity, credentials and server health; no upload or deployment was attempted.`);
    }
    const data = response.data;
    if (response.status !== 200 || !response.ok || !data || typeof data !== "object"
        || !("protocol" in data) || data.protocol !== "supacloud.project-deployment.v1"
        || !("project_ref" in data) || data.project_ref !== projectRef
        || !("environment_id" in data) || data.environment_id !== environmentId) {
        throw new Error("DEPLOYMENT_PROTOCOL_MISMATCH: Upgrade the SupaCloud server and CLI together (`npm install -g @supacloud/cli@latest`), then retry `supacloud deploy`. No upload or deployment was attempted; legacy endpoints will not be used.");
    }
}

const operation = "applications.project_deploy";
const scopeSchema = Type.Object({
    project_ref: Type.String({ pattern: "^[a-z0-9-]{1,20}$" }),
    application_id: ApplicationIdSchema,
    environment_id: ApplicationIdSchema,
});
const acceptedSchema = Type.Object({
    schema: Type.Literal("supacloud.project-deployment-accepted.v1"),
    ok: Type.Literal(true),
    status: Type.Literal("accepted"),
    deployment_id: ApplicationDeployRequestSchema.properties.mutation_id,
    ...scopeSchema.properties,
    release_id: ApplicationDeployRequestSchema.properties.release_id,
    request_sha256: Type.String({ pattern: "^[a-f0-9]{64}$" }),
    replayed: Type.Boolean(),
}, { additionalProperties: false });
const statusSchema = Type.Object({
    schema: Type.Literal("supacloud.project-deployment-status.v1"),
    deployment_id: ApplicationDeployRequestSchema.properties.mutation_id,
    status: Type.Union([
        Type.Literal("pending"), Type.Literal("running"), Type.Literal("succeeded"),
        Type.Literal("failed_retryable"), Type.Literal("failed_terminal"), Type.Literal("outcome_unknown"),
    ]),
    phase: Type.Union([
        Type.Literal("queued"), Type.Literal("prepared"), Type.Literal("migrating"),
        Type.Literal("activating"), Type.Literal("binding-web"), Type.Literal("verifying"),
    ]),
    operation: Type.Literal("application.release.deploy"),
    ...scopeSchema.properties,
    receipt: Type.Optional(Type.Unknown()),
    failure_code: Type.Optional(Type.String({ pattern: "^[A-Z][A-Z0-9_]{0,63}$" })),
}, { additionalProperties: false });

function responseReceipt(data: unknown, expected: Parameters<typeof parseApplicationDeployResult>[1]) {
    if (!data || typeof data !== "object" || Array.isArray(data) || !("ok" in data) || data.ok !== true) {
        throw new Error("Invalid project deployment response");
    }
    const { ok: _ok, ...receipt } = data;
    return parseApplicationDeployResult(receipt, expected);
}

export async function runProjectDeployment(
    http: Pick<HttpTransport, "post" | "get">,
    args: Record<string, unknown>,
): Promise<ToolResult> {
    const scope = { project_ref: args.ref, application_id: args.id, environment_id: args.environment_id };
    const request = {
        mutation_id: args.mutation_id,
        release_id: args.release_id,
        ...(args.configuration_id === undefined ? {} : { configuration_id: args.configuration_id }),
        ...(args.configuration_write === undefined ? {} : { configuration_write: args.configuration_write }),
        ...(args.expected_plan_sha256 === undefined ? {} : { expected_plan_sha256: args.expected_plan_sha256 }),
        ...(args.approved_migration_digest === undefined ? {} : { approved_migration_digest: args.approved_migration_digest }),
        ...(args.web_release === undefined ? {} : { web_release: args.web_release }),
        ...(args.cutover === undefined ? {} : { cutover: args.cutover }),
    };
    if (!Value.Check(scopeSchema, scope) || !Value.Check(ApplicationDeployRequestSchema, request)
        || (request.configuration_id !== undefined && request.configuration_write !== undefined
            && request.configuration_id !== request.configuration_write.configuration_id)) {
        return releaseControlFailure(operation, "INVALID_RESPONSE", null);
    }
    const expected = { ...scope, request };
    const identity = { ...scope, deployment_id: request.mutation_id, mutation_id: request.mutation_id,
        release_id: request.release_id };
    const endpoint = `/v1/projects/${encodeURIComponent(scope.project_ref)}/environments/${encodeURIComponent(scope.environment_id)}/deployments`;
    const { mutation_id, ...candidate } = request;
    const payload = {
        ...candidate, deployment_id: mutation_id, application_id: scope.application_id,
    };
    const postOptions = { timeoutMs: 120_000, maxJsonBytes: 131_072, responseTimeoutMs: 30_000 };
    let result = await http.post(endpoint, payload, postOptions);
    if (!result.ok && !result.transportError && !result.responseReadError
        && isUnverifiedDeployPlanFailure(result.status, result.data)) {
        const recovery = await ensureApplicationRuntimeReady(http, {
            projectRef: scope.project_ref,
            applicationId: scope.application_id,
            environmentId: scope.environment_id,
            verifyPostActivation: true,
        }).catch(() => ({ recovered: false as const }));
        if (recovery.recovered) {
            result = await http.post(endpoint, payload, postOptions);
        }
    }
    if (result.ok && result.status === 202) {
        const accepted = result.data;
        if (Value.Check(acceptedSchema, accepted)
            && accepted.deployment_id === mutation_id && accepted.project_ref === scope.project_ref
            && accepted.application_id === scope.application_id && accepted.environment_id === scope.environment_id
            && accepted.release_id === request.release_id
            && accepted.request_sha256 === mutationRequestFingerprint(request)) {
            return releaseControlSuccess(operation, {
                status: "accepted", deployment_id: mutation_id, project_ref: scope.project_ref,
                application_id: scope.application_id, environment_id: scope.environment_id,
                release_id: request.release_id, replayed: accepted.replayed,
                status_path: `${endpoint}/${mutation_id}`,
            });
        }
    } else if (result.ok && result.status === 200) {
        try {
            return releaseControlSuccess(operation, {
                ...responseReceipt(result.data, expected), deployment_id: mutation_id,
            });
        } catch {
            // A malformed success can still follow a committed write. Only read its durable state.
        }
    } else if (!result.ok && !result.transportError && !result.responseReadError
        && (result.status < 500 || isUnverifiedDeployPlanFailure(result.status, result.data))
        && result.status !== 408) {
        return releaseControlMutationFailure(operation, result, identity);
    }

    const observed = await http.get(`${endpoint}/${encodeURIComponent(mutation_id)}`, {
        retry: false, totalTimeoutMs: 30_000, maxJsonBytes: 131_072,
    });
    try {
        if (!observed.ok || observed.status !== 200 || !Value.Check(statusSchema, observed.data)) throw new Error();
        const state = observed.data;
        if (state.deployment_id !== mutation_id || state.project_ref !== scope.project_ref
            || state.application_id !== scope.application_id || state.environment_id !== scope.environment_id
            || state.status !== "succeeded" || state.phase !== "verifying") throw new Error();
        const receipt = parseApplicationDeployResult(state.receipt, expected);
        return releaseControlSuccess(operation, {
            ...receipt, deployment_id: mutation_id, replayed: true, execution_performed: false,
        });
    } catch {
        return releaseControlFailure(operation, "OUTCOME_UNKNOWN",
            result.transportError ? null : result.status, identity);
    }
}

export interface StoppedRuntimeTargetSnapshot {
    readonly target: string;
    readonly ready: boolean;
    readonly code?: string;
    readonly pid?: number;
}

export interface ObservedApplicationRuntimeState {
    readonly project_ref: string;
    readonly application_id: string;
    readonly environment_id: string;
    readonly configuration_id?: string | null;
    readonly readiness: null | {
        readonly release_id: string;
        readonly activation_id: string;
        readonly ready: boolean;
        readonly targets?: readonly StoppedRuntimeTargetSnapshot[];
    };
}

export interface StoppedRuntimeRecoveryPlan {
    readonly releaseId: string;
    readonly configurationId: string;
    readonly expectedActivationId: string;
    readonly reasons: readonly string[];
}

/**
 * Plans an in-place re-activation when a committed application unit stopped across
 * a host reboot (`ready: false`, `PROCESS_CHANGED`, `pid: 0`), unblocking
 * `ApplicationDeployPlans.read` without altering the active release or config.
 */
function extractFailureCodeStrings(data: unknown): string[] {
    if (typeof data === "string") return [data];
    if (!data || typeof data !== "object" || Array.isArray(data)) return [];
    const record = data as Record<string, unknown>;
    const collected: string[] = [];
    for (const key of ["code", "failure_code", "error_code", "message"]) {
        if (typeof record[key] === "string") collected.push(record[key]);
    }
    if (typeof record["error"] === "string") {
        collected.push(record["error"]);
    } else if (record["error"] && typeof record["error"] === "object" && !Array.isArray(record["error"])) {
        const nested = record["error"] as Record<string, unknown>;
        for (const key of ["code", "failure_code", "message"]) {
            if (typeof nested[key] === "string") collected.push(nested[key]);
        }
    }
    return collected;
}

export function isUnverifiedDeployPlanFailure(status: number, data: unknown): boolean {
    if (status < 500) return false;
    return extractFailureCodeStrings(data).some(
        (entry) => entry === "APPLICATION_DEPLOY_PLAN_UNVERIFIED"
            || entry.includes("APPLICATION_DEPLOY_PLAN_UNVERIFIED"),
    );
}

function hasUnreadyTargets(targets: readonly StoppedRuntimeTargetSnapshot[] | undefined): boolean {
    return Boolean(targets?.some((entry) => !entry.ready));
}

function formatStoppedRuntimeReasons(targets: readonly StoppedRuntimeTargetSnapshot[] | undefined): string[] {
    const reasons = (targets ?? [])
        .filter((entry) => !entry.ready)
        .map((entry) => `${entry.target}:${entry.code ?? "UNREADY"}(pid=${entry.pid ?? 0})`);
    return reasons.length > 0 ? reasons : ["ready=false"];
}

function isRuntimeStateUnready(runtime: ObservedApplicationRuntimeState): boolean {
    return Boolean(
        runtime.readiness && (!runtime.readiness.ready || hasUnreadyTargets(runtime.readiness.targets)),
    );
}

export function assertRecoveredRuntimeReady(
    runtime: ObservedApplicationRuntimeState,
    expectedActivationId?: string,
): void {
    if (!runtime.readiness || !runtime.readiness.ready || hasUnreadyTargets(runtime.readiness.targets)) {
        const detail = runtime.readiness
            ? formatStoppedRuntimeReasons(runtime.readiness.targets).join(", ")
            : "no active readiness report";
        throw new Error(`Recovered application runtime is still unready (${detail})`);
    }
    if (expectedActivationId && runtime.readiness.activation_id !== expectedActivationId) {
        throw new Error(
            `Recovered application runtime activation ${runtime.readiness.activation_id} does not match expected ${expectedActivationId}`,
        );
    }
}

export function planStoppedRuntimeRecovery(
    runtime: ObservedApplicationRuntimeState,
    fallbackConfigurationId?: string | null,
): StoppedRuntimeRecoveryPlan | null {
    if (!isRuntimeStateUnready(runtime) || !runtime.readiness) return null;
    const configurationId = runtime.configuration_id?.trim() || fallbackConfigurationId?.trim() || "";
    if (!configurationId) {
        throw new Error(
            `Active application runtime (${runtime.readiness.activation_id}) is unready without a recoverable configuration_id`,
        );
    }
    return {
        releaseId: runtime.readiness.release_id,
        configurationId,
        expectedActivationId: runtime.readiness.activation_id,
        reasons: formatStoppedRuntimeReasons(runtime.readiness.targets),
    };
}

export async function ensureApplicationRuntimeReady(
    http: Pick<HttpTransport, "get" | "post">,
    scope: {
        readonly projectRef: string;
        readonly applicationId: string;
        readonly environmentId: string;
        readonly verifyPostActivation?: boolean;
    },
): Promise<{ recovered: boolean; activationId: string | null; reasons?: readonly string[] }> {
    const basePath = `/v1/projects/${encodeURIComponent(scope.projectRef)}/applications/${encodeURIComponent(scope.applicationId)}/environments/${encodeURIComponent(scope.environmentId)}`;
    const runtimeRes = await http.get(`${basePath}/runtime`, { retry: false, totalTimeoutMs: 15_000, maxJsonBytes: 65_536 });
    if (!runtimeRes.ok || runtimeRes.status !== 200 || !runtimeRes.data || typeof runtimeRes.data !== "object") {
        return { recovered: false, activationId: null };
    }
    const runtime = runtimeRes.data as ObservedApplicationRuntimeState;
    if (!isRuntimeStateUnready(runtime) || !runtime.readiness) {
        return { recovered: false, activationId: runtime.readiness?.activation_id ?? null };
    }
    let fallbackConfigId: string | null = null;
    if (!runtime.configuration_id) {
        const cfgRes = await http.get(`${basePath}/configuration`, { retry: false, totalTimeoutMs: 15_000, maxJsonBytes: 262_144 });
        if (cfgRes.ok && cfgRes.data && typeof cfgRes.data === "object" && "configuration" in cfgRes.data) {
            const cfg = (cfgRes.data as { configuration?: { configuration_id?: string } | null }).configuration;
            fallbackConfigId = cfg?.configuration_id ?? null;
        }
    }
    const plan = planStoppedRuntimeRecovery(runtime, fallbackConfigId);
    if (!plan) {
        return { recovered: false, activationId: runtime.readiness.activation_id };
    }
    const recoveryActivationId = crypto.randomUUID();
    const activateRes = await http.post(
        `${basePath}/activations`,
        {
            activation_id: recoveryActivationId,
            release_id: plan.releaseId,
            configuration_id: plan.configurationId,
            expected_activation_id: plan.expectedActivationId,
        },
        { timeoutMs: 120_000, maxJsonBytes: 65_536, responseTimeoutMs: 30_000 },
    );
    if (!activateRes.ok || activateRes.status !== 200) {
        throw new Error(
            `Failed to recover unready application runtime (${plan.reasons.join(", ")}): HTTP ${activateRes.status}`,
        );
    }
    if (activateRes.data && typeof activateRes.data === "object" && "readiness" in activateRes.data) {
        const inlineReadiness = (activateRes.data as { readiness?: ObservedApplicationRuntimeState["readiness"] }).readiness;
        if (inlineReadiness && (!inlineReadiness.ready || hasUnreadyTargets(inlineReadiness.targets))) {
            throw new Error(
                `Recovered application runtime is still unready (${formatStoppedRuntimeReasons(inlineReadiness.targets).join(", ")})`,
            );
        }
    }
    if (scope.verifyPostActivation) {
        const verifiedRes = await http.get(`${basePath}/runtime`, { retry: false, totalTimeoutMs: 15_000, maxJsonBytes: 65_536 });
        if (!verifiedRes.ok || verifiedRes.status !== 200 || !verifiedRes.data || typeof verifiedRes.data !== "object") {
            throw new Error(
                `Failed to verify recovered application runtime readiness: HTTP ${verifiedRes.status}`,
            );
        }
        assertRecoveredRuntimeReady(verifiedRes.data as ObservedApplicationRuntimeState, recoveryActivationId);
    }
    return { recovered: true, activationId: recoveryActivationId, reasons: plan.reasons };
}

export async function readProjectDeploymentStatus(
    http: Pick<HttpTransport, "get">,
    projectRef: string, environmentId: string, deploymentId: string,
): Promise<ToolResult> {
    if (!/^[a-z0-9-]{1,20}$/.test(projectRef) || !Value.Check(ApplicationIdSchema, environmentId)
        || !Value.Check(ApplicationDeployRequestSchema.properties.mutation_id, deploymentId)) {
        return releaseControlFailure(operation, "INVALID_RESPONSE", null);
    }
    const path = `/v1/projects/${encodeURIComponent(projectRef)}/environments/${encodeURIComponent(environmentId)}/deployments/${deploymentId}`;
    const response = await http.get(path, { retry: false, totalTimeoutMs: 10_000, maxJsonBytes: 131_072 });
    try {
        const state = response.data;
        if (!response.ok || response.status !== 200 || !Value.Check(statusSchema, state)
            || state.project_ref !== projectRef || state.environment_id !== environmentId
            || state.deployment_id !== deploymentId) throw new Error();
        if (state.status === "succeeded") {
            const receipt = parseApplicationDeployResult(state.receipt);
            if (state.phase !== "verifying" || receipt.project_ref !== projectRef
                || receipt.environment_id !== environmentId || receipt.application_id !== state.application_id
                || receipt.mutation_id !== deploymentId) throw new Error();
        } else if (state.receipt !== undefined) throw new Error();
        return state.status === "outcome_unknown" || state.status === "failed_terminal"
            ? releaseControlFailure(operation, state.status === "outcome_unknown" ? "OUTCOME_UNKNOWN" : "MUTATION_NOT_SUCCEEDED",
                response.status, { ...state })
            : releaseControlSuccess(operation, { ...state });
    } catch {
        return releaseControlFailure(operation, "INVALID_RESPONSE", response.status);
    }
}

/**
 * Declarative AI primitives manifest (`supacloud.json#ai`).
 *
 * The manifest is intentionally non-secret: provider credentials are always
 * referenced through `secret_ref` and resolved by the control plane. This
 * module owns the static preflight and the deterministic compilation to the
 * control-bff AI Gateway payload.
 */

export type AiBudgetOnExceed = "reject" | "degrade";
export type AiMcpTransport = "sse" | "streamable-http";
export type AiFallbackSidecarKind = "elygate" | "custom";

export interface SupaCloudAiModelConfig {
    provider: string;
    model: string;
    /** Logical model alias or ordered aliases to try when the primary fails. */
    fallback?: string | string[];
    /** Reference to a stored secret; never an inline API key. */
    secret_ref?: string;
    timeout_ms?: number;
    declarative_adapter?: string | boolean;
}

export interface SupaCloudAiBudgetManifest {
    rpm_limit?: number;
    tpm_limit?: number;
    monthly_usd_limit?: number;
    on_exceed?: AiBudgetOnExceed;
}

export interface SupaCloudAiMcpServerManifest {
    url: string;
    transport: AiMcpTransport;
    secret_ref?: string;
    allowed_tools?: string[];
    denied_tools?: string[];
}

export interface SupaCloudAiMcpManifest {
    servers?: Record<string, SupaCloudAiMcpServerManifest>;
}

export interface SupaCloudAiFallbackSidecarManifest {
    kind: AiFallbackSidecarKind;
    base_url: string;
    secret_ref?: string;
}

export interface SupaCloudAiEgressManifest {
    allowed_hosts?: string[];
    fallback_sidecar?: SupaCloudAiFallbackSidecarManifest;
}

export interface SupaCloudAiManifest {
    models?: Record<string, SupaCloudAiModelConfig>;
    budget?: SupaCloudAiBudgetManifest;
    mcp?: SupaCloudAiMcpManifest;
    egress?: SupaCloudAiEgressManifest;
}

export interface AiManifestValidationIssue {
    code: string;
    path: string;
    message: string;
}

export interface AiManifestValidationResult {
    valid: boolean;
    issues: AiManifestValidationIssue[];
}

export interface AiGatewayModelPayload {
    provider: string;
    model: string;
    fallback: string[];
    secret_ref: string | null;
    timeout_ms: number | null;
    declarative_adapter: string | boolean | null;
}

export interface AiGatewayBudgetPayload {
    rpm_limit: number | null;
    tpm_limit: number | null;
    monthly_usd_limit: number | null;
    on_exceed: AiBudgetOnExceed;
}

export interface AiGatewayMcpServerPayload {
    url: string;
    transport: AiMcpTransport;
    secret_ref: string | null;
    allowed_tools: string[];
    denied_tools: string[];
}

export interface AiGatewayFallbackSidecarPayload {
    kind: AiFallbackSidecarKind;
    base_url: string;
    secret_ref: string | null;
}

export interface AiGatewayPayload {
    schema_version: 1;
    project_ref: string;
    models: Record<string, AiGatewayModelPayload>;
    budget: AiGatewayBudgetPayload | null;
    mcp: {
        servers: Record<string, AiGatewayMcpServerPayload>;
    };
    egress: {
        allowed_hosts: string[];
        fallback_sidecar: AiGatewayFallbackSidecarPayload | null;
    };
}

const PROJECT_REF_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
const MODEL_ALIAS_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const MCP_SERVER_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const SECRET_REF_PATTERN = /^[A-Za-z0-9_][A-Za-z0-9_./:@-]{0,191}$/;
const TOOL_NAME_PATTERN = /^(?:\*|[A-Za-z0-9_][A-Za-z0-9_.:/-]*(?::\*)?)$/;
const HOST_PATTERN = /^(?:\*\.)?(?:[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)*(?::(\d{1,5}))?$/;

const PLAINTEXT_SECRET_PATTERNS: Array<{ label: string; pattern: RegExp }> = [
    { label: "OpenAI-style API key (`sk-...`)", pattern: /\bsk-[A-Za-z0-9_-]{4,}/ },
    { label: "bearer credential (`Bearer ...`)", pattern: /\bBearer\s+\S+/i },
    { label: "cloud access token (`ghp_` / `xoxb-` / `AKIA`)", pattern: /\b(?:ghp_[A-Za-z0-9]{10,}|xox[baprs]-[A-Za-z0-9-]{10,}|AKIA[A-Z0-9]{12,})/ },
    { label: "inline credential query parameter", pattern: /[?&](?:api[_-]?key|access[_-]?token|token|secret)=[^&#\s]{4,}/i },
];

const ROOT_FIELDS = new Set(["models", "budget", "mcp", "egress"]);
const MODEL_FIELDS = new Set(["provider", "model", "fallback", "secret_ref", "timeout_ms", "declarative_adapter"]);
const BUDGET_FIELDS = new Set(["rpm_limit", "tpm_limit", "monthly_usd_limit", "on_exceed"]);
const MCP_FIELDS = new Set(["servers"]);
const MCP_SERVER_FIELDS = new Set(["url", "transport", "secret_ref", "allowed_tools", "denied_tools"]);
const EGRESS_FIELDS = new Set(["allowed_hosts", "fallback_sidecar"]);
const SIDECAR_FIELDS = new Set(["kind", "base_url", "secret_ref"]);

function isPlainObject(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
    return typeof value === "string" && value.trim().length > 0;
}

function scanPlaintextSecrets(value: unknown, path: string, issues: AiManifestValidationIssue[]): void {
    if (typeof value === "string") {
        for (const { label, pattern } of PLAINTEXT_SECRET_PATTERNS) {
            if (pattern.test(value)) {
                issues.push({
                    code: "plaintext_secret",
                    path,
                    message: `Plaintext credential detected (${label}); store the value in the secrets store and reference it with secret_ref.`,
                });
                return;
            }
        }
        return;
    }
    if (Array.isArray(value)) {
        value.forEach((item, index) => scanPlaintextSecrets(item, `${path}[${index}]`, issues));
        return;
    }
    if (isPlainObject(value)) {
        for (const [key, nested] of Object.entries(value)) {
            scanPlaintextSecrets(nested, `${path}.${key}`, issues);
        }
    }
}

function pushUnknownFields(
    value: Record<string, unknown>,
    allowed: Set<string>,
    path: string,
    issues: AiManifestValidationIssue[],
): void {
    for (const key of Object.keys(value)) {
        if (!allowed.has(key)) {
            issues.push({
                code: "unknown_field",
                path: `${path}.${key}`,
                message: `Unknown field '${key}'.`,
            });
        }
    }
}

function validateSecretRef(value: unknown, path: string, issues: AiManifestValidationIssue[]): void {
    if (value === undefined) return;
    if (!isNonEmptyString(value) || !SECRET_REF_PATTERN.test(value)) {
        issues.push({
            code: "invalid_secret_ref",
            path,
            message: "secret_ref must be a non-secret reference identifier (for example OPENAI_API_KEY or vault://ai/openai).",
        });
    }
}

function normalizeFallbackList(fallback: unknown): string[] {
    if (typeof fallback === "string") return [fallback];
    if (Array.isArray(fallback)) {
        return fallback.filter((entry): entry is string => typeof entry === "string");
    }
    return [];
}

function validateHttpUrl(
    value: unknown,
    path: string,
    issues: AiManifestValidationIssue[],
): URL | null {
    if (!isNonEmptyString(value)) {
        issues.push({ code: "invalid_url", path, message: "URL must be a non-empty absolute URL." });
        return null;
    }
    let parsed: URL;
    try {
        parsed = new URL(value);
    } catch {
        issues.push({ code: "invalid_url", path, message: `Invalid URL '${value}'.` });
        return null;
    }
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
        issues.push({ code: "invalid_url", path, message: "URL must use http:// or https://." });
        return null;
    }
    if (parsed.username || parsed.password) {
        issues.push({
            code: "url_credentials",
            path,
            message: "URL must not embed credentials; use secret_ref instead.",
        });
    }
    const loopback = parsed.hostname === "localhost" || parsed.hostname === "127.0.0.1" || parsed.hostname === "[::1]" || parsed.hostname === "::1";
    if (parsed.protocol === "http:" && !loopback) {
        issues.push({
            code: "insecure_url",
            path,
            message: "Non-loopback URLs must use https://.",
        });
    }
    return parsed;
}

function validateHostEntry(host: unknown, path: string, issues: AiManifestValidationIssue[]): string | null {
    if (!isNonEmptyString(host) || host !== host.trim() || /\s/.test(host)) {
        issues.push({ code: "invalid_allowed_host", path, message: "Allowed host must be a bare hostname with optional port, without scheme or path." });
        return null;
    }
    const match = HOST_PATTERN.exec(host);
    if (!match) {
        issues.push({ code: "invalid_allowed_host", path, message: `Invalid allowed host '${host}'.` });
        return null;
    }
    const port = match[1];
    if (port !== undefined) {
        const numericPort = Number(port);
        if (!Number.isInteger(numericPort) || numericPort < 1 || numericPort > 65535) {
            issues.push({ code: "invalid_allowed_host", path, message: `Invalid port in allowed host '${host}'.` });
            return null;
        }
    }
    return host.toLowerCase();
}

function hostnameMatchesAllowed(hostname: string, allowedHosts: string[]): boolean {
    const target = hostname.toLowerCase();
    for (const rawEntry of allowedHosts) {
        const entry = rawEntry.replace(/:\d+$/, "").toLowerCase();
        if (entry.startsWith("*.")) {
            const suffix = entry.slice(1);
            if (target.endsWith(suffix) && target.length > suffix.length) return true;
        } else if (entry === target) {
            return true;
        }
    }
    return false;
}

function validateModels(
    rawModels: unknown,
    issues: AiManifestValidationIssue[],
): void {
    if (rawModels === undefined) return;
    const basePath = "ai.models";
    if (!isPlainObject(rawModels)) {
        issues.push({ code: "invalid_type", path: basePath, message: "ai.models must be an object mapping logical aliases to model configurations." });
        return;
    }

    const adjacency = new Map<string, string[]>();
    for (const [alias, rawConfig] of Object.entries(rawModels)) {
        const modelPath = `${basePath}.${alias}`;
        if (!MODEL_ALIAS_PATTERN.test(alias)) {
            issues.push({ code: "invalid_model_alias", path: modelPath, message: "Model alias must match ^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$." });
        }
        if (!isPlainObject(rawConfig)) {
            issues.push({ code: "invalid_type", path: modelPath, message: "Model configuration must be an object." });
            continue;
        }
        pushUnknownFields(rawConfig, MODEL_FIELDS, modelPath, issues);
        if (!isNonEmptyString(rawConfig.provider)) {
            issues.push({ code: "invalid_model_provider", path: `${modelPath}.provider`, message: "provider must be a non-empty string." });
        }
        if (!isNonEmptyString(rawConfig.model)) {
            issues.push({ code: "invalid_model_name", path: `${modelPath}.model`, message: "model must be a non-empty string." });
        }
        validateSecretRef(rawConfig.secret_ref, `${modelPath}.secret_ref`, issues);

        if (rawConfig.timeout_ms !== undefined) {
            const timeout = rawConfig.timeout_ms;
            if (typeof timeout !== "number" || !Number.isInteger(timeout) || timeout < 1 || timeout > 600000) {
                issues.push({ code: "invalid_timeout", path: `${modelPath}.timeout_ms`, message: "timeout_ms must be an integer between 1 and 600000." });
            }
        }

        if (rawConfig.declarative_adapter !== undefined) {
            const adapter = rawConfig.declarative_adapter;
            if (!(typeof adapter === "boolean" || isNonEmptyString(adapter))) {
                issues.push({ code: "invalid_declarative_adapter", path: `${modelPath}.declarative_adapter`, message: "declarative_adapter must be a non-empty string or boolean." });
            }
        }

        const fallbackPath = `${modelPath}.fallback`;
        if (rawConfig.fallback !== undefined) {
            if (typeof rawConfig.fallback === "string") {
                if (!isNonEmptyString(rawConfig.fallback)) {
                    issues.push({ code: "invalid_fallback", path: fallbackPath, message: "fallback must be a non-empty model alias." });
                }
            } else if (Array.isArray(rawConfig.fallback)) {
                if (rawConfig.fallback.length === 0) {
                    issues.push({ code: "invalid_fallback", path: fallbackPath, message: "fallback array must contain at least one model alias." });
                }
                const seen = new Set<string>();
                rawConfig.fallback.forEach((entry, index) => {
                    if (!isNonEmptyString(entry)) {
                        issues.push({ code: "invalid_fallback", path: `${fallbackPath}[${index}]`, message: "fallback entry must be a non-empty model alias." });
                    } else if (seen.has(entry)) {
                        issues.push({ code: "duplicate_fallback", path: `${fallbackPath}[${index}]`, message: `Duplicate fallback alias '${entry}'.` });
                    } else {
                        seen.add(entry);
                    }
                });
            } else {
                issues.push({ code: "invalid_fallback", path: fallbackPath, message: "fallback must be a model alias string or array of aliases." });
            }
        }

        const refs = normalizeFallbackList(rawConfig.fallback);
        for (const ref of refs) {
            if (ref === alias) {
                issues.push({ code: "model_fallback_cycle", path: fallbackPath, message: `Model alias '${alias}' cannot fall back to itself.` });
            } else if (!Object.prototype.hasOwnProperty.call(rawModels, ref)) {
                issues.push({ code: "model_fallback_unknown", path: fallbackPath, message: `Fallback alias '${ref}' is not defined in ai.models.` });
            }
        }
        adjacency.set(alias, refs.filter((ref) => ref !== alias && Object.prototype.hasOwnProperty.call(rawModels, ref)));
    }

    // DFS cycle detection across model fallback edges.
    const visitState = new Map<string, "visiting" | "visited">();
    const reportedCycles = new Set<string>();
    const dfs = (node: string, stack: string[]): void => {
        const state = visitState.get(node);
        if (state === "visited") return;
        if (state === "visiting") {
            const cycleStart = stack.indexOf(node);
            const cycle = [...stack.slice(cycleStart), node];
            const signature = cycle.join("->");
            if (!reportedCycles.has(signature)) {
                reportedCycles.add(signature);
                issues.push({
                    code: "model_fallback_cycle",
                    path: `${basePath}.${node}.fallback`,
                    message: `Model fallback cycle detected: ${cycle.join(" -> ")}.`,
                });
            }
            return;
        }
        visitState.set(node, "visiting");
        stack.push(node);
        for (const next of adjacency.get(node) ?? []) dfs(next, stack);
        stack.pop();
        visitState.set(node, "visited");
    };
    for (const alias of adjacency.keys()) dfs(alias, []);
}

function validateBudget(rawBudget: unknown, issues: AiManifestValidationIssue[]): void {
    if (rawBudget === undefined) return;
    const basePath = "ai.budget";
    if (!isPlainObject(rawBudget)) {
        issues.push({ code: "invalid_type", path: basePath, message: "ai.budget must be an object." });
        return;
    }
    pushUnknownFields(rawBudget, BUDGET_FIELDS, basePath, issues);
    for (const key of ["rpm_limit", "tpm_limit"] as const) {
        const value = rawBudget[key];
        if (value !== undefined && (typeof value !== "number" || !Number.isInteger(value) || value < 1)) {
            issues.push({ code: "invalid_budget_limit", path: `${basePath}.${key}`, message: `${key} must be a positive integer.` });
        }
    }
    const monthly = rawBudget.monthly_usd_limit;
    if (monthly !== undefined && (typeof monthly !== "number" || !Number.isFinite(monthly) || monthly < 0)) {
        issues.push({ code: "invalid_budget_limit", path: `${basePath}.monthly_usd_limit`, message: "monthly_usd_limit must be a non-negative finite number." });
    }
    const onExceed = rawBudget.on_exceed;
    if (onExceed !== undefined && onExceed !== "reject" && onExceed !== "degrade") {
        issues.push({ code: "invalid_budget_policy", path: `${basePath}.on_exceed`, message: "on_exceed must be 'reject' or 'degrade'." });
    }
}

function validateMcpServer(
    name: string,
    rawServer: unknown,
    issues: AiManifestValidationIssue[],
): void {
    const serverPath = `ai.mcp.servers.${name}`;
    if (!isPlainObject(rawServer)) {
        issues.push({ code: "invalid_type", path: serverPath, message: "MCP server configuration must be an object." });
        return;
    }
    pushUnknownFields(rawServer, MCP_SERVER_FIELDS, serverPath, issues);
    validateHttpUrl(rawServer.url, `${serverPath}.url`, issues);
    if (rawServer.transport !== "sse" && rawServer.transport !== "streamable-http") {
        issues.push({ code: "invalid_mcp_transport", path: `${serverPath}.transport`, message: "transport must be 'sse' or 'streamable-http'." });
    }
    validateSecretRef(rawServer.secret_ref, `${serverPath}.secret_ref`, issues);

    const parseToolList = (field: "allowed_tools" | "denied_tools"): Set<string> => {
        const result = new Set<string>();
        const value = rawServer[field];
        if (value === undefined) return result;
        const fieldPath = `${serverPath}.${field}`;
        if (!Array.isArray(value)) {
            issues.push({ code: "invalid_mcp_tool_policy", path: fieldPath, message: `${field} must be an array of tool names.` });
            return result;
        }
        value.forEach((tool, index) => {
            const toolPath = `${fieldPath}[${index}]`;
            if (!isNonEmptyString(tool) || !TOOL_NAME_PATTERN.test(tool)) {
                issues.push({ code: "invalid_mcp_tool_name", path: toolPath, message: "Tool name must be a non-empty name using letters, digits, '_', '.', ':', '/' or '-' (or '*')." });
                return;
            }
            if (result.has(tool)) {
                issues.push({ code: "duplicate_mcp_tool", path: toolPath, message: `Duplicate tool name '${tool}' in ${field}.` });
                return;
            }
            result.add(tool);
        });
        return result;
    };

    const allowed = parseToolList("allowed_tools");
    const denied = parseToolList("denied_tools");
    for (const tool of allowed) {
        if (denied.has(tool)) {
            issues.push({
                code: "mcp_tool_policy_conflict",
                path: `${serverPath}.denied_tools`,
                message: `Tool '${tool}' is listed in both allowed_tools and denied_tools.`,
            });
        }
    }
}

function validateMcp(rawMcp: unknown, issues: AiManifestValidationIssue[]): void {
    if (rawMcp === undefined) return;
    const basePath = "ai.mcp";
    if (!isPlainObject(rawMcp)) {
        issues.push({ code: "invalid_type", path: basePath, message: "ai.mcp must be an object." });
        return;
    }
    pushUnknownFields(rawMcp, MCP_FIELDS, basePath, issues);
    if (rawMcp.servers === undefined) return;
    if (!isPlainObject(rawMcp.servers)) {
        issues.push({ code: "invalid_type", path: `${basePath}.servers`, message: "ai.mcp.servers must be an object keyed by server name." });
        return;
    }
    for (const [name, server] of Object.entries(rawMcp.servers)) {
        if (!MCP_SERVER_NAME_PATTERN.test(name)) {
            issues.push({ code: "invalid_mcp_server_name", path: `${basePath}.servers.${name}`, message: "MCP server name must match ^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$." });
        }
        validateMcpServer(name, server, issues);
    }
}

function validateEgress(rawEgress: unknown, issues: AiManifestValidationIssue[]): void {
    if (rawEgress === undefined) return;
    const basePath = "ai.egress";
    if (!isPlainObject(rawEgress)) {
        issues.push({ code: "invalid_type", path: basePath, message: "ai.egress must be an object." });
        return;
    }
    pushUnknownFields(rawEgress, EGRESS_FIELDS, basePath, issues);

    const allowedHosts: string[] = [];
    if (rawEgress.allowed_hosts !== undefined) {
        const hostsPath = `${basePath}.allowed_hosts`;
        if (!Array.isArray(rawEgress.allowed_hosts)) {
            issues.push({ code: "invalid_allowed_hosts", path: hostsPath, message: "allowed_hosts must be an array of hostnames." });
        } else {
            const seen = new Set<string>();
            rawEgress.allowed_hosts.forEach((entry, index) => {
                const normalized = validateHostEntry(entry, `${hostsPath}[${index}]`, issues);
                if (normalized === null) return;
                if (seen.has(normalized)) {
                    issues.push({ code: "duplicate_allowed_host", path: `${hostsPath}[${index}]`, message: `Duplicate allowed host '${normalized}'.` });
                    return;
                }
                seen.add(normalized);
                allowedHosts.push(normalized);
            });
        }
    }

    if (rawEgress.fallback_sidecar === undefined) return;
    const sidecarPath = `${basePath}.fallback_sidecar`;
    const rawSidecar = rawEgress.fallback_sidecar;
    if (!isPlainObject(rawSidecar)) {
        issues.push({ code: "invalid_type", path: sidecarPath, message: "fallback_sidecar must be an object." });
        return;
    }
    pushUnknownFields(rawSidecar, SIDECAR_FIELDS, sidecarPath, issues);
    if (rawSidecar.kind !== "elygate" && rawSidecar.kind !== "custom") {
        issues.push({ code: "invalid_sidecar_kind", path: `${sidecarPath}.kind`, message: "fallback_sidecar.kind must be 'elygate' or 'custom'." });
    }
    const parsedUrl = validateHttpUrl(rawSidecar.base_url, `${sidecarPath}.base_url`, issues);
    validateSecretRef(rawSidecar.secret_ref, `${sidecarPath}.secret_ref`, issues);
    if (parsedUrl && allowedHosts.length > 0 && !hostnameMatchesAllowed(parsedUrl.hostname, allowedHosts)) {
        issues.push({
            code: "egress_sidecar_not_allowed",
            path: `${sidecarPath}.base_url`,
            message: `fallback_sidecar host '${parsedUrl.hostname}' is not covered by ai.egress.allowed_hosts.`,
        });
    }
}

export function validateAiManifest(ai: SupaCloudAiManifest): AiManifestValidationResult {
    const issues: AiManifestValidationIssue[] = [];
    const raw: unknown = ai;
    if (!isPlainObject(raw)) {
        return {
            valid: false,
            issues: [{ code: "invalid_type", path: "ai", message: "AI manifest must be an object." }],
        };
    }
    pushUnknownFields(raw, ROOT_FIELDS, "ai", issues);
    scanPlaintextSecrets(raw, "ai", issues);
    validateModels(raw.models, issues);
    validateBudget(raw.budget, issues);
    validateMcp(raw.mcp, issues);
    validateEgress(raw.egress, issues);
    return { valid: issues.length === 0, issues };
}

export function assertValidAiManifest(ai: SupaCloudAiManifest): void {
    const result = validateAiManifest(ai);
    if (!result.valid) {
        const details = result.issues.map((issue) => `- [${issue.code}] ${issue.path}: ${issue.message}`).join("\n");
        throw new Error(`Invalid AI manifest preflight:\n${details}`);
    }
}

export function compileAiManifestToGatewayPayload(
    projectRef: string,
    ai: SupaCloudAiManifest,
): AiGatewayPayload {
    if (!PROJECT_REF_PATTERN.test(projectRef)) {
        throw new Error(`Invalid project ref '${projectRef}' for AI Gateway payload.`);
    }
    assertValidAiManifest(ai);

    const models: Record<string, AiGatewayModelPayload> = {};
    for (const [alias, config] of Object.entries(ai.models ?? {})) {
        models[alias] = {
            provider: config.provider,
            model: config.model,
            fallback: typeof config.fallback === "string"
                ? [config.fallback]
                : [...(config.fallback ?? [])],
            secret_ref: config.secret_ref ?? null,
            timeout_ms: config.timeout_ms ?? null,
            declarative_adapter: config.declarative_adapter ?? null,
        };
    }

    const budget: AiGatewayBudgetPayload | null = ai.budget
        ? {
            rpm_limit: ai.budget.rpm_limit ?? null,
            tpm_limit: ai.budget.tpm_limit ?? null,
            monthly_usd_limit: ai.budget.monthly_usd_limit ?? null,
            on_exceed: ai.budget.on_exceed ?? "reject",
        }
        : null;

    const servers: Record<string, AiGatewayMcpServerPayload> = {};
    for (const [name, server] of Object.entries(ai.mcp?.servers ?? {})) {
        servers[name] = {
            url: server.url,
            transport: server.transport,
            secret_ref: server.secret_ref ?? null,
            allowed_tools: [...(server.allowed_tools ?? [])],
            denied_tools: [...(server.denied_tools ?? [])],
        };
    }

    const sidecar = ai.egress?.fallback_sidecar;
    return {
        schema_version: 1,
        project_ref: projectRef,
        models,
        budget,
        mcp: { servers },
        egress: {
            allowed_hosts: [...(ai.egress?.allowed_hosts ?? [])].map((host) => host.toLowerCase()),
            fallback_sidecar: sidecar
                ? {
                    kind: sidecar.kind,
                    base_url: sidecar.base_url,
                    secret_ref: sidecar.secret_ref ?? null,
                }
                : null,
        },
    };
}

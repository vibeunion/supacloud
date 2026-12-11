import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import { createHash, randomUUID } from "node:crypto";
import type { SQL } from "bun";
import { config as appConfig } from "../config";
import { sql, type Project } from "../db";
import { projectRepository } from "../repositories/project.repository";
import {
  calculateAiCostMicrounits,
  createSseUsageMeteringStream,
  ensureAiUsageSchema,
  extractAiTokenUsage,
  hashAiInput,
  listProjectAiUsage,
  recordAiUsage,
  summarizeProjectAiUsage,
  type AiUsage,
  type ProjectAiUsageSummary,
} from "./ai-usage-ledger.service";
import { egressProxyService, EgressPolicyError } from "./egress-proxy.service";
import {
  projectControlSecretsService,
  readManagedControlSecret,
} from "./project-control-secrets.service";
import { AppError, NotFoundError, ValidationError } from "../utils/errors";
import { redactPiiValue } from "./compliance-lifecycle.service";
import { tenantMeteringService, type EntitlementDecision } from "./tenant-metering.service";
import { isBlockedOutboundAddress, validateOutboundHttpUrl } from "../utils/outbound-http";
import { normalizeProjectConfig } from "../utils/project-config";

export const AI_PROVIDER_KINDS = [
  "openai",
  "anthropic",
  "gemini",
  "deepseek",
  "openrouter",
  "custom",
] as const;
export type AiGatewayProviderKind = (typeof AI_PROVIDER_KINDS)[number];

const DEFAULT_PROVIDER_BASE_URLS: Record<AiGatewayProviderKind, string> = {
  openai: "https://api.openai.com/v1",
  anthropic: "https://api.anthropic.com/v1",
  gemini: "https://generativelanguage.googleapis.com/v1beta/openai",
  deepseek: "https://api.deepseek.com/v1",
  openrouter: "https://openrouter.ai/api/v1",
  custom: "https://api.openai.com/v1",
};

const DEFAULT_RPM_LIMIT = 60;
const RETRYABLE_UPSTREAM_STATUSES = new Set([408, 429, 500, 502, 503, 504]);

export interface AiProviderRouteConfig {
  name: string;
  kind: AiGatewayProviderKind;
  base_url: string;
  default_model?: string;
  secret_name: string;
  input_microunits_per_million: number | null;
  output_microunits_per_million: number | null;
  pricing_revision?: string;
}

export interface ProjectAiGatewayConfig {
  enabled: boolean;
  default_provider: string;
  default_model: string;
  fallback_providers: string[];
  allowed_models: string[];
  rpm_limit: number;
  daily_token_budget: number | null;
  monthly_token_budget: number | null;
  daily_cost_microunits_budget: number | null;
  monthly_cost_microunits_budget: number | null;
  redact_pii?: boolean;
  metering_feature_key?: string | null;
  metering_enforce_entitlement?: boolean;
  semantic_cache_enabled?: boolean;
  semantic_cache_ttl_sec?: number;
  semantic_cache_threshold?: number;
  providers: Record<string, AiProviderRouteConfig>;
}

export interface ProjectAiGatewayConfigPatch {
  enabled?: boolean;
  default_provider?: string;
  default_model?: string;
  fallback_providers?: string[];
  allowed_models?: string[];
  rpm_limit?: number;
  daily_token_budget?: number | null;
  monthly_token_budget?: number | null;
  daily_cost_microunits_budget?: number | null;
  monthly_cost_microunits_budget?: number | null;
  redact_pii?: boolean;
  metering_feature_key?: string | null;
  metering_enforce_entitlement?: boolean;
  semantic_cache_enabled?: boolean;
  semantic_cache_ttl_sec?: number;
  semantic_cache_threshold?: number;
  providers?: Record<
    string,
    {
      kind?: AiGatewayProviderKind;
      base_url?: string;
      default_model?: string;
      secret_name?: string;
      api_key?: string;
      input_microunits_per_million?: number | null;
      output_microunits_per_million?: number | null;
      pricing_revision?: string;
    } | null
  >;
}

export interface ProjectAiGatewayStatus {
  project_ref: string;
  config: ProjectAiGatewayConfig;
  providers: Array<AiProviderRouteConfig & { secret_configured: boolean }>;
  usage: ProjectAiUsageSummary;
}

export interface ChatCompletionRequestInput {
  provider?: string;
  model?: string;
  messages: Array<Record<string, unknown>>;
  stream?: boolean;
  temperature?: number;
  max_tokens?: number;
  top_p?: number;
  subject_id?: string;
  cache_bypass?: boolean;
  extra?: Record<string, unknown>;
}

export interface EmbeddingsRequestInput {
  provider?: string;
  model?: string;
  input: string | string[] | number[] | number[][];
  dimensions?: number;
  encoding_format?: string;
  subject_id?: string;
}

type RecordValue = Record<string, unknown>;

function asRecord(value: unknown): RecordValue {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as RecordValue)
    : {};
}

function asTrimmedString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function normalizeOptionalBudget(value: unknown): number | null {
  if (value === null || value === undefined) return null;
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return null;
  return Math.trunc(value);
}

function clampRpm(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return DEFAULT_RPM_LIMIT;
  return Math.min(Math.max(Math.trunc(value), 1), 10_000);
}

function normalizeStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const unique = new Set<string>();
  for (const item of value) {
    if (typeof item === "string" && item.trim()) {
      unique.add(item.trim());
    }
  }
  return [...unique];
}

function defaultSecretName(providerName: string): string {
  const sanitized = providerName.toLowerCase().replace(/[^a-z0-9_-]/g, "_");
  return `provider_${sanitized}_api_key`;
}

export function normalizeProjectAiGatewayConfig(raw: unknown): ProjectAiGatewayConfig {
  const record = asRecord(raw);
  const rawProviders = asRecord(record["providers"]);
  const providers: Record<string, AiProviderRouteConfig> = {};

  for (const [rawName, entryValue] of Object.entries(rawProviders)) {
    const name = rawName.trim();
    if (!name || !entryValue || typeof entryValue !== "object" || Array.isArray(entryValue)) continue;
    const entry = entryValue as RecordValue;
    const rawKind = asTrimmedString(entry["kind"]);
    const kind: AiGatewayProviderKind = AI_PROVIDER_KINDS.includes(rawKind as AiGatewayProviderKind)
      ? (rawKind as AiGatewayProviderKind)
      : "openai";
    const baseUrl = (asTrimmedString(entry["base_url"]) ?? DEFAULT_PROVIDER_BASE_URLS[kind]).replace(/\/+$/, "");
    providers[name] = {
      name,
      kind,
      base_url: baseUrl,
      ...(asTrimmedString(entry["default_model"]) ? { default_model: asTrimmedString(entry["default_model"]) } : {}),
      secret_name: asTrimmedString(entry["secret_name"]) ?? defaultSecretName(name),
      input_microunits_per_million: normalizeOptionalBudget(entry["input_microunits_per_million"]),
      output_microunits_per_million: normalizeOptionalBudget(entry["output_microunits_per_million"]),
      ...(asTrimmedString(entry["pricing_revision"]) ? { pricing_revision: asTrimmedString(entry["pricing_revision"]) } : {}),
    };
  }

  if (Object.keys(providers).length === 0) {
    providers["openai"] = {
      name: "openai",
      kind: "openai",
      base_url: DEFAULT_PROVIDER_BASE_URLS.openai,
      default_model: "gpt-4o-mini",
      secret_name: defaultSecretName("openai"),
      input_microunits_per_million: null,
      output_microunits_per_million: null,
    };
  }

  const providerNames = Object.keys(providers);
  const requestedDefault = asTrimmedString(record["default_provider"]);
  const defaultProvider = requestedDefault && providers[requestedDefault]
    ? requestedDefault
    : providerNames[0] ?? "openai";

  const fallbackProviders = normalizeStringArray(record["fallback_providers"]).filter(
    (name) => name !== defaultProvider && Boolean(providers[name]),
  );

  return {
    enabled: record["enabled"] !== false,
    default_provider: defaultProvider,
    default_model: asTrimmedString(record["default_model"])
      ?? providers[defaultProvider]?.default_model
      ?? "gpt-4o-mini",
    fallback_providers: fallbackProviders,
    allowed_models: normalizeStringArray(record["allowed_models"]),
    rpm_limit: clampRpm(record["rpm_limit"]),
    daily_token_budget: normalizeOptionalBudget(record["daily_token_budget"]),
    monthly_token_budget: normalizeOptionalBudget(record["monthly_token_budget"]),
    daily_cost_microunits_budget: normalizeOptionalBudget(record["daily_cost_microunits_budget"]),
    monthly_cost_microunits_budget: normalizeOptionalBudget(record["monthly_cost_microunits_budget"]),
    redact_pii: record["redact_pii"] === true,
    metering_feature_key: asTrimmedString(record["metering_feature_key"]) ?? null,
    metering_enforce_entitlement: record["metering_enforce_entitlement"] === true,
    semantic_cache_enabled: record["semantic_cache_enabled"] === true,
    semantic_cache_ttl_sec: typeof record["semantic_cache_ttl_sec"] === "number"
      && Number.isFinite(record["semantic_cache_ttl_sec"])
      && record["semantic_cache_ttl_sec"] >= 10
      ? Math.min(86400 * 30, Math.trunc(record["semantic_cache_ttl_sec"]))
      : 3600,
    semantic_cache_threshold: typeof record["semantic_cache_threshold"] === "number"
      && Number.isFinite(record["semantic_cache_threshold"])
      ? Math.max(0.5, Math.min(0.999, record["semantic_cache_threshold"]))
      : 0.88,
    providers,
  };
}

export function isAiModelAllowed(model: string, allowedModels: readonly string[]): boolean {
  if (allowedModels.length === 0) return true;
  for (const pattern of allowedModels) {
    if (pattern === "*" || pattern === model) return true;
    if (pattern.endsWith("*")) {
      const prefix = pattern.slice(0, -1);
      if (model.startsWith(prefix)) return true;
    }
  }
  return false;
}

export function evaluateAiBudget(
  usage: ProjectAiUsageSummary,
  config: ProjectAiGatewayConfig,
): { allowed: true } | { allowed: false; reason: string } {
  if (config.daily_token_budget !== null && usage.daily.total_tokens >= config.daily_token_budget) {
    return {
      allowed: false,
      reason: `Daily AI token budget exceeded (${usage.daily.total_tokens}/${config.daily_token_budget})`,
    };
  }
  if (config.monthly_token_budget !== null && usage.monthly.total_tokens >= config.monthly_token_budget) {
    return {
      allowed: false,
      reason: `Monthly AI token budget exceeded (${usage.monthly.total_tokens}/${config.monthly_token_budget})`,
    };
  }
  if (
    config.daily_cost_microunits_budget !== null
    && usage.daily.cost_microunits >= config.daily_cost_microunits_budget
  ) {
    return {
      allowed: false,
      reason: `Daily AI cost budget exceeded (${usage.daily.cost_microunits}/${config.daily_cost_microunits_budget} microunits)`,
    };
  }
  if (
    config.monthly_cost_microunits_budget !== null
    && usage.monthly.cost_microunits >= config.monthly_cost_microunits_budget
  ) {
    return {
      allowed: false,
      reason: `Monthly AI cost budget exceeded (${usage.monthly.cost_microunits}/${config.monthly_cost_microunits_budget} microunits)`,
    };
  }
  return { allowed: true };
}

export function resolveProviderCandidates(
  config: ProjectAiGatewayConfig,
  requestedProvider?: string,
): AiProviderRouteConfig[] {
  const names: string[] = [];
  if (requestedProvider) {
    if (!config.providers[requestedProvider]) {
      throw new ValidationError(`Unknown AI provider '${requestedProvider}' for project`);
    }
    names.push(requestedProvider);
  } else {
    names.push(config.default_provider);
  }
  for (const fb of config.fallback_providers) {
    if (!names.includes(fb) && config.providers[fb]) {
      names.push(fb);
    }
  }
  return names.map((name) => config.providers[name]).filter((item): item is AiProviderRouteConfig => Boolean(item));
}

function buildAnthropicMessagesBody(input: ChatCompletionRequestInput, model: string): Record<string, unknown> {
  const systemParts: string[] = [];
  const messages: Array<{ role: "user" | "assistant"; content: unknown }> = [];
  for (const msg of input.messages) {
    const role = typeof msg["role"] === "string" ? msg["role"] : "user";
    const content = msg["content"];
    if (role === "system") {
      if (typeof content === "string" && content.trim()) systemParts.push(content);
      continue;
    }
    messages.push({
      role: role === "assistant" ? "assistant" : "user",
      content: content ?? "",
    });
  }
  return {
    model,
    messages,
    max_tokens: input.max_tokens ?? 1024,
    ...(systemParts.length > 0 ? { system: systemParts.join("\n\n") } : {}),
    ...(input.temperature !== undefined ? { temperature: input.temperature } : {}),
    ...(input.top_p !== undefined ? { top_p: input.top_p } : {}),
    ...(input.stream ? { stream: true } : {}),
  };
}

function normalizeAnthropicResponseToOpenAi(raw: RecordValue, model: string, requestId: string): RecordValue {
  const contentBlocks = Array.isArray(raw["content"]) ? raw["content"] : [];
  const textContent = contentBlocks
    .map((block) => asRecord(block))
    .filter((block) => block["type"] === "text" && typeof block["text"] === "string")
    .map((block) => String(block["text"]))
    .join("");
  const usageRecord = asRecord(raw["usage"]);
  const promptTokens = typeof usageRecord["input_tokens"] === "number" ? usageRecord["input_tokens"] : null;
  const completionTokens = typeof usageRecord["output_tokens"] === "number" ? usageRecord["output_tokens"] : null;
  const totalTokens = promptTokens !== null || completionTokens !== null
    ? (promptTokens ?? 0) + (completionTokens ?? 0)
    : null;

  return {
    id: typeof raw["id"] === "string" ? raw["id"] : requestId,
    object: "chat.completion",
    created: Math.floor(Date.now() / 1000),
    model: typeof raw["model"] === "string" ? raw["model"] : model,
    choices: [
      {
        index: 0,
        message: { role: "assistant", content: textContent },
        finish_reason: raw["stop_reason"] === "end_turn" ? "stop" : (raw["stop_reason"] ?? "stop"),
      },
    ],
    usage: {
      prompt_tokens: promptTokens,
      completion_tokens: completionTokens,
      total_tokens: totalTokens,
    },
  };
}

async function assertSafeAiEndpointUrl(
  urlValue: string,
  allowPrivateAddresses: boolean,
): Promise<string> {
  const validated = validateOutboundHttpUrl(urlValue, { allowPrivateAddresses });
  if (!validated.ok) {
    throw new AppError(validated.error, 403, "EGRESS_POLICY_DENIED");
  }
  const url = new URL(validated.url);
  if (!allowPrivateAddresses) {
    const rawHost = url.hostname.startsWith("[") && url.hostname.endsWith("]")
      ? url.hostname.slice(1, -1)
      : url.hostname;
    const candidates = isIP(rawHost)
      ? [{ address: rawHost }]
      : await lookup(rawHost, { all: true, verbatim: true });
    if (candidates.length === 0 || candidates.some((item) => isBlockedOutboundAddress(item.address))) {
      throw new AppError(
        "AI provider host resolves to a blocked private or local address",
        403,
        "EGRESS_POLICY_DENIED",
      );
    }
  }
  return validated.url;
}

export interface ProjectAiGatewayDependencies {
  db?: SQL;
  findProject?: (ref: string) => Promise<Project | null>;
  updateProjectConfig?: (ref: string, config: Record<string, unknown>) => Promise<Project | null>;
  upsertSecret?: (projectRef: string, name: string, value: string) => Promise<unknown>;
  readSecret?: (projectRef: string, name: string) => Promise<string | null>;
  hasSecret?: (projectRef: string, name: string) => Promise<boolean>;
  evaluateEgress?: (projectRef: string, url: string) => Promise<{ url: string; bypassAllowed: boolean }>;
  fetcher?: typeof fetch;
  recordUsage?: (entry: AiUsage) => Promise<boolean>;
  summarizeUsage?: (projectRef: string) => Promise<ProjectAiUsageSummary>;
  listUsage?: (projectRef: string, limit?: number) => Promise<unknown[]>;
  checkMeteringEntitlement?: (
    projectRef: string,
    input: { subject_id: string; feature_key: string; quantity?: number },
  ) => Promise<Pick<EntitlementDecision, "allowed" | "remaining" | "limit">>;
  recordMeteringUsage?: (
    projectRef: string,
    input: {
      subject_id: string;
      feature_key: string;
      quantity: number;
      idempotency_key?: string;
      metadata?: Record<string, unknown>;
    },
  ) => Promise<unknown>;
  now?: () => number;
}

export class ProjectAiGatewayService {
  private readonly schemaReadyByDb = new WeakMap<object, Promise<void>>();
  private readonly deps: ProjectAiGatewayDependencies;

  constructor(deps: ProjectAiGatewayDependencies = {}) {
    this.deps = deps;
  }

  private get db(): SQL {
    return this.deps.db ?? sql;
  }

  async ensurePhase2Schema(): Promise<void> {
    const existing = this.schemaReadyByDb.get(this.db);
    if (existing) {
      await existing;
      return;
    }
    const init = this.db.unsafe(`
      CREATE TABLE IF NOT EXISTS project_ai_semantic_cache (
        id text PRIMARY KEY,
        project_ref text NOT NULL,
        model text NOT NULL,
        prompt_text text NOT NULL,
        vector_json jsonb NOT NULL,
        response_json jsonb NOT NULL,
        hits integer NOT NULL DEFAULT 0,
        expires_at timestamptz NOT NULL,
        created_at timestamptz NOT NULL DEFAULT clock_timestamp()
      );
      CREATE INDEX IF NOT EXISTS idx_proj_ai_semcache_lookup
        ON project_ai_semantic_cache (project_ref, model, expires_at DESC);

      CREATE TABLE IF NOT EXISTS project_ai_prompts (
        project_ref text NOT NULL,
        name text NOT NULL,
        version integer NOT NULL DEFAULT 1,
        description text,
        template text NOT NULL,
        system_prompt text,
        model_override text,
        variables jsonb NOT NULL DEFAULT '[]'::jsonb,
        rollout_percentage integer NOT NULL DEFAULT 100,
        canary_template text,
        updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
        PRIMARY KEY (project_ref, name)
      );

      CREATE TABLE IF NOT EXISTS project_ai_prompt_versions (
        id text PRIMARY KEY,
        project_ref text NOT NULL,
        name text NOT NULL,
        version integer NOT NULL,
        description text,
        template text NOT NULL,
        system_prompt text,
        model_override text,
        variables jsonb NOT NULL DEFAULT '[]'::jsonb,
        rollout_percentage integer NOT NULL DEFAULT 100,
        canary_template text,
        created_at timestamptz NOT NULL DEFAULT clock_timestamp()
      );
      CREATE INDEX IF NOT EXISTS idx_proj_ai_prompt_hist
        ON project_ai_prompt_versions (project_ref, name, version DESC);
    `).then(() => undefined).catch((err: unknown) => {
      this.schemaReadyByDb.delete(this.db);
      throw err;
    });
    this.schemaReadyByDb.set(this.db, init);
    await init;
  }

  private async getProjectOrThrow(projectRef: string): Promise<Project> {
    const project = this.deps.findProject
      ? await this.deps.findProject(projectRef)
      : await projectRepository.findByRef(projectRef);
    if (!project) throw new NotFoundError("Project", projectRef);
    return project;
  }

  private async upsertSecret(projectRef: string, name: string, value: string): Promise<void> {
    if (this.deps.upsertSecret) {
      await this.deps.upsertSecret(projectRef, name, value);
      return;
    }
    await projectControlSecretsService.upsert(projectRef, "ai-provider", name, value);
  }

  private async readSecret(projectRef: string, name: string): Promise<string | null> {
    if (this.deps.readSecret) {
      return await this.deps.readSecret(projectRef, name);
    }
    return await readManagedControlSecret(this.db, {
      projectRef,
      scope: "ai-provider",
      name,
    });
  }

  private async hasSecret(projectRef: string, name: string): Promise<boolean> {
    if (this.deps.hasSecret) {
      return await this.deps.hasSecret(projectRef, name);
    }
    const status = await projectControlSecretsService.getStatus(projectRef, "ai-provider", name);
    return status.configured;
  }

  private async evaluateOutboundTarget(projectRef: string, targetUrl: string): Promise<string> {
    if (this.deps.evaluateEgress) {
      const evaluated = await this.deps.evaluateEgress(projectRef, targetUrl);
      return await assertSafeAiEndpointUrl(evaluated.url, evaluated.bypassAllowed);
    }
    try {
      const [policy, decision] = await Promise.all([
        egressProxyService.getPolicy(projectRef),
        egressProxyService.evaluateUrl(projectRef, "ai_gateway", targetUrl),
      ]);
      if (!decision.allowed) {
        throw new AppError(decision.reason, 403, decision.code);
      }
      return await assertSafeAiEndpointUrl(decision.url, policy.allow_private_addresses);
    } catch (error: unknown) {
      if (error instanceof EgressPolicyError) {
        throw new AppError(error.message, error.statusCode, error.code);
      }
      throw error;
    }
  }

  private async persistUsage(entry: AiUsage): Promise<void> {
    if (this.deps.recordUsage) {
      await this.deps.recordUsage(entry);
      return;
    }
    await recordAiUsage(entry, this.db);
  }

  private async getSummary(projectRef: string): Promise<ProjectAiUsageSummary> {
    if (this.deps.summarizeUsage) {
      return await this.deps.summarizeUsage(projectRef);
    }
    return await summarizeProjectAiUsage(projectRef, this.db);
  }

  private async countRecentRequests(projectRef: string): Promise<number> {
    await ensureAiUsageSchema(this.db);
    const cutoff = new Date((this.deps.now ? this.deps.now() : Date.now()) - 60_000).toISOString();
    const [row] = await this.db`
      SELECT COUNT(*)::int AS count
      FROM ai_usage_ledger
      WHERE project_ref = ${projectRef}
        AND created_at >= ${cutoff}::timestamptz
    `;
    return Number(row?.count ?? 0);
  }

  async getConfigStatus(projectRef: string): Promise<ProjectAiGatewayStatus> {
    const project = await this.getProjectOrThrow(projectRef);
    const projectConfig = normalizeProjectConfig(project.config);
    const config = normalizeProjectAiGatewayConfig(projectConfig["ai_gateway"]);
    const providerList = await Promise.all(
      Object.values(config.providers).map(async (provider) => ({
        ...provider,
        secret_configured: await this.hasSecret(projectRef, provider.secret_name),
      })),
    );
    const usage = await this.getSummary(projectRef);
    return {
      project_ref: projectRef,
      config,
      providers: providerList,
      usage,
    };
  }

  async updateConfig(
    projectRef: string,
    patch: ProjectAiGatewayConfigPatch,
  ): Promise<ProjectAiGatewayStatus> {
    const project = await this.getProjectOrThrow(projectRef);
    const existingProjectConfig = normalizeProjectConfig(project.config);
    const current = normalizeProjectAiGatewayConfig(existingProjectConfig["ai_gateway"]);

    const mergedProviders: Record<string, Record<string, unknown>> = {};
    for (const [name, route] of Object.entries(current.providers)) {
      mergedProviders[name] = { ...route };
    }
    const secretsToWrite: Array<[string, string]> = [];

    if (patch.providers) {
      for (const [rawName, routePatch] of Object.entries(patch.providers)) {
        const name = rawName.trim();
        if (!name) continue;
        if (routePatch === null) {
          delete mergedProviders[name];
          continue;
        }
        const existingRoute = mergedProviders[name] ?? {};
        const secretName = asTrimmedString(routePatch.secret_name)
          ?? asTrimmedString(existingRoute["secret_name"])
          ?? defaultSecretName(name);
        if (routePatch.base_url) {
          const check = validateOutboundHttpUrl(routePatch.base_url, { allowPrivateAddresses: true });
          if (!check.ok) throw new ValidationError(`Invalid provider '${name}' base_url: ${check.error}`);
        }
        mergedProviders[name] = {
          ...existingRoute,
          name,
          kind: routePatch.kind ?? existingRoute["kind"] ?? "openai",
          base_url: routePatch.base_url ?? existingRoute["base_url"],
          default_model: routePatch.default_model ?? existingRoute["default_model"],
          secret_name: secretName,
          input_microunits_per_million: routePatch.input_microunits_per_million !== undefined
            ? routePatch.input_microunits_per_million
            : existingRoute["input_microunits_per_million"],
          output_microunits_per_million: routePatch.output_microunits_per_million !== undefined
            ? routePatch.output_microunits_per_million
            : existingRoute["output_microunits_per_million"],
          pricing_revision: routePatch.pricing_revision ?? existingRoute["pricing_revision"],
        };
        if (typeof routePatch.api_key === "string" && routePatch.api_key.trim().length > 0) {
          secretsToWrite.push([secretName, routePatch.api_key.trim()]);
        }
      }
    }

    const nextConfig = normalizeProjectAiGatewayConfig({
      enabled: patch.enabled ?? current.enabled,
      default_provider: patch.default_provider ?? current.default_provider,
      default_model: patch.default_model ?? current.default_model,
      fallback_providers: patch.fallback_providers ?? current.fallback_providers,
      allowed_models: patch.allowed_models ?? current.allowed_models,
      rpm_limit: patch.rpm_limit ?? current.rpm_limit,
      daily_token_budget: patch.daily_token_budget !== undefined
        ? patch.daily_token_budget
        : current.daily_token_budget,
      monthly_token_budget: patch.monthly_token_budget !== undefined
        ? patch.monthly_token_budget
        : current.monthly_token_budget,
      daily_cost_microunits_budget: patch.daily_cost_microunits_budget !== undefined
        ? patch.daily_cost_microunits_budget
        : current.daily_cost_microunits_budget,
      monthly_cost_microunits_budget: patch.monthly_cost_microunits_budget !== undefined
        ? patch.monthly_cost_microunits_budget
        : current.monthly_cost_microunits_budget,
      redact_pii: patch.redact_pii !== undefined ? patch.redact_pii : Boolean(current.redact_pii),
      metering_feature_key: patch.metering_feature_key !== undefined
        ? patch.metering_feature_key
        : (current.metering_feature_key ?? null),
      metering_enforce_entitlement: patch.metering_enforce_entitlement !== undefined
        ? patch.metering_enforce_entitlement
        : Boolean(current.metering_enforce_entitlement),
      semantic_cache_enabled: patch.semantic_cache_enabled !== undefined
        ? patch.semantic_cache_enabled
        : Boolean(current.semantic_cache_enabled),
      semantic_cache_ttl_sec: patch.semantic_cache_ttl_sec !== undefined
        ? patch.semantic_cache_ttl_sec
        : current.semantic_cache_ttl_sec,
      semantic_cache_threshold: patch.semantic_cache_threshold !== undefined
        ? patch.semantic_cache_threshold
        : current.semantic_cache_threshold,
      providers: mergedProviders,
    });

    const mergedProjectConfig = {
      ...existingProjectConfig,
      ai_gateway: nextConfig,
    };
    if (this.deps.updateProjectConfig) {
      await this.deps.updateProjectConfig(projectRef, mergedProjectConfig);
    } else {
      await projectRepository.updateConfig(projectRef, mergedProjectConfig);
    }

    for (const [secretName, secretValue] of secretsToWrite) {
      await this.upsertSecret(projectRef, secretName, secretValue);
    }

    return await this.getConfigStatus(projectRef);
  }

  private async resolveProviderApiKey(
    projectRef: string,
    provider: AiProviderRouteConfig,
  ): Promise<string> {
    const projectSecret = await this.readSecret(projectRef, provider.secret_name);
    if (projectSecret) return projectSecret;
    if (provider.name === "openai" && appConfig.llmApiKey.trim()) {
      return appConfig.llmApiKey.trim();
    }
    throw new AppError(
      `AI provider '${provider.name}' API key secret ('${provider.secret_name}') is not configured`,
      400,
      "AI_PROVIDER_KEY_MISSING",
    );
  }

  private async preflightRequest(input: {
    projectRef: string;
    endpoint: string;
    requestedModel?: string;
    requestedProvider?: string;
    payloadForHash: unknown;
    subjectId?: string;
  }): Promise<{
    config: ProjectAiGatewayConfig;
    model: string;
    candidates: AiProviderRouteConfig[];
    inputHash: string;
    requestId: string;
  }> {
    const project = await this.getProjectOrThrow(input.projectRef);
    const projectConfig = normalizeProjectConfig(project.config);
    const config = normalizeProjectAiGatewayConfig(projectConfig["ai_gateway"]);
    if (!config.enabled) {
      throw new AppError("Project AI Gateway is disabled", 403, "AI_GATEWAY_DISABLED");
    }

    const candidates = resolveProviderCandidates(config, input.requestedProvider);
    const primaryProvider = candidates[0];
    const model = asTrimmedString(input.requestedModel)
      ?? primaryProvider?.default_model
      ?? config.default_model;

    if (!isAiModelAllowed(model, config.allowed_models)) {
      throw new AppError(`Model '${model}' is not in project allowed_models`, 403, "AI_MODEL_NOT_ALLOWED");
    }

    const requestId = `ai_${randomUUID().replace(/-/g, "")}`;
    const inputHash = hashAiInput(input.payloadForHash);

    if (
      config.metering_enforce_entitlement
      && config.metering_feature_key
      && asTrimmedString(input.subjectId)
    ) {
      const checker = this.deps.checkMeteringEntitlement
        ? this.deps.checkMeteringEntitlement
        : (ref: string, opts: { subject_id: string; feature_key: string; quantity?: number }) =>
            tenantMeteringService.checkEntitlement(ref, opts);
      const entitlement = await checker(input.projectRef, {
        subject_id: asTrimmedString(input.subjectId)!,
        feature_key: config.metering_feature_key,
        quantity: 1,
      });
      if (!entitlement.allowed) {
        throw new AppError(
          `Subject '${input.subjectId}' exhausted entitlement '${config.metering_feature_key}'`,
          429,
          "AI_SUBJECT_QUOTA_EXCEEDED",
        );
      }
    }

    const recentCount = await this.countRecentRequests(input.projectRef);
    if (recentCount >= config.rpm_limit) {
      await this.persistUsage({
        requestId,
        projectRef: input.projectRef,
        provider: primaryProvider?.name ?? config.default_provider,
        model,
        endpoint: input.endpoint,
        status: "budget_exceeded",
        latencyMs: 0,
        errorCode: "AI_RATE_LIMITED",
        inputHash,
      });
      throw new AppError(
        `Project AI Gateway RPM limit exceeded (${config.rpm_limit}/min)`,
        429,
        "AI_RATE_LIMITED",
      );
    }

    const summary = await this.getSummary(input.projectRef);
    const budget = evaluateAiBudget(summary, config);
    if (!budget.allowed) {
      await this.persistUsage({
        requestId,
        projectRef: input.projectRef,
        provider: primaryProvider?.name ?? config.default_provider,
        model,
        endpoint: input.endpoint,
        status: "budget_exceeded",
        latencyMs: 0,
        errorCode: "AI_BUDGET_EXCEEDED",
        inputHash,
      });
      throw new AppError(budget.reason, 429, "AI_BUDGET_EXCEEDED");
    }

    return { config, model, candidates, inputHash, requestId };
  }

  private async recordSubjectMetering(input: {
    projectRef: string;
    config: ProjectAiGatewayConfig;
    subjectId?: string;
    requestId: string;
    model: string;
    provider: string;
    totalTokens: number | null;
  }): Promise<void> {
    const subjectId = asTrimmedString(input.subjectId);
    const featureKey = input.config.metering_feature_key;
    if (!subjectId || !featureKey) return;
    const qty = input.totalTokens !== null && input.totalTokens > 0 ? input.totalTokens : 1;
    const recorder = this.deps.recordMeteringUsage
      ? this.deps.recordMeteringUsage
      : (
          ref: string,
          ev: { subject_id: string; feature_key: string; quantity: number; idempotency_key?: string; metadata?: Record<string, unknown> },
        ) => tenantMeteringService.recordUsage(ref, ev);
    await recorder(input.projectRef, {
      subject_id: subjectId,
      feature_key: featureKey,
      quantity: qty,
      idempotency_key: input.requestId,
      metadata: { model: input.model, provider: input.provider },
    }).catch(() => undefined);
  }

  async chatCompletions(projectRef: string, input: ChatCompletionRequestInput): Promise<Response> {
    if (!Array.isArray(input.messages) || input.messages.length === 0) {
      throw new ValidationError("messages must be a non-empty array");
    }

    const preflight = await this.preflightRequest({
      projectRef,
      endpoint: "/chat/completions",
      requestedModel: input.model,
      requestedProvider: input.provider,
      payloadForHash: { model: input.model, messages: input.messages, stream: Boolean(input.stream) },
      subjectId: input.subject_id,
    });

    const semanticCacheActive = Boolean(preflight.config.semantic_cache_enabled)
      && !input.stream
      && !input.cache_bypass;
    const promptKeyText = semanticCacheActive ? flattenMessagesForSemanticCache(input.messages) : "";
    const promptVector = semanticCacheActive ? computeTextVector(promptKeyText) : null;

    if (semanticCacheActive && promptVector) {
      await this.ensurePhase2Schema();
      const nowIso = new Date(this.deps.now ? this.deps.now() : Date.now()).toISOString();
      const cachedRows = await this.db`
        SELECT id, vector_json, response_json
        FROM project_ai_semantic_cache
        WHERE project_ref = ${projectRef}
          AND model = ${preflight.model}
          AND expires_at > ${nowIso}::timestamptz
        ORDER BY created_at DESC
        LIMIT 100
      `;
      const threshold = preflight.config.semantic_cache_threshold ?? 0.88;
      let bestId: string | null = null;
      let bestScore = -1;
      let bestResponse: unknown = null;
      for (const row of cachedRows as unknown as Array<Record<string, unknown>>) {
        const vec = Array.isArray(row["vector_json"]) ? (row["vector_json"] as number[]) : [];
        const score = cosineSimilarity(promptVector, vec);
        if (score >= threshold && score > bestScore) {
          bestScore = score;
          bestId = String(row["id"]);
          bestResponse = row["response_json"];
        }
      }
      if (bestId && bestResponse) {
        await this.db`
          UPDATE project_ai_semantic_cache
          SET hits = hits + 1
          WHERE id = ${bestId}
        `.catch(() => undefined);
        return new Response(JSON.stringify(bestResponse), {
          status: 200,
          headers: {
            "content-type": "application/json; charset=utf-8",
            "x-supacloud-ai-provider": "semantic-cache",
            "x-supacloud-ai-request-id": preflight.requestId,
            "x-supacloud-ai-cache": "hit",
            "x-supacloud-ai-cache-similarity": bestScore.toFixed(4),
          },
        });
      }
    }

    const fetcher = this.deps.fetcher ?? fetch;
    const startedAt = this.deps.now ? this.deps.now() : Date.now();
    let lastError: AppError | null = null;

    for (let idx = 0; idx < preflight.candidates.length; idx += 1) {
      const candidate = preflight.candidates[idx]!;
      const hasNextFallback = idx < preflight.candidates.length - 1;
      const model = asTrimmedString(input.model) ?? candidate.default_model ?? preflight.model;
      const attemptRequestId = idx === 0 ? preflight.requestId : `${preflight.requestId}_fb${idx}`;

      const apiKey = await this.resolveProviderApiKey(projectRef, candidate);
      const isAnthropic = candidate.kind === "anthropic";
      const rawUrl = isAnthropic
        ? `${candidate.base_url}/messages`
        : `${candidate.base_url}/chat/completions`;
      const safeUrl = await this.evaluateOutboundTarget(projectRef, rawUrl);

      const effectiveMessages = preflight.config.redact_pii
        ? redactPiiValue(input.messages).redacted
        : input.messages;
      const upstreamBody = isAnthropic
        ? buildAnthropicMessagesBody({ ...input, messages: effectiveMessages }, model)
        : {
            ...(input.extra ?? {}),
            model,
            messages: effectiveMessages,
            ...(input.temperature !== undefined ? { temperature: input.temperature } : {}),
            ...(input.max_tokens !== undefined ? { max_tokens: input.max_tokens } : {}),
            ...(input.top_p !== undefined ? { top_p: input.top_p } : {}),
            ...(input.stream ? { stream: true, stream_options: { include_usage: true } } : {}),
          };

      const headers: Record<string, string> = {
        "content-type": "application/json",
      };
      if (isAnthropic) {
        headers["x-api-key"] = apiKey;
        headers["anthropic-version"] = "2023-06-01";
      } else {
        headers["authorization"] = `Bearer ${apiKey}`;
      }

      let upstreamResponse: Response;
      try {
        upstreamResponse = await fetcher(safeUrl, {
          method: "POST",
          headers,
          body: JSON.stringify(upstreamBody),
          redirect: "manual",
          signal: AbortSignal.timeout(60_000),
        });
      } catch (error: unknown) {
        const latencyMs = (this.deps.now ? this.deps.now() : Date.now()) - startedAt;
        await this.persistUsage({
          requestId: attemptRequestId,
          projectRef,
          provider: candidate.name,
          model,
          endpoint: safeUrl,
          status: "transport_error",
          latencyMs,
          errorCode: error instanceof Error ? error.name : "FETCH_ERROR",
          inputHash: preflight.inputHash,
        });
        lastError = new AppError(
          `Upstream AI provider '${candidate.name}' request failed`,
          502,
          "AI_UPSTREAM_TRANSPORT_ERROR",
        );
        if (hasNextFallback) continue;
        throw lastError;
      }

      if (!upstreamResponse.ok) {
        const latencyMs = (this.deps.now ? this.deps.now() : Date.now()) - startedAt;
        const errorText = await upstreamResponse.text().catch(() => "");
        await this.persistUsage({
          requestId: attemptRequestId,
          projectRef,
          provider: candidate.name,
          model,
          endpoint: safeUrl,
          status: "upstream_error",
          latencyMs,
          errorCode: `HTTP_${upstreamResponse.status}`,
          inputHash: preflight.inputHash,
        });
        if (hasNextFallback && RETRYABLE_UPSTREAM_STATUSES.has(upstreamResponse.status)) {
          lastError = new AppError(
            `Upstream AI provider '${candidate.name}' returned ${upstreamResponse.status}`,
            502,
            "AI_UPSTREAM_ERROR",
          );
          continue;
        }
        return new Response(errorText || JSON.stringify({ error: `Upstream returned ${upstreamResponse.status}` }), {
          status: upstreamResponse.status,
          headers: {
            "content-type": upstreamResponse.headers.get("content-type") ?? "application/json",
            "x-supacloud-ai-provider": candidate.name,
            "x-supacloud-ai-request-id": attemptRequestId,
          },
        });
      }

      if (input.stream && upstreamResponse.body) {
        const meteredStream = createSseUsageMeteringStream(upstreamResponse.body, async (result) => {
          const latencyMs = (this.deps.now ? this.deps.now() : Date.now()) - startedAt;
          const costMicrounits = calculateAiCostMicrounits(
            result.usage,
            candidate.input_microunits_per_million,
            candidate.output_microunits_per_million,
          );
          await this.persistUsage({
            requestId: attemptRequestId,
            projectRef,
            provider: candidate.name,
            model,
            endpoint: safeUrl,
            status: result.status,
            promptTokens: result.usage?.promptTokens ?? null,
            completionTokens: result.usage?.completionTokens ?? null,
            totalTokens: result.usage?.totalTokens ?? null,
            latencyMs,
            costMicrounits,
            pricingRevision: candidate.pricing_revision ?? null,
            errorCode: result.errorCode ?? null,
            inputHash: preflight.inputHash,
          });
          await this.recordSubjectMetering({
            projectRef,
            config: preflight.config,
            subjectId: input.subject_id,
            requestId: attemptRequestId,
            model,
            provider: candidate.name,
            totalTokens: result.usage?.totalTokens ?? null,
          });
        });
        return new Response(meteredStream, {
          status: 200,
          headers: {
            "content-type": "text/event-stream; charset=utf-8",
            "cache-control": "no-cache",
            "x-supacloud-ai-provider": candidate.name,
            "x-supacloud-ai-request-id": attemptRequestId,
          },
        });
      }

      const rawJson = (await upstreamResponse.json().catch(() => ({}))) as RecordValue;
      const normalizedJson = isAnthropic
        ? normalizeAnthropicResponseToOpenAi(rawJson, model, attemptRequestId)
        : rawJson;
      const usage = extractAiTokenUsage(normalizedJson) ?? extractAiTokenUsage(rawJson);
      const latencyMs = (this.deps.now ? this.deps.now() : Date.now()) - startedAt;
      const costMicrounits = calculateAiCostMicrounits(
        usage,
        candidate.input_microunits_per_million,
        candidate.output_microunits_per_million,
      );

      await this.persistUsage({
        requestId: attemptRequestId,
        projectRef,
        provider: candidate.name,
        model,
        endpoint: safeUrl,
        status: "succeeded",
        promptTokens: usage?.promptTokens ?? null,
        completionTokens: usage?.completionTokens ?? null,
        totalTokens: usage?.totalTokens ?? null,
        latencyMs,
        costMicrounits,
        pricingRevision: candidate.pricing_revision ?? null,
        inputHash: preflight.inputHash,
      });
      await this.recordSubjectMetering({
        projectRef,
        config: preflight.config,
        subjectId: input.subject_id,
        requestId: attemptRequestId,
        model,
        provider: candidate.name,
        totalTokens: usage?.totalTokens ?? null,
      });

      if (semanticCacheActive && promptVector) {
        const cacheTtlSec = preflight.config.semantic_cache_ttl_sec ?? 3600;
        const expiresAt = new Date((this.deps.now ? this.deps.now() : Date.now()) + cacheTtlSec * 1000).toISOString();
        await this.db`
          INSERT INTO project_ai_semantic_cache (
            id, project_ref, model, prompt_text, vector_json, response_json, expires_at
          )
          VALUES (
            ${randomUUID()}, ${projectRef}, ${model}, ${promptKeyText},
            ${JSON.stringify(promptVector)}::text::jsonb, ${JSON.stringify(normalizedJson)}::text::jsonb,
            ${expiresAt}::timestamptz
          )
        `.catch(() => undefined);
      }

      return new Response(JSON.stringify(normalizedJson), {
        status: 200,
        headers: {
          "content-type": "application/json; charset=utf-8",
          "x-supacloud-ai-provider": candidate.name,
          "x-supacloud-ai-request-id": attemptRequestId,
          ...(semanticCacheActive ? { "x-supacloud-ai-cache": "miss" } : {}),
        },
      });
    }

    throw lastError ?? new AppError("All AI providers failed", 502, "AI_UPSTREAM_ERROR");
  }

  async embeddings(projectRef: string, input: EmbeddingsRequestInput): Promise<Response> {
    if (
      input.input === undefined
      || input.input === null
      || (typeof input.input === "string" && input.input.length === 0)
      || (Array.isArray(input.input) && input.input.length === 0)
    ) {
      throw new ValidationError("embeddings input must not be empty");
    }

    const preflight = await this.preflightRequest({
      projectRef,
      endpoint: "/embeddings",
      requestedModel: input.model ?? "text-embedding-3-small",
      requestedProvider: input.provider,
      payloadForHash: { model: input.model, input: input.input },
      subjectId: input.subject_id,
    });

    const candidates = preflight.candidates.filter((c) => c.kind !== "anthropic");
    if (candidates.length === 0) {
      throw new ValidationError("No configured AI provider supports embeddings");
    }

    const fetcher = this.deps.fetcher ?? fetch;
    const startedAt = this.deps.now ? this.deps.now() : Date.now();
    let lastError: AppError | null = null;

    for (let idx = 0; idx < candidates.length; idx += 1) {
      const candidate = candidates[idx]!;
      const hasNextFallback = idx < candidates.length - 1;
      const model = asTrimmedString(input.model) ?? "text-embedding-3-small";
      const attemptRequestId = idx === 0 ? preflight.requestId : `${preflight.requestId}_fb${idx}`;
      const apiKey = await this.resolveProviderApiKey(projectRef, candidate);
      const safeUrl = await this.evaluateOutboundTarget(projectRef, `${candidate.base_url}/embeddings`);

      let upstreamResponse: Response;
      try {
        upstreamResponse = await fetcher(safeUrl, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${apiKey}`,
          },
          body: JSON.stringify({
            model,
            input: preflight.config.redact_pii ? redactPiiValue(input.input).redacted : input.input,
            ...(input.dimensions !== undefined ? { dimensions: input.dimensions } : {}),
            ...(input.encoding_format !== undefined ? { encoding_format: input.encoding_format } : {}),
          }),
          redirect: "manual",
          signal: AbortSignal.timeout(60_000),
        });
      } catch (error: unknown) {
        const latencyMs = (this.deps.now ? this.deps.now() : Date.now()) - startedAt;
        await this.persistUsage({
          requestId: attemptRequestId,
          projectRef,
          provider: candidate.name,
          model,
          endpoint: safeUrl,
          status: "transport_error",
          latencyMs,
          errorCode: error instanceof Error ? error.name : "FETCH_ERROR",
          inputHash: preflight.inputHash,
        });
        lastError = new AppError("Upstream AI embeddings request failed", 502, "AI_UPSTREAM_TRANSPORT_ERROR");
        if (hasNextFallback) continue;
        throw lastError;
      }

      if (!upstreamResponse.ok) {
        const latencyMs = (this.deps.now ? this.deps.now() : Date.now()) - startedAt;
        const errorText = await upstreamResponse.text().catch(() => "");
        await this.persistUsage({
          requestId: attemptRequestId,
          projectRef,
          provider: candidate.name,
          model,
          endpoint: safeUrl,
          status: "upstream_error",
          latencyMs,
          errorCode: `HTTP_${upstreamResponse.status}`,
          inputHash: preflight.inputHash,
        });
        if (hasNextFallback && RETRYABLE_UPSTREAM_STATUSES.has(upstreamResponse.status)) {
          lastError = new AppError(`Upstream returned ${upstreamResponse.status}`, 502, "AI_UPSTREAM_ERROR");
          continue;
        }
        return new Response(errorText || JSON.stringify({ error: `Upstream returned ${upstreamResponse.status}` }), {
          status: upstreamResponse.status,
          headers: {
            "content-type": upstreamResponse.headers.get("content-type") ?? "application/json",
            "x-supacloud-ai-provider": candidate.name,
            "x-supacloud-ai-request-id": attemptRequestId,
          },
        });
      }

      const rawJson = (await upstreamResponse.json().catch(() => ({}))) as RecordValue;
      const usage = extractAiTokenUsage(rawJson);
      const latencyMs = (this.deps.now ? this.deps.now() : Date.now()) - startedAt;
      const costMicrounits = calculateAiCostMicrounits(
        usage,
        candidate.input_microunits_per_million,
        candidate.output_microunits_per_million,
      );

      await this.persistUsage({
        requestId: attemptRequestId,
        projectRef,
        provider: candidate.name,
        model,
        endpoint: safeUrl,
        status: "succeeded",
        promptTokens: usage?.promptTokens ?? null,
        completionTokens: usage?.completionTokens ?? null,
        totalTokens: usage?.totalTokens ?? null,
        latencyMs,
        costMicrounits,
        pricingRevision: candidate.pricing_revision ?? null,
        inputHash: preflight.inputHash,
      });
      await this.recordSubjectMetering({
        projectRef,
        config: preflight.config,
        subjectId: input.subject_id,
        requestId: attemptRequestId,
        model,
        provider: candidate.name,
        totalTokens: usage?.totalTokens ?? null,
      });

      return new Response(JSON.stringify(rawJson), {
        status: 200,
        headers: {
          "content-type": "application/json; charset=utf-8",
          "x-supacloud-ai-provider": candidate.name,
          "x-supacloud-ai-request-id": attemptRequestId,
        },
      });
    }

    throw lastError ?? new AppError("All AI embedding providers failed", 502, "AI_UPSTREAM_ERROR");
  }

  async getUsageReport(
    projectRef: string,
    limit = 100,
  ): Promise<{ summary: ProjectAiUsageSummary; entries: unknown[] }> {
    await this.getProjectOrThrow(projectRef);
    const [summary, entries] = await Promise.all([
      this.getSummary(projectRef),
      this.deps.listUsage
        ? this.deps.listUsage(projectRef, limit)
        : listProjectAiUsage(projectRef, limit, this.db),
    ]);
    return { summary, entries };
  }

  async clearSemanticCache(projectRef: string, model?: string): Promise<{ cleared: number }> {
    await this.getProjectOrThrow(projectRef);
    await this.ensurePhase2Schema();
    const deleted = (await this.db`
      DELETE FROM project_ai_semantic_cache
      WHERE project_ref = ${projectRef}
        AND (${model ?? null}::text IS NULL OR model = ${model ?? null})
      RETURNING id
    `) as unknown as Array<Record<string, unknown>>;
    return { cleared: deleted.length };
  }

  private validatePromptName(raw: string): string {
    const clean = raw?.trim();
    if (!clean || !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/.test(clean)) {
      throw new ValidationError("Prompt name must match ^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$");
    }
    return clean;
  }

  private mapPromptRow(row: Record<string, unknown>) {
    return {
      project_ref: String(row["project_ref"]),
      name: String(row["name"]),
      version: Number(row["version"] ?? 1),
      description: typeof row["description"] === "string" ? row["description"] : null,
      template: String(row["template"] ?? ""),
      system_prompt: typeof row["system_prompt"] === "string" ? row["system_prompt"] : null,
      model_override: typeof row["model_override"] === "string" ? row["model_override"] : null,
      variables: Array.isArray(row["variables"]) ? (row["variables"] as string[]) : [],
      rollout_percentage: Number(row["rollout_percentage"] ?? 100),
      canary_template: typeof row["canary_template"] === "string" ? row["canary_template"] : null,
      updated_at: new Date((row["updated_at"] as string | number | Date) ?? Date.now()).toISOString(),
    };
  }

  async listPrompts(projectRef: string) {
    await this.getProjectOrThrow(projectRef);
    await this.ensurePhase2Schema();
    const rows = await this.db`
      SELECT * FROM project_ai_prompts
      WHERE project_ref = ${projectRef}
      ORDER BY name ASC
    `;
    return (rows as unknown as Array<Record<string, unknown>>).map((r) => this.mapPromptRow(r));
  }

  async upsertPrompt(
    projectRef: string,
    rawName: string,
    input: {
      template: string;
      description?: string | null;
      system_prompt?: string | null;
      model_override?: string | null;
      variables?: string[];
      rollout_percentage?: number;
      canary_template?: string | null;
    },
  ) {
    await this.getProjectOrThrow(projectRef);
    await this.ensurePhase2Schema();
    const name = this.validatePromptName(rawName);
    if (!input.template || typeof input.template !== "string") {
      throw new ValidationError("Prompt template must be non-empty string");
    }
    const existingRows = await this.db`
      SELECT version FROM project_ai_prompts
      WHERE project_ref = ${projectRef} AND name = ${name}
      LIMIT 1
    `;
    const nextVersion = Number((existingRows[0] as Record<string, unknown> | undefined)?.["version"] ?? 0) + 1;
    const rollout = Math.max(0, Math.min(100, Math.trunc(input.rollout_percentage ?? 100)));
    const variables = input.variables ?? [];

    const upserted = await this.db`
      INSERT INTO project_ai_prompts (
        project_ref, name, version, description, template, system_prompt,
        model_override, variables, rollout_percentage, canary_template, updated_at
      )
      VALUES (
        ${projectRef}, ${name}, ${nextVersion}, ${input.description ?? null}, ${input.template},
        ${input.system_prompt ?? null}, ${input.model_override ?? null}, ${JSON.stringify(variables)}::text::jsonb,
        ${rollout}, ${input.canary_template ?? null}, NOW()
      )
      ON CONFLICT (project_ref, name)
      DO UPDATE SET
        version = EXCLUDED.version,
        description = EXCLUDED.description,
        template = EXCLUDED.template,
        system_prompt = EXCLUDED.system_prompt,
        model_override = EXCLUDED.model_override,
        variables = EXCLUDED.variables,
        rollout_percentage = EXCLUDED.rollout_percentage,
        canary_template = EXCLUDED.canary_template,
        updated_at = NOW()
      RETURNING *
    `;

    await this.db`
      INSERT INTO project_ai_prompt_versions (
        id, project_ref, name, version, description, template, system_prompt,
        model_override, variables, rollout_percentage, canary_template
      )
      VALUES (
        ${randomUUID()}, ${projectRef}, ${name}, ${nextVersion}, ${input.description ?? null},
        ${input.template}, ${input.system_prompt ?? null}, ${input.model_override ?? null},
        ${JSON.stringify(variables)}::text::jsonb, ${rollout}, ${input.canary_template ?? null}
      )
    `;

    return this.mapPromptRow((upserted[0] as Record<string, unknown>) ?? {});
  }

  async getPromptHistory(projectRef: string, rawName: string, limit = 20) {
    await this.getProjectOrThrow(projectRef);
    await this.ensurePhase2Schema();
    const name = this.validatePromptName(rawName);
    const bounded = Math.max(1, Math.min(100, Math.trunc(limit)));
    const rows = await this.db`
      SELECT * FROM project_ai_prompt_versions
      WHERE project_ref = ${projectRef} AND name = ${name}
      ORDER BY version DESC
      LIMIT ${bounded}
    `;
    return (rows as unknown as Array<Record<string, unknown>>).map((row) => ({
      version: Number(row["version"]),
      description: typeof row["description"] === "string" ? row["description"] : null,
      template: String(row["template"]),
      system_prompt: typeof row["system_prompt"] === "string" ? row["system_prompt"] : null,
      model_override: typeof row["model_override"] === "string" ? row["model_override"] : null,
      variables: Array.isArray(row["variables"]) ? (row["variables"] as string[]) : [],
      rollout_percentage: Number(row["rollout_percentage"] ?? 100),
      canary_template: typeof row["canary_template"] === "string" ? row["canary_template"] : null,
      created_at: new Date((row["created_at"] as string | number | Date) ?? Date.now()).toISOString(),
    }));
  }

  async rollbackPrompt(projectRef: string, rawName: string, version: number) {
    await this.getProjectOrThrow(projectRef);
    await this.ensurePhase2Schema();
    const name = this.validatePromptName(rawName);
    const rows = await this.db`
      SELECT * FROM project_ai_prompt_versions
      WHERE project_ref = ${projectRef} AND name = ${name} AND version = ${version}
      LIMIT 1
    `;
    const snap = rows[0] as Record<string, unknown> | undefined;
    if (!snap) throw new NotFoundError("AI prompt version", `${name}@v${version}`);
    return await this.upsertPrompt(projectRef, name, {
      description: typeof snap["description"] === "string" ? snap["description"] : null,
      template: String(snap["template"]),
      system_prompt: typeof snap["system_prompt"] === "string" ? snap["system_prompt"] : null,
      model_override: typeof snap["model_override"] === "string" ? snap["model_override"] : null,
      variables: Array.isArray(snap["variables"]) ? (snap["variables"] as string[]) : [],
      rollout_percentage: Number(snap["rollout_percentage"] ?? 100),
      canary_template: typeof snap["canary_template"] === "string" ? snap["canary_template"] : null,
    });
  }

  async deletePrompt(projectRef: string, rawName: string): Promise<{ deleted: boolean; name: string }> {
    await this.getProjectOrThrow(projectRef);
    await this.ensurePhase2Schema();
    const name = this.validatePromptName(rawName);
    const rows = await this.db`
      DELETE FROM project_ai_prompts
      WHERE project_ref = ${projectRef} AND name = ${name}
      RETURNING name
    `;
    if (rows.length === 0) throw new NotFoundError("AI prompt", name);
    return { deleted: true, name };
  }

  async renderPrompt(
    projectRef: string,
    rawName: string,
    variables: Record<string, unknown> = {},
    subjectKey?: string,
  ): Promise<{
    name: string;
    version: number;
    variant: "primary" | "canary";
    model_override: string | null;
    system_prompt: string | null;
    prompt: string;
    messages: Array<{ role: "system" | "user"; content: string }>;
  }> {
    await this.getProjectOrThrow(projectRef);
    await this.ensurePhase2Schema();
    const name = this.validatePromptName(rawName);
    const rows = await this.db`
      SELECT * FROM project_ai_prompts
      WHERE project_ref = ${projectRef} AND name = ${name}
      LIMIT 1
    `;
    const row = rows[0] as Record<string, unknown> | undefined;
    if (!row) throw new NotFoundError("AI prompt", name);

    const promptRec = this.mapPromptRow(row);
    let selectedTemplate = promptRec.template;
    let variant: "primary" | "canary" = "primary";
    if (promptRec.canary_template && promptRec.rollout_percentage < 100) {
      const bucketKey = `${projectRef}:${name}:${subjectKey ?? ""}`;
      const digest = createHash("sha256").update(bucketKey).digest();
      const bucket = (digest[0]! * 100) / 256;
      if (bucket >= promptRec.rollout_percentage) {
        selectedTemplate = promptRec.canary_template;
        variant = "canary";
      }
    }

    const interpolate = (tpl: string): string =>
      tpl.replace(/\{\{\s*([a-zA-Z0-9_.-]+)\s*\}\}/g, (_m, key: string) => {
        const v = variables[key];
        if (v === undefined || v === null) return "";
        return typeof v === "string" ? v : JSON.stringify(v);
      });

    const rendered = interpolate(selectedTemplate);
    const renderedSystem = promptRec.system_prompt ? interpolate(promptRec.system_prompt) : null;
    const messages: Array<{ role: "system" | "user"; content: string }> = [];
    if (renderedSystem) messages.push({ role: "system", content: renderedSystem });
    messages.push({ role: "user", content: rendered });

    return {
      name: promptRec.name,
      version: promptRec.version,
      variant,
      model_override: promptRec.model_override,
      system_prompt: renderedSystem,
      prompt: rendered,
      messages,
    };
  }
}

export function flattenMessagesForSemanticCache(messages: readonly Record<string, unknown>[]): string {
  return messages
    .map((m) => {
      const role = typeof m["role"] === "string" ? m["role"] : "user";
      const content = typeof m["content"] === "string" ? m["content"] : JSON.stringify(m["content"] ?? "");
      return `${role}:${content}`;
    })
    .join("\n")
    .trim();
}

export function computeTextVector(text: string, dims = 64): number[] {
  const vec = new Array<number>(dims).fill(0);
  const normalized = text.toLowerCase().replace(/\s+/g, " ").trim();
  if (!normalized) return vec;

  const words = normalized.split(" ").filter(Boolean);
  for (const word of words) {
    const h = createHash("sha256").update(`w:${word}`).digest();
    const idx = h.readUInt16BE(0) % dims;
    const sign = (h[2]! & 1) === 0 ? 1 : -1;
    vec[idx]! += sign * 2;
  }
  for (let i = 0; i < normalized.length - 1; i += 1) {
    const gram = normalized.slice(i, i + 2);
    const h = createHash("sha256").update(`g:${gram}`).digest();
    const idx = h.readUInt16BE(0) % dims;
    const sign = (h[2]! & 1) === 0 ? 1 : -1;
    vec[idx]! += sign;
  }

  let norm = 0;
  for (const v of vec) norm += v * v;
  const mag = Math.sqrt(norm);
  if (mag === 0) return vec;
  return vec.map((v) => v / mag);
}

export function cosineSimilarity(a: readonly number[], b: readonly number[]): number {
  const len = Math.min(a.length, b.length);
  if (len === 0) return 0;
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < len; i += 1) {
    const va = a[i]!;
    const vb = b[i]!;
    dot += va * vb;
    normA += va * va;
    normB += vb * vb;
  }
  const denom = Math.sqrt(normA) * Math.sqrt(normB);
  return denom === 0 ? 0 : dot / denom;
}

export const projectAiGatewayService = new ProjectAiGatewayService();

export const projectAiGatewayInternals = {
  normalizeProjectAiGatewayConfig,
  isAiModelAllowed,
  evaluateAiBudget,
  resolveProviderCandidates,
  buildAnthropicMessagesBody,
  normalizeAnthropicResponseToOpenAi,
  computeTextVector,
  cosineSimilarity,
};

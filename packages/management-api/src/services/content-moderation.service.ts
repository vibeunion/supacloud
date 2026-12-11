import { randomUUID } from "node:crypto";
import type { SQL } from "bun";
import { sql, type Project } from "../db";
import { projectRepository } from "../repositories/project.repository";
import { redactPiiText } from "./compliance-lifecycle.service";
import { sanitizeStorageTarget } from "./document-render.service";
import { egressProxyService, EgressPolicyError } from "./egress-proxy.service";
import {
  inspectMediaSecurity,
  type MediaSecurityScanResult,
} from "./media-security-pipeline.service";
import {
  readManagedControlSecret,
  storeManagedControlSecret,
} from "./project-control-secrets.service";
import { StorageService } from "./storage.service";
import { AppError, NotFoundError, ValidationError } from "../utils/errors";
import { validateOutboundHttpUrl } from "../utils/outbound-http";

export type ModerationProvider = "local" | "openai_moderation" | "webhook";
export type ModerationDecision = "allow" | "flag" | "block" | "quarantine";

export interface ModerationPolicyRecord {
  project_ref: string;
  enabled: boolean;
  provider: ModerationProvider;
  provider_url: string | null;
  provider_secret_name: string | null;
  default_action: ModerationDecision;
  flag_threshold: number;
  block_threshold: number;
  block_pii: boolean;
  max_urls: number;
  blocked_keywords: string[];
  blocked_regexes: string[];
  quarantine_bucket: string;
  updated_at: string;
}

export interface UpdateModerationPolicyInput {
  enabled?: boolean;
  provider?: ModerationProvider;
  provider_url?: string | null;
  provider_secret?: string;
  provider_secret_name?: string | null;
  default_action?: ModerationDecision;
  flag_threshold?: number;
  block_threshold?: number;
  block_pii?: boolean;
  max_urls?: number;
  blocked_keywords?: string[];
  blocked_regexes?: string[];
  quarantine_bucket?: string;
}

export interface ModerateContentInput {
  text?: string;
  image_url?: string;
  storage_object?: { bucket: string; path: string };
  subject_id?: string;
  source_ref?: string;
  auto_quarantine?: boolean;
}

export interface ModerationEvaluationResult {
  decision: ModerationDecision;
  category_scores: Record<string, number>;
  flagged_categories: string[];
  reasons: string[];
}

export interface ModerationEventRecord {
  id: string;
  project_ref: string;
  content_type: "text" | "image_url" | "storage_object";
  subject_id: string | null;
  source_ref: string | null;
  content_preview: string | null;
  decision: ModerationDecision;
  provider_used: string;
  category_scores: Record<string, number>;
  flagged_categories: string[];
  reasons: string[];
  quarantined_storage_path: string | null;
  review_item_id: string | null;
  created_at: string;
}

export interface ModerationReviewQueueItem {
  id: string;
  project_ref: string;
  event_id: string;
  status: "pending" | "approved" | "rejected";
  decision_before: ModerationDecision;
  content_preview: string | null;
  source_ref: string | null;
  flagged_categories: string[];
  reviewer_notes: string | null;
  resolved_by: string | null;
  created_at: string;
  resolved_at: string | null;
}

export interface ContentModerationDependencies {
  db?: SQL;
  findProject?: (ref: string) => Promise<Project | null>;
  readSecret?: (projectRef: string, scope: "moderation", name: string) => Promise<string | null>;
  writeSecret?: (projectRef: string, scope: "moderation", name: string, value: string) => Promise<void>;
  fetchImpl?: (projectRef: string, url: string, init: RequestInit) => Promise<Response>;
  downloadStorage?: (projectRef: string, bucket: string, path: string) => Promise<Uint8Array>;
  uploadStorage?: (
    projectRef: string,
    bucket: string,
    path: string,
    data: Uint8Array,
    contentType: string,
  ) => Promise<boolean>;
  deleteStorage?: (projectRef: string, bucket: string, path: string) => Promise<boolean>;
  scanBytes?: (input: {
    bytes: Uint8Array;
    declaredContentType?: string | null;
    filename?: string;
  }) => Promise<MediaSecurityScanResult>;
  now?: () => number;
}

const VALID_PROVIDERS = new Set<ModerationProvider>(["local", "openai_moderation", "webhook"]);
const VALID_DECISIONS = new Set<ModerationDecision>(["allow", "flag", "block", "quarantine"]);
const DECISION_RANK: Record<ModerationDecision, number> = {
  allow: 0,
  flag: 1,
  quarantine: 2,
  block: 3,
};

function higherDecision(a: ModerationDecision, b: ModerationDecision): ModerationDecision {
  return DECISION_RANK[a] >= DECISION_RANK[b] ? a : b;
}

export function evaluateLocalModeration(input: {
  text?: string;
  rules: Pick<
    ModerationPolicyRecord,
    "blocked_keywords" | "blocked_regexes" | "block_pii" | "max_urls" | "flag_threshold" | "block_threshold"
  >;
}): ModerationEvaluationResult {
  const text = input.text ?? "";
  const categoryScores: Record<string, number> = {};
  const flaggedCategories = new Set<string>();
  const reasons: string[] = [];

  if (text.trim().length > 0) {
    const lower = text.toLowerCase();

    for (const kw of input.rules.blocked_keywords) {
      const cleanKw = kw.trim().toLowerCase();
      if (!cleanKw) continue;
      if (lower.includes(cleanKw)) {
        categoryScores["blocked_keyword"] = 1.0;
        flaggedCategories.add("blocked_keyword");
        reasons.push(`Matched blocked keyword '${cleanKw}'`);
      }
    }

    for (const rawPattern of input.rules.blocked_regexes) {
      if (!rawPattern || rawPattern.length > 256) continue;
      try {
        const regex = new RegExp(rawPattern, "i");
        if (regex.test(text)) {
          categoryScores["blocked_regex"] = 1.0;
          flaggedCategories.add("blocked_regex");
          reasons.push(`Matched blocked pattern /${rawPattern}/`);
        }
      } catch {
        // Ignore invalid user regex at runtime; validated on policy save
      }
    }

    const urlMatches = text.match(/https?:\/\/[^\s]+/gi) ?? [];
    if (input.rules.max_urls > 0 && urlMatches.length > input.rules.max_urls) {
      const ratio = Math.min(1, urlMatches.length / Math.max(1, input.rules.max_urls * 2));
      categoryScores["spam_links"] = Math.max(ratio, input.rules.flag_threshold);
      flaggedCategories.add("spam_links");
      reasons.push(`Excessive links detected (${urlMatches.length} > max ${input.rules.max_urls})`);
    }

    if (input.rules.block_pii) {
      const pii = redactPiiText(text);
      if (pii.findings.length > 0) {
        categoryScores["pii_leak"] = 0.9;
        flaggedCategories.add("pii_leak");
        reasons.push(
          `PII categories detected: ${pii.findings.map((f) => `${f.category}(${f.count})`).join(", ")}`,
        );
      }
    }
  }

  let maxScore = 0;
  for (const score of Object.values(categoryScores)) {
    if (score > maxScore) maxScore = score;
  }

  let decision: ModerationDecision = "allow";
  if (maxScore >= input.rules.block_threshold) {
    decision = "block";
  } else if (maxScore >= input.rules.flag_threshold || flaggedCategories.size > 0) {
    decision = "flag";
  }

  return {
    decision,
    category_scores: categoryScores,
    flagged_categories: [...flaggedCategories],
    reasons,
  };
}

function parseJsonField<T>(raw: unknown, fallback: T): T {
  if (raw === null || raw === undefined) return fallback;
  if (typeof raw === "string") {
    try {
      return JSON.parse(raw) as T;
    } catch {
      return fallback;
    }
  }
  return raw as T;
}

export class ContentModerationService {
  private readonly schemaReadyByDb = new WeakMap<object, Promise<void>>();
  private readonly deps: ContentModerationDependencies;

  constructor(deps: ContentModerationDependencies = {}) {
    this.deps = deps;
  }

  private get db(): SQL {
    return this.deps.db ?? sql;
  }

  private async getProjectOrThrow(projectRef: string): Promise<Project> {
    const project = this.deps.findProject
      ? await this.deps.findProject(projectRef)
      : await projectRepository.findByRef(projectRef);
    if (!project) throw new NotFoundError("Project", projectRef);
    return project;
  }

  async ensureSchema(): Promise<void> {
    const dbKey = this.db as object;
    const cached = this.schemaReadyByDb.get(dbKey);
    if (cached) return cached;

    const init = (async () => {
      await this.db`
        CREATE TABLE IF NOT EXISTS project_moderation_policies (
          project_ref TEXT PRIMARY KEY,
          enabled BOOLEAN NOT NULL DEFAULT true,
          provider TEXT NOT NULL DEFAULT 'local',
          provider_url TEXT,
          provider_secret_name TEXT,
          default_action TEXT NOT NULL DEFAULT 'flag',
          flag_threshold DOUBLE PRECISION NOT NULL DEFAULT 0.5,
          block_threshold DOUBLE PRECISION NOT NULL DEFAULT 0.85,
          block_pii BOOLEAN NOT NULL DEFAULT false,
          max_urls INTEGER NOT NULL DEFAULT 5,
          blocked_keywords JSONB NOT NULL DEFAULT '[]'::jsonb,
          blocked_regexes JSONB NOT NULL DEFAULT '[]'::jsonb,
          quarantine_bucket TEXT NOT NULL DEFAULT 'moderation-quarantine',
          updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        )
      `;
      await this.db`
        CREATE TABLE IF NOT EXISTS project_moderation_events (
          id UUID PRIMARY KEY,
          project_ref TEXT NOT NULL,
          content_type TEXT NOT NULL,
          subject_id TEXT,
          source_ref TEXT,
          content_preview TEXT,
          decision TEXT NOT NULL,
          provider_used TEXT NOT NULL,
          category_scores JSONB NOT NULL DEFAULT '{}'::jsonb,
          flagged_categories JSONB NOT NULL DEFAULT '[]'::jsonb,
          reasons JSONB NOT NULL DEFAULT '[]'::jsonb,
          quarantined_storage_path TEXT,
          created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        )
      `;
      await this.db`
        CREATE INDEX IF NOT EXISTS idx_project_moderation_events_proj_time
        ON project_moderation_events (project_ref, created_at DESC)
      `;
      await this.db`
        CREATE TABLE IF NOT EXISTS project_moderation_review_queue (
          id UUID PRIMARY KEY,
          project_ref TEXT NOT NULL,
          event_id UUID NOT NULL,
          status TEXT NOT NULL DEFAULT 'pending',
          decision_before TEXT NOT NULL,
          content_preview TEXT,
          source_ref TEXT,
          flagged_categories JSONB NOT NULL DEFAULT '[]'::jsonb,
          reviewer_notes TEXT,
          resolved_by TEXT,
          created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          resolved_at TIMESTAMPTZ
        )
      `;
      await this.db`
        CREATE INDEX IF NOT EXISTS idx_project_moderation_review_proj_status
        ON project_moderation_review_queue (project_ref, status, created_at DESC)
      `;
    })().catch((err) => {
      this.schemaReadyByDb.delete(dbKey);
      throw err;
    });

    this.schemaReadyByDb.set(dbKey, init);
    return init;
  }

  private defaultPolicy(projectRef: string): ModerationPolicyRecord {
    return {
      project_ref: projectRef,
      enabled: true,
      provider: "local",
      provider_url: null,
      provider_secret_name: null,
      default_action: "flag",
      flag_threshold: 0.5,
      block_threshold: 0.85,
      block_pii: false,
      max_urls: 5,
      blocked_keywords: [],
      blocked_regexes: [],
      quarantine_bucket: "moderation-quarantine",
      updated_at: new Date(this.deps.now ? this.deps.now() : Date.now()).toISOString(),
    };
  }

  private mapPolicy(projectRef: string, row?: Record<string, unknown>): ModerationPolicyRecord {
    if (!row) return this.defaultPolicy(projectRef);
    return {
      project_ref: projectRef,
      enabled: row["enabled"] !== false,
      provider: (String(row["provider"] || "local") as ModerationProvider),
      provider_url: typeof row["provider_url"] === "string" ? row["provider_url"] : null,
      provider_secret_name: typeof row["provider_secret_name"] === "string" ? row["provider_secret_name"] : null,
      default_action: (String(row["default_action"] || "flag") as ModerationDecision),
      flag_threshold: Number(row["flag_threshold"] ?? 0.5),
      block_threshold: Number(row["block_threshold"] ?? 0.85),
      block_pii: Boolean(row["block_pii"]),
      max_urls: Number(row["max_urls"] ?? 5),
      blocked_keywords: parseJsonField<string[]>(row["blocked_keywords"], []),
      blocked_regexes: parseJsonField<string[]>(row["blocked_regexes"], []),
      quarantine_bucket: String(row["quarantine_bucket"] || "moderation-quarantine"),
      updated_at: new Date(row["updated_at"] as string | number | Date).toISOString(),
    };
  }

  private mapEvent(row: Record<string, unknown>, reviewItemId: string | null = null): ModerationEventRecord {
    return {
      id: String(row["id"]),
      project_ref: String(row["project_ref"]),
      content_type: String(row["content_type"]) as ModerationEventRecord["content_type"],
      subject_id: typeof row["subject_id"] === "string" ? row["subject_id"] : null,
      source_ref: typeof row["source_ref"] === "string" ? row["source_ref"] : null,
      content_preview: typeof row["content_preview"] === "string" ? row["content_preview"] : null,
      decision: String(row["decision"]) as ModerationDecision,
      provider_used: String(row["provider_used"]),
      category_scores: parseJsonField<Record<string, number>>(row["category_scores"], {}),
      flagged_categories: parseJsonField<string[]>(row["flagged_categories"], []),
      reasons: parseJsonField<string[]>(row["reasons"], []),
      quarantined_storage_path:
        typeof row["quarantined_storage_path"] === "string" ? row["quarantined_storage_path"] : null,
      review_item_id: reviewItemId,
      created_at: new Date(row["created_at"] as string | number | Date).toISOString(),
    };
  }

  private mapReviewItem(row: Record<string, unknown>): ModerationReviewQueueItem {
    return {
      id: String(row["id"]),
      project_ref: String(row["project_ref"]),
      event_id: String(row["event_id"]),
      status: String(row["status"]) as ModerationReviewQueueItem["status"],
      decision_before: String(row["decision_before"]) as ModerationDecision,
      content_preview: typeof row["content_preview"] === "string" ? row["content_preview"] : null,
      source_ref: typeof row["source_ref"] === "string" ? row["source_ref"] : null,
      flagged_categories: parseJsonField<string[]>(row["flagged_categories"], []),
      reviewer_notes: typeof row["reviewer_notes"] === "string" ? row["reviewer_notes"] : null,
      resolved_by: typeof row["resolved_by"] === "string" ? row["resolved_by"] : null,
      created_at: new Date(row["created_at"] as string | number | Date).toISOString(),
      resolved_at: row["resolved_at"]
        ? new Date(row["resolved_at"] as string | number | Date).toISOString()
        : null,
    };
  }

  async getPolicy(projectRef: string): Promise<ModerationPolicyRecord> {
    await this.getProjectOrThrow(projectRef);
    await this.ensureSchema();
    const rows = await this.db`
      SELECT * FROM project_moderation_policies
      WHERE project_ref = ${projectRef}
      LIMIT 1
    `;
    return this.mapPolicy(projectRef, rows[0] as Record<string, unknown> | undefined);
  }

  async updatePolicy(
    projectRef: string,
    input: UpdateModerationPolicyInput,
  ): Promise<ModerationPolicyRecord> {
    const current = await this.getPolicy(projectRef);

    const provider = input.provider ?? current.provider;
    if (!VALID_PROVIDERS.has(provider)) {
      throw new ValidationError(`Unsupported moderation provider: '${provider}'`);
    }
    const defaultAction = input.default_action ?? current.default_action;
    if (!VALID_DECISIONS.has(defaultAction)) {
      throw new ValidationError(`Unsupported moderation default_action: '${defaultAction}'`);
    }

    const flagThreshold = input.flag_threshold ?? current.flag_threshold;
    const blockThreshold = input.block_threshold ?? current.block_threshold;
    if (flagThreshold < 0 || flagThreshold > 1 || blockThreshold < 0 || blockThreshold > 1) {
      throw new ValidationError("flag_threshold and block_threshold must be between 0 and 1");
    }

    const regexes = input.blocked_regexes ?? current.blocked_regexes;
    for (const pattern of regexes) {
      if (pattern.length > 256) {
        throw new ValidationError("Moderation regex pattern exceeds maximum length of 256 characters");
      }
      try {
        new RegExp(pattern, "i");
      } catch {
        throw new ValidationError(`Invalid moderation regex pattern: '${pattern}'`);
      }
    }

    let providerUrl = input.provider_url !== undefined ? input.provider_url : current.provider_url;
    if (providerUrl) {
      const checked = validateOutboundHttpUrl(providerUrl, { allowPrivateAddresses: false });
      if (!checked.ok) {
        throw new ValidationError(`Invalid moderation provider_url: ${checked.error}`);
      }
      providerUrl = checked.url;
    } else if (provider === "webhook") {
      throw new ValidationError("provider_url is required when moderation provider is 'webhook'");
    }

    let secretName = input.provider_secret_name !== undefined
      ? input.provider_secret_name
      : current.provider_secret_name;
    if (input.provider_secret && input.provider_secret.trim().length > 0) {
      secretName = secretName || "moderation-provider-key";
      if (this.deps.writeSecret) {
        await this.deps.writeSecret(projectRef, "moderation", secretName, input.provider_secret.trim());
      } else {
        await storeManagedControlSecret(this.db, {
          projectRef,
          scope: "moderation",
          name: secretName,
          secretValue: input.provider_secret.trim(),
        });
      }
    }

    const keywords = (input.blocked_keywords ?? current.blocked_keywords)
      .map((k) => k.trim())
      .filter(Boolean);
    const maxUrls = Math.max(1, Math.trunc(input.max_urls ?? current.max_urls));
    const quarantineBucket = input.quarantine_bucket?.trim() || current.quarantine_bucket;

    const rows = await this.db`
      INSERT INTO project_moderation_policies (
        project_ref, enabled, provider, provider_url, provider_secret_name,
        default_action, flag_threshold, block_threshold, block_pii, max_urls,
        blocked_keywords, blocked_regexes, quarantine_bucket, updated_at
      )
      VALUES (
        ${projectRef},
        ${input.enabled !== undefined ? input.enabled : current.enabled},
        ${provider},
        ${providerUrl},
        ${secretName},
        ${defaultAction},
        ${flagThreshold},
        ${blockThreshold},
        ${input.block_pii !== undefined ? input.block_pii : current.block_pii},
        ${maxUrls},
        ${JSON.stringify(keywords)}::text::jsonb,
        ${JSON.stringify(regexes)}::text::jsonb,
        ${quarantineBucket},
        NOW()
      )
      ON CONFLICT (project_ref)
      DO UPDATE SET
        enabled = EXCLUDED.enabled,
        provider = EXCLUDED.provider,
        provider_url = EXCLUDED.provider_url,
        provider_secret_name = EXCLUDED.provider_secret_name,
        default_action = EXCLUDED.default_action,
        flag_threshold = EXCLUDED.flag_threshold,
        block_threshold = EXCLUDED.block_threshold,
        block_pii = EXCLUDED.block_pii,
        max_urls = EXCLUDED.max_urls,
        blocked_keywords = EXCLUDED.blocked_keywords,
        blocked_regexes = EXCLUDED.blocked_regexes,
        quarantine_bucket = EXCLUDED.quarantine_bucket,
        updated_at = NOW()
      RETURNING *
    `;
    return this.mapPolicy(projectRef, rows[0] as Record<string, unknown> | undefined);
  }

  private async readProviderSecret(projectRef: string, secretName: string | null): Promise<string | null> {
    if (!secretName) return null;
    if (this.deps.readSecret) {
      return await this.deps.readSecret(projectRef, "moderation", secretName);
    }
    return await readManagedControlSecret(this.db, {
      projectRef,
      scope: "moderation",
      name: secretName,
    });
  }

  private async runExternalModeration(
    projectRef: string,
    policy: ModerationPolicyRecord,
    input: ModerateContentInput,
  ): Promise<{ scores: Record<string, number>; categories: string[]; reasons: string[]; decision?: ModerationDecision }> {
    const fetcher = this.deps.fetchImpl
      ?? (async (ref: string, url: string, init: RequestInit) => {
        try {
          return await egressProxyService.fetch(ref, "moderation", url, init, { timeoutMs: 15_000 });
        } catch (error: unknown) {
          if (error instanceof EgressPolicyError) {
            throw new AppError(error.message, error.statusCode, error.code);
          }
          throw error;
        }
      });

    const apiKey = await this.readProviderSecret(projectRef, policy.provider_secret_name);

    if (policy.provider === "openai_moderation") {
      const targetUrl = policy.provider_url?.trim() || "https://api.openai.com/v1/moderations";
      const headers: Record<string, string> = { "content-type": "application/json" };
      if (apiKey) headers["authorization"] = `Bearer ${apiKey}`;

      const payload: Record<string, unknown> = {
        model: "omni-moderation-latest",
        input: input.image_url && input.text
          ? [{ type: "text", text: input.text }, { type: "image_url", image_url: { url: input.image_url } }]
          : input.text ?? input.image_url ?? "",
      };
      const res = await fetcher(projectRef, targetUrl, {
        method: "POST",
        headers,
        body: JSON.stringify(payload),
      });
      if (!res.ok) {
        throw new AppError(`External moderation API failed (${res.status})`, 502, "MODERATION_UPSTREAM_FAILED");
      }
      const data = (await res.json()) as {
        results?: Array<{
          flagged?: boolean;
          category_scores?: Record<string, number>;
          categories?: Record<string, boolean>;
        }>;
      };
      const first = data.results?.[0];
      const scores = first?.category_scores ?? {};
      const categories = Object.entries(first?.categories ?? {})
        .filter(([, flagged]) => flagged)
        .map(([cat]) => cat);
      return {
        scores,
        categories,
        reasons: first?.flagged ? [`External provider flagged: ${categories.join(", ") || "policy"}`] : [],
      };
    }

    if (policy.provider === "webhook" && policy.provider_url) {
      const headers: Record<string, string> = { "content-type": "application/json" };
      if (apiKey) headers["authorization"] = `Bearer ${apiKey}`;

      const res = await fetcher(projectRef, policy.provider_url, {
        method: "POST",
        headers,
        body: JSON.stringify({
          project_ref: projectRef,
          text: input.text,
          image_url: input.image_url,
          storage_object: input.storage_object,
          subject_id: input.subject_id,
          source_ref: input.source_ref,
        }),
      });
      if (!res.ok) {
        throw new AppError(`Moderation webhook failed (${res.status})`, 502, "MODERATION_WEBHOOK_FAILED");
      }
      const data = (await res.json()) as {
        decision?: ModerationDecision;
        category_scores?: Record<string, number>;
        flagged_categories?: string[];
        reasons?: string[];
      };
      return {
        scores: data.category_scores ?? {},
        categories: Array.isArray(data.flagged_categories) ? data.flagged_categories : [],
        reasons: Array.isArray(data.reasons) ? data.reasons : [],
        ...(data.decision && VALID_DECISIONS.has(data.decision) ? { decision: data.decision } : {}),
      };
    }

    return { scores: {}, categories: [], reasons: [] };
  }

  private async downloadObjectBytes(projectRef: string, bucket: string, path: string): Promise<Uint8Array> {
    if (this.deps.downloadStorage) {
      return await this.deps.downloadStorage(projectRef, bucket, path);
    }
    const res = await StorageService.getDownloadResponse(projectRef, bucket, path);
    if (!res || !res.ok) {
      throw new NotFoundError("Storage object", `${bucket}/${path}`);
    }
    return new Uint8Array(await res.arrayBuffer());
  }

  async moderateContent(
    projectRef: string,
    input: ModerateContentInput,
  ): Promise<ModerationEventRecord> {
    const policy = await this.getPolicy(projectRef);
    if (!input.text && !input.image_url && !input.storage_object) {
      throw new ValidationError("Moderation requires at least one of text, image_url, or storage_object");
    }

    const contentType: ModerationEventRecord["content_type"] = input.storage_object
      ? "storage_object"
      : input.image_url
        ? "image_url"
        : "text";

    const scores: Record<string, number> = {};
    const categories = new Set<string>();
    const reasons: string[] = [];
    let decision: ModerationDecision = "allow";

    if (policy.enabled) {
      const localEval = evaluateLocalModeration({
        text: input.text,
        rules: policy,
      });
      Object.assign(scores, localEval.category_scores);
      for (const c of localEval.flagged_categories) categories.add(c);
      reasons.push(...localEval.reasons);
      decision = higherDecision(decision, localEval.decision);

      let storageBytes: Uint8Array | null = null;
      if (input.storage_object) {
        const sanitizedSrc = sanitizeStorageTarget(input.storage_object.bucket, input.storage_object.path);
        storageBytes = await this.downloadObjectBytes(projectRef, sanitizedSrc.bucket, sanitizedSrc.path);
        const scanResult = await (this.deps.scanBytes ?? inspectMediaSecurity)({
          bytes: storageBytes,
          filename: sanitizedSrc.path,
        });
        if (scanResult.verdict === "quarantined" || scanResult.verdict === "infected") {
          scores["unsafe_media"] = 1.0;
          categories.add("unsafe_media");
          reasons.push(
            ...scanResult.findings.map((f) => `${f.rule}: ${f.detail}`),
          );
          decision = higherDecision(decision, "quarantine");
        } else if (scanResult.verdict === "suspicious") {
          scores["suspicious_media"] = Math.max(policy.flag_threshold, 0.6);
          categories.add("suspicious_media");
          reasons.push(...scanResult.findings.map((f) => `${f.rule}: ${f.detail}`));
          decision = higherDecision(decision, "flag");
        }
      }

      if (policy.provider === "openai_moderation" || policy.provider === "webhook") {
        const external = await this.runExternalModeration(projectRef, policy, input);
        for (const [k, v] of Object.entries(external.scores)) {
          scores[k] = Math.max(scores[k] ?? 0, v);
          if (v >= policy.block_threshold) {
            categories.add(k);
            decision = higherDecision(decision, "block");
          } else if (v >= policy.flag_threshold) {
            categories.add(k);
            decision = higherDecision(decision, "flag");
          }
        }
        for (const cat of external.categories) categories.add(cat);
        reasons.push(...external.reasons);
        if (external.decision) {
          decision = higherDecision(decision, external.decision);
        }
      }

      if (categories.size > 0 && decision === "allow") {
        decision = policy.default_action;
      }

      const eventId = randomUUID();
      let quarantinedPath: string | null = null;

      if (
        (decision === "quarantine" || decision === "block")
        && input.storage_object
        && storageBytes
        && input.auto_quarantine !== false
      ) {
        const src = sanitizeStorageTarget(input.storage_object.bucket, input.storage_object.path);
        const dest = sanitizeStorageTarget(policy.quarantine_bucket, `quarantine/${eventId}/${src.path}`);
        if (this.deps.uploadStorage) {
          await this.deps.uploadStorage(projectRef, dest.bucket, dest.path, storageBytes, "application/octet-stream");
        } else {
          await StorageService.uploadFile(projectRef, dest.bucket, dest.path, storageBytes, "application/octet-stream");
        }
        if (this.deps.deleteStorage) {
          await this.deps.deleteStorage(projectRef, src.bucket, src.path);
        } else {
          await StorageService.deleteFile(projectRef, src.bucket, src.path);
        }
        quarantinedPath = `${dest.bucket}/${dest.path}`;
      }

      const preview = input.text
        ? input.text.slice(0, 200)
        : input.image_url
          ? input.image_url.slice(0, 200)
          : `${input.storage_object!.bucket}/${input.storage_object!.path}`;

      const eventRows = await this.db`
        INSERT INTO project_moderation_events (
          id, project_ref, content_type, subject_id, source_ref, content_preview,
          decision, provider_used, category_scores, flagged_categories, reasons,
          quarantined_storage_path
        )
        VALUES (
          ${eventId},
          ${projectRef},
          ${contentType},
          ${input.subject_id ?? null},
          ${input.source_ref ?? null},
          ${preview},
          ${decision},
          ${policy.provider},
          ${JSON.stringify(scores)}::text::jsonb,
          ${JSON.stringify([...categories])}::text::jsonb,
          ${JSON.stringify(reasons)}::text::jsonb,
          ${quarantinedPath}
        )
        RETURNING *
      `;

      let reviewItemId: string | null = null;
      if (decision === "flag" || decision === "quarantine") {
        reviewItemId = randomUUID();
        await this.db`
          INSERT INTO project_moderation_review_queue (
            id, project_ref, event_id, status, decision_before, content_preview,
            source_ref, flagged_categories
          )
          VALUES (
            ${reviewItemId},
            ${projectRef},
            ${eventId},
            'pending',
            ${decision},
            ${preview},
            ${input.source_ref ?? null},
            ${JSON.stringify([...categories])}::text::jsonb
          )
        `;
      }

      return this.mapEvent((eventRows[0] as Record<string, unknown>) ?? {}, reviewItemId);
    }

    const eventId = randomUUID();
    const preview = input.text?.slice(0, 200) ?? input.image_url ?? null;
    const eventRows = await this.db`
      INSERT INTO project_moderation_events (
        id, project_ref, content_type, subject_id, source_ref, content_preview,
        decision, provider_used, category_scores, flagged_categories, reasons
      )
      VALUES (
        ${eventId}, ${projectRef}, ${contentType}, ${input.subject_id ?? null}, ${input.source_ref ?? null},
        ${preview}, 'allow', 'disabled', '{}'::jsonb, '[]'::jsonb, '["Moderation disabled on project"]'::jsonb
      )
      RETURNING *
    `;
    return this.mapEvent((eventRows[0] as Record<string, unknown>) ?? {}, null);
  }

  async listEvents(
    projectRef: string,
    options: { decision?: string; limit?: number } = {},
  ): Promise<ModerationEventRecord[]> {
    await this.getProjectOrThrow(projectRef);
    await this.ensureSchema();
    const bounded = Math.max(1, Math.min(200, Math.trunc(options.limit ?? 50)));
    const rows = options.decision?.trim()
      ? await this.db`
          SELECT * FROM project_moderation_events
          WHERE project_ref = ${projectRef} AND decision = ${options.decision.trim()}
          ORDER BY created_at DESC
          LIMIT ${bounded}
        `
      : await this.db`
          SELECT * FROM project_moderation_events
          WHERE project_ref = ${projectRef}
          ORDER BY created_at DESC
          LIMIT ${bounded}
        `;
    return (rows as unknown as Array<Record<string, unknown>>).map((row) => this.mapEvent(row));
  }

  async listReviewQueue(
    projectRef: string,
    options: { status?: string; limit?: number } = {},
  ): Promise<ModerationReviewQueueItem[]> {
    await this.getProjectOrThrow(projectRef);
    await this.ensureSchema();
    const bounded = Math.max(1, Math.min(200, Math.trunc(options.limit ?? 50)));
    const rows = options.status?.trim()
      ? await this.db`
          SELECT * FROM project_moderation_review_queue
          WHERE project_ref = ${projectRef} AND status = ${options.status.trim()}
          ORDER BY created_at DESC
          LIMIT ${bounded}
        `
      : await this.db`
          SELECT * FROM project_moderation_review_queue
          WHERE project_ref = ${projectRef}
          ORDER BY created_at DESC
          LIMIT ${bounded}
        `;
    return (rows as unknown as Array<Record<string, unknown>>).map((row) => this.mapReviewItem(row));
  }

  async resolveReviewItem(
    projectRef: string,
    itemId: string,
    input: { resolution: "approve" | "reject"; notes?: string; resolved_by?: string },
  ): Promise<ModerationReviewQueueItem> {
    await this.getProjectOrThrow(projectRef);
    await this.ensureSchema();
    const targetStatus = input.resolution === "approve" ? "approved" : "rejected";
    const rows = await this.db`
      UPDATE project_moderation_review_queue
      SET status = ${targetStatus},
          reviewer_notes = ${input.notes?.trim() ?? null},
          resolved_by = ${input.resolved_by?.trim() ?? "operator"},
          resolved_at = NOW()
      WHERE project_ref = ${projectRef} AND id = ${itemId}
      RETURNING *
    `;
    const row = rows[0] as Record<string, unknown> | undefined;
    if (!row) throw new NotFoundError("Moderation review item", itemId);
    return this.mapReviewItem(row);
  }
}

export const contentModerationService = new ContentModerationService();

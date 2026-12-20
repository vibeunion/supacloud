import { randomUUID } from "node:crypto";
import { BlockList, isIP } from "node:net";
import type { SQL } from "bun";
import { sql, type Project } from "../db";
import { projectRepository } from "../repositories/project.repository";
import { egressProxyService, EgressPolicyError } from "./egress-proxy.service";
import { AppError, NotFoundError, ValidationError } from "../utils/errors";
import { isBlockedOutboundAddress } from "../utils/outbound-http";
import { getConfiguredPlatformdMmdbReader, type MmdbLookupProvider } from "./rust-platformd";

const SLUG_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/;
const ALLOWED_REDIRECT_CODES = new Set([301, 302, 307, 308]);

export interface GeoIpCidrEntry {
  cidr: string;
  country_code: string;
  region: string;
  city: string;
  asn?: string | null;
}

export interface GeoIpLookupResult {
  ip: string;
  is_private: boolean;
  country_code: string;
  region: string;
  city: string;
  asn: string | null;
  headers: {
    "x-supacloud-geo-country": string;
    "x-supacloud-geo-region": string;
    "x-supacloud-geo-city": string;
  };
}

export interface ShortLinkRecord {
  project_ref: string;
  slug: string;
  target_url: string;
  status_code: number;
  click_count: number;
  expires_at: string | null;
  metadata: Record<string, unknown>;
  created_at: string;
  updated_at: string;
}

export interface RedirectRuleRecord {
  id: string;
  project_ref: string;
  source_pattern: string;
  target_template: string;
  status_code: number;
  priority: number;
  enabled: boolean;
  created_at: string;
  updated_at: string;
}

const BUILTIN_GEO_CIDRS: GeoIpCidrEntry[] = [
  { cidr: "1.0.1.0/24", country_code: "CN", region: "FJ", city: "Fuzhou", asn: "AS4134" },
  { cidr: "223.5.5.0/24", country_code: "CN", region: "ZJ", city: "Hangzhou", asn: "AS37963" },
  { cidr: "119.29.29.0/24", country_code: "CN", region: "GD", city: "Shenzhen", asn: "AS45090" },
  { cidr: "8.8.8.0/24", country_code: "US", region: "CA", city: "Mountain View", asn: "AS15169" },
  { cidr: "1.1.1.0/24", country_code: "AU", region: "NSW", city: "Sydney", asn: "AS13335" },
  { cidr: "93.184.216.0/24", country_code: "US", region: "MA", city: "Boston", asn: "AS15133" },
  { cidr: "13.112.0.0/14", country_code: "JP", region: "13", city: "Tokyo", asn: "AS16509" },
  { cidr: "18.138.0.0/15", country_code: "SG", region: "SG", city: "Singapore", asn: "AS16509" },
  { cidr: "18.184.0.0/15", country_code: "DE", region: "HE", city: "Frankfurt", asn: "AS16509" },
];

export function extractClientIp(request: Request): string {
  const candidates = [
    request.headers.get("cf-connecting-ip"),
    request.headers.get("x-real-ip"),
    request.headers.get("x-forwarded-for")?.split(",")[0],
  ];
  for (const raw of candidates) {
    const trimmed = raw?.trim();
    if (trimmed && isIP(trimmed) !== 0) return trimmed;
  }
  return "127.0.0.1";
}

export function lookupGeoIp(
  ipInput: string,
  customCidrs: readonly GeoIpCidrEntry[] = [],
  options: { mmdbReader?: MmdbLookupProvider | null } = {},
): GeoIpLookupResult {
  const ip = ipInput.trim();
  const family = isIP(ip);
  if (family === 0) {
    throw new ValidationError(`Invalid IP address: '${ipInput}'`);
  }

  if (isBlockedOutboundAddress(ip)) {
    return {
      ip,
      is_private: true,
      country_code: "ZZ",
      region: "LOCAL",
      city: "Local",
      asn: null,
      headers: {
        "x-supacloud-geo-country": "ZZ",
        "x-supacloud-geo-region": "LOCAL",
        "x-supacloud-geo-city": "Local",
      },
    };
  }

  const reader = options.mmdbReader !== undefined ? options.mmdbReader : getConfiguredPlatformdMmdbReader();
  if (reader) {
    const mmdbMatch = reader.lookup(ip);
    if (mmdbMatch && (mmdbMatch.country_code || mmdbMatch.region || mmdbMatch.city || mmdbMatch.asn)) {
      const countryCode = mmdbMatch.country_code ?? "XX";
      const region = mmdbMatch.region ?? "UNKNOWN";
      const city = mmdbMatch.city ?? "Unknown";
      return {
        ip,
        is_private: false,
        country_code: countryCode,
        region,
        city,
        asn: mmdbMatch.asn,
        headers: {
          "x-supacloud-geo-country": countryCode,
          "x-supacloud-geo-region": region,
          "x-supacloud-geo-city": city,
        },
      };
    }
  }

  const allEntries = [...customCidrs, ...BUILTIN_GEO_CIDRS];
  for (const entry of allEntries) {
    const [network, prefixRaw] = entry.cidr.split("/");
    const prefix = Number(prefixRaw);
    const entryFamily = network ? isIP(network) : 0;
    if (!network || entryFamily === 0 || entryFamily !== family || !Number.isInteger(prefix)) continue;
    const matcher = new BlockList();
    matcher.addSubnet(network, prefix, entryFamily === 6 ? "ipv6" : "ipv4");
    if (matcher.check(ip, entryFamily === 6 ? "ipv6" : "ipv4")) {
      return {
        ip,
        is_private: false,
        country_code: entry.country_code,
        region: entry.region,
        city: entry.city,
        asn: entry.asn ?? null,
        headers: {
          "x-supacloud-geo-country": entry.country_code,
          "x-supacloud-geo-region": entry.region,
          "x-supacloud-geo-city": entry.city,
        },
      };
    }
  }

  return {
    ip,
    is_private: false,
    country_code: "XX",
    region: "UNKNOWN",
    city: "Unknown",
    asn: null,
    headers: {
      "x-supacloud-geo-country": "XX",
      "x-supacloud-geo-region": "UNKNOWN",
      "x-supacloud-geo-city": "Unknown",
    },
  };
}

export function validateRedirectTargetUrl(targetUrl: string): string {
  const trimmed = targetUrl.trim();
  if (!trimmed || /[\r\n\0]/.test(trimmed)) {
    throw new ValidationError("Redirect target_url must not be empty or contain control characters");
  }
  if (trimmed.startsWith("/") && !trimmed.startsWith("//")) {
    return trimmed;
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new ValidationError("Redirect target_url must be a valid HTTP(S) URL or relative path");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new ValidationError(`Disallowed redirect protocol: ${parsed.protocol}`);
  }
  return parsed.toString();
}

export function matchRedirectRule(
  requestPath: string,
  rules: readonly Pick<RedirectRuleRecord, "id" | "source_pattern" | "target_template" | "status_code" | "priority" | "enabled">[],
): { matched: true; rule_id: string; target_url: string; status_code: number } | { matched: false } {
  const normalizedPath = requestPath.startsWith("/") ? requestPath : `/${requestPath}`;
  const sorted = [...rules]
    .filter((r) => r.enabled)
    .sort((a, b) => a.priority - b.priority);

  for (const rule of sorted) {
    const pattern = rule.source_pattern.trim();
    if (!pattern) continue;

    if (pattern.endsWith("/*")) {
      const prefix = pattern.slice(0, -1); // retains trailing slash
      if (normalizedPath.startsWith(prefix)) {
        const rest = normalizedPath.slice(prefix.length);
        const resolved = rule.target_template.replace(/\$1|\*/g, rest);
        return {
          matched: true,
          rule_id: rule.id,
          target_url: validateRedirectTargetUrl(resolved),
          status_code: rule.status_code,
        };
      }
      continue;
    }

    const patternSegments = pattern.split("/").filter(Boolean);
    const pathSegments = normalizedPath.split("/").filter(Boolean);
    if (patternSegments.length !== pathSegments.length) continue;

    const params: Record<string, string> = {};
    let isMatch = true;
    for (let i = 0; i < patternSegments.length; i += 1) {
      const patSeg = patternSegments[i]!;
      const pathSeg = pathSegments[i]!;
      if (patSeg.startsWith(":") && patSeg.length > 1) {
        params[patSeg.slice(1)] = pathSeg;
      } else if (patSeg !== pathSeg) {
        isMatch = false;
        break;
      }
    }
    if (!isMatch) continue;

    const resolved = rule.target_template.replace(/:([a-zA-Z0-9_]+)/g, (_m, key: string) =>
      params[key] ?? "",
    );
    return {
      matched: true,
      rule_id: rule.id,
      target_url: validateRedirectTargetUrl(resolved),
      status_code: rule.status_code,
    };
  }

  return { matched: false };
}

export interface CachePurgeRecord {
  id: string;
  project_ref: string;
  urls: string[];
  prefixes: string[];
  tags: string[];
  purge_all: boolean;
  status: "succeeded" | "failed";
  invalidated_count: number;
  webhook_status: number | null;
  created_at: string;
}

export interface EdgeRoutingPrimitivesDependencies {
  db?: SQL;
  findProject?: (ref: string) => Promise<Project | null>;
  now?: () => number;
  invalidateKeys?: (projectRef: string, keys: { urls: string[]; prefixes: string[]; tags: string[]; purgeAll: boolean }) => Promise<number>;
  purgeWebhookFetch?: (projectRef: string, url: string, init: RequestInit) => Promise<Response>;
}

export class EdgeRoutingPrimitivesService {
  private readonly schemaReadyByDb = new WeakMap<object, Promise<void>>();
  private readonly deps: EdgeRoutingPrimitivesDependencies;

  constructor(deps: EdgeRoutingPrimitivesDependencies = {}) {
    this.deps = deps;
  }

  private get db(): SQL {
    return this.deps.db ?? sql;
  }

  private nowMs(): number {
    return this.deps.now ? this.deps.now() : Date.now();
  }

  private async getProjectOrThrow(projectRef: string): Promise<Project> {
    const project = this.deps.findProject
      ? await this.deps.findProject(projectRef)
      : await projectRepository.findByRef(projectRef);
    if (!project) throw new NotFoundError("Project", projectRef);
    return project;
  }

  async ensureSchema(): Promise<void> {
    const existing = this.schemaReadyByDb.get(this.db);
    if (existing) {
      await existing;
      return;
    }
    const init = this.db.unsafe(`
      CREATE TABLE IF NOT EXISTS project_short_links (
        project_ref text NOT NULL,
        slug text NOT NULL,
        target_url text NOT NULL,
        status_code integer NOT NULL DEFAULT 302,
        click_count bigint NOT NULL DEFAULT 0,
        expires_at timestamptz,
        metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
        created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
        updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
        PRIMARY KEY (project_ref, slug)
      );

      CREATE TABLE IF NOT EXISTS project_redirect_rules (
        id text PRIMARY KEY,
        project_ref text NOT NULL,
        source_pattern text NOT NULL,
        target_template text NOT NULL,
        status_code integer NOT NULL DEFAULT 302,
        priority integer NOT NULL DEFAULT 100,
        enabled boolean NOT NULL DEFAULT true,
        created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
        updated_at timestamptz NOT NULL DEFAULT clock_timestamp()
      );
      CREATE INDEX IF NOT EXISTS idx_proj_redirect_rules_priority
        ON project_redirect_rules (project_ref, priority ASC);

      CREATE TABLE IF NOT EXISTS project_cache_purges (
        id text PRIMARY KEY,
        project_ref text NOT NULL,
        urls jsonb NOT NULL DEFAULT '[]'::jsonb,
        prefixes jsonb NOT NULL DEFAULT '[]'::jsonb,
        tags jsonb NOT NULL DEFAULT '[]'::jsonb,
        purge_all boolean NOT NULL DEFAULT false,
        status text NOT NULL CHECK (status IN ('succeeded', 'failed')),
        invalidated_count integer NOT NULL DEFAULT 0,
        webhook_status integer,
        created_at timestamptz NOT NULL DEFAULT clock_timestamp()
      );
      CREATE INDEX IF NOT EXISTS idx_proj_cache_purges_created
        ON project_cache_purges (project_ref, created_at DESC);
    `).then(() => undefined).catch((error: unknown) => {
      this.schemaReadyByDb.delete(this.db);
      throw error;
    });
    this.schemaReadyByDb.set(this.db, init);
    await init;
  }

  private mapShortLink(row: Record<string, unknown>): ShortLinkRecord {
    return {
      project_ref: String(row["project_ref"]),
      slug: String(row["slug"]),
      target_url: String(row["target_url"]),
      status_code: Number(row["status_code"] ?? 302),
      click_count: Number(row["click_count"] ?? 0),
      expires_at: row["expires_at"]
        ? new Date(row["expires_at"] as string | number | Date).toISOString()
        : null,
      metadata: (row["metadata"] as Record<string, unknown>) ?? {},
      created_at: new Date(row["created_at"] as string | number | Date).toISOString(),
      updated_at: new Date(row["updated_at"] as string | number | Date).toISOString(),
    };
  }

  private mapRedirectRule(row: Record<string, unknown>): RedirectRuleRecord {
    return {
      id: String(row["id"]),
      project_ref: String(row["project_ref"]),
      source_pattern: String(row["source_pattern"]),
      target_template: String(row["target_template"]),
      status_code: Number(row["status_code"] ?? 302),
      priority: Number(row["priority"] ?? 100),
      enabled: row["enabled"] !== false,
      created_at: new Date(row["created_at"] as string | number | Date).toISOString(),
      updated_at: new Date(row["updated_at"] as string | number | Date).toISOString(),
    };
  }

  async listShortLinks(projectRef: string): Promise<ShortLinkRecord[]> {
    await this.getProjectOrThrow(projectRef);
    await this.ensureSchema();
    const rows = await this.db`
      SELECT * FROM project_short_links
      WHERE project_ref = ${projectRef}
      ORDER BY created_at DESC
    `;
    return (rows as unknown as Array<Record<string, unknown>>).map((r) => this.mapShortLink(r));
  }

  async upsertShortLink(
    projectRef: string,
    input: {
      slug?: string;
      target_url: string;
      status_code?: number;
      expires_at?: string | null;
      metadata?: Record<string, unknown>;
    },
  ): Promise<ShortLinkRecord> {
    await this.getProjectOrThrow(projectRef);
    await this.ensureSchema();
    const slug = input.slug?.trim() || randomUUID().slice(0, 8);
    if (!SLUG_PATTERN.test(slug)) {
      throw new ValidationError("Invalid short link slug");
    }
    const targetUrl = validateRedirectTargetUrl(input.target_url);
    const statusCode = input.status_code ?? 302;
    if (!ALLOWED_REDIRECT_CODES.has(statusCode)) {
      throw new ValidationError("Redirect status_code must be 301, 302, 307, or 308");
    }
    if (input.expires_at && !Number.isFinite(Date.parse(input.expires_at))) {
      throw new ValidationError("Invalid expires_at timestamp");
    }

    const rows = await this.db`
      INSERT INTO project_short_links (
        project_ref, slug, target_url, status_code, expires_at, metadata, updated_at
      )
      VALUES (
        ${projectRef},
        ${slug},
        ${targetUrl},
        ${statusCode},
        ${input.expires_at ?? null}::timestamptz,
        ${JSON.stringify(input.metadata ?? {})}::text::jsonb,
        NOW()
      )
      ON CONFLICT (project_ref, slug)
      DO UPDATE SET
        target_url = EXCLUDED.target_url,
        status_code = EXCLUDED.status_code,
        expires_at = EXCLUDED.expires_at,
        metadata = EXCLUDED.metadata,
        updated_at = NOW()
      RETURNING *
    `;
    return this.mapShortLink((rows[0] as Record<string, unknown>) ?? {});
  }

  async deleteShortLink(projectRef: string, slug: string): Promise<{ deleted: boolean }> {
    await this.getProjectOrThrow(projectRef);
    await this.ensureSchema();
    const rows = await this.db`
      DELETE FROM project_short_links
      WHERE project_ref = ${projectRef} AND slug = ${slug}
      RETURNING slug
    `;
    return { deleted: rows.length > 0 };
  }

  async resolveShortLink(
    projectRef: string,
    slug: string,
  ): Promise<{ slug: string; target_url: string; status_code: number; click_count: number }> {
    await this.getProjectOrThrow(projectRef);
    await this.ensureSchema();
    const rows = await this.db`
      SELECT * FROM project_short_links
      WHERE project_ref = ${projectRef} AND slug = ${slug}
      LIMIT 1
    `;
    const row = rows[0] as Record<string, unknown> | undefined;
    if (!row) throw new NotFoundError("Short link", slug);

    const record = this.mapShortLink(row);
    if (record.expires_at && Date.parse(record.expires_at) <= this.nowMs()) {
      throw new AppError("Short link has expired", 410, "SHORT_LINK_EXPIRED");
    }

    const updated = await this.db`
      UPDATE project_short_links
      SET click_count = click_count + 1, updated_at = NOW()
      WHERE project_ref = ${projectRef} AND slug = ${slug}
      RETURNING click_count
    `;
    const clickCount = Number((updated[0] as Record<string, unknown> | undefined)?.["click_count"] ?? record.click_count + 1);
    return {
      slug: record.slug,
      target_url: record.target_url,
      status_code: record.status_code,
      click_count: clickCount,
    };
  }

  async listRedirectRules(projectRef: string): Promise<RedirectRuleRecord[]> {
    await this.getProjectOrThrow(projectRef);
    await this.ensureSchema();
    const rows = await this.db`
      SELECT * FROM project_redirect_rules
      WHERE project_ref = ${projectRef}
      ORDER BY priority ASC, created_at ASC
    `;
    return (rows as unknown as Array<Record<string, unknown>>).map((r) => this.mapRedirectRule(r));
  }

  async upsertRedirectRule(
    projectRef: string,
    input: {
      id?: string;
      source_pattern: string;
      target_template: string;
      status_code?: number;
      priority?: number;
      enabled?: boolean;
    },
  ): Promise<RedirectRuleRecord> {
    await this.getProjectOrThrow(projectRef);
    await this.ensureSchema();
    const sourcePattern = input.source_pattern.trim();
    if (!sourcePattern.startsWith("/")) {
      throw new ValidationError("Redirect source_pattern must start with '/'");
    }
    const targetTemplate = validateRedirectTargetUrl(input.target_template);
    const statusCode = input.status_code ?? 302;
    if (!ALLOWED_REDIRECT_CODES.has(statusCode)) {
      throw new ValidationError("Redirect status_code must be 301, 302, 307, or 308");
    }
    const ruleId = input.id?.trim() || `redir_${randomUUID().replace(/-/g, "")}`;
    const priority = Math.trunc(input.priority ?? 100);

    const rows = await this.db`
      INSERT INTO project_redirect_rules (
        id, project_ref, source_pattern, target_template, status_code, priority, enabled, updated_at
      )
      VALUES (
        ${ruleId}, ${projectRef}, ${sourcePattern}, ${targetTemplate},
        ${statusCode}, ${priority}, ${input.enabled !== false}, NOW()
      )
      ON CONFLICT (id)
      DO UPDATE SET
        source_pattern = EXCLUDED.source_pattern,
        target_template = EXCLUDED.target_template,
        status_code = EXCLUDED.status_code,
        priority = EXCLUDED.priority,
        enabled = EXCLUDED.enabled,
        updated_at = NOW()
      RETURNING *
    `;
    return this.mapRedirectRule((rows[0] as Record<string, unknown>) ?? {});
  }

  async deleteRedirectRule(projectRef: string, ruleId: string): Promise<{ deleted: boolean }> {
    await this.getProjectOrThrow(projectRef);
    await this.ensureSchema();
    const rows = await this.db`
      DELETE FROM project_redirect_rules
      WHERE project_ref = ${projectRef} AND id = ${ruleId}
      RETURNING id
    `;
    return { deleted: rows.length > 0 };
  }

  async evaluateRedirect(projectRef: string, requestPath: string) {
    const rules = await this.listRedirectRules(projectRef);
    return matchRedirectRule(requestPath, rules);
  }

  private mapPurgeRecord(row: Record<string, unknown>): CachePurgeRecord {
    return {
      id: String(row["id"]),
      project_ref: String(row["project_ref"]),
      urls: Array.isArray(row["urls"]) ? (row["urls"] as string[]) : [],
      prefixes: Array.isArray(row["prefixes"]) ? (row["prefixes"] as string[]) : [],
      tags: Array.isArray(row["tags"]) ? (row["tags"] as string[]) : [],
      purge_all: Boolean(row["purge_all"]),
      status: row["status"] as "succeeded" | "failed",
      invalidated_count: Number(row["invalidated_count"] ?? 0),
      webhook_status: typeof row["webhook_status"] === "number" ? row["webhook_status"] : null,
      created_at: new Date(row["created_at"] as string | number | Date).toISOString(),
    };
  }

  async purgeCache(
    projectRef: string,
    input: {
      urls?: string[];
      prefixes?: string[];
      tags?: string[];
      purge_all?: boolean;
      webhook_url?: string;
    },
  ): Promise<CachePurgeRecord> {
    await this.getProjectOrThrow(projectRef);
    await this.ensureSchema();
    const urls = (input.urls ?? []).map((u) => u.trim()).filter(Boolean);
    const prefixes = (input.prefixes ?? []).map((p) => p.trim()).filter(Boolean);
    const tags = (input.tags ?? []).map((t) => t.trim()).filter(Boolean);
    const purgeAll = Boolean(input.purge_all);

    if (!purgeAll && urls.length === 0 && prefixes.length === 0 && tags.length === 0) {
      throw new ValidationError("Cache purge requires purge_all=true or at least one url, prefix, or tag");
    }

    let invalidatedCount = urls.length + prefixes.length + tags.length + (purgeAll ? 1 : 0);
    if (this.deps.invalidateKeys) {
      invalidatedCount = await this.deps.invalidateKeys(projectRef, { urls, prefixes, tags, purgeAll });
    }

    let webhookStatus: number | null = null;
    if (input.webhook_url?.trim()) {
      const targetUrl = validateRedirectTargetUrl(input.webhook_url.trim());
      if (targetUrl.startsWith("/")) {
        throw new ValidationError("Cache purge webhook_url must be an absolute HTTP(S) URL");
      }
      const init: RequestInit = {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          project_ref: projectRef,
          urls,
          prefixes,
          tags,
          purge_all: purgeAll,
        }),
      };
      try {
        const res = this.deps.purgeWebhookFetch
          ? await this.deps.purgeWebhookFetch(projectRef, targetUrl, init)
          : await egressProxyService.fetch(projectRef, "edge_fetch", targetUrl, init, { timeoutMs: 8_000 });
        webhookStatus = res.status;
      } catch (error: unknown) {
        if (error instanceof EgressPolicyError) {
          throw new AppError(error.message, error.statusCode, error.code);
        }
        throw error;
      }
    }

    const purgeId = `purge_${randomUUID().replace(/-/g, "")}`;
    const rows = await this.db`
      INSERT INTO project_cache_purges (
        id, project_ref, urls, prefixes, tags, purge_all, status, invalidated_count, webhook_status
      )
      VALUES (
        ${purgeId},
        ${projectRef},
        ${JSON.stringify(urls)}::text::jsonb,
        ${JSON.stringify(prefixes)}::text::jsonb,
        ${JSON.stringify(tags)}::text::jsonb,
        ${purgeAll},
        ${webhookStatus !== null && webhookStatus >= 400 ? "failed" : "succeeded"},
        ${invalidatedCount},
        ${webhookStatus}
      )
      RETURNING *
    `;
    return this.mapPurgeRecord((rows[0] as Record<string, unknown>) ?? {});
  }

  async listCachePurges(projectRef: string, limit = 50): Promise<CachePurgeRecord[]> {
    await this.getProjectOrThrow(projectRef);
    await this.ensureSchema();
    const bounded = Math.max(1, Math.min(200, Math.trunc(limit)));
    const rows = await this.db`
      SELECT * FROM project_cache_purges
      WHERE project_ref = ${projectRef}
      ORDER BY created_at DESC
      LIMIT ${bounded}
    `;
    return (rows as unknown as Array<Record<string, unknown>>).map((r) => this.mapPurgeRecord(r));
  }
}

export const edgeRoutingPrimitivesService = new EdgeRoutingPrimitivesService();

export const edgeRoutingInternals = {
  extractClientIp,
  lookupGeoIp,
  validateRedirectTargetUrl,
  matchRedirectRule,
};

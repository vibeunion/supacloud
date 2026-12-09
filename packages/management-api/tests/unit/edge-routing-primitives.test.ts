import { describe, expect, test } from "bun:test";
import type { SQL } from "bun";
import type { Project } from "../../src/db";
import { createProjectLinkRoutes } from "../../src/routes/project-links";
import {
  EdgeRoutingPrimitivesService,
  edgeRoutingInternals,
} from "../../src/services/edge-routing-primitives.service";
import { AppError } from "../../src/utils/errors";

function makeProject(ref = "proj-links"): Project {
  return {
    id: "proj-links-1",
    ref,
    organization_id: null,
    name: "Links Project",
    db_name: "supa_links",
    db_user: "supa_links",
    db_password: "pw",
    jwt_secret: "jwt",
    anon_key: "anon",
    service_role_key: "service",
    s3_bucket: "bucket",
    region: "local",
    status: "active",
    config: {},
    created_at: new Date("2026-01-01T00:00:00Z"),
    updated_at: new Date("2026-01-01T00:00:00Z"),
  };
}

function createFakeRoutingDb() {
  const links = new Map<string, Record<string, unknown>>();
  const rules = new Map<string, Record<string, unknown>>();

  const fn = async (strings: TemplateStringsArray, ...values: unknown[]): Promise<unknown[]> => {
    const query = strings.join("?");
    if (query.includes("INSERT INTO project_short_links")) {
      const [projectRef, slug, targetUrl, statusCode, expiresAt, metadataJson] = values as [
        string,
        string,
        string,
        number,
        string | null,
        string,
      ];
      const existing = links.get(`${projectRef}:${slug}`);
      const row = {
        project_ref: projectRef,
        slug,
        target_url: targetUrl,
        status_code: statusCode,
        click_count: existing ? Number(existing["click_count"]) : 0,
        expires_at: expiresAt,
        metadata: JSON.parse(metadataJson),
        created_at: existing?.["created_at"] ?? "2026-01-01T00:00:00.000Z",
        updated_at: "2026-01-01T00:00:00.000Z",
      };
      links.set(`${projectRef}:${slug}`, row);
      return [row];
    }
    if (query.includes("UPDATE project_short_links") && query.includes("SET click_count")) {
      const [projectRef, slug] = values as [string, string];
      const existing = links.get(`${projectRef}:${slug}`);
      if (!existing) return [];
      existing["click_count"] = Number(existing["click_count"]) + 1;
      return [{ click_count: existing["click_count"] }];
    }
    if (query.includes("DELETE FROM project_short_links")) {
      const [projectRef, slug] = values as [string, string];
      const existed = links.delete(`${projectRef}:${slug}`);
      return existed ? [{ slug }] : [];
    }
    if (query.includes("FROM project_short_links") && query.includes("slug =")) {
      const [projectRef, slug] = values as [string, string];
      const existing = links.get(`${projectRef}:${slug}`);
      return existing ? [existing] : [];
    }
    if (query.includes("FROM project_short_links")) {
      const [projectRef] = values as [string];
      return [...links.values()].filter((r) => r["project_ref"] === projectRef);
    }

    if (query.includes("INSERT INTO project_redirect_rules")) {
      const [id, projectRef, sourcePattern, targetTemplate, statusCode, priority, enabled] = values as [
        string,
        string,
        string,
        string,
        number,
        number,
        boolean,
      ];
      const row = {
        id,
        project_ref: projectRef,
        source_pattern: sourcePattern,
        target_template: targetTemplate,
        status_code: statusCode,
        priority,
        enabled,
        created_at: "2026-01-01T00:00:00.000Z",
        updated_at: "2026-01-01T00:00:00.000Z",
      };
      rules.set(`${projectRef}:${id}`, row);
      return [row];
    }
    if (query.includes("DELETE FROM project_redirect_rules")) {
      const [projectRef, ruleId] = values as [string, string];
      const existed = rules.delete(`${projectRef}:${ruleId}`);
      return existed ? [{ id: ruleId }] : [];
    }
    if (query.includes("FROM project_redirect_rules")) {
      const [projectRef] = values as [string];
      return [...rules.values()].filter((r) => r["project_ref"] === projectRef);
    }
    return [];
  };

  return Object.assign(fn, { unsafe: async () => [] }) as unknown as SQL;
}

describe("edge routing primitives (GeoIP, short links, redirects)", () => {
  test("lookupGeoIp classifies private vs public IPs and builds response headers", () => {
    const priv = edgeRoutingInternals.lookupGeoIp("127.0.0.1");
    expect(priv.is_private).toBe(true);
    expect(priv.country_code).toBe("ZZ");
    expect(priv.headers["x-supacloud-geo-country"]).toBe("ZZ");

    const pub = edgeRoutingInternals.lookupGeoIp("8.8.8.8");
    expect(pub.is_private).toBe(false);
    expect(pub.country_code).toBe("US");
    expect(pub.city).toBe("Mountain View");

    const extracted = edgeRoutingInternals.extractClientIp(
      new Request("http://localhost", { headers: { "x-forwarded-for": "223.5.5.5, 10.0.0.1" } }),
    );
    expect(extracted).toBe("223.5.5.5");
  });

  test("short links enforce safe URLs, increment clicks, expire with 410, and redirect cleanly", async () => {
    let nowMs = Date.parse("2026-06-01T00:00:00.000Z");
    const db = createFakeRoutingDb();
    const service = new EdgeRoutingPrimitivesService({
      db,
      findProject: async (ref) => makeProject(ref),
      now: () => nowMs,
    });

    await expect(
      service.upsertShortLink("proj-links", { slug: "bad", target_url: "javascript:alert(1)" }),
    ).rejects.toThrow();

    await service.upsertShortLink("proj-links", {
      slug: "docs",
      target_url: "https://supacloud.dev/docs",
      status_code: 302,
      expires_at: "2026-06-02T00:00:00.000Z",
    });

    const app = createProjectLinkRoutes({
      service,
      requireProject: async () => undefined,
    });

    const geoRes = await app.handle(new Request("http://localhost/v1/projects/proj-links/geoip?ip=8.8.8.8"));
    expect(geoRes.status).toBe(200);
    const geoJson = (await geoRes.json()) as { country_code: string };
    expect(geoJson.country_code).toBe("US");

    const redirRes = await app.handle(new Request("http://localhost/v1/projects/proj-links/links/r/docs"));
    expect(redirRes.status).toBe(302);
    expect(redirRes.headers.get("location")).toBe("https://supacloud.dev/docs");

    const listRes = await service.listShortLinks("proj-links");
    expect(listRes[0]?.click_count).toBe(1);

    nowMs = Date.parse("2026-06-03T00:00:00.000Z");
    try {
      await service.resolveShortLink("proj-links", "docs");
      expect.unreachable("expected expired short link error");
    } catch (err) {
      expect(err).toBeInstanceOf(AppError);
      expect((err as AppError).statusCode).toBe(410);
    }
  });

  test("redirect rules match :param and * patterns by priority", async () => {
    const db = createFakeRoutingDb();
    const service = new EdgeRoutingPrimitivesService({
      db,
      findProject: async (ref) => makeProject(ref),
    });

    await service.upsertRedirectRule("proj-links", {
      id: "rule-param",
      source_pattern: "/docs/:slug",
      target_template: "/v2/docs/:slug",
      status_code: 301,
      priority: 10,
    });
    await service.upsertRedirectRule("proj-links", {
      id: "rule-wild",
      source_pattern: "/blog/*",
      target_template: "https://blog.supacloud.dev/articles/$1",
      status_code: 308,
      priority: 20,
    });

    const docMatch = await service.evaluateRedirect("proj-links", "/docs/quickstart");
    expect(docMatch).toEqual({
      matched: true,
      rule_id: "rule-param",
      target_url: "/v2/docs/quickstart",
      status_code: 301,
    });

    const blogMatch = await service.evaluateRedirect("proj-links", "/blog/2026/launch-notes");
    expect(blogMatch).toEqual({
      matched: true,
      rule_id: "rule-wild",
      target_url: "https://blog.supacloud.dev/articles/2026/launch-notes",
      status_code: 308,
    });

    const miss = await service.evaluateRedirect("proj-links", "/pricing");
    expect(miss).toEqual({ matched: false });
  });
});

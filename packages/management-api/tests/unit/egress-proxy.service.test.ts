import { describe, expect, test } from "bun:test";
import type { SQL } from "bun";
import {
  DEFAULT_PROJECT_EGRESS_POLICY,
  evaluateEgressTarget,
  isAlternateNumericHost,
  matchesDomainPattern,
  normalizeProjectEgressPolicy,
} from "../../src/utils/egress-policy";
import { EgressPolicyError, EgressProxyService } from "../../src/services/egress-proxy.service";

function createMockEgressDb(initialPolicy?: unknown) {
  let storedPolicy: unknown = initialPolicy ?? null;
  const audits: Array<Record<string, unknown>> = [];
  const queries: string[] = [];

  const db = (async (strings: TemplateStringsArray, ...values: unknown[]) => {
    const query = strings.join("?").replaceAll(/\s+/g, " ").trim();
    queries.push(query);
    if (query.includes("FROM project_egress_policies")) {
      return storedPolicy ? [{ policy: storedPolicy }] : [];
    }
    if (query.startsWith("INSERT INTO project_egress_policies")) {
      storedPolicy = JSON.parse(String(values[1]));
      return [];
    }
    if (query.startsWith("INSERT INTO project_egress_audit_logs")) {
      audits.push({
        project_ref: values[0],
        channel: values[1],
        method: values[2],
        target_host: values[3],
        target_port: values[4],
        resolved_ip: values[5],
        decision: values[6],
        block_reason: values[7],
        http_status: values[8],
        response_bytes: values[9],
        duration_ms: values[10],
      });
      return [];
    }
    if (query.includes("FROM project_egress_audit_logs")) {
      return audits;
    }
    return [];
  }) as unknown as SQL;

  return { db, audits, queries };
}

describe("Project Egress Policy & Unified Outbound Proxy", () => {
  test("blocks private, loopback, metadata, and alternate numeric IPs by default", () => {
    const policy = DEFAULT_PROJECT_EGRESS_POLICY;

    expect(evaluateEgressTarget("http://127.0.0.1:8080/health", "webhook", policy).allowed).toBe(false);
    expect(evaluateEgressTarget("http://169.254.169.254/latest/meta-data", "edge_fetch", policy).allowed).toBe(false);
    expect(evaluateEgressTarget("http://metadata.google.internal/computeMetadata/v1", "pg_net", policy).allowed).toBe(false);
    expect(evaluateEgressTarget("http://100.64.1.5/internal", "fdw", policy).allowed).toBe(false);
    expect(evaluateEgressTarget("http://[::ffff:127.0.0.1]/admin", "image_source", policy).allowed).toBe(false);
    expect(evaluateEgressTarget("http://2130706433/", "webhook", policy).allowed).toBe(false);
    expect(evaluateEgressTarget("http://0x7f000001/", "webhook", policy).allowed).toBe(false);
    expect(isAlternateNumericHost("2130706433")).toBe(true);
    expect(isAlternateNumericHost("api.stripe.com")).toBe(false);
  });

  test("enforces allowlist, wildcard domains, denied_domains override, and allowed ports", () => {
    const policy = normalizeProjectEgressPolicy({
      mode: "allowlist",
      allowed_domains: ["*.stripe.com", "hooks.slack.com"],
      denied_domains: ["admin.stripe.com"],
      allowed_ports: [443],
    });

    expect(matchesDomainPattern("api.stripe.com", "*.stripe.com")).toBe(true);
    expect(evaluateEgressTarget("https://api.stripe.com/v1/charges", "fdw", policy).allowed).toBe(true);
    expect(evaluateEgressTarget("https://admin.stripe.com/v1", "fdw", policy).allowed).toBe(false);
    expect(evaluateEgressTarget("http://api.stripe.com/v1", "fdw", policy).allowed).toBe(false);
    expect(evaluateEgressTarget("https://evil.example.com/hook", "webhook", policy).allowed).toBe(false);
  });

  test("normalizeProjectEgressPolicy decodes a policy stored as a JSON string", () => {
    const stored = JSON.stringify({
      mode: "allowlist",
      allowed_domains: ["api.example.com"],
      allowed_ports: [443, 9000],
      allow_private_addresses: true,
    });

    const policy = normalizeProjectEgressPolicy(stored);
    expect(policy.mode).toBe("allowlist");
    expect(policy.allowed_domains).toEqual(["api.example.com"]);
    expect(policy.allowed_ports).toEqual([443, 9000]);
    expect(policy.allow_private_addresses).toBe(true);
    expect(policy.timeout_ms).toBe(DEFAULT_PROJECT_EGRESS_POLICY.timeout_ms);

    const defaults = { ...DEFAULT_PROJECT_EGRESS_POLICY, channel_overrides: {} };
    expect(normalizeProjectEgressPolicy("{not json")).toEqual(defaults);
    expect(normalizeProjectEgressPolicy("[1,2]")).toEqual(defaults);
    expect(normalizeProjectEgressPolicy("\"scalar\"")).toEqual(defaults);
  });

  test("getPolicy repairs a legacy JSON-string row instead of returning the defaults", async () => {
    const { db } = createMockEgressDb(JSON.stringify({
      mode: "allowlist",
      allowed_domains: ["api.example.com"],
      allowed_ports: [8443],
      allow_private_addresses: true,
    }));
    const proxy = new EgressProxyService({ db });

    const policy = await proxy.getPolicy("proj_legacy");
    expect(policy.mode).toBe("allowlist");
    expect(policy.allowed_ports).toEqual([8443]);
    expect(evaluateEgressTarget("https://api.example.com:8443/v1", "webhook", policy).allowed).toBe(true);
  });

  test("upsertPolicy binds the policy as JSON text so the column stores an object, not a JSON string", async () => {
    const { db, queries } = createMockEgressDb();
    const proxy = new EgressProxyService({ db });

    const written = await proxy.upsertPolicy("proj_json", {
      mode: "allowlist",
      allowed_domains: ["api.example.com"],
      allowed_ports: [443, 9000],
      allow_private_addresses: true,
    });

    const insert = queries.find((q) => q.startsWith("INSERT INTO project_egress_policies"));
    expect(insert).toContain("::text::jsonb");
    expect(insert).not.toMatch(/\?(?<!::text)::jsonb/);

    proxy.invalidatePolicyCache("proj_json");
    expect(await proxy.getPolicy("proj_json")).toEqual(written);
    expect((await proxy.getPolicy("proj_json")).allowed_ports).toEqual([443, 9000]);
  });

  test("EgressProxyService enforces policy, DNS-resolved IP check, concurrency, and records audit logs", async () => {
    const { db, audits } = createMockEgressDb({
      mode: "allowlist",
      allowed_domains: ["api.example.com"],
      max_concurrent_requests: 1,
    });

    let releaseInFlight!: () => void;
    const inFlightGate = new Promise<void>((resolve) => {
      releaseInFlight = resolve;
    });

    const proxy = new EgressProxyService({
      db,
      executor: async (url, _init, options) => {
        options.policyCheck?.(new URL(url), [{ address: "93.184.216.34", family: 4 }]);
        if (url.includes("hold")) {
          await inFlightGate;
        }
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { "content-length": "11" },
        });
      },
    });

    await expect(
      proxy.fetch("proj_1", "webhook", "https://blocked.example.net/hook"),
    ).rejects.toBeInstanceOf(EgressPolicyError);

    const res = await proxy.fetch("proj_1", "webhook", "https://api.example.com/ok");
    expect(res.status).toBe(200);

    const held = proxy.fetch("proj_1", "webhook", "https://api.example.com/hold");
    await expect(
      proxy.fetch("proj_1", "webhook", "https://api.example.com/second"),
    ).rejects.toBeInstanceOf(EgressPolicyError);
    releaseInFlight();
    await held;

    expect(audits.some((a) => a.decision === "blocked" && a.target_host === "blocked.example.net")).toBe(true);
    expect(audits.some((a) => a.decision === "allowed" && a.resolved_ip === "93.184.216.34" && a.http_status === 200)).toBe(true);
  });
});

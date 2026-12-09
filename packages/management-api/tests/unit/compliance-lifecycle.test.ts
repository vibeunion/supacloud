import { describe, expect, test } from "bun:test";
import type { SQL } from "bun";
import type { Project } from "../../src/db";
import { createProjectComplianceRoutes } from "../../src/routes/project-compliance";
import {
  ComplianceLifecycleService,
  complianceLifecycleInternals,
} from "../../src/services/compliance-lifecycle.service";
import { ProjectAiGatewayService } from "../../src/services/project-ai-gateway.service";
import { createPlatformCapability } from "../../src/utils/platform-capability";

function makeProject(configPatch: Record<string, unknown> = {}): Project {
  return {
    id: "proj-comp-1",
    ref: "proj-comp",
    organization_id: null,
    name: "Compliance Project",
    db_name: "supa_comp",
    db_user: "supa_comp",
    db_password: "pw",
    jwt_secret: "jwt",
    anon_key: "anon",
    service_role_key: "service",
    s3_bucket: "bucket",
    region: "local",
    status: "active",
    config: configPatch,
    created_at: new Date("2026-01-01T00:00:00Z"),
    updated_at: new Date("2026-01-01T00:00:00Z"),
  };
}

describe("compliance, PII redaction, storage lifecycle TTL & right-to-erasure", () => {
  test("luhnCheck and redactPiiText/redactPiiValue redact sensitive entities across mask, partial, and hash modes", () => {
    expect(complianceLifecycleInternals.luhnCheck("4111111111111111")).toBe(true);
    expect(complianceLifecycleInternals.luhnCheck("4111111111111112")).toBe(false);

    const sample =
      "Email alice@example.com phone 13800138000 ID 11010519491231002X card 4111-1111-1111-1111 jwt eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjMifQ.signature_part_xyz";
    const masked = complianceLifecycleInternals.redactPiiText(sample, { mode: "mask" });
    expect(masked.redacted).not.toContain("alice@example.com");
    expect(masked.redacted).not.toContain("13800138000");
    expect(masked.redacted).not.toContain("11010519491231002X");
    expect(masked.redacted).not.toContain("4111-1111-1111-1111");
    expect(masked.redacted).not.toContain("signature_part_xyz");
    expect(masked.findings.some((f) => f.category === "email")).toBe(true);
    expect(masked.findings.some((f) => f.category === "credit_card")).toBe(true);

    const partial = complianceLifecycleInternals.redactPiiValue(
      { user: { email: "bob@company.org", mobile: "13912345678" } },
      { mode: "partial" },
    );
    expect(partial.redacted.user.email).toBe("b***@company.org");
    expect(partial.redacted.user.mobile).toBe("139****5678");

    const hashedA = complianceLifecycleInternals.redactPiiText("Contact alice@example.com", { mode: "hash" });
    const hashedB = complianceLifecycleInternals.redactPiiText("Contact alice@example.com", { mode: "hash" });
    expect(hashedA.redacted).toBe(hashedB.redacted);
    expect(hashedA.redacted).toContain("[HASH:EMAIL:");
  });

  test("AI Gateway chatCompletions & embeddings redact PII when ai.redact_pii is enabled", async () => {
    const upstreamPayloads: unknown[] = [];
    const fakeAiDb = Object.assign(
      async (strings: TemplateStringsArray) => {
        if (strings.join("?").includes("COUNT(*)::int AS count")) return [{ count: 0 }];
        return [];
      },
      { unsafe: async () => [] },
    ) as unknown as SQL;

    const gateway = new ProjectAiGatewayService({
      db: fakeAiDb,
      readSecret: async () => "sk-proj-test",
      evaluateEgress: async (_ref, url) => ({ url, bypassAllowed: true }),
      recordUsage: async () => true,
      summarizeUsage: async (ref) => ({
        project_ref: ref,
        daily: { requests: 0, prompt_tokens: 0, completion_tokens: 0, total_tokens: 0, cost_microunits: 0 },
        monthly: { requests: 0, prompt_tokens: 0, completion_tokens: 0, total_tokens: 0, cost_microunits: 0 },
      }),
      findProject: async () =>
        makeProject({
          ai_gateway: {
            enabled: true,
            default_provider: "openai",
            default_model: "gpt-4o-mini",
            redact_pii: true,
            providers: {
              openai: {
                kind: "openai",
                base_url: "https://api.openai.com/v1",
                secret_name: "provider_openai_api_key",
                default_model: "gpt-4o-mini",
              },
            },
          },
        }),
      fetcher: (async (_url: string | URL | Request, init?: RequestInit) => {
        upstreamPayloads.push(JSON.parse(String(init?.body)));
        return Response.json({
          id: "cmpl_1",
          usage: { prompt_tokens: 5, completion_tokens: 5, total_tokens: 10 },
          choices: [{ message: { role: "assistant", content: "ok" } }],
        });
      }) as typeof fetch,
    });

    await gateway.chatCompletions("proj-comp", {
      messages: [{ role: "user", content: "My email is leak@secret.com and phone 13800138000" }],
    });
    await gateway.embeddings("proj-comp", {
      input: ["Call 13900001111 please"],
    });

    expect(upstreamPayloads.length).toBe(2);
    const chatReq = upstreamPayloads[0] as { messages: Array<{ content: string }> };
    expect(chatReq.messages[0]?.content).not.toContain("leak@secret.com");
    expect(chatReq.messages[0]?.content).not.toContain("13800138000");

    const embReq = upstreamPayloads[1] as { input: string[] };
    expect(embReq.input[0]).not.toContain("13900001111");
  });

  test("runLifecycleSweep & executeErasure support dry-run preview and cascading deletion", async () => {
    const rules = new Map<string, Record<string, unknown>>();
    const erasuredRows: Record<string, unknown>[] = [];
    const deletedFiles: Array<{ bucket: string; path: string }> = [];
    const tenantQueries: string[] = [];

    const db = Object.assign(
      async (strings: TemplateStringsArray, ...values: unknown[]): Promise<unknown[]> => {
        const q = strings.join("?");
        if (q.includes("INSERT INTO project_storage_lifecycle_rules")) {
          const [id, projectRef, bucket, prefix, days, enabled] = values as [
            string,
            string,
            string,
            string,
            number,
            boolean,
          ];
          const row = {
            id,
            project_ref: projectRef,
            bucket,
            prefix,
            expire_after_days: days,
            enabled,
            last_run_at: null,
            last_deleted_count: 0,
            created_at: "2026-01-01T00:00:00Z",
            updated_at: "2026-01-01T00:00:00Z",
          };
          rules.set(id, row);
          return [row];
        }
        if (q.includes("UPDATE project_storage_lifecycle_rules")) {
          const [deletedCount, , ruleId] = values as [number, string, string];
          const existing = rules.get(ruleId);
          if (existing) {
            existing["last_deleted_count"] = deletedCount;
            existing["last_run_at"] = "2026-06-01T00:00:00Z";
          }
          return [];
        }
        if (q.includes("FROM project_storage_lifecycle_rules")) {
          return [...rules.values()];
        }
        if (q.includes("DELETE FROM project_notification_inbox")) {
          return [{ id: "n1" }, { id: "n2" }];
        }
        if (q.includes("FROM project_notification_inbox")) {
          return [{ count: 2 }];
        }
        if (q.includes("INSERT INTO project_erasure_requests")) {
          const [id, projectRef, subjectId, targetsJson, dryRun, summaryJson] = values as [
            string,
            string,
            string,
            string,
            boolean,
            string,
          ];
          const row = {
            id,
            project_ref: projectRef,
            subject_id: subjectId,
            targets: JSON.parse(targetsJson),
            dry_run: dryRun,
            status: "completed",
            summary: JSON.parse(summaryJson),
            created_at: "2026-06-01T00:00:00Z",
            completed_at: "2026-06-01T00:00:00Z",
          };
          erasuredRows.push(row);
          return [row];
        }
        return [];
      },
      { unsafe: async () => [] },
    ) as unknown as SQL;

    const tenantDb = Object.assign(async () => [], {
      unsafe: async (query: string) => {
        tenantQueries.push(query);
        if (query.startsWith("DELETE FROM storage.objects")) return [];
        if (query.includes("FROM storage.objects")) {
          return [
            { id: "obj-1", name: "tmp/a.txt" },
            { id: "obj-2", name: "tmp/b.txt" },
          ];
        }
        if (query.startsWith("SELECT COUNT(*)")) {
          return [{ count: 3 }];
        }
        if (query.startsWith("DELETE FROM ")) {
          return [{ id: "1" }, { id: "2" }, { id: "3" }];
        }
        return [];
      },
    }) as unknown as SQL;

    const service = new ComplianceLifecycleService({
      db,
      findProject: async () => makeProject(),
      getTenantDb: async () => tenantDb,
      deleteStorageFile: async (_ref, bucket, path) => {
        deletedFiles.push({ bucket, path });
        return true;
      },
    });

    await service.upsertLifecycleRule("proj-comp", {
      id: "rule-tmp",
      bucket: "uploads",
      prefix: "tmp/",
      expire_after_days: 7,
    });

    const drySweep = await service.runLifecycleSweep("proj-comp", { dry_run: true });
    expect(drySweep.matched_objects).toBe(2);
    expect(drySweep.deleted_objects).toBe(0);
    expect(deletedFiles.length).toBe(0);

    const realSweep = await service.runLifecycleSweep("proj-comp", { dry_run: false });
    expect(realSweep.matched_objects).toBe(2);
    expect(realSweep.deleted_objects).toBe(2);
    expect(deletedFiles).toEqual([
      { bucket: "uploads", path: "tmp/a.txt" },
      { bucket: "uploads", path: "tmp/b.txt" },
    ]);

    const erasure = await service.executeErasure("proj-comp", {
      subject_id: "user_42",
      emails: ["user42@example.com"],
      tables: [{ table: "profiles", column: "user_id" }],
      storage_prefixes: [{ bucket: "avatars", prefix: "user_42/" }],
      search_collections: ["notes"],
      scrub_notifications: true,
      dry_run: false,
    });
    expect(erasure.status).toBe("completed");
    expect(erasure.summary).toEqual({
      tables: { "public.profiles": 3 },
      storage: { "avatars/user_42/": 2 },
      search: { notes: 3 },
      notifications_scrubbed: 4,
    });
    expect(tenantQueries.some((q) => q.includes('DELETE FROM supacloud_search."chunks_notes"'))).toBe(true);

    const secret = "comp-secret";
    const app = createProjectComplianceRoutes({
      service,
      capabilitySecret: secret,
      requireProject: async () => ({ status: 401, body: { error: "unauthorized" } }),
    });
    const cap = createPlatformCapability(secret, { projectRef: "proj-comp", subject: "fn-compliance", scopes: ["compliance"], ttlMs: 60_000 });
    const res = await app.handle(
      new Request("http://localhost/v1/projects/proj-comp/compliance/pii/redact", {
        method: "POST",
        headers: { "content-type": "application/json", "x-supacloud-capability": cap },
        body: JSON.stringify({ text: "hello@example.com", mode: "mask" }),
      }),
    );
    expect(res.status).toBe(200);
    const json = (await res.json()) as { redacted: string };
    expect(json.redacted).not.toContain("hello@example.com");
  });
});

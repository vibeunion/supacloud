import { describe, expect, test } from "bun:test";
import { Elysia } from "elysia";
import type { Project } from "../../src/db";
import { createProjectAuditSinkRoutes } from "../../src/routes/project-audit-sink";
import { createProjectBrowserRoutes } from "../../src/routes/project-browser";
import { createProjectComplianceRoutes } from "../../src/routes/project-compliance";
import { createProjectContentRoutes } from "../../src/routes/project-content";
import { createProjectDocumentRoutes } from "../../src/routes/project-documents";
import { createProjectMeteringRoutes } from "../../src/routes/project-metering";
import { createProjectNotificationRoutes } from "../../src/routes/project-notifications";
import { AuditSinkService } from "../../src/services/audit-sink.service";
import { BrowserRenderService } from "../../src/services/browser-render.service";
import { ComplianceLifecycleService } from "../../src/services/compliance-lifecycle.service";
import { ContentExtractService } from "../../src/services/content-extract.service";
import { DocumentIngestService } from "../../src/services/document-ingest.service";
import { createPlatformCapability } from "../../src/utils/platform-capability";
import {
  auditBindingController,
  browserBindingController,
  complianceBindingController,
  contentBindingController,
  documentsBindingController,
  runWithPlatformBindings,
} from "../../../edge-runtime/internal-bindings";

function makeProject(ref: string): Project {
  return {
    id: `${ref}-id`,
    ref,
    organization_id: null,
    name: ref,
    db_name: `supa_${ref}`,
    db_user: `supa_${ref}`,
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

describe("SupaCloud multi-tenant E2E integration (Edge Bindings -> Capability HMAC -> Management API Routes)", () => {
  test("verifies end-to-end execution across bindings and enforces strict cross-tenant & scope isolation", async () => {
    const capSecret = "e2e-shared-hmac-secret";
    const projects = new Map<string, Project>([
      ["proj-alpha", makeProject("proj-alpha")],
      ["proj-beta", makeProject("proj-beta")],
    ]);
    const findProject = async (ref: string) => projects.get(ref) ?? null;

    const indexedDocs: Array<{ projectRef: string; collection: string; docs: unknown[] }> = [];
    const recordedAudits: Array<{ projectRef: string | null; action: string; actor: string }> = [];

    const docIngestSvc = new DocumentIngestService({
      findProject,
      indexDocuments: async (projectRef, collection, docs) => {
        indexedDocs.push({ projectRef, collection, docs });
        return { embedded_chunks: docs.length, skipped_chunks: 0 };
      },
    });
    const browserSvc = new BrowserRenderService({
      findProject,
      evaluateEgress: async (_ref, url) => ({ url, bypassAllowed: true }),
      driver: {
        isAvailable: async () => true,
        screenshot: async ({ resolvedUrl }) => ({
          bytes: new Uint8Array([1, 2, 3]),
          contentType: "image/png",
          finalUrl: resolvedUrl,
          title: "Alpha Shot",
        }),
        pdf: async ({ resolvedUrl }) => ({
          bytes: Buffer.from("%PDF-1.4\n"),
          finalUrl: resolvedUrl,
          title: "Alpha PDF",
        }),
        scrape: async ({ resolvedUrl }) => ({
          html: "<html><body><h1>Alpha App</h1></body></html>",
          finalUrl: resolvedUrl,
          title: "Alpha App",
          selectors: { title: ["Alpha App"] },
        }),
      },
    });
    const auditSvc = new AuditSinkService({
      findProject,
      appendAudit: async (ev) => {
        recordedAudits.push({ projectRef: ev.projectRef, action: ev.action, actor: ev.actor });
        return { id: "aud_e2e_1", action: ev.action };
      },
    });
    const contentSvc = new ContentExtractService({
      findProject,
      egressFetch: async () => new Response("<html><body><p>Extracted E2E</p></body></html>", { headers: { "content-type": "text/html" } }),
    });
    const complianceSvc = new ComplianceLifecycleService({ findProject });

    const denyUserAuth = async () => ({ status: 401, body: { error: "unauthorized" } });
    const app = new Elysia()
      .use(createProjectDocumentRoutes({ ingestService: docIngestSvc, capabilitySecret: capSecret, requireProject: denyUserAuth }))
      .use(createProjectBrowserRoutes({ service: browserSvc, capabilitySecret: capSecret, requireProject: denyUserAuth }))
      .use(createProjectAuditSinkRoutes({ service: auditSvc, capabilitySecret: capSecret, requireProject: denyUserAuth }))
      .use(createProjectContentRoutes({ service: contentSvc, capabilitySecret: capSecret, requireProject: denyUserAuth }))
      .use(createProjectComplianceRoutes({ service: complianceSvc, capabilitySecret: capSecret, requireProject: denyUserAuth }))
      .use(createProjectNotificationRoutes({ capabilitySecret: capSecret, requireProject: denyUserAuth }))
      .use(createProjectMeteringRoutes({ capabilitySecret: capSecret, requireProject: denyUserAuth }));

    const handleFetch = async (input: string, init?: RequestInit): Promise<Response> => {
      return await app.handle(new Request(input, init));
    };

    const originalDocFetch = (documentsBindingController as unknown as { fetchImpl: unknown }).fetchImpl;
    const originalBrowserFetch = (browserBindingController as unknown as { fetchImpl: unknown }).fetchImpl;
    const originalAuditFetch = (auditBindingController as unknown as { fetchImpl: unknown }).fetchImpl;
    const originalContentFetch = (contentBindingController as unknown as { fetchImpl: unknown }).fetchImpl;
    const originalComplianceFetch = (complianceBindingController as unknown as { fetchImpl: unknown }).fetchImpl;

    (documentsBindingController as unknown as { fetchImpl: typeof handleFetch }).fetchImpl = handleFetch;
    (browserBindingController as unknown as { fetchImpl: typeof handleFetch }).fetchImpl = handleFetch;
    (auditBindingController as unknown as { fetchImpl: typeof handleFetch }).fetchImpl = handleFetch;
    (contentBindingController as unknown as { fetchImpl: typeof handleFetch }).fetchImpl = handleFetch;
    (complianceBindingController as unknown as { fetchImpl: typeof handleFetch }).fetchImpl = handleFetch;

    try {
      const alphaToken = createPlatformCapability(capSecret, {
        projectRef: "proj-alpha",
        subject: "fn-alpha",
        scopes: ["documents", "browser", "audit", "content", "compliance"],
        ttlMs: 60_000,
      });

      const runtimeSupaCloud = (globalThis as unknown as {
        SupaCloud: {
          documents: typeof documentsBindingController.facade;
          browser: typeof browserBindingController.facade;
          audit: typeof auditBindingController.facade;
          content: typeof contentBindingController.facade;
          compliance: typeof complianceBindingController.facade;
        };
      }).SupaCloud;

      await runWithPlatformBindings(
        {
          platform: {
            managementApiUrl: "http://mgmt.internal",
            projectRef: "proj-alpha",
            capabilityToken: alphaToken,
            documentsEnabled: true,
            browserEnabled: true,
            auditEnabled: true,
            contentEnabled: true,
            complianceEnabled: true,
            timeoutMs: 5_000,
          },
        },
        async () => {
          const ingestOut = await runtimeSupaCloud.documents.ingest<{ embedded_chunks: number }>({
            collection: "kb",
            filename: "readme.md",
            content_base64: Buffer.from("# Alpha\nMulti-tenant test").toString("base64"),
          });
          expect(ingestOut.embedded_chunks).toBe(1);

          const scrapeOut = await runtimeSupaCloud.browser.scrape<{ markdown: string }>({
            url: "https://alpha.example.com",
          });
          expect(scrapeOut.markdown).toContain("Alpha App");

          const piiOut = await runtimeSupaCloud.compliance.redactPii<{ redacted: string }>({
            text: "alice@alpha.dev",
            mode: "partial",
          });
          expect(piiOut.redacted).toBe("a***@alpha.dev");

          await runtimeSupaCloud.audit.record({
            actor: "fn-alpha",
            action: "kb.indexed",
            resource_type: "collection",
            resource_id: "kb",
          });

          const contentOut = await runtimeSupaCloud.content.extract<{ markdown: string }>({
            url: "https://docs.alpha.dev",
          });
          expect(contentOut.markdown).toContain("Extracted E2E");
        },
      );

      expect(indexedDocs[0]?.projectRef).toBe("proj-alpha");
      expect(recordedAudits).toEqual([
        { projectRef: "proj-alpha", action: "kb.indexed", actor: "fn-alpha" },
      ]);

      // Cross-tenant isolation check: alphaToken CANNOT access proj-beta
      const crossTenantRes = await app.handle(
        new Request("http://mgmt.internal/v1/projects/proj-beta/compliance/pii/redact", {
          method: "POST",
          headers: { "content-type": "application/json", "x-supacloud-capability": alphaToken },
          body: JSON.stringify({ text: "secret@beta.dev" }),
        }),
      );
      expect(crossTenantRes.status).toBe(401);

      // Scope isolation check: alphaToken lacks "metering" scope
      const missingScopeRes = await app.handle(
        new Request("http://mgmt.internal/v1/projects/proj-alpha/metering/check", {
          method: "POST",
          headers: { "content-type": "application/json", "x-supacloud-capability": alphaToken },
          body: JSON.stringify({ subject_id: "u1", feature_key: "seats" }),
        }),
      );
      expect(missingScopeRes.status).toBe(401);
    } finally {
      (documentsBindingController as unknown as { fetchImpl: unknown }).fetchImpl = originalDocFetch;
      (browserBindingController as unknown as { fetchImpl: unknown }).fetchImpl = originalBrowserFetch;
      (auditBindingController as unknown as { fetchImpl: unknown }).fetchImpl = originalAuditFetch;
      (contentBindingController as unknown as { fetchImpl: unknown }).fetchImpl = originalContentFetch;
      (complianceBindingController as unknown as { fetchImpl: unknown }).fetchImpl = originalComplianceFetch;
    }
  });
});

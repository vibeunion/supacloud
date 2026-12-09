import { describe, expect, test } from "bun:test";
import type { SQL } from "bun";
import type { Project } from "../../src/db";
import { createProjectDocumentRoutes } from "../../src/routes/project-documents";
import {
  DocumentRenderService,
  documentRenderInternals,
} from "../../src/services/document-render.service";
import { createPlatformCapability } from "../../src/utils/platform-capability";

function makeProject(): Project {
  return {
    id: "proj-doc-1",
    ref: "tenant-doc",
    organization_id: null,
    name: "Docs Project",
    db_name: "supa_tenant_doc",
    db_user: "supa_tenant_doc",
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

describe("document render service", () => {
  test("interpolates variables, strips HTML/Typst cleanly, and generates valid multi-page built-in PDF", () => {
    expect(
      documentRenderInternals.interpolateTemplate("Hello {{customer.name}} #{{id}}", {
        customer: { name: "Ada" },
        id: 42,
      }),
    ).toBe("Hello Ada #42");

    const strippedHtml = documentRenderInternals.stripHtmlToStructuredText(
      "<h1>Report</h1><p>Line &amp; <strong>item</strong></p><script>evil()</script><li>One</li>",
    );
    expect(strippedHtml).toContain("# Report");
    expect(strippedHtml).toContain("Line & item");
    expect(strippedHtml).toContain("- One");
    expect(strippedHtml).not.toContain("evil()");

    const invoiceMd = documentRenderInternals.buildInvoiceMarkdown({
      invoice_number: "INV-2026-01",
      currency: "USD",
      from: { name: "SupaCloud Inc." },
      to: { name: "Acme Corp" },
      items: [{ description: "Pro Tier", quantity: 2, unit_price: 25 }],
      tax_rate: 0.1,
    });
    expect(invoiceMd).toContain("Total: 55.00 USD");

    const longText = Array.from({ length: 120 }, (_, i) => `Line ${i + 1}: document rendering test payload.`).join("\n");
    const rendered = documentRenderInternals.renderBuiltinPdf({
      title: "Multi Page Report",
      text: longText,
    });
    const textPdf = Buffer.from(rendered.pdf).toString("latin1");
    expect(textPdf.startsWith("%PDF-1.4\n")).toBe(true);
    expect(textPdf.endsWith("%%EOF\n")).toBe(true);
    expect(rendered.pages).toBeGreaterThan(1);
    expect(documentRenderInternals.countPdfPages(rendered.pdf)).toBe(rendered.pages);
  });

  test("manages templates, renders with fallback or Typst compiler, and optionally uploads to storage", async () => {
    const templates = new Map<string, Record<string, unknown>>();
    const uploads: Array<{ bucket: string; path: string; bytes: number }> = [];

    const dbFn = async (strings: TemplateStringsArray, ...values: unknown[]): Promise<unknown[]> => {
      const query = strings.join("?");
      if (query.includes("INSERT INTO project_document_templates")) {
        const [project_ref, name, format, source, defaultVarsJson] = values as [
          string,
          string,
          string,
          string,
          string,
        ];
        const row = {
          project_ref,
          name,
          format,
          source,
          default_variables: JSON.parse(defaultVarsJson),
          updated_at: "2026-01-01T00:00:00.000Z",
        };
        templates.set(name, row);
        return [row];
      }
      if (query.includes("FROM project_document_templates") && query.includes("AND name =")) {
        const [, name] = values as [string, string];
        const found = templates.get(name);
        return found ? [found] : [];
      }
      if (query.includes("FROM project_document_templates")) {
        return [...templates.values()];
      }
      if (query.includes("DELETE FROM project_document_templates")) {
        const [, name] = values as [string, string];
        return templates.delete(name) ? [{ name }] : [];
      }
      return [];
    };
    const db = Object.assign(dbFn, { unsafe: async () => [] }) as unknown as SQL;

    const service = new DocumentRenderService({
      db,
      findProject: async () => makeProject(),
      probeTypst: async () => ({ available: false, binary: "typst", version: null }),
      uploadToStorage: async (_ref, bucket, path, pdf) => {
        uploads.push({ bucket, path, bytes: pdf.byteLength });
        return true;
      },
    });

    await service.upsertTemplate("tenant-doc", "receipt", {
      format: "markdown",
      source: "# Receipt {{order_id}}\nTotal: {{total}}",
      default_variables: { total: "$0.00" },
    });

    const rendered = await service.renderDocument("tenant-doc", {
      template_name: "receipt",
      variables: { order_id: "ORD-99", total: "$99.00" },
      save_to_storage: { bucket: "invoices", path: "2026/ord-99.pdf" },
    });
    expect(rendered.engine).toBe("builtin");
    expect(rendered.storage).toEqual({ bucket: "invoices", path: "2026/ord-99.pdf", uploaded: true });
    expect(uploads.length).toBe(1);

    await expect(
      service.renderDocument("tenant-doc", {
        format: "typst",
        engine: "typst",
        fallback_to_builtin: false,
        source: "= Hi",
      }),
    ).rejects.toThrow(/unavailable/);

    const routes = createProjectDocumentRoutes({
      service,
      capabilitySecret: "doc-cap-secret",
      requireProject: async () => ({ status: 401, body: { error: "Unauthorized" } }),
    });
    const docToken = createPlatformCapability("doc-cap-secret", {
      projectRef: "tenant-doc",
      subject: "fn-invoice",
      scopes: ["documents"],
      ttlMs: 60_000,
    });
    const res = await routes.handle(new Request("http://localhost/v1/projects/tenant-doc/documents/render", {
      method: "POST",
      headers: { "content-type": "application/json", "x-supacloud-capability": docToken },
      body: JSON.stringify({ format: "markdown", source: "# Invoice 1" }),
    }));
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("application/pdf");
    const pdfBytes = new Uint8Array(await res.arrayBuffer());
    expect(Buffer.from(pdfBytes.subarray(0, 5)).toString("ascii")).toBe("%PDF-");
  });
});

import { describe, expect, test } from "bun:test";
import { createSupaCloudClient, SupaCloudApiError, SupaCloudPdfClient } from "./index.js";

describe("SupaCloudPdfClient", () => {
  test("builds public, authenticated, signed, and metadata URLs", () => {
    const client = new SupaCloudPdfClient({
      managementApiUrl: "https://api.example.com/",
      storageBaseUrl: "https://proj1.api.example.com/",
      projectRef: "proj1",
      getAccessToken: () => "user-jwt",
    });

    expect(
      client.getPublicPageUrl("invoices", "2026/a b/report.pdf", {
        page: 2,
        dpi: 150,
        format: "webp",
        maxWidth: 800,
      }),
    ).toBe(
      "https://proj1.api.example.com/storage/v1/render/pdf/public/invoices/2026/a%20b/report.pdf?page=2&dpi=150&format=webp&maxWidth=800",
    );

    expect(
      client.getAuthenticatedPageUrl("invoices", "doc.pdf", {
        page: 1,
        format: "jpeg",
        quality: 75,
      }),
    ).toBe(
      "https://proj1.api.example.com/storage/v1/render/pdf/authenticated/invoices/doc.pdf?page=1&format=jpeg&quality=75",
    );

    expect(
      client.getSignedPageUrl("invoices", "doc.pdf", "sig_tok", 1900000000, {
        page: 3,
        format: "webp",
      }),
    ).toBe(
      "https://proj1.api.example.com/storage/v1/render/pdf/sign/invoices/doc.pdf?page=3&format=webp&token=sig_tok&expiresAt=1900000000",
    );

    expect(client.getPublicMetaUrl("invoices", "doc.pdf")).toBe(
      "https://proj1.api.example.com/storage/v1/render/pdf/meta/public/invoices/doc.pdf",
    );
    expect(client.getAuthenticatedMetaUrl("invoices", "doc.pdf")).toBe(
      "https://proj1.api.example.com/storage/v1/render/pdf/meta/authenticated/invoices/doc.pdf",
    );
  });

  test("fetches object metadata and renders object pages including 304 Not Modified", async () => {
    const calls: Array<{ url: string; headers: Headers }> = [];
    const client = new SupaCloudPdfClient({
      managementApiUrl: "https://api.example.com",
      storageBaseUrl: "https://proj1.api.example.com",
      projectRef: "proj1",
      apikey: "anon-key",
      getAccessToken: () => "jwt-123",
      transport: async (input, init) => {
        const url = String(input);
        const headers = new Headers(init?.headers);
        calls.push({ url, headers });
        if (url.includes("/render/pdf/meta/")) {
          return new Response(JSON.stringify({ pages: 5, format: "pdf", mime_type: "application/pdf" }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        if (headers.get("if-none-match") === '"etag-1"') {
          return new Response(null, {
            status: 304,
            headers: {
              ETag: '"etag-1"',
              "X-PDF-Page-Count": "5",
            },
          });
        }
        return new Response(new Uint8Array([1, 2, 3, 4]), {
          status: 200,
          headers: {
            "Content-Type": "image/webp",
            ETag: '"etag-1"',
            "X-PDF-Page-Count": "5",
            "X-SupaCloud-Transform-Cache": "MISS",
            "X-Image-Engine": "supacloud-image/rust",
          },
        });
      },
    });

    const meta = await client.getObjectMeta("private-docs", "scan.pdf");
    expect(meta).toEqual({ pages: 5, format: "pdf", mime_type: "application/pdf" });
    expect(calls[0]?.headers.get("authorization")).toBe("Bearer jwt-123");
    expect(calls[0]?.headers.get("apikey")).toBe("anon-key");

    const rendered = await client.renderObjectPage("private-docs", "scan.pdf", {
      page: 2,
      dpi: 150,
      format: "webp",
      maxWidth: 1200,
    });
    expect(rendered.notModified).toBe(false);
    expect(rendered.status).toBe(200);
    expect(rendered.pageCount).toBe(5);
    expect(rendered.etag).toBe('"etag-1"');
    expect(rendered.cacheStatus).toBe("MISS");
    expect(rendered.engine).toBe("supacloud-image/rust");
    expect(rendered.bytes).toEqual(new Uint8Array([1, 2, 3, 4]));

    const notModified = await client.renderObjectPage("private-docs", "scan.pdf", {
      page: 2,
      dpi: 150,
      format: "webp",
      maxWidth: 1200,
      ifNoneMatch: '"etag-1"',
    });
    expect(notModified.notModified).toBe(true);
    expect(notModified.status).toBe(304);
    expect(notModified.pageCount).toBe(5);
    expect(notModified.bytes.byteLength).toBe(0);
  });

  test("supports byte-stream inspect, single page, and batch pages decoding", async () => {
    const samplePdf = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d]);
    const page1Bytes = new Uint8Array([10, 20, 30]);
    const page2Bytes = new Uint8Array([40, 50, 60]);
    const urls: string[] = [];

    const client = new SupaCloudPdfClient({
      managementApiUrl: "https://api.example.com",
      projectRef: "proj1",
      getAccessToken: () => "service-jwt",
      transport: async (input, init) => {
        const url = String(input);
        urls.push(url);
        expect(new Headers(init?.headers).get("content-type")).toBe("application/pdf");
        if (url.endsWith("/transform/pdf/meta")) {
          return new Response(JSON.stringify({ pages: 2 }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        if (url.includes("/transform/pdf/page/1")) {
          return new Response(page1Bytes, {
            status: 200,
            headers: {
              "Content-Type": "image/webp",
              "X-PDF-Page-Count": "2",
            },
          });
        }
        if (url.includes("/transform/pdf/pages")) {
          return new Response(
            JSON.stringify({
              total_pages: 2,
              dpi: 150,
              content_type: "image/webp",
              pages: [
                {
                  page: 1,
                  content_type: "image/webp",
                  byte_length: page1Bytes.byteLength,
                  data_base64: Buffer.from(page1Bytes).toString("base64"),
                },
                {
                  page: 2,
                  content_type: "image/webp",
                  byte_length: page2Bytes.byteLength,
                  data_base64: Buffer.from(page2Bytes).toString("base64"),
                },
              ],
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        return new Response(JSON.stringify({ message: "Bad request" }), { status: 400 });
      },
    });

    expect(await client.inspectBytes(samplePdf)).toEqual({ pages: 2 });

    const single = await client.renderBytesPage(samplePdf, 1, {
      dpi: 150,
      format: "webp",
      maxWidth: 1000,
    });
    expect(single.contentType).toBe("image/webp");
    expect(single.pageCount).toBe(2);
    expect(single.bytes).toEqual(page1Bytes);

    const batch = await client.renderBytesPages(samplePdf, [1, 2], {
      dpi: 150,
      format: "webp",
    });
    expect(batch.totalPages).toBe(2);
    expect(batch.dpi).toBe(150);
    expect(batch.contentType).toBe("image/webp");
    expect(batch.pages).toHaveLength(2);
    expect(batch.pages[0]?.bytes).toEqual(page1Bytes);
    expect(batch.pages[1]?.bytes).toEqual(page2Bytes);
    expect(urls[2]).toContain("/transform/pdf/pages?dpi=150&format=webp&pages=1%2C2");
  });

  test("throws SupaCloudApiError on HTTP failure and exposes client.pdf on createSupaCloudClient", async () => {
    const fakeSupabase = {
      supabaseUrl: "https://proj1.api.example.com",
      supabaseKey: "anon-key",
      auth: { getSession: async () => ({ data: { session: { access_token: "tok" } } }) },
      from: () => ({}),
      rpc: async () => ({ data: null, error: null }),
      channel: () => ({}),
      functions: { invoke: async () => ({ data: null, error: null }) },
    };

    const client = createSupaCloudClient({
      supabase: fakeSupabase as never,
      managementApiUrl: "https://api.example.com",
      projectRef: "proj1",
    });

    expect(client.pdf.getPublicPageUrl("docs", "file.pdf", { page: 1 })).toBe(
      "https://proj1.api.example.com/storage/v1/render/pdf/public/docs/file.pdf?page=1",
    );
    expect(client.pdf.getPublicPagesUrl("docs", "file.pdf", "1-3", { dpi: 150, format: "webp" })).toBe(
      "https://proj1.api.example.com/storage/v1/render/pdf/pages/public/docs/file.pdf?dpi=150&format=webp&pages=1-3",
    );
    expect(client.pdf.getAuthenticatedPagesUrl("docs", "file.pdf", [1, 2], { format: "webp" })).toBe(
      "https://proj1.api.example.com/storage/v1/render/pdf/pages/authenticated/docs/file.pdf?format=webp&pages=1%2C2",
    );
    expect(client.pdf.getSignedPagesUrl("docs", "file.pdf", "1-2", "sig", 1900000000, { dpi: 120 })).toBe(
      "https://proj1.api.example.com/storage/v1/render/pdf/pages/sign/docs/file.pdf?dpi=120&pages=1-2&token=sig&expiresAt=1900000000",
    );

    const objectPagesBytes1 = new Uint8Array([7, 8, 9]);
    const objectBatchClient = new SupaCloudPdfClient({
      managementApiUrl: "https://api.example.com",
      storageBaseUrl: "https://proj1.api.example.com",
      projectRef: "proj1",
      getAccessToken: () => "tok",
      transport: async (input, init) => {
        expect(String(input)).toBe(
          "https://proj1.api.example.com/storage/v1/render/pdf/pages/authenticated/private-docs/scan.pdf?dpi=150&format=webp&pages=1-2",
        );
        expect(new Headers(init?.headers).get("authorization")).toBe("Bearer tok");
        return new Response(
          JSON.stringify({
            total_pages: 4,
            dpi: 150,
            content_type: "image/webp",
            pages: [
              {
                page: 1,
                content_type: "image/webp",
                byte_length: objectPagesBytes1.byteLength,
                data_base64: Buffer.from(objectPagesBytes1).toString("base64"),
              },
            ],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      },
    });
    const objBatch = await objectBatchClient.renderObjectPages("private-docs", "scan.pdf", "1-2", {
      dpi: 150,
      format: "webp",
    });
    expect(objBatch.totalPages).toBe(4);
    expect(objBatch.pages[0]?.bytes).toEqual(objectPagesBytes1);

    const failing = new SupaCloudPdfClient({
      managementApiUrl: "https://api.example.com",
      projectRef: "proj1",
      getAccessToken: () => "tok",
      transport: async () =>
        new Response(JSON.stringify({ message: "Forbidden" }), {
          status: 403,
          headers: { "Content-Type": "application/json" },
        }),
    });

    await expect(failing.getObjectMeta("private", "a.pdf")).rejects.toBeInstanceOf(SupaCloudApiError);
  });

  test("creates single-page and document-scoped signed PDF URLs", async () => {
    const requests: Array<{ url: string; body: Record<string, unknown> }> = [];
    const client = new SupaCloudPdfClient({
      managementApiUrl: "https://api.example.com",
      storageBaseUrl: "https://proj1.api.example.com",
      projectRef: "proj1",
      getAccessToken: () => "jwt-sign",
      transport: async (input, init) => {
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        requests.push({ url: String(input), body });
        if (body.scope === "pdf") {
          return new Response(JSON.stringify({
            signedURL: "/render/pdf/sign/private-docs/book.pdf?token=doc_tok&expiresAt=1900000200&scope=pdf&dpi=150&format=webp&maxWidth=1024",
          }), { status: 200, headers: { "Content-Type": "application/json" } });
        }
        return new Response(JSON.stringify({
          signedURL: "/render/pdf/sign/private-docs/book.pdf?token=page_tok&expiresAt=1900000100&page=2&format=webp",
        }), { status: 200, headers: { "Content-Type": "application/json" } });
      },
    });

    const single = await client.createSignedPageUrl("private-docs", "book.pdf", 60, { page: 2, format: "webp" });
    expect(single.signedUrl).toBe(
      "https://proj1.api.example.com/storage/v1/render/pdf/sign/private-docs/book.pdf?token=page_tok&expiresAt=1900000100&page=2&format=webp",
    );
    expect(single.expiresAt).toBe(1900000100);
    expect(requests[0]?.body.renderType).toBe("pdf");

    const doc = await client.createSignedDocumentUrls("private-docs", "book.pdf", 120, {
      dpi: 150,
      format: "webp",
      maxWidth: 1024,
    });
    expect(doc.token).toBe("doc_tok");
    expect(doc.getPageUrl(5)).toBe(
      "https://proj1.api.example.com/storage/v1/render/pdf/sign/private-docs/book.pdf?page=5&dpi=150&format=webp&maxWidth=1024&token=doc_tok&expiresAt=1900000200&scope=pdf",
    );
    expect(doc.getPagesUrl("1-4")).toBe(
      "https://proj1.api.example.com/storage/v1/render/pdf/pages/sign/private-docs/book.pdf?dpi=150&format=webp&maxWidth=1024&pages=1-4&token=doc_tok&expiresAt=1900000200&scope=pdf",
    );
    expect(doc.getMetaUrl()).toBe(
      "https://proj1.api.example.com/storage/v1/render/pdf/meta/sign/private-docs/book.pdf?dpi=150&format=webp&maxWidth=1024&token=doc_tok&expiresAt=1900000200&scope=pdf",
    );
  });
});

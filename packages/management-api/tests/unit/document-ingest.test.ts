import { describe, expect, test } from "bun:test";
import { deflateRawSync, deflateSync } from "node:zlib";
import type { SQL } from "bun";
import type { Project } from "../../src/db";
import { createProjectDocumentRoutes } from "../../src/routes/project-documents";
import {
  DocumentIngestService,
  documentIngestInternals,
} from "../../src/services/document-ingest.service";
import { StoragePostprocessService } from "../../src/services/storage-postprocess.service";
import { AppError } from "../../src/utils/errors";
import { createPlatformCapability } from "../../src/utils/platform-capability";

function makeProject(ref = "proj-doc-ingest"): Project {
  return {
    id: "proj-doc-ingest-1",
    ref,
    organization_id: null,
    name: "Doc Ingest Project",
    db_name: "supa_doc_ingest",
    db_user: "supa_doc_ingest",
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

function buildZipBuffer(entries: Array<{ name: string; data: Uint8Array; method?: 0 | 8 }>): Uint8Array {
  const parts: Buffer[] = [];
  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, "utf8");
    const method = entry.method ?? 8;
    const compressed = method === 8 ? deflateRawSync(entry.data) : Buffer.from(entry.data);
    const header = Buffer.alloc(30);
    header.writeUInt32LE(0x04034b50, 0);
    header.writeUInt16LE(20, 4);
    header.writeUInt16LE(0, 6);
    header.writeUInt16LE(method, 8);
    header.writeUInt32LE(compressed.byteLength, 18);
    header.writeUInt32LE(entry.data.byteLength, 22);
    header.writeUInt16LE(nameBuf.byteLength, 26);
    header.writeUInt16LE(0, 28);
    parts.push(header, nameBuf, compressed);
  }
  return new Uint8Array(Buffer.concat(parts));
}

describe("document ingest & multi-modal parsing", () => {
  test("extracts DOCX & PPTX OOXML text via bounded inflate and guards against ZIP bombs", () => {
    const docx = buildZipBuffer([
      {
        name: "word/document.xml",
        data: Buffer.from(
          '<?xml version="1.0"?><w:document><w:body><w:p><w:r><w:t>Hello &amp; Welcome</w:t></w:r></w:p><w:p><w:r><w:t>Clause 2</w:t></w:r></w:p></w:body></w:document>',
        ),
      },
    ]);
    const docxParsed = documentIngestInternals.extractTextFromDocxBytes(docx);
    expect(docxParsed.parts).toBe(1);
    expect(docxParsed.text).toBe("Hello & Welcome\nClause 2");

    const pptx = buildZipBuffer([
      {
        name: "ppt/slides/slide2.xml",
        data: Buffer.from("<p:sld><a:t>Second Slide</a:t></p:sld>"),
      },
      {
        name: "ppt/slides/slide1.xml",
        data: Buffer.from("<p:sld><a:t>Cover Deck</a:t></p:sld>"),
      },
    ]);
    const pptxParsed = documentIngestInternals.extractTextFromPptxBytes(pptx);
    expect(pptxParsed.slides).toBe(2);
    expect(pptxParsed.text).toContain("## Slide 1\nCover Deck");
    expect(pptxParsed.text).toContain("## Slide 2\nSecond Slide");
    expect(pptxParsed.text.indexOf("Cover Deck")).toBeLessThan(pptxParsed.text.indexOf("Second Slide"));

    const oversized = buildZipBuffer([
      { name: "word/document.xml", data: Buffer.alloc(1024 * 64, 0x41) },
    ]);
    expect(() => documentIngestInternals.extractTextFromDocxBytes(oversized, 1024)).toThrow(AppError);
  });

  test("extracts PDF plain and FlateDecode text streams cleanly", () => {
    const streamBody = Buffer.from("BT /F1 12 Tf (Quarterly Report 2026) Tj ET");
    const deflated = deflateSync(streamBody);
    const pdfBuffer = Buffer.concat([
      Buffer.from("%PDF-1.4\n1 0 obj << /Type /Page >> endobj\n2 0 obj << /Filter /FlateDecode /Length "),
      Buffer.from(String(deflated.byteLength)),
      Buffer.from(" >>\nstream\n"),
      deflated,
      Buffer.from("\nendstream\nendobj\n%%EOF"),
    ]);
    const parsed = documentIngestInternals.extractTextFromPdfBytes(new Uint8Array(pdfBuffer));
    expect(parsed.pagesEstimate).toBe(1);
    expect(parsed.text).toContain("Quarterly Report 2026");
  });

  test("DocumentIngestService handles HTML, image OCR hook, search ingest, and /parse /ingest routes", async () => {
    const indexedDocs: Array<{ collection: string; docs: unknown[] }> = [];
    const service = new DocumentIngestService({
      findProject: async (ref) => makeProject(ref),
      ocrExtractor: async ({ filename }) => `Extracted OCR from ${filename ?? "image"}`,
      indexDocuments: async (_ref, collection, docs) => {
        indexedDocs.push({ collection, docs });
        return { embedded_chunks: docs.length, skipped_chunks: 0 };
      },
    });

    const htmlRes = await service.parse("proj-doc-ingest", {
      filename: "guide.html",
      content_base64: Buffer.from("<html><head><title>Guide</title></head><body><main><p>SupaCloud RAG</p></main></body></html>").toString("base64"),
    });
    expect(htmlRes.format).toBe("html");
    expect(htmlRes.text).toContain("SupaCloud RAG");

    const pngHeader = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00]);
    const ocrRes = await service.ingest("proj-doc-ingest", {
      collection: "knowledge_base",
      filename: "scan.png",
      content_base64: Buffer.from(pngHeader).toString("base64"),
    });
    expect(ocrRes.format).toBe("image");
    expect(ocrRes.text).toBe("Extracted OCR from scan.png");
    expect(ocrRes.embedded_chunks).toBe(1);
    expect(indexedDocs.length).toBe(1);

    const noOcrService = new DocumentIngestService({
      findProject: async (ref) => makeProject(ref),
    });
    await expect(
      noOcrService.parse("proj-doc-ingest", {
        filename: "scan.png",
        content_base64: Buffer.from(pngHeader).toString("base64"),
        ocr_mode: "require",
      }),
    ).rejects.toThrow(/OCR/i);

    const secret = "doc-ingest-secret";
    const app = createProjectDocumentRoutes({
      ingestService: service,
      capabilitySecret: secret,
      requireProject: async () => ({ status: 401, body: { error: "unauthorized" } }),
    });
    const cap = createPlatformCapability(secret, {
      projectRef: "proj-doc-ingest",
      subject: "fn-docs",
      scopes: ["documents"],
      ttlMs: 60_000,
    });
    const res = await app.handle(
      new Request("http://localhost/v1/projects/proj-doc-ingest/documents/ingest", {
        method: "POST",
        headers: { "content-type": "application/json", "x-supacloud-capability": cap },
        body: JSON.stringify({
          collection: "kb",
          filename: "notes.md",
          content_base64: Buffer.from("# Heading\nHello semantic search").toString("base64"),
        }),
      }),
    );
    expect(res.status).toBe(200);
    const json = (await res.json()) as { collection: string; embedded_chunks: number };
    expect(json.collection).toBe("kb");
    expect(json.embedded_chunks).toBe(1);
  });

  test("StoragePostprocessService triggers auto_ingest_search_collection bridge cleanly", async () => {
    const ingestedCalls: Array<{ collection: string; path: string }> = [];
    const fakeDb = Object.assign(
      async (strings: TemplateStringsArray, ...values: unknown[]) => {
        const q = strings.join("?");
        if (q.includes("UPDATE storage_postprocess_jobs")) {
          const mediaMeta = JSON.parse(String(values[5]));
          return [{
            id: "00000000-0000-0000-0000-000000000001",
            project_ref: "proj-doc-ingest",
            bucket_id: "docs",
            object_path: "handbook.md",
            object_version: null,
            status: "completed",
            security_status: "clean",
            declared_mime: "text/markdown",
            detected_mime: "text/plain",
            sha256: "abc",
            size_bytes: 10,
            scan_result: {},
            sidecars: [],
            media_metadata: mediaMeta,
            artifact_ids: [],
            attempts: 1,
            max_attempts: 3,
            last_error: null,
            created_at: "2026-01-01T00:00:00Z",
            updated_at: "2026-01-01T00:00:00Z",
            completed_at: "2026-01-01T00:00:00Z",
          }];
        }
        return [];
      },
      { unsafe: async () => [] },
    ) as unknown as SQL;

    const svc = new StoragePostprocessService({
      db: fakeDb,
      getProjectConfig: async () => ({
        storage_postprocess: {
          enabled: true,
          auto_ingest_search_collection: "handbook_index",
          auto_ingest_extensions: [".md", ".pdf"],
          extract_media_metadata: false,
          generate_sidecars: [],
        },
      }),
      downloadObject: async () => new Uint8Array(Buffer.from("# Employee Handbook\nRemote policy")),
      ingestDocument: async ({ collection, path }) => {
        ingestedCalls.push({ collection, path });
        return { embedded_chunks: 2, skipped_chunks: 0, format: "markdown" };
      },
    });

    const jobResult = await svc.processJob({
      id: "00000000-0000-0000-0000-000000000001",
      project_ref: "proj-doc-ingest",
      bucket_id: "docs",
      object_path: "handbook.md",
      object_version: null,
      status: "processing",
      security_status: "pending",
      declared_mime: "text/markdown",
      detected_mime: null,
      sha256: null,
      size_bytes: null,
      scan_result: {},
      sidecars: [],
      media_metadata: {},
      artifact_ids: [],
      attempts: 1,
      max_attempts: 3,
      last_error: null,
      created_at: "2026-01-01T00:00:00Z",
      updated_at: "2026-01-01T00:00:00Z",
      completed_at: null,
    });

    expect(ingestedCalls).toEqual([{ collection: "handbook_index", path: "handbook.md" }]);
    expect(jobResult.status).toBe("completed");
    expect(jobResult.media_metadata["auto_ingest"]).toEqual({
      collection: "handbook_index",
      format: "markdown",
      embedded_chunks: 2,
      skipped_chunks: 0,
    });
  });

  test("DocumentIngestService populates accurate metadata.pages via pdfMetaInspector while preserving pages_estimate", async () => {
    const streamBody = Buffer.from("BT /F1 12 Tf (Multi Page Contract) Tj ET");
    const deflated = deflateSync(streamBody);
    const pdfBuffer = Buffer.concat([
      Buffer.from("%PDF-1.4\n1 0 obj << /Type /Page >> endobj\n2 0 obj << /Filter /FlateDecode /Length "),
      Buffer.from(String(deflated.byteLength)),
      Buffer.from(" >>\nstream\n"),
      deflated,
      Buffer.from("\nendstream\nendobj\n%%EOF"),
    ]);

    const service = new DocumentIngestService({
      findProject: async (ref) => makeProject(ref),
      pdfMetaInspector: async () => ({ pages: 7 }),
    });
    const parsed = await service.parse("proj-doc-ingest", {
      filename: "contract.pdf",
      content_base64: pdfBuffer.toString("base64"),
    });
    expect(parsed.format).toBe("pdf");
    expect(parsed.metadata["pages_estimate"]).toBe(1);
    expect(parsed.metadata["pages"]).toBe(7);
  });

  test("DocumentIngestService handles ZIP flags&0x08 data descriptors and Range fallback for oversized DOCX", async () => {
    // Construct a proper ZIP with flags=0x08 (local compressedSize=0) + Central Directory + EOCD
    const xmlData = Buffer.from("<w:document><w:body><w:p><w:r><w:t>Large Contract via Range</w:t></w:r></w:p></w:body></w:document>");
    const compressedXml = deflateRawSync(xmlData);
    const mediaPlaceholder = Buffer.alloc(64, 0xaa);

    const buildEntry = (name: string, payload: Uint8Array, method: number, dataDescFlag: boolean) => {
      const nameBuf = Buffer.from(name, "utf8");
      const lh = Buffer.alloc(30);
      lh.writeUInt32LE(0x04034b50, 0);
      lh.writeUInt16LE(20, 4);
      lh.writeUInt16LE(dataDescFlag ? 0x08 : 0, 6);
      lh.writeUInt16LE(method, 8);
      lh.writeUInt32LE(dataDescFlag ? 0 : payload.byteLength, 18);
      lh.writeUInt32LE(dataDescFlag ? 0 : xmlData.byteLength, 22);
      lh.writeUInt16LE(nameBuf.byteLength, 26);
      return Buffer.concat([lh, nameBuf, Buffer.from(payload)]);
    };

    const e1 = buildEntry("word/document.xml", compressedXml, 8, true);
    const e2 = buildEntry("word/media/huge.png", mediaPlaceholder, 0, false);

    const makeCd = (name: string, method: number, compLen: number, uncompLen: number, offset: number) => {
      const nameBuf = Buffer.from(name, "utf8");
      const cd = Buffer.alloc(46 + nameBuf.byteLength);
      cd.writeUInt32LE(0x02014b50, 0);
      cd.writeUInt16LE(method, 10);
      cd.writeUInt32LE(compLen, 20);
      cd.writeUInt32LE(uncompLen, 24);
      cd.writeUInt16LE(nameBuf.byteLength, 28);
      cd.writeUInt32LE(offset, 42);
      nameBuf.copy(cd, 46);
      return cd;
    };

    const cdOffset = e1.byteLength + e2.byteLength;
    const cd1 = makeCd("word/document.xml", 8, compressedXml.byteLength, xmlData.byteLength, 0);
    const cd2 = makeCd("word/media/huge.png", 0, mediaPlaceholder.byteLength, mediaPlaceholder.byteLength, e1.byteLength);
    const cdAll = Buffer.concat([cd1, cd2]);
    const eocd = Buffer.alloc(22);
    eocd.writeUInt32LE(0x06054b50, 0);
    eocd.writeUInt16LE(2, 8);
    eocd.writeUInt16LE(2, 10);
    eocd.writeUInt32LE(cdAll.byteLength, 12);
    eocd.writeUInt32LE(cdOffset, 16);
    const archive = new Uint8Array(Buffer.concat([e1, e2, cdAll, eocd]));

    const directEntries = documentIngestInternals.extractZipEntries(archive, (n) => n === "word/document.xml");
    expect(directEntries.length).toBe(1);
    expect(Buffer.from(directEntries[0]!.data).toString("utf8")).toContain("Large Contract via Range");

    let rangeRequests = 0;
    const rangeService = new DocumentIngestService({
      findProject: async (ref) => makeProject(ref),
      maxDocBytes: 120,
      downloadObject: async () => ({
        bytes: archive,
        contentType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
      }),
      getInternalSourceUrl: async () => "https://internal.s3.local/docs/huge.docx",
      fetchRange: async (_input, init) => {
        if (init?.method === "HEAD") {
          return new Response(null, { status: 200, headers: { "Content-Length": String(archive.byteLength) } });
        }
        rangeRequests += 1;
        const rangeHeader = new Headers(init?.headers).get("range") || "";
        const match = /^bytes=(\d+)-(\d+)$/.exec(rangeHeader);
        const start = Number(match?.[1] ?? 0);
        const end = Math.min(archive.byteLength - 1, Number(match?.[2] ?? archive.byteLength - 1));
        return new Response(archive.subarray(start, end + 1), {
          status: 206,
          headers: { "Content-Range": `bytes ${start}-${end}/${archive.byteLength}` },
        });
      },
    });

    const parsedRange = await rangeService.parse("proj-doc-ingest", {
      bucket: "docs",
      path: "huge.docx",
    });
    expect(parsedRange.format).toBe("docx");
    expect(parsedRange.text).toBe("Large Contract via Range");
    expect(parsedRange.metadata["extraction_mode"]).toBe("zip_range_cd");
    expect(rangeRequests).toBe(2); // tail (with EOCD + CD) + word/document.xml only
  });
});

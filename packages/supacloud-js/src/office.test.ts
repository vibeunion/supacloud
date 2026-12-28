import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  DocumentConversionError,
  OfficeConversionError,
  OpenXmlTemplateError,
  PdfHelperError,
  createCollaboraDocumentConverter,
  createOfficeConversionHttpHandler,
  createOfficeConverterFromEnvironment,
  createOfficeOxideConverter,
  createOpenXmlTemplateProcessor,
  createOpenXmlTemplateProcessorFromEnvironment,
  createPdfHelper,
  createPdfHelperFromEnvironment,
  type OpenXmlTemplateSpec,
} from "./office.js";

const TINY_PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y6mAAAAAElFTkSuQmCC";
const OOXML_ZIP = new Uint8Array([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00, 0x06, 0x00]);
const OOXML_SHA256 = createHash("sha256").update(OOXML_ZIP).digest("hex");
const LEGACY_OLE = new Uint8Array([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1, 0x00, 0x01]);
const LEGACY_SHA256 = createHash("sha256").update(LEGACY_OLE).digest("hex");
const PROJECT_REF = "project-a";
const PROFILE = "office-v1";
const DOCX_MIME = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
const DOC_MIME = "application/msword";

describe("@supacloud/js/office", () => {
  test("OpenXML template processor supports docxCells, images, and validate", async () => {
    const processor = createOpenXmlTemplateProcessor({
      enabled: true,
      projectRef: PROJECT_REF,
      renderProfile: PROFILE,
      runner: async (_inPath, specPath, outPath) => {
        const parsed = JSON.parse(await (await import("node:fs/promises")).readFile(specPath, "utf8")) as OpenXmlTemplateSpec;
        expect(parsed.docxCells).toEqual([
          { tableIndex: 0, rowIndex: 1, cellIndex: 0, value: "内容\n第二行", mode: "append" },
        ]);
        expect(parsed.images).toHaveLength(2);
        await writeFile(outPath, OOXML_ZIP);
      },
      validateRunner: async () => ({
        valid: true,
        format: "docx",
        errorCount: 0,
        errors: [],
      }),
    });

    const filled = await processor.process({
      projectRef: PROJECT_REF,
      renderProfile: PROFILE,
      filename: "template.docx",
      mimeType: DOCX_MIME,
      sha256: OOXML_SHA256,
      bytes: OOXML_ZIP,
      spec: {
        docxCells: [{ tableIndex: 0, rowIndex: 1, cellIndex: 0, value: "内容\n第二行", mode: "append" }],
        images: [
          {
            target: "docx-anchor",
            anchor: "{{sign}}",
            dataBase64: TINY_PNG_BASE64,
            mimeType: "image/png",
            widthPx: 96,
            heightPx: 24,
          },
          {
            target: "xlsx-cell",
            sheet: "Report",
            cell: "C10",
            dataBase64: TINY_PNG_BASE64,
            mimeType: "image/png",
            widthPx: 96,
            heightPx: 24,
          },
        ],
      },
    });
    expect(filled.sha256).toBe(OOXML_SHA256);

    const validation = await processor.validate({
      projectRef: PROJECT_REF,
      renderProfile: PROFILE,
      filename: "template.docx",
      mimeType: DOCX_MIME,
      sha256: OOXML_SHA256,
      bytes: OOXML_ZIP,
    });
    expect(validation).toEqual({
      valid: true,
      format: "docx",
      errorCount: 0,
      errors: [],
      sha256: OOXML_SHA256,
      engine: "openxml-sdk",
    });
  });

  test("OpenXML processor rejects invalid docxCells/images specs and disabled validate calls", async () => {
    const disabled = createOpenXmlTemplateProcessorFromEnvironment({});
    await expect(disabled.validate({
      projectRef: PROJECT_REF,
      renderProfile: PROFILE,
      filename: "template.docx",
      mimeType: DOCX_MIME,
      sha256: OOXML_SHA256,
      bytes: OOXML_ZIP,
    })).rejects.toMatchObject({ code: "OPENXML_TEMPLATE_DISABLED" });

    let calls = 0;
    const processor = createOpenXmlTemplateProcessor({
      enabled: true,
      projectRef: PROJECT_REF,
      renderProfile: PROFILE,
      runner: async (_inPath, _specPath, outPath) => {
        calls++;
        await writeFile(outPath, OOXML_ZIP);
      },
    });

    const badSpecs: unknown[] = [
      { docxCells: [{ rowIndex: -1, cellIndex: 0, value: "x" }] },
      { docxCells: [{ rowIndex: 0, cellIndex: 0, value: "x", mode: "merge" }] },
      { images: [{ target: "docx-anchor", anchor: "", dataBase64: TINY_PNG_BASE64, mimeType: "image/png", widthPx: 10, heightPx: 10 }] },
      { images: [{ target: "xlsx-cell", cell: "bad", dataBase64: TINY_PNG_BASE64, mimeType: "image/png", widthPx: 10, heightPx: 10 }] },
      { images: [{ target: "docx-cell", rowIndex: 0, cellIndex: 0, dataBase64: TINY_PNG_BASE64, mimeType: "image/jpeg", widthPx: 10, heightPx: 10 }] },
      { images: [{ target: "docx-cell", rowIndex: 0, cellIndex: 0, dataBase64: TINY_PNG_BASE64, mimeType: "image/png", widthPx: 0, heightPx: 10 }] },
    ];
    for (const bad of badSpecs) {
      await expect(processor.process({
        projectRef: PROJECT_REF,
        renderProfile: PROFILE,
        filename: "template.docx",
        mimeType: DOCX_MIME,
        sha256: OOXML_SHA256,
        bytes: OOXML_ZIP,
        spec: bad as OpenXmlTemplateSpec,
      })).rejects.toBeInstanceOf(OpenXmlTemplateError);
    }
    expect(calls).toBe(0);
  });

  test("createOfficeConversionHttpHandler enforces auth, validates OLE, converts and returns OOXML", async () => {
    const tempRoot = await mkdtemp(join(tmpdir(), "supacloud-js-office-http-"));
    try {
      const converter = createOfficeOxideConverter({
        enabled: true,
        projectRef: PROJECT_REF,
        renderProfile: PROFILE,
        tempRoot,
        runner: async (_inputPath, outputPath) => {
          await writeFile(outputPath, OOXML_ZIP);
        },
      });
      const handler = createOfficeConversionHttpHandler({
        converter,
        projectRef: PROJECT_REF,
        renderProfile: PROFILE,
        bearerToken: "secret-conversion-token-1234567890",
        allowedFormats: ["doc"],
      });

      const badMethod = await handler(new Request("http://127.0.0.1/convert", { method: "GET" }));
      expect(badMethod.status).toBe(405);

      const unauth = await handler(new Request("http://127.0.0.1/convert", { method: "POST" }));
      expect(unauth.status).toBe(401);

      const badExtForm = new FormData();
      badExtForm.append("file", new Blob([LEGACY_OLE], { type: DOC_MIME }), "notes.txt");
      const badExtRes = await handler(new Request("http://127.0.0.1/convert", {
        method: "POST",
        headers: { authorization: "Bearer secret-conversion-token-1234567890" },
        body: badExtForm,
      }));
      expect(badExtRes.status).toBe(415);

      const okForm = new FormData();
      okForm.append("file", new Blob([LEGACY_OLE], { type: DOC_MIME }), "证据.doc");
      const okRes = await handler(new Request("http://127.0.0.1/convert", {
        method: "POST",
        headers: { authorization: "Bearer secret-conversion-token-1234567890" },
        body: okForm,
      }));
      expect(okRes.status).toBe(200);
      expect(okRes.headers.get("content-type")).toBe(DOCX_MIME);
      expect(okRes.headers.get("x-supacloud-source-sha256")).toBe(LEGACY_SHA256);
      expect(okRes.headers.get("x-supacloud-output-sha256")).toBe(OOXML_SHA256);
      expect(new Uint8Array(await okRes.arrayBuffer())).toEqual(OOXML_ZIP);
      expect(await readdir(tempRoot)).toEqual([]);
    } finally {
      await rm(tempRoot, { recursive: true, force: true });
    }
  });

  test("office-conversion and document-conversion environment factories default off", async () => {
    const officeDisabled = createOfficeConverterFromEnvironment({});
    expect(officeDisabled.enabled).toBe(false);
    await expect(officeDisabled.convert({
      projectRef: PROJECT_REF,
      renderProfile: PROFILE,
      filename: "legacy.doc",
      mimeType: DOC_MIME,
      sha256: LEGACY_SHA256,
      bytes: LEGACY_OLE,
    })).rejects.toBeInstanceOf(OfficeConversionError);

    const docDisabled = createCollaboraDocumentConverter();
    expect(docDisabled.enabled).toBe(false);
    await expect(docDisabled.convert({
      projectRef: PROJECT_REF,
      renderProfile: PROFILE,
      filename: "sample.docx",
      mimeType: DOCX_MIME,
      sha256: OOXML_SHA256,
      bytes: OOXML_ZIP,
    })).rejects.toBeInstanceOf(DocumentConversionError);
  });

  test("OpenXML processor supports sanitize, extract, and SpreadCheetah exportXlsx", async () => {
    const disabled = createOpenXmlTemplateProcessorFromEnvironment({});
    await expect(disabled.exportXlsx({
      projectRef: PROJECT_REF,
      renderProfile: PROFILE,
      filename: "ledger.xlsx",
      spec: { sheets: [{ name: "Sheet1", rows: [[{ value: "ok", type: "string" }]] }] },
    })).rejects.toMatchObject({ code: "OPENXML_TEMPLATE_DISABLED" });

    let capturedExportSpec = "";
    const processor = createOpenXmlTemplateProcessor({
      enabled: true,
      projectRef: PROJECT_REF,
      renderProfile: PROFILE,
      sanitizeRunner: async (_inPath, _specPath, outPath) => {
        await writeFile(outPath, OOXML_ZIP);
        return {
          format: "xlsx",
          commentsRemoved: 2,
          revisionsAccepted: 1,
          hiddenSheetsFound: ["InternalCost"],
          hiddenSheetsRemoved: ["InternalCost"],
          hiddenRowsRemoved: 0,
          hiddenColumnsRemoved: 0,
          metadataScrubbed: true,
          macrosFound: true,
          macrosRemoved: true,
          externalLinksFound: [],
          externalLinksRemoved: 0,
        };
      },
      extractRunner: async () => ({
        format: "docx",
        truncated: false,
        text: "正文内容",
        tables: [{ name: "table-0", rows: [["A", "B"]] }],
        sheets: [],
        slides: [],
        metadata: {
          creator: "author",
          lastModifiedBy: "",
          title: "报告",
          subject: "",
          hasMacros: false,
          externalLinks: [],
        },
      }),
      exportXlsxRunner: async (specPath, outPath) => {
        capturedExportSpec = await readFile(specPath, "utf8");
        await writeFile(outPath, OOXML_ZIP);
        return { sheetCount: 1, rowCount: 2 };
      },
    });

    const sanitized = await processor.sanitize({
      projectRef: PROJECT_REF,
      renderProfile: PROFILE,
      filename: "macro-book.xlsm",
      mimeType: "application/vnd.ms-excel.sheet.macroEnabled.12",
      sha256: OOXML_SHA256,
      bytes: OOXML_ZIP,
      spec: { removeMacros: true, removeHiddenSheets: true },
    });
    expect(sanitized.filename).toBe("macro-book.xlsx");
    expect(sanitized.format).toBe("xlsx");
    expect(sanitized.report.macrosRemoved).toBe(true);

    const extracted = await processor.extract({
      projectRef: PROJECT_REF,
      renderProfile: PROFILE,
      filename: "report.docx",
      mimeType: DOCX_MIME,
      sha256: OOXML_SHA256,
      bytes: OOXML_ZIP,
      maxChars: 5000,
    });
    expect(extracted.text).toBe("正文内容");
    expect(extracted.tables).toHaveLength(1);

    const exported = await processor.exportXlsx({
      projectRef: PROJECT_REF,
      renderProfile: PROFILE,
      filename: "ledger.xlsx",
      spec: {
        sheets: [{
          name: "Ledger",
          freezeHeader: true,
          columns: [{ header: "Name", width: 20 }, { header: "Amount", width: 12 }],
          rows: [[{ value: "Storage", type: "string" }, { value: "42.5", type: "number" }]],
        }],
      },
    });
    expect(exported.engine).toBe("spreadcheetah");
    expect(exported.sheetCount).toBe(1);
    expect(exported.rowCount).toBe(2);
    expect(JSON.parse(capturedExportSpec)).toMatchObject({ sheets: [{ name: "Ledger", freezeHeader: true }] });

    await expect(processor.exportXlsx({
      projectRef: PROJECT_REF,
      renderProfile: PROFILE,
      filename: "bad.xlsx",
      spec: { sheets: [{ name: "Bad:Sheet", rows: [] }] },
    })).rejects.toMatchObject({ code: "OPENXML_TEMPLATE_SPEC_INVALID" });
  });

  test("PdfHelper enforces defaults, validates PDFs/PNGs, and cleans up temp files", async () => {
    const disabled = createPdfHelperFromEnvironment({});
    expect(disabled.enabled).toBe(false);
    const pdfBytes = new TextEncoder().encode("%PDF-1.4\n%%EOF\n");
    const pdfSha = createHash("sha256").update(pdfBytes).digest("hex");
    const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00]);
    const pdfInput = {
      projectRef: PROJECT_REF,
      renderProfile: PROFILE,
      filename: "report.pdf",
      mimeType: "application/pdf",
      sha256: pdfSha,
      bytes: pdfBytes,
    };

    await expect(disabled.info(pdfInput)).rejects.toMatchObject({ code: "PDF_HELPER_DISABLED" });

    const tempRoot = await mkdtemp(join(tmpdir(), "supacloud-js-pdf-test-"));
    try {
      const helper = createPdfHelper({
        enabled: true,
        projectRef: PROJECT_REF,
        renderProfile: PROFILE,
        tempRoot,
        runner: async (args) => {
          const cmd = args[0];
          const outIdx = args.indexOf("--output");
          if (cmd === "info") {
            return JSON.stringify({
              pageCount: 2,
              version: "1.5",
              encrypted: false,
              hasXmpMetadata: true,
              infoKeys: ["Author"],
            });
          }
          if (cmd === "merge" && outIdx !== -1) {
            await writeFile(args[outIdx + 1]!, pdfBytes);
            return JSON.stringify({ inputCount: 2, pageCount: 4 });
          }
          if (cmd === "split" && outIdx !== -1) {
            await writeFile(args[outIdx + 1]!, pdfBytes);
            return JSON.stringify({ sourcePageCount: 4, pageCount: 2, pages: [1, 3] });
          }
          if (cmd === "watermark" && outIdx !== -1) {
            await writeFile(args[outIdx + 1]!, pdfBytes);
            return JSON.stringify({ pageCount: 2, mode: "vector-ascii", tiled: true });
          }
          if (cmd === "scrub" && outIdx !== -1) {
            await writeFile(args[outIdx + 1]!, pdfBytes);
            return JSON.stringify({
              pageCount: 2,
              infoKeysRemoved: ["Author"],
              xmpRemoved: true,
              annotationsRemoved: 1,
            });
          }
          if (cmd === "extract") {
            return JSON.stringify({
              pageCount: 2,
              truncated: false,
              pages: [{ page: 1, text: "Hello PDF" }],
              text: "Hello PDF",
            });
          }
          if (cmd === "thumbnail" && outIdx !== -1) {
            await writeFile(args[outIdx + 1]!, pngBytes);
            return JSON.stringify({ page: 1, width: 400, height: 566, engine: "hayro" });
          }
          throw new Error(`unexpected cmd: ${cmd}`);
        },
      });

      expect((await helper.info(pdfInput)).pageCount).toBe(2);
      expect((await helper.merge({
        projectRef: PROJECT_REF,
        renderProfile: PROFILE,
        outputFilename: "bundle.pdf",
        inputs: [pdfInput, pdfInput],
      })).pageCount).toBe(4);
      expect((await helper.split({ ...pdfInput, pages: "1,3" })).pages).toEqual([1, 3]);
      expect((await helper.watermark({ ...pdfInput, text: "DRAFT", tile: true })).tiled).toBe(true);
      expect((await helper.scrub({ ...pdfInput, removeAnnotations: true })).report.xmpRemoved).toBe(true);
      expect((await helper.extract({ ...pdfInput, maxChars: 1000 })).text).toBe("Hello PDF");
      const thumb = await helper.thumbnail({ ...pdfInput, page: 1, dpi: 150, maxWidth: 400 });
      expect(thumb.mimeType).toBe("image/png");
      expect(thumb.renderEngine).toBe("hayro");
      expect(await readdir(tempRoot)).toEqual([]);

      await expect(helper.watermark({ ...pdfInput, text: "中文水印" }))
        .rejects.toBeInstanceOf(PdfHelperError);
      await expect(helper.split({ ...pdfInput, pages: "0-2" }))
        .rejects.toMatchObject({ code: "PDF_HELPER_SPEC_INVALID" });
    } finally {
      await rm(tempRoot, { recursive: true, force: true });
    }
  });

  test("PdfHelper executes real compiled supacloud-pdf-helper binary when present", async () => {
    const binPath = resolve(import.meta.dir, "../../../dist/supacloud-pdf-helper");
    if (!existsSync(binPath)) return;

    const samplePdf = buildMinimalSinglePagePdf("SupaCloud Binary Test");
    const sampleSha = createHash("sha256").update(samplePdf).digest("hex");
    const helper = createPdfHelperFromEnvironment({
      SUPACLOUD_PDF_HELPER_ENABLED: "true",
      SUPACLOUD_PDF_HELPER_ENGINE: "pdf-helper",
      SUPACLOUD_PROJECT_REF: PROJECT_REF,
      SUPACLOUD_PDF_HELPER_RENDER_PROFILE: PROFILE,
      SUPACLOUD_PDF_HELPER_BIN: binPath,
    });
    const baseInput = {
      projectRef: PROJECT_REF,
      renderProfile: PROFILE,
      filename: "sample.pdf",
      mimeType: "application/pdf",
      sha256: sampleSha,
      bytes: samplePdf,
    };

    const info = await helper.info(baseInput);
    expect(info.pageCount).toBe(1);
    const extracted = await helper.extract(baseInput);
    expect(extracted.text).toContain("SupaCloud Binary Test");
    const thumb = await helper.thumbnail({ ...baseInput, page: 1, maxWidth: 300 });
    expect(thumb.width).toBeLessThanOrEqual(300);
    expect(thumb.bytes.slice(0, 8)).toEqual(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
  });

  test("OpenXML processor executes real compiled supacloud-openxml-helper binary when present", async () => {
    const binPath = resolve(import.meta.dir, "../../../dist/supacloud-openxml-helper");
    if (!existsSync(binPath)) return;

    const xlsxMime = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
    const processor = createOpenXmlTemplateProcessorFromEnvironment({
      SUPACLOUD_OPENXML_TEMPLATE_ENABLED: "true",
      SUPACLOUD_OPENXML_TEMPLATE_ENGINE: "openxml-sdk",
      SUPACLOUD_PROJECT_REF: PROJECT_REF,
      SUPACLOUD_OPENXML_TEMPLATE_RENDER_PROFILE: PROFILE,
      SUPACLOUD_OPENXML_TEMPLATE_BIN: binPath,
    });

    const exported = await processor.exportXlsx({
      projectRef: PROJECT_REF,
      renderProfile: PROFILE,
      filename: "ledger.xlsx",
      spec: {
        sheets: [{
          name: "Sheet1",
          freezeHeader: true,
          columns: [{ header: "Company", width: 20 }, { header: "Amount", width: 12 }],
          rows: [[{ value: "{{company}}", type: "string" }, { value: "0", type: "number" }]],
        }],
      },
    });
    expect(exported.sheetCount).toBe(1);
    expect(exported.rowCount).toBe(2);

    const exportedSha = createHash("sha256").update(exported.bytes).digest("hex");
    const initialValidation = await processor.validate({
      projectRef: PROJECT_REF,
      renderProfile: PROFILE,
      filename: "ledger.xlsx",
      mimeType: xlsxMime,
      sha256: exportedSha,
      bytes: exported.bytes,
    });
    expect(initialValidation.valid).toBe(true);
    expect(initialValidation.format).toBe("xlsx");

    const filled = await processor.process({
      projectRef: PROJECT_REF,
      renderProfile: PROFILE,
      filename: "ledger.xlsx",
      mimeType: xlsxMime,
      sha256: exportedSha,
      bytes: exported.bytes,
      spec: {
        textReplacements: { "{{company}}": "SupaCloud" },
        cells: [{ sheet: "Sheet1", cell: "B2", value: "99.5", type: "number" }],
      },
    });
    const filledSha = createHash("sha256").update(filled.bytes).digest("hex");

    const extracted = await processor.extract({
      projectRef: PROJECT_REF,
      renderProfile: PROFILE,
      filename: "ledger.xlsx",
      mimeType: xlsxMime,
      sha256: filledSha,
      bytes: filled.bytes,
      maxChars: 5000,
    });
    expect(extracted.text).toContain("SupaCloud");
    expect(extracted.text).toContain("99.5");

    const sanitized = await processor.sanitize({
      projectRef: PROJECT_REF,
      renderProfile: PROFILE,
      filename: "ledger.xlsx",
      mimeType: xlsxMime,
      sha256: filledSha,
      bytes: filled.bytes,
      spec: { removeMacros: true, removeHiddenSheets: true },
    });
    const sanitizedSha = createHash("sha256").update(sanitized.bytes).digest("hex");
    const sanitizedValidation = await processor.validate({
      projectRef: PROJECT_REF,
      renderProfile: PROFILE,
      filename: "ledger.xlsx",
      mimeType: xlsxMime,
      sha256: sanitizedSha,
      bytes: sanitized.bytes,
    });
    expect(sanitizedValidation.valid).toBe(true);
    expect(sanitizedValidation.format).toBe("xlsx");
  });
});

function buildMinimalSinglePagePdf(text: string): Uint8Array {
  const stream = `BT /F1 18 Tf 72 720 Td (${text}) Tj ET\n`;
  const objects = [
    "1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n",
    "2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n",
    "3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>\nendobj\n",
    "4 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n",
    `5 0 obj\n<< /Length ${stream.length} >>\nstream\n${stream}endstream\nendobj\n`,
  ];
  let body = "%PDF-1.4\n";
  const offsets: number[] = [0];
  for (const obj of objects) {
    offsets.push(body.length);
    body += obj;
  }
  const xrefStart = body.length;
  body += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (let i = 1; i <= objects.length; i++) {
    body += `${String(offsets[i]!).padStart(10, "0")} 00000 n \n`;
  }
  body += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefStart}\n%%EOF\n`;
  return new TextEncoder().encode(body);
}

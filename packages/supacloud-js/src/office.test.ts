import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DocumentConversionError,
  OfficeConversionError,
  OpenXmlTemplateError,
  createCollaboraDocumentConverter,
  createOfficeConversionHttpHandler,
  createOfficeConverterFromEnvironment,
  createOfficeOxideConverter,
  createOpenXmlTemplateProcessor,
  createOpenXmlTemplateProcessorFromEnvironment,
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
});

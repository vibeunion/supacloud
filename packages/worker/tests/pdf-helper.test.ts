import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  PdfHelperError,
  createPdfHelper,
  createPdfHelperFromEnvironment,
} from "../src/pdf-helper.js";

const PROJECT_REF = "project-a";
const RENDER_PROFILE = "pdf-v1";
const PDF_BYTES = new TextEncoder().encode("%PDF-1.5\n%%EOF\n");
const PDF_SHA256 = createHash("sha256").update(PDF_BYTES).digest("hex");
const PNG_BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x01]);

const baseInput = {
  projectRef: PROJECT_REF,
  renderProfile: RENDER_PROFILE,
  filename: "report.pdf",
  mimeType: "application/pdf",
  sha256: PDF_SHA256,
  bytes: PDF_BYTES,
};

describe("optional worker PDF helper", () => {
  test("is disabled by default without spawning a process", async () => {
    const disabled = createPdfHelperFromEnvironment({});
    expect(disabled.enabled).toBe(false);
    await expect(disabled.info(baseInput)).rejects.toMatchObject({
      code: "PDF_HELPER_DISABLED",
    });
  });

  test("rejects invalid environment configuration and enforces boundaries", () => {
    expect(() => createPdfHelperFromEnvironment({
      SUPACLOUD_PDF_HELPER_ENABLED: "yes",
    })).toThrow("PDF_HELPER_CONFIG_INVALID");

    expect(() => createPdfHelperFromEnvironment({
      SUPACLOUD_PDF_HELPER_ENABLED: "true",
      SUPACLOUD_PDF_HELPER_ENGINE: "poppler",
      SUPACLOUD_PROJECT_REF: PROJECT_REF,
      SUPACLOUD_PDF_HELPER_RENDER_PROFILE: RENDER_PROFILE,
      SUPACLOUD_PDF_HELPER_BIN: "/usr/local/bin/supacloud-pdf-helper",
    })).toThrow("PDF_HELPER_CONFIG_INVALID");

    const configured = createPdfHelperFromEnvironment({
      SUPACLOUD_PDF_HELPER_ENABLED: "true",
      SUPACLOUD_PDF_HELPER_ENGINE: "pdf-helper",
      SUPACLOUD_PROJECT_REF: PROJECT_REF,
      SUPACLOUD_PDF_HELPER_RENDER_PROFILE: RENDER_PROFILE,
      SUPACLOUD_PDF_HELPER_BIN: "/usr/local/bin/supacloud-pdf-helper",
      SUPACLOUD_PDF_HELPER_MAX_CONCURRENT: "2",
    });
    expect(configured.enabled).toBe(true);
  });

  test("executes PDF operations, checks outputs, supports cancellation and cleans temp dirs", async () => {
    const root = await mkdtemp(join(tmpdir(), "supacloud-worker-pdf-"));
    try {
      const helper = createPdfHelper({
        enabled: true,
        projectRef: PROJECT_REF,
        renderProfile: RENDER_PROFILE,
        tempRoot: root,
        runner: async (args) => {
          const cmd = args[0];
          const outIdx = args.indexOf("--output");
          if (cmd === "merge" || cmd === "split" || cmd === "watermark" || cmd === "scrub") {
            await writeFile(args[outIdx + 1]!, PDF_BYTES);
          }
          if (cmd === "thumbnail") {
            await writeFile(args[outIdx + 1]!, PNG_BYTES);
            return JSON.stringify({ page: 1, width: 200, height: 280, engine: "hayro" });
          }
          if (cmd === "info") {
            return JSON.stringify({
              pageCount: 1,
              version: "1.5",
              encrypted: false,
              hasXmpMetadata: false,
              infoKeys: [],
            });
          }
          if (cmd === "merge") return JSON.stringify({ inputCount: 2, pageCount: 2 });
          if (cmd === "split") return JSON.stringify({ sourcePageCount: 2, pageCount: 1, pages: [1] });
          if (cmd === "watermark") return JSON.stringify({ pageCount: 1, mode: "vector-ascii", tiled: false });
          if (cmd === "scrub") {
            return JSON.stringify({
              pageCount: 1,
              infoKeysRemoved: [],
              xmpRemoved: false,
              annotationsRemoved: 0,
            });
          }
          return JSON.stringify({
            pageCount: 1,
            truncated: false,
            pages: [{ page: 1, text: "Worker PDF" }],
            text: "Worker PDF",
          });
        },
      });

      await expect(helper.info({ ...baseInput, projectRef: "other-project" }))
        .rejects.toMatchObject({ code: "PDF_HELPER_FORBIDDEN" });
      await expect(helper.info({ ...baseInput, sha256: "0".repeat(64) }))
        .rejects.toMatchObject({ code: "PDF_HELPER_CHECKSUM_MISMATCH" });

      expect((await helper.merge({
        projectRef: PROJECT_REF,
        renderProfile: RENDER_PROFILE,
        outputFilename: "out.pdf",
        inputs: [baseInput, baseInput],
      })).pageCount).toBe(2);
      expect((await helper.thumbnail(baseInput)).mimeType).toBe("image/png");
      expect((await helper.extract(baseInput)).text).toBe("Worker PDF");
      expect(await readdir(root)).toEqual([]);

      const stalled = createPdfHelper({
        enabled: true,
        projectRef: PROJECT_REF,
        renderProfile: RENDER_PROFILE,
        timeoutMs: 10,
        runner: async (_args, _max, signal) => new Promise((_resolve, reject) => {
          signal.addEventListener("abort", () => reject(signal.reason), { once: true });
        }),
      });
      await expect(stalled.info(baseInput)).rejects.toBeInstanceOf(PdfHelperError);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

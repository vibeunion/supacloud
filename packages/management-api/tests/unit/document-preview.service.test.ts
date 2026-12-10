import { describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DocumentPreviewConverter,
  isDocxObjectPath,
  isPdfBytes,
} from "../../src/services/document-preview.service";

describe("document preview converter", () => {
  test("recognizes DOCX paths and PDF output", () => {
    expect(isDocxObjectPath("folder/report.docx")).toBe(true);
    expect(isDocxObjectPath("folder/REPORT.DOCX")).toBe(true);
    expect(isDocxObjectPath("folder/report.doc")).toBe(false);
    expect(isPdfBytes(new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d]))).toBe(true);
    expect(isPdfBytes(new Uint8Array([0x50, 0x4b, 0x03, 0x04]))).toBe(false);
  });

  test("is disabled without an explicitly configured binary", async () => {
    const converter = new DocumentPreviewConverter({ binary: undefined });
    expect(converter.enabled).toBe(false);
    await expect(converter.convertDocx(new Uint8Array([0x50, 0x4b])))
      .rejects.toMatchObject({ statusCode: 501, code: "DOCUMENT_PREVIEW_UNAVAILABLE" });
  });

  test("rejects input above the configured limit before spawning", async () => {
    const converter = new DocumentPreviewConverter({ binary: "/bin/true", maxInputBytes: 3 });
    await expect(converter.convertDocx(new Uint8Array(4)))
      .rejects.toMatchObject({ statusCode: 413, code: "DOCUMENT_PREVIEW_INPUT_TOO_LARGE" });
  });

  test("rejects a relative binary path", () => {
    expect(() => new DocumentPreviewConverter({ binary: "docxide-pdf" }))
      .toThrow("absolute path");
  });

  test("runs the configured converter and returns validated PDF bytes", async () => {
    const dir = await mkdtemp(join(tmpdir(), "supacloud-preview-test-"));
    const binary = join(dir, "fake-docxide.sh");
    await writeFile(
      binary,
      "#!/bin/sh\nprintf '%%PDF-1.4\\n%%\\xE2\\xE3\\xCF\\xD3\\n' > \"$3\"\n",
      { mode: 0o755 },
    );
    try {
      const converter = new DocumentPreviewConverter({
        binary,
        timeoutMs: 5_000,
        maxInputBytes: 1_024,
        maxOutputBytes: 1_024,
      });
      const result = await converter.convertDocx(new Uint8Array([0x50, 0x4b, 0x03, 0x04]));
      expect(result.engine).toBe("docxide-pdf");
      expect(isPdfBytes(result.bytes)).toBe(true);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

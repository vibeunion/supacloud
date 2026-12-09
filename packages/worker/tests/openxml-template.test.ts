import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createOpenXmlTemplateProcessor,
  createOpenXmlTemplateProcessorFromEnvironment,
  OpenXmlTemplateError,
  type OpenXmlTemplateProcessorOptions,
  type OpenXmlTemplateSpec,
} from "../src/openxml-template.js";
import {
  createOpenXmlTemplateTask,
  type OpenXmlTemplateDomain,
} from "../examples/openxml-template-worker.js";
import type { TaskContext } from "../src/queue-handler.js";

const formats = {
  docx: {
    filename: "contract.docx",
    mimeType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  },
  xlsx: {
    filename: "report.xlsx",
    mimeType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  },
  pptx: {
    filename: "deck.pptx",
    mimeType: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  },
} as const;

const source = new Uint8Array([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00, 0x06, 0x00]);
const sourceSha256 = createHash("sha256").update(source).digest("hex");
const outputZip = new Uint8Array([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00, 0x08, 0x00]);
const projectRef = "project-a";
const renderProfile = "openxml-sdk-v1";

const defaultSpec: OpenXmlTemplateSpec = {
  textReplacements: { "{{company}}": "SupaCloud" },
  tables: [
    {
      anchor: "{{items}}",
      rows: [{ "{{name}}": "Storage", "{{price}}": "100" }],
    },
  ],
  cells: [{ sheet: "Sheet1", cell: "B2", value: "42.5", type: "number" }],
};

function input(format: keyof typeof formats = "docx", spec: OpenXmlTemplateSpec = defaultSpec) {
  const value = formats[format];
  return {
    projectRef,
    renderProfile,
    filename: value.filename,
    mimeType: value.mimeType,
    sha256: sourceSha256,
    bytes: source,
    spec,
  };
}

function processor(options: OpenXmlTemplateProcessorOptions = {}) {
  return createOpenXmlTemplateProcessor({
    enabled: true,
    projectRef,
    renderProfile,
    runner: async (_inputPath, _specPath, outputPath) => {
      await writeFile(outputPath, outputZip);
    },
    ...options,
  });
}

describe("optional OpenXML template processing", () => {
  test("is disabled by default without starting a process", async () => {
    const instance = createOpenXmlTemplateProcessorFromEnvironment({});
    expect(instance.enabled).toBe(false);
    await expect(instance.process(input())).rejects.toMatchObject({
      code: "OPENXML_TEMPLATE_DISABLED",
    });
  });

  test("processes DOCX, XLSX and PPTX, writes spec.json and preserves checksums", async () => {
    for (const format of Object.keys(formats) as (keyof typeof formats)[]) {
      let capturedSpec = "";
      const instance = processor({
        runner: async (_inputPath, specPath, outputPath) => {
          capturedSpec = await readFile(specPath, "utf8");
          await writeFile(outputPath, outputZip);
        },
      });
      const result = await instance.process(input(format));
      const expected = formats[format];
      expect(result).toMatchObject({
        filename: expected.filename,
        mimeType: expected.mimeType,
        format,
        engine: "openxml-sdk",
        sourceSha256,
      });
      expect(JSON.parse(capturedSpec)).toEqual(defaultSpec);
      expect(result.bytes).toEqual(outputZip);
      expect(result.sha256).toBe(createHash("sha256").update(outputZip).digest("hex"));
    }
  });

  test("cleans temp directory on both success and runner failure", async () => {
    const root = await mkdtemp(join(tmpdir(), "supacloud-openxml-test-"));
    try {
      const seen: { inputPath: string; specPath: string; outputPath: string }[] = [];
      const okInstance = processor({
        tempRoot: root,
        runner: async (inputPath, specPath, outputPath) => {
          seen.push({ inputPath, specPath, outputPath });
          await writeFile(outputPath, outputZip);
        },
      });
      await okInstance.process(input());
      expect(seen).toHaveLength(1);
      expect(await readdir(root)).toEqual([]);

      const failInstance = processor({
        tempRoot: root,
        runner: async () => {
          throw new Error("boom");
        },
      });
      await expect(failInstance.process(input())).rejects.toMatchObject({
        code: "OPENXML_TEMPLATE_FAILED",
        retryable: true,
      });
      expect(await readdir(root)).toEqual([]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("rejects unsupported formats, MIME pairs, unsafe filenames, non-ZIP bytes and checksum mismatch", async () => {
    let calls = 0;
    const instance = processor({
      runner: async (_inputPath, _specPath, outputPath) => {
        calls++;
        await writeFile(outputPath, outputZip);
      },
    });
    await expect(instance.process({ ...input(), filename: "legacy.doc" }))
      .rejects.toMatchObject({ code: "OPENXML_TEMPLATE_UNSUPPORTED_FORMAT" });
    await expect(instance.process({ ...input(), filename: "report.pdf" }))
      .rejects.toMatchObject({ code: "OPENXML_TEMPLATE_UNSUPPORTED_FORMAT" });
    await expect(instance.process({ ...input(), mimeType: "application/octet-stream" }))
      .rejects.toMatchObject({ code: "OPENXML_TEMPLATE_UNSUPPORTED_FORMAT" });
    await expect(instance.process({ ...input(), filename: "../contract.docx" }))
      .rejects.toMatchObject({ code: "OPENXML_TEMPLATE_INPUT_INVALID" });
    const badMagic = new Uint8Array([1, 2, 3, 4, 5, 6]);
    await expect(instance.process({
      ...input(),
      bytes: badMagic,
      sha256: createHash("sha256").update(badMagic).digest("hex"),
    })).rejects.toMatchObject({ code: "OPENXML_TEMPLATE_INPUT_INVALID" });
    await expect(instance.process({ ...input(), sha256: "0".repeat(64) }))
      .rejects.toMatchObject({ code: "OPENXML_TEMPLATE_CHECKSUM_MISMATCH" });
    expect(calls).toBe(0);
  });

  test("rejects malformed specs before invoking runner", async () => {
    let calls = 0;
    const instance = processor({
      runner: async (_inputPath, _specPath, outputPath) => {
        calls++;
        await writeFile(outputPath, outputZip);
      },
    });

    const badSpecs: unknown[] = [
      null,
      { unknownKey: {} },
      { textReplacements: { "": "x" } },
      { textReplacements: { "{{a}}": 123 } },
      { tables: [{ anchor: "", rows: [] }] },
      { cells: [{ cell: "1A", value: "10" }] },
      { cells: [{ cell: "A1", value: "abc", type: "number" }] },
      { cells: [{ cell: "A1", value: "maybe", type: "boolean" }] },
    ];
    for (const bad of badSpecs) {
      await expect(instance.process(input("xlsx", bad as OpenXmlTemplateSpec)))
        .rejects.toMatchObject({ code: "OPENXML_TEMPLATE_SPEC_INVALID" });
    }
    expect(calls).toBe(0);
  });

  test("rejects invalid output and enforces input/output byte limits", async () => {
    await expect(processor({
      runner: async (_inputPath, _specPath, outputPath) => {
        await writeFile(outputPath, new Uint8Array([1, 2, 3, 4]));
      },
    }).process(input())).rejects.toMatchObject({
      code: "OPENXML_TEMPLATE_OUTPUT_INVALID",
    });

    await expect(processor({
      maxOutputBytes: outputZip.byteLength - 1,
      runner: async (_inputPath, _specPath, outputPath) => {
        await writeFile(outputPath, outputZip);
      },
    }).process(input())).rejects.toMatchObject({
      code: "OPENXML_TEMPLATE_OUTPUT_TOO_LARGE",
    });

    const oversized = new Uint8Array(source.byteLength + 1);
    oversized.set(source);
    await expect(processor({
      maxInputBytes: source.byteLength,
    }).process({
      ...input(),
      bytes: oversized,
      sha256: createHash("sha256").update(oversized).digest("hex"),
    })).rejects.toMatchObject({ code: "OPENXML_TEMPLATE_INPUT_TOO_LARGE" });
  });

  test("supports timeout, cancellation and bounded concurrency", async () => {
    let release: (() => void) | undefined;
    const stalled = processor({
      timeoutMs: 10,
      runner: async () => new Promise<void>(resolve => { release = resolve; }),
    });
    await expect(stalled.process(input())).rejects.toMatchObject({
      code: "OPENXML_TEMPLATE_TIMEOUT",
      retryable: true,
    });
    release?.();

    const controller = new AbortController();
    let cancelled = false;
    let started!: () => void;
    const runnerStarted = new Promise<void>(resolve => { started = resolve; });
    const cancellable = processor({
      runner: async (_inputPath, _specPath, _outputPath, signal) => {
        started();
        await new Promise<void>((_resolve, reject) => {
          signal.addEventListener("abort", () => {
            cancelled = true;
            reject(signal.reason);
          }, { once: true });
        });
      },
    });
    const pending = cancellable.process(input(), controller.signal);
    await runnerStarted;
    controller.abort();
    await expect(pending).rejects.toMatchObject({ code: "OPENXML_TEMPLATE_CANCELLED" });
    expect(cancelled).toBe(true);

    const busy = processor({
      timeoutMs: 10,
      runner: async (_inputPath, _specPath, _outputPath, signal) => new Promise<void>((_resolve, reject) => {
        signal.addEventListener("abort", () => reject(signal.reason), { once: true });
      }),
    });
    const first = busy.process(input());
    await expect(busy.process(input())).rejects.toMatchObject({
      code: "OPENXML_TEMPLATE_BUSY",
      retryable: true,
    });
    await expect(first).rejects.toMatchObject({
      code: "OPENXML_TEMPLATE_TIMEOUT",
      retryable: true,
    });
  });

  test("validates environment and does not fallback to another engine", () => {
    expect(() => createOpenXmlTemplateProcessorFromEnvironment({
      SUPACLOUD_OPENXML_TEMPLATE_ENABLED: "maybe",
    })).toThrow("OPENXML_TEMPLATE_CONFIG_INVALID");
    expect(() => createOpenXmlTemplateProcessorFromEnvironment({
      SUPACLOUD_OPENXML_TEMPLATE_ENABLED: "true",
      SUPACLOUD_OPENXML_TEMPLATE_ENGINE: "libreoffice",
      SUPACLOUD_PROJECT_REF: projectRef,
      SUPACLOUD_OPENXML_TEMPLATE_RENDER_PROFILE: renderProfile,
      SUPACLOUD_OPENXML_TEMPLATE_BIN: "/usr/local/bin/supacloud-openxml-helper",
    })).toThrow("OPENXML_TEMPLATE_CONFIG_INVALID");
    expect(() => createOpenXmlTemplateProcessor({
      enabled: true,
      projectRef,
      renderProfile,
    })).toThrow("OPENXML_TEMPLATE_CONFIG_INVALID");
    expect(createOpenXmlTemplateProcessorFromEnvironment({
      SUPACLOUD_OPENXML_TEMPLATE_ENABLED: "false",
      SUPACLOUD_OPENXML_TEMPLATE_BIN: "unused",
    }).enabled).toBe(false);
    const configured = createOpenXmlTemplateProcessorFromEnvironment({
      SUPACLOUD_OPENXML_TEMPLATE_ENABLED: "true",
      SUPACLOUD_OPENXML_TEMPLATE_ENGINE: "openxml-sdk",
      SUPACLOUD_PROJECT_REF: projectRef,
      SUPACLOUD_OPENXML_TEMPLATE_RENDER_PROFILE: renderProfile,
      SUPACLOUD_OPENXML_TEMPLATE_BIN: "/usr/local/bin/supacloud-openxml-helper",
      SUPACLOUD_OPENXML_TEMPLATE_MAX_CONCURRENT: "2",
    });
    expect(configured.enabled).toBe(true);
  });
});

describe("OpenXML template worker integration boundary", () => {
  const request = {
    operationId: "op-1",
    projectRef,
    renderProfile,
    artifactId: "artifact-1",
    revision: "revision-1",
    filename: formats.docx.filename,
    mimeType: formats.docx.mimeType,
    sha256: sourceSha256,
    specId: "spec-1",
  };

  function context(): TaskContext {
    return {
      projectRef,
      queueName: "scw_openxml",
      taskKey: "openxml.fill",
      idempotencyKey: "op-1",
      messageId: "1",
      attempt: 1,
      signal: new AbortController().signal,
    };
  }

  function fixture() {
    const events: string[] = [];
    const domain: OpenXmlTemplateDomain = {
      async authorize() {
        events.push("authorize");
        return true;
      },
      async readSource(_source, maxBytes) {
        expect(maxBytes).toBe(500 * 1024 * 1024);
        events.push("readSource");
        return source;
      },
      async readSpec() {
        events.push("readSpec");
        return defaultSpec;
      },
      async publish(sourceValue, result, taskContext) {
        events.push("publish");
        expect(sourceValue.operationId).toBe(taskContext.idempotencyKey);
        expect(result.sourceSha256).toBe(sourceValue.sha256);
      },
    };
    const instance = processor({
      runner: async (_inputPath, _specPath, outputPath) => {
        events.push("process");
        await writeFile(outputPath, outputZip);
      },
    });
    return {
      task: createOpenXmlTemplateTask({
        projectRef,
        renderProfile,
        processor: instance,
      }, domain),
      domain,
      events,
    };
  }

  test("authorizes, reads source & spec, processes, reauthorizes and publishes in order", async () => {
    const { task, events } = fixture();
    await task.execute(task.decode(request), context());
    expect(events).toEqual(["authorize", "readSource", "readSpec", "process", "authorize", "publish"]);
  });

  test("revoked access prevents publication and decoder snapshots queue input", async () => {
    const { task, domain, events } = fixture();
    let authorizations = 0;
    domain.authorize = async () => {
      events.push("authorize");
      return ++authorizations === 1;
    };
    await expect(task.execute(request, context())).rejects.toMatchObject({
      code: "OPENXML_TEMPLATE_FORBIDDEN",
    });
    expect(events).toEqual(["authorize", "readSource", "readSpec", "process", "authorize"]);

    for (const value of [null, {}, { ...request, extra: true }, { ...request, operationId: 42 }]) {
      expect(() => task.decode(value)).toThrow("OPENXML_TEMPLATE_INPUT_INVALID");
    }
    const mutable = { ...request };
    const decoded = task.decode(mutable);
    mutable.operationId = "op-2";
    expect(decoded.operationId).toBe("op-1");
    expect(Object.isFrozen(decoded)).toBe(true);
  });

  test("cancellation after reading prevents processing and publication", async () => {
    const { task, domain, events } = fixture();
    const controller = new AbortController();
    domain.readSource = async () => {
      events.push("readSource");
      controller.abort();
      return source;
    };
    await expect(task.execute(request, { ...context(), signal: controller.signal })).rejects.toThrow();
    expect(events).toEqual(["authorize", "readSource"]);
  });
});

test("OpenXmlTemplateError exposes only a bounded code", () => {
  const error = new OpenXmlTemplateError("OPENXML_TEMPLATE_FAILED", true);
  expect(String(error)).toBe("OpenXmlTemplateError: OPENXML_TEMPLATE_FAILED");
  expect(error.cause).toBeUndefined();
});

test("supports docxCells, images specs and validate subcommand", async () => {
  const tinyPng =
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y6mAAAAAElFTkSuQmCC";
  let seenSpec = "";
  const instance = createOpenXmlTemplateProcessor({
    enabled: true,
    projectRef,
    renderProfile,
    runner: async (_inputPath, specPath, outputPath) => {
      seenSpec = await readFile(specPath, "utf8");
      await writeFile(outputPath, outputZip);
    },
    validateRunner: async () => ({
      valid: false,
      format: "docx",
      errorCount: 1,
      errors: [{ path: "/w:document", part: "/word/document.xml", description: "bad", id: "Sem_01" }],
    }),
  });

  await instance.process(input("docx", {
    docxCells: [{ tableIndex: 0, rowIndex: 1, cellIndex: 2, value: "a\nb", mode: "append" }],
    images: [{
      target: "docx-cell",
      tableIndex: 0,
      rowIndex: 1,
      cellIndex: 2,
      dataBase64: tinyPng,
      mimeType: "image/png",
      widthPx: 96,
      heightPx: 24,
    }],
  }));
  expect(JSON.parse(seenSpec)).toMatchObject({
    docxCells: [{ tableIndex: 0, rowIndex: 1, cellIndex: 2, value: "a\nb", mode: "append" }],
  });

  const validated = await instance.validate({
    projectRef,
    renderProfile,
    filename: formats.docx.filename,
    mimeType: formats.docx.mimeType,
    sha256: sourceSha256,
    bytes: source,
  });
  expect(validated.valid).toBe(false);
  expect(validated.errorCount).toBe(1);
});

test("supports sanitize, extract and exportXlsx in worker adapter", async () => {
  const instance = createOpenXmlTemplateProcessor({
    enabled: true,
    projectRef,
    renderProfile,
    sanitizeRunner: async (_inPath, _specPath, outPath) => {
      await writeFile(outPath, outputZip);
      return {
        format: "docx",
        commentsRemoved: 1,
        revisionsAccepted: 2,
        hiddenSheetsFound: [],
        hiddenSheetsRemoved: [],
        hiddenRowsRemoved: 0,
        hiddenColumnsRemoved: 0,
        metadataScrubbed: true,
        macrosFound: false,
        macrosRemoved: false,
        externalLinksFound: [],
        externalLinksRemoved: 0,
      };
    },
    extractRunner: async () => ({
      format: "xlsx",
      truncated: false,
      text: "col1\tcol2",
      tables: [],
      sheets: [{ name: "Data", hidden: false, rows: [["col1", "col2"]] }],
      slides: [],
      metadata: {
        creator: "",
        lastModifiedBy: "",
        title: "",
        subject: "",
        hasMacros: false,
        externalLinks: [],
      },
    }),
    exportXlsxRunner: async (_specPath, outPath) => {
      await writeFile(outPath, outputZip);
      return { sheetCount: 1, rowCount: 2 };
    },
  });

  const sanitized = await instance.sanitize({
    projectRef,
    renderProfile,
    filename: formats.docx.filename,
    mimeType: formats.docx.mimeType,
    sha256: sourceSha256,
    bytes: source,
  });
  expect(sanitized.report.commentsRemoved).toBe(1);

  const extracted = await instance.extract({
    projectRef,
    renderProfile,
    filename: formats.xlsx.filename,
    mimeType: formats.xlsx.mimeType,
    sha256: sourceSha256,
    bytes: source,
  });
  expect(extracted.sheets).toHaveLength(1);

  const exported = await instance.exportXlsx({
    projectRef,
    renderProfile,
    filename: "report.xlsx",
    spec: {
      sheets: [{
        name: "Summary",
        columns: [{ header: "Item", width: 20 }],
        rows: [[{ value: "OK", type: "string" }]],
      }],
    },
  });
  expect(exported.engine).toBe("spreadcheetah");
  expect(exported.rowCount).toBe(2);
});

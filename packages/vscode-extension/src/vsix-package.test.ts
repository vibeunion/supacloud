import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { strFromU8, unzipSync } from "fflate";
import { StdioLspBridge } from "./extension";

test("package:vsix emits valid fflate OPC ZIP archive with non-zero DOS timestamp, manifest, and bundled extension", () => {
  const extDir = resolve(dirname(fileURLToPath(import.meta.url)), "..");
  const pkg = JSON.parse(readFileSync(join(extDir, "package.json"), "utf8")) as {
    name: string;
    version: string;
  };
  const res = spawnSync("bun", ["run", "package:vsix"], {
    cwd: extDir,
    encoding: "utf8",
  });
  expect(res.status).toBe(0);

  const vsixPath = join(extDir, "dist", `${pkg.name}-${pkg.version}.vsix`);
  expect(existsSync(vsixPath)).toBe(true);
  const archive = readFileSync(vsixPath);
  // PK\x03\x04 local file header magic + valid non-zero DOS date at bytes 12..13
  expect(archive[0]).toBe(0x50);
  expect(archive[1]).toBe(0x4b);
  expect(archive[2]).toBe(0x03);
  expect(archive[3]).toBe(0x04);
  expect(archive.readUInt16LE(12)).toBeGreaterThan(0);

  const unpacked = unzipSync(new Uint8Array(archive));
  expect(Object.keys(unpacked)).toEqual(
    expect.arrayContaining([
      "[Content_Types].xml",
      "extension.vsixmanifest",
      "extension/package.json",
      "extension/dist/extension.js",
    ]),
  );
  expect(strFromU8(unpacked["extension.vsixmanifest"]!)).toContain(pkg.name);
});

test("StdioLspBridge debounces rapid didChange bursts, emits $/cancelRequest on edits, and backs off on crash-restarts", async () => {
  const tempRoot = mkdtempSync(join(tmpdir(), "supacloud-vscode-bridge-"));
  const logFile = join(tempRoot, "rpc-events.jsonl");
  const markerFile = join(tempRoot, "crashed-once");
  const mockServerPath = join(tempRoot, "mock-lsp.mjs");
  const jsonRpcNodeUrl = pathToFileURL(createRequire(import.meta.url).resolve("vscode-jsonrpc/node")).href;

  writeFileSync(
    mockServerPath,
    `
import { appendFileSync, existsSync, writeFileSync } from "node:fs";
import { StreamMessageReader, StreamMessageWriter } from ${JSON.stringify(jsonRpcNodeUrl)};

const logFile = ${JSON.stringify(logFile)};
const markerFile = ${JSON.stringify(markerFile)};
const reader = new StreamMessageReader(process.stdin, "utf-8");
const writer = new StreamMessageWriter(process.stdout, "utf-8");

if (!existsSync(markerFile)) {
  writeFileSync(markerFile, "1", "utf8");
  appendFileSync(logFile, JSON.stringify({ event: "crash_boot" }) + "\\n");
  process.exit(1);
}

appendFileSync(logFile, JSON.stringify({ event: "healthy_boot" }) + "\\n");
reader.listen((msg) => {
  appendFileSync(logFile, JSON.stringify(msg) + "\\n");
  if (msg.method === "initialize") {
    void writer.write({ jsonrpc: "2.0", id: msg.id, result: { capabilities: {} } });
  } else if (msg.method === "textDocument/hover") {
    setTimeout(() => {
      void writer.write({ jsonrpc: "2.0", id: msg.id, result: { contents: { value: "hover-ok" } } });
    }, 120);
  }
});
`,
    "utf8",
  );

  const logs: string[] = [];
  const bridge = new StdioLspBridge(
    mockServerPath,
    tempRoot,
    {
      appendLine: (line) => logs.push(line),
      show() {},
      dispose() {},
    },
    () => {},
    { debounceMs: 40, baseRestartDelayMs: 50, maxRestartAttempts: 3 },
  );

  try {
    bridge.start();
    // Wait for first crash + 50ms backoff restart + initialize handshake
    await new Promise((r) => setTimeout(r, 220));

    const docUri = "file:///workspace/orders.ts";
    bridge.didOpenDocument(docUri, "typescript", "const a = 1;");

    // Start an in-flight hover request for docUri, then rapidly edit 3 times within debounce window
    const cancelledHover = bridge.request("textDocument/hover", { textDocument: { uri: docUri } }, { uri: docUri });
    let caughtCancel = false;
    cancelledHover.catch(() => {
      caughtCancel = true;
    });

    bridge.scheduleDocumentChange(docUri, "typescript", "const a = 2;");
    bridge.scheduleDocumentChange(docUri, "typescript", "const a = 3;");
    bridge.scheduleDocumentChange(docUri, "typescript", "const a = 4;");

    await new Promise((r) => setTimeout(r, 110));
    expect(caughtCancel).toBe(true);

    const events = readFileSync(logFile, "utf8")
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as Record<string, unknown>);

    expect(events.some((e) => e["event"] === "crash_boot")).toBe(true);
    expect(events.some((e) => e["event"] === "healthy_boot")).toBe(true);
    expect(events.some((e) => e["method"] === "$/cancelRequest")).toBe(true);

    const didChanges = events.filter((e) => e["method"] === "textDocument/didChange");
    expect(didChanges).toHaveLength(1);
    const changes = ((didChanges[0]?.["params"] as { contentChanges?: Array<{ text: string }> })?.contentChanges ?? []);
    expect(changes[0]?.text).toBe("const a = 4;");
  } finally {
    bridge.stop();
    rmSync(tempRoot, { recursive: true, force: true });
  }
});

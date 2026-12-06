import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

test("package:vsix emits valid OPC ZIP archive with manifest and bundled extension", () => {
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
  // PK\x03\x04 local file header magic + embedded VSIX manifest markers
  expect(archive[0]).toBe(0x50);
  expect(archive[1]).toBe(0x4b);
  expect(archive[2]).toBe(0x03);
  expect(archive[3]).toBe(0x04);
  const rawAscii = archive.toString("latin1");
  expect(rawAscii).toContain("[Content_Types].xml");
  expect(rawAscii).toContain("extension.vsixmanifest");
  expect(rawAscii).toContain("extension/package.json");
  expect(rawAscii).toContain("extension/dist/extension.js");
});

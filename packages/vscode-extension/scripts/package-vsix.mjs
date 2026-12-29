#!/usr/bin/env node
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { strToU8, zipSync } from "fflate";

/**
 * Emits `.vsix` (OPC ZIP) archives via `fflate` with valid DOS `mtime` timestamps and CRC32 headers.
 */
function buildVsixZipArchive(entries) {
  const mtime = new Date();
  /** @type {import("fflate").Zippable} */
  const zippable = {};
  for (const entry of entries) {
    const bytes = typeof entry.data === "string" ? strToU8(entry.data) : new Uint8Array(entry.data);
    zippable[entry.name] = [bytes, { level: 9, mtime }];
  }
  return zipSync(zippable, { level: 9, mtime });
}

function xmlEscape(text) {
  return String(text)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

const here = dirname(fileURLToPath(import.meta.url));
const extDir = resolve(here, "..");
const distDir = join(extDir, "dist");
mkdirSync(distDir, { recursive: true });

const pkg = JSON.parse(readFileSync(join(extDir, "package.json"), "utf8"));
const compilerCliDist = resolve(extDir, "..", "compiler", "dist", "cli.js");
const bundledLspOut = join(distDir, "lsp-server.mjs");
if (existsSync(compilerCliDist)) {
  copyFileSync(compilerCliDist, bundledLspOut);
}

const extJsPath = join(distDir, "extension.js");
if (!existsSync(extJsPath)) {
  throw new Error(`Missing bundled extension entry at ${extJsPath}; run bun run bundle first.`);
}

const contentTypesXml = `<?xml version="1.0" encoding="utf-8"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension=".json" ContentType="application/json"/>
  <Default Extension=".js" ContentType="application/javascript"/>
  <Default Extension=".mjs" ContentType="application/javascript"/>
  <Default Extension=".vsixmanifest" ContentType="text/xml"/>
</Types>
`;

const vsixManifest = `<?xml version="1.0" encoding="utf-8"?>
<PackageManifest Version="2.0.0" xmlns="http://schemas.microsoft.com/developer/vsx-schema/2011">
  <Metadata>
    <Identity Language="en-US" Id="${xmlEscape(pkg.name)}" Version="${xmlEscape(pkg.version)}" Publisher="${xmlEscape(pkg.publisher || "vibeunion")}"/>
    <DisplayName>${xmlEscape(pkg.displayName || pkg.name)}</DisplayName>
    <Description>${xmlEscape(pkg.description || "")}</Description>
    <Categories>${xmlEscape((pkg.categories || []).join(","))}</Categories>
  </Metadata>
  <Installation>
    <InstallationTarget Id="Microsoft.VisualStudio.Code" Version="${xmlEscape(pkg.engines?.vscode || "^1.85.0")}"/>
  </Installation>
  <Dependencies/>
  <Assets>
    <Asset Type="Microsoft.VisualStudio.Code.Manifest" Path="extension/package.json" Addressable="true"/>
  </Assets>
</PackageManifest>
`;

const entries = [
  { name: "[Content_Types].xml", data: contentTypesXml },
  { name: "extension.vsixmanifest", data: vsixManifest },
  { name: "extension/package.json", data: readFileSync(join(extDir, "package.json")) },
  { name: "extension/dist/extension.js", data: readFileSync(extJsPath) },
];
if (existsSync(bundledLspOut)) {
  entries.push({ name: "extension/dist/lsp-server.mjs", data: readFileSync(bundledLspOut) });
}

const vsixPath = join(distDir, `${pkg.name}-${pkg.version}.vsix`);
writeFileSync(vsixPath, buildVsixZipArchive(entries));
console.log(`Packaged ${vsixPath} (${entries.length} files)`);

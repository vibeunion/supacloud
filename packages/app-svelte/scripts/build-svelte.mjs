import { copyFile, mkdir, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const pkgRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const distDir = resolve(pkgRoot, "dist");

await mkdir(distDir, { recursive: true });
await copyFile(
  resolve(pkgRoot, "src/PermissionBoundary.svelte"),
  resolve(distDir, "PermissionBoundary.svelte"),
);
await writeFile(
  resolve(distDir, "PermissionBoundary.svelte.d.ts"),
  [
    'import type { Component } from "svelte";',
    'import type { PermissionBoundaryProps } from "./authz.js";',
    "declare const PermissionBoundary: Component<PermissionBoundaryProps>;",
    "export default PermissionBoundary;",
    "",
  ].join("\n"),
  "utf8",
);

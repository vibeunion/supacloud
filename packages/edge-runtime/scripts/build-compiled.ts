import { createHash } from "crypto";
import { existsSync, readFileSync, rmSync } from "fs";
import { mkdir, writeFile } from "fs/promises";
import { dirname, resolve } from "path";
import { parseArgs } from "node:util";
import { $ } from "bun";

const root = resolve(import.meta.dir, "..");
const generatedPath = resolve(root, "generated/embedded-worker.ts");
const tmpDir = resolve(root, ".tmp/compiled-worker");
const workerBundlePath = resolve(tmpDir, "worker-executor.js");

let target: string | undefined;
let outfile: string | undefined;
try {
  const parsed = parseArgs({
    args: Bun.argv.slice(2),
    options: {
      target: { type: "string" },
      outfile: { type: "string" },
    },
    strict: true,
  });
  target = parsed.values.target;
  outfile = parsed.values.outfile;
} catch {
  console.error("Usage: bun run scripts/build-compiled.ts --target <bun-target> --outfile <path>");
  process.exit(1);
}

if (!target || !outfile) {
  console.error("Usage: bun run scripts/build-compiled.ts --target <bun-target> --outfile <path>");
  process.exit(1);
}

const originalGenerated = existsSync(generatedPath)
  ? readFileSync(generatedPath, "utf8")
  : 'export const EMBEDDED_WORKER_HASH: string = Buffer.alloc(0).toString();\nexport const EMBEDDED_WORKER_SOURCE: string = Buffer.alloc(0).toString();\n';

try {
  rmSync(tmpDir, { recursive: true, force: true });
  await mkdir(tmpDir, { recursive: true });

  const result = await Bun.build({
    entrypoints: [resolve(root, "worker-executor.ts")],
    outdir: tmpDir,
    target: "bun",
    format: "esm",
    env: "disable",
    define: {
      "process.env.NODE_ENV": "process.env.NODE_ENV",
    },
    minify: {
      whitespace: true,
      syntax: true,
    },
    sourcemap: "none",
    naming: {
      entry: "worker-executor.js",
    },
  });

  if (!result.success) {
    for (const log of result.logs) {
      console.error(log);
    }
    process.exit(1);
  }

  const workerSource = readFileSync(workerBundlePath, "utf8");
  const workerHash = createHash("sha256").update(workerSource).digest("hex").slice(0, 16);
  await mkdir(dirname(generatedPath), { recursive: true });
  await writeFile(
    generatedPath,
    [
      `export const EMBEDDED_WORKER_HASH: string = ${JSON.stringify(workerHash)};`,
      `export const EMBEDDED_WORKER_SOURCE: string = ${JSON.stringify(workerSource)};`,
      "",
    ].join("\n"),
  );

  // Precompile the fixed runtime bundle; tenant function modules remain runtime-loaded.
  await $`bun build cli.ts --compile --bytecode --trim --format=esm --target=${target} --outfile=${outfile}`.cwd(root);
} finally {
  await writeFile(generatedPath, originalGenerated);
  rmSync(tmpDir, { recursive: true, force: true });
}

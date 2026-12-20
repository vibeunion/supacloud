import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

export type BundleFunctionCliOptions = {
  entrypoint: string;
  outdir: string;
  minify: boolean;
  externals: string[];
};

export type BundleFunctionReceipt = {
  ok: true;
  artifactPath: string;
  sha256: string;
  sizeBytes: number;
};

const REMOVED_DENO_API_PATTERN = /\bDeno\s*\.\s*(?:serve|env|readTextFile|writeTextFile|openKv|connect)\b/;

export function parseBundleFunctionArgs(
  args: readonly string[],
): { ok: true; options: BundleFunctionCliOptions } | { ok: false; message: string } {
  let entrypoint = "";
  let outdir = "";
  let minify = false;
  const externals: string[] = [];

  let index = 0;
  while (index < args.length) {
    const token = args[index];
    if (token === "--entrypoint") {
      const next = args[index + 1];
      if (!next || next.startsWith("--")) {
        return { ok: false, message: "--entrypoint requires a file path" };
      }
      entrypoint = next;
      index += 2;
      continue;
    }
    if (token === "--outdir") {
      const next = args[index + 1];
      if (!next || next.startsWith("--")) {
        return { ok: false, message: "--outdir requires a directory path" };
      }
      outdir = next;
      index += 2;
      continue;
    }
    if (token === "--minify") {
      minify = true;
      index += 1;
      continue;
    }
    if (token === "--external") {
      const next = args[index + 1];
      if (!next || next.startsWith("--")) {
        return { ok: false, message: "--external requires a package specifier" };
      }
      externals.push(next);
      index += 2;
      continue;
    }
    return { ok: false, message: `Unknown bundle-function argument: ${String(token ?? "")}` };
  }

  if (!entrypoint) {
    return { ok: false, message: "bundle-function requires --entrypoint <path>" };
  }
  if (!outdir) {
    return { ok: false, message: "bundle-function requires --outdir <dir>" };
  }
  return {
    ok: true,
    options: {
      entrypoint: resolve(entrypoint),
      outdir: resolve(outdir),
      minify,
      externals,
    },
  };
}

export async function executeBundleFunction(
  options: BundleFunctionCliOptions,
): Promise<BundleFunctionReceipt> {
  const rawSource = readFileSync(options.entrypoint, "utf8");
  if (rawSource.trim().length < 10) {
    throw new Error("Function code is too short to be valid");
  }
  if (REMOVED_DENO_API_PATTERN.test(rawSource)) {
    throw new Error("Deno.* runtime globals are not supported; use standard WinterCG Fetch or @supacloud/host");
  }

  mkdirSync(options.outdir, { recursive: true });
  const buildOptions: Parameters<typeof Bun.build>[0] & { macros: false } = {
    macros: false,
    env: "disable",
    define: {
      "process.env.NODE_ENV": "process.env.NODE_ENV",
    },
    entrypoints: [options.entrypoint],
    outdir: options.outdir,
    naming: "index.[ext]",
    target: "bun",
    minify: options.minify,
    external: options.externals,
  };
  const buildResult = await Bun.build(buildOptions);

  if (!buildResult.success) {
    const messages = buildResult.logs
      .map((entry) => entry.message || String(entry))
      .join("\n");
    throw new Error(
      messages
        ? `Bun.build() failed while bundling the function: ${messages}`
        : "Bun.build() failed while bundling the function",
    );
  }

  const output =
    buildResult.outputs.find((candidate) => candidate.kind === "entry-point")
    ?? buildResult.outputs[0];
  if (!output) {
    throw new Error("Bun.build() produced no function artifact");
  }

  const code = await output.text();
  const artifactPath = join(options.outdir, "index.js");
  writeFileSync(artifactPath, code, "utf8");
  const bytes = Buffer.byteLength(code, "utf8");
  const sha256 = createHash("sha256").update(code, "utf8").digest("hex");

  return {
    ok: true,
    artifactPath,
    sha256,
    sizeBytes: bytes,
  };
}

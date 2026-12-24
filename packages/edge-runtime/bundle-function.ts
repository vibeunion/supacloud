import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

export type BundleFunctionCliOptions = {
  entrypoint: string;
  outdir: string;
  minify: boolean;
  externals: string[];
  verifyZeroEval?: boolean;
};

export type BundleFunctionReceipt = {
  ok: true;
  artifactPath: string;
  sha256: string;
  sizeBytes: number;
  zeroEvalVerified: boolean;
  legacyEvalOptOut?: true;
};

const REMOVED_DENO_API_PATTERN = /\bDeno\s*\.\s*(?:serve|env|readTextFile|writeTextFile|openKv|connect)\b/;

const REGEX_PRECEDING_KEYWORDS = new Set([
  "return",
  "throw",
  "case",
  "delete",
  "void",
  "typeof",
  "instanceof",
  "in",
  "of",
  "new",
  "yield",
  "await",
  "else",
  "do",
]);

function tryConsumeRegexLiteralEnd(source: string, slashIndex: number): number | null {
  const len = source.length;
  let j = slashIndex + 1;
  let inCharClass = false;
  while (j < len) {
    const rc = source[j]!;
    if (rc === "\n" || rc === "\r") return null;
    if (rc === "\\") {
      if (j + 1 >= len || source[j + 1] === "\n" || source[j + 1] === "\r") return null;
      j += 2;
      continue;
    }
    if (rc === "[") {
      inCharClass = true;
      j += 1;
      continue;
    }
    if (rc === "]") {
      inCharClass = false;
      j += 1;
      continue;
    }
    if (rc === "/" && !inCharClass) {
      let end = j + 1;
      while (end < len && /[A-Za-z]/u.test(source[end]!)) end += 1;
      return end;
    }
    j += 1;
  }
  return null;
}

function stripCommentsAndStringLiterals(source: string): string {
  const out: string[] = [];
  const len = source.length;
  let i = 0;
  const templateBraceDepthStack: number[] = [];
  let braceDepth = 0;
  let prevToken = "";
  let prevWord = "";

  const canStartRegex = (): boolean => {
    if (prevToken === "") return true;
    if (prevWord !== "") return REGEX_PRECEDING_KEYWORDS.has(prevWord);
    if (prevToken === "++" || prevToken === "--") return false;
    return "([{:;,=?!&|^~<>+-*%".includes(prevToken);
  };

  const resumeTemplateTail = (): void => {
    out.push("`\"\"`");
    while (i < len) {
      const tc = source[i]!;
      if (tc === "\\") {
        i += 2;
        continue;
      }
      if (tc === "`") {
        prevToken = "`";
        prevWord = "";
        i += 1;
        return;
      }
      if (tc === "$" && source[i + 1] === "{") {
        templateBraceDepthStack.push(braceDepth);
        out.push("+(");
        prevToken = "(";
        prevWord = "";
        i += 2;
        return;
      }
      i += 1;
    }
  };

  while (i < len) {
    const ch = source[i]!;
    const next = i + 1 < len ? source[i + 1]! : "";
    if (ch === "/" && next === "/") {
      i += 2;
      while (i < len && source[i] !== "\n" && source[i] !== "\r") i += 1;
      out.push(" ");
      continue;
    }
    if (ch === "/" && next === "*") {
      i += 2;
      while (i < len && !(source[i] === "*" && source[i + 1] === "/")) {
        if (source[i] === "\n") out.push("\n");
        i += 1;
      }
      i += 2;
      out.push(" ");
      continue;
    }
    if (ch === "/" && next !== "/" && next !== "*" && canStartRegex()) {
      const regexEnd = tryConsumeRegexLiteralEnd(source, i);
      if (regexEnd !== null) {
        out.push("/ /");
        prevToken = "/";
        prevWord = "";
        i = regexEnd;
        continue;
      }
    }
    if (ch === "'" || ch === "\"") {
      const quote = ch;
      out.push(`${quote}${quote}`);
      i += 1;
      while (i < len) {
        const sc = source[i]!;
        if (sc === "\\") {
          i += 2;
          continue;
        }
        i += 1;
        if (sc === quote) break;
      }
      prevToken = quote;
      prevWord = "";
      continue;
    }
    if (ch === "`") {
      i += 1;
      resumeTemplateTail();
      continue;
    }
    if (ch === "{") {
      braceDepth += 1;
      out.push("{");
      prevToken = "{";
      prevWord = "";
      i += 1;
      continue;
    }
    if (ch === "}") {
      if (
        templateBraceDepthStack.length > 0
        && templateBraceDepthStack[templateBraceDepthStack.length - 1] === braceDepth
      ) {
        templateBraceDepthStack.pop();
        out.push(")+");
        i += 1;
        resumeTemplateTail();
        continue;
      }
      if (braceDepth > 0) braceDepth -= 1;
      out.push("}");
      prevToken = "}";
      prevWord = "";
      i += 1;
      continue;
    }
    if (/\s/u.test(ch)) {
      out.push(ch);
      i += 1;
      continue;
    }
    if (/[A-Za-z_$]/u.test(ch)) {
      const start = i;
      i += 1;
      while (i < len && /[A-Za-z0-9_$]/u.test(source[i]!)) i += 1;
      const word = source.slice(start, i);
      out.push(word);
      prevToken = "id";
      prevWord = word;
      continue;
    }
    if ((ch === "+" && next === "+") || (ch === "-" && next === "-")) {
      const op = `${ch}${next}`;
      out.push(op);
      prevToken = op;
      prevWord = "";
      i += 2;
      continue;
    }
    out.push(ch);
    prevToken = ch;
    prevWord = "";
    i += 1;
  }
  return out.join("");
}

function assertZeroEvalBundledFunction(code: string): void {
  const executable = stripCommentsAndStringLiterals(code);
  if (/\bimport\s*\(/u.test(executable)) {
    throw new Error("Function bundle contains a dynamic import(...) unsupported under zero-eval policy");
  }
  if (
    /\bnew\s+Function\s*\(/u.test(executable)
    || /(?<![.\w$])Function\s*\(/u.test(executable)
    || /\bglobalThis\s*\.\s*Function\s*\(/u.test(executable)
  ) {
    throw new Error("Function bundle contains dynamic Function(...) code generation forbidden under zero-eval policy");
  }
  if (
    /(?<![.\w$])eval\s*\(/u.test(executable)
    || /\(\s*0\s*,\s*eval\s*\)\s*\(/u.test(executable)
    || /\bglobalThis\s*\.\s*eval\s*\(/u.test(executable)
  ) {
    throw new Error("Function bundle contains direct or indirect eval(...) forbidden under zero-eval policy");
  }
  if (
    /\bfrom\s*["'](?:node:)?vm["']/u.test(executable)
    || /\bfrom\s*["']bun:ffi["']/u.test(executable)
    || /\bprocess\s*\.\s*dlopen\s*\(/u.test(executable)
  ) {
    throw new Error("Function bundle contains vm or native addon loading forbidden under zero-eval policy");
  }
  const elysiaMarker = new RegExp("\\bElysia" + "Adapter\\b", "u");
  if (elysiaMarker.test(executable)) {
    throw new Error("Function bundle retains runtime ElysiaAdapter code forbidden under zero-eval policy");
  }
}

export function parseBundleFunctionArgs(
  args: readonly string[],
): { ok: true; options: BundleFunctionCliOptions } | { ok: false; message: string } {
  let entrypoint = "";
  let outdir = "";
  let minify = false;
  let verifyZeroEval = true;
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
    if (token === "--verify-zero-eval") {
      verifyZeroEval = true;
      index += 1;
      continue;
    }
    if (token === "--legacy-allow-eval") {
      verifyZeroEval = false;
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
      verifyZeroEval,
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

  const rawCode = await output.text();
  const code = rawCode.replace(
    /\b(?:var|let|const)\s+__require\s*=\s*import\.meta\.require\s*;/gu,
    "var __require = undefined;",
  );
  const verifyZeroEval = options.verifyZeroEval !== false;
  if (verifyZeroEval) {
    assertZeroEvalBundledFunction(code);
  }
  const artifactPath = join(options.outdir, "index.js");
  writeFileSync(artifactPath, code, "utf8");
  const bytes = Buffer.byteLength(code, "utf8");
  const sha256 = createHash("sha256").update(code, "utf8").digest("hex");

  return {
    ok: true,
    artifactPath,
    sha256,
    sizeBytes: bytes,
    zeroEvalVerified: verifyZeroEval,
    ...(verifyZeroEval ? {} : { legacyEvalOptOut: true as const }),
  };
}

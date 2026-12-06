import type { Diagnostic } from "./types";

export type PiiFieldStrategy = "redact" | "mask_email" | "mask_phone" | "hash_sha256" | "nullify";

export interface PiiFieldRule {
  readonly path: string;
  readonly strategy: PiiFieldStrategy;
}

export interface CompiledPiiRedactorArtifact {
  readonly name: string;
  readonly exportName: string;
  readonly code: string;
  readonly fields: readonly PiiFieldRule[];
  readonly diagnostics: Diagnostic[];
}

export const PII_CODEGEN_DIAGNOSTIC_CODES = {
  "pii-unknown-field": {
    errorCode: "SC6012",
    docsUrl: "https://supacloud.dev/errors/SC6012",
  },
  "pii-invalid-path": {
    errorCode: "SC6013",
    docsUrl: "https://supacloud.dev/errors/SC6013",
  },
} as const;

const IDENT_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const PATH_RE = /^[A-Za-z_][A-Za-z0-9_]*(\[\])?(\.[A-Za-z_][A-Za-z0-9_]*(\[\])?)*$/;

interface TrieNode {
  leafStrategy?: PiiFieldStrategy;
  leafPath?: string;
  isArray?: boolean;
  children: Map<string, TrieNode>;
}

function createTrieNode(): TrieNode {
  return { children: new Map() };
}

function buildPathTrie(rules: readonly PiiFieldRule[]): TrieNode {
  const root = createTrieNode();
  for (const rule of rules) {
    const segments = rule.path.split(".");
    let cursor = root;
    for (let idx = 0; idx < segments.length; idx += 1) {
      const raw = segments[idx]!;
      const isArray = raw.endsWith("[]");
      const key = isArray ? raw.slice(0, -2) : raw;
      let child = cursor.children.get(key);
      if (!child) {
        child = createTrieNode();
        cursor.children.set(key, child);
      }
      if (isArray) child.isArray = true;
      cursor = child;
      if (idx === segments.length - 1) {
        cursor.leafStrategy = rule.strategy;
        cursor.leafPath = rule.path;
      }
    }
  }
  return root;
}

function renderStrategyExpression(strategy: PiiFieldStrategy, valExpr: string, replacementLiteral: string): string {
  switch (strategy) {
    case "redact":
      return replacementLiteral;
    case "nullify":
      return "null";
    case "mask_email":
      return `__maskEmail(${valExpr})`;
    case "mask_phone":
      return `__maskPhone(${valExpr})`;
    case "hash_sha256":
      return `__sha256Hex(String(${valExpr} ?? ""))`;
  }
}

function renderObjectTransform(
  node: TrieNode,
  srcVar: string,
  outVar: string,
  pathPrefixExpr: string,
  indent: string,
  replacementLiteral: string,
  counter: { id: number },
): string[] {
  const lines: string[] = [];
  for (const [key, child] of node.children) {
    const safeKey = JSON.stringify(key);
    const valVar = `__v${++counter.id}`;
    const propPathExpr = pathPrefixExpr ? `${pathPrefixExpr} + "." + ${safeKey}` : safeKey;

    lines.push(`${indent}if (Object.prototype.hasOwnProperty.call(${srcVar}, ${safeKey})) {`);
    lines.push(`${indent}  const ${valVar} = ${srcVar}[${safeKey}];`);

    if (child.isArray) {
      const itemVar = `__it${++counter.id}`;
      const idxVar = `__idx${++counter.id}`;
      lines.push(`${indent}  if (Array.isArray(${valVar})) {`);
      if (child.leafStrategy && child.children.size === 0) {
        lines.push(`${indent}    ${outVar}[${safeKey}] = ${valVar}.map((${itemVar}, ${idxVar}) => {`);
        lines.push(`${indent}      redactedFields.push(${propPathExpr} + "[" + ${idxVar} + "]");`);
        lines.push(`${indent}      return ${renderStrategyExpression(child.leafStrategy, itemVar, replacementLiteral)};`);
        lines.push(`${indent}    });`);
      } else {
        const clonedItemVar = `__c${++counter.id}`;
        lines.push(`${indent}    ${outVar}[${safeKey}] = ${valVar}.map((${itemVar}, ${idxVar}) => {`);
        lines.push(`${indent}      if (${itemVar} === null || typeof ${itemVar} !== "object" || Array.isArray(${itemVar})) return ${itemVar};`);
        lines.push(`${indent}      const ${clonedItemVar}: Record<string, unknown> = { ...(${itemVar} as Record<string, unknown>) };`);
        lines.push(
          ...renderObjectTransform(
            child,
            `(${itemVar} as Record<string, unknown>)`,
            clonedItemVar,
            `${propPathExpr} + "[" + ${idxVar} + "]"`,
            `${indent}      `,
            replacementLiteral,
            counter,
          ),
        );
        lines.push(`${indent}      return ${clonedItemVar};`);
        lines.push(`${indent}    });`);
      }
      lines.push(`${indent}  }`);
    } else if (child.leafStrategy && child.children.size === 0) {
      lines.push(`${indent}  redactedFields.push(${propPathExpr});`);
      lines.push(`${indent}  ${outVar}[${safeKey}] = ${renderStrategyExpression(child.leafStrategy, valVar, replacementLiteral)};`);
    } else {
      const nestedOutVar = `__n${++counter.id}`;
      lines.push(`${indent}  if (${valVar} !== null && typeof ${valVar} === "object" && !Array.isArray(${valVar})) {`);
      lines.push(`${indent}    const ${nestedOutVar}: Record<string, unknown> = { ...(${valVar} as Record<string, unknown>) };`);
      lines.push(
        ...renderObjectTransform(
          child,
          `(${valVar} as Record<string, unknown>)`,
          nestedOutVar,
          propPathExpr,
          `${indent}    `,
          replacementLiteral,
          counter,
        ),
      );
      lines.push(`${indent}    ${outVar}[${safeKey}] = ${nestedOutVar};`);
      lines.push(`${indent}  }`);
    }

    lines.push(`${indent}}`);
  }
  return lines;
}

const PURE_SHA256_HELPER = `const __SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

function __rotr(n: number, bits: number): number {
  return (n >>> bits) | (n << (32 - bits));
}

function __sha256Hex(input: string): string {
  const bytes = new TextEncoder().encode(input);
  const bitLen = bytes.length * 8;
  const paddedLen = Math.ceil((bytes.length + 9) / 64) * 64;
  const buf = new Uint8Array(paddedLen);
  buf.set(bytes);
  buf[bytes.length] = 0x80;
  const view = new DataView(buf.buffer);
  view.setUint32(paddedLen - 8, Math.floor(bitLen / 0x100000000), false);
  view.setUint32(paddedLen - 4, bitLen >>> 0, false);

  let h0 = 0x6a09e667, h1 = 0xbb67ae85, h2 = 0x3c6ef372, h3 = 0xa54ff53a;
  let h4 = 0x510e527f, h5 = 0x9b05688c, h6 = 0x1f83d9ab, h7 = 0x5be0cd19;
  const w = new Uint32Array(64);

  for (let offset = 0; offset < paddedLen; offset += 64) {
    for (let i = 0; i < 16; i += 1) w[i] = view.getUint32(offset + i * 4, false);
    for (let i = 16; i < 64; i += 1) {
      const s0 = __rotr(w[i - 15]!, 7) ^ __rotr(w[i - 15]!, 18) ^ (w[i - 15]! >>> 3);
      const s1 = __rotr(w[i - 2]!, 17) ^ __rotr(w[i - 2]!, 19) ^ (w[i - 2]! >>> 10);
      w[i] = (w[i - 16]! + s0 + w[i - 7]! + s1) >>> 0;
    }
    let a = h0, b = h1, c = h2, d = h3, e = h4, f = h5, g = h6, h = h7;
    for (let i = 0; i < 64; i += 1) {
      const S1 = __rotr(e, 6) ^ __rotr(e, 11) ^ __rotr(e, 25);
      const ch = (e & f) ^ (~e & g);
      const temp1 = (h + S1 + ch + __SHA256_K[i]! + w[i]!) >>> 0;
      const S0 = __rotr(a, 2) ^ __rotr(a, 13) ^ __rotr(a, 22);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (S0 + maj) >>> 0;
      h = g; g = f; f = e; e = (d + temp1) >>> 0;
      d = c; c = b; b = a; a = (temp1 + temp2) >>> 0;
    }
    h0 = (h0 + a) >>> 0; h1 = (h1 + b) >>> 0; h2 = (h2 + c) >>> 0; h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0; h5 = (h5 + f) >>> 0; h6 = (h6 + g) >>> 0; h7 = (h7 + h) >>> 0;
  }
  return [h0, h1, h2, h3, h4, h5, h6, h7].map((x) => x.toString(16).padStart(8, "0")).join("");
}`;

/**
 * Generates zero-reflection, zero-recursion TypeScript PII redaction functions
 * for statically declared field paths (Metalama compile-time weaving style).
 */
export function compilePiiRedactor(options: {
  readonly name: string;
  readonly fields: readonly PiiFieldRule[];
  readonly knownPaths?: readonly string[];
  readonly replacement?: string;
}): CompiledPiiRedactorArtifact {
  const safeName = options.name.trim();
  if (!IDENT_RE.test(safeName)) {
    throw new TypeError(`compilePiiRedactor: invalid TypeScript identifier "${options.name}"`);
  }
  const exportName = `redact${safeName.charAt(0).toUpperCase()}${safeName.slice(1)}`;
  const diagnostics: Diagnostic[] = [];
  const validRules: PiiFieldRule[] = [];
  const knownSet = options.knownPaths ? new Set(options.knownPaths) : null;

  for (const rule of options.fields) {
    if (!PATH_RE.test(rule.path)) {
      diagnostics.push({
        severity: "error",
        code: "pii-invalid-path",
        ...PII_CODEGEN_DIAGNOSTIC_CODES["pii-invalid-path"],
        message: `Invalid @pii field path syntax "${rule.path}". Use dot-separated identifiers with optional [] array segments (e.g. "items[].email").`,
      });
      continue;
    }
    if (knownSet && !knownSet.has(rule.path)) {
      diagnostics.push({
        severity: "error",
        code: "pii-unknown-field",
        ...PII_CODEGEN_DIAGNOSTIC_CODES["pii-unknown-field"],
        message: `@pii redaction path "${rule.path}" does not exist in known contract schema paths.`,
      });
      continue;
    }
    validRules.push(rule);
  }

  const trie = buildPathTrie(validRules);
  const replacementLiteral = JSON.stringify(options.replacement ?? "[REDACTED]");
  const usesEmail = validRules.some((r) => r.strategy === "mask_email");
  const usesPhone = validRules.some((r) => r.strategy === "mask_phone");
  const usesHash = validRules.some((r) => r.strategy === "hash_sha256");

  const helpers: string[] = [];
  if (usesEmail) {
    helpers.push(
      `function __maskEmail(v: unknown): unknown {\n  if (typeof v !== "string") return ${replacementLiteral};\n  const at = v.indexOf("@");\n  if (at <= 0) return ${replacementLiteral};\n  return v[0]! + "***" + v.slice(at);\n}`,
    );
  }
  if (usesPhone) {
    helpers.push(
      `function __maskPhone(v: unknown): unknown {\n  if (typeof v !== "string") return ${replacementLiteral};\n  if (v.length <= 4) return "*".repeat(v.length);\n  return "*".repeat(v.length - 4) + v.slice(-4);\n}`,
    );
  }
  if (usesHash) {
    helpers.push(PURE_SHA256_HELPER);
  }

  const bodyLines = renderObjectTransform(trie, "src", "out", "", "  ", replacementLiteral, { id: 0 });
  const headerComment = "// Generated by @supacloud/compiler — zero-reflection compile-time PII redactor.\n";
  const helpersBlock = helpers.length > 0 ? `${helpers.join("\n\n")}\n\n` : "";

  const code = `${headerComment}${helpersBlock}export function ${exportName}<T>(input: T): { readonly value: T; readonly redactedFields: readonly string[] } {
  const redactedFields: string[] = [];
  if (input === null || typeof input !== "object" || Array.isArray(input)) {
    return { value: input, redactedFields };
  }
  const src = input as Record<string, unknown>;
  const out: Record<string, unknown> = { ...src };
${bodyLines.join("\n")}
  return { value: out as T, redactedFields };
}
`;

  return {
    name: safeName,
    exportName,
    code,
    fields: validRules,
    diagnostics,
  };
}

/**
 * Compiles multiple `@pii` redactor specs into one shared zero-reflection
 * TypeScript module (`pii.ts`) without duplicate runtime helper declarations.
 */
export function renderPiiRedactorsModule(
  specs: readonly {
    readonly name: string;
    readonly fields: readonly PiiFieldRule[];
    readonly knownPaths?: readonly string[];
    readonly replacement?: string;
  }[],
): { readonly code: string; readonly diagnostics: Diagnostic[] } {
  const diagnostics: Diagnostic[] = [];
  const fnBlocks: string[] = [];
  let usesEmail = false;
  let usesPhone = false;
  let usesHash = false;
  let hashFallbackLiteral = JSON.stringify("[REDACTED]");

  for (const spec of specs) {
    const artifact = compilePiiRedactor(spec);
    diagnostics.push(...artifact.diagnostics);
    if (artifact.fields.some((f) => f.strategy === "mask_email")) usesEmail = true;
    if (artifact.fields.some((f) => f.strategy === "mask_phone")) usesPhone = true;
    if (artifact.fields.some((f) => f.strategy === "hash_sha256")) usesHash = true;
    const exportIdx = artifact.code.indexOf(`export function ${artifact.exportName}`);
    if (exportIdx !== -1) {
      fnBlocks.push(artifact.code.slice(exportIdx).trimEnd());
    }
  }

  const helpers: string[] = [];
  if (usesEmail) {
    helpers.push(
      `function __maskEmail(v: unknown): unknown {\n  if (typeof v !== "string") return ${hashFallbackLiteral};\n  const at = v.indexOf("@");\n  if (at <= 0) return ${hashFallbackLiteral};\n  return v[0]! + "***" + v.slice(at);\n}`,
    );
  }
  if (usesPhone) {
    helpers.push(
      `function __maskPhone(v: unknown): unknown {\n  if (typeof v !== "string") return ${hashFallbackLiteral};\n  if (v.length <= 4) return "*".repeat(v.length);\n  return "*".repeat(v.length - 4) + v.slice(-4);\n}`,
    );
  }
  if (usesHash) {
    helpers.push(PURE_SHA256_HELPER);
  }

  const header = "// Generated by @supacloud/compiler — zero-reflection compile-time PII redactor module.\n";
  const helperSection = helpers.length > 0 ? `${helpers.join("\n\n")}\n\n` : "";
  return {
    code: `${header}${helperSection}${fnBlocks.join("\n\n")}\n`,
    diagnostics,
  };
}

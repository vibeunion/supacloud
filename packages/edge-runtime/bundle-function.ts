import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import * as acorn from "acorn";
import { init as initEsModuleLexer, parse as parseEsModule } from "es-module-lexer";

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
  zeroEvalVerified: true;
};

const REMOVED_DENO_APIS = new Set([
  "serve",
  "env",
  "readTextFile",
  "writeTextFile",
  "openKv",
  "connect",
]);

const GLOBAL_OBJECT_NAMES = new Set(["globalThis", "window", "self", "global"]);

const FORBIDDEN_FUNCTION_CONSTRUCTOR_NAMES = new Set([
  "AsyncFunction",
  "GeneratorFunction",
  "AsyncGeneratorFunction",
]);

const VM_SPECIFIER_PATTERN = /^(?:node:)?vm(?:\/promises)?$/u;
const NATIVE_ADDON_SPECIFIER_PATTERN = /\.node(?:[?#].*)?$/iu;

function isForbiddenVmOrAddonSpecifier(specifier: string): boolean {
  return (
    VM_SPECIFIER_PATTERN.test(specifier)
    || specifier === "bun:ffi"
    || NATIVE_ADDON_SPECIFIER_PATTERN.test(specifier)
  );
}

function isAstNode(value: unknown): value is acorn.Node {
  return (
    typeof value === "object"
    && value !== null
    && "type" in value
    && typeof (value as { type: unknown }).type === "string"
    && "start" in value
    && typeof (value as { start: unknown }).start === "number"
  );
}

function walkAst(
  root: acorn.Node,
  visitor: (node: acorn.Node, parent: acorn.Node | null, parentProp: string | null) => void,
): void {
  const visit = (
    node: acorn.Node,
    parent: acorn.Node | null,
    parentProp: string | null,
  ): void => {
    visitor(node, parent, parentProp);
    for (const [key, value] of Object.entries(node)) {
      if (key === "type" || key === "start" || key === "end" || key === "loc" || key === "range") {
        continue;
      }
      if (Array.isArray(value)) {
        for (const item of value) {
          if (isAstNode(item)) {
            visit(item, node, key);
          }
        }
      } else if (isAstNode(value)) {
        visit(value, node, key);
      }
    }
  };
  visit(root, null, null);
}

function unwrapTarget(node: acorn.Node): acorn.Node {
  let current = node;
  while (true) {
    if (current.type === "ChainExpression") {
      current = (current as acorn.ChainExpression).expression;
      continue;
    }
    if (current.type === "SequenceExpression") {
      const expressions = (current as acorn.SequenceExpression).expressions;
      const last = expressions[expressions.length - 1];
      if (last) {
        current = last;
        continue;
      }
    }
    if (current.type === "ParenthesizedExpression") {
      current = (current as acorn.ParenthesizedExpression).expression;
      continue;
    }
    return current;
  }
}

function staticStringValue(node: acorn.Node): string | null {
  const target = unwrapTarget(node);
  if (target.type === "Literal") {
    const literal = target as acorn.Literal;
    return typeof literal.value === "string" ? literal.value : null;
  }
  if (target.type === "TemplateLiteral") {
    const tpl = target as acorn.TemplateLiteral;
    if (tpl.expressions.length === 0 && tpl.quasis.length === 1) {
      const quasi = tpl.quasis[0];
      return quasi ? (quasi.value.cooked ?? quasi.value.raw) : null;
    }
  }
  return null;
}

function staticMemberName(member: acorn.MemberExpression): string | null {
  if (!member.computed) {
    return member.property.type === "Identifier" ? member.property.name : null;
  }
  return staticStringValue(member.property);
}

function isGlobalObject(node: acorn.Node): boolean {
  const target = unwrapTarget(node);
  if (target.type === "Identifier") {
    return GLOBAL_OBJECT_NAMES.has((target as acorn.Identifier).name);
  }
  if (target.type === "MemberExpression") {
    const member = target as acorn.MemberExpression;
    const prop = staticMemberName(member);
    return prop !== null && GLOBAL_OBJECT_NAMES.has(prop) && isGlobalObject(member.object);
  }
  return false;
}

function isReferenceIdentifier(
  _node: acorn.Identifier,
  parent: acorn.Node | null,
  parentProp: string | null,
): boolean {
  if (!parent) return true;
  if (
    parent.type === "MemberExpression"
    && !(parent as acorn.MemberExpression).computed
    && parentProp === "property"
  ) {
    return false;
  }
  if (
    (parent.type === "Property"
      || parent.type === "MethodDefinition"
      || parent.type === "PropertyDefinition")
    && !(parent as { computed?: boolean }).computed
    && parentProp === "key"
  ) {
    return false;
  }
  if (
    (parent.type === "LabeledStatement"
      || parent.type === "BreakStatement"
      || parent.type === "ContinueStatement")
    && parentProp === "label"
  ) {
    return false;
  }
  if (parent.type === "ImportSpecifier" && parentProp === "imported") {
    return false;
  }
  if (parent.type === "ExportSpecifier" && parentProp === "exported") {
    return false;
  }
  if (parent.type === "MetaProperty") {
    return false;
  }
  return true;
}

function isReflectObject(node: acorn.Node): boolean {
  const target = unwrapTarget(node);
  if (target.type === "Identifier") {
    return (target as acorn.Identifier).name === "Reflect";
  }
  if (target.type === "MemberExpression") {
    const member = target as acorn.MemberExpression;
    return isGlobalObject(member.object) && staticMemberName(member) === "Reflect";
  }
  return false;
}

function isReflectMethod(callee: acorn.Node, method: string): boolean {
  if (callee.type !== "MemberExpression") return false;
  const member = callee as acorn.MemberExpression;
  return isReflectObject(member.object) && staticMemberName(member) === method;
}

function isRequireCallee(callee: acorn.Node): boolean {
  if (callee.type === "Identifier") {
    const name = (callee as acorn.Identifier).name;
    return name === "require" || name === "__require";
  }
  if (callee.type === "MemberExpression") {
    const member = callee as acorn.MemberExpression;
    if (staticMemberName(member) !== "require") return false;
    const obj = unwrapTarget(member.object);
    if (obj.type === "MetaProperty") {
      const meta = obj as acorn.MetaProperty;
      return meta.meta.name === "import" && meta.property.name === "meta";
    }
    return isGlobalObject(obj);
  }
  return false;
}

function isStringOrTemplateCodeArgument(arg: acorn.Node | undefined): boolean {
  if (!arg || arg.type === "SpreadElement") return false;
  const target = unwrapTarget(arg);
  if (target.type === "Literal") {
    return typeof (target as acorn.Literal).value === "string";
  }
  return target.type === "TemplateLiteral";
}

function hasRemovedDenoApiInRawSource(rawSource: string): boolean {
  let jsSource = rawSource;
  try {
    jsSource = new Bun.Transpiler({ loader: "tsx" }).transformSync(rawSource);
  } catch {
    return /\bDeno\s*\.\s*(?:serve|env|readTextFile|writeTextFile|openKv|connect)\b/u.test(rawSource);
  }
  try {
    const ast = acorn.parse(jsSource, { ecmaVersion: "latest", sourceType: "module" });
    let found = false;
    walkAst(ast, (node) => {
      if (found || node.type !== "MemberExpression") return;
      const member = node as acorn.MemberExpression;
      const prop = staticMemberName(member);
      if (!prop || !REMOVED_DENO_APIS.has(prop)) return;
      const obj = unwrapTarget(member.object);
      if (
        (obj.type === "Identifier" && (obj as acorn.Identifier).name === "Deno")
        || (obj.type === "MemberExpression"
          && isGlobalObject((obj as acorn.MemberExpression).object)
          && staticMemberName(obj as acorn.MemberExpression) === "Deno")
      ) {
        found = true;
      }
    });
    return found;
  } catch {
    return /\bDeno\s*\.\s*(?:serve|env|readTextFile|writeTextFile|openKv|connect)\b/u.test(jsSource);
  }
}

export async function assertZeroEvalBundledFunction(code: string): Promise<void> {
  await initEsModuleLexer();
  const [imports] = parseEsModule(code);
  for (const imported of imports) {
    if (imported.type === "dynamic") {
      throw new Error("Function bundle contains a dynamic import(...) unsupported under zero-eval policy");
    }
    if (typeof imported.specifier === "string" && isForbiddenVmOrAddonSpecifier(imported.specifier)) {
      throw new Error("Function bundle contains vm or native addon loading forbidden under zero-eval policy");
    }
  }

  const ast = acorn.parse(code, { ecmaVersion: "latest", sourceType: "module" });
  const functionAliases = new Set<string>();

  walkAst(ast, (node) => {
    if (node.type === "VariableDeclarator") {
      const decl = node as acorn.VariableDeclarator;
      if (decl.id.type === "Identifier" && decl.init) {
        const initTarget = unwrapTarget(decl.init);
        if (initTarget.type === "Identifier" && (initTarget as acorn.Identifier).name === "Function") {
          functionAliases.add(decl.id.name);
        }
      }
    } else if (node.type === "AssignmentExpression") {
      const assign = node as acorn.AssignmentExpression;
      if (assign.left.type === "Identifier") {
        const rightTarget = unwrapTarget(assign.right);
        if (rightTarget.type === "Identifier" && (rightTarget as acorn.Identifier).name === "Function") {
          functionAliases.add(assign.left.name);
        }
      }
    }
  });

  const isFunctionConstructorNode = (candidate: acorn.Node | undefined): boolean => {
    if (!candidate || candidate.type === "SpreadElement") return false;
    const target = unwrapTarget(candidate);
    if (target.type === "Identifier") {
      const name = (target as acorn.Identifier).name;
      return (
        name === "Function"
        || functionAliases.has(name)
        || FORBIDDEN_FUNCTION_CONSTRUCTOR_NAMES.has(name)
      );
    }
    if (target.type === "MemberExpression") {
      const member = target as acorn.MemberExpression;
      const prop = staticMemberName(member);
      if (isGlobalObject(member.object) && prop !== null) {
        return prop === "Function" || FORBIDDEN_FUNCTION_CONSTRUCTOR_NAMES.has(prop);
      }
    }
    return false;
  };

  walkAst(ast, (node, parent, parentProp) => {
    if (node.type === "ImportExpression") {
      throw new Error("Function bundle contains a dynamic import(...) unsupported under zero-eval policy");
    }

    if (
      node.type === "ImportDeclaration"
      || node.type === "ExportNamedDeclaration"
      || node.type === "ExportAllDeclaration"
    ) {
      const source = (node as { source?: acorn.Literal | null }).source;
      if (source && typeof source.value === "string" && isForbiddenVmOrAddonSpecifier(source.value)) {
        throw new Error("Function bundle contains vm or native addon loading forbidden under zero-eval policy");
      }
    }

    if (node.type === "Identifier") {
      const ident = node as acorn.Identifier;
      if (ident.name === "ElysiaAdapter") {
        throw new Error("Function bundle retains runtime ElysiaAdapter code forbidden under zero-eval policy");
      }
      if (isReferenceIdentifier(ident, parent, parentProp)) {
        if (ident.name === "eval") {
          throw new Error("Function bundle contains direct or indirect eval(...) forbidden under zero-eval policy");
        }
        if (FORBIDDEN_FUNCTION_CONSTRUCTOR_NAMES.has(ident.name)) {
          throw new Error("Function bundle contains dynamic Function(...) code generation forbidden under zero-eval policy");
        }
      } else if (
        parent?.type === "VariableDeclarator"
        && parentProp === "id"
        && FORBIDDEN_FUNCTION_CONSTRUCTOR_NAMES.has(ident.name)
      ) {
        throw new Error("Function bundle contains dynamic Function(...) code generation forbidden under zero-eval policy");
      }
      return;
    }

    if (node.type === "MemberExpression") {
      const member = node as acorn.MemberExpression;
      const prop = staticMemberName(member);
      const obj = unwrapTarget(member.object);

      if (isGlobalObject(obj)) {
        if (prop === "eval") {
          throw new Error("Function bundle contains direct or indirect eval(...) forbidden under zero-eval policy");
        }
        if (prop === "Function" || (prop !== null && FORBIDDEN_FUNCTION_CONSTRUCTOR_NAMES.has(prop))) {
          throw new Error("Function bundle contains dynamic Function(...) code generation forbidden under zero-eval policy");
        }
      }

      if (prop === "constructor") {
        if (obj.type === "FunctionExpression" || obj.type === "ArrowFunctionExpression") {
          throw new Error("Function bundle contains dynamic Function(...) code generation forbidden under zero-eval policy");
        }
        if (obj.type === "MemberExpression") {
          const innerMember = obj as acorn.MemberExpression;
          if (staticMemberName(innerMember) === "prototype" && isFunctionConstructorNode(innerMember.object)) {
            throw new Error("Function bundle contains dynamic Function(...) code generation forbidden under zero-eval policy");
          }
        }
      }
      return;
    }

    if (node.type === "NewExpression" || node.type === "CallExpression") {
      const callOrNew = node as acorn.CallExpression | acorn.NewExpression;
      const callee = unwrapTarget(callOrNew.callee);

      if (isFunctionConstructorNode(callee)) {
        throw new Error("Function bundle contains dynamic Function(...) code generation forbidden under zero-eval policy");
      }

      if (isReflectMethod(callee, "construct") || isReflectMethod(callee, "apply")) {
        if (isFunctionConstructorNode(callOrNew.arguments[0])) {
          throw new Error("Function bundle contains dynamic Function(...) code generation forbidden under zero-eval policy");
        }
      }

      if (node.type === "CallExpression") {
        const isTimerCall =
          (callee.type === "Identifier"
            && ((callee as acorn.Identifier).name === "setTimeout"
              || (callee as acorn.Identifier).name === "setInterval"))
          || (callee.type === "MemberExpression"
            && isGlobalObject((callee as acorn.MemberExpression).object)
            && (staticMemberName(callee as acorn.MemberExpression) === "setTimeout"
              || staticMemberName(callee as acorn.MemberExpression) === "setInterval"));

        if (isTimerCall && isStringOrTemplateCodeArgument(callOrNew.arguments[0])) {
          throw new Error("Function bundle contains direct or indirect eval(...) forbidden under zero-eval policy");
        }

        if (isRequireCallee(callee)) {
          const arg0 = callOrNew.arguments[0];
          const spec = arg0 && arg0.type !== "SpreadElement" ? staticStringValue(arg0) : null;
          if (spec !== null && isForbiddenVmOrAddonSpecifier(spec)) {
            throw new Error("Function bundle contains vm or native addon loading forbidden under zero-eval policy");
          }
        }

        const isDlopenCall =
          (callee.type === "Identifier" && (callee as acorn.Identifier).name === "dlopen")
          || (callee.type === "MemberExpression"
            && staticMemberName(callee as acorn.MemberExpression) === "dlopen");

        if (isDlopenCall) {
          throw new Error("Function bundle contains vm or native addon loading forbidden under zero-eval policy");
        }
      }
    }
  });
}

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
    if (token === "--verify-zero-eval") {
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
  if (hasRemovedDenoApiInRawSource(rawSource)) {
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
  await assertZeroEvalBundledFunction(code);
  const artifactPath = join(options.outdir, "index.js");
  writeFileSync(artifactPath, code, "utf8");
  const bytes = Buffer.byteLength(code, "utf8");
  const sha256 = createHash("sha256").update(code, "utf8").digest("hex");

  return {
    ok: true,
    artifactPath,
    sha256,
    sizeBytes: bytes,
    zeroEvalVerified: true,
  };
}

import type { Diagnostic } from "./types";

export interface ContractFieldRuleSpec {
  readonly path: string;
  readonly phase?: "precondition" | "postcondition";
  readonly required?: boolean;
  readonly notEmpty?: boolean;
  readonly trimmed?: boolean;
  readonly minLength?: number;
  readonly maxLength?: number;
  readonly min?: number;
  readonly max?: number;
  readonly exclusiveMin?: number;
  readonly exclusiveMax?: number;
  readonly integer?: boolean;
  readonly positive?: boolean;
  readonly nonNegative?: boolean;
  readonly email?: boolean;
  readonly uuid?: boolean;
  readonly url?: boolean;
  readonly phone?: boolean;
  readonly uniqueItems?: boolean;
  /** Compile-time validated regular expression source hoisted to module scope. */
  readonly pattern?: string;
  readonly oneOf?: readonly (string | number | boolean)[];
  /** Cross-field relational assertions evaluated on the root input/output object. */
  readonly lessThanField?: string;
  readonly lessThanOrEqualField?: string;
  readonly greaterThanField?: string;
  readonly greaterThanOrEqualField?: string;
  readonly equalsField?: string;
  readonly notEqualsField?: string;
  readonly message?: string;
}

export interface ContractValidatorSpec {
  readonly name: string;
  readonly fields: readonly ContractFieldRuleSpec[];
  readonly knownPaths?: readonly string[];
}

export interface CompiledContractValidatorArtifact {
  readonly name: string;
  readonly validatorExportName: string;
  readonly aspectExportName: string;
  readonly code: string;
  readonly fields: readonly ContractFieldRuleSpec[];
  readonly diagnostics: Diagnostic[];
}

export const CONTRACT_CODEGEN_DIAGNOSTIC_CODES = {
  "contract-unknown-field": {
    errorCode: "SC6014",
    docsUrl: "https://supacloud.dev/errors/SC6014",
  },
  "contract-invalid-rule": {
    errorCode: "SC6015",
    docsUrl: "https://supacloud.dev/errors/SC6015",
  },
} as const;

const IDENT_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const PATH_RE = /^[A-Za-z_][A-Za-z0-9_]*(\[\])?(\.[A-Za-z_][A-Za-z0-9_]*(\[\])?)*$/;

const CROSS_FIELD_KEYS = [
  ["lessThanField", "<", "must be <"],
  ["lessThanOrEqualField", "<=", "must be <="],
  ["greaterThanField", ">", "must be >"],
  ["greaterThanOrEqualField", ">=", "must be >="],
  ["equalsField", "===", "must equal"],
  ["notEqualsField", "!==", "must not equal"],
] as const;

interface ContractTrieNode {
  isArray?: boolean;
  rules: ContractFieldRuleSpec[];
  children: Map<string, ContractTrieNode>;
}

function createContractTrieNode(): ContractTrieNode {
  return { rules: [], children: new Map() };
}

function buildContractTrie(rules: readonly ContractFieldRuleSpec[]): ContractTrieNode {
  const root = createContractTrieNode();
  for (const rule of rules) {
    const segments = rule.path.split(".");
    let cursor = root;
    for (let i = 0; i < segments.length; i += 1) {
      const raw = segments[i]!;
      const isArray = raw.endsWith("[]");
      const key = isArray ? raw.slice(0, -2) : raw;
      let child = cursor.children.get(key);
      if (!child) {
        child = createContractTrieNode();
        cursor.children.set(key, child);
      }
      if (isArray) child.isArray = true;
      cursor = child;
      if (i === segments.length - 1) {
        cursor.rules.push(rule);
      }
    }
  }
  return root;
}

function hasInvalidRuleBounds(rule: ContractFieldRuleSpec): string | undefined {
  if (rule.minLength !== undefined && (!Number.isInteger(rule.minLength) || rule.minLength < 0)) {
    return "minLength must be a non-negative integer";
  }
  if (rule.maxLength !== undefined && (!Number.isInteger(rule.maxLength) || rule.maxLength < 0)) {
    return "maxLength must be a non-negative integer";
  }
  if (rule.minLength !== undefined && rule.maxLength !== undefined && rule.minLength > rule.maxLength) {
    return "minLength cannot exceed maxLength";
  }
  if (rule.min !== undefined && !Number.isFinite(rule.min)) {
    return "min must be a finite number";
  }
  if (rule.max !== undefined && !Number.isFinite(rule.max)) {
    return "max must be a finite number";
  }
  if (rule.exclusiveMin !== undefined && !Number.isFinite(rule.exclusiveMin)) {
    return "exclusiveMin must be a finite number";
  }
  if (rule.exclusiveMax !== undefined && !Number.isFinite(rule.exclusiveMax)) {
    return "exclusiveMax must be a finite number";
  }
  if (rule.min !== undefined && rule.max !== undefined && rule.min > rule.max) {
    return "min cannot exceed max";
  }
  if (rule.exclusiveMin !== undefined && rule.exclusiveMax !== undefined && rule.exclusiveMin >= rule.exclusiveMax) {
    return "exclusiveMin must be < exclusiveMax";
  }
  if (rule.min !== undefined && rule.exclusiveMax !== undefined && rule.min >= rule.exclusiveMax) {
    return "min must be < exclusiveMax";
  }
  if (rule.exclusiveMin !== undefined && rule.max !== undefined && rule.exclusiveMin >= rule.max) {
    return "exclusiveMin must be < max";
  }
  if (rule.pattern !== undefined) {
    try {
      new RegExp(rule.pattern);
    } catch (err) {
      return `invalid regular expression pattern (${err instanceof Error ? err.message : String(err)})`;
    }
  }
  if (rule.oneOf !== undefined && rule.oneOf.length === 0) {
    return "oneOf must contain at least one literal value";
  }
  return undefined;
}

function renderPathLookup(rootVar: string, path: string): string {
  const segments = path.split(".");
  let expr = rootVar;
  for (let i = 0; i < segments.length; i += 1) {
    const key = JSON.stringify(segments[i]!);
    expr = `(${expr} !== null && typeof ${expr} === "object" && !Array.isArray(${expr}) && Object.prototype.hasOwnProperty.call(${expr}, ${key}) ? (${expr} as Record<string, unknown>)[${key}] : undefined)`;
  }
  return expr;
}

function renderValueChecks(
  valExpr: string,
  pathExpr: string,
  rule: ContractFieldRuleSpec,
  indent: string,
  hoistedPatterns: string[],
  patternMap: Map<string, string>,
  rootSrcVar: string,
): string[] {
  const lines: string[] = [];
  const pushViolation = (reason: string): string => {
    const msgExpr = rule.message !== undefined
      ? JSON.stringify(rule.message)
      : `${JSON.stringify("Contract failed at ")} + ${pathExpr} + ${JSON.stringify(`: ${reason}`)}`;
    return `violations.push({ path: ${pathExpr}, message: ${msgExpr} });`;
  };

  if (rule.required) {
    lines.push(`${indent}if (${valExpr} === undefined || ${valExpr} === null) {`);
    lines.push(`${indent}  ${pushViolation("value is required")}`);
    lines.push(`${indent}}`);
  }
  lines.push(`${indent}if (${valExpr} !== undefined && ${valExpr} !== null) {`);
  if (rule.notEmpty) {
    lines.push(`${indent}  if ((typeof ${valExpr} === "string" && ${valExpr}.trim().length === 0) || (Array.isArray(${valExpr}) && ${valExpr}.length === 0)) {`);
    lines.push(`${indent}    ${pushViolation("value must not be empty")}`);
    lines.push(`${indent}  }`);
  }
  if (rule.trimmed) {
    lines.push(`${indent}  if (typeof ${valExpr} === "string" && ${valExpr} !== ${valExpr}.trim()) {`);
    lines.push(`${indent}    ${pushViolation("string must be trimmed")}`);
    lines.push(`${indent}  }`);
  }
  if (rule.minLength !== undefined) {
    lines.push(`${indent}  if ((typeof ${valExpr} === "string" || Array.isArray(${valExpr})) && ${valExpr}.length < ${rule.minLength}) {`);
    lines.push(`${indent}    ${pushViolation(`length must be >= ${rule.minLength}`)}`);
    lines.push(`${indent}  }`);
  }
  if (rule.maxLength !== undefined) {
    lines.push(`${indent}  if ((typeof ${valExpr} === "string" || Array.isArray(${valExpr})) && ${valExpr}.length > ${rule.maxLength}) {`);
    lines.push(`${indent}    ${pushViolation(`length must be <= ${rule.maxLength}`)}`);
    lines.push(`${indent}  }`);
  }
  if (rule.integer) {
    lines.push(`${indent}  if (typeof ${valExpr} !== "number" || !Number.isInteger(${valExpr})) {`);
    lines.push(`${indent}    ${pushViolation("must be an integer")}`);
    lines.push(`${indent}  }`);
  }
  if (rule.min !== undefined) {
    lines.push(`${indent}  if (typeof ${valExpr} !== "number" || !Number.isFinite(${valExpr}) || ${valExpr} < ${rule.min}) {`);
    lines.push(`${indent}    ${pushViolation(`must be a finite number >= ${rule.min}`)}`);
    lines.push(`${indent}  }`);
  }
  if (rule.max !== undefined) {
    lines.push(`${indent}  if (typeof ${valExpr} !== "number" || !Number.isFinite(${valExpr}) || ${valExpr} > ${rule.max}) {`);
    lines.push(`${indent}    ${pushViolation(`must be a finite number <= ${rule.max}`)}`);
    lines.push(`${indent}  }`);
  }
  if (rule.exclusiveMin !== undefined) {
    lines.push(`${indent}  if (typeof ${valExpr} !== "number" || !Number.isFinite(${valExpr}) || ${valExpr} <= ${rule.exclusiveMin}) {`);
    lines.push(`${indent}    ${pushViolation(`must be a finite number > ${rule.exclusiveMin}`)}`);
    lines.push(`${indent}  }`);
  }
  if (rule.exclusiveMax !== undefined) {
    lines.push(`${indent}  if (typeof ${valExpr} !== "number" || !Number.isFinite(${valExpr}) || ${valExpr} >= ${rule.exclusiveMax}) {`);
    lines.push(`${indent}    ${pushViolation(`must be a finite number < ${rule.exclusiveMax}`)}`);
    lines.push(`${indent}  }`);
  }
  if (rule.positive) {
    lines.push(`${indent}  if (typeof ${valExpr} !== "number" || !Number.isFinite(${valExpr}) || ${valExpr} <= 0) {`);
    lines.push(`${indent}    ${pushViolation("must be > 0")}`);
    lines.push(`${indent}  }`);
  }
  if (rule.nonNegative) {
    lines.push(`${indent}  if (typeof ${valExpr} !== "number" || !Number.isFinite(${valExpr}) || ${valExpr} < 0) {`);
    lines.push(`${indent}    ${pushViolation("must be >= 0")}`);
    lines.push(`${indent}  }`);
  }
  if (rule.email) {
    lines.push(`${indent}  if (typeof ${valExpr} !== "string" || !__EMAIL_RE.test(${valExpr})) {`);
    lines.push(`${indent}    ${pushViolation("must be a valid email address")}`);
    lines.push(`${indent}  }`);
  }
  if (rule.uuid) {
    lines.push(`${indent}  if (typeof ${valExpr} !== "string" || !__UUID_RE.test(${valExpr})) {`);
    lines.push(`${indent}    ${pushViolation("must be a valid UUID")}`);
    lines.push(`${indent}  }`);
  }
  if (rule.url) {
    lines.push(`${indent}  if (typeof ${valExpr} !== "string" || !__URL_RE.test(${valExpr})) {`);
    lines.push(`${indent}    ${pushViolation("must be a valid http(s) URL")}`);
    lines.push(`${indent}  }`);
  }
  if (rule.phone) {
    lines.push(`${indent}  if (typeof ${valExpr} !== "string" || !__PHONE_RE.test(${valExpr})) {`);
    lines.push(`${indent}    ${pushViolation("must be a valid E.164 phone number")}`);
    lines.push(`${indent}  }`);
  }
  if (rule.uniqueItems) {
    lines.push(`${indent}  if (Array.isArray(${valExpr})) {`);
    lines.push(`${indent}    const __seen = new Set<string>();`);
    lines.push(`${indent}    for (let __u = 0; __u < ${valExpr}.length; __u += 1) {`);
    lines.push(`${indent}      const __uk = JSON.stringify(${valExpr}[__u]);`);
    lines.push(`${indent}      if (__seen.has(__uk)) { ${pushViolation("array items must be unique")} break; }`);
    lines.push(`${indent}      __seen.add(__uk);`);
    lines.push(`${indent}    }`);
    lines.push(`${indent}  }`);
  }
  if (rule.pattern !== undefined) {
    let reName = patternMap.get(rule.pattern);
    if (!reName) {
      reName = `__CRE_${patternMap.size + 1}`;
      patternMap.set(rule.pattern, reName);
      hoistedPatterns.push(`const ${reName} = new RegExp(${JSON.stringify(rule.pattern)});`);
    }
    lines.push(`${indent}  if (typeof ${valExpr} !== "string" || !${reName}.test(${valExpr})) {`);
    lines.push(`${indent}    ${pushViolation(`must match pattern ${rule.pattern}`)}`);
    lines.push(`${indent}  }`);
  }
  if (rule.oneOf !== undefined) {
    const cond = rule.oneOf.map((v) => `${valExpr} === ${JSON.stringify(v)}`).join(" || ");
    lines.push(`${indent}  if (!(${cond})) {`);
    lines.push(`${indent}    ${pushViolation(`must be one of ${rule.oneOf.map((v) => JSON.stringify(v)).join(", ")}`)}`);
    lines.push(`${indent}  }`);
  }
  for (const [key, op, desc] of CROSS_FIELD_KEYS) {
    const peerPath = rule[key];
    if (!peerPath || peerPath.includes("[]")) continue;
    const peerVar = `__peer_${key}`;
    const peerExpr = renderPathLookup(rootSrcVar, peerPath);
    lines.push(`${indent}  const ${peerVar} = ${peerExpr};`);
    if (op === "===" || op === "!==") {
      lines.push(`${indent}  if (${peerVar} !== undefined && !(${valExpr} ${op} ${peerVar})) {`);
      lines.push(`${indent}    ${pushViolation(`${desc} "${peerPath}"`)}`);
      lines.push(`${indent}  }`);
    } else {
      lines.push(`${indent}  if (${peerVar} !== undefined && (typeof ${valExpr} !== "number" || typeof ${peerVar} !== "number" || !(${valExpr} ${op} ${peerVar}))) {`);
      lines.push(`${indent}    ${pushViolation(`${desc} "${peerPath}"`)}`);
      lines.push(`${indent}  }`);
    }
  }
  lines.push(`${indent}}`);
  return lines;
}

function renderContractNode(
  node: ContractTrieNode,
  srcVar: string,
  pathPrefixExpr: string,
  indent: string,
  counter: { id: number },
  hoistedPatterns: string[],
  patternMap: Map<string, string>,
  rootSrcVar: string,
): string[] {
  const lines: string[] = [];
  for (const [key, child] of node.children) {
    const safeKey = JSON.stringify(key);
    const valVar = `__cv${++counter.id}`;
    const propPathExpr = pathPrefixExpr ? `${pathPrefixExpr} + "." + ${safeKey}` : safeKey;
    lines.push(`${indent}const ${valVar} = Object.prototype.hasOwnProperty.call(${srcVar}, ${safeKey}) ? ${srcVar}[${safeKey}] : undefined;`);

    if (child.isArray) {
      const itemVar = `__cit${++counter.id}`;
      const idxVar = `__cidx${++counter.id}`;
      lines.push(`${indent}if (Array.isArray(${valVar})) {`);
      lines.push(`${indent}  for (let ${idxVar} = 0; ${idxVar} < ${valVar}.length; ${idxVar} += 1) {`);
      lines.push(`${indent}    const ${itemVar} = ${valVar}[${idxVar}];`);
      const elemPathExpr = `${propPathExpr} + "[" + ${idxVar} + "]"`;
      if (child.children.size === 0) {
        for (const r of child.rules) {
          lines.push(...renderValueChecks(itemVar, elemPathExpr, r, `${indent}    `, hoistedPatterns, patternMap, rootSrcVar));
        }
      } else {
        const recVar = `__crec${++counter.id}`;
        lines.push(`${indent}    if (${itemVar} !== null && typeof ${itemVar} === "object" && !Array.isArray(${itemVar})) {`);
        lines.push(`${indent}      const ${recVar} = ${itemVar} as Record<string, unknown>;`);
        lines.push(...renderContractNode(child, recVar, elemPathExpr, `${indent}      `, counter, hoistedPatterns, patternMap, rootSrcVar));
        lines.push(`${indent}    }`);
      }
      lines.push(`${indent}  }`);
      lines.push(`${indent}} else {`);
      for (const r of child.rules) {
        if (r.required || r.notEmpty) {
          lines.push(`${indent}  violations.push({ path: ${propPathExpr}, message: ${JSON.stringify(r.message ?? `Contract failed at ${r.path}: expected array`)} });`);
        }
      }
      lines.push(`${indent}}`);
    } else {
      for (const r of child.rules) {
        lines.push(...renderValueChecks(valVar, propPathExpr, r, indent, hoistedPatterns, patternMap, rootSrcVar));
      }
      if (child.children.size > 0) {
        const nestedVar = `__cn${++counter.id}`;
        lines.push(`${indent}if (${valVar} !== null && typeof ${valVar} === "object" && !Array.isArray(${valVar})) {`);
        lines.push(`${indent}  const ${nestedVar} = ${valVar} as Record<string, unknown>;`);
        lines.push(...renderContractNode(child, nestedVar, propPathExpr, `${indent}  `, counter, hoistedPatterns, patternMap, rootSrcVar));
        lines.push(`${indent}}`);
      }
    }
  }
  return lines;
}

const CONTRACT_SHARED_HELPERS = `export interface CompiledContractViolation {
  readonly path: string;
  readonly message: string;
}

export class CompiledContractError extends Error {
  readonly code: "ASPECT_PRECONDITION_FAILED" | "ASPECT_POSTCONDITION_FAILED";
  readonly violations: readonly CompiledContractViolation[];
  constructor(
    code: "ASPECT_PRECONDITION_FAILED" | "ASPECT_POSTCONDITION_FAILED",
    violations: readonly CompiledContractViolation[],
  ) {
    super(code);
    this.name = "AspectExecutionError";
    this.code = code;
    this.violations = Object.freeze([...violations]);
  }
}

const __EMAIL_RE = /^[^\\s@]+@[^\\s@]+\\.[^\\s@]+$/;
const __UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const __URL_RE = /^https?:\\/\\/[^\\s/$.?#].[^\\s]*$/i;
const __PHONE_RE = /^\\+?[1-9]\\d{6,14}$/;
const __CONTRACT_STATIC_META = Object.freeze({ effectKind: "guard" as const, role: "custom" as const });
const __CONTRACT_META_SYMBOL = Symbol.for("supacloud.staticAspectMeta");`;

/**
 * Generates zero-reflection, zero-eval TypeScript precondition/postcondition
 * validators and static Aspects (Metalama.Patterns.Contracts alignment).
 */
export function compileContractValidator(spec: ContractValidatorSpec): CompiledContractValidatorArtifact {
  const safeName = spec.name.trim();
  if (!IDENT_RE.test(safeName)) {
    throw new TypeError(`compileContractValidator: invalid TypeScript identifier "${spec.name}"`);
  }
  const pascal = `${safeName.charAt(0).toUpperCase()}${safeName.slice(1)}`;
  const validatorExportName = `validate${pascal}Contract`;
  const aspectExportName = `create${pascal}ContractAspect`;
  const diagnostics: Diagnostic[] = [];
  const validRules: ContractFieldRuleSpec[] = [];
  const knownSet = spec.knownPaths ? new Set(spec.knownPaths) : null;

  for (const rule of spec.fields) {
    if (!PATH_RE.test(rule.path)) {
      diagnostics.push({
        severity: "error",
        code: "contract-invalid-rule",
        ...CONTRACT_CODEGEN_DIAGNOSTIC_CODES["contract-invalid-rule"],
        message: `Invalid contract field path syntax "${rule.path}". Use dot-separated identifiers with optional [] array segments.`,
      });
      continue;
    }
    const boundErr = hasInvalidRuleBounds(rule);
    if (boundErr) {
      diagnostics.push({
        severity: "error",
        code: "contract-invalid-rule",
        ...CONTRACT_CODEGEN_DIAGNOSTIC_CODES["contract-invalid-rule"],
        message: `Invalid contract rule on "${rule.path}": ${boundErr}.`,
      });
      continue;
    }
    if (knownSet && !knownSet.has(rule.path)) {
      diagnostics.push({
        severity: "error",
        code: "contract-unknown-field",
        ...CONTRACT_CODEGEN_DIAGNOSTIC_CODES["contract-unknown-field"],
        message: `Contract rule path "${rule.path}" does not exist in known contract schema paths.`,
      });
      continue;
    }
    let peerInvalid = false;
    for (const [key] of CROSS_FIELD_KEYS) {
      const peerPath = rule[key];
      if (!peerPath) continue;
      if (!PATH_RE.test(peerPath) || peerPath.includes("[]")) {
        diagnostics.push({
          severity: "error",
          code: "contract-invalid-rule",
          ...CONTRACT_CODEGEN_DIAGNOSTIC_CODES["contract-invalid-rule"],
          message: `Invalid cross-field target "${peerPath}" for ${key} on "${rule.path}".`,
        });
        peerInvalid = true;
        break;
      }
      if (peerPath === rule.path) {
        diagnostics.push({
          severity: "error",
          code: "contract-invalid-rule",
          ...CONTRACT_CODEGEN_DIAGNOSTIC_CODES["contract-invalid-rule"],
          message: `Cross-field rule ${key} on "${rule.path}" cannot compare a field against itself.`,
        });
        peerInvalid = true;
        break;
      }
      if (knownSet && !knownSet.has(peerPath)) {
        diagnostics.push({
          severity: "error",
          code: "contract-unknown-field",
          ...CONTRACT_CODEGEN_DIAGNOSTIC_CODES["contract-unknown-field"],
          message: `Cross-field rule ${key} target "${peerPath}" does not exist in known contract schema paths.`,
        });
        peerInvalid = true;
        break;
      }
    }
    if (peerInvalid) continue;
    validRules.push(rule);
  }

  const preRules = validRules.filter((r) => (r.phase ?? "precondition") === "precondition");
  const postRules = validRules.filter((r) => r.phase === "postcondition");
  const preTrie = buildContractTrie(preRules);
  const postTrie = buildContractTrie(postRules);
  const counter = { id: 0 };
  const hoistedPatterns: string[] = [];
  const patternMap = new Map<string, string>();

  const preBody = renderContractNode(preTrie, "src", "", "  ", counter, hoistedPatterns, patternMap, "src");
  const postBody = renderContractNode(postTrie, "src", "", "  ", counter, hoistedPatterns, patternMap, "src");
  const postFnName = postRules.length > 0 ? `validate${pascal}Postcondition` : undefined;

  const fnLines: string[] = [
    ...hoistedPatterns,
    ...(hoistedPatterns.length > 0 ? [""] : []),
    `export function ${validatorExportName}(input: unknown): readonly CompiledContractViolation[] {`,
    `  const violations: CompiledContractViolation[] = [];`,
    `  if (input === null || typeof input !== "object" || Array.isArray(input)) {`,
    ...(preRules.some((r) => r.required)
      ? [`    violations.push({ path: "", message: "Contract failed: expected object input" });`]
      : []),
    `    return violations;`,
    `  }`,
    `  const src = input as Record<string, unknown>;`,
    ...preBody,
    `  return violations;`,
    `}`,
  ];

  if (postFnName) {
    fnLines.push(
      ``,
      `export function ${postFnName}(output: unknown): readonly CompiledContractViolation[] {`,
      `  const violations: CompiledContractViolation[] = [];`,
      `  if (output === null || typeof output !== "object" || Array.isArray(output)) {`,
      ...(postRules.some((r) => r.required)
        ? [`    violations.push({ path: "", message: "Contract failed: expected object output" });`]
        : []),
      `    return violations;`,
      `  }`,
      `  const src = output as Record<string, unknown>;`,
      ...postBody,
      `  return violations;`,
      `}`,
    );
  }

  fnLines.push(
    ``,
    `export function ${aspectExportName}(): (context: { readonly input: unknown }, next: () => unknown | Promise<unknown>) => Promise<unknown> {`,
    `  const aspect = async (context: { readonly input: unknown }, next: () => unknown | Promise<unknown>): Promise<unknown> => {`,
    `    const preViolations = ${validatorExportName}(context.input);`,
    `    if (preViolations.length > 0) {`,
    `      throw new CompiledContractError("ASPECT_PRECONDITION_FAILED", preViolations);`,
    `    }`,
    `    const result = await next();`,
    ...(postFnName
      ? [
          `    const postViolations = ${postFnName}(result);`,
          `    if (postViolations.length > 0) {`,
          `      throw new CompiledContractError("ASPECT_POSTCONDITION_FAILED", postViolations);`,
          `    }`,
        ]
      : []),
    `    return result;`,
    `  };`,
    `  Object.defineProperty(aspect, __CONTRACT_META_SYMBOL, {`,
    `    value: __CONTRACT_STATIC_META,`,
    `    enumerable: false,`,
    `    configurable: false,`,
    `    writable: false,`,
    `  });`,
    `  return aspect;`,
    `}`,
  );

  const header = "// Generated by @supacloud/compiler — zero-reflection compile-time contract validator.\n";
  return {
    name: safeName,
    validatorExportName,
    aspectExportName,
    code: `${header}${CONTRACT_SHARED_HELPERS}\n\n${fnLines.join("\n")}\n`,
    fields: validRules,
    diagnostics,
  };
}

/**
 * Compiles multiple declarative contract validator specs into a single
 * zero-reflection `contracts.ts` module without duplicate helper declarations.
 */
export function renderContractsModule(
  specs: readonly ContractValidatorSpec[],
): { readonly code: string; readonly diagnostics: Diagnostic[] } {
  const diagnostics: Diagnostic[] = [];
  const hoisted: string[] = [];
  const blocks: string[] = [];
  let reSeq = 0;

  for (const spec of specs) {
    const artifact = compileContractValidator(spec);
    diagnostics.push(...artifact.diagnostics);
    const startIdx = artifact.code.indexOf(`export function ${artifact.validatorExportName}`);
    if (startIdx === -1) continue;
    const preamble = artifact.code.slice(0, startIdx);
    let body = artifact.code.slice(startIdx).trimEnd();
    const reLines = preamble.match(/^const __CRE_\d+ = new RegExp\(.*\);$/gm) ?? [];
    for (const line of reLines) {
      const m = /^const (__CRE_\d+) = (new RegExp\(.*\));$/.exec(line);
      if (!m) continue;
      reSeq += 1;
      const globalName = `__CRE_${reSeq}`;
      hoisted.push(`const ${globalName} = ${m[2]};`);
      body = body.replaceAll(m[1]!, globalName);
    }
    blocks.push(body);
  }

  const header = "// Generated by @supacloud/compiler — zero-reflection compile-time contract module.\n";
  const hoistedBlock = hoisted.length > 0 ? `${hoisted.join("\n")}\n\n` : "";
  return {
    code: `${header}${CONTRACT_SHARED_HELPERS}\n\n${hoistedBlock}${blocks.join("\n\n")}\n`,
    diagnostics,
  };
}

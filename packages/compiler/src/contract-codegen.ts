import {
  checkWhenConditionCompatibility,
  expandSchemaBoundInvariantSpecs,
  findGraphSchemaBySymbol,
} from "./cache-and-invariant-aot";
import { expandNonRecursiveJsonRefs, routeSchemaGraphKey } from "./route-schema-aot";
import { checkContractPatternReDoS } from "./static-regex-redos";
import type { ApplicationGraph, AspectRefNode, Diagnostic } from "./types";
import { joinRoutePaths } from "./util";

export type ContractFieldPrimitiveKind = "string" | "number" | "integer" | "boolean" | "array" | "object" | "unknown";

export interface ContractWhenConditionSpec {
  readonly field: string;
  readonly equals?: string | number | boolean | null;
  readonly notEquals?: string | number | boolean | null;
  readonly in?: readonly (string | number | boolean | null)[];
}

export interface ContractTargetBinding {
  readonly module?: string;
  readonly route?: string;
  readonly command?: string;
  readonly job?: string;
  /** Target TypeBox schema symbol (`[Invariant]` parity): auto-expands across matching routes, commands, and jobs. */
  readonly schema?: string;
}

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
  readonly multipleOf?: number;
  readonly integer?: boolean;
  readonly positive?: boolean;
  readonly nonNegative?: boolean;
  readonly email?: boolean;
  readonly uuid?: boolean;
  readonly url?: boolean;
  readonly phone?: boolean;
  readonly luhn?: boolean;
  readonly isoDateTime?: boolean;
  readonly uniqueItems?: boolean;
  readonly pattern?: string;
  readonly oneOf?: readonly (string | number | boolean)[];
  readonly notOneOf?: readonly (string | number | boolean)[];
  readonly lessThanField?: string;
  readonly lessThanOrEqualField?: string;
  readonly greaterThanField?: string;
  readonly greaterThanOrEqualField?: string;
  readonly equalsField?: string;
  readonly notEqualsField?: string;
  readonly when?: ContractWhenConditionSpec;
  readonly message?: string;
}

export interface ContractValidatorSpec {
  readonly name: string;
  readonly phase?: "precondition" | "postcondition";
  readonly fields: readonly ContractFieldRuleSpec[];
  readonly knownPaths?: readonly string[];
  /** Optional explicit primitive field types keyed by contract path (verified for SC6015 rule-type compatibility). */
  readonly knownFieldTypes?: Readonly<Record<string, ContractFieldPrimitiveKind>>;
  /** Optional compile-time binding to a Graph route, command, or job TypeBox schema (`SC6014` path existence & `SC6015` type compatibility). */
  readonly target?: ContractTargetBinding;
  /** When true (default whenever `target` is bound), automatically weaves `create<Pascal>ContractAspect()` into `generated/application.ts` without `src -> generated` circular imports. */
  readonly autoWeave?: boolean;
  /** Provenance discriminator distinguishing `supacloud.config.ts` contracts from colocated `@Get/@Post/@Command/@Job({ contracts })`. */
  readonly origin?: "config" | "inline";
  /** Optional source file path for colocated contract diagnostics. */
  readonly sourceFile?: string;
  /** Optional 1-indexed source line for colocated contract diagnostics. */
  readonly sourceLine?: number;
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
  if (rule.minLength !== undefined && (!Number.isInteger(rule.minLength) || rule.minLength < 0)) return "minLength must be a non-negative integer";
  if (rule.maxLength !== undefined && (!Number.isInteger(rule.maxLength) || rule.maxLength < 0)) return "maxLength must be a non-negative integer";
  if (rule.minLength !== undefined && rule.maxLength !== undefined && rule.minLength > rule.maxLength) return "minLength cannot exceed maxLength";
  if (rule.min !== undefined && !Number.isFinite(rule.min)) return "min must be a finite number";
  if (rule.max !== undefined && !Number.isFinite(rule.max)) return "max must be a finite number";
  if (rule.exclusiveMin !== undefined && !Number.isFinite(rule.exclusiveMin)) return "exclusiveMin must be a finite number";
  if (rule.exclusiveMax !== undefined && !Number.isFinite(rule.exclusiveMax)) return "exclusiveMax must be a finite number";
  if (rule.multipleOf !== undefined && (!Number.isFinite(rule.multipleOf) || rule.multipleOf <= 0)) return "multipleOf must be a finite number > 0";
  if (rule.min !== undefined && rule.max !== undefined && rule.min > rule.max) return "min cannot exceed max";
  if (rule.exclusiveMin !== undefined && rule.exclusiveMax !== undefined && rule.exclusiveMin >= rule.exclusiveMax) return "exclusiveMin must be < exclusiveMax";
  if (rule.min !== undefined && rule.exclusiveMax !== undefined && rule.min >= rule.exclusiveMax) return "min must be < exclusiveMax";
  if (rule.exclusiveMin !== undefined && rule.max !== undefined && rule.exclusiveMin >= rule.max) return "exclusiveMin must be < max";
  if (rule.pattern !== undefined) {
    try {
      new RegExp(rule.pattern);
    } catch (err) {
      return `invalid regular expression pattern (${err instanceof Error ? err.message : String(err)})`;
    }
  }
  if (rule.oneOf !== undefined && rule.oneOf.length === 0) return "oneOf must contain at least one literal value";
  if (rule.notOneOf !== undefined && rule.notOneOf.length === 0) return "notOneOf must contain at least one literal value";
  if (rule.when !== undefined) {
    if (!rule.when.field || !PATH_RE.test(rule.when.field) || rule.when.field.includes("[]")) {
      return `when.field ${JSON.stringify(rule.when.field)} must be a valid non-array dot-separated path`;
    }
    if (rule.when.equals === undefined && rule.when.notEquals === undefined && (!rule.when.in || rule.when.in.length === 0)) {
      return "when must specify at least one of equals, notEquals, or non-empty in";
    }
  }
  return undefined;
}

function checkRuleTypeCompatibility(
  rule: ContractFieldRuleSpec,
  fieldKind: ContractFieldPrimitiveKind | undefined,
  lookupPeerKind?: (peerPath: string) => ContractFieldPrimitiveKind | undefined,
): string | undefined {
  if (fieldKind !== undefined && fieldKind !== "unknown") {
    const isNumericKind = fieldKind === "number" || fieldKind === "integer";
    if (
      (rule.min !== undefined
        || rule.max !== undefined
        || rule.exclusiveMin !== undefined
        || rule.exclusiveMax !== undefined
        || rule.multipleOf !== undefined
        || rule.integer === true
        || rule.positive === true
        || rule.nonNegative === true)
      && !isNumericKind
    ) {
      return `numeric constraint cannot be applied to field of type "${fieldKind}"`;
    }
    if (
      (rule.trimmed === true || rule.email === true || rule.uuid === true || rule.url === true || rule.phone === true || rule.luhn === true || rule.isoDateTime === true || rule.pattern !== undefined)
      && fieldKind !== "string"
    ) {
      return `string constraint cannot be applied to field of type "${fieldKind}"`;
    }
    if (
      (rule.minLength !== undefined || rule.maxLength !== undefined || rule.notEmpty === true)
      && fieldKind !== "string"
      && fieldKind !== "array"
    ) {
      return `length/notEmpty constraint requires "string" or "array" field, found "${fieldKind}"`;
    }
    if (rule.uniqueItems === true && fieldKind !== "array") {
      return `uniqueItems constraint requires "array" field, found "${fieldKind}"`;
    }
    if (rule.oneOf !== undefined) {
      const mismatch = rule.oneOf.some((lit) => {
        if (fieldKind === "string") return typeof lit !== "string";
        if (fieldKind === "boolean") return typeof lit !== "boolean";
        if (fieldKind === "number") return typeof lit !== "number";
        if (fieldKind === "integer") return typeof lit !== "number" || !Number.isInteger(lit);
        return true;
      });
      if (mismatch) {
        return `oneOf literal values are incompatible with field of type "${fieldKind}"`;
      }
    }
    if (rule.notOneOf !== undefined) {
      const mismatch = rule.notOneOf.some((lit) => {
        if (fieldKind === "string") return typeof lit !== "string";
        if (fieldKind === "boolean") return typeof lit !== "boolean";
        if (fieldKind === "number") return typeof lit !== "number";
        if (fieldKind === "integer") return typeof lit !== "number" || !Number.isInteger(lit);
        return true;
      });
      if (mismatch) {
        return `notOneOf literal values are incompatible with field of type "${fieldKind}"`;
      }
    }
  }
  if (lookupPeerKind) {
    for (const [key, op] of CROSS_FIELD_KEYS) {
      const peerPath = rule[key];
      if (!peerPath) continue;
      const peerKind = lookupPeerKind(peerPath);
      const isOrdering = op !== "===" && op !== "!==";
      if (isOrdering) {
        if (
          fieldKind !== undefined
          && fieldKind !== "unknown"
          && fieldKind !== "number"
          && fieldKind !== "integer"
          && fieldKind !== "string"
        ) {
          return `${key} relational ordering cannot be applied to field of type "${fieldKind}"`;
        }
        if (
          peerKind !== undefined
          && peerKind !== "unknown"
          && peerKind !== "number"
          && peerKind !== "integer"
          && peerKind !== "string"
        ) {
          return `${key} target "${peerPath}" has non-orderable type "${peerKind}"`;
        }
      }
      if (
        fieldKind !== undefined
        && fieldKind !== "unknown"
        && peerKind !== undefined
        && peerKind !== "unknown"
      ) {
        const normSelf = fieldKind === "integer" ? "number" : fieldKind;
        const normPeer = peerKind === "integer" ? "number" : peerKind;
        if (normSelf !== normPeer) {
          return `${key} cannot compare "${fieldKind}" field "${rule.path}" against "${peerKind}" field "${peerPath}"`;
        }
      }
    }
    const whenErr = checkWhenConditionCompatibility(rule, lookupPeerKind);
    if (whenErr) return whenErr;
  }
  return undefined;
}

function renderPathLookup(rootVar: string, path: string): string {
  const segList = path.split(".").map((s) => JSON.stringify(s)).join(", ");
  return `__readContractPath(${rootVar}, [${segList}])`;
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
  const baseIndent = indent;
  const lines: string[] = [];
  if (rule.when) {
    const wExpr = renderPathLookup(rootSrcVar, rule.when.field);
    const conds: string[] = [];
    if (rule.when.equals !== undefined) conds.push(`__whenVal === ${JSON.stringify(rule.when.equals)}`);
    if (rule.when.notEquals !== undefined) conds.push(`__whenVal !== ${JSON.stringify(rule.when.notEquals)}`);
    if (rule.when.in && rule.when.in.length > 0) conds.push(`(${rule.when.in.map((v) => `__whenVal === ${JSON.stringify(v)}`).join(" || ")})`);
    lines.push(`${baseIndent}{ const __whenVal = ${wExpr}; if (${conds.join(" && ")}) {`);
    indent = `${baseIndent}  `;
  }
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
  if (rule.multipleOf !== undefined) {
    lines.push(`${indent}  if (typeof ${valExpr} !== "number" || !Number.isFinite(${valExpr}) || Math.abs((${valExpr} / ${rule.multipleOf}) - Math.round(${valExpr} / ${rule.multipleOf})) > 1e-9) {`);
    lines.push(`${indent}    ${pushViolation(`must be a multiple of ${rule.multipleOf}`)}`);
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
    lines.push(`${indent}  if (typeof ${valExpr} !== "string" || !__PHONE_RE.test(${valExpr})) { ${pushViolation("must be a valid E.164 phone number")} }`);
  }
  if (rule.luhn) {
    lines.push(`${indent}  if (typeof ${valExpr} !== "string" || !__checkLuhn(${valExpr})) { ${pushViolation("must satisfy Luhn checksum")} }`);
  }
  if (rule.isoDateTime) {
    lines.push(`${indent}  if (typeof ${valExpr} !== "string" || !__ISO_DT_RE.test(${valExpr}) || Number.isNaN(Date.parse(${valExpr}))) { ${pushViolation("must be a valid ISO-8601 date-time")} }`);
  }
  if (rule.uniqueItems) {
    lines.push(`${indent}  if (Array.isArray(${valExpr})) {`);
    lines.push(`${indent}    const __seen = new Set<string>();`);
    lines.push(`${indent}    for (let __u: number = 0; __u < ${valExpr}.length; __u += 1) {`);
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
  if (rule.notOneOf !== undefined) {
    const cond = rule.notOneOf.map((v) => `${valExpr} === ${JSON.stringify(v)}`).join(" || ");
    lines.push(`${indent}  if (${cond}) {`);
    lines.push(`${indent}    ${pushViolation(`must not be one of ${rule.notOneOf.map((v) => JSON.stringify(v)).join(", ")}`)}`);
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
      lines.push(`${indent}  if (${peerVar} !== undefined && ${peerVar} !== null && !((typeof ${valExpr} === "number" && typeof ${peerVar} === "number" && ${valExpr} ${op} ${peerVar}) || (typeof ${valExpr} === "string" && typeof ${peerVar} === "string" && ${valExpr} ${op} ${peerVar}))) {`);
      lines.push(`${indent}    ${pushViolation(`${desc} "${peerPath}"`)}`);
      lines.push(`${indent}  }`);
    }
  }
  lines.push(`${indent}}`);
  if (rule.when) lines.push(`${baseIndent}} }`);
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
      lines.push(`${indent}  for (let ${idxVar}: number = 0; ${idxVar} < ${valVar}.length; ${idxVar} += 1) {`);
      lines.push(`${indent}    const ${itemVar} = ${valVar}[${idxVar}];`);
      const elemPathExpr = `${propPathExpr} + "[" + ${idxVar} + "]"`;
      if (child.children.size === 0) {
        for (const r of child.rules) {
          lines.push(...renderValueChecks(itemVar, elemPathExpr, r, `${indent}    `, hoistedPatterns, patternMap, rootSrcVar));
        }
      } else {
        const recVar = `__crec${++counter.id}`;
        lines.push(`${indent}    if (__isPlainContractRecord(${itemVar})) {`);
        lines.push(`${indent}      const ${recVar} = ${itemVar};`);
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
        lines.push(`${indent}if (__isPlainContractRecord(${valVar})) {`);
        lines.push(`${indent}  const ${nestedVar} = ${valVar};`);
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
const __ISO_DT_RE = /^\\d{4}-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\\d|3[01])T(?:[01]\\d|2[0-3]):[0-5]\\d:[0-5]\\d(?:\\.\\d{1,9})?(?:Z|[+-](?:[01]\\d|2[0-3]):[0-5]\\d)$/;
function __checkLuhn(raw: string): boolean {
  const cleaned = raw.replace(/[\\s-]+/g, "");
  if (cleaned.length < 12 || cleaned.length > 19 || !/^\\d+$/.test(cleaned)) return false;
  let sum: number = 0, alt: boolean = false;
  for (let i = cleaned.length - 1; i >= 0; i -= 1) {
    let d = cleaned.charCodeAt(i) - 48;
    if (alt) { d *= 2; if (d > 9) d -= 9; }
    sum += d; alt = !alt;
  }
  return sum > 0 && sum % 10 === 0;
}
const __CONTRACT_STATIC_META = Object.freeze({ effectKind: "guard" as const, role: "contract" as const });
const __CONTRACT_META_SYMBOL = Symbol.for("supacloud.staticAspectMeta");

function __isPlainContractRecord(value: unknown): value is Record<string, unknown> {
  return (
    value !== null
    && typeof value === "object"
    && !Array.isArray(value)
    && !(value instanceof Date)
    && (typeof Request === "undefined" || !(value instanceof Request))
  );
}

function __readContractPath(root: Record<string, unknown>, segments: readonly string[]): unknown {
  let cursor: unknown = root;
  for (let i: number = 0; i < segments.length; i += 1) {
    const key = segments[i];
    if (key === undefined || !__isPlainContractRecord(cursor) || !Object.prototype.hasOwnProperty.call(cursor, key)) {
      return undefined;
    }
    cursor = cursor[key];
  }
  return cursor;
}

function __unwrapContractInput(input: unknown): unknown {
  if (
    !__isPlainContractRecord(input)
    || !Object.prototype.hasOwnProperty.call(input, "body")
    || !Object.prototype.hasOwnProperty.call(input, "params")
    || !Object.prototype.hasOwnProperty.call(input, "query")
  ) {
    return input;
  }
  const params = input["params"];
  const query = input["query"];
  if (!__isPlainContractRecord(params) || !__isPlainContractRecord(query)) {
    return input;
  }
  const body = input["body"];
  const headers = input["headers"];
  const cookie = input["cookie"];
  return {
    ...params,
    ...query,
    ...(__isPlainContractRecord(body) ? body : {}),
    body,
    params,
    query,
    ...(headers !== undefined ? { headers } : {}),
    ...(cookie !== undefined ? { cookie } : {}),
  };
}`;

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
  const locFields = {
    ...(spec.sourceFile ? { file: spec.sourceFile } : {}),
    ...(spec.sourceLine !== undefined ? { line: spec.sourceLine } : {}),
  };
  const diagnostics: Diagnostic[] = [];
  const validRules: ContractFieldRuleSpec[] = [];
  const knownSet = spec.knownPaths ? new Set(spec.knownPaths) : null;

  for (const rawRule of spec.fields) {
    const rule: ContractFieldRuleSpec = spec.phase !== undefined && rawRule.phase === undefined
      ? { ...rawRule, phase: spec.phase }
      : rawRule;
    if (!PATH_RE.test(rule.path)) {
      diagnostics.push({
        severity: "error",
        code: "contract-invalid-rule",
        ...CONTRACT_CODEGEN_DIAGNOSTIC_CODES["contract-invalid-rule"],
        ...locFields,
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
        ...locFields,
        message: `Invalid contract rule on "${rule.path}": ${boundErr}.`,
      });
      continue;
    }
    const redosDiag = checkContractPatternReDoS(rule.pattern, rule.path, CONTRACT_CODEGEN_DIAGNOSTIC_CODES["contract-invalid-rule"].docsUrl.replace("SC6015", "SC6028"), locFields);
    if (redosDiag) { diagnostics.push(redosDiag); continue; }
    if (knownSet && !knownSet.has(rule.path)) {
      diagnostics.push({
        severity: "error",
        code: "contract-unknown-field",
        ...CONTRACT_CODEGEN_DIAGNOSTIC_CODES["contract-unknown-field"],
        ...locFields,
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
          ...locFields,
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
          ...locFields,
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
          ...locFields,
          message: `Cross-field rule ${key} target "${peerPath}" does not exist in known contract schema paths.`,
        });
        peerInvalid = true;
        break;
      }
    }
    if (peerInvalid) continue;
    if (rule.when && knownSet && !knownSet.has(rule.when.field)) {
      diagnostics.push({
        severity: "error",
        code: "contract-unknown-field",
        ...CONTRACT_CODEGEN_DIAGNOSTIC_CODES["contract-unknown-field"],
        ...locFields,
        message: `Conditional contract rule when.field "${rule.when.field}" does not exist in known contract schema paths.`,
      });
      continue;
    }
    if (spec.knownFieldTypes) {
      const typeErr = checkRuleTypeCompatibility(
        rule,
        spec.knownFieldTypes[rule.path],
        (peer) => spec.knownFieldTypes?.[peer],
      );
      if (typeErr) {
        diagnostics.push({
          severity: "error",
          code: "contract-invalid-rule",
          ...CONTRACT_CODEGEN_DIAGNOSTIC_CODES["contract-invalid-rule"],
          ...locFields,
          message: `Invalid contract rule on "${rule.path}": ${typeErr}.`,
        });
        continue;
      }
    }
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
    `  const normalized = __unwrapContractInput(input);`,
    `  const violations: CompiledContractViolation[] = [];`,
    `  if (!__isPlainContractRecord(normalized)) {`,
    ...(preRules.some((r) => r.required)
      ? [`    violations.push({ path: "", message: "Contract failed: expected object input" });`]
      : []),
    `    return violations;`,
    `  }`,
    `  const src = normalized;`,
    ...preBody,
    `  return violations;`,
    `}`,
  ];

  if (postFnName) {
    fnLines.push(
      ``,
      `export function ${postFnName}(output: unknown): readonly CompiledContractViolation[] {`,
      `  const violations: CompiledContractViolation[] = [];`,
      `  if (!__isPlainContractRecord(output)) {`,
      ...(postRules.some((r) => r.required)
        ? [`    violations.push({ path: "", message: "Contract failed: expected object output" });`]
        : []),
      `    return violations;`,
      `  }`,
      `  const src = output;`,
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

function isSchemaRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function unwrapNullableSchemaBranch(node: Record<string, unknown>): Record<string, unknown> {
  for (const unionKey of ["anyOf", "oneOf"] as const) {
    const branches = node[unionKey];
    if (!Array.isArray(branches)) continue;
    const nonNull = branches.filter(
      (b): b is Record<string, unknown> =>
        isSchemaRecord(b) && b["type"] !== "null" && !(Object.hasOwn(b, "const") && b["const"] === null),
    );
    if (nonNull.length === 1) {
      return unwrapNullableSchemaBranch(nonNull[0]!);
    }
  }
  return node;
}

function classifyJsonSchemaFieldKind(rawNode: Record<string, unknown>): ContractFieldPrimitiveKind {
  const node = unwrapNullableSchemaBranch(rawNode);
  const rawType = node["type"];
  if (
    rawType === "string"
    || rawType === "number"
    || rawType === "integer"
    || rawType === "boolean"
    || rawType === "array"
    || rawType === "object"
  ) {
    return rawType;
  }
  if (Array.isArray(rawType)) {
    const nonNull = rawType.filter((t): t is string => typeof t === "string" && t !== "null");
    if (nonNull.length === 1) {
      const single = nonNull[0]!;
      if (
        single === "string"
        || single === "number"
        || single === "integer"
        || single === "boolean"
        || single === "array"
        || single === "object"
      ) {
        return single;
      }
    }
  }
  if (Object.hasOwn(node, "const")) {
    const c = node["const"];
    if (typeof c === "string") return "string";
    if (typeof c === "number") return Number.isInteger(c) ? "integer" : "number";
    if (typeof c === "boolean") return "boolean";
  }
  if (Array.isArray(node["enum"]) && node["enum"].length > 0) {
    const kinds = new Set<string>();
    for (const item of node["enum"]) {
      if (item === null) continue;
      kinds.add(typeof item);
    }
    if (kinds.size === 1) {
      const only = [...kinds][0]!;
      if (only === "string" || only === "number" || only === "boolean") return only;
    }
  }
  for (const unionKey of ["anyOf", "oneOf"] as const) {
    const branches = node[unionKey];
    if (!Array.isArray(branches) || branches.length === 0) continue;
    const branchKinds = new Set<ContractFieldPrimitiveKind>();
    for (const b of branches) {
      if (!isSchemaRecord(b) || b["type"] === "null" || (Object.hasOwn(b, "const") && b["const"] === null)) {
        continue;
      }
      branchKinds.add(classifyJsonSchemaFieldKind(b));
    }
    if (branchKinds.size === 1) return [...branchKinds][0]!;
    if (branchKinds.size === 2 && branchKinds.has("integer") && branchKinds.has("number")) return "number";
  }
  if (isSchemaRecord(node["properties"])) return "object";
  if (isSchemaRecord(node["items"])) return "array";
  return "unknown";
}

interface ExtractedSchemaPathTable {
  readonly fieldTypes: Map<string, ContractFieldPrimitiveKind>;
  readonly openPrefixes: string[];
  hasClosedRoot: boolean;
}

function collectSchemaPathTypes(
  rawNode: Record<string, unknown>,
  prefix: string,
  out: ExtractedSchemaPathTable,
  depth = 0,
): void {
  if (depth > 16) return;
  const node = unwrapNullableSchemaBranch(rawNode);
  const kind = classifyJsonSchemaFieldKind(node);
  if (prefix) {
    const prev = out.fieldTypes.get(prefix);
    if (prev === undefined) {
      out.fieldTypes.set(prefix, kind);
    } else if (prev !== kind) {
      const merged = (prev === "integer" && kind === "number") || (prev === "number" && kind === "integer")
        ? "number"
        : "unknown";
      out.fieldTypes.set(prefix, merged);
    }
  }

  const props = isSchemaRecord(node["properties"]) ? node["properties"] : undefined;
  if (kind === "object" || props !== undefined) {
    const allowsAdditional =
      node["additionalProperties"] === true
      || isSchemaRecord(node["additionalProperties"])
      || isSchemaRecord(node["patternProperties"])
      || (props === undefined && node["additionalProperties"] !== false);
    if (allowsAdditional) {
      out.openPrefixes.push(prefix);
    } else if (!prefix) {
      out.hasClosedRoot = true;
    }
    if (props) {
      for (const [propKey, propSchema] of Object.entries(props)) {
        if (!isSchemaRecord(propSchema)) continue;
        const childPath = prefix ? `${prefix}.${propKey}` : propKey;
        collectSchemaPathTypes(propSchema, childPath, out, depth + 1);
      }
    }
  }

  if ((kind === "array" || isSchemaRecord(node["items"])) && isSchemaRecord(node["items"])) {
    const itemsNode = unwrapNullableSchemaBranch(node["items"]);
    const itemKind = classifyJsonSchemaFieldKind(itemsNode);
    const arrPrefix = `${prefix}[]`;
    if (prefix) {
      out.fieldTypes.set(arrPrefix, itemKind);
    }
    collectSchemaPathTypes(itemsNode, arrPrefix, out, depth + 1);
  }
}

function isCoveredByOpenPrefix(path: string, openPrefixes: readonly string[]): boolean {
  for (const open of openPrefixes) {
    if (open === "") return true;
    if (path === open || path.startsWith(`${open}.`)) return true;
  }
  return false;
}

/**
 * Verifies `ContractValidatorSpec.target` bindings against the static `ApplicationGraph`
 * TypeBox route/job schemas (`SC6014` unknown field paths & `SC6015` incompatible rule types
 * or unresolved `target.route` / `target.job`).
 */
export function validateContractsAgainstGraph(
  specs: readonly ContractValidatorSpec[] | undefined,
  graph: ApplicationGraph,
): Diagnostic[] {
  if (!specs || specs.length === 0) return [];
  const diagnostics: Diagnostic[] = [];

  const resolveExpandedSchema = (
    imports: Readonly<Record<string, string>> | undefined,
    symbol: string | undefined,
    opaque: boolean,
  ): Record<string, unknown> | undefined => {
    if (!symbol || opaque) return undefined;
    const key = routeSchemaGraphKey(imports?.[symbol], symbol);
    if (graph.routeSchemaSkips?.[key] === "opaque") return undefined;
    const raw = graph.routeSchemas?.[key];
    if (!raw) return undefined;
    const expanded = expandNonRecursiveJsonRefs(raw);
    return isSchemaRecord(expanded) ? expanded : raw;
  };

  for (const spec of specs) {
    const target = spec.target;
    if (!target || (!target.route && !target.command && !target.job && !target.schema)) continue;
    const boundCount = [target.route, target.command, target.job, target.schema].filter(Boolean).length;
    const diagLineField = spec.sourceLine !== undefined ? { line: spec.sourceLine } : {};
    if (boundCount > 1) {
      diagnostics.push({
        severity: "error",
        code: "contract-invalid-rule",
        ...CONTRACT_CODEGEN_DIAGNOSTIC_CODES["contract-invalid-rule"],
        file: spec.sourceFile ?? "supacloud.config.ts",
        ...diagLineField,
        message: `Contract validator "${spec.name}" must bind exactly one of target.route, target.command, target.job, or target.schema.`,
      });
      continue;
    }

    const candidateModules = target.module
      ? graph.modules.filter((m) => m.name === target.module || m.className === target.module)
      : graph.modules;

    const preTable: ExtractedSchemaPathTable = { fieldTypes: new Map(), openPrefixes: [], hasClosedRoot: false };
    const postTable: ExtractedSchemaPathTable = { fieldTypes: new Map(), openPrefixes: [], hasClosedRoot: false };
    let hasPreSchema = false;
    let hasPostSchema = false;
    let diagFile = spec.sourceFile ?? "supacloud.config.ts";

    if (target.route) {
      const needle = target.route.trim();
      let matchedRoute: {
        readonly ctrl: ApplicationGraph["modules"][number]["controllers"][number];
        readonly route: ApplicationGraph["modules"][number]["controllers"][number]["routes"][number];
        readonly opName: string;
      } | undefined;
      for (const mod of candidateModules) {
        for (const ctrl of mod.controllers) {
          for (const route of ctrl.routes) {
            const fullPath = joinRoutePaths(ctrl.path, route.path);
            const opName = `${route.method} ${fullPath}`;
            if (opName === needle || fullPath === needle) {
              matchedRoute = { ctrl, route, opName };
              break;
            }
          }
          if (matchedRoute) break;
        }
        if (matchedRoute) break;
      }
      if (!matchedRoute) {
        diagnostics.push({
          severity: "error",
          code: "contract-invalid-rule",
          ...CONTRACT_CODEGEN_DIAGNOSTIC_CODES["contract-invalid-rule"],
          file: "supacloud.config.ts",
          message: `Contract validator "${spec.name}" target.route "${needle}"${target.module ? ` in module "${target.module}"` : ""} does not match any route in the application graph.`,
        });
        continue;
      }
      const { ctrl, route } = matchedRoute;
      diagFile = ctrl.file ?? diagFile;

      const bodySchema = resolveExpandedSchema(ctrl.schemaImports, route.body, route.schemaKinds?.body === "opaque");
      const paramsSchema = resolveExpandedSchema(ctrl.schemaImports, route.params, route.schemaKinds?.params === "opaque");
      const querySchema = resolveExpandedSchema(ctrl.schemaImports, route.query, route.schemaKinds?.query === "opaque");
      const headersSchema = resolveExpandedSchema(ctrl.schemaImports, route.headers, route.schemaKinds?.headers === "opaque");
      const cookieSchema = resolveExpandedSchema(ctrl.schemaImports, route.cookie, route.schemaKinds?.cookie === "opaque");

      if (bodySchema) {
        hasPreSchema = true;
        collectSchemaPathTypes(bodySchema, "", preTable);
        collectSchemaPathTypes(bodySchema, "body", preTable);
      }
      if (paramsSchema) {
        hasPreSchema = true;
        collectSchemaPathTypes(paramsSchema, "params", preTable);
        if (!bodySchema) collectSchemaPathTypes(paramsSchema, "", preTable);
      }
      if (querySchema) {
        hasPreSchema = true;
        collectSchemaPathTypes(querySchema, "query", preTable);
        if (!bodySchema) collectSchemaPathTypes(querySchema, "", preTable);
      }
      if (headersSchema) {
        hasPreSchema = true;
        collectSchemaPathTypes(headersSchema, "headers", preTable);
      }
      if (cookieSchema) {
        hasPreSchema = true;
        collectSchemaPathTypes(cookieSchema, "cookie", preTable);
      }

      const respSymbols: string[] = [];
      if (route.responses) respSymbols.push(...Object.values(route.responses));
      if (route.ndjson) respSymbols.push(route.ndjson);
      if (typeof route.sse === "string") respSymbols.push(route.sse);
      else if (route.sse) respSymbols.push(...Object.values(route.sse));
      for (const sym of respSymbols) {
        const s = resolveExpandedSchema(ctrl.schemaImports, sym, route.schemaKinds?.response === "opaque");
        if (s) {
          hasPostSchema = true;
          collectSchemaPathTypes(s, "", postTable);
        }
      }
    } else if (target.command) {
      const needle = target.command.trim();
      let matchedMod: ApplicationGraph["modules"][number] | undefined;
      let matchedCmd: ApplicationGraph["modules"][number]["commands"][number] | undefined;
      for (const mod of candidateModules) {
        for (const cmd of mod.commands) {
          if (cmd.name === needle || cmd.className === needle) {
            matchedMod = mod;
            matchedCmd = cmd;
            break;
          }
        }
        if (matchedCmd) break;
      }
      if (!matchedCmd || !matchedMod) {
        diagnostics.push({
          severity: "error",
          code: "contract-invalid-rule",
          ...CONTRACT_CODEGEN_DIAGNOSTIC_CODES["contract-invalid-rule"],
          file: "supacloud.config.ts",
          message: `Contract validator "${spec.name}" target.command "${needle}"${target.module ? ` in module "${target.module}"` : ""} does not match any @Command in the application graph.`,
        });
        continue;
      }
      diagFile = matchedCmd.file ?? matchedMod.file;
      const cmdInSchema = resolveExpandedSchema(matchedCmd.schemaImports, matchedCmd.input, false);
      const cmdOutSchema = resolveExpandedSchema(matchedCmd.schemaImports, matchedCmd.output, false);
      if (cmdInSchema) {
        hasPreSchema = true;
        collectSchemaPathTypes(cmdInSchema, "", preTable);
      }
      if (cmdOutSchema) {
        hasPostSchema = true;
        collectSchemaPathTypes(cmdOutSchema, "", postTable);
      }
      if (!hasPreSchema || !hasPostSchema) {
        for (const ctrl of matchedMod.controllers) {
          for (const route of ctrl.routes) {
            if (route.command !== matchedCmd.name && route.command !== matchedCmd.className) continue;
            if (!hasPreSchema && route.body) {
              const bSchema = resolveExpandedSchema(ctrl.schemaImports, route.body, route.schemaKinds?.body === "opaque");
              if (bSchema) {
                hasPreSchema = true;
                collectSchemaPathTypes(bSchema, "", preTable);
              }
            }
            if (!hasPostSchema) {
              const rSymbols: string[] = [];
              if (route.responses) rSymbols.push(...Object.values(route.responses));
              for (const sym of rSymbols) {
                const s = resolveExpandedSchema(ctrl.schemaImports, sym, route.schemaKinds?.response === "opaque");
                if (s) {
                  hasPostSchema = true;
                  collectSchemaPathTypes(s, "", postTable);
                }
              }
            }
          }
        }
      }
    } else if (target.job) {
      const needle = target.job.trim();
      let matchedJob: NonNullable<ApplicationGraph["modules"][number]["jobs"]>[number] | undefined;
      let matchedModFile: string | undefined;
      for (const mod of candidateModules) {
        for (const job of mod.jobs ?? []) {
          if (job.name === needle || job.className === needle) {
            matchedJob = job;
            matchedModFile = job.file ?? mod.file;
            break;
          }
        }
        if (matchedJob) break;
      }
      if (!matchedJob) {
        diagnostics.push({
          severity: "error",
          code: "contract-invalid-rule",
          ...CONTRACT_CODEGEN_DIAGNOSTIC_CODES["contract-invalid-rule"],
          file: "supacloud.config.ts",
          message: `Contract validator "${spec.name}" target.job "${needle}"${target.module ? ` in module "${target.module}"` : ""} does not match any @Job in the application graph.`,
        });
        continue;
      }
      diagFile = matchedModFile ?? diagFile;
      const inSchema = resolveExpandedSchema(matchedJob.schemaImports, matchedJob.input, matchedJob.schemaKinds?.input === "opaque");
      const outSchema = resolveExpandedSchema(matchedJob.schemaImports, matchedJob.output, matchedJob.schemaKinds?.output === "opaque");
      if (inSchema) {
        hasPreSchema = true;
        collectSchemaPathTypes(inSchema, "", preTable);
      }
      if (outSchema) {
        hasPostSchema = true;
        collectSchemaPathTypes(outSchema, "", postTable);
      }
    } else if (target.schema) {
      const needle = target.schema.trim();
      const foundSchema = findGraphSchemaBySymbol(graph, needle);
      if (!foundSchema) {
        diagnostics.push({
          severity: "error",
          code: "contract-invalid-rule",
          ...CONTRACT_CODEGEN_DIAGNOSTIC_CODES["contract-invalid-rule"],
          file: diagFile,
          ...diagLineField,
          message: `Contract validator "${spec.name}" target.schema "${needle}" does not match any TypeBox schema referenced in the application graph.`,
        });
        continue;
      }
      hasPreSchema = true;
      hasPostSchema = true;
      collectSchemaPathTypes(foundSchema, "", preTable);
      collectSchemaPathTypes(foundSchema, "", postTable);
    }

    const targetDesc = target.route
      ? `route "${target.route}"`
      : target.command
        ? `command "${target.command}"`
        : target.job
          ? `job "${target.job}"`
          : `schema "${target.schema}"`;
    for (const rule of spec.fields) {
      if (!PATH_RE.test(rule.path)) continue;
      const phase = rule.phase ?? "precondition";
      const active = phase === "precondition" ? hasPreSchema : hasPostSchema;
      const table = phase === "precondition" ? preTable : postTable;
      if (!active) continue;

      const pathExists = table.fieldTypes.has(rule.path) || isCoveredByOpenPrefix(rule.path, table.openPrefixes);
      if (!pathExists) {
        diagnostics.push({
          severity: "error",
          code: "contract-unknown-field",
          ...CONTRACT_CODEGEN_DIAGNOSTIC_CODES["contract-unknown-field"],
          file: diagFile,
          ...diagLineField,
          message: `Contract "${spec.name}" (${phase}) path "${rule.path}" does not exist on ${targetDesc} schema.`,
          suggestion: `Available ${phase} schema paths: ${[...table.fieldTypes.keys()].slice(0, 12).join(", ") || "(none)"}.`,
        });
        continue;
      }

      let peerMissing = false;
      for (const [key] of CROSS_FIELD_KEYS) {
        const peerPath = rule[key];
        if (!peerPath || !PATH_RE.test(peerPath) || peerPath.includes("[]")) continue;
        const peerExists = table.fieldTypes.has(peerPath) || isCoveredByOpenPrefix(peerPath, table.openPrefixes);
        if (!peerExists) {
          diagnostics.push({
            severity: "error",
            code: "contract-unknown-field",
            ...CONTRACT_CODEGEN_DIAGNOSTIC_CODES["contract-unknown-field"],
            file: diagFile,
            ...diagLineField,
            message: `Contract "${spec.name}" (${phase}) cross-field ${key} target "${peerPath}" does not exist on ${targetDesc} schema.`,
          });
          peerMissing = true;
          break;
        }
      }
      if (peerMissing) continue;
      if (rule.when && PATH_RE.test(rule.when.field) && !rule.when.field.includes("[]")) {
        const whenExists = table.fieldTypes.has(rule.when.field) || isCoveredByOpenPrefix(rule.when.field, table.openPrefixes);
        if (!whenExists) {
          diagnostics.push({
            severity: "error",
            code: "contract-unknown-field",
            ...CONTRACT_CODEGEN_DIAGNOSTIC_CODES["contract-unknown-field"],
            file: diagFile,
            ...diagLineField,
            message: `Contract "${spec.name}" (${phase}) conditional when.field "${rule.when.field}" does not exist on ${targetDesc} schema.`,
          });
          continue;
        }
      }

      const typeErr = checkRuleTypeCompatibility(
        rule,
        table.fieldTypes.get(rule.path),
        (peer) => table.fieldTypes.get(peer),
      );
      if (typeErr) {
        diagnostics.push({
          severity: "error",
          code: "contract-invalid-rule",
          ...CONTRACT_CODEGEN_DIAGNOSTIC_CODES["contract-invalid-rule"],
          file: diagFile,
          ...diagLineField,
          message: `Contract "${spec.name}" (${phase}) rule on "${rule.path}" is incompatible with ${targetDesc} schema: ${typeErr}.`,
        });
      }
    }
  }

  return diagnostics;
}

function sanitizeContractIdentifierSegment(raw: string): string {
  const cleaned = raw
    .replace(/[^A-Za-z0-9_]+/g, "_")
    .replace(/_+/g, "_")
    .replace(/^_+|_+$/g, "");
  if (!cleaned) return "item";
  return /^[0-9]/.test(cleaned) ? `n_${cleaned}` : cleaned;
}

export function contractAspectExportName(specName: string): string {
  const safeName = specName.trim();
  if (!IDENT_RE.test(safeName)) {
    throw new TypeError(`contractAspectExportName: invalid TypeScript identifier "${specName}"`);
  }
  const pascal = `${safeName.charAt(0).toUpperCase()}${safeName.slice(1)}`;
  return `create${pascal}ContractAspect`;
}

/**
 * Merges project-configured `contracts` with colocated `@Get/@Post/@Command/@Job({ contracts })`
 * declarations from `ApplicationGraph` into deterministic `ContractValidatorSpec[]` entries
 * ready for `generated/contracts.ts` emission, schema verification (`SC6014`/`SC6015`),
 * and zero-import auto-weaving into `generated/application.ts`.
 */
export function collectEffectiveContractSpecs(
  graph: ApplicationGraph,
  configuredSpecs?: readonly ContractValidatorSpec[],
): ContractValidatorSpec[] {
  const out: ContractValidatorSpec[] = [...(configuredSpecs ?? [])];
  const existingInlineKeys = new Set<string>();
  for (const s of out) {
    if (s.origin !== "inline" || !s.target) continue;
    if (s.target.route) existingInlineKeys.add(`${s.target.module ?? ""}::route::${s.target.route}`);
    if (s.target.command) existingInlineKeys.add(`${s.target.module ?? ""}::command::${s.target.command}`);
    if (s.target.job) existingInlineKeys.add(`${s.target.module ?? ""}::job::${s.target.job}`);
  }
  const usedNames = new Set<string>(out.map((s) => s.name.trim()).filter(Boolean));
  const allocUniqueName = (base: string): string => {
    let candidate = base;
    let suffix = 2;
    while (usedNames.has(candidate)) {
      candidate = `${base}_${suffix}`;
      suffix += 1;
    }
    usedNames.add(candidate);
    return candidate;
  };

  for (const mod of graph.modules) {
    const modSeg = sanitizeContractIdentifierSegment(mod.name);
    for (const ctrl of mod.controllers) {
      const ctrlSeg = sanitizeContractIdentifierSegment(ctrl.className);
      for (const route of ctrl.routes) {
        if (!route.contracts || route.contracts.length === 0) continue;
        const opName = `${route.method} ${joinRoutePaths(ctrl.path, route.path)}`;
        const inlineKey = `${mod.name}::route::${opName}`;
        if (existingInlineKeys.has(inlineKey)) continue;
        existingInlineKeys.add(inlineKey);
        const name = allocUniqueName(
          `inline_${modSeg}_${ctrlSeg}_${sanitizeContractIdentifierSegment(route.handler)}`,
        );
        out.push({
          name,
          fields: route.contracts,
          target: { module: mod.name, route: opName },
          autoWeave: true,
          origin: "inline",
          sourceFile: ctrl.file,
        });
      }
    }
    for (const cmd of mod.commands) {
      if (!cmd.contracts || cmd.contracts.length === 0) continue;
      const inlineKey = `${mod.name}::command::${cmd.name}`;
      if (existingInlineKeys.has(inlineKey)) continue;
      existingInlineKeys.add(inlineKey);
      const name = allocUniqueName(
        `inline_${modSeg}_cmd_${sanitizeContractIdentifierSegment(cmd.className)}`,
      );
      out.push({
        name,
        fields: cmd.contracts,
        target: { module: mod.name, command: cmd.name },
        autoWeave: true,
        origin: "inline",
        sourceFile: cmd.file ?? mod.file,
        ...(cmd.line !== undefined ? { sourceLine: cmd.line } : {}),
      });
    }
    for (const job of mod.jobs ?? []) {
      if (!job.contracts || job.contracts.length === 0) continue;
      const inlineKey = `${mod.name}::job::${job.name}`;
      if (existingInlineKeys.has(inlineKey)) continue;
      existingInlineKeys.add(inlineKey);
      const name = allocUniqueName(
        `inline_${modSeg}_job_${sanitizeContractIdentifierSegment(job.className)}`,
      );
      out.push({
        name,
        fields: job.contracts,
        target: { module: mod.name, job: job.name },
        autoWeave: true,
        origin: "inline",
        sourceFile: job.file ?? mod.file,
        ...(job.line !== undefined ? { sourceLine: job.line } : {}),
      });
    }
  }

  return expandSchemaBoundInvariantSpecs(graph, out, allocUniqueName);
}

export interface ResolvedAutoWovenContracts {
  readonly byRoute: ReadonlyMap<string, readonly AspectRefNode[]>;
  readonly byCommand: ReadonlyMap<string, readonly AspectRefNode[]>;
  readonly byJob: ReadonlyMap<string, readonly AspectRefNode[]>;
  readonly allNames: ReadonlySet<string>;
}

/**
 * Resolves bound `ContractValidatorSpec` entries (`autoWeave !== false`) to static
 * `AspectRefNode` bindings (`importModule: "./contracts"`, `role: "contract"`, `effectKind: "guard"`)
 * keyed by target route, command, and job.
 */
export function resolveAutoWovenContractRefsForGraph(
  graph: ApplicationGraph,
  specs: readonly ContractValidatorSpec[] | undefined,
): ResolvedAutoWovenContracts {
  const byRoute = new Map<string, AspectRefNode[]>();
  const byCommand = new Map<string, AspectRefNode[]>();
  const byJob = new Map<string, AspectRefNode[]>();
  const allNames = new Set<string>();
  if (!specs || specs.length === 0) {
    return { byRoute, byCommand, byJob, allNames };
  }

  const appendRef = (map: Map<string, AspectRefNode[]>, key: string, ref: AspectRefNode): void => {
    const list = map.get(key) ?? [];
    if (!list.some((r) => r.name === ref.name)) {
      list.push(ref);
      map.set(key, list);
      allNames.add(ref.name);
    }
  };

  for (const spec of specs) {
    if (spec.autoWeave === false) continue;
    const target = spec.target;
    if (!target) continue;
    const boundCount = [target.route, target.command, target.job].filter(Boolean).length;
    if (boundCount !== 1) continue;
    const safeName = spec.name.trim();
    if (!IDENT_RE.test(safeName)) continue;

    const aspectName = contractAspectExportName(safeName);
    const policyId = spec.origin === "inline"
      ? `inline-contract:${safeName}`
      : `contract:${safeName}`;
    const ref: AspectRefNode = {
      name: aspectName,
      expression: `${aspectName}()`,
      importModule: "./contracts",
      factoryArgs: [],
      binding: "policy",
      declaredBy: "contracts",
      policyId,
      effectKind: "guard",
      role: "contract",
    };

    const candidateModules = target.module
      ? graph.modules.filter((m) => m.name === target.module || m.className === target.module)
      : graph.modules;

    if (target.route) {
      const needle = target.route.trim();
      let matched = false;
      for (const mod of candidateModules) {
        for (const ctrl of mod.controllers) {
          for (const route of ctrl.routes) {
            const fullPath = joinRoutePaths(ctrl.path, route.path);
            const opName = `${route.method} ${fullPath}`;
            if (opName === needle || fullPath === needle) {
              appendRef(byRoute, `${mod.name}::${ctrl.className}::${route.handler}`, ref);
              matched = true;
              break;
            }
          }
          if (matched) break;
        }
        if (matched) break;
      }
    } else if (target.command) {
      const needle = target.command.trim();
      let matched = false;
      for (const mod of candidateModules) {
        for (const cmd of mod.commands) {
          if (cmd.name === needle || cmd.className === needle) {
            appendRef(byCommand, `${mod.name}::${cmd.className}::${cmd.name}`, ref);
            matched = true;
            break;
          }
        }
        if (matched) break;
      }
    } else if (target.job) {
      const needle = target.job.trim();
      let matched = false;
      for (const mod of candidateModules) {
        for (const job of mod.jobs ?? []) {
          if (job.name === needle || job.className === needle) {
            appendRef(byJob, `${mod.name}::${job.className}::${job.name}`, ref);
            matched = true;
            break;
          }
        }
        if (matched) break;
      }
    }
  }

  return { byRoute, byCommand, byJob, allNames };
}

export interface ResolvedRouteContractProjection {
  readonly validatorNames: readonly string[];
  readonly preconditionRules: readonly ContractFieldRuleSpec[];
  readonly postconditionRules: readonly ContractFieldRuleSpec[];
  readonly paramConstraints: Readonly<Record<string, Record<string, unknown>>>;
  readonly paramRequired: ReadonlySet<string>;
  readonly queryConstraints: Readonly<Record<string, Record<string, unknown>>>;
  readonly queryRequired: ReadonlySet<string>;
  readonly headerConstraints: Readonly<Record<string, Record<string, unknown>>>;
  readonly headerRequired: ReadonlySet<string>;
  readonly cookieConstraints: Readonly<Record<string, Record<string, unknown>>>;
  readonly cookieRequired: ReadonlySet<string>;
  readonly bodyOverlaySchema?: Record<string, unknown>;
}

function isUnknownArray(value: unknown): value is readonly unknown[] {
  return Array.isArray(value);
}

function cloneJsonSchemaNode(raw: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(raw)) {
    if (isSchemaRecord(v)) {
      out[k] = cloneJsonSchemaNode(v);
    } else if (isUnknownArray(v)) {
      out[k] = v.map((item: unknown) => (isSchemaRecord(item) ? cloneJsonSchemaNode(item) : item));
    } else {
      out[k] = v;
    }
  }
  return out;
}

/**
 * Projects a single `ContractFieldRuleSpec` precondition onto a JSON Schema 2020-12 /
 * OpenAPI 3.1 property node without mutating the input object.
 */
export function applyContractRuleToJsonSchema(
  baseSchema: Readonly<Record<string, unknown>>,
  rule: ContractFieldRuleSpec,
): Record<string, unknown> {
  const out: Record<string, unknown> = cloneJsonSchemaNode({ ...baseSchema });
  const isArraySchema = out["type"] === "array" || isSchemaRecord(out["items"]);

  if (rule.integer === true && (out["type"] === undefined || out["type"] === "number")) {
    out["type"] = "integer";
  }
  if (rule.notEmpty === true) {
    if (isArraySchema) {
      const prev = typeof out["minItems"] === "number" ? out["minItems"] : 0;
      out["minItems"] = Math.max(prev, 1);
    } else {
      const prev = typeof out["minLength"] === "number" ? out["minLength"] : 0;
      out["minLength"] = Math.max(prev, 1);
    }
  }
  if (rule.minLength !== undefined) {
    if (isArraySchema) {
      const prev = typeof out["minItems"] === "number" ? out["minItems"] : 0;
      out["minItems"] = Math.max(prev, rule.minLength);
    } else {
      const prev = typeof out["minLength"] === "number" ? out["minLength"] : 0;
      out["minLength"] = Math.max(prev, rule.minLength);
    }
  }
  if (rule.maxLength !== undefined) {
    if (isArraySchema) {
      const prev = typeof out["maxItems"] === "number" ? out["maxItems"] : undefined;
      out["maxItems"] = prev !== undefined ? Math.min(prev, rule.maxLength) : rule.maxLength;
    } else {
      const prev = typeof out["maxLength"] === "number" ? out["maxLength"] : undefined;
      out["maxLength"] = prev !== undefined ? Math.min(prev, rule.maxLength) : rule.maxLength;
    }
  }
  if (rule.min !== undefined) {
    const prev = typeof out["minimum"] === "number" ? out["minimum"] : undefined;
    out["minimum"] = prev !== undefined ? Math.max(prev, rule.min) : rule.min;
  }
  if (rule.nonNegative === true) {
    const prev = typeof out["minimum"] === "number" ? out["minimum"] : undefined;
    out["minimum"] = prev !== undefined ? Math.max(prev, 0) : 0;
  }
  if (rule.max !== undefined) {
    const prev = typeof out["maximum"] === "number" ? out["maximum"] : undefined;
    out["maximum"] = prev !== undefined ? Math.min(prev, rule.max) : rule.max;
  }
  if (rule.positive === true) {
    const prev = typeof out["exclusiveMinimum"] === "number" ? out["exclusiveMinimum"] : undefined;
    out["exclusiveMinimum"] = prev !== undefined ? Math.max(prev, 0) : 0;
  }
  if (rule.exclusiveMin !== undefined) {
    const prev = typeof out["exclusiveMinimum"] === "number" ? out["exclusiveMinimum"] : undefined;
    out["exclusiveMinimum"] = prev !== undefined ? Math.max(prev, rule.exclusiveMin) : rule.exclusiveMin;
  }
  if (rule.exclusiveMax !== undefined) {
    const prev = typeof out["exclusiveMaximum"] === "number" ? out["exclusiveMaximum"] : undefined;
    out["exclusiveMaximum"] = prev !== undefined ? Math.min(prev, rule.exclusiveMax) : rule.exclusiveMax;
  }
  if (rule.multipleOf !== undefined) {
    out["multipleOf"] = rule.multipleOf;
  }
  if (rule.email === true) {
    out["format"] = "email";
  } else if (rule.uuid === true) {
    out["format"] = "uuid";
  } else if (rule.url === true) {
    out["format"] = "uri";
  } else if (rule.isoDateTime === true) {
    out["format"] = "date-time";
  }
  if (rule.uniqueItems === true) {
    out["uniqueItems"] = true;
  }
  if (rule.pattern !== undefined) {
    const existingPattern = typeof out["pattern"] === "string" ? out["pattern"] : undefined;
    if (existingPattern !== undefined && existingPattern !== rule.pattern) {
      const existingAllOf = isUnknownArray(out["allOf"]) ? [...out["allOf"]] : [];
      out["allOf"] = [...existingAllOf, { pattern: rule.pattern }];
    } else {
      out["pattern"] = rule.pattern;
    }
  }
  if (rule.oneOf !== undefined && rule.oneOf.length > 0) {
    out["enum"] = [...rule.oneOf];
  }
  if (rule.notOneOf !== undefined && rule.notOneOf.length > 0) {
    out["not"] = { enum: [...rule.notOneOf] };
  }
  return out;
}

export function applyContractRuleAtRelativePath(
  rootObjectSchema: Readonly<Record<string, unknown>>,
  relativePath: string,
  rule: ContractFieldRuleSpec,
): Record<string, unknown> {
  const segments = relativePath.split(".").filter((s) => s.length > 0);
  if (segments.length === 0) return cloneJsonSchemaNode({ ...rootObjectSchema });

  const applySegments = (
    current: Record<string, unknown>,
    index: number,
  ): Record<string, unknown> => {
    const rawSeg = segments[index]!;
    const isArraySeg = rawSeg.endsWith("[]");
    const propKey = isArraySeg ? rawSeg.slice(0, -2) : rawSeg;
    const isLast = index === segments.length - 1;

    const nextObj = cloneJsonSchemaNode(current);
    if (nextObj["type"] === undefined) nextObj["type"] = "object";
    const props: Record<string, unknown> = isSchemaRecord(nextObj["properties"])
      ? { ...nextObj["properties"] }
      : {};
    const existingProp: Record<string, unknown> = isSchemaRecord(props[propKey])
      ? cloneJsonSchemaNode(props[propKey])
      : {};

    if (isArraySeg) {
      if (existingProp["type"] === undefined) existingProp["type"] = "array";
      const existingItems: Record<string, unknown> = isSchemaRecord(existingProp["items"])
        ? cloneJsonSchemaNode(existingProp["items"])
        : {};
      if (isLast) {
        existingProp["items"] = applyContractRuleToJsonSchema(existingItems, rule);
        if (rule.notEmpty === true) {
          const prevMin = typeof existingProp["minItems"] === "number" ? existingProp["minItems"] : 0;
          existingProp["minItems"] = Math.max(prevMin, 1);
        }
      } else {
        existingProp["items"] = applySegments(existingItems, index + 1);
      }
      props[propKey] = existingProp;
    } else if (isLast) {
      props[propKey] = applyContractRuleToJsonSchema(existingProp, rule);
    } else {
      props[propKey] = applySegments(existingProp, index + 1);
    }

    nextObj["properties"] = props;
    if (rule.required === true && (isLast || (isArraySeg && index === 0))) {
      const reqList: string[] = isUnknownArray(nextObj["required"])
        ? nextObj["required"].filter((r: unknown): r is string => typeof r === "string")
        : [];
      if (!reqList.includes(propKey)) {
        reqList.push(propKey);
      }
      nextObj["required"] = reqList;
    }
    return nextObj;
  };

  return applySegments(cloneJsonSchemaNode({ ...rootObjectSchema }), 0);
}

export function resolveRouteContractProjection(input: {
  readonly module: ApplicationGraph["modules"][number];
  readonly controller: ApplicationGraph["modules"][number]["controllers"][number];
  readonly route: ApplicationGraph["modules"][number]["controllers"][number]["routes"][number];
  readonly effectiveSpecs: readonly ContractValidatorSpec[];
  readonly boundCommandName?: string;
  readonly boundCommandClassName?: string;
  readonly pathParamNames?: readonly string[];
  readonly queryParamNames?: readonly string[];
  readonly headerParamNames?: readonly string[];
  readonly cookieParamNames?: readonly string[];
  readonly bodyPropertyNames?: readonly string[];
  readonly hasBody: boolean;
}): ResolvedRouteContractProjection {
  const fullPath = joinRoutePaths(input.controller.path, input.route.path);
  const opName = `${input.route.method} ${fullPath}`;
  const validatorNames: string[] = [];
  const preconditionRules: ContractFieldRuleSpec[] = [];
  const postconditionRules: ContractFieldRuleSpec[] = [];

  for (const spec of input.effectiveSpecs) {
    if (spec.autoWeave === false) continue;
    const target = spec.target;
    if (!target) continue;
    if (
      target.module
      && target.module !== input.module.name
      && target.module !== input.module.className
    ) {
      continue;
    }
    let matches = false;
    if (target.route) {
      const needle = target.route.trim();
      matches = needle === opName || needle === fullPath;
    } else if (target.command) {
      const needle = target.command.trim();
      matches =
        (input.boundCommandName !== undefined && needle === input.boundCommandName)
        || (input.boundCommandClassName !== undefined && needle === input.boundCommandClassName);
    }
    if (!matches) continue;
    validatorNames.push(spec.name);
    for (const rule of spec.fields) {
      if (!PATH_RE.test(rule.path) || hasInvalidRuleBounds(rule) !== undefined) continue;
      if (rule.phase === "postcondition") {
        postconditionRules.push(rule);
      } else {
        preconditionRules.push(rule);
      }
    }
  }

  const paramConstraints: Record<string, Record<string, unknown>> = {};
  const paramRequired = new Set<string>();
  const queryConstraints: Record<string, Record<string, unknown>> = {};
  const queryRequired = new Set<string>();
  const headerConstraints: Record<string, Record<string, unknown>> = {};
  const headerRequired = new Set<string>();
  const cookieConstraints: Record<string, Record<string, unknown>> = {};
  const cookieRequired = new Set<string>();
  let bodyOverlay: Record<string, unknown> | undefined;

  const pathSet = new Set(input.pathParamNames ?? []);
  const querySet = new Set(input.queryParamNames ?? []);
  const headerSet = new Set(input.headerParamNames ?? []);
  const cookieSet = new Set(input.cookieParamNames ?? []);
  const bodyPropSet = new Set(input.bodyPropertyNames ?? []);

  const mergeFlatConstraint = (
    bag: Record<string, Record<string, unknown>>,
    reqSet: Set<string>,
    key: string,
    rule: ContractFieldRuleSpec,
  ): void => {
    const prev = bag[key] ?? {};
    const next = applyContractRuleToJsonSchema(prev, rule);
    if (Object.keys(next).length > 0) {
      bag[key] = next;
    }
    if (rule.required === true) {
      reqSet.add(key);
    }
  };

  const mergeBodyRule = (relPath: string, rule: ContractFieldRuleSpec): void => {
    const candidate = applyContractRuleAtRelativePath(bodyOverlay ?? {}, relPath, rule);
    const hasProps = isSchemaRecord(candidate["properties"])
      && Object.values(candidate["properties"]).some(
        (v: unknown) => isSchemaRecord(v) && Object.keys(v).length > 0,
      );
    const hasReq = isUnknownArray(candidate["required"]) && candidate["required"].length > 0;
    if (hasProps || hasReq) {
      bodyOverlay = candidate;
    }
  };

  for (const rule of preconditionRules) {
    if (rule.when !== undefined) continue;
    const p = rule.path;
    if (p.startsWith("params.") && !p.slice(7).includes(".") && !p.slice(7).endsWith("[]")) {
      mergeFlatConstraint(paramConstraints, paramRequired, p.slice(7), rule);
      continue;
    }
    if (p.startsWith("query.") && !p.slice(6).includes(".") && !p.slice(6).endsWith("[]")) {
      mergeFlatConstraint(queryConstraints, queryRequired, p.slice(6), rule);
      continue;
    }
    if (p.startsWith("headers.") && !p.slice(8).includes(".") && !p.slice(8).endsWith("[]")) {
      mergeFlatConstraint(headerConstraints, headerRequired, p.slice(8), rule);
      continue;
    }
    if (p.startsWith("cookie.") && !p.slice(7).includes(".") && !p.slice(7).endsWith("[]")) {
      mergeFlatConstraint(cookieConstraints, cookieRequired, p.slice(7), rule);
      continue;
    }
    if (p.startsWith("body.")) {
      mergeBodyRule(p.slice(5), rule);
      continue;
    }

    const isScalarIdent = !p.includes(".") && !p.endsWith("[]");
    if (isScalarIdent) {
      if (pathSet.has(p)) {
        mergeFlatConstraint(paramConstraints, paramRequired, p, rule);
      } else if (querySet.has(p) && (!input.hasBody || !bodyPropSet.has(p))) {
        mergeFlatConstraint(queryConstraints, queryRequired, p, rule);
      } else if (headerSet.has(p) && !input.hasBody) {
        mergeFlatConstraint(headerConstraints, headerRequired, p, rule);
      } else if (cookieSet.has(p) && !input.hasBody) {
        mergeFlatConstraint(cookieConstraints, cookieRequired, p, rule);
      } else if (input.hasBody) {
        mergeBodyRule(p, rule);
      } else {
        mergeFlatConstraint(queryConstraints, queryRequired, p, rule);
      }
    } else if (input.hasBody) {
      mergeBodyRule(p, rule);
    }
  }

  return {
    validatorNames,
    preconditionRules,
    postconditionRules,
    paramConstraints,
    paramRequired,
    queryConstraints,
    queryRequired,
    headerConstraints,
    headerRequired,
    cookieConstraints,
    cookieRequired,
    ...(bodyOverlay ? { bodyOverlaySchema: bodyOverlay } : {}),
  };
}

/**
 * Recursively merges JSON Schema 2020-12 constraint overlays (`properties`, `required`,
 * `items`, scalar numeric/string/array bounds, `enum`, `format`, `not`) into an expanded
 * JSON Schema object without mutating either input.
 */
export function deepMergeJsonSchemaConstraints(
  baseSchema: Readonly<Record<string, unknown>>,
  overlaySchema: Readonly<Record<string, unknown>>,
): Record<string, unknown> {
  const out = cloneJsonSchemaNode({ ...baseSchema });
  for (const [key, overlayVal] of Object.entries(overlaySchema)) {
    if (key === "properties" && isSchemaRecord(overlayVal)) {
      const mergedProps: Record<string, unknown> = isSchemaRecord(out["properties"])
        ? cloneJsonSchemaNode(out["properties"])
        : {};
      for (const [propName, propOverlay] of Object.entries(overlayVal)) {
        if (!isSchemaRecord(propOverlay)) continue;
        const existingProp = mergedProps[propName];
        mergedProps[propName] = isSchemaRecord(existingProp)
          ? deepMergeJsonSchemaConstraints(existingProp, propOverlay)
          : cloneJsonSchemaNode(propOverlay);
      }
      out["properties"] = mergedProps;
      continue;
    }
    if (key === "required" && isUnknownArray(overlayVal)) {
      const existingReq: string[] = isUnknownArray(out["required"])
        ? out["required"].filter((r: unknown): r is string => typeof r === "string")
        : [];
      for (let i: number = 0; i < overlayVal.length; i += 1) {
        const reqItem = overlayVal[i];
        if (typeof reqItem === "string" && !existingReq.includes(reqItem)) {
          existingReq.push(reqItem);
        }
      }
      out["required"] = existingReq;
      continue;
    }
    if (key === "items" && isSchemaRecord(overlayVal)) {
      const existingItems = out["items"];
      out["items"] = isSchemaRecord(existingItems)
        ? deepMergeJsonSchemaConstraints(existingItems, overlayVal)
        : cloneJsonSchemaNode(overlayVal);
      continue;
    }
    if (
      (key === "minimum" || key === "exclusiveMinimum" || key === "minLength" || key === "minItems")
      && typeof overlayVal === "number"
    ) {
      const existingNum = out[key];
      out[key] = typeof existingNum === "number" ? Math.max(existingNum, overlayVal) : overlayVal;
      continue;
    }
    if (
      (key === "maximum" || key === "exclusiveMaximum" || key === "maxLength" || key === "maxItems")
      && typeof overlayVal === "number"
    ) {
      const existingNum = out[key];
      out[key] = typeof existingNum === "number" ? Math.min(existingNum, overlayVal) : overlayVal;
      continue;
    }
    if (key === "type" && overlayVal === "integer" && (out["type"] === undefined || out["type"] === "number")) {
      out["type"] = "integer";
      continue;
    }
    if (key === "type" && out["type"] !== undefined) {
      continue;
    }
    if (isSchemaRecord(overlayVal)) {
      out[key] = cloneJsonSchemaNode(overlayVal);
    } else if (isUnknownArray(overlayVal)) {
      out[key] = overlayVal.map((item: unknown) => (isSchemaRecord(item) ? cloneJsonSchemaNode(item) : item));
    } else {
      out[key] = overlayVal;
    }
  }
  return out;
}

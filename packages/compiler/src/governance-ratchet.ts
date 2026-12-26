import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import type { DataCatalogDocument } from "./data-catalog";
import {
  expandNonRecursiveJsonRefs,
  inspectAotCoverage,
  routeSchemaGraphKey,
  type AotCoverageReport,
} from "./route-schema-aot";
import type { ApplicationGraph, Diagnostic, GovernanceProfileName, NamingConventionsConfig } from "./types";
import { joinRoutePaths } from "./util";

const isNamingConventionsConfigObject = (value: unknown): value is NamingConventionsConfig =>
  typeof value === "object" && value !== null && !Array.isArray(value);

export interface GovernanceRatchetResult {
  readonly ok: boolean;
  readonly skipped?: boolean;
  readonly diagnostics: readonly Diagnostic[];
}

export interface SchemaWeakeningFinding {
  readonly owner: string;
  readonly boundary: "input" | "output";
  readonly schemaSymbol: string;
  readonly jsonPath: string;
  readonly reason: string;
  readonly file?: string;
}

export interface GovernanceRatchetInput {
  readonly baseConfigSource?: string;
  readonly currentConfigSource?: string;
  readonly baseTsconfigSource?: string;
  readonly currentTsconfigSource?: string;
  readonly changedFiles?: readonly string[];
  readonly deletedFiles?: readonly string[];
  readonly diffAddedLinesByFile?: Readonly<Record<string, readonly string[]>>;
  /** Optional baseline and current ApplicationGraph for SC4234 (schema) & SC4235 (AOT/trust) ratchets. */
  readonly baseGraph?: ApplicationGraph;
  readonly currentGraph?: ApplicationGraph;
  readonly baseCatalog?: DataCatalogDocument;
  readonly currentCatalog?: DataCatalogDocument;
  /** Optional precomputed AOT coverage reports (used when graphs are omitted or pre-inspected). */
  readonly baseAotCoverage?: AotCoverageReport;
  readonly currentAotCoverage?: AotCoverageReport;
  /** Explicit route keys (`"GET /orders/fast"`) or job keys (`"job:orders.sync"`) waived from SC4234/SC4235. */
  readonly waivedContractOwners?: ReadonlySet<string> | readonly string[];
  /** Baseline and current test file contents keyed by relative file path for SC4236 assertion anti-weakening. */
  readonly baseTestSourcesByFile?: Readonly<Record<string, string>>;
  readonly currentTestSourcesByFile?: Readonly<Record<string, string>>;
}

const GOVERNANCE_RANK: Readonly<Record<GovernanceProfileName, number>> = {
  starter: 1,
  standard: 2,
  enterprise: 3,
};

const DB_MODE_RANK: Readonly<Record<string, number>> = {
  off: 0,
  check: 1,
  enforce: 2,
};

const DB_OWNERSHIP_RANK: Readonly<Record<string, number>> = {
  off: 0,
  assist: 1,
  enforce: 2,
};

function parseConfigProfile(source: string): GovernanceProfileName | undefined {
  const match = /\bgovernance\s*:\s*["'](starter|standard|enterprise)["']/.exec(source);
  return match?.[1] as GovernanceProfileName | undefined;
}

function parseBooleanSetting(source: string, key: string): boolean | undefined {
  const match = new RegExp(`\\b${key}\\s*:\\s*(true|false)\\b`).exec(source);
  if (!match) return undefined;
  return match[1] === "true";
}

function parseDbGovernanceField(source: string, field: "mode" | "ownership"): string | undefined {
  const blockMatch = /\bdatabaseGovernance\s*:\s*\{([^}]*)\}/s.exec(source);
  if (!blockMatch) return undefined;
  const fieldMatch = new RegExp(`\\b${field}\\s*:\\s*["'](off|check|assist|enforce)["']`).exec(blockMatch[1] ?? "");
  return fieldMatch?.[1];
}

type ConfigAstNode =
  | { readonly kind: "object"; readonly props: ReadonlyMap<string, ConfigAstNode> }
  | { readonly kind: "array"; readonly items: readonly ConfigAstNode[] }
  | { readonly kind: "string"; readonly value: string }
  | { readonly kind: "boolean"; readonly value: boolean }
  | { readonly kind: "number"; readonly value: number }
  | { readonly kind: "other"; readonly raw: string };

interface ConfigToken {
  readonly kind: "punct" | "string" | "ident" | "number";
  readonly value: string;
}

function tokenizeTsConfigSource(source: string): ConfigToken[] {
  const tokens: ConfigToken[] = [];
  let i = 0;
  const n = source.length;
  while (i < n) {
    const ch = source[i]!;
    if (ch === " " || ch === "\t" || ch === "\r" || ch === "\n") {
      i += 1;
      continue;
    }
    if (ch === "/" && source[i + 1] === "/") {
      i += 2;
      while (i < n && source[i] !== "\n") i += 1;
      continue;
    }
    if (ch === "/" && source[i + 1] === "*") {
      i += 2;
      while (i < n && !(source[i] === "*" && source[i + 1] === "/")) i += 1;
      i += 2;
      continue;
    }
    if (ch === "\"" || ch === "'" || ch === "`") {
      const quote = ch;
      i += 1;
      let val = "";
      while (i < n && source[i] !== quote) {
        if (source[i] === "\\" && i + 1 < n) {
          const esc = source[i + 1]!;
          if (esc === "n") val += "\n";
          else if (esc === "r") val += "\r";
          else if (esc === "t") val += "\t";
          else val += esc;
          i += 2;
          continue;
        }
        val += source[i]!;
        i += 1;
      }
      i += 1;
      tokens.push({ kind: "string", value: val });
      continue;
    }
    if (ch === "." && source[i + 1] === "." && source[i + 2] === ".") {
      tokens.push({ kind: "punct", value: "..." });
      i += 3;
      continue;
    }
    if ("{}[]():,;".includes(ch)) {
      tokens.push({ kind: "punct", value: ch });
      i += 1;
      continue;
    }
    if ((ch === "-" && /[0-9]/.test(source[i + 1] ?? "")) || /[0-9]/.test(ch)) {
      let numStr = ch;
      i += 1;
      while (i < n && /[0-9._eE+-]/.test(source[i]!)) {
        numStr += source[i]!;
        i += 1;
      }
      tokens.push({ kind: "number", value: numStr.replaceAll("_", "") });
      continue;
    }
    if (/[A-Za-z_$]/.test(ch)) {
      let id = ch;
      i += 1;
      while (i < n && /[A-Za-z0-9_$]/.test(source[i]!)) {
        id += source[i]!;
        i += 1;
      }
      tokens.push({ kind: "ident", value: id });
      continue;
    }
    tokens.push({ kind: "punct", value: ch });
    i += 1;
  }
  return tokens;
}

function parseSupacloudConfigTree(source: string): ReadonlyMap<string, ConfigAstNode> | undefined {
  const tokens = tokenizeTsConfigSource(source);
  let pos = 0;

  const skipTrailingTypeAssertions = (): void => {
    while (pos < tokens.length) {
      const tok = tokens[pos];
      if (!tok || tok.kind !== "ident" || (tok.value !== "as" && tok.value !== "satisfies")) break;
      pos += 1;
      let depth = 0;
      while (pos < tokens.length) {
        const cur = tokens[pos]!;
        if (depth === 0 && cur.kind === "punct" && (cur.value === "," || cur.value === "}" || cur.value === "]" || cur.value === ")" || cur.value === ";")) {
          break;
        }
        if (cur.kind === "punct" && (cur.value === "{" || cur.value === "[" || cur.value === "(" || cur.value === "<")) depth += 1;
        else if (cur.kind === "punct" && (cur.value === "}" || cur.value === "]" || cur.value === ")" || cur.value === ">")) {
          if (depth === 0) break;
          depth -= 1;
        }
        pos += 1;
      }
    }
  };

  const skipBalanced = (openPunct: string, closePunct: string): void => {
    let depth = 1;
    while (pos < tokens.length && depth > 0) {
      const t = tokens[pos]!;
      if (t.kind === "punct" && t.value === openPunct) depth += 1;
      else if (t.kind === "punct" && t.value === closePunct) depth -= 1;
      pos += 1;
    }
  };

  const skipExpressionUntilDelimiter = (): string => {
    const start = pos;
    let brace = 0;
    let bracket = 0;
    let paren = 0;
    while (pos < tokens.length) {
      const t = tokens[pos]!;
      if (brace === 0 && bracket === 0 && paren === 0 && t.kind === "punct" && (t.value === "," || t.value === "}" || t.value === "]" || t.value === ")")) {
        break;
      }
      if (t.kind === "punct") {
        if (t.value === "{") brace += 1;
        else if (t.value === "}") brace = Math.max(0, brace - 1);
        else if (t.value === "[") bracket += 1;
        else if (t.value === "]") bracket = Math.max(0, bracket - 1);
        else if (t.value === "(") paren += 1;
        else if (t.value === ")") paren = Math.max(0, paren - 1);
      }
      pos += 1;
    }
    return tokens.slice(start, pos).map((x) => x.value).join(" ");
  };

  const parseValue = (): ConfigAstNode => {
    const tok = tokens[pos];
    if (!tok) return { kind: "other", raw: "" };
    if (tok.kind === "punct" && tok.value === "{") {
      pos += 1;
      const props = parseObjectProps();
      skipTrailingTypeAssertions();
      return { kind: "object", props };
    }
    if (tok.kind === "punct" && tok.value === "[") {
      pos += 1;
      const items: ConfigAstNode[] = [];
      while (pos < tokens.length) {
        const cur = tokens[pos]!;
        if (cur.kind === "punct" && cur.value === "]") {
          pos += 1;
          break;
        }
        if (cur.kind === "punct" && cur.value === ",") {
          pos += 1;
          continue;
        }
        if (cur.kind === "punct" && cur.value === "...") {
          pos += 1;
          skipExpressionUntilDelimiter();
          continue;
        }
        items.push(parseValue());
        skipTrailingTypeAssertions();
        if (tokens[pos]?.kind === "punct" && tokens[pos]!.value === ",") {
          pos += 1;
        }
      }
      skipTrailingTypeAssertions();
      return { kind: "array", items };
    }
    if (tok.kind === "string") {
      pos += 1;
      skipTrailingTypeAssertions();
      return { kind: "string", value: tok.value };
    }
    if (tok.kind === "number") {
      pos += 1;
      skipTrailingTypeAssertions();
      return { kind: "number", value: Number(tok.value) };
    }
    if (tok.kind === "ident" && (tok.value === "true" || tok.value === "false")) {
      pos += 1;
      skipTrailingTypeAssertions();
      return { kind: "boolean", value: tok.value === "true" };
    }
    const raw = skipExpressionUntilDelimiter();
    return { kind: "other", raw };
  };

  const parseObjectProps = (): Map<string, ConfigAstNode> => {
    const props = new Map<string, ConfigAstNode>();
    while (pos < tokens.length) {
      const cur = tokens[pos]!;
      if (cur.kind === "punct" && cur.value === "}") {
        pos += 1;
        break;
      }
      if (cur.kind === "punct" && cur.value === ",") {
        pos += 1;
        continue;
      }
      if (cur.kind === "punct" && cur.value === "...") {
        pos += 1;
        skipExpressionUntilDelimiter();
        continue;
      }
      if (cur.kind === "ident" || cur.kind === "string" || cur.kind === "number") {
        const key = cur.value;
        pos += 1;
        if (tokens[pos]?.kind === "punct" && tokens[pos]!.value === ":") {
          pos += 1;
          const val = parseValue();
          props.set(key, val);
        } else if (tokens[pos]?.kind === "punct" && tokens[pos]!.value === "(") {
          pos += 1;
          skipBalanced("(", ")");
          if (tokens[pos]?.kind === "punct" && tokens[pos]!.value === "{") {
            pos += 1;
            skipBalanced("{", "}");
          }
        } else {
          props.set(key, { kind: "other", raw: key });
        }
        if (tokens[pos]?.kind === "punct" && tokens[pos]!.value === ",") {
          pos += 1;
        }
        continue;
      }
      skipExpressionUntilDelimiter();
      if (tokens[pos]?.kind === "punct" && tokens[pos]!.value === ",") {
        pos += 1;
      }
    }
    return props;
  };

  for (let idx = 0; idx < tokens.length; idx += 1) {
    const t = tokens[idx]!;
    if (t.kind === "ident" && t.value === "defineSupacloudConfig") {
      if (tokens[idx + 1]?.kind === "punct" && tokens[idx + 1]!.value === "(" && tokens[idx + 2]?.kind === "punct" && tokens[idx + 2]!.value === "{") {
        pos = idx + 3;
        return parseObjectProps();
      }
    }
  }
  for (let idx = 0; idx < tokens.length; idx += 1) {
    if (
      tokens[idx]?.kind === "ident" && tokens[idx]!.value === "export"
      && tokens[idx + 1]?.kind === "ident" && tokens[idx + 1]!.value === "default"
      && tokens[idx + 2]?.kind === "punct" && tokens[idx + 2]!.value === "{"
    ) {
      pos = idx + 3;
      return parseObjectProps();
    }
  }
  return undefined;
}

function astObjectOf(node: ConfigAstNode | undefined): ReadonlyMap<string, ConfigAstNode> | undefined {
  return node?.kind === "object" ? node.props : undefined;
}

function astArrayOf(node: ConfigAstNode | undefined): readonly ConfigAstNode[] | undefined {
  return node?.kind === "array" ? node.items : undefined;
}

function astStringOf(node: ConfigAstNode | undefined): string | undefined {
  return node?.kind === "string" ? node.value : undefined;
}

function astBooleanOf(node: ConfigAstNode | undefined): boolean | undefined {
  return node?.kind === "boolean" ? node.value : undefined;
}

function astNumberOf(node: ConfigAstNode | undefined): number | undefined {
  return node?.kind === "number" && Number.isFinite(node.value) ? node.value : undefined;
}

function astLiteralSetOf(node: ConfigAstNode | undefined): Set<string> | undefined {
  const arr = astArrayOf(node);
  if (!arr) return undefined;
  const out = new Set<string>();
  for (const item of arr) {
    if (item.kind === "string" || item.kind === "boolean") {
      out.add(JSON.stringify(item.value));
    } else if (item.kind === "number" && Number.isFinite(item.value)) {
      out.add(JSON.stringify(item.value));
    }
  }
  return out;
}

function astStringSetOf(node: ConfigAstNode | undefined): Set<string> | undefined {
  const arr = astArrayOf(node);
  if (!arr) return undefined;
  const set = new Set<string>();
  for (const item of arr) {
    const s = astStringOf(item);
    if (s !== undefined) set.add(s);
  }
  return set;
}

function compareVerifyObjectAst(
  ownerLabel: string,
  baseVerify: ReadonlyMap<string, ConfigAstNode>,
  currVerify: ReadonlyMap<string, ConfigAstNode>,
  diagnostics: Diagnostic[],
): void {
  const pushErr = (detail: string): void => {
    diagnostics.push({
      severity: "error",
      code: "ratchet-governance-downgrade",
      errorCode: "SC4230",
      file: "supacloud.config.ts",
      message: `Governance ratchet rejected weakening ${ownerLabel}: ${detail}.`,
      suggestion: "Preserve existing fabric verify architecture invariants and fix violations at their source.",
    });
  };
  const baseSev = astStringOf(baseVerify.get("severity")) ?? "error";
  const currSev = astStringOf(currVerify.get("severity")) ?? "error";
  if (baseSev === "error" && currSev === "warn") {
    pushErr(`severity downgraded from "error" to "warn"`);
  }
  for (const boolKey of [
    "forbidControllerWriteSql",
    "forbidUnguardedMutationRoute",
    "forbidSyncHeavyMedia",
    "forbidLegacyAotPackages",
    "requireMonomorphicAotShapes",
  ] as const) {
    if (astBooleanOf(baseVerify.get(boolKey)) === true && astBooleanOf(currVerify.get(boolKey)) !== true) {
      pushErr(`${boolKey} disabled or removed`);
    }
  }
  for (const forbidArrKey of ["forbidImports", "forbidDependOnModules", "forbidDependOnModulesWithTags"] as const) {
    const baseSet = astStringSetOf(baseVerify.get(forbidArrKey));
    if (!baseSet || baseSet.size === 0) continue;
    const currSet = astStringSetOf(currVerify.get(forbidArrKey));
    if (!currSet || currSet.size === 0) {
      pushErr(`${forbidArrKey} removed or cleared`);
      continue;
    }
    for (const item of baseSet) {
      if (!currSet.has(item)) {
        pushErr(`${forbidArrKey} dropped ${JSON.stringify(item)}`);
      }
    }
  }
  for (const onlyArrKey of ["onlyDependOnModules", "onlyDependOnModulesWithTags"] as const) {
    const baseSet = astStringSetOf(baseVerify.get(onlyArrKey));
    if (!baseSet || baseSet.size === 0) continue;
    const currSet = astStringSetOf(currVerify.get(onlyArrKey));
    if (!currSet || currSet.size === 0) {
      pushErr(`${onlyArrKey} removed or cleared`);
      continue;
    }
    for (const added of currSet) {
      if (!baseSet.has(added)) {
        pushErr(`${onlyArrKey} widened with ${JSON.stringify(added)}`);
      }
    }
  }
  const baseRcg = astObjectOf(baseVerify.get("requireCommandGovernance"));
  if (baseRcg && baseRcg.size > 0) {
    const currRcg = astObjectOf(currVerify.get("requireCommandGovernance"));
    if (!currRcg || currRcg.size === 0) {
      pushErr("requireCommandGovernance removed or cleared");
    } else {
      for (const bKey of ["requirePermission", "requireAudit", "requireIdempotency"] as const) {
        if (astBooleanOf(baseRcg.get(bKey)) === true && astBooleanOf(currRcg.get(bKey)) !== true) {
          pushErr(`requireCommandGovernance.${bKey} disabled or removed`);
        }
      }
      const baseReqAsp = astStringSetOf(baseRcg.get("requireAspects"));
      if (baseReqAsp && baseReqAsp.size > 0) {
        const currReqAsp = astStringSetOf(currRcg.get("requireAspects"));
        for (const req of baseReqAsp) {
          if (!currReqAsp?.has(req)) {
            pushErr(`requireCommandGovernance.requireAspects dropped ${JSON.stringify(req)}`);
          }
        }
      }
    }
  }
  const baseRrgNode = baseVerify.get("requireRebacGovernance");
  if (baseRrgNode) {
    const baseRrgBool = astBooleanOf(baseRrgNode);
    const baseRrgObj = astObjectOf(baseRrgNode);
    if (baseRrgBool === true || baseRrgObj !== undefined) {
      const currRrgNode = currVerify.get("requireRebacGovernance");
      const currRrgBool = currRrgNode ? astBooleanOf(currRrgNode) : undefined;
      const currRrgObj = currRrgNode ? astObjectOf(currRrgNode) : undefined;
      if (!currRrgNode || currRrgBool === false) {
        pushErr("requireRebacGovernance disabled or removed");
      } else if (currRrgObj) {
        const baseCmdPerm = baseRrgBool === true ? true : (astBooleanOf(baseRrgObj?.get("requireCommandPermission")) ?? true);
        const baseRouteAuthz = baseRrgBool === true ? true : (astBooleanOf(baseRrgObj?.get("requireRouteAuthzAspect")) ?? true);
        const currCmdPerm = astBooleanOf(currRrgObj.get("requireCommandPermission")) ?? true;
        const currRouteAuthz = astBooleanOf(currRrgObj.get("requireRouteAuthzAspect")) ?? true;
        if (baseCmdPerm && !currCmdPerm) {
          pushErr("requireRebacGovernance.requireCommandPermission disabled");
        }
        if (baseRouteAuthz && !currRouteAuthz) {
          pushErr("requireRebacGovernance.requireRouteAuthzAspect disabled");
        }
      }
    }
  }
  const baseCacheGov = baseVerify.get("requireCacheGovernance");
  if (baseCacheGov) {
    const bBool = astBooleanOf(baseCacheGov);
    const bObj = astObjectOf(baseCacheGov);
    if (bBool === true || bObj !== undefined) {
      const cNode = currVerify.get("requireCacheGovernance");
      const cBool = cNode ? astBooleanOf(cNode) : undefined;
      const cObj = cNode ? astObjectOf(cNode) : undefined;
      if (!cNode || cBool === false) {
        pushErr("requireCacheGovernance disabled or removed");
      } else if (cObj) {
        const bVary = bBool === true ? true : (astBooleanOf(bObj?.get("requireTenantVary")) ?? true);
        const bClosure = bBool === true ? true : (astBooleanOf(bObj?.get("requireTagClosure")) ?? true);
        if (bVary && (astBooleanOf(cObj.get("requireTenantVary")) ?? true) === false) {
          pushErr("requireCacheGovernance.requireTenantVary disabled");
        }
        if (bClosure && (astBooleanOf(cObj.get("requireTagClosure")) ?? true) === false) {
          pushErr("requireCacheGovernance.requireTagClosure disabled");
        }
      }
    }
  }
  const baseQueueGov = baseVerify.get("requireQueueGovernance");
  if (baseQueueGov) {
    const bBool = astBooleanOf(baseQueueGov);
    const bObj = astObjectOf(baseQueueGov);
    if (bBool === true || bObj !== undefined) {
      const cNode = currVerify.get("requireQueueGovernance");
      const cBool = cNode ? astBooleanOf(cNode) : undefined;
      const cObj = cNode ? astObjectOf(cNode) : undefined;
      if (!cNode || cBool === false) {
        pushErr("requireQueueGovernance disabled or removed");
      } else if (cObj) {
        for (const k of ["requireIdempotency", "requireTimeout", "requireProducerConsumerClosure"] as const) {
          const bFlag = bBool === true ? true : (astBooleanOf(bObj?.get(k)) ?? true);
          if (bFlag && (astBooleanOf(cObj.get(k)) ?? true) === false) {
            pushErr(`requireQueueGovernance.${k} disabled`);
          }
        }
      }
    }
  }
  const baseNc = astObjectOf(baseVerify.get("namingConventions"));
  if (baseNc && baseNc.size > 0) {
    const currNc = astObjectOf(currVerify.get("namingConventions"));
    if (!currNc || currNc.size === 0) {
      pushErr("namingConventions removed or cleared");
    } else {
      for (const [ncKey, baseNcVal] of baseNc.entries()) {
        const currNcVal = currNc.get(ncKey);
        if (!currNcVal) {
          pushErr(`namingConventions.${ncKey} removed`);
        } else if (astStringOf(baseNcVal) !== undefined && astStringOf(currNcVal) !== astStringOf(baseNcVal)) {
          pushErr(`namingConventions.${ncKey} changed from ${JSON.stringify(astStringOf(baseNcVal))} to ${JSON.stringify(astStringOf(currNcVal))}`);
        }
      }
    }
  }
  const baseCm = astObjectOf(baseVerify.get("codeMetrics"));
  if (baseCm && baseCm.size > 0) {
    const currCm = astObjectOf(currVerify.get("codeMetrics"));
    if (!currCm || currCm.size === 0) {
      pushErr("codeMetrics removed or cleared");
    } else {
      for (const [cmKey, baseCmVal] of baseCm.entries()) {
        const bNum = astNumberOf(baseCmVal);
        if (bNum === undefined) continue;
        const cNum = astNumberOf(currCm.get(cmKey));
        if (cNum === undefined) {
          pushErr(`codeMetrics.${cmKey} removed`);
        } else if (cNum > bNum) {
          pushErr(`codeMetrics.${cmKey} relaxed from ${bNum} to ${cNum}`);
        }
      }
    }
  }
  const baseIc = astArrayOf(baseVerify.get("requireImplementContracts"));
  if (baseIc && baseIc.length > 0) {
    const currIc = astArrayOf(currVerify.get("requireImplementContracts"));
    if (!currIc || currIc.length < baseIc.length) {
      pushErr("requireImplementContracts removed or shrunk");
    } else {
      for (const [idx, bNode] of baseIc.entries()) {
        const bObj = astObjectOf(bNode);
        const cObj = astObjectOf(currIc[idx]);
        if (!bObj || !cObj) continue;
        if (astStringOf(bObj.get("target")) !== astStringOf(cObj.get("target"))) {
          pushErr(`requireImplementContracts[${idx}].target altered`);
        }
        for (const reqKey of ["requireImplements", "requireExtends"] as const) {
          const bSet = astStringSetOf(bObj.get(reqKey));
          if (!bSet || bSet.size === 0) continue;
          const cSet = astStringSetOf(cObj.get(reqKey));
          for (const item of bSet) {
            if (!cSet?.has(item)) pushErr(`requireImplementContracts[${idx}].${reqKey} dropped ${JSON.stringify(item)}`);
          }
        }
      }
    }
  }
}

function hasNonEmptyArraySetting(source: string, key: string): { present: boolean; empty: boolean } {
  const tree = parseSupacloudConfigTree(source);
  if (tree) {
    const node = tree.get(key);
    if (!node) return { present: false, empty: false };
    const arr = astArrayOf(node);
    return arr ? { present: true, empty: arr.length === 0 } : { present: true, empty: false };
  }
  const match = new RegExp(`\\b${key}\\s*:\\s*\\[([\\s\\S]*?)\\]`).exec(source);
  if (!match) return { present: false, empty: false };
  return { present: true, empty: (match[1] ?? "").trim().length === 0 };
}

function hasDefaultAspectsSetting(source: string): { present: boolean; empty: boolean } {
  const tree = parseSupacloudConfigTree(source);
  if (tree) {
    const node = tree.get("defaultAspects");
    if (!node) return { present: false, empty: false };
    const obj = astObjectOf(node);
    if (!obj) return { present: true, empty: false };
    if (obj.size === 0) return { present: true, empty: true };
    const hasAnyNonEmptyBoundary = ["route", "command", "job"].some(
      (b) => (astArrayOf(obj.get(b))?.length ?? 0) > 0,
    );
    return { present: true, empty: !hasAnyNonEmptyBoundary };
  }
  const match = /\bdefaultAspects\s*:\s*\{([^}]*)\}/s.exec(source);
  if (!match) return { present: false, empty: false };
  return { present: true, empty: (match[1] ?? "").trim().length === 0 };
}

function hasNonEmptyObjectSetting(source: string, key: string): { present: boolean; empty: boolean } {
  const tree = parseSupacloudConfigTree(source);
  if (tree) {
    const node = tree.get(key);
    if (!node) return { present: false, empty: false };
    const obj = astObjectOf(node);
    return obj ? { present: true, empty: obj.size === 0 } : { present: true, empty: false };
  }
  const match = new RegExp(`\\b${key}\\s*:\\s*\\{([^}]*)\\}`, "s").exec(source);
  if (!match) return { present: false, empty: false };
  return { present: true, empty: (match[1] ?? "").trim().length === 0 };
}

function stripJsonComments(raw: string): string {
  return raw
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/^\s*\/\/.*$/gm, "")
    .replace(/,\s*([}\]])/g, "$1");
}

function parseTsCompilerOptions(raw: string): Record<string, unknown> | undefined {
  try {
    const parsed = JSON.parse(stripJsonComments(raw)) as { compilerOptions?: unknown };
    if (parsed && typeof parsed.compilerOptions === "object" && parsed.compilerOptions !== null) {
      return parsed.compilerOptions as Record<string, unknown>;
    }
  } catch {
    return undefined;
  }
  return undefined;
}

const STRICT_TS_FLAGS = [
  "strict",
  "noUncheckedIndexedAccess",
  "exactOptionalPropertyTypes",
  "noImplicitOverride",
  "useUnknownInCatchVariables",
] as const;

function isMigrationFile(filePath: string): boolean {
  const norm = filePath.replaceAll("\\", "/").replace(/^\.\//, "");
  return (norm.startsWith("supabase/migrations/") || norm.startsWith("migrations/")) && norm.endsWith(".sql");
}

function isTestTsFile(filePath: string): boolean {
  const norm = filePath.replaceAll("\\", "/").replace(/^\.\//, "");
  return /\.(?:test|spec)\.(?:ts|mts|cts|tsx)$/.test(norm);
}

function isProductionTsFile(filePath: string): boolean {
  const norm = filePath.replaceAll("\\", "/").replace(/^\.\//, "");
  if (
    /(?:^|\/)(?:generated|dist|node_modules|tests?|__tests__|fixtures)\//.test(norm)
    || /\.(?:test|spec|d)\.(?:ts|mts|cts|tsx)$/.test(norm)
  ) {
    return false;
  }
  return (
    norm.startsWith("src/")
    || norm.startsWith("web/src/")
    || /^packages\/[^/]+\/src\//.test(norm)
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isOpaqueSchemaObject(node: Record<string, unknown>): boolean {
  const kind = node["~kind"];
  if (kind === "Any" || kind === "Unknown") return true;
  return Object.keys(node).length === 0;
}

function extractStringLiteralDomain(node: Record<string, unknown>): ReadonlySet<string> | undefined {
  if (
    Array.isArray(node["enum"])
    && node["enum"].length > 0
    && node["enum"].every((v: unknown): v is string => typeof v === "string")
  ) {
    return new Set<string>(node["enum"]);
  }
  if (Array.isArray(node["anyOf"])) {
    const branches = node["anyOf"].filter((b: unknown): b is Record<string, unknown> => isRecord(b));
    if (branches.length > 0 && branches.every((b) => typeof b["const"] === "string")) {
      return new Set<string>(branches.map((b) => String(b["const"])));
    }
  }
  return undefined;
}

function allowsNullBranch(node: Record<string, unknown>): boolean {
  if (node["type"] === "null" || node["nullable"] === true) return true;
  if (Array.isArray(node["anyOf"])) {
    return node["anyOf"].some((b: unknown) => isRecord(b) && b["type"] === "null");
  }
  return false;
}

function unwrapTwoBranchNullable(node: Record<string, unknown>): Record<string, unknown> {
  if (!Array.isArray(node["anyOf"])) return node;
  const branches = node["anyOf"].filter((b: unknown): b is Record<string, unknown> => isRecord(b));
  if (branches.length !== 2) return node;
  const [first, second] = branches;
  if (!first || !second) return node;
  if (first["type"] === "null" && second["type"] !== "null") return second;
  if (second["type"] === "null" && first["type"] !== "null") return first;
  return node;
}

/**
 * Checks directional contract evolution between a baseline and current JSON Schema:
 * - Output contracts are covariant (`current <: base`): cannot widen types/bounds, make non-null fields nullable,
 *   drop `additionalProperties: false`, drop `format`/`pattern`, or remove required fields.
 * - Input contracts are contravariant on caller obligations and cannot drop boundary validation invariants
 *   (`Type.Any` widening, removing `additionalProperties: false`, removing `format`/`pattern`, loosening bounds,
 *   shrinking accepted input enum literals, or adding unversioned required input fields).
 */
export function detectSchemaContractWeakening(
  owner: string,
  boundary: "input" | "output",
  schemaSymbol: string,
  rawBaseInput: object,
  rawCurrentInput: object,
  path = "/",
  file?: string,
): SchemaWeakeningFinding[] {
  const rawBaseSchema: Record<string, unknown> = isRecord(rawBaseInput) ? rawBaseInput : {};
  const rawCurrentSchema: Record<string, unknown> = isRecord(rawCurrentInput) ? rawCurrentInput : {};
  const findings: SchemaWeakeningFinding[] = [];
  const pushFinding = (jsonPath: string, reason: string): void => {
    findings.push({
      owner,
      boundary,
      schemaSymbol,
      jsonPath,
      reason,
      ...(file === undefined ? {} : { file }),
    });
  };

  if (!isOpaqueSchemaObject(rawBaseSchema) && isOpaqueSchemaObject(rawCurrentSchema)) {
    pushFinding(path, "concrete schema widened to opaque Type.Any / Type.Unknown");
    return findings;
  }

  const baseNullable = allowsNullBranch(rawBaseSchema);
  const currNullable = allowsNullBranch(rawCurrentSchema);
  if (boundary === "output" && !baseNullable && currNullable) {
    pushFinding(path, "non-nullable output field widened to nullable");
  } else if (boundary === "input" && baseNullable && !currNullable) {
    pushFinding(path, "nullable input field narrowed to non-nullable, breaking existing callers");
  }

  const baseSchema = unwrapTwoBranchNullable(rawBaseSchema);
  const currentSchema = unwrapTwoBranchNullable(rawCurrentSchema);

  if (!isOpaqueSchemaObject(baseSchema) && isOpaqueSchemaObject(currentSchema)) {
    pushFinding(path, "concrete schema branch widened to opaque Type.Any / Type.Unknown");
    return findings;
  }

  const baseLiterals = extractStringLiteralDomain(baseSchema);
  const currLiterals = extractStringLiteralDomain(currentSchema);
  if (baseLiterals !== undefined) {
    if (currLiterals === undefined) {
      pushFinding(path, `finite literal union [${[...baseLiterals].join(", ")}] widened to arbitrary type`);
      return findings;
    }
    if (boundary === "output") {
      for (const lit of currLiterals) {
        if (!baseLiterals.has(lit)) {
          pushFinding(path, `output enum widened with undeclared literal "${lit}"`);
        }
      }
    } else {
      for (const lit of baseLiterals) {
        if (!currLiterals.has(lit)) {
          pushFinding(path, `input enum dropped previously accepted literal "${lit}"`);
        }
      }
    }
  }

  if (baseSchema["type"] !== undefined && baseSchema["type"] !== currentSchema["type"]) {
    pushFinding(
      path,
      `type changed from ${JSON.stringify(baseSchema["type"])} to ${JSON.stringify(currentSchema["type"])}`,
    );
    return findings;
  }

  if (baseSchema["additionalProperties"] === false && currentSchema["additionalProperties"] !== false) {
    pushFinding(path, "removed additionalProperties: false boundary seal");
  }

  for (const key of ["format", "pattern"] as const) {
    if (typeof baseSchema[key] === "string" && currentSchema[key] !== baseSchema[key]) {
      pushFinding(
        path,
        `removed or altered ${key} constraint (${JSON.stringify(baseSchema[key])} -> ${JSON.stringify(currentSchema[key])})`,
      );
    }
  }

  for (const minKey of ["minimum", "exclusiveMinimum", "minLength", "minItems"] as const) {
    if (typeof baseSchema[minKey] === "number") {
      const currVal = currentSchema[minKey];
      if (typeof currVal !== "number" || currVal < baseSchema[minKey]) {
        pushFinding(
          path,
          `lower bound ${minKey} weakened from ${String(baseSchema[minKey])} to ${String(currVal)}`,
        );
      }
    }
  }

  for (const maxKey of ["maximum", "exclusiveMaximum", "maxLength", "maxItems"] as const) {
    if (typeof baseSchema[maxKey] === "number") {
      const currVal = currentSchema[maxKey];
      if (typeof currVal !== "number" || currVal > baseSchema[maxKey]) {
        pushFinding(
          path,
          `upper bound ${maxKey} widened from ${String(baseSchema[maxKey])} to ${String(currVal)}`,
        );
      }
    }
  }

  if (baseSchema["type"] === "object") {
    const baseReq = new Set<string>(
      Array.isArray(baseSchema["required"])
        ? baseSchema["required"].filter((k: unknown): k is string => typeof k === "string")
        : [],
    );
    const currReq = new Set<string>(
      Array.isArray(currentSchema["required"])
        ? currentSchema["required"].filter((k: unknown): k is string => typeof k === "string")
        : [],
    );

    if (boundary === "output") {
      for (const reqField of baseReq) {
        if (!currReq.has(reqField)) {
          pushFinding(
            `${path === "/" ? "" : path}/${reqField}`,
            `required output property "${reqField}" became optional or was removed`,
          );
        }
      }
    } else {
      for (const reqField of currReq) {
        if (!baseReq.has(reqField)) {
          pushFinding(
            `${path === "/" ? "" : path}/${reqField}`,
            `new required input property "${reqField}" breaks existing callers`,
          );
        }
      }
    }

    const baseProps = isRecord(baseSchema["properties"]) ? baseSchema["properties"] : {};
    const currProps = isRecord(currentSchema["properties"]) ? currentSchema["properties"] : {};
    for (const [propName, baseProp] of Object.entries(baseProps)) {
      if (!isRecord(baseProp)) continue;
      const childPath = `${path === "/" ? "" : path}/${propName}`;
      const currProp = currProps[propName];
      if (!isRecord(currProp)) {
        if (boundary === "output") {
          pushFinding(childPath, `declared output property "${propName}" was removed`);
        }
        continue;
      }
      findings.push(
        ...detectSchemaContractWeakening(owner, boundary, schemaSymbol, baseProp, currProp, childPath, file),
      );
    }
  }

  if (baseSchema["type"] === "array" && isRecord(baseSchema["items"]) && isRecord(currentSchema["items"])) {
    findings.push(
      ...detectSchemaContractWeakening(
        owner,
        boundary,
        schemaSymbol,
        baseSchema["items"],
        currentSchema["items"],
        `${path === "/" ? "" : path}/*`,
        file,
      ),
    );
  }

  return findings;
}

interface CollectedBoundarySchema {
  readonly owner: string;
  readonly boundary: "input" | "output";
  readonly slot: string;
  readonly symbol: string;
  readonly opaque: boolean;
  readonly schema?: Record<string, unknown>;
  readonly file?: string;
}

function collectGraphBoundarySchemas(graph: ApplicationGraph): Map<string, CollectedBoundarySchema> {
  const entries = new Map<string, CollectedBoundarySchema>();
  const resolveExpanded = (
    imports: Readonly<Record<string, string>> | undefined,
    symbol: string,
  ): Record<string, unknown> | undefined => {
    const raw = graph.routeSchemas?.[routeSchemaGraphKey(imports?.[symbol], symbol)];
    if (!raw) return undefined;
    const expanded = expandNonRecursiveJsonRefs(raw);
    return isRecord(expanded) ? expanded : raw;
  };

  for (const mod of graph.modules) {
    for (const ctrl of mod.controllers) {
      for (const route of ctrl.routes) {
        const owner = `${route.method} ${joinRoutePaths(ctrl.path, route.path)}`;
        for (const field of ["body", "params", "query", "headers", "cookie"] as const) {
          const sym = route[field];
          if (!sym) continue;
          const opaque = route.schemaKinds?.[field] === "opaque";
          const schema = opaque ? undefined : resolveExpanded(ctrl.schemaImports, sym);
          entries.set(`${owner}::${field}`, {
            owner,
            boundary: "input",
            slot: field,
            symbol: sym,
            opaque,
            ...(schema === undefined ? {} : { schema }),
            ...(ctrl.file === undefined ? {} : { file: ctrl.file }),
          });
        }
        if (route.responses && Object.keys(route.responses).length > 0) {
          for (const [sel, sym] of Object.entries(route.responses)) {
            const exactKey = routeSchemaGraphKey(ctrl.schemaImports?.[sym], sym);
            const opaque =
              graph.routeSchemaSkips?.[exactKey] === "opaque"
              || (graph.routeSchemas?.[exactKey] === undefined && route.schemaKinds?.response === "opaque");
            const schema = opaque ? undefined : resolveExpanded(ctrl.schemaImports, sym);
            entries.set(`${owner}::responses.${sel}`, {
              owner,
              boundary: "output",
              slot: `responses.${sel}`,
              symbol: sym,
              opaque,
              ...(schema === undefined ? {} : { schema }),
              ...(ctrl.file === undefined ? {} : { file: ctrl.file }),
            });
          }
        }
        if (route.ndjson) {
          const exactKey = routeSchemaGraphKey(ctrl.schemaImports?.[route.ndjson], route.ndjson);
          const opaque = graph.routeSchemaSkips?.[exactKey] === "opaque" || route.schemaKinds?.ndjson === "opaque";
          const schema = opaque ? undefined : resolveExpanded(ctrl.schemaImports, route.ndjson);
          entries.set(`${owner}::ndjson`, {
            owner,
            boundary: "output",
            slot: "ndjson",
            symbol: route.ndjson,
            opaque,
            ...(schema === undefined ? {} : { schema }),
            ...(ctrl.file === undefined ? {} : { file: ctrl.file }),
          });
        }
        if (typeof route.sse === "string") {
          const exactKey = routeSchemaGraphKey(ctrl.schemaImports?.[route.sse], route.sse);
          const opaque = graph.routeSchemaSkips?.[exactKey] === "opaque" || route.schemaKinds?.sse === "opaque";
          const schema = opaque ? undefined : resolveExpanded(ctrl.schemaImports, route.sse);
          entries.set(`${owner}::sse`, {
            owner,
            boundary: "output",
            slot: "sse",
            symbol: route.sse,
            opaque,
            ...(schema === undefined ? {} : { schema }),
            ...(ctrl.file === undefined ? {} : { file: ctrl.file }),
          });
        } else if (route.sse && typeof route.sse === "object") {
          for (const [eventName, sym] of Object.entries(route.sse)) {
            const exactKey = routeSchemaGraphKey(ctrl.schemaImports?.[sym], sym);
            const opaque = graph.routeSchemaSkips?.[exactKey] === "opaque";
            const schema = opaque ? undefined : resolveExpanded(ctrl.schemaImports, sym);
            entries.set(`${owner}::sse.${eventName}`, {
              owner,
              boundary: "output",
              slot: `sse.${eventName}`,
              symbol: sym,
              opaque,
              ...(schema === undefined ? {} : { schema }),
              ...(ctrl.file === undefined ? {} : { file: ctrl.file }),
            });
          }
        }
      }
    }

    for (const cmd of mod.commands) {
      const owner = `command:${mod.name}.${cmd.name}`;
      for (const field of ["input", "output"] as const) {
        const sym = cmd[field];
        if (!sym) continue;
        const exactKey = routeSchemaGraphKey(cmd.schemaImports?.[sym], sym);
        const opaque = graph.routeSchemaSkips?.[exactKey] === "opaque";
        const schema = opaque ? undefined : resolveExpanded(cmd.schemaImports, sym);
        entries.set(`${owner}::${field}`, {
          owner,
          boundary: field,
          slot: field,
          symbol: sym,
          opaque,
          ...(schema === undefined ? {} : { schema }),
          file: cmd.file ?? mod.file,
        });
      }
    }

    for (const job of mod.jobs ?? []) {
      const owner = `job:${mod.name}.${job.name}`;
      for (const field of ["input", "output"] as const) {
        const sym = job[field];
        if (!sym) continue;
        const opaque = job.schemaKinds?.[field] === "opaque";
        const schema = opaque ? undefined : resolveExpanded(job.schemaImports, sym);
        entries.set(`${owner}::${field}`, {
          owner,
          boundary: field,
          slot: field,
          symbol: sym,
          opaque,
          ...(schema === undefined ? {} : { schema }),
          ...(job.file ? { file: job.file } : { file: mod.file }),
        });
      }
    }
  }
  return entries;
}

export function checkSchemaContractRatchet(
  baseGraph: ApplicationGraph,
  currentGraph: ApplicationGraph,
  waivedOwners: ReadonlySet<string> = new Set(),
): Diagnostic[] {
  const diagnostics: Diagnostic[] = [];
  const baseMap = collectGraphBoundarySchemas(baseGraph);
  const currMap = collectGraphBoundarySchemas(currentGraph);

  const activeOwners = new Set<string>();
  for (const mod of currentGraph.modules) {
    for (const ctrl of mod.controllers) {
      for (const route of ctrl.routes) {
        activeOwners.add(`${route.method} ${joinRoutePaths(ctrl.path, route.path)}`);
      }
    }
    for (const cmd of mod.commands) {
      activeOwners.add(`command:${mod.name}.${cmd.name}`);
    }
    for (const job of mod.jobs ?? []) {
      activeOwners.add(`job:${mod.name}.${job.name}`);
    }
  }

  for (const [key, baseEntry] of baseMap.entries()) {
    if (!activeOwners.has(baseEntry.owner) || waivedOwners.has(baseEntry.owner)) continue;
    const currEntry = currMap.get(key);
    if (!currEntry) {
      diagnostics.push({
        severity: "error",
        code: "ratchet-schema-contract-weakened",
        errorCode: "SC4234",
        ...(baseEntry.file === undefined ? {} : { file: baseEntry.file }),
        message: `Contract ratchet rejected removal of ${baseEntry.slot} schema "${baseEntry.symbol}" on ${baseEntry.owner}.`,
        suggestion: "Keep the declared boundary schema intact or evolve via a versioned endpoint.",
      });
      continue;
    }

    if (!baseEntry.opaque && currEntry.opaque) {
      diagnostics.push({
        severity: "error",
        code: "ratchet-schema-contract-weakened",
        errorCode: "SC4234",
        ...(currEntry.file === undefined ? {} : { file: currEntry.file }),
        message: `Contract ratchet rejected widening ${baseEntry.slot} schema "${baseEntry.symbol}" on ${baseEntry.owner} to opaque Type.Any / Type.Unknown.`,
        suggestion: "Preserve concrete field contracts instead of bypassing validation with opaque schemas.",
      });
      continue;
    }

    if (baseEntry.schema && currEntry.schema) {
      const findings = detectSchemaContractWeakening(
        baseEntry.owner,
        baseEntry.boundary,
        currEntry.symbol,
        baseEntry.schema,
        currEntry.schema,
        "/",
        currEntry.file,
      );
      for (const finding of findings) {
        diagnostics.push({
          severity: "error",
          code: "ratchet-schema-contract-weakened",
          errorCode: "SC4234",
          ...(finding.file === undefined ? {} : { file: finding.file }),
          message: `Contract ratchet rejected weakening on ${finding.owner} (${baseEntry.slot} ${finding.schemaSymbol} at ${finding.jsonPath}): ${finding.reason}.`,
          suggestion: "Keep existing schema constraints or introduce a versioned contract.",
        });
      }
    }
  }

  return diagnostics;
}

export function checkAotCoverageRatchet(
  baseCoverage: AotCoverageReport,
  currentCoverage: AotCoverageReport,
  waivedOwners: ReadonlySet<string> = new Set(),
): Diagnostic[] {
  const diagnostics: Diagnostic[] = [];
  const baseRoutes = new Map(baseCoverage.routes.map((r) => [`${r.method} ${r.path}`, r]));
  const baseJobs = new Map(baseCoverage.jobs.map((j) => [`job:${j.module}.${j.job}`, j]));

  for (const currRoute of currentCoverage.routes) {
    const owner = `${currRoute.method} ${currRoute.path}`;
    if (waivedOwners.has(owner)) continue;
    const baseRoute = baseRoutes.get(owner);
    if (!baseRoute) continue;

    const baseRouteFallbackBoundaries = new Set(baseRoute.fallbacks.map((f) => f.boundary));
    const newRouteFallbacks = currRoute.fallbacks.filter((f) => !baseRouteFallbackBoundaries.has(f.boundary));
    if (newRouteFallbacks.length > 0) {
      const reasons = newRouteFallbacks.map((f) => `${f.boundary}:${f.reason}`).join(", ");
      diagnostics.push({
        severity: "error",
        code: "ratchet-aot-coverage-regressed",
        errorCode: "SC4235",
        message: `AOT ratchet rejected regression on ${owner}: static AOT boundary fell back to runtime interpreter (${reasons}).`,
        suggestion: "Use statically compilable TypeBox constructs instead of runtime codecs or unresolved dynamic schemas.",
      });
    }

    if (baseRoute.executionMode === "direct" && currRoute.executionMode === "pipeline") {
      diagnostics.push({
        severity: "error",
        code: "ratchet-aot-coverage-regressed",
        errorCode: "SC4235",
        message: `AOT ratchet rejected execution regression on ${owner}: zero-overhead "direct" invoker regressed to "pipeline" (${currRoute.pipelineReasons.join(", ")}).`,
        suggestion: "Restore direct AOT invoker eligibility or document an explicit waiver.",
      });
    }

    if (
      baseRoute.serializerTrustMode !== "manual-trusted"
      && currRoute.serializerTrustMode === "manual-trusted"
    ) {
      diagnostics.push({
        severity: "error",
        code: "ratchet-aot-coverage-regressed",
        errorCode: "SC4235",
        message: `AOT ratchet rejected unproved manual contract.response = "trusted-json" on ${owner} (was "${baseRoute.serializerTrustMode ?? "strict"}").`,
        suggestion: "Rely on DataCatalogDocument field-level auto-promotion instead of adding manual trusted-json axioms.",
      });
    }
  }

  for (const currJob of currentCoverage.jobs) {
    const owner = `job:${currJob.module}.${currJob.job}`;
    if (waivedOwners.has(owner)) continue;
    const baseJob = baseJobs.get(owner);
    if (!baseJob) continue;
    const baseJobFallbackBoundaries = new Set(baseJob.fallbacks.map((f) => f.boundary));
    const newJobFallbacks = currJob.fallbacks.filter((f) => !baseJobFallbackBoundaries.has(f.boundary));
    if (newJobFallbacks.length > 0) {
      const reasons = newJobFallbacks.map((f) => `${f.boundary}:${f.reason}`).join(", ");
      diagnostics.push({
        severity: "error",
        code: "ratchet-aot-coverage-regressed",
        errorCode: "SC4235",
        message: `AOT ratchet rejected regression on ${owner}: static AOT job validator fell back to runtime interpreter (${reasons}).`,
        suggestion: "Keep job input/output schemas statically compilable.",
      });
    }
  }

  let baseNonWaivedFallbacks = 0;
  for (const baseRoute of baseCoverage.routes) {
    if (!waivedOwners.has(`${baseRoute.method} ${baseRoute.path}`)) {
      baseNonWaivedFallbacks += baseRoute.fallbacks.length;
    }
  }
  for (const baseJob of baseCoverage.jobs) {
    if (!waivedOwners.has(`job:${baseJob.module}.${baseJob.job}`)) {
      baseNonWaivedFallbacks += baseJob.fallbacks.length;
    }
  }

  let currNonWaivedFallbacks = 0;
  for (const currRoute of currentCoverage.routes) {
    if (!waivedOwners.has(`${currRoute.method} ${currRoute.path}`)) {
      currNonWaivedFallbacks += currRoute.fallbacks.length;
    }
  }
  for (const currJob of currentCoverage.jobs) {
    if (!waivedOwners.has(`job:${currJob.module}.${currJob.job}`)) {
      currNonWaivedFallbacks += currJob.fallbacks.length;
    }
  }

  if (currNonWaivedFallbacks > baseNonWaivedFallbacks) {
    for (const currRoute of currentCoverage.routes) {
      const owner = `${currRoute.method} ${currRoute.path}`;
      if (waivedOwners.has(owner) || baseRoutes.has(owner) || currRoute.fallbacks.length === 0) continue;
      const reasons = currRoute.fallbacks.map((f) => `${f.boundary}:${f.reason}`).join(", ");
      diagnostics.push({
        severity: "error",
        code: "ratchet-aot-coverage-regressed",
        errorCode: "SC4235",
        message: `AOT ratchet rejected newly added route ${owner} introducing runtime fallback(s) (${reasons}); total non-waived fallbacks rose from ${String(baseNonWaivedFallbacks)} to ${String(currNonWaivedFallbacks)}.`,
        suggestion: "Use statically compilable TypeBox constructs on new routes so net AOT fallback count never increases (preserving publishAot: true / native-aot eligibility).",
      });
    }
    for (const currJob of currentCoverage.jobs) {
      const owner = `job:${currJob.module}.${currJob.job}`;
      if (waivedOwners.has(owner) || baseJobs.has(owner) || currJob.fallbacks.length === 0) continue;
      const reasons = currJob.fallbacks.map((f) => `${f.boundary}:${f.reason}`).join(", ");
      diagnostics.push({
        severity: "error",
        code: "ratchet-aot-coverage-regressed",
        errorCode: "SC4235",
        message: `AOT ratchet rejected newly added job ${owner} introducing runtime fallback(s) (${reasons}); total non-waived fallbacks rose from ${String(baseNonWaivedFallbacks)} to ${String(currNonWaivedFallbacks)}.`,
        suggestion: "Use statically compilable TypeBox schemas on new jobs so net AOT fallback count never increases.",
      });
    }
  }

  return diagnostics;
}

function stripCommentsForTestScan(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/(^|[^:\\])\/\/.*$/gm, "$1");
}

function countTestAssertionsAndSkips(source: string): { assertions: number; skips: number } {
  const clean = stripCommentsForTestScan(source);
  const assertionMatches = clean.match(/\b(?:expect|expectTypeOf|assert)\s*\(/g);
  const skipMatches = clean.match(/\b(?:test|it|describe)\s*\.\s*(?:skip|todo|only)\s*\(/g);
  return {
    assertions: assertionMatches?.length ?? 0,
    skips: skipMatches?.length ?? 0,
  };
}

/**
 * Governance Ratchet: prevents AI or contributors from weakening compiler/tsconfig
 * gates, mutating historical SQL migrations, adding suppression escape hatches,
 * widening route/job contracts (`SC4234`), regressing AOT coverage or adding manual
 * `trusted-json` axioms (`SC4235`), or deleting/skipping test assertions (`SC4236`).
 */
export function checkGovernanceRatchet(input: GovernanceRatchetInput): GovernanceRatchetResult {
  const diagnostics: Diagnostic[] = [];

  if (input.baseConfigSource !== undefined && input.currentConfigSource !== undefined) {
    const base = input.baseConfigSource;
    const curr = input.currentConfigSource;

    const baseGov = parseConfigProfile(base);
    const currGov = parseConfigProfile(curr);
    if (baseGov && currGov && GOVERNANCE_RANK[currGov] < GOVERNANCE_RANK[baseGov]) {
      diagnostics.push({
        severity: "error",
        code: "ratchet-governance-downgrade",
        errorCode: "SC4230",
        file: "supacloud.config.ts",
        message: `Governance ratchet rejected downgrade of governance tier from "${baseGov}" to "${currGov}".`,
        suggestion: "Fix the underlying diagnostics instead of lowering the governance profile.",
      });
    } else if (baseGov && !currGov) {
      diagnostics.push({
        severity: "error",
        code: "ratchet-governance-downgrade",
        errorCode: "SC4230",
        file: "supacloud.config.ts",
        message: `Governance ratchet rejected removal of governance tier "${baseGov}".`,
        suggestion: "Keep the configured governance tier intact.",
      });
    }

    for (const flag of ["strict", "disallowControllerDirectDb", "requireRouteContracts", "detectOrphanModules"] as const) {
      const baseVal = parseBooleanSetting(base, flag);
      const currVal = parseBooleanSetting(curr, flag);
      if (baseVal !== false && currVal === false) {
        diagnostics.push({
          severity: "error",
          code: "ratchet-governance-downgrade",
          errorCode: "SC4230",
          file: "supacloud.config.ts",
          message: `Governance ratchet rejected setting ${flag}: false (previously ${baseVal === undefined ? "enabled by default" : "true"}).`,
          suggestion: `Restore ${flag} and resolve the compiler diagnostic at its source.`,
        });
      }
    }
    if (
      parseBooleanSetting(base, "strictExplicitAspectOrder") === true
      && parseBooleanSetting(curr, "strictExplicitAspectOrder") !== true
    ) {
      diagnostics.push({
        severity: "error",
        code: "ratchet-governance-downgrade",
        errorCode: "SC4230",
        file: "supacloud.config.ts",
        message: "Governance ratchet rejected disabling strictExplicitAspectOrder.",
        suggestion: "Keep strictExplicitAspectOrder enabled instead of downgrading SC4038 to warnings.",
      });
    }

    const basePublishAotMatch = /\bpublishAot\s*:\s*(true|false|["']compatible["'])/.exec(base)?.[1];
    const currPublishAotMatch = /\bpublishAot\s*:\s*(true|false|["']compatible["'])/.exec(curr)?.[1];
    const baseAotProfile = /\baotProfile\s*:\s*["'](compatible|aot-compatible|balanced|strict)["']/.exec(base)?.[1];
    const currAotProfile = /\baotProfile\s*:\s*["'](compatible|aot-compatible|balanced|strict)["']/.exec(curr)?.[1];
    const rankOfAotSetting = (
      publishAotToken: string | undefined,
      profileToken: string | undefined,
    ): { readonly rank: number; readonly label: string } | undefined => {
      if (profileToken === "strict" || publishAotToken === "true") {
        return { rank: 3, label: "strict" };
      }
      if (profileToken === "aot-compatible" || publishAotToken === '"compatible"' || publishAotToken === "'compatible'") {
        return { rank: 2, label: "aot-compatible" };
      }
      if (profileToken === "compatible" || profileToken === "balanced" || publishAotToken === "false") {
        return { rank: 1, label: profileToken ?? "compatible" };
      }
      return undefined;
    };
    const baseAotRank = rankOfAotSetting(basePublishAotMatch, baseAotProfile);
    const currAotRank = rankOfAotSetting(currPublishAotMatch, currAotProfile);
    if (baseAotRank !== undefined && baseAotRank.rank >= 2 && (currAotRank?.rank ?? 0) < baseAotRank.rank) {
      diagnostics.push({
        severity: "error",
        code: "ratchet-governance-downgrade",
        errorCode: "SC4230",
        file: "supacloud.config.ts",
        message: `Governance ratchet rejected downgrade of publishAot / aotProfile from "${baseAotRank.label}" to "${currAotRank?.label ?? "(removed)"}".`,
        suggestion: `Keep publishAot / aotProfile at "${baseAotRank.label}" or higher (compatible -> aot-compatible -> strict) and resolve AOT compatibility diagnostics instead of lowering the mode.`,
      });
    }
    for (const aotFlag of ["pureAot", "requireStaticAot", "warnOnAotFallback"] as const) {
      if (parseBooleanSetting(base, aotFlag) === true && parseBooleanSetting(curr, aotFlag) !== true) {
        diagnostics.push({
          severity: "error",
          code: "ratchet-governance-downgrade",
          errorCode: "SC4230",
          file: "supacloud.config.ts",
          message: `Governance ratchet rejected disabling ${aotFlag}.`,
          suggestion: `Keep ${aotFlag}: true and fix static AOT compatibility issues at their source.`,
        });
      }
    }

    const baseDbMode = parseDbGovernanceField(base, "mode");
    const currDbMode = parseDbGovernanceField(curr, "mode");
    if (baseDbMode && (!currDbMode || (DB_MODE_RANK[currDbMode] ?? 0) < (DB_MODE_RANK[baseDbMode] ?? 0))) {
      diagnostics.push({
        severity: "error",
        code: "ratchet-governance-downgrade",
        errorCode: "SC4230",
        file: "supacloud.config.ts",
        message: `Governance ratchet rejected downgrade of databaseGovernance.mode from "${baseDbMode}" to "${currDbMode ?? "(removed)"}".`,
        suggestion: "Restore databaseGovernance.mode and align database source contracts.",
      });
    }

    const baseOwnership = parseDbGovernanceField(base, "ownership");
    const currOwnership = parseDbGovernanceField(curr, "ownership");
    if (baseOwnership && (!currOwnership || (DB_OWNERSHIP_RANK[currOwnership] ?? 0) < (DB_OWNERSHIP_RANK[baseOwnership] ?? 0))) {
      diagnostics.push({
        severity: "error",
        code: "ratchet-governance-downgrade",
        errorCode: "SC4230",
        file: "supacloud.config.ts",
        message: `Governance ratchet rejected downgrade of databaseGovernance.ownership from "${baseOwnership}" to "${currOwnership ?? "(removed)"}".`,
        suggestion: "Adopt operationOwnership declarations instead of weakening ownership enforcement.",
      });
    }

    const baseTree = parseSupacloudConfigTree(base);
    const currTree = parseSupacloudConfigTree(curr);

    const baseArch = hasNonEmptyArraySetting(base, "architectureRules");
    const currArch = hasNonEmptyArraySetting(curr, "architectureRules");
    if (baseArch.present && !baseArch.empty && (!currArch.present || currArch.empty)) {
      diagnostics.push({
        severity: "error",
        code: "ratchet-governance-downgrade",
        errorCode: "SC4230",
        file: "supacloud.config.ts",
        message: "Governance ratchet rejected removal or clearing of architectureRules.",
        suggestion: "Keep architectureRules enabled and fix module/layer violations.",
      });
    } else if (baseTree && currTree) {
      const baseRules = astArrayOf(baseTree.get("architectureRules")) ?? [];
      const currRules = astArrayOf(currTree.get("architectureRules")) ?? [];
      if (baseRules.length > 0 && currRules.length > 0) {
        const currById = new Map<string, ReadonlyMap<string, ConfigAstNode>>();
        for (const item of currRules) {
          const obj = astObjectOf(item);
          const id = astStringOf(obj?.get("id"));
          if (obj && id) currById.set(id, obj);
        }
        for (const item of baseRules) {
          const obj = astObjectOf(item);
          const id = astStringOf(obj?.get("id"));
          if (!obj || !id) continue;
          const currObj = currById.get(id);
          if (!currObj) {
            diagnostics.push({
              severity: "error",
              code: "ratchet-governance-downgrade",
              errorCode: "SC4230",
              file: "supacloud.config.ts",
              message: `Governance ratchet rejected removal of architectureRules entry "${id}".`,
              suggestion: "Keep existing architectureRules entries active and resolve violations at their source.",
            });
            continue;
          }
          const baseSev = astStringOf(obj.get("severity")) ?? "error";
          const currSev = astStringOf(currObj.get("severity")) ?? "error";
          if (baseSev === "error" && currSev === "warn") {
            diagnostics.push({
              severity: "error",
              code: "ratchet-governance-downgrade",
              errorCode: "SC4230",
              file: "supacloud.config.ts",
              message: `Governance ratchet rejected severity downgrade of architectureRules entry "${id}" from "error" to "warn".`,
              suggestion: "Keep error-level enforcement on existing architectureRules entries.",
            });
          }
          if (astStringOf(obj.get("kind")) === "can-only-be-used-from") {
            for (const targetKey of ["targetModules", "targetTokens"] as const) {
              const bSet = astStringSetOf(obj.get(targetKey));
              if (!bSet || bSet.size === 0) continue;
              const cSet = astStringSetOf(currObj.get(targetKey));
              for (const item of bSet) {
                if (!cSet?.has(item)) {
                  diagnostics.push({
                    severity: "error",
                    code: "ratchet-governance-downgrade",
                    errorCode: "SC4230",
                    file: "supacloud.config.ts",
                    message: `Governance ratchet rejected removing "${item}" from ${targetKey} on can-only-be-used-from rule "${id}".`,
                    suggestion: "Preserve restricted target modules and tokens in can-only-be-used-from rules.",
                  });
                }
              }
            }
            const bPat = astStringOf(obj.get("targetImportPattern"));
            if (bPat !== undefined && astStringOf(currObj.get("targetImportPattern")) !== bPat) {
              diagnostics.push({
                severity: "error",
                code: "ratchet-governance-downgrade",
                errorCode: "SC4230",
                file: "supacloud.config.ts",
                message: `Governance ratchet rejected altering or removing targetImportPattern on can-only-be-used-from rule "${id}".`,
                suggestion: "Preserve targetImportPattern on existing can-only-be-used-from rules.",
              });
            }
            for (const allowKey of ["allowedModules", "allowedTags"] as const) {
              const bAllow = astStringSetOf(obj.get(allowKey));
              if (!bAllow || bAllow.size === 0) continue;
              const cAllow = astStringSetOf(currObj.get(allowKey));
              for (const added of cAllow ?? []) {
                if (!bAllow.has(added)) {
                  diagnostics.push({
                    severity: "error",
                    code: "ratchet-governance-downgrade",
                    errorCode: "SC4230",
                    file: "supacloud.config.ts",
                    message: `Governance ratchet rejected widening ${allowKey} with "${added}" on can-only-be-used-from rule "${id}".`,
                    suggestion: "Keep caller allowlists narrow instead of widening access to restricted internals.",
                  });
                }
              }
            }
          }
          if (astStringOf(obj.get("kind")) === "cannot-be-used-from") {
            for (const reqKey of ["targetModules", "targetTokens", "forbiddenModules", "forbiddenTags"] as const) {
              const bSet = astStringSetOf(obj.get(reqKey));
              if (!bSet || bSet.size === 0) continue;
              const cSet = astStringSetOf(currObj.get(reqKey));
              for (const item of bSet) {
                if (!cSet?.has(item)) {
                  diagnostics.push({
                    severity: "error",
                    code: "ratchet-governance-downgrade",
                    errorCode: "SC4230",
                    file: "supacloud.config.ts",
                    message: `Governance ratchet rejected removing "${item}" from ${reqKey} on cannot-be-used-from rule "${id}".`,
                    suggestion: "Preserve restricted targets and forbidden callers in cannot-be-used-from rules.",
                  });
                }
              }
            }
            const bPat = astStringOf(obj.get("targetImportPattern"));
            if (bPat !== undefined && astStringOf(currObj.get("targetImportPattern")) !== bPat) {
              diagnostics.push({
                severity: "error",
                code: "ratchet-governance-downgrade",
                errorCode: "SC4230",
                file: "supacloud.config.ts",
                message: `Governance ratchet rejected altering or removing targetImportPattern on cannot-be-used-from rule "${id}".`,
                suggestion: "Preserve targetImportPattern on existing cannot-be-used-from rules.",
              });
            }
          }
          if (astStringOf(obj.get("kind")) === "layer-architecture") {
            if (astBooleanOf(obj.get("allowSameLayer")) === false && astBooleanOf(currObj.get("allowSameLayer")) !== false) {
              diagnostics.push({
                severity: "error",
                code: "ratchet-governance-downgrade",
                errorCode: "SC4230",
                file: "supacloud.config.ts",
                message: `Governance ratchet rejected relaxing allowSameLayer: false on layer-architecture rule "${id}".`,
                suggestion: "Keep intra-layer isolation intact on existing layer-architecture rules.",
              });
            }
            if (
              astBooleanOf(obj.get("requireAllModulesLayered")) === true
              && astBooleanOf(currObj.get("requireAllModulesLayered")) !== true
            ) {
              diagnostics.push({
                severity: "error",
                code: "ratchet-governance-downgrade",
                errorCode: "SC4230",
                file: "supacloud.config.ts",
                message: `Governance ratchet rejected disabling requireAllModulesLayered on layer-architecture rule "${id}".`,
                suggestion: "Assign new modules to an architectural layer instead of disabling requireAllModulesLayered.",
              });
            }
            const baseExcluded = astStringSetOf(obj.get("excludeModules")) ?? new Set<string>();
            const currExcluded = astStringSetOf(currObj.get("excludeModules")) ?? new Set<string>();
            for (const addedExcl of currExcluded) {
              if (!baseExcluded.has(addedExcl)) {
                diagnostics.push({
                  severity: "error",
                  code: "ratchet-governance-downgrade",
                  errorCode: "SC4230",
                  file: "supacloud.config.ts",
                  message: `Governance ratchet rejected widening excludeModules with "${addedExcl}" on layer-architecture rule "${id}".`,
                  suggestion: "Assign modules to a declared layer instead of exempting them via excludeModules.",
                });
              }
            }
            const baseLayers = astArrayOf(obj.get("layers")) ?? [];
            const currLayers = astArrayOf(currObj.get("layers")) ?? [];
            const currLayerByName = new Map<string, ReadonlyMap<string, ConfigAstNode>>();
            for (const lNode of currLayers) {
              const lObj = astObjectOf(lNode);
              const lName = astStringOf(lObj?.get("name"));
              if (lObj && lName) currLayerByName.set(lName, lObj);
            }
            for (const bNode of baseLayers) {
              const bLayer = astObjectOf(bNode);
              const lName = astStringOf(bLayer?.get("name"));
              if (!bLayer || !lName) continue;
              const cLayer = currLayerByName.get(lName);
              if (!cLayer) {
                diagnostics.push({
                  severity: "error",
                  code: "ratchet-governance-downgrade",
                  errorCode: "SC4230",
                  file: "supacloud.config.ts",
                  message: `Governance ratchet rejected removing layer "${lName}" from layer-architecture rule "${id}".`,
                  suggestion: "Preserve existing architectural layers and resolve cross-layer dependencies cleanly.",
                });
                continue;
              }
              const bAllowed = astStringSetOf(bLayer.get("mayDependOnLayers")) ?? new Set<string>();
              const cAllowed = astStringSetOf(cLayer.get("mayDependOnLayers")) ?? new Set<string>();
              for (const addedLayer of cAllowed) {
                if (!bAllowed.has(addedLayer)) {
                  diagnostics.push({
                    severity: "error",
                    code: "ratchet-governance-downgrade",
                    errorCode: "SC4230",
                    file: "supacloud.config.ts",
                    message: `Governance ratchet rejected widening layer "${lName}" mayDependOnLayers with "${addedLayer}" on rule "${id}".`,
                    suggestion: "Keep layer dependency edges acyclic and narrow instead of adding upward layer edges.",
                  });
                }
              }
            }
          }
          if (astStringOf(obj.get("kind")) === "code-metrics") {
            const baseThresh = astObjectOf(obj.get("thresholds"));
            const currThresh = astObjectOf(currObj.get("thresholds"));
            if (baseThresh && baseThresh.size > 0) {
              if (!currThresh || currThresh.size === 0) {
                diagnostics.push({
                  severity: "error",
                  code: "ratchet-governance-downgrade",
                  errorCode: "SC4230",
                  file: "supacloud.config.ts",
                  message: `Governance ratchet rejected removal of code-metrics thresholds on architectureRules entry "${id}".`,
                  suggestion: "Preserve or tighten AST code metrics thresholds instead of relaxing them.",
                });
              } else {
                for (const [tKey, bVal] of baseThresh.entries()) {
                  const bNum = astNumberOf(bVal);
                  if (bNum === undefined) continue;
                  const cNum = astNumberOf(currThresh.get(tKey));
                  if (cNum === undefined || cNum > bNum) {
                    diagnostics.push({
                      severity: "error",
                      code: "ratchet-governance-downgrade",
                      errorCode: "SC4230",
                      file: "supacloud.config.ts",
                      message: `Governance ratchet rejected relaxing code-metrics threshold ${tKey} on architectureRules entry "${id}" (${bNum} -> ${cNum ?? "removed"}).`,
                      suggestion: "Preserve or tighten AST code metrics thresholds instead of raising limits.",
                    });
                  }
                }
              }
            }
          }
          if (astStringOf(obj.get("kind")) === "implement-contract") {
            const bTarget = astStringOf(obj.get("target"));
            const cTarget = astStringOf(currObj.get("target"));
            if (bTarget !== undefined && bTarget !== cTarget) {
              diagnostics.push({
                severity: "error",
                code: "ratchet-governance-downgrade",
                errorCode: "SC4230",
                file: "supacloud.config.ts",
                message: `Governance ratchet rejected altering target on implement-contract rule "${id}" ("${bTarget}" -> "${cTarget ?? "removed"}").`,
                suggestion: "Preserve target on existing implement-contract rules.",
              });
            }
            const bPat = astStringOf(obj.get("classNamePattern"));
            if (bPat === undefined && astStringOf(currObj.get("classNamePattern")) !== undefined) {
              diagnostics.push({
                severity: "error",
                code: "ratchet-governance-downgrade",
                errorCode: "SC4230",
                file: "supacloud.config.ts",
                message: `Governance ratchet rejected narrowing implement-contract rule "${id}" with a new classNamePattern filter.`,
                suggestion: "Apply classNamePattern only on newly introduced rules instead of narrowing existing global contract rules.",
              });
            } else if (bPat !== undefined && astStringOf(currObj.get("classNamePattern")) !== bPat) {
              diagnostics.push({
                severity: "error",
                code: "ratchet-governance-downgrade",
                errorCode: "SC4230",
                file: "supacloud.config.ts",
                message: `Governance ratchet rejected altering classNamePattern on implement-contract rule "${id}".`,
                suggestion: "Preserve classNamePattern on existing implement-contract rules.",
              });
            }
            for (const reqKey of ["requireImplements", "requireExtends"] as const) {
              const bSet = astStringSetOf(obj.get(reqKey));
              if (!bSet || bSet.size === 0) continue;
              const cSet = astStringSetOf(currObj.get(reqKey));
              for (const item of bSet) {
                if (!cSet?.has(item)) {
                  diagnostics.push({
                    severity: "error",
                    code: "ratchet-governance-downgrade",
                    errorCode: "SC4230",
                    file: "supacloud.config.ts",
                    message: `Governance ratchet rejected removing "${item}" from ${reqKey} on implement-contract rule "${id}".`,
                    suggestion: "Preserve required interfaces and base classes in implement-contract rules.",
                  });
                }
              }
            }
          }
          if (astStringOf(obj.get("kind")) === "forbid-legacy-aot-packages") {
            if (astBooleanOf(obj.get("forbidCjsSyntax")) !== false && astBooleanOf(currObj.get("forbidCjsSyntax")) === false) {
              diagnostics.push({
                severity: "error",
                code: "ratchet-governance-downgrade",
                errorCode: "SC4230",
                file: "supacloud.config.ts",
                message: `Governance ratchet rejected setting forbidCjsSyntax: false on forbid-legacy-aot-packages rule "${id}".`,
                suggestion: "Keep forbidCjsSyntax enabled and migrate files to Pure ESM.",
              });
            }
            for (const allowKey of ["allowPackages", "allowModules"] as const) {
              const bSet = astStringSetOf(obj.get(allowKey)) ?? new Set<string>();
              const cSet = astStringSetOf(currObj.get(allowKey)) ?? new Set<string>();
              for (const added of cSet) {
                if (!bSet.has(added)) {
                  diagnostics.push({
                    severity: "error",
                    code: "ratchet-governance-downgrade",
                    errorCode: "SC4230",
                    file: "supacloud.config.ts",
                    message: `Governance ratchet rejected adding "${added}" to ${allowKey} on forbid-legacy-aot-packages rule "${id}".`,
                    suggestion: "Migrate away from legacy packages instead of widening AOT exemptions.",
                  });
                }
              }
            }
          }
          if (astStringOf(obj.get("kind")) === "require-monomorphic-aot-shapes") {
            for (const shapeKey of ["checkDeleteOperator", "checkReturnFieldOrder"] as const) {
              if (astBooleanOf(obj.get(shapeKey)) !== false && astBooleanOf(currObj.get(shapeKey)) === false) {
                diagnostics.push({
                  severity: "error",
                  code: "ratchet-governance-downgrade",
                  errorCode: "SC4230",
                  file: "supacloud.config.ts",
                  message: `Governance ratchet rejected setting ${shapeKey}: false on require-monomorphic-aot-shapes rule "${id}".`,
                  suggestion: `Keep ${shapeKey} enabled and preserve monomorphic object shapes.`,
                });
              }
            }
          }
        }
      }
    }

    const baseAspects = hasDefaultAspectsSetting(base);
    const currAspects = hasDefaultAspectsSetting(curr);
    if (baseAspects.present && !baseAspects.empty && (!currAspects.present || currAspects.empty)) {
      diagnostics.push({
        severity: "error",
        code: "ratchet-governance-downgrade",
        errorCode: "SC4230",
        file: "supacloud.config.ts",
        message: "Governance ratchet rejected removal or clearing of defaultAspects.",
        suggestion: "Use explicit skipAspects: [{ name, reason }] on specific operations instead of removing project defaultAspects.",
      });
    } else if (baseTree && currTree) {
      const baseDefObj = astObjectOf(baseTree.get("defaultAspects"));
      const currDefObj = astObjectOf(currTree.get("defaultAspects"));
      if (baseDefObj && currDefObj) {
        for (const boundary of ["route", "command", "job"] as const) {
          const baseList = astArrayOf(baseDefObj.get(boundary)) ?? [];
          if (baseList.length === 0) continue;
          const currList = astArrayOf(currDefObj.get(boundary)) ?? [];
          const currNames = new Set(
            currList.map((item) => astStringOf(astObjectOf(item)?.get("name"))).filter((s): s is string => Boolean(s)),
          );
          for (const item of baseList) {
            const name = astStringOf(astObjectOf(item)?.get("name"));
            if (name && !currNames.has(name)) {
              diagnostics.push({
                severity: "error",
                code: "ratchet-governance-downgrade",
                errorCode: "SC4230",
                file: "supacloud.config.ts",
                message: `Governance ratchet rejected removal of defaultAspects.${boundary} aspect "${name}".`,
                suggestion: "Use audited skipAspects: [{ name, reason }] on specific operations instead of deleting project defaultAspects entries.",
              });
            }
          }
        }
      }
    }

    const baseFabrics = hasNonEmptyArraySetting(base, "fabrics");
    const currFabrics = hasNonEmptyArraySetting(curr, "fabrics");
    if (baseFabrics.present && !baseFabrics.empty && (!currFabrics.present || currFabrics.empty)) {
      diagnostics.push({
        severity: "error",
        code: "ratchet-governance-downgrade",
        errorCode: "SC4230",
        file: "supacloud.config.ts",
        message: "Governance ratchet rejected removal or clearing of fabrics.",
        suggestion: "Keep compile-time fabrics enabled and use audited skipAspects: [{ name, reason }] for narrow exemptions.",
      });
    } else if (baseTree && currTree) {
      const baseFabList = astArrayOf(baseTree.get("fabrics")) ?? [];
      const currFabList = astArrayOf(currTree.get("fabrics")) ?? [];
      if (baseFabList.length > 0 && currFabList.length > 0) {
        const currFabById = new Map<string, ReadonlyMap<string, ConfigAstNode>>();
        for (const item of currFabList) {
          const obj = astObjectOf(item);
          const id = astStringOf(obj?.get("id"));
          if (obj && id) currFabById.set(id, obj);
        }
        for (const item of baseFabList) {
          const baseFabObj = astObjectOf(item);
          const fabId = astStringOf(baseFabObj?.get("id"));
          if (!baseFabObj || !fabId) continue;
          const currFabObj = currFabById.get(fabId);
          if (!currFabObj) {
            diagnostics.push({
              severity: "error",
              code: "ratchet-governance-downgrade",
              errorCode: "SC4230",
              file: "supacloud.config.ts",
              message: `Governance ratchet rejected removal of fabrics entry "${fabId}".`,
              suggestion: "Keep compile-time fabrics entries intact and fix violations at their source.",
            });
            continue;
          }
          const baseVerify = astObjectOf(baseFabObj.get("verify"));
          const currVerify = astObjectOf(currFabObj.get("verify"));
          if (baseVerify && baseVerify.size > 0) {
            if (!currVerify || currVerify.size === 0) {
              diagnostics.push({
                severity: "error",
                code: "ratchet-governance-downgrade",
                errorCode: "SC4230",
                file: "supacloud.config.ts",
                message: `Governance ratchet rejected removal of fabrics "${fabId}" verify contract.`,
                suggestion: "Preserve fabrics verify architecture rules.",
              });
            } else {
              compareVerifyObjectAst(`fabrics "${fabId}" verify`, baseVerify, currVerify, diagnostics);
            }
          }
          const baseWeave = astArrayOf(baseFabObj.get("weave")) ?? [];
          if (baseWeave.length > 0) {
            const currWeave = astArrayOf(currFabObj.get("weave")) ?? [];
            if (currWeave.length === 0) {
              diagnostics.push({
                severity: "error",
                code: "ratchet-governance-downgrade",
                errorCode: "SC4230",
                file: "supacloud.config.ts",
                message: `Governance ratchet rejected removal of fabrics "${fabId}" weave rules.`,
                suggestion: "Preserve fabrics weave rules and use audited skipAspects for narrow exemptions.",
              });
            } else {
              const weaveIdentity = (wObj: ReadonlyMap<string, ConfigAstNode>, idx: number): string => {
                const explicitId = astStringOf(wObj.get("id"));
                if (explicitId) return explicitId;
                const target = astStringOf(wObj.get("target")) ?? "?";
                const aspName = astStringOf(astObjectOf(wObj.get("aspect"))?.get("name")) ?? `#${String(idx)}`;
                return `${target}:${aspName}`;
              };
              const currWeaveKeys = new Set<string>();
              currWeave.forEach((w, idx) => {
                const wObj = astObjectOf(w);
                if (wObj) currWeaveKeys.add(weaveIdentity(wObj, idx));
              });
              baseWeave.forEach((w, idx) => {
                const wObj = astObjectOf(w);
                if (!wObj) return;
                const wKey = weaveIdentity(wObj, idx);
                if (!currWeaveKeys.has(wKey)) {
                  diagnostics.push({
                    severity: "error",
                    code: "ratchet-governance-downgrade",
                    errorCode: "SC4230",
                    file: "supacloud.config.ts",
                    message: `Governance ratchet rejected removal of weave rule "${wKey}" from fabrics "${fabId}".`,
                    suggestion: "Keep fabric weave rules intact and use audited skipAspects for narrow exemptions.",
                  });
                }
              });
            }
          }
        }
      }
    }

    const basePolicies = hasNonEmptyArraySetting(base, "aspectPolicies");
    const currPolicies = hasNonEmptyArraySetting(curr, "aspectPolicies");
    if (basePolicies.present && !basePolicies.empty && (!currPolicies.present || currPolicies.empty)) {
      diagnostics.push({
        severity: "error",
        code: "ratchet-governance-downgrade",
        errorCode: "SC4230",
        file: "supacloud.config.ts",
        message: "Governance ratchet rejected removal or clearing of aspectPolicies.",
        suggestion: "Keep declarative aspectPolicies intact and use audited skipAspects: [{ name, reason }] for narrow exemptions.",
      });
    } else if (baseTree && currTree) {
      const basePolList = astArrayOf(baseTree.get("aspectPolicies")) ?? [];
      const currPolList = astArrayOf(currTree.get("aspectPolicies")) ?? [];
      if (basePolList.length > 0 && currPolList.length > 0) {
        const currPolIds = new Set<string>();
        for (const item of currPolList) {
          const id = astStringOf(astObjectOf(item)?.get("id"));
          if (id) currPolIds.add(id);
        }
        for (const fabItem of astArrayOf(currTree.get("fabrics")) ?? []) {
          for (const wItem of astArrayOf(astObjectOf(fabItem)?.get("weave")) ?? []) {
            const wId = astStringOf(astObjectOf(wItem)?.get("id"));
            if (wId) currPolIds.add(wId);
          }
        }
        for (const item of basePolList) {
          const id = astStringOf(astObjectOf(item)?.get("id"));
          if (id && !currPolIds.has(id)) {
            diagnostics.push({
              severity: "error",
              code: "ratchet-governance-downgrade",
              errorCode: "SC4230",
              file: "supacloud.config.ts",
              message: `Governance ratchet rejected removal of aspectPolicies entry "${id}".`,
              suggestion: "Keep declarative aspectPolicies entries intact and use audited skipAspects for narrow exemptions.",
            });
          }
        }
      }
    }

    const baseAspectRules = hasNonEmptyObjectSetting(base, "aspectRules");
    const currAspectRules = hasNonEmptyObjectSetting(curr, "aspectRules");
    if (baseAspectRules.present && !baseAspectRules.empty && (!currAspectRules.present || currAspectRules.empty)) {
      diagnostics.push({
        severity: "error",
        code: "ratchet-governance-downgrade",
        errorCode: "SC4230",
        file: "supacloud.config.ts",
        message: "Governance ratchet rejected removal or clearing of aspectRules.",
        suggestion: "Preserve topological ordering and target eligibility constraints in aspectRules.",
      });
    } else if (baseTree && currTree) {
      const baseArObj = astObjectOf(baseTree.get("aspectRules"));
      const currArObj = astObjectOf(currTree.get("aspectRules"));
      if (baseArObj && currArObj && baseArObj.size > 0 && currArObj.size > 0) {
        for (const [aspectKey, baseRuleNode] of baseArObj.entries()) {
          const currRuleNode = currArObj.get(aspectKey);
          if (!currRuleNode) {
            diagnostics.push({
              severity: "error",
              code: "ratchet-governance-downgrade",
              errorCode: "SC4230",
              file: "supacloud.config.ts",
              message: `Governance ratchet rejected removal of aspectRules["${aspectKey}"].`,
              suggestion: "Preserve aspectRules entries for ordering, eligibility, prerequisites, and target contracts.",
            });
            continue;
          }
          const baseRuleObj = astObjectOf(baseRuleNode);
          const currRuleObj = astObjectOf(currRuleNode);
          if (baseRuleObj && currRuleObj) {
            for (const subKey of ["eligibility", "requireTargetContract", "requires", "before", "after", "conflictsWith"] as const) {
              if (baseRuleObj.has(subKey) && !currRuleObj.has(subKey)) {
                diagnostics.push({
                  severity: "error",
                  code: "ratchet-governance-downgrade",
                  errorCode: "SC4230",
                  file: "supacloud.config.ts",
                  message: `Governance ratchet rejected removal of aspectRules["${aspectKey}"].${subKey}.`,
                  suggestion: "Preserve aspectRules sub-constraints instead of weakening aspect governance.",
                });
              }
            }
          }
        }
      }
    }

    const baseContracts = hasNonEmptyArraySetting(base, "contracts");
    const currContracts = hasNonEmptyArraySetting(curr, "contracts");
    if (baseContracts.present && !baseContracts.empty && (!currContracts.present || currContracts.empty)) {
      diagnostics.push({
        severity: "error",
        code: "ratchet-governance-downgrade",
        errorCode: "SC4230",
        file: "supacloud.config.ts",
        message: "Governance ratchet rejected removal or clearing of compile-time contracts.",
        suggestion: "Preserve declarative contract validator specifications in supacloud.config.ts contracts.",
      });
    } else if (baseTree && currTree) {
      const baseContractsList = astArrayOf(baseTree.get("contracts"));
      const currContractsList = astArrayOf(currTree.get("contracts"));
      if (baseContractsList && currContractsList && baseContractsList.length > 0 && currContractsList.length > 0) {
        const indexValidators = (items: typeof baseContractsList) => {
          const map = new Map<string, NonNullable<ReturnType<typeof astObjectOf>>>();
          for (const item of items) {
            const obj = astObjectOf(item);
            const name = astStringOf(obj?.get("name"));
            if (obj && name) map.set(name, obj);
          }
          return map;
        };
        const baseValidators = indexValidators(baseContractsList);
        const currValidators = indexValidators(currContractsList);
        for (const [validatorName, baseValObj] of baseValidators.entries()) {
          const currValObj = currValidators.get(validatorName);
          if (!currValObj) {
            diagnostics.push({
              severity: "error",
              code: "ratchet-governance-downgrade",
              errorCode: "SC4230",
              file: "supacloud.config.ts",
              message: `Governance ratchet rejected removal of compile-time contract validator "${validatorName}" from contracts.`,
              suggestion: "Keep declared compile-time contract validators in supacloud.config.ts contracts.",
            });
            continue;
          }
          const baseFields = astArrayOf(baseValObj.get("fields"));
          const currFields = astArrayOf(currValObj.get("fields"));
          if (baseFields && currFields) {
            const currFieldMap = new Map<string, ReadonlyMap<string, ConfigAstNode>>();
            for (const f of currFields) {
              const fo = astObjectOf(f);
              const p = astStringOf(fo?.get("path"));
              if (fo && p) {
                const ph = astStringOf(fo.get("phase")) ?? "precondition";
                currFieldMap.set(`${ph}:${p}`, fo);
              }
            }
            for (const f of baseFields) {
              const baseFo = astObjectOf(f);
              const p = astStringOf(baseFo?.get("path"));
              if (!baseFo || !p) continue;
              const ph = astStringOf(baseFo.get("phase")) ?? "precondition";
              const currFo = currFieldMap.get(`${ph}:${p}`);
              if (!currFo) {
                diagnostics.push({
                  severity: "error",
                  code: "ratchet-governance-downgrade",
                  errorCode: "SC4230",
                  file: "supacloud.config.ts",
                  message: `Governance ratchet rejected removal of field "${p}" (${ph}) from compile-time contract validator "${validatorName}".`,
                  suggestion: "Preserve existing field rules in compile-time contract validators.",
                });
                continue;
              }
              for (const boolKey of ["required", "notEmpty", "trimmed", "integer", "positive", "nonNegative", "email", "uuid", "url", "phone", "uniqueItems"] as const) {
                if (astBooleanOf(baseFo.get(boolKey)) === true && astBooleanOf(currFo.get(boolKey)) !== true) {
                  diagnostics.push({
                    severity: "error",
                    code: "ratchet-governance-downgrade",
                    errorCode: "SC4230",
                    file: "supacloud.config.ts",
                    message: `Governance ratchet rejected disabling "${boolKey}" on field "${p}" in contract validator "${validatorName}".`,
                    suggestion: "Tighten or preserve existing contract field invariants instead of relaxing them.",
                  });
                }
              }
              for (const lowerKey of ["min", "exclusiveMin", "minLength"] as const) {
                const bNum = astNumberOf(baseFo.get(lowerKey));
                const cNum = astNumberOf(currFo.get(lowerKey));
                if (bNum !== undefined && (cNum === undefined || cNum < bNum)) {
                  diagnostics.push({
                    severity: "error",
                    code: "ratchet-governance-downgrade",
                    errorCode: "SC4230",
                    file: "supacloud.config.ts",
                    message: `Governance ratchet rejected lowering "${lowerKey}" on field "${p}" in contract validator "${validatorName}" (${bNum} -> ${cNum ?? "removed"}).`,
                    suggestion: "Preserve or raise lower-bound numeric/length constraints in compile-time contracts.",
                  });
                }
              }
              for (const upperKey of ["max", "exclusiveMax", "maxLength"] as const) {
                const bNum = astNumberOf(baseFo.get(upperKey));
                const cNum = astNumberOf(currFo.get(upperKey));
                if (bNum !== undefined && (cNum === undefined || cNum > bNum)) {
                  diagnostics.push({
                    severity: "error",
                    code: "ratchet-governance-downgrade",
                    errorCode: "SC4230",
                    file: "supacloud.config.ts",
                    message: `Governance ratchet rejected widening "${upperKey}" on field "${p}" in contract validator "${validatorName}" (${bNum} -> ${cNum ?? "removed"}).`,
                    suggestion: "Preserve or tighten upper-bound numeric/length constraints in compile-time contracts.",
                  });
                }
              }
              const bMult = astNumberOf(baseFo.get("multipleOf"));
              const cMult = astNumberOf(currFo.get("multipleOf"));
              if (
                bMult !== undefined
                && bMult > 0
                && (cMult === undefined || cMult <= 0 || Math.abs((cMult / bMult) - Math.round(cMult / bMult)) > 1e-9)
              ) {
                diagnostics.push({
                  severity: "error",
                  code: "ratchet-governance-downgrade",
                  errorCode: "SC4230",
                  file: "supacloud.config.ts",
                  message: `Governance ratchet rejected relaxing "multipleOf" on field "${p}" in contract validator "${validatorName}" (${bMult} -> ${cMult ?? "removed"}).`,
                  suggestion: "Keep multipleOf an integer multiple of the baseline step.",
                });
              }
              const bOneOf = astLiteralSetOf(baseFo.get("oneOf"));
              if (bOneOf && bOneOf.size > 0) {
                const cOneOf = astLiteralSetOf(currFo.get("oneOf"));
                const widened = !cOneOf || cOneOf.size === 0 || [...cOneOf].some((lit) => !bOneOf.has(lit));
                if (widened) {
                  diagnostics.push({
                    severity: "error",
                    code: "ratchet-governance-downgrade",
                    errorCode: "SC4230",
                    file: "supacloud.config.ts",
                    message: `Governance ratchet rejected widening or removing "oneOf" on field "${p}" in contract validator "${validatorName}".`,
                    suggestion: "Keep oneOf values within the baseline allowed literal set.",
                  });
                }
              }
              const bNotOneOf = astLiteralSetOf(baseFo.get("notOneOf"));
              if (bNotOneOf && bNotOneOf.size > 0) {
                const cNotOneOf = astLiteralSetOf(currFo.get("notOneOf"));
                const shrunk = !cNotOneOf || [...bNotOneOf].some((lit) => !cNotOneOf.has(lit));
                if (shrunk) {
                  diagnostics.push({
                    severity: "error",
                    code: "ratchet-governance-downgrade",
                    errorCode: "SC4230",
                    file: "supacloud.config.ts",
                    message: `Governance ratchet rejected shrinking or removing "notOneOf" on field "${p}" in contract validator "${validatorName}".`,
                    suggestion: "Preserve all baseline disallowed literals in notOneOf.",
                  });
                }
              }
              for (const strKey of ["pattern", "lessThanField", "lessThanOrEqualField", "greaterThanField", "greaterThanOrEqualField", "equalsField", "notEqualsField"] as const) {
                const bStr = astStringOf(baseFo.get(strKey));
                const cStr = astStringOf(currFo.get(strKey));
                if (bStr !== undefined && cStr !== bStr) {
                  diagnostics.push({
                    severity: "error",
                    code: "ratchet-governance-downgrade",
                    errorCode: "SC4230",
                    file: "supacloud.config.ts",
                    message: `Governance ratchet rejected changing or removing "${strKey}" on field "${p}" in contract validator "${validatorName}".`,
                    suggestion: "Preserve existing pattern and cross-field relational contract rules.",
                  });
                }
              }
            }
          }
        }
      }
    }

    // SC4230: storageBuckets ratchet
    if (baseTree && currTree) {
      const baseBuckets = astArrayOf(baseTree.get("storageBuckets"));
      if (baseBuckets && baseBuckets.length > 0) {
        const currBuckets = astArrayOf(currTree.get("storageBuckets")) ?? [];
        const currBucketById = new Map<string, ReadonlyMap<string, ConfigAstNode>>();
        for (const item of currBuckets) {
          const obj = astObjectOf(item);
          const id = astStringOf(obj?.get("id"));
          if (obj && id) currBucketById.set(id, obj);
        }
        for (const item of baseBuckets) {
          const bObj = astObjectOf(item);
          const id = astStringOf(bObj?.get("id"));
          if (!bObj || !id) continue;
          const cObj = currBucketById.get(id);
          if (!cObj) {
            diagnostics.push({
              severity: "error",
              code: "ratchet-governance-downgrade",
              errorCode: "SC4230",
              file: "supacloud.config.ts",
              message: `Governance ratchet rejected removal of storage bucket contract "${id}".`,
              suggestion: "Keep declared storageBuckets entries intact in supacloud.config.ts.",
            });
            continue;
          }
          if (astBooleanOf(bObj.get("public")) !== true && astBooleanOf(cObj.get("public")) === true) {
            diagnostics.push({
              severity: "error",
              code: "ratchet-governance-downgrade",
              errorCode: "SC4230",
              file: "supacloud.config.ts",
              message: `Governance ratchet rejected widening storage bucket "${id}" from private to public: true.`,
              suggestion: "Keep storage buckets private with explicit RLS pathPattern rules.",
            });
          }
          if ((bObj.has("pathPattern") || bObj.has("rls")) && !cObj.has("pathPattern") && !cObj.has("rls")) {
            diagnostics.push({
              severity: "error",
              code: "ratchet-governance-downgrade",
              errorCode: "SC4230",
              file: "supacloud.config.ts",
              message: `Governance ratchet rejected removal of pathPattern/rls from storage bucket "${id}".`,
              suggestion: "Preserve storage bucket RLS path patterns.",
            });
          }
          const bSize = astNumberOf(bObj.get("fileSizeLimit"));
          const cSize = astNumberOf(cObj.get("fileSizeLimit"));
          if (bSize !== undefined && (cSize === undefined || cSize > bSize)) {
            diagnostics.push({
              severity: "error",
              code: "ratchet-governance-downgrade",
              errorCode: "SC4230",
              file: "supacloud.config.ts",
              message: `Governance ratchet rejected raising or removing fileSizeLimit on storage bucket "${id}" (${bSize} -> ${String(cSize ?? "unlimited")}).`,
              suggestion: "Maintain or lower fileSizeLimit budgets in storageBuckets.",
            });
          }
          const bMimes = astStringSetOf(bObj.get("allowedMimeTypes"));
          if (bMimes && bMimes.size > 0) {
            const cMimes = astStringSetOf(cObj.get("allowedMimeTypes"));
            if (!cMimes || cMimes.size === 0 || [...cMimes].some((m) => !bMimes.has(m))) {
              diagnostics.push({
                severity: "error",
                code: "ratchet-governance-downgrade",
                errorCode: "SC4230",
                file: "supacloud.config.ts",
                message: `Governance ratchet rejected widening or clearing allowedMimeTypes on storage bucket "${id}".`,
                suggestion: "Keep allowedMimeTypes restricted to reviewed MIME patterns.",
              });
            }
          }
        }
      }

      // SC4230: imagePresets ratchet
      const basePresets = astArrayOf(baseTree.get("imagePresets"));
      if (basePresets && basePresets.length > 0) {
        const currPresets = astArrayOf(currTree.get("imagePresets")) ?? [];
        const currPresetByName = new Map<string, ReadonlyMap<string, ConfigAstNode>>();
        for (const item of currPresets) {
          const obj = astObjectOf(item);
          const name = astStringOf(obj?.get("name"));
          if (obj && name) currPresetByName.set(name, obj);
        }
        for (const item of basePresets) {
          const bObj = astObjectOf(item);
          const name = astStringOf(bObj?.get("name"));
          if (!bObj || !name) continue;
          const cObj = currPresetByName.get(name);
          if (!cObj) {
            diagnostics.push({
              severity: "error",
              code: "ratchet-governance-downgrade",
              errorCode: "SC4230",
              file: "supacloud.config.ts",
              message: `Governance ratchet rejected removal of image preset "${name}".`,
              suggestion: "Preserve declared imagePresets entries in supacloud.config.ts.",
            });
            continue;
          }
          if (astStringOf(bObj.get("access")) === "authenticated" && astStringOf(cObj.get("access")) === "public") {
            diagnostics.push({
              severity: "error",
              code: "ratchet-governance-downgrade",
              errorCode: "SC4230",
              file: "supacloud.config.ts",
              message: `Governance ratchet rejected widening image preset "${name}" access from "authenticated" to "public".`,
              suggestion: "Keep sensitive image presets authenticated.",
            });
          }
          for (const dimKey of ["maxWidth", "maxHeight"] as const) {
            const bMax = astNumberOf(bObj.get(dimKey));
            const cMax = astNumberOf(cObj.get(dimKey));
            if (bMax !== undefined && (cMax === undefined || cMax > bMax)) {
              diagnostics.push({
                severity: "error",
                code: "ratchet-governance-downgrade",
                errorCode: "SC4230",
                file: "supacloud.config.ts",
                message: `Governance ratchet rejected raising or removing ${dimKey} on image preset "${name}" (${bMax} -> ${String(cMax ?? "unlimited")}).`,
                suggestion: `Keep ${dimKey} <= ${bMax} on image preset "${name}".`,
              });
            }
          }
          const bWm = astObjectOf(bObj.get("watermark"));
          if (astBooleanOf(bWm?.get("required")) === true) {
            const cWm = astObjectOf(cObj.get("watermark"));
            if (!cWm || astBooleanOf(cWm.get("required")) !== true) {
              diagnostics.push({
                severity: "error",
                code: "ratchet-governance-downgrade",
                errorCode: "SC4230",
                file: "supacloud.config.ts",
                message: `Governance ratchet rejected removing or unlocking required watermark on image preset "${name}".`,
                suggestion: "Keep watermark.required: true intact on sensitive image presets.",
              });
            }
          }
        }
      }
    }
  }

  if (input.baseTsconfigSource !== undefined && input.currentTsconfigSource !== undefined) {
    const baseOpts = parseTsCompilerOptions(input.baseTsconfigSource);
    const currOpts = parseTsCompilerOptions(input.currentTsconfigSource);
    if (baseOpts && currOpts) {
      for (const flag of STRICT_TS_FLAGS) {
        if (baseOpts[flag] === true && currOpts[flag] !== true) {
          diagnostics.push({
            severity: "error",
            code: "ratchet-tsconfig-downgrade",
            errorCode: "SC4231",
            file: "tsconfig.json",
            message: `Governance ratchet rejected weakening TypeScript compilerOptions.${flag} (was true, now ${String(currOpts[flag])}).`,
            suggestion: `Restore "${flag}": true in tsconfig.json and fix the type error.`,
          });
        }
      }
    }
  }

  for (const file of [...(input.changedFiles ?? []), ...(input.deletedFiles ?? [])]) {
    if (!isMigrationFile(file)) continue;
    diagnostics.push({
      severity: "error",
      code: "ratchet-historical-migration-edited",
      errorCode: "SC4232",
      file,
      message: `Governance ratchet forbids modifying or deleting tracked migration "${file}".`,
      suggestion: "Migrations are append-only; create a new forward timestamped migration instead.",
    });
  }

  const escapeRegex = /@(?:ts-ignore|ts-expect-error|ts-nocheck)\b|eslint-disable/;
  for (const [file, addedLines] of Object.entries(input.diffAddedLinesByFile ?? {})) {
    if (!isProductionTsFile(file)) continue;
    for (const line of addedLines) {
      const match = escapeRegex.exec(line);
      if (!match) continue;
      diagnostics.push({
        severity: "error",
        code: "ratchet-escape-hatch-added",
        errorCode: "SC4233",
        file,
        message: `Governance ratchet rejected type/lint suppression "${match[0]}" added in "${file}".`,
        suggestion: "Fix the underlying type contract instead of suppressing compiler checks.",
        fix: {
          type: "remove_escape_hatch_comment",
          targetFile: file,
          suppression: match[0],
        },
      });
      break;
    }
  }

  const waivedSet: ReadonlySet<string> =
    input.waivedContractOwners instanceof Set
      ? input.waivedContractOwners
      : new Set(input.waivedContractOwners ?? []);

  if (input.baseGraph && input.currentGraph) {
    diagnostics.push(...checkSchemaContractRatchet(input.baseGraph, input.currentGraph, waivedSet));

    for (const baseMod of input.baseGraph.modules) {
      if (!baseMod.fabric) continue;
      const currMod = input.currentGraph.modules.find((m) => m.name === baseMod.name);
      if (!currMod) continue;
      const droppedSections: string[] = [];
      if (baseMod.fabric.importers && !currMod.fabric?.importers) {
        droppedSections.push("importers");
      } else if (baseMod.fabric.importers && currMod.fabric?.importers) {
        const baseImp = baseMod.fabric.importers;
        const currImp = currMod.fabric.importers;
        for (const forbidKey of ["forbidModules", "forbidModulesWithTags"] as const) {
          const bList = baseImp[forbidKey] ?? [];
          if (bList.length === 0) continue;
          const cSet = new Set(currImp[forbidKey] ?? []);
          if (cSet.size === 0 || bList.some((item) => !cSet.has(item))) {
            droppedSections.push(`importers.${forbidKey}`);
          }
        }
        for (const onlyKey of ["onlyModules", "onlyModulesWithTags"] as const) {
          const bList = baseImp[onlyKey] ?? [];
          if (bList.length === 0) continue;
          const bSet = new Set(bList);
          const cList = currImp[onlyKey] ?? [];
          if (cList.length === 0 || cList.some((item) => !bSet.has(item))) {
            droppedSections.push(`importers.${onlyKey}`);
          }
        }
        if (baseImp.includeTransitive === true && currImp.includeTransitive !== true) {
          droppedSections.push("importers.includeTransitive");
        }
      }
      if (baseMod.fabric.verify && !currMod.fabric?.verify) {
        droppedSections.push("verify");
      } else if (baseMod.fabric.verify && currMod.fabric?.verify) {
        const bv = baseMod.fabric.verify;
        const cv = currMod.fabric.verify;
        if (
          (bv.scope === "module-and-importers" && cv.scope !== "module-and-importers")
          || (bv.scope === "importers" && cv.scope !== "importers" && cv.scope !== "module-and-importers")
        ) {
          droppedSections.push("verify.scope");
        }
        if (bv.includeTransitive === true && cv.includeTransitive !== true) {
          droppedSections.push("verify.includeTransitive");
        }
        if ((bv.severity ?? "error") === "error" && cv.severity === "warn") {
          droppedSections.push("verify.severity");
        }
        for (const bKey of [
          "forbidControllerWriteSql",
          "forbidUnguardedMutationRoute",
          "forbidSyncHeavyMedia",
          "forbidLegacyAotPackages",
          "requireMonomorphicAotShapes",
        ] as const) {
          if (bv[bKey] === true && cv[bKey] !== true) {
            droppedSections.push(`verify.${bKey}`);
          }
        }
        for (const fKey of ["forbidImports", "forbidDependOnModules", "forbidDependOnModulesWithTags"] as const) {
          const bList = bv[fKey] ?? [];
          if (bList.length > 0) {
            const cSet = new Set(cv[fKey] ?? []);
            if (cSet.size === 0 || bList.some((x) => !cSet.has(x))) {
              droppedSections.push(`verify.${fKey}`);
            }
          }
        }
        for (const oKey of ["onlyDependOnModules", "onlyDependOnModulesWithTags"] as const) {
          const bList = bv[oKey] ?? [];
          if (bList.length > 0) {
            const bSet = new Set(bList);
            const cList = cv[oKey] ?? [];
            if (cList.length === 0 || cList.some((x) => !bSet.has(x))) {
              droppedSections.push(`verify.${oKey}`);
            }
          }
        }
        if (bv.requireCommandGovernance && !cv.requireCommandGovernance) {
          droppedSections.push("verify.requireCommandGovernance");
        }
        if (bv.requireRebacGovernance) {
          const bCmdPerm = bv.requireRebacGovernance === true ? true : bv.requireRebacGovernance.requireCommandPermission !== false;
          const bRouteAuthz = bv.requireRebacGovernance === true ? true : bv.requireRebacGovernance.requireRouteAuthzAspect !== false;
          if (!cv.requireRebacGovernance) {
            droppedSections.push("verify.requireRebacGovernance");
          } else if (cv.requireRebacGovernance !== true) {
            if (bCmdPerm && cv.requireRebacGovernance.requireCommandPermission === false) {
              droppedSections.push("verify.requireRebacGovernance.requireCommandPermission");
            }
            if (bRouteAuthz && cv.requireRebacGovernance.requireRouteAuthzAspect === false) {
              droppedSections.push("verify.requireRebacGovernance.requireRouteAuthzAspect");
            }
          }
        }
        if (bv.requireCacheGovernance) {
          const bVary = bv.requireCacheGovernance === true ? true : bv.requireCacheGovernance.requireTenantVary !== false;
          const bClosure = bv.requireCacheGovernance === true ? true : bv.requireCacheGovernance.requireTagClosure !== false;
          if (!cv.requireCacheGovernance) {
            droppedSections.push("verify.requireCacheGovernance");
          } else if (cv.requireCacheGovernance !== true) {
            if (bVary && cv.requireCacheGovernance.requireTenantVary === false) {
              droppedSections.push("verify.requireCacheGovernance.requireTenantVary");
            }
            if (bClosure && cv.requireCacheGovernance.requireTagClosure === false) {
              droppedSections.push("verify.requireCacheGovernance.requireTagClosure");
            }
          }
        }
        if (bv.requireQueueGovernance) {
          const bIdem = bv.requireQueueGovernance === true ? true : bv.requireQueueGovernance.requireIdempotency !== false;
          const bTimeout = bv.requireQueueGovernance === true ? true : bv.requireQueueGovernance.requireTimeout !== false;
          const bClosure = bv.requireQueueGovernance === true ? true : bv.requireQueueGovernance.requireProducerConsumerClosure !== false;
          if (!cv.requireQueueGovernance) {
            droppedSections.push("verify.requireQueueGovernance");
          } else if (cv.requireQueueGovernance !== true) {
            if (bIdem && cv.requireQueueGovernance.requireIdempotency === false) {
              droppedSections.push("verify.requireQueueGovernance.requireIdempotency");
            }
            if (bTimeout && cv.requireQueueGovernance.requireTimeout === false) {
              droppedSections.push("verify.requireQueueGovernance.requireTimeout");
            }
            if (bClosure && cv.requireQueueGovernance.requireProducerConsumerClosure === false) {
              droppedSections.push("verify.requireQueueGovernance.requireProducerConsumerClosure");
            }
          }
        }
        if (bv.namingConventions) {
          if (!cv.namingConventions) {
            droppedSections.push("verify.namingConventions");
          } else if (Array.isArray(bv.namingConventions) || Array.isArray(cv.namingConventions)) {
            const baseRules = bv.namingConventions;
            const currRules = cv.namingConventions;
            if (!Array.isArray(baseRules) || !Array.isArray(currRules)) {
              droppedSections.push("verify.namingConventions");
            } else if (
              baseRules.length !== currRules.length
              || baseRules.some((baseRule, idx) => {
                const currRule = currRules[idx];
                return (
                  !currRule
                  || baseRule.target !== currRule.target
                  || baseRule.pattern !== currRule.pattern
                  || baseRule.prefix !== currRule.prefix
                  || baseRule.suffix !== currRule.suffix
                );
              })
            ) {
              droppedSections.push("verify.namingConventions");
            }
          } else if (
            isNamingConventionsConfigObject(bv.namingConventions)
            && isNamingConventionsConfigObject(cv.namingConventions)
          ) {
            const baseNaming = bv.namingConventions;
            const currNaming = cv.namingConventions;
            for (const ncKey of [
              "controllerClassPattern",
              "commandClassPattern",
              "jobClassPattern",
              "commandNamePrefixMode",
              "jobNamePrefixMode",
              "routePathPrefix",
            ] as const) {
              if (baseNaming[ncKey] !== undefined && currNaming[ncKey] !== baseNaming[ncKey]) {
                droppedSections.push(`verify.namingConventions.${ncKey}`);
              }
            }
          } else {
            droppedSections.push("verify.namingConventions");
          }
        }
        if (bv.codeMetrics) {
          if (!cv.codeMetrics) {
            droppedSections.push("verify.codeMetrics");
          } else {
            for (const [cmKey, bVal] of Object.entries(bv.codeMetrics)) {
              if (typeof bVal !== "number") continue;
              const cVal = (cv.codeMetrics as Readonly<Record<string, number | undefined>>)[cmKey];
              if (cVal === undefined || cVal > bVal) {
                droppedSections.push(`verify.codeMetrics.${cmKey}`);
              }
            }
          }
        }
        if (bv.requireImplementContracts && bv.requireImplementContracts.length > 0) {
          const cRules = cv.requireImplementContracts ?? [];
          if (cRules.length < bv.requireImplementContracts.length) {
            droppedSections.push("verify.requireImplementContracts");
          } else {
            for (const [idx, bRule] of bv.requireImplementContracts.entries()) {
              const cRule = cRules[idx];
              if (
                !cRule
                || bRule.target !== cRule.target
                || bRule.classNamePattern !== cRule.classNamePattern
                || (bRule.requireImplements ?? []).some((i) => !(cRule.requireImplements ?? []).includes(i))
                || (bRule.requireExtends ?? []).some((e) => !(cRule.requireExtends ?? []).includes(e))
              ) {
                droppedSections.push("verify.requireImplementContracts");
                break;
              }
            }
          }
        }
      }
      if (baseMod.fabric.weave && baseMod.fabric.weave.length > 0) {
        const currWeave = currMod.fabric?.weave ?? [];
        if (currWeave.length === 0) {
          droppedSections.push("weave");
        } else {
          const currKeys = new Set(
            currWeave.map((w, idx) => w.id?.trim() || `${w.target}:${w.aspect.name}#${String(idx)}`),
          );
          const currTargetAspects = new Set(currWeave.map((w) => `${w.target}:${w.aspect.name}`));
          for (const [idx, bw] of baseMod.fabric.weave.entries()) {
            const exactKey = bw.id?.trim() || `${bw.target}:${bw.aspect.name}#${String(idx)}`;
            const taKey = `${bw.target}:${bw.aspect.name}`;
            if (bw.id ? !currKeys.has(exactKey) : !currTargetAspects.has(taKey)) {
              droppedSections.push(`weave(${bw.id ?? taKey})`);
              continue;
            }
            const cw = currWeave.find((w, cIdx) =>
              bw.id ? (w.id?.trim() || `${w.target}:${w.aspect.name}#${String(cIdx)}`) === exactKey : `${w.target}:${w.aspect.name}` === taKey,
            );
            if (cw) {
              if (
                (bw.scope === "module-and-importers" && cw.scope !== "module-and-importers")
                || (bw.scope === "importers" && cw.scope !== "importers" && cw.scope !== "module-and-importers")
              ) {
                droppedSections.push(`weave(${bw.id ?? taKey}).scope`);
              }
              if (bw.includeTransitive === true && cw.includeTransitive !== true) {
                droppedSections.push(`weave(${bw.id ?? taKey}).includeTransitive`);
              }
            }
          }
        }
      }
      if (droppedSections.length > 0) {
        diagnostics.push({
          severity: "error",
          code: "ratchet-governance-downgrade",
          errorCode: "SC4230",
          file: currMod.file,
          line: currMod.line,
          message: `Governance ratchet rejected removal of colocated module fabric (${droppedSections.join(", ")}) from module "${currMod.name}".`,
          suggestion: "Preserve colocated @Module({ fabric }) architecture contracts and fix boundary or aspect violations at their source.",
        });
      }
    }

    // Colocated @Controller({ fabric }) TypeFabric anti-weakening ratchet (SC4230)
    for (const baseMod of input.baseGraph.modules) {
      const currMod = input.currentGraph.modules.find((m) => m.name === baseMod.name);
      if (!currMod) continue;
      for (const baseCtrl of baseMod.controllers) {
        if (!baseCtrl.fabric) continue;
        const currCtrl = currMod.controllers.find((c) => c.className === baseCtrl.className);
        if (!currCtrl) continue;
        const droppedCtrl: string[] = [];
        if (baseCtrl.fabric.verify && !currCtrl.fabric?.verify) {
          droppedCtrl.push("verify");
        } else if (baseCtrl.fabric.verify && currCtrl.fabric?.verify) {
          const bv = baseCtrl.fabric.verify;
          const cv = currCtrl.fabric.verify;
          if ((bv.severity ?? "error") === "error" && cv.severity === "warn") droppedCtrl.push("verify.severity");
          for (const bKey of [
            "forbidControllerWriteSql",
            "forbidUnguardedMutationRoute",
            "forbidSyncHeavyMedia",
            "forbidLegacyAotPackages",
            "requireMonomorphicAotShapes",
            "requireRouteAuthzAspect",
          ] as const) {
            if (bv[bKey] === true && cv[bKey] !== true) droppedCtrl.push(`verify.${bKey}`);
          }
          if (bv.codeMetrics) {
            if (!cv.codeMetrics) {
              droppedCtrl.push("verify.codeMetrics");
            } else {
              for (const [cmKey, bVal] of Object.entries(bv.codeMetrics)) {
                if (typeof bVal !== "number") continue;
                const cVal = (cv.codeMetrics as Readonly<Record<string, number | undefined>>)[cmKey];
                if (cVal === undefined || cVal > bVal) droppedCtrl.push(`verify.codeMetrics.${cmKey}`);
              }
            }
          }
          for (const reqKey of ["requireImplements", "requireExtends"] as const) {
            const bList = bv[reqKey] ?? [];
            if (bList.length > 0 && bList.some((item) => !(cv[reqKey] ?? []).includes(item))) {
              droppedCtrl.push(`verify.${reqKey}`);
            }
          }
        }
        if (baseCtrl.fabric.weave && baseCtrl.fabric.weave.length > 0) {
          const currCtrlWeave = currCtrl.fabric?.weave ?? [];
          if (currCtrlWeave.length === 0) {
            droppedCtrl.push("weave");
          } else {
            const currKeys = new Set(
              currCtrlWeave.map((w, idx) => w.id?.trim() || `route:${w.aspect.name}#${String(idx)}`),
            );
            const currAspects = new Set(currCtrlWeave.map((w) => w.aspect.name));
            for (const [idx, bw] of baseCtrl.fabric.weave.entries()) {
              const exactKey = bw.id?.trim() || `route:${bw.aspect.name}#${String(idx)}`;
              if (bw.id ? !currKeys.has(exactKey) : !currAspects.has(bw.aspect.name)) {
                droppedCtrl.push(`weave(${bw.id ?? bw.aspect.name})`);
              }
            }
          }
        }
        if ((baseCtrl.fabric.verify?.requireOperationAspects?.length ?? 0) > (currCtrl.fabric?.verify?.requireOperationAspects?.length ?? 0)) {
          droppedCtrl.push("verify.requireOperationAspects");
        }
        if (droppedCtrl.length > 0) {
          diagnostics.push({
            severity: "error",
            code: "ratchet-governance-downgrade",
            errorCode: "SC4230",
            file: currCtrl.file,
            message: `Governance ratchet rejected weakening colocated controller fabric (${droppedCtrl.join(", ")}) on controller "${currCtrl.className}".`,
            suggestion: "Preserve colocated @Controller({ fabric }) architecture and weave contracts.",
          });
        }
      }
    }

    // Colocated @Get/@Post/@Command/@Job({ contracts }) anti-weakening ratchet (SC4230)
    const checkColocatedContracts = (
      ownerLabel: string,
      file: string,
      baseRules: readonly { readonly path: string; readonly phase?: string }[] | undefined,
      currRules: readonly { readonly path: string; readonly phase?: string }[] | undefined,
    ): void => {
      if (!baseRules || baseRules.length === 0) return;
      if (!currRules || currRules.length === 0) {
        diagnostics.push({
          severity: "error",
          code: "ratchet-governance-downgrade",
          errorCode: "SC4230",
          file,
          message: `Governance ratchet rejected removal of colocated contracts from ${ownerLabel}.`,
          suggestion: "Preserve colocated contracts rules on existing route, command, and job boundaries.",
        });
        return;
      }
      const currKeys = new Set(currRules.map((r) => `${r.phase ?? "precondition"}:${r.path}`));
      for (const br of baseRules) {
        const key = `${br.phase ?? "precondition"}:${br.path}`;
        if (!currKeys.has(key)) {
          diagnostics.push({
            severity: "error",
            code: "ratchet-governance-downgrade",
            errorCode: "SC4230",
            file,
            message: `Governance ratchet rejected dropping colocated contract rule "${key}" from ${ownerLabel}.`,
            suggestion: "Keep existing colocated contract field assertions intact.",
          });
        }
      }
    };
    for (const baseMod of input.baseGraph.modules) {
      const currMod = input.currentGraph.modules.find((m) => m.name === baseMod.name);
      if (!currMod) continue;
      for (const baseCtrl of baseMod.controllers) {
        const currCtrl = currMod.controllers.find((c) => c.className === baseCtrl.className);
        if (!currCtrl) continue;
        for (const baseRoute of baseCtrl.routes) {
          const currRoute = currCtrl.routes.find(
            (r) => r.method === baseRoute.method && r.path === baseRoute.path,
          );
          if (!currRoute) continue;
          const op = `${baseRoute.method} ${joinRoutePaths(baseCtrl.path, baseRoute.path)}`;
          checkColocatedContracts(`route ${op}`, currCtrl.file, baseRoute.contracts, currRoute.contracts);
        }
      }
      for (const baseCmd of baseMod.commands) {
        const currCmd = currMod.commands.find((c) => c.name === baseCmd.name);
        if (!currCmd) continue;
        checkColocatedContracts(`command ${baseCmd.name}`, currCmd.file ?? currMod.file, baseCmd.contracts, currCmd.contracts);
      }
      for (const baseJob of baseMod.jobs ?? []) {
        const currJob = (currMod.jobs ?? []).find((j) => j.name === baseJob.name);
        if (!currJob) continue;
        checkColocatedContracts(`job ${baseJob.name}`, currJob.file ?? currMod.file, baseJob.contracts, currJob.contracts);
      }
    }

    // Scoped suppressDiagnostics anti-escape-hatch ratchet (SC4233)
    const collectSuppressionKeys = (g: ApplicationGraph): Map<string, { readonly code: string; readonly owner: string; readonly file: string; readonly line?: number }> => {
      const map = new Map<string, { readonly code: string; readonly owner: string; readonly file: string; readonly line?: number }>();
      const norm = (c: string): string => (/^sc\d{4}$/i.test(c.trim()) ? c.trim().toUpperCase() : c.trim());
      for (const m of g.modules) {
        for (const s of m.suppressDiagnostics ?? []) {
          const k = `module:${m.name}::${norm(s.code)}`;
          map.set(k, { code: norm(s.code), owner: `module ${m.name}`, file: s.file ?? m.file, ...(s.line ? { line: s.line } : {}) });
        }
        for (const c of m.controllers) {
          for (const s of c.suppressDiagnostics ?? []) {
            const k = `controller:${m.name}.${c.className}::${norm(s.code)}`;
            map.set(k, { code: norm(s.code), owner: `controller ${c.className}`, file: s.file ?? c.file, ...(s.line ? { line: s.line } : {}) });
          }
          for (const r of c.routes) {
            const op = `${r.method} ${joinRoutePaths(c.path, r.path)}`;
            for (const s of r.suppressDiagnostics ?? []) {
              const k = `route:${m.name}.${c.className}.${r.handler}::${norm(s.code)}`;
              map.set(k, { code: norm(s.code), owner: `route ${op}`, file: s.file ?? c.file, ...(s.line ? { line: s.line } : {}) });
            }
          }
        }
        for (const cmd of m.commands) {
          for (const s of cmd.suppressDiagnostics ?? []) {
            const k = `command:${m.name}.${cmd.name}::${norm(s.code)}`;
            map.set(k, { code: norm(s.code), owner: `command ${cmd.name}`, file: s.file ?? cmd.file ?? m.file, ...(s.line ? { line: s.line } : {}) });
          }
        }
        for (const job of m.jobs ?? []) {
          for (const s of job.suppressDiagnostics ?? []) {
            const k = `job:${m.name}.${job.name}::${norm(s.code)}`;
            map.set(k, { code: norm(s.code), owner: `job ${job.name}`, file: s.file ?? job.file ?? m.file, ...(s.line ? { line: s.line } : {}) });
          }
        }
      }
      return map;
    };
    const baseSupps = collectSuppressionKeys(input.baseGraph);
    const currSupps = collectSuppressionKeys(input.currentGraph);
    for (const [k, entry] of currSupps.entries()) {
      if (!baseSupps.has(k)) {
        diagnostics.push({
          severity: "error",
          code: "ratchet-escape-hatch-added",
          errorCode: "SC4233",
          file: entry.file,
          ...(entry.line !== undefined ? { line: entry.line } : {}),
          message: `Governance ratchet rejected newly added suppressDiagnostics (${entry.code}) on ${entry.owner}.`,
          suggestion: "Resolve the underlying diagnostic instead of adding new suppressDiagnostics escape hatches against baseline.",
        });
      }
    }
  }

  const baseCov =
    input.baseAotCoverage
    ?? (input.baseGraph
      ? inspectAotCoverage(input.baseGraph, input.baseCatalog ? { catalog: input.baseCatalog } : {})
      : undefined);
  const currCov =
    input.currentAotCoverage
    ?? (input.currentGraph
      ? inspectAotCoverage(input.currentGraph, input.currentCatalog ? { catalog: input.currentCatalog } : {})
      : undefined);
  if (baseCov && currCov) {
    diagnostics.push(...checkAotCoverageRatchet(baseCov, currCov, waivedSet));
  }

  const touchedProduction = [...(input.changedFiles ?? []), ...(input.deletedFiles ?? [])].some(isProductionTsFile);
  if (touchedProduction && (input.baseTestSourcesByFile || input.currentTestSourcesByFile)) {
    const baseTests = input.baseTestSourcesByFile ?? {};
    const currTests = input.currentTestSourcesByFile ?? {};
    const allTestFiles = new Set([...Object.keys(baseTests), ...Object.keys(currTests)]);
    let totalBaseAssertions = 0;
    let totalCurrAssertions = 0;
    for (const file of allTestFiles) {
      const baseMetrics = countTestAssertionsAndSkips(baseTests[file] ?? "");
      const currMetrics = countTestAssertionsAndSkips(currTests[file] ?? "");
      totalBaseAssertions += baseMetrics.assertions;
      totalCurrAssertions += currMetrics.assertions;
      if (currMetrics.skips > baseMetrics.skips) {
        diagnostics.push({
          severity: "error",
          code: "ratchet-test-assertions-weakened",
          errorCode: "SC4236",
          file,
          message: `Test ratchet rejected adding .skip / .todo / .only in "${file}" (${String(baseMetrics.skips)} -> ${String(currMetrics.skips)}) while modifying production source.`,
          suggestion: "Keep all regression tests active and fix the production behavior.",
        });
      }
    }
    if (totalCurrAssertions < totalBaseAssertions) {
      const droppedFrom = [...allTestFiles].find(
        (f) => countTestAssertionsAndSkips(currTests[f] ?? "").assertions < countTestAssertionsAndSkips(baseTests[f] ?? "").assertions,
      );
      diagnostics.push({
        severity: "error",
        code: "ratchet-test-assertions-weakened",
        errorCode: "SC4236",
        ...(droppedFrom === undefined ? {} : { file: droppedFrom }),
        message: `Test ratchet rejected net reduction in test assertions (${String(totalBaseAssertions)} -> ${String(totalCurrAssertions)}) while modifying production source.`,
        suggestion: "Never pass a failing check by deleting or weakening test assertions.",
      });
    }
  }

  return {
    ok: diagnostics.length === 0,
    diagnostics,
  };
}

function runGit(root: string, args: string[]): { exitCode: number; stdout: string } {
  const proc = Bun.spawnSync(["git", "-C", root, ...args], {
    stdout: "pipe",
    stderr: "pipe",
  });
  return {
    exitCode: proc.exitCode ?? 1,
    stdout: proc.stdout.toString(),
  };
}

function parseAddedLinesByFile(patch: string): Record<string, string[]> {
  const result: Record<string, string[]> = {};
  let currentFile: string | undefined;
  for (const line of patch.split(/\r?\n/)) {
    if (line.startsWith("+++ b/")) {
      currentFile = line.slice(6).trim();
      continue;
    }
    if (line.startsWith("+++ /dev/null")) {
      currentFile = undefined;
      continue;
    }
    if (currentFile && line.startsWith("+") && !line.startsWith("+++")) {
      const list = result[currentFile] ?? [];
      list.push(line.slice(1));
      result[currentFile] = list;
    }
  }
  return result;
}

/** Runs the governance ratchet against Git HEAD in a project directory. */
export async function runGitGovernanceRatchet(projectRoot: string): Promise<GovernanceRatchetResult> {
  const root = resolve(projectRoot);
  if (!existsSync(join(root, ".git")) && runGit(root, ["rev-parse", "--is-inside-work-tree"]).exitCode !== 0) {
    return { ok: true, skipped: true, diagnostics: [] };
  }
  if (runGit(root, ["rev-parse", "--verify", "HEAD"]).exitCode !== 0) {
    return { ok: true, skipped: true, diagnostics: [] };
  }

  const readBase = (rel: string): string | undefined => {
    const res = runGit(root, ["show", `HEAD:${rel}`]);
    return res.exitCode === 0 ? res.stdout : undefined;
  };
  const readCurrent = async (rel: string): Promise<string | undefined> => {
    const abs = join(root, rel);
    return existsSync(abs) ? await readFile(abs, "utf8") : undefined;
  };

  const baseConfigSource = readBase("supacloud.config.ts");
  const currentConfigSource = await readCurrent("supacloud.config.ts");
  const baseTsconfigSource = readBase("tsconfig.json");
  const currentTsconfigSource = await readCurrent("tsconfig.json");

  const nameStatus = runGit(root, ["diff", "--name-status", "HEAD"]);
  const changedFiles: string[] = [];
  const deletedFiles: string[] = [];
  const addedFiles: string[] = [];
  if (nameStatus.exitCode === 0) {
    for (const rawLine of nameStatus.stdout.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line) continue;
      const parts = line.split(/\t+/);
      const status = parts[0] ?? "";
      const file = parts[parts.length - 1] ?? "";
      if (!file) continue;
      if (status.startsWith("D")) deletedFiles.push(file);
      else if (status.startsWith("A")) addedFiles.push(file);
      else if (status.startsWith("M") || status.startsWith("R")) changedFiles.push(file);
    }
  }

  const baseTestSourcesByFile: Record<string, string> = {};
  const currentTestSourcesByFile: Record<string, string> = {};
  for (const file of [...changedFiles, ...deletedFiles, ...addedFiles]) {
    if (!isTestTsFile(file)) continue;
    const baseSrc = readBase(file);
    if (baseSrc !== undefined) baseTestSourcesByFile[file] = baseSrc;
    const currSrc = await readCurrent(file);
    if (currSrc !== undefined) currentTestSourcesByFile[file] = currSrc;
  }

  const diffPatch = runGit(root, ["diff", "--unified=0", "HEAD"]);
  const diffAddedLinesByFile = diffPatch.exitCode === 0 ? parseAddedLinesByFile(diffPatch.stdout) : {};

  return checkGovernanceRatchet({
    ...(baseConfigSource === undefined ? {} : { baseConfigSource }),
    ...(currentConfigSource === undefined ? {} : { currentConfigSource }),
    ...(baseTsconfigSource === undefined ? {} : { baseTsconfigSource }),
    ...(currentTsconfigSource === undefined ? {} : { currentTsconfigSource }),
    changedFiles,
    deletedFiles,
    diffAddedLinesByFile,
    ...(Object.keys(baseTestSourcesByFile).length > 0 || Object.keys(currentTestSourcesByFile).length > 0
      ? { baseTestSourcesByFile, currentTestSourcesByFile }
      : {}),
  });
}

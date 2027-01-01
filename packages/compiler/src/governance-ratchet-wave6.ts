import type { Diagnostic } from "./types";

export type Wave6RatchetAstNode =
  | { readonly kind: "object"; readonly props: ReadonlyMap<string, Wave6RatchetAstNode> }
  | { readonly kind: "array"; readonly items: readonly Wave6RatchetAstNode[] }
  | { readonly kind: "string"; readonly value: string }
  | { readonly kind: "boolean"; readonly value: boolean }
  | { readonly kind: "number"; readonly value: number }
  | { readonly kind: "other"; readonly raw: string };

function astObj(n: Wave6RatchetAstNode | undefined): ReadonlyMap<string, Wave6RatchetAstNode> | undefined {
  return n?.kind === "object" ? n.props : undefined;
}
function astArr(n: Wave6RatchetAstNode | undefined): readonly Wave6RatchetAstNode[] | undefined {
  return n?.kind === "array" ? n.items : undefined;
}
function astStr(n: Wave6RatchetAstNode | undefined): string | undefined {
  return n?.kind === "string" ? n.value : undefined;
}
function astBool(n: Wave6RatchetAstNode | undefined): boolean | undefined {
  return n?.kind === "boolean" ? n.value : undefined;
}
function astNum(n: Wave6RatchetAstNode | undefined): number | undefined {
  return n?.kind === "number" ? n.value : undefined;
}
function astStrSet(n: Wave6RatchetAstNode | undefined): Set<string> | undefined {
  const arr = astArr(n);
  if (!arr) return undefined;
  return new Set(arr.map((el) => astStr(el)).filter((s): s is string => s !== undefined));
}

function pushRatchetErr(diagnostics: Diagnostic[], message: string, suggestion: string): void {
  diagnostics.push({
    severity: "error",
    code: "ratchet-governance-downgrade",
    errorCode: "SC4230",
    file: "supacloud.config.ts",
    message,
    suggestion,
  });
}

export function checkWave6ArchitectureRuleRatchet(
  obj: ReadonlyMap<string, Wave6RatchetAstNode>,
  currObj: ReadonlyMap<string, Wave6RatchetAstNode>,
  id: string,
  diagnostics: Diagnostic[],
): void {
  const kind = astStr(obj.get("kind"));
  if (kind === "internal-only-implement") {
    const bContracts = astStrSet(obj.get("contracts"));
    const cContracts = astStrSet(currObj.get("contracts"));
    for (const item of bContracts ?? []) {
      if (!cContracts?.has(item)) {
        pushRatchetErr(
          diagnostics,
          `Governance ratchet rejected removing contract "${item}" from internal-only-implement rule "${id}".`,
          "Preserve sealed contracts in internal-only-implement rules.",
        );
      }
    }
    const bOwner = astStr(obj.get("ownerModule"));
    if (bOwner !== undefined && astStr(currObj.get("ownerModule")) !== bOwner) {
      pushRatchetErr(
        diagnostics,
        `Governance ratchet rejected changing or removing ownerModule on internal-only-implement rule "${id}".`,
        "Preserve ownerModule on internal-only-implement rules.",
      );
    }
    for (const allowKey of ["allowModules", "allowTags"] as const) {
      const bAllow = astStrSet(obj.get(allowKey)) ?? new Set<string>();
      const cAllow = astStrSet(currObj.get(allowKey)) ?? new Set<string>();
      for (const added of cAllow) {
        if (!bAllow.has(added)) {
          pushRatchetErr(
            diagnostics,
            `Governance ratchet rejected widening ${allowKey} with "${added}" on internal-only-implement rule "${id}".`,
            "Keep implementor allowlists narrow on internal-only-implement contracts.",
          );
        }
      }
    }
  } else if (kind === "derived-naming-convention") {
    const bBases = astStrSet(obj.get("baseContracts"));
    const cBases = astStrSet(currObj.get("baseContracts"));
    for (const item of bBases ?? []) {
      if (!cBases?.has(item)) {
        pushRatchetErr(
          diagnostics,
          `Governance ratchet rejected removing baseContract "${item}" from derived-naming-convention rule "${id}".`,
          "Preserve baseContracts on derived-naming-convention rules.",
        );
      }
    }
    for (const predKey of ["prefix", "suffix", "pattern"] as const) {
      const bVal = astStr(obj.get(predKey));
      if (bVal !== undefined && astStr(currObj.get(predKey)) !== bVal) {
        pushRatchetErr(
          diagnostics,
          `Governance ratchet rejected altering or removing ${predKey} on derived-naming-convention rule "${id}".`,
          "Preserve naming predicates on derived-naming-convention rules.",
        );
      }
    }
  } else if (kind === "can-only-be-used-from" || kind === "cannot-be-used-from") {
    if (astBool(obj.get("includeDerivedTypes")) === true && astBool(currObj.get("includeDerivedTypes")) !== true) {
      pushRatchetErr(
        diagnostics,
        `Governance ratchet rejected disabling or removing includeDerivedTypes on ${kind} rule "${id}".`,
        "Preserve includeDerivedTypes: true so derived subclasses/implementors remain subject to targetTokens restrictions.",
      );
    }
  }
}

export function checkWave6ConfigRatchet(
  baseTree: ReadonlyMap<string, Wave6RatchetAstNode>,
  currTree: ReadonlyMap<string, Wave6RatchetAstNode>,
  diagnostics: Diagnostic[],
): void {
  const baseCg = astObj(baseTree.get("cacheGovernance"));
  const currCg = astObj(currTree.get("cacheGovernance"));
  const baseTagDeps = astObj(baseCg?.get("tagDependencies"));
  if (baseTagDeps && baseTagDeps.size > 0) {
    const currTagDeps = astObj(currCg?.get("tagDependencies"));
    for (const [pTag, bChildrenNode] of baseTagDeps.entries()) {
      const bChildren = astStrSet(bChildrenNode) ?? new Set<string>();
      const cChildrenNode = currTagDeps?.get(pTag);
      if (!cChildrenNode) {
        pushRatchetErr(
          diagnostics,
          `Governance ratchet rejected removal of cacheGovernance.tagDependencies["${pTag}"].`,
          "Preserve cascading cache tag dependency edges so mutations continue evicting dependent views.",
        );
        continue;
      }
      const cChildren = astStrSet(cChildrenNode) ?? new Set<string>();
      for (const depTag of bChildren) {
        if (!cChildren.has(depTag)) {
          pushRatchetErr(
            diagnostics,
            `Governance ratchet rejected removing dependent tag "${depTag}" from cacheGovernance.tagDependencies["${pTag}"].`,
            "Preserve cascading dependent tags in cacheGovernance.tagDependencies.",
          );
        }
      }
    }
  }

  const basePr = astObj(baseTree.get("platformRequirements"));
  if (!basePr || basePr.size === 0) return;
  const currPr = astObj(currTree.get("platformRequirements"));
  if (!currPr) {
    pushRatchetErr(
      diagnostics,
      "Governance ratchet rejected removal of platformRequirements.",
      "Keep platformRequirements declared in supacloud.config.ts.",
    );
    return;
  }
  const bSev = astStr(basePr.get("severity")) ?? "error";
  const cSev = astStr(currPr.get("severity")) ?? "error";
  if (bSev === "error" && cSev === "warn") {
    pushRatchetErr(
      diagnostics,
      'Governance ratchet rejected downgrading platformRequirements.severity from "error" to "warn".',
      "Keep error-level enforcement on platformRequirements.",
    );
  }
  const parseSemver = (raw: string | undefined): readonly [number, number, number] | null => {
    if (!raw) return null;
    const m = /^v?(\d+)\.(\d+)\.(\d+)/.exec(raw.trim());
    return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
  };
  const isLowerSemver = (curr: readonly [number, number, number], base: readonly [number, number, number]): boolean => {
    if (curr[0] !== base[0]) return curr[0] < base[0];
    if (curr[1] !== base[1]) return curr[1] < base[1];
    return curr[2] < base[2];
  };
  for (const verKey of ["minBunVersion", "minCompilerVersion", "minTypeScriptVersion"] as const) {
    const bRaw = astStr(basePr.get(verKey));
    const bVer = parseSemver(bRaw);
    if (!bVer) continue;
    const cRaw = astStr(currPr.get(verKey));
    const cVer = parseSemver(cRaw);
    if (!cVer || isLowerSemver(cVer, bVer)) {
      pushRatchetErr(
        diagnostics,
        `Governance ratchet rejected lowering or removing platformRequirements.${verKey} (${bRaw} -> ${cRaw ?? "removed"}).`,
        `Keep platformRequirements.${verKey} >= ${bRaw}.`,
      );
    }
  }
  const extractPgMajors = (node: Wave6RatchetAstNode | undefined): Set<number> | null => {
    const single = astNum(node);
    if (single !== undefined) return new Set([single]);
    const arr = astArr(node);
    if (!arr) return null;
    const nums = arr.map((el) => astNum(el)).filter((n): n is number => n !== undefined);
    return nums.length > 0 ? new Set(nums) : null;
  };
  const bPg = extractPgMajors(basePr.get("postgresMajor"));
  if (bPg && bPg.size > 0) {
    const cPg = extractPgMajors(currPr.get("postgresMajor"));
    if (!cPg || [...cPg].some((v) => !bPg.has(v))) {
      pushRatchetErr(
        diagnostics,
        "Governance ratchet rejected widening or removing platformRequirements.postgresMajor.",
        "Keep target PostgreSQL major versions within the baseline matrix.",
      );
    }
  }
}

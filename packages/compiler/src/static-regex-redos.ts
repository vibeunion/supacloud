import type { Diagnostic } from "./types";
/**
 * Compile-time Static Regular Expression Catastrophic-Backtracking (ReDoS) Analyzer (`SC6028`):
 * Complements `SC6027` (`source-dynamic-regex-redos`, dynamic `new RegExp(userInput)`) by statically
 * analyzing compile-time regex literals (`/pattern/flags`), static `new RegExp("pattern")`, and
 * declarative `ContractFieldRule.pattern` strings for:
 * 1. Star-height >= 2 nested repetition without a provably disjoint mandatory delimiter
 *    (e.g. `(a+)+$`, `([a-zA-Z]+)*$`, `(.*a){10}`, `([a-z]+\.?)+$`).
 * 2. Overlapping alternation branches inside a quantified group
 *    (e.g. `(a|aa)+$`, `(a|\w)+$`, `(|a)+`).
 */

export interface StaticRegexReDoSFinding {
  readonly kind: "nested-quantifier" | "overlapping-alternation";
  readonly detail: string;
}

interface ParsedQuantifier {
  readonly unbounded: boolean;
  readonly max: number;
  readonly min: number;
  readonly optional: boolean;
}

interface ParsedRegexAtom {
  readonly kind: "lit" | "dot" | "escape" | "class" | "group" | "anchor";
  readonly text: string;
  readonly repeated: boolean;
  readonly optional: boolean;
}

interface ParsedRegexBranch {
  readonly hasRepeatedAtom: boolean;
  readonly atoms: readonly ParsedRegexAtom[];
}

const SAMPLE_ASCII_CHARS: readonly string[] =
  "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_-. :/\\\t@+*$".split("");

const ANCHOR_ESCAPES = new Set(["\\b", "\\B", "\\A", "\\Z", "\\z"]);

function atomCanMatchChar(atom: ParsedRegexAtom, ch: string, flags: string): boolean {
  if (atom.kind === "anchor") return false;
  if (atom.kind === "dot") return ch !== "\n" || flags.includes("s");
  if (atom.kind === "lit") {
    if (flags.includes("i")) {
      return atom.text.toLowerCase() === ch.toLowerCase();
    }
    return atom.text === ch;
  }
  if (atom.kind === "escape" || atom.kind === "class") {
    const cleanFlags = flags.includes("i") ? "i" : "";
    try {
      return new RegExp(`^${atom.text}$`, cleanFlags).test(ch);
    } catch {
      return true;
    }
  }
  return true;
}

/**
 * Recognizes safe delimited repetition idioms such as `(?:\.[a-z0-9_-]+)+` or `(?:\/[A-Za-z0-9_-]+)+`
 * where a mandatory single-char leading (or trailing) delimiter is strictly disjoint from the
 * sole unbounded/high-bound atom inside the branch.
 */
function isUnambiguouslyDelimitedBranch(atoms: readonly ParsedRegexAtom[], flags: string): boolean {
  const nonAnchors = atoms.filter((a) => a.kind !== "anchor");
  if (nonAnchors.length < 2) return false;
  const repeatedAtoms = nonAnchors.filter((a) => a.repeated);
  if (repeatedAtoms.length !== 1) return false;
  const rep = repeatedAtoms[0]!;
  if (rep.kind === "group" || rep.kind === "dot") return false;

  const checkDisjointDelimiter = (delim: ParsedRegexAtom | undefined): boolean => {
    if (!delim || delim.repeated || delim.optional || delim.kind === "group" || delim.kind === "dot") {
      return false;
    }
    for (const c of SAMPLE_ASCII_CHARS) {
      if (atomCanMatchChar(delim, c, flags) && atomCanMatchChar(rep, c, flags)) {
        return false;
      }
    }
    return true;
  };

  const first = nonAnchors[0];
  const last = nonAnchors[nonAnchors.length - 1];
  return checkDisjointDelimiter(first) || checkDisjointDelimiter(last);
}

function hasOverlappingAlternationBranches(
  branches: readonly ParsedRegexBranch[],
  flags: string,
): boolean {
  if (branches.length < 2) return false;
  for (let a = 0; a < branches.length; a += 1) {
    const atomsA = branches[a]!.atoms.filter((x) => x.kind !== "anchor");
    if (atomsA.length === 0 || atomsA.every((x) => x.optional)) {
      return true; // Empty/nullable branch inside quantified group `(|a)+` or `(a?)+`
    }
    for (let b = a + 1; b < branches.length; b += 1) {
      const atomsB = branches[b]!.atoms.filter((x) => x.kind !== "anchor");
      if (atomsB.length === 0 || atomsB.every((x) => x.optional)) {
        return true;
      }
      const firstA = atomsA[0]!;
      const firstB = atomsB[0]!;
      // Check whether initial characters of branch A and branch B can match the same input character
      let sharesPrefixChar = false;
      for (const c of SAMPLE_ASCII_CHARS) {
        if (atomCanMatchChar(firstA, c, flags) && atomCanMatchChar(firstB, c, flags)) {
          sharesPrefixChar = true;
          break;
        }
      }
      if (!sharesPrefixChar) continue;
      // Disjoint fixed-length multi-char literal tokens that diverge immediately on char 2?
      // Even `(a|ab)+` has exponential ambiguity on `"ababab..."` (`ab` vs `a`+`b` if `b` is also a branch,
      // and `(a|aa)+` is classic 2^n on `"aaaa...!"`). Check if one branch is a prefix/overlap of the other
      // or either contains wildcards/classes/quantifiers:
      if (
        firstA.repeated
        || firstB.repeated
        || firstA.kind !== "lit"
        || firstB.kind !== "lit"
        || atomsA.length === 1
        || atomsB.length === 1
      ) {
        return true;
      }
      const litPrefixA = atomsA.map((x) => (x.kind === "lit" && !x.optional && !x.repeated ? x.text : "")).join("");
      const litPrefixB = atomsB.map((x) => (x.kind === "lit" && !x.optional && !x.repeated ? x.text : "")).join("");
      if (
        !litPrefixA
        || !litPrefixB
        || litPrefixA.startsWith(litPrefixB)
        || litPrefixB.startsWith(litPrefixA)
      ) {
        return true;
      }
    }
  }
  return false;
}

/**
 * Statically analyzes a regular expression pattern for exponential catastrophic backtracking (ReDoS).
 * Returns `null` when safe (linear NFA/DFA execution) or a `StaticRegexReDoSFinding` when unsafe.
 */
export function analyzeStaticRegexReDoS(
  pattern: string,
  flags = "",
): StaticRegexReDoSFinding | null {
  if (!pattern || pattern.length === 0) return null;
  let i = 0;
  const n = pattern.length;

  const readQuantifier = (): ParsedQuantifier | null => {
    if (i >= n) return null;
    const ch = pattern[i];
    if (ch === "*") {
      i += 1;
      if (i < n && pattern[i] === "?") i += 1;
      return { unbounded: true, min: 0, max: Number.POSITIVE_INFINITY, optional: true };
    }
    if (ch === "+") {
      i += 1;
      if (i < n && pattern[i] === "?") i += 1;
      return { unbounded: true, min: 1, max: Number.POSITIVE_INFINITY, optional: false };
    }
    if (ch === "?") {
      i += 1;
      if (i < n && pattern[i] === "?") i += 1;
      return { unbounded: false, min: 0, max: 1, optional: true };
    }
    if (ch === "{") {
      const m = /^\{(\d+)(?:,(\d*))?\}\??/.exec(pattern.slice(i));
      if (m) {
        i += m[0].length;
        const min = Number(m[1]);
        const max = m[2] === undefined
          ? min
          : m[2] === ""
            ? Number.POSITIVE_INFINITY
            : Number(m[2]);
        return {
          unbounded: max === Number.POSITIVE_INFINITY,
          min,
          max,
          optional: min === 0,
        };
      }
    }
    return null;
  };

  const parseGroup = (
    depth: number,
  ): { readonly branches: readonly ParsedRegexBranch[]; readonly finding: StaticRegexReDoSFinding | null } => {
    const branches: ParsedRegexBranch[] = [];
    let atoms: ParsedRegexAtom[] = [];
    let hasRepeatedAtom = false;

    while (i < n) {
      const ch = pattern[i]!;
      if (ch === "\\") {
        const seq = pattern.slice(i, Math.min(n, i + 2));
        i += Math.min(2, n - i);
        const q = readQuantifier();
        const isAnchor = ANCHOR_ESCAPES.has(seq);
        const repeated = !isAnchor && Boolean(q && (q.unbounded || q.max >= 8));
        if (repeated) hasRepeatedAtom = true;
        atoms.push({
          kind: isAnchor ? "anchor" : "escape",
          text: seq,
          repeated,
          optional: Boolean(q?.optional),
        });
        continue;
      }

      if (ch === "[") {
        const start = i;
        i += 1;
        if (i < n && pattern[i] === "^") i += 1;
        if (i < n && pattern[i] === "]") i += 1;
        while (i < n && pattern[i] !== "]") {
          if (pattern[i] === "\\") i += 2;
          else i += 1;
        }
        if (i < n && pattern[i] === "]") i += 1;
        const rawClass = pattern.slice(start, i);
        const q = readQuantifier();
        const repeated = Boolean(q && (q.unbounded || q.max >= 8));
        if (repeated) hasRepeatedAtom = true;
        atoms.push({
          kind: "class",
          text: rawClass,
          repeated,
          optional: Boolean(q?.optional),
        });
        continue;
      }

      if (ch === "(") {
        i += 1;
        let isLookaround = false;
        if (i < n && pattern[i] === "?") {
          const rest = pattern.slice(i);
          if (/^\?(?:=|!|<=|<!)/.test(rest)) {
            isLookaround = true;
          }
          const named = /^\?<[A-Za-z_][A-Za-z0-9_]*>/.exec(rest);
          if (named) {
            i += named[0].length;
          } else if (/^\?(?::|=|!|<=|<!)/.test(rest)) {
            i += pattern[i + 1] === "<" ? 3 : 2;
          }
        }
        const sub = parseGroup(depth + 1);
        if (sub.finding) return sub;
        const q = readQuantifier();
        const outerRepeated = Boolean(q && (q.unbounded || q.max >= 5));

        if (!isLookaround && outerRepeated) {
          for (const br of sub.branches) {
            if (br.hasRepeatedAtom && !isUnambiguouslyDelimitedBranch(br.atoms, flags)) {
              return {
                branches: [],
                finding: {
                  kind: "nested-quantifier",
                  detail: `quantified group repeats an inner unbounded/high-bound quantifier (star-height >= 2) without a disjoint delimiter`,
                },
              };
            }
          }
          if (hasOverlappingAlternationBranches(sub.branches, flags)) {
            return {
              branches: [],
              finding: {
                kind: "overlapping-alternation",
                detail: `quantified group contains overlapping or nullable alternation branches causing exponential backtracking`,
              },
            };
          }
          hasRepeatedAtom = true;
        } else if (!isLookaround && sub.branches.some((b) => b.hasRepeatedAtom)) {
          hasRepeatedAtom = true;
        }

        atoms.push({
          kind: "group",
          text: "(...)",
          repeated: outerRepeated,
          optional: Boolean(q?.optional),
        });
        continue;
      }

      if (ch === ")" && depth > 0) {
        i += 1;
        break;
      }

      if (ch === "|") {
        i += 1;
        branches.push({ hasRepeatedAtom, atoms });
        atoms = [];
        hasRepeatedAtom = false;
        continue;
      }

      i += 1;
      const q = readQuantifier();
      const isAnchor = ch === "^" || ch === "$";
      const repeated = !isAnchor && Boolean(q && (q.unbounded || q.max >= 8));
      if (repeated) hasRepeatedAtom = true;
      atoms.push({
        kind: isAnchor ? "anchor" : ch === "." ? "dot" : "lit",
        text: ch,
        repeated,
        optional: Boolean(q?.optional),
      });
    }

    branches.push({ hasRepeatedAtom, atoms });
    return { branches, finding: null };
  };

  return parseGroup(0).finding;
}

export function checkContractPatternReDoS(pattern: string | undefined, path: string, docsUrl: string, locFields: { readonly file?: string; readonly line?: number }): Diagnostic | null {
  if (pattern === undefined) return null;
  const finding = analyzeStaticRegexReDoS(pattern);
  if (!finding) return null;
  return {
    severity: "error",
    code: "source-static-regex-redos",
    errorCode: "SC6028",
    docsUrl,
    ...locFields,
    message: `Contract pattern ${JSON.stringify(pattern)} on "${path}" exhibits catastrophic backtracking risk (${finding.detail}).`,
    suggestion: "Rewrite ContractFieldRule.pattern without nested quantifiers or overlapping alternations so validation runs in linear O(n) time.",
  };
}

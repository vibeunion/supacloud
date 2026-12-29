/**
 * Mechanized falsification, property-based counterexample shrinking, and CLI Cram
 * transcript verification consuming existing TypeBox JSON Schemas,
 * `ContractValidatorSpec` (`Metalama.Patterns.Contracts`), and `ApplicationGraph`
 * definitions without introducing any secondary contract DSL.
 *
 * Pure zero-eval module (no `eval`, `new Function`, `node:vm`, or dynamic `import()`).
 */
import type { ContractFieldRuleSpec, ContractValidatorSpec } from "./contract-codegen";
import type { ApplicationGraph } from "./types";
import { joinRoutePaths } from "./util";

export type ArbitraryGenerationMode = "conforming" | "adversarial" | "mixed";

export interface DeterministicPrng {
  readonly seed: number;
  nextUint32(): number;
  nextFloat(): number;
  nextInt(min: number, max: number): number;
  nextBool(trueBias?: number): boolean;
  pick<T>(items: readonly T[]): T;
}

export function createDeterministicPrng(seed = 0x5eedc0de): DeterministicPrng {
  let state = seed >>> 0;
  const nextUint32 = (): number => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return (t ^ (t >>> 14)) >>> 0;
  };
  const nextFloat = (): number => nextUint32() / 0x1_0000_0000;
  const nextInt = (min: number, max: number): number => {
    const lo = Math.ceil(Math.min(min, max));
    const hi = Math.floor(Math.max(min, max));
    if (hi <= lo) return lo;
    return lo + (nextUint32() % (hi - lo + 1));
  };
  const nextBool = (trueBias = 0.5): boolean => nextFloat() < trueBias;
  const pick = <T>(items: readonly T[]): T => {
    if (items.length === 0) {
      throw new RangeError("DeterministicPrng.pick requires a non-empty array");
    }
    return items[nextUint32() % items.length]!;
  };
  return { seed: seed >>> 0, nextUint32, nextFloat, nextInt, nextBool, pick };
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return (
    value !== null
    && typeof value === "object"
    && !Array.isArray(value)
    && !(value instanceof Date)
    && (typeof Request === "undefined" || !(value instanceof Request))
  );
}

function asFiniteNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function asNonNegInt(value: unknown): number | undefined {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 ? value : undefined;
}

function asStringArray(value: unknown): readonly string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is string => typeof item === "string");
}

const SAFE_ALPHA = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_-";
const ADVERSARIAL_STRINGS: readonly string[] = [
  "",
  " ",
  "  padded  ",
  "quote\"here",
  "slash\\path",
  "line1\nline2\ttab",
  "café-日本語",
  "__proto__",
  "constructor",
  "0",
  "true",
  "null",
  "../../etc/passwd",
  "not-an-email",
  "javascript:alert(1)",
  "00000000-0000-0000-0000-000000000000",
];

function hexSegment(prng: DeterministicPrng, len: number): string {
  const chars = "0123456789abcdef";
  let out = "";
  for (let i = 0; i < len; i += 1) {
    out += chars[prng.nextInt(0, 15)]!;
  }
  return out;
}

function generateUuidV4(prng: DeterministicPrng): string {
  const variantChars = ["8", "9", "a", "b"] as const;
  return `${hexSegment(prng, 8)}-${hexSegment(prng, 4)}-4${hexSegment(prng, 3)}-${prng.pick(variantChars)}${hexSegment(prng, 3)}-${hexSegment(prng, 12)}`;
}

function generateFormattedString(format: string, prng: DeterministicPrng, adversarial: boolean): string {
  if (adversarial) {
    switch (format) {
      case "uuid":
        return prng.pick(["", "not-a-uuid", "1234", generateUuidV4(prng).toUpperCase() + "x"]);
      case "email":
        return prng.pick(["", "invalid", "@example.com", "user@", "a b@c.com"]);
      case "uri":
      case "url":
        return prng.pick(["", "ftp://example.com", "not-a-url", "https://"]);
      case "date-time":
        return prng.pick(["", "2026-13-45T99:00:00Z", "not-a-date"]);
      case "date":
        return prng.pick(["", "2026-02-30", "2026/01/01"]);
      default:
        return prng.pick(ADVERSARIAL_STRINGS);
    }
  }
  switch (format) {
    case "uuid":
      return generateUuidV4(prng);
    case "email":
      return `u${prng.nextInt(1, 9999)}@example.com`;
    case "uri":
    case "url":
      return `https://example.com/items/${prng.nextInt(1, 999)}`;
    case "date-time": {
      const m = String(prng.nextInt(1, 12)).padStart(2, "0");
      const d = String(prng.nextInt(1, 28)).padStart(2, "0");
      const hh = String(prng.nextInt(0, 23)).padStart(2, "0");
      const mm = String(prng.nextInt(0, 59)).padStart(2, "0");
      const ss = String(prng.nextInt(0, 59)).padStart(2, "0");
      return `2026-${m}-${d}T${hh}:${mm}:${ss}.000Z`;
    }
    case "date": {
      const m = String(prng.nextInt(1, 12)).padStart(2, "0");
      const d = String(prng.nextInt(1, 28)).padStart(2, "0");
      return `2026-${m}-${d}`;
    }
    default:
      return `str_${prng.nextInt(0, 9999)}`;
  }
}

function generateStringValue(
  schema: Readonly<Record<string, unknown>>,
  prng: DeterministicPrng,
  adversarial: boolean,
): string {
  const format = typeof schema["format"] === "string" ? schema["format"] : undefined;
  const minLength = asNonNegInt(schema["minLength"]) ?? 0;
  const maxLength = asNonNegInt(schema["maxLength"]) ?? Math.max(minLength + 12, 24);
  if (format !== undefined) {
    return generateFormattedString(format, prng, adversarial);
  }
  if (adversarial) {
    const choice = prng.nextInt(0, 3);
    if (choice === 0) return prng.pick(ADVERSARIAL_STRINGS);
    if (choice === 1 && minLength > 0) return "a".repeat(Math.max(0, minLength - 1));
    if (choice === 2 && asNonNegInt(schema["maxLength"]) !== undefined) {
      return "x".repeat(maxLength + 1);
    }
    return ` ${prng.pick(ADVERSARIAL_STRINGS)} `;
  }
  const hi = Math.max(minLength, Math.min(maxLength, minLength + 16));
  const targetLen = prng.nextInt(minLength, hi);
  let out = "";
  for (let i = 0; i < targetLen; i += 1) {
    out += SAFE_ALPHA[prng.nextInt(0, SAFE_ALPHA.length - 1)]!;
  }
  // Occasionally include JSON-escaping edge characters when no restrictive pattern is set.
  if (schema["pattern"] === undefined && targetLen >= 4 && prng.nextBool(0.15)) {
    const special = prng.pick(["\"", "\\", "\n", "é"]);
    out = `${out.slice(0, targetLen - 1)}${special}`;
  }
  return out;
}

function generateNumberValue(
  schema: Readonly<Record<string, unknown>>,
  isInteger: boolean,
  prng: DeterministicPrng,
  adversarial: boolean,
): number {
  const min = asFiniteNumber(schema["minimum"]);
  const max = asFiniteNumber(schema["maximum"]);
  const exMin = asFiniteNumber(schema["exclusiveMinimum"]);
  const exMax = asFiniteNumber(schema["exclusiveMaximum"]);
  const multipleOf = asFiniteNumber(schema["multipleOf"]);

  if (adversarial) {
    const candidates: number[] = [-0, 0, -1, 1.5, Number.MAX_SAFE_INTEGER, Number.MIN_SAFE_INTEGER];
    if (min !== undefined) candidates.push(min - 1, min);
    if (max !== undefined) candidates.push(max + 1, max);
    if (exMin !== undefined) candidates.push(exMin, exMin - 1);
    if (exMax !== undefined) candidates.push(exMax, exMax + 1);
    if (multipleOf !== undefined && multipleOf > 0) candidates.push(multipleOf / 2, multipleOf + 0.3);
    if (isInteger) candidates.push(1.25, -0.5);
    return prng.pick(candidates);
  }

  let lo = exMin !== undefined ? (isInteger ? Math.floor(exMin) + 1 : exMin + 0.01) : (min ?? -100);
  let hi = exMax !== undefined ? (isInteger ? Math.ceil(exMax) - 1 : exMax - 0.01) : (max ?? 100);
  if (lo > hi) {
    lo = min ?? exMin ?? 0;
    hi = max ?? exMax ?? lo;
  }

  if (multipleOf !== undefined && multipleOf > 0) {
    const kLo = Math.ceil(lo / multipleOf - 1e-9);
    const kHi = Math.floor(hi / multipleOf + 1e-9);
    if (kLo <= kHi) {
      const val = prng.nextInt(kLo, kHi) * multipleOf;
      return isInteger ? Math.round(val) : Number(val.toFixed(6));
    }
  }

  if (isInteger) {
    return prng.nextInt(Math.ceil(lo), Math.floor(hi));
  }
  const raw = lo + (hi - lo) * prng.nextFloat();
  return Number(raw.toFixed(4));
}

export interface ArbitrarySchemaOptions {
  readonly mode?: ArbitraryGenerationMode;
  readonly maxDepth?: number;
}

export function generateArbitraryJsonFromSchema(
  schema: Readonly<Record<string, unknown>>,
  prng: DeterministicPrng,
  options: ArbitrarySchemaOptions = {},
): unknown {
  const mode = options.mode ?? "mixed";
  const maxDepth = options.maxDepth ?? 3;
  const adversarial = mode === "adversarial" || (mode === "mixed" && prng.nextBool(0.4));

  if (Object.prototype.hasOwnProperty.call(schema, "const")) {
    if (adversarial && prng.nextBool(0.6)) return "__not_const__";
    return schema["const"];
  }

  if (Array.isArray(schema["enum"]) && schema["enum"].length > 0) {
    const enumVals = schema["enum"] as readonly unknown[];
    if (adversarial && prng.nextBool(0.5)) return "__invalid_enum__";
    return prng.pick(enumVals);
  }

  const branches = Array.isArray(schema["anyOf"])
    ? (schema["anyOf"] as readonly unknown[])
    : Array.isArray(schema["oneOf"])
      ? (schema["oneOf"] as readonly unknown[])
      : undefined;
  if (branches && branches.length > 0) {
    const recordBranches = branches.filter(isPlainRecord);
    if (recordBranches.length > 0) {
      if (mode === "adversarial" && prng.nextBool(0.25)) {
        return prng.pick([null, undefined, [], { __bogus: true }]);
      }
      return generateArbitraryJsonFromSchema(prng.pick(recordBranches), prng, {
        mode,
        maxDepth: Math.max(0, maxDepth - 1),
      });
    }
  }

  const rawType = schema["type"];
  const typeList = Array.isArray(rawType)
    ? rawType.filter((t): t is string => typeof t === "string")
    : typeof rawType === "string"
      ? [rawType]
      : isPlainRecord(schema["properties"])
        ? ["object"]
        : [];
  const chosenType = typeList.length > 0 ? prng.pick(typeList) : "string";

  if (adversarial && prng.nextBool(0.15)) {
    return prng.pick([null, 123, "wrong-type", [], {}]);
  }

  switch (chosenType) {
    case "null":
      return adversarial ? "not-null" : null;
    case "boolean":
      return adversarial && prng.nextBool(0.5) ? prng.pick(["true", 1, 0, null]) : prng.nextBool();
    case "integer":
      return generateNumberValue(schema, true, prng, adversarial);
    case "number":
      return generateNumberValue(schema, false, prng, adversarial);
    case "string":
      return generateStringValue(schema, prng, adversarial);
    case "array": {
      const itemSchema = isPlainRecord(schema["items"]) ? schema["items"] : { type: "string" };
      const minItems = asNonNegInt(schema["minItems"]) ?? 0;
      const maxItems = asNonNegInt(schema["maxItems"]) ?? Math.min(minItems + 3, 5);
      const uniqueItems = schema["uniqueItems"] === true;
      if (maxDepth <= 0) return [];
      let len = prng.nextInt(minItems, Math.max(minItems, Math.min(maxItems, minItems + 3)));
      if (adversarial && prng.nextBool(0.5)) {
        len = minItems > 0 && prng.nextBool() ? minItems - 1 : maxItems + 1;
      }
      const items: unknown[] = [];
      const seenKeys = new Set<string>();
      for (let i = 0; i < len; i += 1) {
        let candidate = generateArbitraryJsonFromSchema(itemSchema, prng, {
          mode,
          maxDepth: maxDepth - 1,
        });
        if (uniqueItems && !adversarial) {
          let attempts = 0;
          while (seenKeys.has(JSON.stringify(candidate)) && attempts < 8) {
            candidate = generateArbitraryJsonFromSchema(itemSchema, prng, {
              mode: "conforming",
              maxDepth: maxDepth - 1,
            });
            attempts += 1;
          }
          const key = JSON.stringify(candidate);
          if (seenKeys.has(key)) continue;
          seenKeys.add(key);
        }
        items.push(candidate);
      }
      if (uniqueItems && adversarial && items.length > 0 && prng.nextBool(0.5)) {
        items.push(items[0]);
      }
      return items;
    }
    case "object": {
      if (maxDepth <= 0) return {};
      const props = isPlainRecord(schema["properties"]) ? schema["properties"] : {};
      const requiredSet = new Set(asStringArray(schema["required"]));
      const obj: Record<string, unknown> = {};
      for (const [key, propSchema] of Object.entries(props)) {
        if (!isPlainRecord(propSchema)) continue;
        const isReq = requiredSet.has(key);
        if (isReq && adversarial && prng.nextBool(0.2)) continue;
        if (!isReq && prng.nextBool(0.35)) continue;
        obj[key] = generateArbitraryJsonFromSchema(propSchema, prng, {
          mode,
          maxDepth: maxDepth - 1,
        });
      }
      if (adversarial && schema["additionalProperties"] === false && prng.nextBool(0.4)) {
        obj["__unexpectedProp"] = "extra";
      }
      return obj;
    }
    default:
      return null;
  }
}

function setContractNestedPath(target: Record<string, unknown>, path: string, value: unknown): void {
  const segments = path.split(".");
  let cursor: Record<string, unknown> = target;
  for (let i = 0; i < segments.length; i += 1) {
    const raw = segments[i]!;
    const isArray = raw.endsWith("[]");
    const key = isArray ? raw.slice(0, -2) : raw;
    const isLeaf = i === segments.length - 1;
    if (isLeaf) {
      cursor[key] = isArray && !Array.isArray(value) ? [value] : value;
      return;
    }
    if (isArray) {
      const existing = cursor[key];
      const arr = Array.isArray(existing) ? existing : [];
      if (arr.length === 0 || !isPlainRecord(arr[0])) {
        arr[0] = {};
      }
      cursor[key] = arr;
      cursor = arr[0] as Record<string, unknown>;
    } else {
      const existing = cursor[key];
      if (!isPlainRecord(existing)) {
        cursor[key] = {};
      }
      cursor = cursor[key] as Record<string, unknown>;
    }
  }
}

function generateValueForContractRule(
  rule: ContractFieldRuleSpec,
  prng: DeterministicPrng,
  adversarial: boolean,
): unknown {
  if (rule.oneOf !== undefined && rule.oneOf.length > 0) {
    if (adversarial && prng.nextBool(0.5)) return "__invalid_one_of__";
    return prng.pick(rule.oneOf);
  }
  if (rule.notOneOf !== undefined && rule.notOneOf.length > 0 && adversarial && prng.nextBool(0.5)) {
    return prng.pick(rule.notOneOf);
  }
  if (rule.email) return generateFormattedString("email", prng, adversarial);
  if (rule.uuid) return generateFormattedString("uuid", prng, adversarial);
  if (rule.url) return generateFormattedString("url", prng, adversarial);
  if (rule.phone) {
    return adversarial
      ? prng.pick(["", "123", "+000", "abc"])
      : `+1415555${String(prng.nextInt(1000, 9999))}`;
  }
  if (rule.uniqueItems) {
    const base = [`item_${prng.nextInt(1, 5)}`, `item_${prng.nextInt(6, 10)}`];
    if (adversarial && prng.nextBool(0.5)) base.push(base[0]!);
    return base;
  }
  const hasNumeric =
    rule.integer === true
    || rule.min !== undefined
    || rule.max !== undefined
    || rule.exclusiveMin !== undefined
    || rule.exclusiveMax !== undefined
    || rule.multipleOf !== undefined
    || rule.positive === true
    || rule.nonNegative === true;
  if (hasNumeric) {
    const numSchema: Record<string, unknown> = {
      ...(rule.min !== undefined ? { minimum: rule.min } : {}),
      ...(rule.max !== undefined ? { maximum: rule.max } : {}),
      ...(rule.exclusiveMin !== undefined ? { exclusiveMinimum: rule.exclusiveMin } : {}),
      ...(rule.exclusiveMax !== undefined ? { exclusiveMaximum: rule.exclusiveMax } : {}),
      ...(rule.multipleOf !== undefined ? { multipleOf: rule.multipleOf } : {}),
      ...(rule.positive && rule.exclusiveMin === undefined ? { exclusiveMinimum: 0 } : {}),
      ...(rule.nonNegative && rule.min === undefined ? { minimum: 0 } : {}),
    };
    return generateNumberValue(numSchema, rule.integer === true, prng, adversarial);
  }
  const strSchema: Record<string, unknown> = {
    ...(rule.minLength !== undefined ? { minLength: rule.minLength } : {}),
    ...(rule.maxLength !== undefined ? { maxLength: rule.maxLength } : {}),
  };
  let s = generateStringValue(strSchema, prng, adversarial);
  if (rule.trimmed && adversarial && prng.nextBool(0.5)) {
    s = ` ${s} `;
  }
  if (rule.notEmpty && !adversarial && s.trim().length === 0) {
    s = "valid";
  }
  return s;
}

export function generateArbitraryForContractSpec(
  spec: ContractValidatorSpec,
  prng: DeterministicPrng,
  options: { readonly mode?: ArbitraryGenerationMode; readonly phase?: "precondition" | "postcondition" } = {},
): Record<string, unknown> {
  const mode = options.mode ?? "mixed";
  const phase = options.phase ?? "precondition";
  const adversarial = mode === "adversarial" || (mode === "mixed" && prng.nextBool(0.5));
  const payload: Record<string, unknown> = {};
  const rules = spec.fields.filter((f) => (f.phase ?? "precondition") === phase);
  for (const rule of rules) {
    if (!rule.required && adversarial && prng.nextBool(0.25)) continue;
    if (rule.required && adversarial && prng.nextBool(0.2)) continue;
    const val = generateValueForContractRule(rule, prng, adversarial);
    setContractNestedPath(payload, rule.path, val);
  }
  // Ensure peer fields referenced by cross-field comparisons are populated.
  for (const rule of rules) {
    const selfVal = readContractPath(payload, rule.path.split("."));
    if (rule.lessThanField !== undefined) {
      if (typeof selfVal === "number") {
        setContractNestedPath(payload, rule.lessThanField, adversarial ? selfVal - 1 : selfVal + 1);
      }
    }
    if (rule.lessThanOrEqualField !== undefined) {
      if (typeof selfVal === "number") {
        setContractNestedPath(payload, rule.lessThanOrEqualField, adversarial ? selfVal - 1 : selfVal);
      }
    }
    if (rule.greaterThanField !== undefined) {
      if (typeof selfVal === "number") {
        setContractNestedPath(payload, rule.greaterThanField, adversarial ? selfVal + 1 : selfVal - 1);
      }
    }
    if (rule.greaterThanOrEqualField !== undefined) {
      if (typeof selfVal === "number") {
        setContractNestedPath(payload, rule.greaterThanOrEqualField, adversarial ? selfVal + 1 : selfVal);
      }
    }
    if (rule.equalsField !== undefined && selfVal !== undefined) {
      setContractNestedPath(payload, rule.equalsField, adversarial ? "__mismatch__" : selfVal);
    }
    if (rule.notEqualsField !== undefined && selfVal !== undefined) {
      setContractNestedPath(payload, rule.notEqualsField, adversarial ? selfVal : `${String(selfVal)}_other`);
    }
  }
  return payload;
}

export function shrinkJsonCounterexample(value: unknown): readonly unknown[] {
  const candidates: unknown[] = [];
  if (typeof value === "number") {
    if (!Number.isFinite(value) || value === 0) return candidates;
    candidates.push(0);
    if (Math.abs(value) > 1) {
      const half = value / 2;
      candidates.push(Number.isInteger(value) ? Math.trunc(half) : Number(half.toFixed(4)));
      candidates.push(value > 0 ? value - 1 : value + 1);
    }
    return candidates;
  }
  if (typeof value === "string") {
    if (value.length === 0) return candidates;
    candidates.push("");
    if (value.length > 1) {
      const mid = Math.floor(value.length / 2);
      candidates.push(value.slice(0, mid));
      candidates.push(value.slice(mid));
      if (value.length <= 16) {
        for (let i = 0; i < value.length; i += 1) {
          candidates.push(value.slice(0, i) + value.slice(i + 1));
        }
      }
    }
    return candidates;
  }
  if (Array.isArray(value)) {
    if (value.length === 0) return candidates;
    candidates.push([]);
    if (value.length > 1) {
      const mid = Math.floor(value.length / 2);
      candidates.push(value.slice(0, mid));
      candidates.push(value.slice(mid));
      for (let i = 0; i < value.length; i += 1) {
        candidates.push([...value.slice(0, i), ...value.slice(i + 1)]);
      }
    }
    for (let i = 0; i < value.length; i += 1) {
      for (const shrunkElem of shrinkJsonCounterexample(value[i])) {
        const clone = [...value];
        clone[i] = shrunkElem;
        candidates.push(clone);
      }
    }
    return candidates;
  }
  if (isPlainRecord(value)) {
    const keys = Object.keys(value);
    if (keys.length === 0) return candidates;
    for (const key of keys) {
      const withoutKey: Record<string, unknown> = {};
      for (const k of keys) {
        if (k !== key) withoutKey[k] = value[k];
      }
      candidates.push(withoutKey);
    }
    for (const key of keys) {
      for (const shrunkChild of shrinkJsonCounterexample(value[key])) {
        const next: Record<string, unknown> = { ...value, [key]: shrunkChild };
        candidates.push(next);
      }
    }
    return candidates;
  }
  return candidates;
}

export type PropertyPredicateOutcome =
  | boolean
  | { readonly ok: boolean; readonly reason?: string };

export interface PropertyFalsificationOptions<T> {
  readonly seed?: number;
  readonly iterations?: number;
  readonly maxShrinkSteps?: number;
  readonly generate: (prng: DeterministicPrng, iteration: number) => T;
  readonly shrink?: (value: T) => readonly T[];
  readonly predicate: (value: T) => PropertyPredicateOutcome;
}

export interface PropertyFalsificationResult<T> {
  readonly ok: boolean;
  readonly seed: number;
  readonly iterationsRun: number;
  readonly counterexample?: T;
  readonly minimalCounterexample?: T;
  readonly shrinkSteps: number;
  readonly failureReason?: string;
}

function normalizeOutcome(outcome: PropertyPredicateOutcome): { readonly ok: boolean; readonly reason?: string } {
  if (typeof outcome === "boolean") {
    return { ok: outcome };
  }
  return outcome;
}

export function runPropertyFalsification<T>(
  options: PropertyFalsificationOptions<T>,
): PropertyFalsificationResult<T> {
  const seed = (options.seed ?? 0x5eedc0de) >>> 0;
  const iterations = Math.max(1, options.iterations ?? 200);
  const maxShrinkSteps = Math.max(0, options.maxShrinkSteps ?? 128);
  const prng = createDeterministicPrng(seed);

  for (let i = 0; i < iterations; i += 1) {
    const candidate = options.generate(prng, i);
    const outcome = normalizeOutcome(options.predicate(candidate));
    if (!outcome.ok) {
      let current = candidate;
      let currentReason = outcome.reason;
      let shrinkSteps = 0;
      if (options.shrink) {
        while (shrinkSteps < maxShrinkSteps) {
          let foundSmaller = false;
          for (const nextCandidate of options.shrink(current)) {
            if (shrinkSteps >= maxShrinkSteps) break;
            const nextOutcome = normalizeOutcome(options.predicate(nextCandidate));
            if (!nextOutcome.ok) {
              current = nextCandidate;
              currentReason = nextOutcome.reason ?? currentReason;
              shrinkSteps += 1;
              foundSmaller = true;
              break;
            }
          }
          if (!foundSmaller) break;
        }
      }
      return {
        ok: false,
        seed,
        iterationsRun: i + 1,
        counterexample: candidate,
        minimalCounterexample: current,
        shrinkSteps,
        ...(currentReason !== undefined ? { failureReason: currentReason } : {}),
      };
    }
  }

  return {
    ok: true,
    seed,
    iterationsRun: iterations,
    shrinkSteps: 0,
  };
}

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const URL_RE = /^https?:\/\/[^\s/$.?#].[^\s]*$/i;
const PHONE_RE = /^\+?[1-9]\d{6,14}$/;

function readContractPath(root: Record<string, unknown>, segments: readonly string[]): unknown {
  let cursor: unknown = root;
  for (let i = 0; i < segments.length; i += 1) {
    const key = segments[i];
    if (key === undefined || !isPlainRecord(cursor) || !Object.prototype.hasOwnProperty.call(cursor, key)) {
      return undefined;
    }
    cursor = cursor[key];
  }
  return cursor;
}

function unwrapContractInput(input: unknown): unknown {
  if (
    !isPlainRecord(input)
    || !Object.prototype.hasOwnProperty.call(input, "body")
    || !Object.prototype.hasOwnProperty.call(input, "params")
    || !Object.prototype.hasOwnProperty.call(input, "query")
  ) {
    return input;
  }
  const params = input["params"];
  const query = input["query"];
  if (!isPlainRecord(params) || !isPlainRecord(query)) {
    return input;
  }
  const body = input["body"];
  const headers = input["headers"];
  const cookie = input["cookie"];
  return {
    ...params,
    ...query,
    ...(isPlainRecord(body) ? body : {}),
    body,
    params,
    query,
    ...(headers !== undefined ? { headers } : {}),
    ...(cookie !== undefined ? { cookie } : {}),
  };
}

function checkRuleValue(
  value: unknown,
  pathLabel: string,
  rule: ContractFieldRuleSpec,
  root: Record<string, unknown>,
  violationPaths: string[],
): void {
  if (rule.required && (value === undefined || value === null)) {
    violationPaths.push(pathLabel);
    return;
  }
  if (value === undefined || value === null) return;
  if (rule.notEmpty) {
    if ((typeof value === "string" && value.trim().length === 0) || (Array.isArray(value) && value.length === 0)) {
      violationPaths.push(pathLabel);
    }
  }
  if (rule.trimmed && typeof value === "string" && value !== value.trim()) {
    violationPaths.push(pathLabel);
  }
  if (rule.minLength !== undefined && (typeof value === "string" || Array.isArray(value)) && value.length < rule.minLength) {
    violationPaths.push(pathLabel);
  }
  if (rule.maxLength !== undefined && (typeof value === "string" || Array.isArray(value)) && value.length > rule.maxLength) {
    violationPaths.push(pathLabel);
  }
  if (rule.integer && (typeof value !== "number" || !Number.isInteger(value))) {
    violationPaths.push(pathLabel);
  }
  if (rule.min !== undefined && (typeof value !== "number" || !Number.isFinite(value) || value < rule.min)) {
    violationPaths.push(pathLabel);
  }
  if (rule.max !== undefined && (typeof value !== "number" || !Number.isFinite(value) || value > rule.max)) {
    violationPaths.push(pathLabel);
  }
  if (rule.exclusiveMin !== undefined && (typeof value !== "number" || !Number.isFinite(value) || value <= rule.exclusiveMin)) {
    violationPaths.push(pathLabel);
  }
  if (rule.exclusiveMax !== undefined && (typeof value !== "number" || !Number.isFinite(value) || value >= rule.exclusiveMax)) {
    violationPaths.push(pathLabel);
  }
  if (
    rule.multipleOf !== undefined
    && (typeof value !== "number" || !Number.isFinite(value) || Math.abs((value / rule.multipleOf) - Math.round(value / rule.multipleOf)) > 1e-9)
  ) {
    violationPaths.push(pathLabel);
  }
  if (rule.positive && (typeof value !== "number" || !Number.isFinite(value) || value <= 0)) {
    violationPaths.push(pathLabel);
  }
  if (rule.nonNegative && (typeof value !== "number" || !Number.isFinite(value) || value < 0)) {
    violationPaths.push(pathLabel);
  }
  if (rule.email && (typeof value !== "string" || !EMAIL_RE.test(value))) {
    violationPaths.push(pathLabel);
  }
  if (rule.uuid && (typeof value !== "string" || !UUID_RE.test(value))) {
    violationPaths.push(pathLabel);
  }
  if (rule.url && (typeof value !== "string" || !URL_RE.test(value))) {
    violationPaths.push(pathLabel);
  }
  if (rule.phone && (typeof value !== "string" || !PHONE_RE.test(value))) {
    violationPaths.push(pathLabel);
  }
  if (rule.uniqueItems && Array.isArray(value)) {
    const seen = new Set<string>();
    for (const item of value) {
      const k = JSON.stringify(item);
      if (seen.has(k)) {
        violationPaths.push(pathLabel);
        break;
      }
      seen.add(k);
    }
  }
  if (rule.pattern !== undefined) {
    const re = new RegExp(rule.pattern);
    if (typeof value !== "string" || !re.test(value)) {
      violationPaths.push(pathLabel);
    }
  }
  if (rule.oneOf !== undefined && !rule.oneOf.some((lit) => value === lit)) {
    violationPaths.push(pathLabel);
  }
  if (rule.notOneOf !== undefined && rule.notOneOf.some((lit) => value === lit)) {
    violationPaths.push(pathLabel);
  }

  const checkOrder = (peerPath: string | undefined, op: "<" | "<=" | ">" | ">="): void => {
    if (!peerPath || peerPath.includes("[]")) return;
    const peer = readContractPath(root, peerPath.split("."));
    if (peer === undefined || peer === null) return;
    const okNum = typeof value === "number" && typeof peer === "number" && (
      op === "<" ? value < peer : op === "<=" ? value <= peer : op === ">" ? value > peer : value >= peer
    );
    const okStr = typeof value === "string" && typeof peer === "string" && (
      op === "<" ? value < peer : op === "<=" ? value <= peer : op === ">" ? value > peer : value >= peer
    );
    if (!okNum && !okStr) violationPaths.push(pathLabel);
  };
  checkOrder(rule.lessThanField, "<");
  checkOrder(rule.lessThanOrEqualField, "<=");
  checkOrder(rule.greaterThanField, ">");
  checkOrder(rule.greaterThanOrEqualField, ">=");
  if (rule.equalsField !== undefined && !rule.equalsField.includes("[]")) {
    const peer = readContractPath(root, rule.equalsField.split("."));
    if (peer !== undefined && value !== peer) violationPaths.push(pathLabel);
  }
  if (rule.notEqualsField !== undefined && !rule.notEqualsField.includes("[]")) {
    const peer = readContractPath(root, rule.notEqualsField.split("."));
    if (peer !== undefined && value === peer) violationPaths.push(pathLabel);
  }
}

function evaluateRuleAtSegments(
  cursor: unknown,
  segments: readonly string[],
  index: number,
  pathPrefix: string,
  rule: ContractFieldRuleSpec,
  root: Record<string, unknown>,
  violationPaths: string[],
): void {
  const rawSeg = segments[index];
  if (rawSeg === undefined) return;
  const isArray = rawSeg.endsWith("[]");
  const key = isArray ? rawSeg.slice(0, -2) : rawSeg;
  const label = pathPrefix ? `${pathPrefix}.${key}` : key;
  const val = isPlainRecord(cursor) && Object.prototype.hasOwnProperty.call(cursor, key)
    ? cursor[key]
    : undefined;
  const isLeaf = index === segments.length - 1;

  if (isArray) {
    if (Array.isArray(val)) {
      for (let i = 0; i < val.length; i += 1) {
        const elemLabel = `${label}[${i}]`;
        if (isLeaf) {
          checkRuleValue(val[i], elemLabel, rule, root, violationPaths);
        } else if (isPlainRecord(val[i])) {
          evaluateRuleAtSegments(val[i], segments, index + 1, elemLabel, rule, root, violationPaths);
        }
      }
    } else if (rule.required || rule.notEmpty) {
      violationPaths.push(label);
    }
    return;
  }

  if (isLeaf) {
    checkRuleValue(val, label, rule, root, violationPaths);
  } else if (isPlainRecord(val)) {
    evaluateRuleAtSegments(val, segments, index + 1, label, rule, root, violationPaths);
  }
}

export function evaluateContractSpecReference(
  spec: ContractValidatorSpec,
  payload: unknown,
  phase: "precondition" | "postcondition" = "precondition",
): { readonly ok: boolean; readonly violationPaths: readonly string[] } {
  const normalized = phase === "precondition" ? unwrapContractInput(payload) : payload;
  if (!isPlainRecord(normalized)) {
    return { ok: false, violationPaths: ["$root"] };
  }
  const violationPaths: string[] = [];
  for (const rule of spec.fields) {
    if ((rule.phase ?? "precondition") !== phase) continue;
    evaluateRuleAtSegments(normalized, rule.path.split("."), 0, "", rule, normalized, violationPaths);
  }
  return { ok: violationPaths.length === 0, violationPaths };
}

export interface GovernanceTestActor {
  readonly id: string;
  readonly permissions: readonly string[];
}

export interface GovernanceFalsificationCounterexample {
  readonly kind:
    | "unprotected-mutating-route"
    | "command-missing-permission"
    | "command-missing-transaction"
    | "wildcard-actor-escalation";
  readonly module: string;
  readonly operation: string;
  readonly requiredPermission?: string;
  readonly actorId?: string;
  readonly reason: string;
}

export interface GovernanceFalsificationOptions {
  readonly mutatingMethods?: readonly string[];
  readonly testActors?: readonly GovernanceTestActor[];
}

export interface GovernanceFalsificationReport {
  readonly ok: boolean;
  readonly checkedRoutes: number;
  readonly checkedCommands: number;
  readonly counterexamples: readonly GovernanceFalsificationCounterexample[];
}

function isPermissionGrantedByList(requiredPermission: string, grantedList: readonly string[]): boolean {
  for (const granted of grantedList) {
    if (granted === "*" || granted === requiredPermission) return true;
    if (granted.endsWith(":*") || granted.endsWith(".*")) {
      const prefix = granted.slice(0, -2);
      if (requiredPermission.startsWith(`${prefix}:`) || requiredPermission.startsWith(`${prefix}.`)) {
        return true;
      }
    }
    if (granted.startsWith("*:") || granted.startsWith("*.")) {
      const suffix = granted.slice(1);
      if (requiredPermission.endsWith(suffix)) {
        return true;
      }
    }
  }
  return false;
}

export function falsifyGovernancePermissionMatrix(
  graph: ApplicationGraph,
  options: GovernanceFalsificationOptions = {},
): GovernanceFalsificationReport {
  const mutatingMethods = new Set(
    (options.mutatingMethods ?? ["POST", "PUT", "PATCH", "DELETE"]).map((m) => m.toUpperCase()),
  );
  const testActors = options.testActors ?? [
    { id: "anonymous", permissions: [] },
    { id: "readonly-viewer", permissions: ["*:read"] },
  ];
  const counterexamples: GovernanceFalsificationCounterexample[] = [];
  let checkedRoutes = 0;
  let checkedCommands = 0;

  for (const mod of graph.modules) {
    const commandsByRef = new Map(mod.commands.flatMap((c) => [[c.name, c] as const, [c.className, c] as const]));

    for (const cmd of mod.commands) {
      checkedCommands += 1;
      if (!cmd.permission || cmd.permission.trim().length === 0) {
        counterexamples.push({
          kind: "command-missing-permission",
          module: mod.name,
          operation: cmd.name,
          reason: `Command "${cmd.name}" does not declare a required permission guard`,
        });
      }
      if (cmd.transaction !== "required") {
        counterexamples.push({
          kind: "command-missing-transaction",
          module: mod.name,
          operation: cmd.name,
          reason: `Command "${cmd.name}" does not declare transaction: "required"`,
        });
      }
    }

    for (const ctrl of mod.controllers) {
      for (const route of ctrl.routes) {
        checkedRoutes += 1;
        const method = route.method.toUpperCase();
        const opLabel = `${method} ${joinRoutePaths(ctrl.path, route.path)}`;
        const boundCmd = route.command !== undefined ? commandsByRef.get(route.command) : undefined;
        const effectivePerm = route.permission ?? boundCmd?.permission;
        const isPublic = route.auth === "public";

        if (mutatingMethods.has(method) && (isPublic || !effectivePerm)) {
          counterexamples.push({
            kind: "unprotected-mutating-route",
            module: mod.name,
            operation: opLabel,
            reason: isPublic
              ? `Mutating route ${opLabel} is explicitly public`
              : `Mutating route ${opLabel} lacks both route permission and command permission`,
          });
          continue;
        }

        if (mutatingMethods.has(method) && effectivePerm) {
          for (const actor of testActors) {
            const isLeastPrivilegeActor = actor.permissions.length === 0
              || actor.permissions.every((p) => p.endsWith(":read") || p === "read");
            if (isLeastPrivilegeActor && isPermissionGrantedByList(effectivePerm, actor.permissions)) {
              counterexamples.push({
                kind: "wildcard-actor-escalation",
                module: mod.name,
                operation: opLabel,
                requiredPermission: effectivePerm,
                actorId: actor.id,
                reason: `Least-privilege actor "${actor.id}" matched mutating permission "${effectivePerm}"`,
              });
            }
          }
        }
      }
    }
  }

  return {
    ok: counterexamples.length === 0,
    checkedRoutes,
    checkedCommands,
    counterexamples,
  };
}

export interface CramBlock {
  readonly index: number;
  readonly command: string;
  readonly expectedLines: readonly string[];
  readonly expectedExitCode: number;
  readonly rawStartLine: number;
  readonly rawEndLine: number;
}

export interface CramCommandOutput {
  readonly stdout: string;
  readonly stderr: string;
  readonly exitCode: number;
}

export interface CramMismatch {
  readonly blockIndex: number;
  readonly command: string;
  readonly expectedExitCode: number;
  readonly actualExitCode: number;
  readonly expectedLines: readonly string[];
  readonly actualLines: readonly string[];
  readonly reason: string;
}

export interface CramVerificationOptions {
  readonly normalizers?: readonly { readonly pattern: RegExp; readonly replacement: string }[];
  readonly update?: boolean;
}

export interface CramVerificationResult {
  readonly ok: boolean;
  readonly blocksRun: number;
  readonly mismatches: readonly CramMismatch[];
  readonly updatedTranscript: string;
}

export function parseCramTranscript(transcript: string): readonly CramBlock[] {
  const lines = transcript.replace(/\r\n/g, "\n").split("\n");
  const blocks: CramBlock[] = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i]!;
    if (line.startsWith("  $ ")) {
      const startLine = i;
      const command = line.slice(4);
      const outputLines: string[] = [];
      let expectedExitCode = 0;
      i += 1;
      while (i < lines.length) {
        const nextLine = lines[i]!;
        if (nextLine.startsWith("  $ ")) break;
        if (nextLine.startsWith("  ")) {
          outputLines.push(nextLine.slice(2));
          i += 1;
        } else {
          break;
        }
      }
      if (outputLines.length > 0) {
        const last = outputLines[outputLines.length - 1]!;
        const exitMatch = /^\[(\d+)\]$/.exec(last);
        if (exitMatch) {
          expectedExitCode = Number.parseInt(exitMatch[1]!, 10);
          outputLines.pop();
        }
      }
      blocks.push({
        index: blocks.length,
        command,
        expectedLines: outputLines,
        expectedExitCode,
        rawStartLine: startLine,
        rawEndLine: i,
      });
      continue;
    }
    i += 1;
  }
  return blocks;
}

function globLineToRegExp(pattern: string): RegExp {
  const escaped = pattern.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".");
  return new RegExp(`^${escaped}$`);
}

function cramLineMatches(expected: string, actual: string): boolean {
  if (expected.endsWith(" (glob)")) {
    const pat = expected.slice(0, -" (glob)".length);
    return globLineToRegExp(pat).test(actual);
  }
  if (expected.endsWith(" (re)")) {
    const pat = expected.slice(0, -" (re)".length);
    return new RegExp(pat).test(actual);
  }
  return expected === actual;
}

function normalizeCramOutput(
  output: CramCommandOutput,
  normalizers: readonly { readonly pattern: RegExp; readonly replacement: string }[],
): readonly string[] {
  const combined = `${output.stdout}${output.stderr}`.replace(/\r\n/g, "\n");
  const stripped = combined.endsWith("\n") ? combined.slice(0, -1) : combined;
  if (stripped.length === 0) return [];
  return stripped.split("\n").map((line) => {
    let cur = line;
    for (const norm of normalizers) {
      cur = cur.replace(norm.pattern, norm.replacement);
    }
    return cur;
  });
}

export async function verifyCramTranscript(
  transcript: string,
  runner: (command: string) => Promise<CramCommandOutput> | CramCommandOutput,
  options: CramVerificationOptions = {},
): Promise<CramVerificationResult> {
  const normalizedTranscript = transcript.replace(/\r\n/g, "\n");
  const lines = normalizedTranscript.split("\n");
  const blocks = parseCramTranscript(normalizedTranscript);
  const normalizers = options.normalizers ?? [];
  const mismatches: CramMismatch[] = [];
  const replacements = new Map<number, string[]>();

  for (const block of blocks) {
    const rawOutput = await runner(block.command);
    const actualLines = normalizeCramOutput(rawOutput, normalizers);
    const exitMismatch = rawOutput.exitCode !== block.expectedExitCode;
    const lenMismatch = actualLines.length !== block.expectedLines.length;
    let firstLineDiff = -1;
    if (!lenMismatch) {
      for (let idx = 0; idx < actualLines.length; idx += 1) {
        if (!cramLineMatches(block.expectedLines[idx]!, actualLines[idx]!)) {
          firstLineDiff = idx;
          break;
        }
      }
    }
    if (exitMismatch || lenMismatch || firstLineDiff !== -1) {
      const reason = exitMismatch
        ? `exit code mismatch: expected ${block.expectedExitCode}, got ${rawOutput.exitCode}`
        : lenMismatch
          ? `line count mismatch: expected ${block.expectedLines.length}, got ${actualLines.length}`
          : `line ${firstLineDiff + 1} mismatch: expected "${block.expectedLines[firstLineDiff]!}", got "${actualLines[firstLineDiff]!}"`;
      mismatches.push({
        blockIndex: block.index,
        command: block.command,
        expectedExitCode: block.expectedExitCode,
        actualExitCode: rawOutput.exitCode,
        expectedLines: block.expectedLines,
        actualLines,
        reason,
      });
    }
    if (options.update) {
      const rebuilt = [`  $ ${block.command}`, ...actualLines.map((l) => `  ${l}`)];
      if (rawOutput.exitCode !== 0) {
        rebuilt.push(`  [${rawOutput.exitCode}]`);
      }
      replacements.set(block.index, rebuilt);
    }
  }

  let updatedTranscript = normalizedTranscript;
  if (options.update && blocks.length > 0) {
    const outLines: string[] = [];
    let cursor = 0;
    for (const block of blocks) {
      while (cursor < block.rawStartLine) {
        outLines.push(lines[cursor]!);
        cursor += 1;
      }
      outLines.push(...(replacements.get(block.index) ?? []));
      cursor = block.rawEndLine;
    }
    while (cursor < lines.length) {
      outLines.push(lines[cursor]!);
      cursor += 1;
    }
    updatedTranscript = outLines.join("\n");
  }

  return {
    ok: mismatches.length === 0,
    blocksRun: blocks.length,
    mismatches,
    updatedTranscript,
  };
}

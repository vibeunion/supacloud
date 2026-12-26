/**
 * Zero-eval static HTTP `params`, `query`, `headers`, and `cookie` string-coercing
 * decoder codegen for `@supacloud/compiler`, `@supacloud/host`, and `@supacloud/elysia`.
 *
 * Compiles object schemas declared with TypeBox (`Type.*`) or Elysia (`t.Numeric`,
 * `t.IntegerString`, `t.BooleanString`, `t.ArrayString`, `t.ObjectString`,
 * `t.NumericEnum`, defaults, bounds, formats, tuples, records, `allOf`, and literal
 * unions) into pure, strict-TypeScript decoding functions (`__aotDecodeParams_*`,
 * `__aotDecodeQuery_*`, `__aotDecodeHeaders_*`, `__aotDecodeCookie_*`) with zero
 * runtime TypeBox imports and zero `new Function()`.
 */
import type { TSchema } from "typebox";

export const HTTP_COERCE_META_KEY = "x-supacloud-http-coerce" as const;

export type HttpCoerceKind = "numeric" | "integer" | "boolean" | "array" | "json-object";
export type StaticHttpDecoderKind = "params" | "query" | "headers" | "cookie";

export interface StaticHttpDecoderEntry {
  readonly exportName: string;
  readonly kind: StaticHttpDecoderKind;
  readonly schema: TSchema;
}

export interface CompiledStaticHttpDecoder {
  readonly exportName: string;
  readonly kind: StaticHttpDecoderKind;
  readonly code: string;
}

const UNSUPPORTED_DECODER_KEYWORDS = new Set<string>([
  "$ref",
  "$dynamicRef",
  "$recursiveRef",
  "oneOf",
  "not",
  "if",
  "then",
  "else",
  "dependencies",
  "dependentSchemas",
  "dependentRequired",
  "contains",
]);

function extractCatchAllPatternRecord(schema: Record<string, unknown>): Record<string, unknown> | undefined | null {
  const raw = schema["patternProperties"];
  if (raw === undefined) return undefined;
  if (!isPlainRecord(raw)) return null;
  const entries = Object.entries(raw);
  if (
    entries.length === 1
    && (entries[0]![0] === "^.*$" || entries[0]![0] === "^(.*)$")
    && isPlainRecord(entries[0]![1])
  ) {
    return entries[0]![1];
  }
  return null;
}

const SUPPORTED_STRING_FORMATS = new Set<string>([
  "uuid",
  "email",
  "uri",
  "url",
  "date",
  "date-time",
  "ipv4",
]);

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function isUnknownArray(value: unknown): value is readonly unknown[] {
  return Array.isArray(value);
}

function assertValidIdentifier(name: string, label: string): void {
  if (!/^[A-Za-z_$][A-Za-z0-9_$]*$/u.test(name)) {
    throw new TypeError(`${label} "${name}" must be a valid TypeScript identifier`);
  }
}

function isJsonSerializableDefault(value: unknown): boolean {
  if (value === null || typeof value === "string" || typeof value === "boolean") return true;
  if (typeof value === "number") return Number.isFinite(value);
  if (isUnknownArray(value)) return value.every((item: unknown) => isJsonSerializableDefault(item));
  if (isPlainRecord(value)) return Object.values(value).every((v: unknown) => isJsonSerializableDefault(v));
  return false;
}

function hasRuntimeCodec(schema: Record<string, unknown>): boolean {
  if ("~codec" in schema) return true;
  for (const sym of Object.getOwnPropertySymbols(schema)) {
    const desc = String(sym);
    if (desc.includes("Transform") || desc.includes("Codec")) return true;
  }
  return false;
}

function isOpaqueNode(schema: Record<string, unknown>): boolean {
  const kind = schema["~kind"];
  if (kind === "Any" || kind === "Unknown") return true;
  return Object.keys(schema).length === 0;
}

export function hasHttpStringCoerceHint(
  candidate: unknown,
  seen: ReadonlySet<object> = new Set<object>(),
): boolean {
  if (!isPlainRecord(candidate) || seen.has(candidate)) return false;
  if (typeof candidate[HTTP_COERCE_META_KEY] === "string") return true;
  const nextSeen = new Set<object>(seen);
  nextSeen.add(candidate);
  const props = candidate["properties"];
  if (isPlainRecord(props)) {
    for (const val of Object.values(props)) {
      if (hasHttpStringCoerceHint(val, nextSeen)) return true;
    }
  }
  const addl = candidate["additionalProperties"];
  if (hasHttpStringCoerceHint(addl, nextSeen)) return true;
  const items = candidate["items"];
  if (isUnknownArray(items)) {
    for (const item of items) {
      if (hasHttpStringCoerceHint(item, nextSeen)) return true;
    }
  } else if (hasHttpStringCoerceHint(items, nextSeen)) {
    return true;
  }
  const prefixItems = candidate["prefixItems"];
  if (isUnknownArray(prefixItems)) {
    for (const item of prefixItems) {
      if (hasHttpStringCoerceHint(item, nextSeen)) return true;
    }
  }
  for (const listKey of ["anyOf", "allOf"] as const) {
    const branches = candidate[listKey];
    if (isUnknownArray(branches)) {
      for (const branch of branches) {
        if (hasHttpStringCoerceHint(branch, nextSeen)) return true;
      }
    }
  }
  return false;
}

function mergeAllOfObjectSchema(schema: Record<string, unknown>): Record<string, unknown> | undefined {
  const allOf = schema["allOf"];
  if (!isUnknownArray(allOf)) return schema;
  if (allOf.length === 0) return undefined;
  const mergedProps: Record<string, unknown> = {};
  const mergedRequired = new Set<string>();
  let strictAdditional = schema["additionalProperties"] === false;
  for (const rawMember of allOf) {
    if (!isPlainRecord(rawMember)) return undefined;
    const member = isUnknownArray(rawMember["allOf"]) ? mergeAllOfObjectSchema(rawMember) : rawMember;
    if (!member || member["type"] !== "object" || !isPlainRecord(member["properties"])) {
      return undefined;
    }
    if (member["additionalProperties"] === false) strictAdditional = true;
    if (member["additionalProperties"] !== undefined && typeof member["additionalProperties"] !== "boolean") {
      return undefined;
    }
    for (const [k, v] of Object.entries(member["properties"])) {
      mergedProps[k] = v;
    }
    if (isUnknownArray(member["required"])) {
      for (const reqKey of member["required"]) {
        if (typeof reqKey === "string") mergedRequired.add(reqKey);
      }
    }
  }
  if (isPlainRecord(schema["properties"])) {
    for (const [k, v] of Object.entries(schema["properties"])) {
      mergedProps[k] = v;
    }
  }
  if (isUnknownArray(schema["required"])) {
    for (const reqKey of schema["required"]) {
      if (typeof reqKey === "string") mergedRequired.add(reqKey);
    }
  }
  const out: Record<string, unknown> = {
    type: "object",
    properties: mergedProps,
    ...(mergedRequired.size > 0 ? { required: [...mergedRequired] } : {}),
    ...(strictAdditional ? { additionalProperties: false } : {}),
  };
  if (typeof schema[HTTP_COERCE_META_KEY] === "string") {
    out[HTTP_COERCE_META_KEY] = schema[HTTP_COERCE_META_KEY];
  }
  return out;
}

function canCompileDecoderField(
  candidate: unknown,
  depth: number,
  seen: ReadonlySet<object>,
): boolean {
  if (depth > 8 || !isPlainRecord(candidate) || seen.has(candidate)) return false;
  if (hasRuntimeCodec(candidate) || isOpaqueNode(candidate)) return false;
  for (const key of Object.keys(candidate)) {
    if (UNSUPPORTED_DECODER_KEYWORDS.has(key)) return false;
  }
  if (candidate["default"] !== undefined && !isJsonSerializableDefault(candidate["default"])) {
    return false;
  }
  if (typeof candidate["format"] === "string" && !SUPPORTED_STRING_FORMATS.has(candidate["format"])) {
    return false;
  }

  const nextSeen = new Set<object>(seen);
  nextSeen.add(candidate);

  if (isUnknownArray(candidate["allOf"])) {
    const merged = mergeAllOfObjectSchema(candidate);
    return merged !== undefined && canCompileObjectProperties(merged, depth + 1, nextSeen);
  }

  if ("const" in candidate) {
    const c = candidate["const"];
    return c === null || typeof c === "string" || typeof c === "number" || typeof c === "boolean";
  }

  if (isUnknownArray(candidate["enum"])) {
    const vals = candidate["enum"];
    return vals.length > 0 && vals.every(
      (v: unknown) => v === null || typeof v === "string" || typeof v === "number" || typeof v === "boolean",
    );
  }

  if (isUnknownArray(candidate["anyOf"])) {
    const branches = candidate["anyOf"];
    if (branches.length === 0) return false;
    return branches.every((b: unknown) => {
      if (!isPlainRecord(b)) return false;
      if (b["~kind"] === "Undefined" || b["type"] === "undefined") return true;
      return canCompileDecoderField(b, depth + 1, nextSeen);
    });
  }

  const t = candidate["type"];
  if (t === "string" || t === "number" || t === "integer" || t === "boolean" || t === "null") {
    return true;
  }
  if (t === "array") {
    const prefixItems = candidate["prefixItems"];
    if (isUnknownArray(prefixItems)) {
      if (prefixItems.length === 0) return false;
      const items = candidate["items"];
      if (items !== undefined && typeof items !== "boolean" && !isPlainRecord(items)) return false;
      if (isPlainRecord(items) && !canCompileDecoderField(items, depth + 1, nextSeen)) return false;
      return prefixItems.every((el: unknown) => canCompileDecoderField(el, depth + 1, nextSeen));
    }
    const items = candidate["items"];
    if (isUnknownArray(items)) {
      return items.length > 0 && items.every((el: unknown) => canCompileDecoderField(el, depth + 1, nextSeen));
    }
    return isPlainRecord(items) && canCompileDecoderField(items, depth + 1, nextSeen);
  }
  if (t === "object") {
    return canCompileObjectProperties(candidate, depth + 1, nextSeen);
  }
  return false;
}

function canCompileObjectProperties(
  rawSchema: Record<string, unknown>,
  depth: number,
  seen: ReadonlySet<object>,
): boolean {
  const schema = isUnknownArray(rawSchema["allOf"]) ? mergeAllOfObjectSchema(rawSchema) : rawSchema;
  if (!schema || schema["type"] !== "object") return false;
  if (typeof schema["minProperties"] === "number" || typeof schema["maxProperties"] === "number") {
    return false;
  }
  const catchAllPattern = extractCatchAllPatternRecord(schema);
  if (catchAllPattern === null) return false;
  if (catchAllPattern !== undefined && !canCompileDecoderField(catchAllPattern, depth + 1, seen)) {
    return false;
  }
  const addl = schema["additionalProperties"];
  if (addl !== undefined && typeof addl !== "boolean") {
    if (!isPlainRecord(addl) || !canCompileDecoderField(addl, depth + 1, seen)) {
      return false;
    }
  }
  const props = schema["properties"];
  if (props === undefined) {
    return isPlainRecord(addl) || catchAllPattern !== undefined;
  }
  if (!isPlainRecord(props)) return false;
  for (const propSchema of Object.values(props)) {
    if (!canCompileDecoderField(propSchema, depth, seen)) return false;
  }
  return true;
}

export function canCompileStaticHttpDecoder(candidate: unknown): boolean {
  if (!isPlainRecord(candidate)) return false;
  if (hasRuntimeCodec(candidate) || isOpaqueNode(candidate)) return false;
  for (const key of Object.keys(candidate)) {
    if (UNSUPPORTED_DECODER_KEYWORDS.has(key)) return false;
  }
  return canCompileObjectProperties(candidate, 0, new Set<object>());
}

interface DecoderHelperFlags {
  usesQueryParser: boolean;
  usesHeadersParser: boolean;
  usesCookieParser: boolean;
  usesCookieDirect: boolean;
  usesFormatUuid: boolean;
  usesFormatEmail: boolean;
  usesFormatUri: boolean;
  usesFormatDate: boolean;
  usesFormatDateTime: boolean;
  usesFormatIpv4: boolean;
  usesRecordGuard: boolean;
  regexDecls: Map<string, string>;
  keySetDecls: Map<string, { readonly ident: string; readonly keysJson: string }>;
}

function renderIsNotDeclaredKeyExpr(
  keyExpr: string,
  normalizedDeclKeys: readonly string[],
  flags: DecoderHelperFlags,
): string {
  if (normalizedDeclKeys.length === 0) return "true";
  if (normalizedDeclKeys.length <= 6) {
    const checks = normalizedDeclKeys.map((k) => `${keyExpr} !== ${JSON.stringify(k)}`);
    return checks.length === 1 ? checks[0]! : `(${checks.join(" && ")})`;
  }
  const keysJson = JSON.stringify(normalizedDeclKeys);
  const existing = flags.keySetDecls.get(keysJson);
  if (existing) return `!${existing.ident}.has(${keyExpr})`;
  const ident = `__scDecKeySet${String(flags.keySetDecls.size)}`;
  flags.keySetDecls.set(keysJson, { ident, keysJson });
  return `!${ident}.has(${keyExpr})`;
}

function registerRegex(flags: DecoderHelperFlags, pattern: string): string {
  const existing = flags.regexDecls.get(pattern);
  if (existing) return existing;
  const name = `__scDecRe${String(flags.regexDecls.size)}`;
  flags.regexDecls.set(pattern, name);
  return name;
}

function renderStringChecks(
  varName: string,
  schema: Record<string, unknown>,
  flags: DecoderHelperFlags,
): string[] {
  const conds: string[] = [];
  const minLen = schema["minLength"];
  if (typeof minLen === "number") conds.push(`${varName}.length >= ${String(minLen)}`);
  const maxLen = schema["maxLength"];
  if (typeof maxLen === "number") conds.push(`${varName}.length <= ${String(maxLen)}`);
  const pattern = schema["pattern"];
  if (typeof pattern === "string") {
    const reName = registerRegex(flags, pattern);
    conds.push(`${reName}.test(${varName})`);
  }
  const format = schema["format"];
  if (typeof format === "string") {
    if (format === "uuid") {
      flags.usesFormatUuid = true;
      conds.push(`__scDecUuid.test(${varName})`);
    } else if (format === "email") {
      flags.usesFormatEmail = true;
      conds.push(`__scDecEmail.test(${varName})`);
    } else if (format === "uri" || format === "url") {
      flags.usesFormatUri = true;
      conds.push(`__scDecIsUri(${varName})`);
    } else if (format === "date") {
      flags.usesFormatDate = true;
      conds.push(`__scDecDate.test(${varName})`);
    } else if (format === "date-time") {
      flags.usesFormatDateTime = true;
      conds.push(`__scDecIsDateTime(${varName})`);
    } else if (format === "ipv4") {
      flags.usesFormatIpv4 = true;
      conds.push(`__scDecIpv4.test(${varName})`);
    }
  }
  return conds;
}

function renderNumberChecks(varName: string, schema: Record<string, unknown>, isInt: boolean): string[] {
  const conds: string[] = [isInt ? `Number.isSafeInteger(${varName})` : `Number.isFinite(${varName})`];
  const min = schema["minimum"];
  if (typeof min === "number") conds.push(`${varName} >= ${String(min)}`);
  const max = schema["maximum"];
  if (typeof max === "number") conds.push(`${varName} <= ${String(max)}`);
  const exMin = schema["exclusiveMinimum"];
  if (typeof exMin === "number") conds.push(`${varName} > ${String(exMin)}`);
  const exMax = schema["exclusiveMaximum"];
  if (typeof exMax === "number") conds.push(`${varName} < ${String(exMax)}`);
  const mult = schema["multipleOf"];
  if (typeof mult === "number" && mult > 0) conds.push(`(${varName} % ${String(mult)}) === 0`);
  return conds;
}

function renderValueDecoderLines(
  inputExpr: string,
  targetVar: string,
  okVar: string,
  rawSchema: Record<string, unknown>,
  fromHttpString: boolean,
  uidPrefix: string,
  flags: DecoderHelperFlags,
): string[] {
  const schema = isUnknownArray(rawSchema["allOf"])
    ? (mergeAllOfObjectSchema(rawSchema) ?? rawSchema)
    : rawSchema;
  const lines: string[] = [];

  if ("const" in schema) {
    const c = schema["const"];
    if (fromHttpString && typeof c === "number") {
      lines.push(`const ${uidPrefix}_n = typeof ${inputExpr} === "string" && ${inputExpr}.trim() !== "" ? Number(${inputExpr}) : ${inputExpr};`);
      lines.push(`if (${uidPrefix}_n === ${JSON.stringify(c)}) { ${targetVar} = ${JSON.stringify(c)}; } else { ${okVar} = false; }`);
    } else if (fromHttpString && typeof c === "boolean") {
      const expectedStr = c ? "true" : "false";
      lines.push(`if (${inputExpr} === ${JSON.stringify(expectedStr)} || ${inputExpr} === ${String(c)}) { ${targetVar} = ${String(c)}; } else { ${okVar} = false; }`);
    } else if (fromHttpString && c === null) {
      lines.push(`if (${inputExpr} === "null" || ${inputExpr} === "" || ${inputExpr} === null) { ${targetVar} = null; } else { ${okVar} = false; }`);
    } else {
      lines.push(`if (${inputExpr} === ${JSON.stringify(c)}) { ${targetVar} = ${JSON.stringify(c)}; } else { ${okVar} = false; }`);
    }
    return lines;
  }

  if (isUnknownArray(schema["enum"])) {
    const vals = schema["enum"];
    const branches: string[] = [];
    for (let idx: number = 0; idx < vals.length; idx += 1) {
      const v: unknown = vals[idx];
      if (fromHttpString && typeof v === "number") {
        branches.push(`(${inputExpr} === ${JSON.stringify(String(v))} || ${inputExpr} === ${JSON.stringify(v)}) ? ${JSON.stringify(v)}`);
      } else if (fromHttpString && typeof v === "boolean") {
        branches.push(`(${inputExpr} === ${JSON.stringify(String(v))} || ${inputExpr} === ${String(v)}) ? ${String(v)}`);
      } else if (fromHttpString && v === null) {
        branches.push(`(${inputExpr} === "null" || ${inputExpr} === null) ? null`);
      } else {
        branches.push(`(${inputExpr} === ${JSON.stringify(v)}) ? ${JSON.stringify(v)}`);
      }
    }
    lines.push(`const ${uidPrefix}_ev: unknown = ${branches.join(" : ")} : Symbol.for("sc.miss");`);
    lines.push(`if (${uidPrefix}_ev === Symbol.for("sc.miss")) { ${okVar} = false; } else { ${targetVar} = ${uidPrefix}_ev; }`);
    return lines;
  }

  if (isUnknownArray(schema["anyOf"])) {
    const branches = schema["anyOf"].filter(
      (b: unknown): b is Record<string, unknown> =>
        isPlainRecord(b) && b["~kind"] !== "Undefined" && b["type"] !== "undefined",
    );
    lines.push(`let ${uidPrefix}_matched: boolean = false;`);
    for (let bIdx: number = 0; bIdx < branches.length; bIdx += 1) {
      const branch = branches[bIdx];
      if (!branch) continue;
      const bOk = `${uidPrefix}_bok${String(bIdx)}`;
      const bVal = `${uidPrefix}_bval${String(bIdx)}`;
      lines.push(`if (!${uidPrefix}_matched) {`);
      lines.push(`  let ${bOk}: boolean = true;`);
      lines.push(`  let ${bVal}: unknown = undefined;`);
      for (const subLine of renderValueDecoderLines(
        inputExpr,
        bVal,
        bOk,
        branch,
        fromHttpString,
        `${uidPrefix}_b${String(bIdx)}`,
        flags,
      )) {
        lines.push(`  ${subLine}`);
      }
      lines.push(`  if (${bOk}) { ${targetVar} = ${bVal}; ${uidPrefix}_matched = true; }`);
      lines.push(`}`);
    }
    lines.push(`if (!${uidPrefix}_matched) { ${okVar} = false; }`);
    return lines;
  }

  const t = schema["type"];
  const coerce = schema[HTTP_COERCE_META_KEY];

  if (t === "null") {
    if (fromHttpString) {
      lines.push(`if (${inputExpr} === "null" || ${inputExpr} === "" || ${inputExpr} === null) { ${targetVar} = null; } else { ${okVar} = false; }`);
    } else {
      lines.push(`if (${inputExpr} === null) { ${targetVar} = null; } else { ${okVar} = false; }`);
    }
    return lines;
  }

  if (t === "boolean") {
    if (fromHttpString || coerce === "boolean") {
      lines.push(`if (${inputExpr} === "true" || ${inputExpr} === true) { ${targetVar} = true; } else if (${inputExpr} === "false" || ${inputExpr} === false) { ${targetVar} = false; } else { ${okVar} = false; }`);
    } else {
      lines.push(`if (typeof ${inputExpr} === "boolean") { ${targetVar} = ${inputExpr}; } else { ${okVar} = false; }`);
    }
    return lines;
  }

  if (t === "integer" || t === "number") {
    const isInt = t === "integer" || coerce === "integer";
    const nVar = `${uidPrefix}_num`;
    if (fromHttpString || coerce === "numeric" || coerce === "integer") {
      lines.push(
        `const ${nVar}: number = typeof ${inputExpr} === "number" ? ${inputExpr} : (typeof ${inputExpr} === "string" && ${inputExpr}.trim() !== "" ? Number(${inputExpr}) : Number.NaN);`,
      );
    } else {
      lines.push(`const ${nVar}: number = typeof ${inputExpr} === "number" ? ${inputExpr} : Number.NaN;`);
    }
    const checks = renderNumberChecks(nVar, schema, isInt);
    lines.push(`if (${checks.join(" && ")}) { ${targetVar} = ${nVar}; } else { ${okVar} = false; }`);
    return lines;
  }

  if (t === "string") {
    const sVar = `${uidPrefix}_str`;
    lines.push(`if (typeof ${inputExpr} !== "string") { ${okVar} = false; } else {`);
    lines.push(`  const ${sVar}: string = ${inputExpr};`);
    const checks = renderStringChecks(sVar, schema, flags);
    if (checks.length > 0) {
      lines.push(`  if (${checks.join(" && ")}) { ${targetVar} = ${sVar}; } else { ${okVar} = false; }`);
    } else {
      lines.push(`  ${targetVar} = ${sVar};`);
    }
    lines.push(`}`);
    return lines;
  }

  if (t === "array") {
    const rawArrVar = `${uidPrefix}_rawArr`;
    const outArrVar = `${uidPrefix}_arr`;
    const tupleSchemas = isUnknownArray(schema["prefixItems"])
      ? schema["prefixItems"].filter((el: unknown): el is Record<string, unknown> => isPlainRecord(el))
      : (isUnknownArray(schema["items"])
        ? schema["items"].filter((el: unknown): el is Record<string, unknown> => isPlainRecord(el))
        : undefined);

    if (fromHttpString && (coerce === "array" || tupleSchemas !== undefined)) {
      lines.push(`let ${rawArrVar}: unknown[] | undefined = undefined;`);
      lines.push(`if (Array.isArray(${inputExpr})) { ${rawArrVar} = ${inputExpr}; }`);
      lines.push(`else if (typeof ${inputExpr} === "string") {`);
      lines.push(`  const ${uidPrefix}_tr: string = ${inputExpr}.trim();`);
      lines.push(`  if (${uidPrefix}_tr.startsWith("[")) {`);
      lines.push(`    try { const ${uidPrefix}_p: unknown = JSON.parse(${uidPrefix}_tr); if (Array.isArray(${uidPrefix}_p)) { ${rawArrVar} = ${uidPrefix}_p; } } catch {}`);
      lines.push(`  }`);
      lines.push(`  if (${rawArrVar} === undefined) { ${rawArrVar} = ${inputExpr}.length === 0 ? [] : ${inputExpr}.split(","); }`);
      lines.push(`}`);
    } else if (fromHttpString) {
      lines.push(
        `const ${rawArrVar}: unknown[] | undefined = Array.isArray(${inputExpr}) ? ${inputExpr} : (typeof ${inputExpr} === "string" ? [${inputExpr}] : undefined);`,
      );
    } else {
      lines.push(`const ${rawArrVar}: unknown[] | undefined = Array.isArray(${inputExpr}) ? ${inputExpr} : undefined;`);
    }

    if (tupleSchemas !== undefined) {
      const disallowExtra = schema["items"] === false || schema["additionalItems"] === false;
      lines.push(`if (${rawArrVar} === undefined || ${rawArrVar}.length < ${String(tupleSchemas.length)}${disallowExtra ? ` || ${rawArrVar}.length > ${String(tupleSchemas.length)}` : ""}) { ${okVar} = false; } else {`);
      lines.push(`  const ${outArrVar}: unknown[] = [];`);
      for (let tIdx: number = 0; tIdx < tupleSchemas.length; tIdx += 1) {
        const tSchema = tupleSchemas[tIdx];
        if (!tSchema) continue;
        const tUid = `${uidPrefix}_tup${String(tIdx)}`;
        lines.push(`  if (${okVar}) {`);
        lines.push(`    let ${tUid}_val: unknown = undefined;`);
        for (const sub of renderValueDecoderLines(
          `${rawArrVar}[${String(tIdx)}]`,
          `${tUid}_val`,
          okVar,
          tSchema,
          fromHttpString,
          tUid,
          flags,
        )) {
          lines.push(`    ${sub}`);
        }
        lines.push(`    if (${okVar}) { ${outArrVar}.push(${tUid}_val); }`);
        lines.push(`  }`);
      }
      lines.push(`  if (${okVar}) { ${targetVar} = ${outArrVar}; }`);
      lines.push(`}`);
      return lines;
    }

    const itemSchema = isPlainRecord(schema["items"]) ? schema["items"] : { type: "string" };
    lines.push(`if (${rawArrVar} === undefined) { ${okVar} = false; } else {`);
    const sizeChecks: string[] = [];
    if (typeof schema["minItems"] === "number") sizeChecks.push(`${rawArrVar}.length >= ${String(schema["minItems"])}`);
    if (typeof schema["maxItems"] === "number") sizeChecks.push(`${rawArrVar}.length <= ${String(schema["maxItems"])}`);
    if (sizeChecks.length > 0) {
      lines.push(`  if (!(${sizeChecks.join(" && ")})) { ${okVar} = false; } else {`);
    }
    const pad = sizeChecks.length > 0 ? "    " : "  ";
    lines.push(`${pad}const ${outArrVar}: unknown[] = [];`);
    lines.push(`${pad}for (let ${uidPrefix}_i: number = 0; ${uidPrefix}_i < ${rawArrVar}.length; ${uidPrefix}_i += 1) {`);
    lines.push(`${pad}  const ${uidPrefix}_el: unknown = ${rawArrVar}[${uidPrefix}_i];`);
    lines.push(`${pad}  let ${uidPrefix}_eok: boolean = true;`);
    lines.push(`${pad}  let ${uidPrefix}_eval: unknown = undefined;`);
    for (const sub of renderValueDecoderLines(
      `${uidPrefix}_el`,
      `${uidPrefix}_eval`,
      `${uidPrefix}_eok`,
      itemSchema,
      fromHttpString,
      `${uidPrefix}_item`,
      flags,
    )) {
      lines.push(`${pad}  ${sub}`);
    }
    lines.push(`${pad}  if (!${uidPrefix}_eok) { ${okVar} = false; break; }`);
    lines.push(`${pad}  ${outArrVar}.push(${uidPrefix}_eval);`);
    lines.push(`${pad}}`);
    if (schema["uniqueItems"] === true) {
      lines.push(`${pad}if (${okVar} && new Set(${outArrVar}.map((x) => JSON.stringify(x))).size !== ${outArrVar}.length) { ${okVar} = false; }`);
    }
    lines.push(`${pad}if (${okVar}) { ${targetVar} = ${outArrVar}; }`);
    if (sizeChecks.length > 0) {
      lines.push(`  }`);
    }
    lines.push(`}`);
    return lines;
  }

  if (t === "object") {
    flags.usesRecordGuard = true;
    const objVar = `${uidPrefix}_obj`;
    if (fromHttpString && coerce === "json-object") {
      lines.push(`let ${objVar}: Record<string, unknown> | undefined = undefined;`);
      lines.push(`if (typeof ${inputExpr} === "string") {`);
      lines.push(`  try { const ${uidPrefix}_parsed: unknown = JSON.parse(${inputExpr}); if (__scDecIsRecord(${uidPrefix}_parsed)) { ${objVar} = ${uidPrefix}_parsed; } } catch {}`);
      lines.push(`} else if (__scDecIsRecord(${inputExpr})) { ${objVar} = ${inputExpr}; }`);
    } else {
      lines.push(`const ${objVar}: Record<string, unknown> | undefined = __scDecIsRecord(${inputExpr}) ? ${inputExpr} : undefined;`);
    }
    lines.push(`if (${objVar} === undefined) { ${okVar} = false; } else {`);
    const outObjVar = `${uidPrefix}_out`;
    for (const sub of renderObjectPropertiesDecode(objVar, outObjVar, okVar, schema, false, `${uidPrefix}_p`, flags, false)) {
      lines.push(`  ${sub}`);
    }
    lines.push(`  if (${okVar} && ${outObjVar} !== undefined) { ${targetVar} = ${outObjVar}; }`);
    lines.push(`}`);
    return lines;
  }

  lines.push(`${okVar} = false;`);
  return lines;
}

function renderObjectPropertiesDecode(
  rawMapVar: string,
  outVar: string,
  okVar: string,
  rawSchema: Record<string, unknown>,
  fromHttpString: boolean,
  uidPrefix: string,
  flags: DecoderHelperFlags,
  caseInsensitiveKeys = false,
  fieldInput?: "headers" | "cookie",
): string[] {
  const schema = isUnknownArray(rawSchema["allOf"])
    ? (mergeAllOfObjectSchema(rawSchema) ?? rawSchema)
    : rawSchema;
  const props = isPlainRecord(schema["properties"]) ? schema["properties"] : {};
  const reqArr = schema["required"];
  const requiredSet = new Set<string>(
    isUnknownArray(reqArr) ? reqArr.filter((k: unknown): k is string => typeof k === "string") : [],
  );
  const propEntries = Object.entries(props).filter(
    (entry): entry is [string, Record<string, unknown>] => isPlainRecord(entry[1]),
  );
  const addl = schema["additionalProperties"];
  const catchAllPattern = extractCatchAllPatternRecord(schema);
  const strictAdditional = addl === false && !catchAllPattern;
  const recordValueSchema = isPlainRecord(addl) ? addl : (catchAllPattern ?? undefined);
  const normalizedDeclKeys = propEntries.map(([k]) => (caseInsensitiveKeys ? k.toLowerCase() : k));

  // Monomorphic fast path for standard `params`, `query`, and nested DTO objects:
  // - Zero `new Set` or `Object.keys()` array allocations per call.
  // - Zero object allocation when validation fails (`!ok`).
  // - Returns a fixed-shape object literal `{ key: val, ... }` when no undeclared keys
  //   are present, avoiding dictionary-mode `#changed-shape` deoptimizations in JSC & Bun `--aot`.
  if (fieldInput === undefined && recordValueSchema === undefined) {
    const fastLines: string[] = [`let ${outVar}: Record<string, unknown> | undefined = undefined;`];
    if (strictAdditional) {
      const kVar = `${uidPrefix}_k`;
      const notDecl = renderIsNotDeclaredKeyExpr(kVar, normalizedDeclKeys, flags);
      fastLines.push(`for (const ${kVar} in ${rawMapVar}) {`);
      fastLines.push(`  if (Object.prototype.hasOwnProperty.call(${rawMapVar}, ${kVar}) && ${notDecl}) { ${okVar} = false; break; }`);
      fastLines.push(`}`);
    }

    const fixedProps: Array<{ readonly outKeyLit: string; readonly valVar: string }> = [];
    const optionalProps: Array<{ readonly outKeyLit: string; readonly presentVar: string; readonly valVar: string }> = [];

    for (let idx: number = 0; idx < propEntries.length; idx += 1) {
      const entry = propEntries[idx];
      if (!entry) continue;
      const [propName, rawPropSchema] = entry;
      const pUid = `${uidPrefix}_${String(idx)}`;
      const lookupKey = caseInsensitiveKeys ? propName.toLowerCase() : propName;
      const lookupLit = JSON.stringify(lookupKey);
      const hasDefault = rawPropSchema["default"] !== undefined;
      const isRequired = requiredSet.has(propName) && rawPropSchema["~kind"] !== "Optional";
      const valVar = `${pUid}_out`;
      fastLines.push(`let ${valVar}: unknown = undefined;`);
      const presentVar = `${pUid}_present`;
      if (!hasDefault && !isRequired) {
        fastLines.push(`let ${presentVar}: boolean = false;`);
        optionalProps.push({ outKeyLit: lookupLit, presentVar, valVar });
      } else {
        fixedProps.push({ outKeyLit: lookupLit, valVar });
      }

      const body: string[] = [
        `const ${pUid}_has: boolean = Object.prototype.hasOwnProperty.call(${rawMapVar}, ${lookupLit});`,
        `const ${pUid}_raw: unknown = ${pUid}_has ? ${rawMapVar}[${lookupLit}] : undefined;`,
        `if (${pUid}_raw === undefined) {`,
      ];
      if (hasDefault) {
        body.push(`  ${valVar} = ${JSON.stringify(rawPropSchema["default"])};`);
      } else if (isRequired) {
        body.push(`  ${okVar} = false;`);
      }
      body.push(`} else {`);
      for (const sub of renderValueDecoderLines(
        `${pUid}_raw`,
        valVar,
        okVar,
        rawPropSchema,
        fromHttpString,
        pUid,
        flags,
      )) {
        body.push(`  ${sub}`);
      }
      if (!hasDefault && !isRequired) {
        body.push(`  if (${okVar}) { ${presentVar} = true; }`);
      }
      body.push(`}`);

      if (idx > 0 || strictAdditional) {
        fastLines.push(`if (${okVar}) {`);
        for (const line of body) fastLines.push(`  ${line}`);
        fastLines.push(`}`);
      } else {
        fastLines.push(...body);
      }
    }

    const literalEntries = fixedProps.map((p) => `${p.outKeyLit}: ${p.valVar}`).join(", ");
    const literalExpr = literalEntries.length > 0 ? `{ ${literalEntries} }` : `{}`;
    fastLines.push(`if (${okVar}) {`);
    fastLines.push(`  const ${uidPrefix}_base: Record<string, unknown> = ${literalExpr};`);
    for (const opt of optionalProps) {
      fastLines.push(`  if (${opt.presentVar}) { ${uidPrefix}_base[${opt.outKeyLit}] = ${opt.valVar}; }`);
    }
    if (strictAdditional) {
      fastLines.push(`  ${outVar} = ${uidPrefix}_base;`);
    } else {
      const kVar = `${uidPrefix}_k`;
      const extraVar = `${uidPrefix}_extra`;
      const notDecl = renderIsNotDeclaredKeyExpr(kVar, normalizedDeclKeys, flags);
      fastLines.push(`  let ${extraVar}: Record<string, unknown> | undefined = undefined;`);
      fastLines.push(`  for (const ${kVar} in ${rawMapVar}) {`);
      fastLines.push(`    if (Object.prototype.hasOwnProperty.call(${rawMapVar}, ${kVar}) && ${notDecl} && ${kVar} !== "__proto__" && ${kVar} !== "constructor" && ${kVar} !== "prototype") {`);
      fastLines.push(`      if (${extraVar} === undefined) { ${extraVar} = {}; }`);
      fastLines.push(`      ${extraVar}[${kVar}] = ${rawMapVar}[${kVar}];`);
      fastLines.push(`    }`);
      fastLines.push(`  }`);
      fastLines.push(`  ${outVar} = ${extraVar} === undefined ? ${uidPrefix}_base : Object.assign(${extraVar}, ${uidPrefix}_base);`);
    }
    fastLines.push(`}`);
    return fastLines;
  }

  const lines: string[] = [`const ${outVar}: Record<string, unknown> = {};`];
  const prePropsCanFail = fieldInput !== "cookie" && (strictAdditional || recordValueSchema !== undefined);

  if (fieldInput === "headers") {
    if (strictAdditional) {
      const notAllowedHk = renderIsNotDeclaredKeyExpr("__scHk.toLowerCase()", normalizedDeclKeys, flags);
      const notAllowedK = renderIsNotDeclaredKeyExpr(`${uidPrefix}_k`, normalizedDeclKeys, flags);
      lines.push(`if (__scIsHeaders) {`);
      lines.push(`  (${rawMapVar} as Headers).forEach((__scHv, __scHk) => { if (${notAllowedHk}) { ${okVar} = false; } });`);
      lines.push(`} else {`);
      lines.push(`  for (const ${uidPrefix}_k in ${rawMapVar}) { if (Object.prototype.hasOwnProperty.call(${rawMapVar}, ${uidPrefix}_k) && ${notAllowedK}) { ${okVar} = false; break; } }`);
      lines.push(`}`);
    } else if (recordValueSchema) {
      const extraVar = `${uidPrefix}_extra`;
      const notDeclLk = renderIsNotDeclaredKeyExpr("__scLk", normalizedDeclKeys, flags);
      const notDeclK = renderIsNotDeclaredKeyExpr(`${uidPrefix}_k`, normalizedDeclKeys, flags);
      lines.push(`const ${extraVar}: Record<string, unknown> = {};`);
      lines.push(`if (__scIsHeaders) {`);
      lines.push(`  (${rawMapVar} as Headers).forEach((__scHv, __scHk) => { const __scLk: string = __scHk.toLowerCase(); if (${notDeclLk}) { ${extraVar}[__scLk] = __scHv; } });`);
      lines.push(`} else {`);
      lines.push(`  for (const ${uidPrefix}_k in ${rawMapVar}) { if (Object.prototype.hasOwnProperty.call(${rawMapVar}, ${uidPrefix}_k) && ${notDeclK}) { ${extraVar}[${uidPrefix}_k] = ${rawMapVar}[${uidPrefix}_k]; } }`);
      lines.push(`}`);
      lines.push(`for (const ${uidPrefix}_k in ${extraVar}) {`);
      lines.push(`  if (!Object.prototype.hasOwnProperty.call(${extraVar}, ${uidPrefix}_k)) continue;`);
      lines.push(`  let ${uidPrefix}_rval: unknown = undefined;`);
      for (const sub of renderValueDecoderLines(
        `${extraVar}[${uidPrefix}_k]`,
        `${uidPrefix}_rval`,
        okVar,
        recordValueSchema,
        fromHttpString,
        `${uidPrefix}_rec`,
        flags,
      )) {
        lines.push(`  ${sub}`);
      }
      lines.push(`  if (!${okVar}) break;`);
      lines.push(`  ${outVar}[${uidPrefix}_k] = ${uidPrefix}_rval;`);
      lines.push(`}`);
    } else {
      const notDeclLk = renderIsNotDeclaredKeyExpr("__scLk", normalizedDeclKeys, flags);
      const notDeclK = renderIsNotDeclaredKeyExpr(`${uidPrefix}_k`, normalizedDeclKeys, flags);
      lines.push(`if (__scIsHeaders) {`);
      lines.push(`  (${rawMapVar} as Headers).forEach((__scHv, __scHk) => { const __scLk: string = __scHk.toLowerCase(); if (${notDeclLk} && __scLk !== "__proto__" && __scLk !== "constructor" && __scLk !== "prototype") { ${outVar}[__scLk] = __scHv; } });`);
      lines.push(`} else {`);
      lines.push(`  for (const ${uidPrefix}_k in ${rawMapVar}) { if (Object.prototype.hasOwnProperty.call(${rawMapVar}, ${uidPrefix}_k) && ${notDeclK} && ${uidPrefix}_k !== "__proto__" && ${uidPrefix}_k !== "constructor" && ${uidPrefix}_k !== "prototype") { ${outVar}[${uidPrefix}_k] = ${rawMapVar}[${uidPrefix}_k]; } }`);
      lines.push(`}`);
    }
  } else if (fieldInput === "cookie") {
    // Optimized raw-cookie-header path: only declared cookie keys are extracted from string
    // headers (no full-cookie map allocation); record inputs still pass through extra keys.
    const notDeclK = renderIsNotDeclaredKeyExpr(`${uidPrefix}_k`, normalizedDeclKeys, flags);
    lines.push(`if (!__scIsCookieString) {`);
    lines.push(`  for (const ${uidPrefix}_k in ${rawMapVar}) { if (Object.prototype.hasOwnProperty.call(${rawMapVar}, ${uidPrefix}_k) && ${notDeclK} && ${uidPrefix}_k !== "__proto__" && ${uidPrefix}_k !== "constructor" && ${uidPrefix}_k !== "prototype") { ${outVar}[${uidPrefix}_k] = ${rawMapVar}[${uidPrefix}_k]; } }`);
    lines.push(`}`);
  } else if (recordValueSchema) {
    const notDeclK = renderIsNotDeclaredKeyExpr(`${uidPrefix}_k`, normalizedDeclKeys, flags);
    lines.push(`for (const ${uidPrefix}_k in ${rawMapVar}) {`);
    lines.push(`  if (Object.prototype.hasOwnProperty.call(${rawMapVar}, ${uidPrefix}_k) && ${notDeclK}) {`);
    lines.push(`    let ${uidPrefix}_rval: unknown = undefined;`);
    for (const sub of renderValueDecoderLines(
      `${rawMapVar}[${uidPrefix}_k]`,
      `${uidPrefix}_rval`,
      okVar,
      recordValueSchema,
      fromHttpString,
      `${uidPrefix}_rec`,
      flags,
    )) {
      lines.push(`    ${sub}`);
    }
    lines.push(`    if (!${okVar}) break;`);
    lines.push(`    ${outVar}[${uidPrefix}_k] = ${uidPrefix}_rval;`);
    lines.push(`  }`);
    lines.push(`}`);
  }

  for (let idx: number = 0; idx < propEntries.length; idx += 1) {
    const entry = propEntries[idx];
    if (!entry) continue;
    const [propName, rawPropSchema] = entry;
    if (!isPlainRecord(rawPropSchema)) continue;
    const pUid = `${uidPrefix}_${String(idx)}`;
    const lookupKey = caseInsensitiveKeys ? propName.toLowerCase() : propName;
    const lookupLit = JSON.stringify(lookupKey);
    const outKeyLit = lookupLit;
    const hasDefault = rawPropSchema["default"] !== undefined;
    const isRequired = requiredSet.has(propName) && rawPropSchema["~kind"] !== "Optional";
    const body: string[] = [];

    if (fieldInput === "headers") {
      body.push(`const ${pUid}_hval: string | null = __scIsHeaders ? (${rawMapVar} as Headers).get(${lookupLit}) : null;`);
      body.push(`const ${pUid}_has: boolean = __scIsHeaders ? ${pUid}_hval !== null : Object.prototype.hasOwnProperty.call(${rawMapVar}, ${lookupLit});`);
      body.push(`const ${pUid}_raw: unknown = __scIsHeaders ? (${pUid}_hval ?? undefined) : (${pUid}_has ? ${rawMapVar}[${lookupLit}] : undefined);`);
    } else if (fieldInput === "cookie") {
      body.push(`const ${pUid}_cval: string | undefined = __scIsCookieString ? __scCookieGet(${rawMapVar} as string, ${lookupLit}) : undefined;`);
      body.push(`const ${pUid}_has: boolean = __scIsCookieString ? ${pUid}_cval !== undefined : Object.prototype.hasOwnProperty.call(${rawMapVar}, ${lookupLit});`);
      body.push(`const ${pUid}_raw: unknown = __scIsCookieString ? ${pUid}_cval : (${pUid}_has ? ${rawMapVar}[${lookupLit}] : undefined);`);
    } else {
      body.push(`const ${pUid}_has: boolean = Object.prototype.hasOwnProperty.call(${rawMapVar}, ${lookupLit});`);
      body.push(`const ${pUid}_raw: unknown = ${pUid}_has ? ${rawMapVar}[${lookupLit}] : undefined;`);
    }
    body.push(`if (${pUid}_raw === undefined) {`);
    if (hasDefault) {
      body.push(`  ${outVar}[${outKeyLit}] = ${JSON.stringify(rawPropSchema["default"])};`);
    } else if (isRequired) {
      body.push(`  ${okVar} = false;`);
    }
    body.push(`} else {`);
    body.push(`  let ${pUid}_val: unknown = undefined;`);
    for (const sub of renderValueDecoderLines(
      `${pUid}_raw`,
      `${pUid}_val`,
      okVar,
      rawPropSchema,
      fromHttpString,
      pUid,
      flags,
    )) {
      body.push(`  ${sub}`);
    }
    body.push(`  if (${okVar}) { ${outVar}[${outKeyLit}] = ${pUid}_val; }`);
    body.push(`}`);

    const needsGuard = idx > 0 || prePropsCanFail;
    if (needsGuard) {
      lines.push(`if (${okVar}) {`);
      for (const line of body) lines.push(`  ${line}`);
      lines.push(`}`);
    } else {
      lines.push(...body);
    }
  }

  return lines;
}

function assembleDecodersBlock(
  entries: readonly StaticHttpDecoderEntry[],
  options: { readonly exportFunctions: boolean; readonly includeHeader: boolean },
): string {
  const flags: DecoderHelperFlags = {
    usesQueryParser: false,
    usesHeadersParser: false,
    usesCookieParser: false,
    usesCookieDirect: false,
    usesFormatUuid: false,
    usesFormatEmail: false,
    usesFormatUri: false,
    usesFormatDate: false,
    usesFormatDateTime: false,
    usesFormatIpv4: false,
    usesRecordGuard: false,
    regexDecls: new Map<string, string>(),
    keySetDecls: new Map<string, { readonly ident: string; readonly keysJson: string }>(),
  };

  const fnKeyword = options.exportFunctions ? "export function" : "function";
  const fnBlocks: string[] = [];

  for (const entry of entries) {
    assertValidIdentifier(entry.exportName, "HTTP decoder exportName");
    if (!isPlainRecord(entry.schema) || !canCompileStaticHttpDecoder(entry.schema)) {
      throw new Error(`Schema for "${entry.exportName}" cannot be compiled as a static HTTP ${entry.kind} decoder`);
    }

    if (entry.kind === "params") {
      const bodyLines = renderObjectPropertiesDecode(
        "rawParams",
        "decoded",
        "ok",
        entry.schema,
        true,
        "p",
        flags,
      );
      fnBlocks.push(
        [
          `${fnKeyword} ${entry.exportName}(rawParams: Readonly<Record<string, string>>): Record<string, unknown> | undefined {`,
          `  let ok: boolean = true;`,
          ...bodyLines.map((l) => `  ${l}`),
          `  return ok ? decoded : undefined;`,
          `}`,
        ].join("\n"),
      );
    } else if (entry.kind === "query") {
      flags.usesQueryParser = true;
      const bodyLines = renderObjectPropertiesDecode(
        "rawQuery",
        "decoded",
        "ok",
        entry.schema,
        true,
        "q",
        flags,
      );
      fnBlocks.push(
        [
          `${fnKeyword} ${entry.exportName}(url: string): Record<string, unknown> | undefined {`,
          `  const rawQuery: Record<string, string | string[]> = __scParseRawQuery(url);`,
          `  let ok: boolean = true;`,
          ...bodyLines.map((l) => `  ${l}`),
          `  return ok ? decoded : undefined;`,
          `}`,
        ].join("\n"),
      );
    } else if (entry.kind === "headers") {
      flags.usesHeadersParser = true;
      const bodyLines = renderObjectPropertiesDecode(
        "rawHeaders",
        "decoded",
        "ok",
        entry.schema,
        true,
        "h",
        flags,
        true,
        "headers",
      );
      fnBlocks.push(
        [
          `${fnKeyword} ${entry.exportName}(headersInput: Headers | Readonly<Record<string, unknown>>): Record<string, unknown> | undefined {`,
          `  const __scIsHeaders: boolean = typeof (headersInput as Headers).get === "function";`,
          `  const rawHeaders: Headers & Readonly<Record<string, unknown>> = headersInput as Headers & Readonly<Record<string, unknown>>;`,
          `  let ok: boolean = true;`,
          ...bodyLines.map((l) => `  ${l}`),
          `  return ok ? decoded : undefined;`,
          `}`,
        ].join("\n"),
      );
    } else {
      flags.usesCookieParser = true;
      const cookieSchema = isUnknownArray(entry.schema["allOf"])
        ? (mergeAllOfObjectSchema(entry.schema) ?? entry.schema)
        : entry.schema;
      const cookieCatchAll = extractCatchAllPatternRecord(cookieSchema);
      const cookieStrict = cookieSchema["additionalProperties"] === false && !cookieCatchAll;
      const cookieRecordValue = isPlainRecord(cookieSchema["additionalProperties"])
        ? cookieSchema["additionalProperties"]
        : (cookieCatchAll ?? undefined);
      if (!cookieStrict && cookieRecordValue === undefined) {
        flags.usesCookieDirect = true;
        const bodyLines = renderObjectPropertiesDecode(
          "rawCookie",
          "decoded",
          "ok",
          entry.schema,
          true,
          "c",
          flags,
          false,
          "cookie",
        );
        fnBlocks.push(
          [
            `${fnKeyword} ${entry.exportName}(cookieInput: string | null | undefined | Readonly<Record<string, unknown>>): Record<string, unknown> | undefined {`,
            `  const __scIsCookieString: boolean = typeof cookieInput === "string";`,
            `  const rawCookie: string & Readonly<Record<string, unknown>> = (cookieInput ?? {}) as string & Readonly<Record<string, unknown>>;`,
            `  let ok: boolean = true;`,
            ...bodyLines.map((l) => `  ${l}`),
            `  return ok ? decoded : undefined;`,
            `}`,
          ].join("\n"),
        );
      } else {
        const bodyLines = renderObjectPropertiesDecode(
          "rawCookie",
          "decoded",
          "ok",
          entry.schema,
          true,
          "c",
          flags,
        );
        fnBlocks.push(
          [
            `${fnKeyword} ${entry.exportName}(cookieInput: string | null | undefined | Readonly<Record<string, unknown>>): Record<string, unknown> | undefined {`,
            `  const rawCookie: Record<string, unknown> = __scNormalizeCookie(cookieInput);`,
            `  let ok: boolean = true;`,
            ...bodyLines.map((l) => `  ${l}`),
            `  return ok ? decoded : undefined;`,
            `}`,
          ].join("\n"),
        );
      }
    }
  }

  const helpers: string[] = [];
  if (options.includeHeader) {
    helpers.push("// AUTO-GENERATED BY @supacloud/compiler (static HTTP decoders) — DO NOT EDIT");
  }
  if (flags.usesRecordGuard) {
    helpers.push(
      `function __scDecIsRecord(v: unknown): v is Record<string, unknown> {\n  return typeof v === "object" && v !== null && !Array.isArray(v);\n}`,
    );
  }
  if (flags.usesCookieDirect) {
    helpers.push(
      [
        `function __scCookieGet(header: string, name: string): string | undefined {`,
        `  const len: number = header.length;`,
        `  const nameLen: number = name.length;`,
        `  let pos: number = 0;`,
        `  while (pos < len) {`,
        `    let semi: number = header.indexOf(";", pos);`,
        `    if (semi === -1) semi = len;`,
        `    let start: number = pos;`,
        `    while (start < semi && header.charCodeAt(start) === 32) start += 1;`,
        `    const eq: number = header.indexOf("=", start);`,
        `    if (eq !== -1 && eq < semi) {`,
        `      let kEnd: number = eq;`,
        `      while (kEnd > start && header.charCodeAt(kEnd - 1) === 32) kEnd -= 1;`,
        `      if (kEnd - start === nameLen && header.startsWith(name, start)) {`,
        `        let vStart: number = eq + 1;`,
        `        let vEnd: number = semi;`,
        `        while (vStart < vEnd && header.charCodeAt(vStart) === 32) vStart += 1;`,
        `        while (vEnd > vStart && header.charCodeAt(vEnd - 1) === 32) vEnd -= 1;`,
        `        const rv: string = header.slice(vStart, vEnd);`,
        `        try { return decodeURIComponent(rv); } catch { return rv; }`,
        `      }`,
        `    }`,
        `    pos = semi + 1;`,
        `  }`,
        `  return undefined;`,
        `}`,
      ].join("\n"),
    );
  }
  if (flags.usesCookieParser) {
    helpers.push(
      [
        `function __scNormalizeCookie(input: string | null | undefined | Readonly<Record<string, unknown>>): Record<string, unknown> {`,
        `  const out: Record<string, unknown> = {};`,
        `  if (input === null || input === undefined) return out;`,
        `  if (typeof input === "string") {`,
        `    for (const part of input.split(";")) {`,
        `      const eq: number = part.indexOf("=");`,
        `      if (eq <= 0) continue;`,
        `      const k: string = part.slice(0, eq).trim();`,
        `      if (!k || k === "__proto__" || k === "constructor" || k === "prototype") continue;`,
        `      const rv: string = part.slice(eq + 1).trim();`,
        `      try { out[k] = decodeURIComponent(rv); } catch { out[k] = rv; }`,
        `    }`,
        `    return out;`,
        `  }`,
        `  for (const [k, v] of Object.entries(input)) {`,
        `    if (k !== "__proto__" && k !== "constructor" && k !== "prototype" && v !== undefined) {`,
        `      out[k] = v;`,
        `    }`,
        `  }`,
        `  return out;`,
        `}`,
      ].join("\n"),
    );
  }
  if (flags.usesQueryParser) {
    helpers.push(
      [
        `function __scDecodeQueryPart(part: string): string {`,
        `  const plusFixed: string = part.includes("+") ? part.replaceAll("+", " ") : part;`,
        `  if (!plusFixed.includes("%")) return plusFixed;`,
        `  try { return decodeURIComponent(plusFixed); } catch { return plusFixed; }`,
        `}`,
        `function __scParseRawQuery(url: string): Record<string, string | string[]> {`,
        `  const out: Record<string, string | string[]> = {};`,
        `  const qIdx: number = url.indexOf("?");`,
        `  if (qIdx === -1) return out;`,
        `  const hIdx: number = url.indexOf("#", qIdx + 1);`,
        `  const end: number = hIdx === -1 ? url.length : hIdx;`,
        `  if (qIdx + 1 >= end) return out;`,
        `  let pos: number = qIdx + 1;`,
        `  while (pos < end) {`,
        `    const amp: number = url.indexOf("&", pos);`,
        `    const segEnd: number = amp === -1 || amp > end ? end : amp;`,
        `    if (segEnd > pos) {`,
        `      const eq: number = url.indexOf("=", pos);`,
        `      const rawKey: string = eq === -1 || eq >= segEnd ? url.slice(pos, segEnd) : url.slice(pos, eq);`,
        `      const rawVal: string = eq === -1 || eq >= segEnd ? "" : url.slice(eq + 1, segEnd);`,
        `      const key: string = __scDecodeQueryPart(rawKey);`,
        `      if (key.length > 0 && key !== "__proto__" && key !== "constructor" && key !== "prototype") {`,
        `        const val: string = __scDecodeQueryPart(rawVal);`,
        `        if (Object.prototype.hasOwnProperty.call(out, key)) {`,
        `          const prev: string | string[] | undefined = out[key];`,
        `          if (Array.isArray(prev)) { prev.push(val); } else if (typeof prev === "string") { out[key] = [prev, val]; }`,
        `        } else {`,
        `          out[key] = val;`,
        `        }`,
        `      }`,
        `    }`,
        `    pos = segEnd + 1;`,
        `  }`,
        `  return out;`,
        `}`,
      ].join("\n"),
    );
  }
  if (flags.usesFormatUuid) {
    helpers.push(
      `const __scDecUuid: RegExp = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;`,
    );
  }
  if (flags.usesFormatEmail) {
    helpers.push(`const __scDecEmail: RegExp = /^[^\\s@]+@[^\\s@]+\\.[^\\s@]+$/u;`);
  }
  if (flags.usesFormatUri) {
    helpers.push(
      `function __scDecIsUri(s: string): boolean {\n  try { const u = new URL(s); return u.protocol.length > 1; } catch { return false; }\n}`,
    );
  }
  if (flags.usesFormatDate) {
    helpers.push(`const __scDecDate: RegExp = /^\\d{4}-\\d{2}-\\d{2}$/u;`);
  }
  if (flags.usesFormatDateTime) {
    helpers.push(
      `function __scDecIsDateTime(s: string): boolean {\n  return !Number.isNaN(Date.parse(s)) && s.includes("T");\n}`,
    );
  }
  if (flags.usesFormatIpv4) {
    helpers.push(
      `const __scDecIpv4: RegExp = /^(?:(?:25[0-5]|2[0-4]\\d|1\\d\\d|[1-9]?\\d)\\.){3}(?:25[0-5]|2[0-4]\\d|1\\d\\d|[1-9]?\\d)$/u;`,
    );
  }
  for (const [pattern, reName] of flags.regexDecls.entries()) {
    helpers.push(`const ${reName}: RegExp = new RegExp(${JSON.stringify(pattern)}, "u");`);
  }
  for (const { ident, keysJson } of flags.keySetDecls.values()) {
    helpers.push(`const ${ident}: ReadonlySet<string> = new Set<string>(${keysJson});`);
  }

  return [...helpers, ...fnBlocks].join("\n\n") + "\n";
}

export function compileStaticHttpParamsDecoder(
  schema: TSchema,
  options: { readonly exportName?: string } = {},
): CompiledStaticHttpDecoder {
  const exportName = options.exportName ?? "DecodeHttpParams";
  const code = assembleDecodersBlock([{ exportName, kind: "params", schema }], {
    exportFunctions: true,
    includeHeader: true,
  });
  return { exportName, kind: "params", code };
}

export function compileStaticHttpQueryDecoder(
  schema: TSchema,
  options: { readonly exportName?: string } = {},
): CompiledStaticHttpDecoder {
  const exportName = options.exportName ?? "DecodeHttpQuery";
  const code = assembleDecodersBlock([{ exportName, kind: "query", schema }], {
    exportFunctions: true,
    includeHeader: true,
  });
  return { exportName, kind: "query", code };
}

export function compileStaticHttpHeadersDecoder(
  schema: TSchema,
  options: { readonly exportName?: string } = {},
): CompiledStaticHttpDecoder {
  const exportName = options.exportName ?? "DecodeHttpHeaders";
  const code = assembleDecodersBlock([{ exportName, kind: "headers", schema }], {
    exportFunctions: true,
    includeHeader: true,
  });
  return { exportName, kind: "headers", code };
}

export function compileStaticHttpCookieDecoder(
  schema: TSchema,
  options: { readonly exportName?: string } = {},
): CompiledStaticHttpDecoder {
  const exportName = options.exportName ?? "DecodeHttpCookie";
  const code = assembleDecodersBlock([{ exportName, kind: "cookie", schema }], {
    exportFunctions: true,
    includeHeader: true,
  });
  return { exportName, kind: "cookie", code };
}

export function renderInlineHttpDecodersBlock(
  entries: readonly StaticHttpDecoderEntry[],
): string {
  if (entries.length === 0) return "";
  return assembleDecodersBlock(entries, {
    exportFunctions: false,
    includeHeader: false,
  }).trimEnd();
}

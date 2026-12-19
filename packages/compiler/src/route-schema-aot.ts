/**
 * Hermetic compile-time route contract schema extraction and static TypeBox `Code()`
 * AOT validator generation for `@supacloud/compiler`.
 *
 * Security & Determinism Invariant:
 * - Never dynamically `import()`s or executes user application files during compilation.
 * - Reconstructs statically analyzable TypeBox (`Type.*`), Elysia (`t.*`), plain
 *   JSON Schema literals, cross-file `const` references, TypeScript `enum`s, and
 *   ZenStack ZModel `DataCatalogDocument` schemas directly from TypeScript AST.
 * - Skips opaque (`Any` / `Unknown`) and runtime-codec (`Transform`, `Codec`,
 *   `Numeric`, `BooleanString`, `File`, `Refine`, etc.) schemas cleanly so hosts
 *   preserve exact runtime semantics or fail closed when configured.
 */
import * as ts from "@supacloud/db/typescript";
import { Type, type TProperties, type TSchema } from "typebox";
import { Code } from "typebox/compile";
import type { DataCatalogDocument } from "./data-catalog";
import {
  renderInlineTypeBoxValidatorsBlock,
  renderTypeBoxValidatorsModule,
  type TypeBoxStaticValidatorEntry,
} from "./typebox-aot";
import type { ApplicationGraph, ControllerNode, RouteNode } from "./types";

export type StaticRouteSchemaSkipReason =
  | "opaque"
  | "codec-or-transform"
  | "dynamic-expression"
  | "unresolved-reference";

export type ExtractedStaticRouteSchema =
  | {
      readonly kind: "resolved";
      readonly schema: TSchema;
    }
  | {
      readonly kind: "skipped";
      readonly reason: StaticRouteSchemaSkipReason;
    };

export type StaticSchemaDeclarationResolver = (
  identifier: ts.Identifier,
) => Promise<ts.Declaration | undefined>;

export interface CollectedCompiledRouteValidators {
  /** Self-contained, zero-import TypeScript block for embedding inside `application.ts`. */
  readonly inlineValidatorsBlock: string;
  /** Standalone `generated/validators.ts` source when `generateValidators` is enabled. */
  readonly validatorsModuleCode?: string;
  /** Number of unique statically compiled route schemas in this graph. */
  readonly validatorCount: number;
  /** Render the `validators: { ... }` property snippet for a `CompiledRoute` literal, if any. */
  renderRouteValidatorsProperty(controller: ControllerNode, route: RouteNode): string | undefined;
}

const CODEC_OR_TRANSFORM_METHODS = new Set<string>([
  "Transform",
  "Codec",
  "Decode",
  "Encode",
  "DecodeBuilder",
  "EncodeBuilder",
  "Refine",
  "Numeric",
  "BooleanString",
  "IntegerString",
  "ObjectString",
  "ArrayString",
  "NumericEnum",
  "File",
  "Files",
  "FormData",
  "Cookie",
  "UInt8Array",
  "Uint8Array",
  "ArrayBuffer",
  "Date",
  "BigInt",
  "Symbol",
  "Function",
  "Constructor",
  "Promise",
  "AsyncIterator",
  "Iterator",
]);

const OPAQUE_SCHEMA_METHODS = new Set<string>(["Any", "Unknown"]);

const JSON_SCHEMA_KEYWORDS = new Set<string>([
  "type",
  "properties",
  "patternProperties",
  "required",
  "additionalProperties",
  "unevaluatedProperties",
  "minProperties",
  "maxProperties",
  "items",
  "prefixItems",
  "additionalItems",
  "unevaluatedItems",
  "contains",
  "minContains",
  "maxContains",
  "minItems",
  "maxItems",
  "uniqueItems",
  "minLength",
  "maxLength",
  "pattern",
  "format",
  "minimum",
  "maximum",
  "exclusiveMinimum",
  "exclusiveMaximum",
  "multipleOf",
  "anyOf",
  "oneOf",
  "allOf",
  "not",
  "if",
  "then",
  "else",
  "enum",
  "const",
  "nullable",
]);

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function unwrapExpression(expr: ts.Expression): ts.Expression {
  let current = expr;
  while (
    ts.isAsExpression(current)
    || ts.isSatisfiesExpression(current)
    || ts.isParenthesizedExpression(current)
    || ts.isTypeAssertion(current)
  ) {
    current = current.expression;
  }
  return current;
}

function propertyNameOf(name: ts.PropertyName): string | undefined {
  if (ts.isIdentifier(name) || ts.isStringLiteral(name) || ts.isNumericLiteral(name)) {
    return name.text;
  }
  if (ts.isComputedPropertyName(name)) {
    const inner = unwrapExpression(name.expression);
    if (ts.isStringLiteral(inner) || ts.isNoSubstitutionTemplateLiteral(inner)) {
      return inner.text;
    }
    if (ts.isNumericLiteral(inner)) {
      return inner.text;
    }
  }
  return undefined;
}

function isConstVariableDeclaration(decl: ts.VariableDeclaration): boolean {
  const parent = decl.parent;
  return Boolean(parent && ts.isVariableDeclarationList(parent) && (parent.flags & ts.NodeFlags.Const) !== 0);
}

function nodeVisitKey(node: ts.Node): string {
  const sf = node.getSourceFile();
  return `${sf.fileName}:${node.pos}:${node.end}`;
}

function extractEnumMemberLiterals(enumDecl: ts.EnumDeclaration): Array<string | number> | undefined {
  const values: Array<string | number> = [];
  let nextNumeric: number | undefined = 0;

  for (const member of enumDecl.members) {
    if (!member.initializer) {
      if (nextNumeric === undefined) return undefined;
      values.push(nextNumeric);
      nextNumeric += 1;
      continue;
    }
    const init = unwrapExpression(member.initializer);
    if (ts.isStringLiteral(init) || ts.isNoSubstitutionTemplateLiteral(init)) {
      values.push(init.text);
      nextNumeric = undefined;
      continue;
    }
    if (ts.isNumericLiteral(init)) {
      const parsed = Number(init.text);
      if (!Number.isFinite(parsed)) return undefined;
      values.push(parsed);
      nextNumeric = Number.isInteger(parsed) ? parsed + 1 : undefined;
      continue;
    }
    if (
      ts.isPrefixUnaryExpression(init)
      && init.operator === ts.SyntaxKind.MinusToken
      && ts.isNumericLiteral(init.operand)
    ) {
      const parsed = -Number(init.operand.text);
      if (!Number.isFinite(parsed)) return undefined;
      values.push(parsed);
      nextNumeric = Number.isInteger(parsed) ? parsed + 1 : undefined;
      continue;
    }
    return undefined;
  }

  return values.length > 0 ? values : undefined;
}

function findEnumMemberLiteral(
  enumDecl: ts.EnumDeclaration,
  memberName: string,
): string | number | undefined {
  let nextNumeric: number | undefined = 0;
  for (const member of enumDecl.members) {
    const name = propertyNameOf(member.name);
    let currentVal: string | number | undefined;
    if (!member.initializer) {
      if (nextNumeric === undefined) return undefined;
      currentVal = nextNumeric;
      nextNumeric += 1;
    } else {
      const init = unwrapExpression(member.initializer);
      if (ts.isStringLiteral(init) || ts.isNoSubstitutionTemplateLiteral(init)) {
        currentVal = init.text;
        nextNumeric = undefined;
      } else if (ts.isNumericLiteral(init)) {
        const parsed = Number(init.text);
        if (!Number.isFinite(parsed)) return undefined;
        currentVal = parsed;
        nextNumeric = Number.isInteger(parsed) ? parsed + 1 : undefined;
      } else if (
        ts.isPrefixUnaryExpression(init)
        && init.operator === ts.SyntaxKind.MinusToken
        && ts.isNumericLiteral(init.operand)
      ) {
        const parsed = -Number(init.operand.text);
        if (!Number.isFinite(parsed)) return undefined;
        currentVal = parsed;
        nextNumeric = Number.isInteger(parsed) ? parsed + 1 : undefined;
      } else {
        return undefined;
      }
    }
    if (name === memberName) return currentVal;
  }
  return undefined;
}

type StaticJsonValue =
  | string
  | number
  | boolean
  | null
  | readonly StaticJsonValue[]
  | { readonly [key: string]: StaticJsonValue };

async function evaluateStaticJsonValue(
  rawExpr: ts.Expression,
  resolveIdentifier: StaticSchemaDeclarationResolver,
  seen: Set<string>,
): Promise<{ readonly ok: true; readonly value: StaticJsonValue } | { readonly ok: false }> {
  const expr = unwrapExpression(rawExpr);
  if (ts.isStringLiteral(expr) || ts.isNoSubstitutionTemplateLiteral(expr)) {
    return { ok: true, value: expr.text };
  }
  if (ts.isNumericLiteral(expr)) {
    const num = Number(expr.text);
    return Number.isFinite(num) ? { ok: true, value: num } : { ok: false };
  }
  if (ts.isPrefixUnaryExpression(expr)) {
    if (
      (expr.operator === ts.SyntaxKind.MinusToken || expr.operator === ts.SyntaxKind.PlusToken)
      && ts.isNumericLiteral(expr.operand)
    ) {
      const raw = Number(expr.operand.text);
      const num = expr.operator === ts.SyntaxKind.MinusToken ? -raw : raw;
      return Number.isFinite(num) ? { ok: true, value: num } : { ok: false };
    }
    return { ok: false };
  }
  if (expr.kind === ts.SyntaxKind.TrueKeyword) return { ok: true, value: true };
  if (expr.kind === ts.SyntaxKind.FalseKeyword) return { ok: true, value: false };
  if (expr.kind === ts.SyntaxKind.NullKeyword) return { ok: true, value: null };

  if (ts.isIdentifier(expr)) {
    const decl = await resolveIdentifier(expr);
    if (!decl || !ts.isVariableDeclaration(decl) || !isConstVariableDeclaration(decl) || !decl.initializer) {
      return { ok: false };
    }
    const key = nodeVisitKey(decl);
    if (seen.has(key)) return { ok: false };
    const nextSeen = new Set(seen);
    nextSeen.add(key);
    return evaluateStaticJsonValue(decl.initializer, resolveIdentifier, nextSeen);
  }

  if (ts.isPropertyAccessExpression(expr) && ts.isIdentifier(expr.expression)) {
    const targetDecl = await resolveIdentifier(expr.expression);
    if (targetDecl && ts.isEnumDeclaration(targetDecl)) {
      const val = findEnumMemberLiteral(targetDecl, expr.name.text);
      return val !== undefined ? { ok: true, value: val } : { ok: false };
    }
    if (
      targetDecl
      && ts.isVariableDeclaration(targetDecl)
      && isConstVariableDeclaration(targetDecl)
      && targetDecl.initializer
    ) {
      const key = nodeVisitKey(targetDecl);
      if (seen.has(key)) return { ok: false };
      const nextSeen = new Set(seen);
      nextSeen.add(key);
      const parentObj = await evaluateStaticJsonValue(targetDecl.initializer, resolveIdentifier, nextSeen);
      if (parentObj.ok && isPlainRecord(parentObj.value) && Object.hasOwn(parentObj.value, expr.name.text)) {
        const memberVal = parentObj.value[expr.name.text];
        if (memberVal !== undefined) return { ok: true, value: memberVal };
      }
    }
    return { ok: false };
  }

  if (ts.isArrayLiteralExpression(expr)) {
    const items: StaticJsonValue[] = [];
    for (const element of expr.elements) {
      if (ts.isSpreadElement(element)) {
        const spreadVal = await evaluateStaticJsonValue(element.expression, resolveIdentifier, seen);
        if (!spreadVal.ok || !Array.isArray(spreadVal.value)) return { ok: false };
        items.push(...(spreadVal.value as readonly StaticJsonValue[]));
        continue;
      }
      const evaluated = await evaluateStaticJsonValue(element, resolveIdentifier, seen);
      if (!evaluated.ok) return { ok: false };
      items.push(evaluated.value);
    }
    return { ok: true, value: items };
  }

  if (ts.isObjectLiteralExpression(expr)) {
    const record: Record<string, StaticJsonValue> = {};
    for (const prop of expr.properties) {
      if (ts.isSpreadAssignment(prop)) {
        const spreadVal = await evaluateStaticJsonValue(prop.expression, resolveIdentifier, seen);
        if (!spreadVal.ok || !isPlainRecord(spreadVal.value)) return { ok: false };
        Object.assign(record, spreadVal.value);
        continue;
      }
      if (ts.isPropertyAssignment(prop)) {
        const name = propertyNameOf(prop.name);
        if (!name) return { ok: false };
        const val = await evaluateStaticJsonValue(prop.initializer, resolveIdentifier, seen);
        if (!val.ok) return { ok: false };
        record[name] = val.value;
        continue;
      }
      if (ts.isShorthandPropertyAssignment(prop) && ts.isIdentifier(prop.name)) {
        const val = await evaluateStaticJsonValue(prop.name, resolveIdentifier, seen);
        if (!val.ok) return { ok: false };
        record[prop.name.text] = val.value;
        continue;
      }
      return { ok: false };
    }
    return { ok: true, value: record };
  }

  return { ok: false };
}

async function parseSchemaOptionsArg(
  rawExpr: ts.Expression | undefined,
  resolveIdentifier: StaticSchemaDeclarationResolver,
  seen: Set<string>,
): Promise<{ readonly ok: true; readonly options: Record<string, unknown> } | { readonly ok: false }> {
  if (rawExpr === undefined) return { ok: true, options: {} };
  const evaluated = await evaluateStaticJsonValue(rawExpr, resolveIdentifier, seen);
  if (!evaluated.ok || !isPlainRecord(evaluated.value)) return { ok: false };
  return { ok: true, options: { ...evaluated.value } };
}

function mergeSchemaOptions<Schema extends TSchema>(
  schema: Schema,
  options: Readonly<Record<string, unknown>>,
): Schema {
  if (Object.keys(options).length === 0) return schema;
  const clone = Object.assign({}, schema, options) as Schema;
  if (Type.IsOptional(schema)) return Type.Optional(clone) as unknown as Schema;
  return clone;
}

function parseRegexSourceAndFlags(
  rawExpr: ts.Expression,
): { readonly source: string; readonly flags: string } | undefined {
  const expr = unwrapExpression(rawExpr);
  if (ts.isRegularExpressionLiteral(expr)) {
    const raw = expr.text;
    const lastSlash = raw.lastIndexOf("/");
    if (lastSlash <= 0) return undefined;
    return {
      source: raw.slice(1, lastSlash),
      flags: raw.slice(lastSlash + 1),
    };
  }
  if (ts.isStringLiteral(expr) || ts.isNoSubstitutionTemplateLiteral(expr)) {
    return { source: expr.text, flags: "" };
  }
  if (
    ts.isNewExpression(expr)
    && ts.isIdentifier(expr.expression)
    && expr.expression.text === "RegExp"
    && expr.arguments
    && expr.arguments.length >= 1
  ) {
    const first = unwrapExpression(expr.arguments[0]!);
    const second = expr.arguments[1] ? unwrapExpression(expr.arguments[1]) : undefined;
    if (!ts.isStringLiteral(first) && !ts.isNoSubstitutionTemplateLiteral(first)) return undefined;
    if (second && !ts.isStringLiteral(second) && !ts.isNoSubstitutionTemplateLiteral(second)) {
      return undefined;
    }
    return {
      source: first.text,
      flags: second && (ts.isStringLiteral(second) || ts.isNoSubstitutionTemplateLiteral(second))
        ? second.text
        : "",
    };
  }
  return undefined;
}

async function resolveStaticObjectProperties(
  rawExpr: ts.Expression,
  resolveIdentifier: StaticSchemaDeclarationResolver,
  seen: Set<string>,
): Promise<
  | { readonly kind: "resolved"; readonly properties: TProperties }
  | { readonly kind: "skipped"; readonly reason: StaticRouteSchemaSkipReason }
> {
  const expr = unwrapExpression(rawExpr);

  if (ts.isIdentifier(expr)) {
    const decl = await resolveIdentifier(expr);
    if (!decl) return { kind: "skipped", reason: "unresolved-reference" };
    if (!ts.isVariableDeclaration(decl) || !isConstVariableDeclaration(decl) || !decl.initializer) {
      return { kind: "skipped", reason: "dynamic-expression" };
    }
    const key = nodeVisitKey(decl);
    if (seen.has(key)) return { kind: "skipped", reason: "dynamic-expression" };
    const nextSeen = new Set(seen);
    nextSeen.add(key);
    return resolveStaticObjectProperties(decl.initializer, resolveIdentifier, nextSeen);
  }

  if (
    ts.isPropertyAccessExpression(expr)
    && expr.name.text === "properties"
  ) {
    const baseSchema = await evaluateSchemaExpression(expr.expression, resolveIdentifier, seen);
    if (baseSchema.kind !== "resolved") return baseSchema;
    const rawProps = (baseSchema.schema as Record<string, unknown>)["properties"];
    const requiredList = Array.isArray((baseSchema.schema as Record<string, unknown>)["required"])
      ? new Set(
          ((baseSchema.schema as Record<string, unknown>)["required"] as readonly unknown[]).filter(
            (k): k is string => typeof k === "string",
          ),
        )
      : new Set<string>();
    if (!isPlainRecord(rawProps)) return { kind: "skipped", reason: "dynamic-expression" };
    const extracted: TProperties = {};
    for (const [k, propVal] of Object.entries(rawProps)) {
      if (!isPlainRecord(propVal)) return { kind: "skipped", reason: "dynamic-expression" };
      const propSchema = propVal as TSchema;
      extracted[k] = requiredList.has(k) ? propSchema : Type.Optional(propSchema);
    }
    return { kind: "resolved", properties: extracted };
  }

  if (!ts.isObjectLiteralExpression(expr)) {
    return { kind: "skipped", reason: "dynamic-expression" };
  }

  const properties: TProperties = {};
  for (const prop of expr.properties) {
    if (ts.isSpreadAssignment(prop)) {
      const spreadProps = await resolveStaticObjectProperties(prop.expression, resolveIdentifier, seen);
      if (spreadProps.kind !== "resolved") return spreadProps;
      Object.assign(properties, spreadProps.properties);
      continue;
    }
    if (ts.isPropertyAssignment(prop)) {
      const name = propertyNameOf(prop.name);
      if (!name) return { kind: "skipped", reason: "dynamic-expression" };
      const propSchema = await evaluateSchemaExpression(prop.initializer, resolveIdentifier, seen);
      if (propSchema.kind !== "resolved") return propSchema;
      properties[name] = propSchema.schema;
      continue;
    }
    if (ts.isShorthandPropertyAssignment(prop) && ts.isIdentifier(prop.name)) {
      const propSchema = await evaluateSchemaExpression(prop.name, resolveIdentifier, seen);
      if (propSchema.kind !== "resolved") return propSchema;
      properties[prop.name.text] = propSchema.schema;
      continue;
    }
    return { kind: "skipped", reason: "dynamic-expression" };
  }

  return { kind: "resolved", properties };
}

async function resolveStaticSchemaArray(
  rawExpr: ts.Expression,
  resolveIdentifier: StaticSchemaDeclarationResolver,
  seen: Set<string>,
): Promise<
  | { readonly kind: "resolved"; readonly items: TSchema[] }
  | { readonly kind: "skipped"; readonly reason: StaticRouteSchemaSkipReason }
> {
  const expr = unwrapExpression(rawExpr);
  if (ts.isIdentifier(expr)) {
    const decl = await resolveIdentifier(expr);
    if (!decl) return { kind: "skipped", reason: "unresolved-reference" };
    if (!ts.isVariableDeclaration(decl) || !isConstVariableDeclaration(decl) || !decl.initializer) {
      return { kind: "skipped", reason: "dynamic-expression" };
    }
    const key = nodeVisitKey(decl);
    if (seen.has(key)) return { kind: "skipped", reason: "dynamic-expression" };
    const nextSeen = new Set(seen);
    nextSeen.add(key);
    return resolveStaticSchemaArray(decl.initializer, resolveIdentifier, nextSeen);
  }
  if (!ts.isArrayLiteralExpression(expr)) {
    return { kind: "skipped", reason: "dynamic-expression" };
  }
  const items: TSchema[] = [];
  for (const el of expr.elements) {
    if (ts.isSpreadElement(el)) {
      const spread = await resolveStaticSchemaArray(el.expression, resolveIdentifier, seen);
      if (spread.kind !== "resolved") return spread;
      items.push(...spread.items);
      continue;
    }
    const item = await evaluateSchemaExpression(el, resolveIdentifier, seen);
    if (item.kind !== "resolved") return item;
    items.push(item.schema);
  }
  return { kind: "resolved", items };
}

async function resolveStringKeyList(
  rawExpr: ts.Expression,
  resolveIdentifier: StaticSchemaDeclarationResolver,
  seen: Set<string>,
): Promise<string[] | undefined> {
  const expr = unwrapExpression(rawExpr);
  if (ts.isCallExpression(expr) && ts.isPropertyAccessExpression(expr.expression)) {
    const method = expr.expression.name.text;
    if (method === "Literal" && expr.arguments.length >= 1) {
      const val = await evaluateStaticJsonValue(expr.arguments[0]!, resolveIdentifier, seen);
      return val.ok && typeof val.value === "string" ? [val.value] : undefined;
    }
    if (method === "Union" && expr.arguments.length >= 1) {
      const listExpr = unwrapExpression(expr.arguments[0]!);
      if (!ts.isArrayLiteralExpression(listExpr)) return undefined;
      const keys: string[] = [];
      for (const el of listExpr.elements) {
        if (ts.isSpreadElement(el)) return undefined;
        const sub = await resolveStringKeyList(el, resolveIdentifier, seen);
        if (!sub) return undefined;
        keys.push(...sub);
      }
      return keys;
    }
  }
  const evaluated = await evaluateStaticJsonValue(expr, resolveIdentifier, seen);
  if (!evaluated.ok) return undefined;
  if (typeof evaluated.value === "string") return [evaluated.value];
  if (
    Array.isArray(evaluated.value)
    && evaluated.value.every((item): item is string => typeof item === "string")
  ) {
    return [...evaluated.value];
  }
  return undefined;
}

function compositeObjectSchemas(
  members: readonly TSchema[],
  options: Readonly<Record<string, unknown>>,
): TSchema {
  const allObjects = members.every((member) => {
    const rec = member as Record<string, unknown>;
    return rec["type"] === "object" && isPlainRecord(rec["properties"]);
  });
  if (!allObjects) {
    return mergeSchemaOptions(Type.Intersect([...members]), options);
  }
  const mergedProps: TProperties = {};
  for (const member of members) {
    const rec = member as Record<string, unknown>;
    const props = rec["properties"] as Record<string, TSchema>;
    const req = new Set<string>(
      Array.isArray(rec["required"])
        ? (rec["required"] as readonly unknown[]).filter((k): k is string => typeof k === "string")
        : [],
    );
    for (const [key, propSchema] of Object.entries(props)) {
      mergedProps[key] = req.has(key) ? propSchema : Type.Optional(propSchema);
    }
  }
  return Type.Object(mergedProps, options);
}

async function evaluateBuilderCall(
  methodName: string,
  args: readonly ts.Expression[],
  resolveIdentifier: StaticSchemaDeclarationResolver,
  seen: Set<string>,
): Promise<ExtractedStaticRouteSchema> {
  if (OPAQUE_SCHEMA_METHODS.has(methodName)) {
    return { kind: "skipped", reason: "opaque" };
  }
  if (CODEC_OR_TRANSFORM_METHODS.has(methodName)) {
    return { kind: "skipped", reason: "codec-or-transform" };
  }

  switch (methodName) {
    case "String": {
      const opts = await parseSchemaOptionsArg(args[0], resolveIdentifier, seen);
      if (!opts.ok) return { kind: "skipped", reason: "dynamic-expression" };
      return { kind: "resolved", schema: Type.String(opts.options) };
    }
    case "Number": {
      const opts = await parseSchemaOptionsArg(args[0], resolveIdentifier, seen);
      if (!opts.ok) return { kind: "skipped", reason: "dynamic-expression" };
      return { kind: "resolved", schema: Type.Number(opts.options) };
    }
    case "Integer": {
      const opts = await parseSchemaOptionsArg(args[0], resolveIdentifier, seen);
      if (!opts.ok) return { kind: "skipped", reason: "dynamic-expression" };
      return { kind: "resolved", schema: Type.Integer(opts.options) };
    }
    case "Boolean": {
      const opts = await parseSchemaOptionsArg(args[0], resolveIdentifier, seen);
      if (!opts.ok) return { kind: "skipped", reason: "dynamic-expression" };
      return { kind: "resolved", schema: Type.Boolean(opts.options) };
    }
    case "Null": {
      const opts = await parseSchemaOptionsArg(args[0], resolveIdentifier, seen);
      if (!opts.ok) return { kind: "skipped", reason: "dynamic-expression" };
      return { kind: "resolved", schema: Type.Null(opts.options) };
    }
    case "Undefined": {
      const opts = await parseSchemaOptionsArg(args[0], resolveIdentifier, seen);
      if (!opts.ok) return { kind: "skipped", reason: "dynamic-expression" };
      return { kind: "resolved", schema: Type.Undefined(opts.options) };
    }
    case "Void": {
      const opts = await parseSchemaOptionsArg(args[0], resolveIdentifier, seen);
      if (!opts.ok) return { kind: "skipped", reason: "dynamic-expression" };
      return { kind: "resolved", schema: Type.Void(opts.options) };
    }
    case "Never": {
      const opts = await parseSchemaOptionsArg(args[0], resolveIdentifier, seen);
      if (!opts.ok) return { kind: "skipped", reason: "dynamic-expression" };
      return { kind: "resolved", schema: Type.Never(opts.options) };
    }
    case "Literal": {
      const first = args[0];
      if (!first) return { kind: "skipped", reason: "dynamic-expression" };
      const literalVal = await evaluateStaticJsonValue(first, resolveIdentifier, seen);
      if (
        !literalVal.ok
        || (typeof literalVal.value !== "string"
          && typeof literalVal.value !== "number"
          && typeof literalVal.value !== "boolean")
      ) {
        return { kind: "skipped", reason: "dynamic-expression" };
      }
      const opts = await parseSchemaOptionsArg(args[1], resolveIdentifier, seen);
      if (!opts.ok) return { kind: "skipped", reason: "dynamic-expression" };
      return { kind: "resolved", schema: mergeSchemaOptions(Type.Literal(literalVal.value), opts.options) };
    }
    case "RegExp": {
      const first = args[0];
      if (!first) return { kind: "skipped", reason: "dynamic-expression" };
      const regex = parseRegexSourceAndFlags(first);
      if (!regex || (regex.flags.length > 0 && regex.flags !== "u")) {
        // Non-standard regex flags (e.g. case-insensitive /i) cannot be losslessly represented in JSON Schema `pattern` without changing semantics; skip safely if flags other than empty/u are present unless handled as pattern.
        if (!regex) return { kind: "skipped", reason: "dynamic-expression" };
        return { kind: "skipped", reason: "dynamic-expression" };
      }
      const opts = await parseSchemaOptionsArg(args[1], resolveIdentifier, seen);
      if (!opts.ok) return { kind: "skipped", reason: "dynamic-expression" };
      return {
        kind: "resolved",
        schema: Type.String({ ...opts.options, pattern: regex.source }),
      };
    }
    case "Object": {
      const first = args[0];
      if (!first) return { kind: "skipped", reason: "dynamic-expression" };
      const props = await resolveStaticObjectProperties(first, resolveIdentifier, seen);
      if (props.kind !== "resolved") return props;
      const opts = await parseSchemaOptionsArg(args[1], resolveIdentifier, seen);
      if (!opts.ok) return { kind: "skipped", reason: "dynamic-expression" };
      return { kind: "resolved", schema: Type.Object(props.properties, opts.options) };
    }
    case "Array": {
      const first = args[0];
      if (!first) return { kind: "skipped", reason: "dynamic-expression" };
      const item = await evaluateSchemaExpression(first, resolveIdentifier, seen);
      if (item.kind !== "resolved") return item;
      const opts = await parseSchemaOptionsArg(args[1], resolveIdentifier, seen);
      if (!opts.ok) return { kind: "skipped", reason: "dynamic-expression" };
      return { kind: "resolved", schema: Type.Array(item.schema, opts.options) };
    }
    case "Tuple": {
      const first = args[0];
      if (!first) return { kind: "skipped", reason: "dynamic-expression" };
      const items = await resolveStaticSchemaArray(first, resolveIdentifier, seen);
      if (items.kind !== "resolved") return items;
      const opts = await parseSchemaOptionsArg(args[1], resolveIdentifier, seen);
      if (!opts.ok) return { kind: "skipped", reason: "dynamic-expression" };
      return { kind: "resolved", schema: mergeSchemaOptions(Type.Tuple(items.items), opts.options) };
    }
    case "Record": {
      const keyArg = args[0];
      const valArg = args[1];
      if (!keyArg || !valArg) return { kind: "skipped", reason: "dynamic-expression" };
      const keySchema = await evaluateSchemaExpression(keyArg, resolveIdentifier, seen);
      if (keySchema.kind !== "resolved") return keySchema;
      const valSchema = await evaluateSchemaExpression(valArg, resolveIdentifier, seen);
      if (valSchema.kind !== "resolved") return valSchema;
      const opts = await parseSchemaOptionsArg(args[2], resolveIdentifier, seen);
      if (!opts.ok) return { kind: "skipped", reason: "dynamic-expression" };
      return {
        kind: "resolved",
        schema: Type.Record(keySchema.schema, valSchema.schema, opts.options),
      };
    }
    case "Union": {
      const first = args[0];
      if (!first) return { kind: "skipped", reason: "dynamic-expression" };
      const members = await resolveStaticSchemaArray(first, resolveIdentifier, seen);
      if (members.kind !== "resolved") return members;
      const opts = await parseSchemaOptionsArg(args[1], resolveIdentifier, seen);
      if (!opts.ok) return { kind: "skipped", reason: "dynamic-expression" };
      return { kind: "resolved", schema: Type.Union(members.items, opts.options) };
    }
    case "UnionEnum": {
      const first = args[0];
      if (!first) return { kind: "skipped", reason: "dynamic-expression" };
      const values = await evaluateStaticJsonValue(first, resolveIdentifier, seen);
      if (!values.ok || !Array.isArray(values.value) || values.value.length === 0) {
        return { kind: "skipped", reason: "dynamic-expression" };
      }
      const literals: TSchema[] = [];
      for (const entry of values.value) {
        if (typeof entry === "string" || typeof entry === "number" || typeof entry === "boolean") {
          literals.push(Type.Literal(entry));
        } else if (entry === null) {
          literals.push(Type.Null());
        } else {
          return { kind: "skipped", reason: "dynamic-expression" };
        }
      }
      const opts = await parseSchemaOptionsArg(args[1], resolveIdentifier, seen);
      if (!opts.ok) return { kind: "skipped", reason: "dynamic-expression" };
      return { kind: "resolved", schema: Type.Union(literals, opts.options) };
    }
    case "Intersect": {
      const first = args[0];
      if (!first) return { kind: "skipped", reason: "dynamic-expression" };
      const members = await resolveStaticSchemaArray(first, resolveIdentifier, seen);
      if (members.kind !== "resolved") return members;
      const opts = await parseSchemaOptionsArg(args[1], resolveIdentifier, seen);
      if (!opts.ok) return { kind: "skipped", reason: "dynamic-expression" };
      return { kind: "resolved", schema: Type.Intersect(members.items, opts.options) };
    }
    case "Composite": {
      const first = args[0];
      if (!first) return { kind: "skipped", reason: "dynamic-expression" };
      const members = await resolveStaticSchemaArray(first, resolveIdentifier, seen);
      if (members.kind !== "resolved") return members;
      const opts = await parseSchemaOptionsArg(args[1], resolveIdentifier, seen);
      if (!opts.ok) return { kind: "skipped", reason: "dynamic-expression" };
      return { kind: "resolved", schema: compositeObjectSchemas(members.items, opts.options) };
    }
    case "Not": {
      const first = args[0];
      if (!first) return { kind: "skipped", reason: "dynamic-expression" };
      const inner = await evaluateSchemaExpression(first, resolveIdentifier, seen);
      if (inner.kind !== "resolved") return inner;
      const opts = await parseSchemaOptionsArg(args[1], resolveIdentifier, seen);
      if (!opts.ok) return { kind: "skipped", reason: "dynamic-expression" };
      return {
        kind: "resolved",
        schema: { ...opts.options, not: inner.schema } as unknown as TSchema,
      };
    }
    case "Optional": {
      const first = args[0];
      if (!first) return { kind: "skipped", reason: "dynamic-expression" };
      const inner = await evaluateSchemaExpression(first, resolveIdentifier, seen);
      if (inner.kind !== "resolved") return inner;
      return { kind: "resolved", schema: Type.Optional(inner.schema) };
    }
    case "Readonly": {
      const first = args[0];
      if (!first) return { kind: "skipped", reason: "dynamic-expression" };
      const inner = await evaluateSchemaExpression(first, resolveIdentifier, seen);
      if (inner.kind !== "resolved") return inner;
      return { kind: "resolved", schema: Type.Readonly(inner.schema) };
    }
    case "ReadonlyOptional": {
      const first = args[0];
      if (!first) return { kind: "skipped", reason: "dynamic-expression" };
      const inner = await evaluateSchemaExpression(first, resolveIdentifier, seen);
      if (inner.kind !== "resolved") return inner;
      return { kind: "resolved", schema: Type.Optional(Type.Readonly(inner.schema)) };
    }
    case "Nullable": {
      const first = args[0];
      if (!first) return { kind: "skipped", reason: "dynamic-expression" };
      const inner = await evaluateSchemaExpression(first, resolveIdentifier, seen);
      if (inner.kind !== "resolved") return inner;
      const opts = await parseSchemaOptionsArg(args[1], resolveIdentifier, seen);
      if (!opts.ok) return { kind: "skipped", reason: "dynamic-expression" };
      const union = Type.Union([inner.schema, Type.Null()], opts.options);
      return {
        kind: "resolved",
        schema: Type.IsOptional(inner.schema) ? Type.Optional(union) : union,
      };
    }
    case "MaybeEmpty": {
      const first = args[0];
      if (!first) return { kind: "skipped", reason: "dynamic-expression" };
      const inner = await evaluateSchemaExpression(first, resolveIdentifier, seen);
      if (inner.kind !== "resolved") return inner;
      const opts = await parseSchemaOptionsArg(args[1], resolveIdentifier, seen);
      if (!opts.ok) return { kind: "skipped", reason: "dynamic-expression" };
      return {
        kind: "resolved",
        schema: Type.Optional(Type.Union([inner.schema, Type.Null()], opts.options)),
      };
    }
    case "Partial": {
      const first = args[0];
      if (!first) return { kind: "skipped", reason: "dynamic-expression" };
      const inner = await evaluateSchemaExpression(first, resolveIdentifier, seen);
      if (inner.kind !== "resolved") return inner;
      const opts = await parseSchemaOptionsArg(args[1], resolveIdentifier, seen);
      if (!opts.ok) return { kind: "skipped", reason: "dynamic-expression" };
      return { kind: "resolved", schema: mergeSchemaOptions(Type.Partial(inner.schema), opts.options) };
    }
    case "Required": {
      const first = args[0];
      if (!first) return { kind: "skipped", reason: "dynamic-expression" };
      const inner = await evaluateSchemaExpression(first, resolveIdentifier, seen);
      if (inner.kind !== "resolved") return inner;
      const opts = await parseSchemaOptionsArg(args[1], resolveIdentifier, seen);
      if (!opts.ok) return { kind: "skipped", reason: "dynamic-expression" };
      return { kind: "resolved", schema: mergeSchemaOptions(Type.Required(inner.schema), opts.options) };
    }
    case "Pick": {
      const first = args[0];
      const second = args[1];
      if (!first || !second) return { kind: "skipped", reason: "dynamic-expression" };
      const inner = await evaluateSchemaExpression(first, resolveIdentifier, seen);
      if (inner.kind !== "resolved") return inner;
      const keys = await resolveStringKeyList(second, resolveIdentifier, seen);
      if (!keys) return { kind: "skipped", reason: "dynamic-expression" };
      const opts = await parseSchemaOptionsArg(args[2], resolveIdentifier, seen);
      if (!opts.ok) return { kind: "skipped", reason: "dynamic-expression" };
      return { kind: "resolved", schema: mergeSchemaOptions(Type.Pick(inner.schema, keys), opts.options) };
    }
    case "Omit": {
      const first = args[0];
      const second = args[1];
      if (!first || !second) return { kind: "skipped", reason: "dynamic-expression" };
      const inner = await evaluateSchemaExpression(first, resolveIdentifier, seen);
      if (inner.kind !== "resolved") return inner;
      const keys = await resolveStringKeyList(second, resolveIdentifier, seen);
      if (!keys) return { kind: "skipped", reason: "dynamic-expression" };
      const opts = await parseSchemaOptionsArg(args[2], resolveIdentifier, seen);
      if (!opts.ok) return { kind: "skipped", reason: "dynamic-expression" };
      return { kind: "resolved", schema: mergeSchemaOptions(Type.Omit(inner.schema, keys), opts.options) };
    }
    case "Enum": {
      const first = args[0];
      if (!first) return { kind: "skipped", reason: "dynamic-expression" };
      const target = unwrapExpression(first);
      const opts = await parseSchemaOptionsArg(args[1], resolveIdentifier, seen);
      if (!opts.ok) return { kind: "skipped", reason: "dynamic-expression" };
      if (ts.isIdentifier(target)) {
        const decl = await resolveIdentifier(target);
        if (!decl) return { kind: "skipped", reason: "unresolved-reference" };
        if (ts.isEnumDeclaration(decl)) {
          const members = extractEnumMemberLiterals(decl);
          if (!members) return { kind: "skipped", reason: "dynamic-expression" };
          return {
            kind: "resolved",
            schema: Type.Union(members.map((m) => Type.Literal(m)), opts.options),
          };
        }
      }
      const constObj = await evaluateStaticJsonValue(target, resolveIdentifier, seen);
      if (!constObj.ok || !isPlainRecord(constObj.value)) {
        return { kind: "skipped", reason: "dynamic-expression" };
      }
      const enumVals: Array<string | number> = [];
      for (const val of Object.values(constObj.value)) {
        if (typeof val === "string" || typeof val === "number") {
          enumVals.push(val);
        } else {
          return { kind: "skipped", reason: "dynamic-expression" };
        }
      }
      if (enumVals.length === 0) return { kind: "skipped", reason: "dynamic-expression" };
      return {
        kind: "resolved",
        schema: Type.Union(enumVals.map((m) => Type.Literal(m)), opts.options),
      };
    }
    case "Strict": {
      const first = args[0];
      if (!first) return { kind: "skipped", reason: "dynamic-expression" };
      return evaluateSchemaExpression(first, resolveIdentifier, seen);
    }
    default:
      return { kind: "skipped", reason: "dynamic-expression" };
  }
}

async function evaluateSchemaExpression(
  rawExpr: ts.Expression,
  resolveIdentifier: StaticSchemaDeclarationResolver,
  seen: Set<string>,
): Promise<ExtractedStaticRouteSchema> {
  const expr = unwrapExpression(rawExpr);

  if (ts.isIdentifier(expr)) {
    const decl = await resolveIdentifier(expr);
    if (!decl) return { kind: "skipped", reason: "unresolved-reference" };
    if (!ts.isVariableDeclaration(decl) || !isConstVariableDeclaration(decl) || !decl.initializer) {
      return { kind: "skipped", reason: "dynamic-expression" };
    }
    const key = nodeVisitKey(decl);
    if (seen.has(key)) return { kind: "skipped", reason: "dynamic-expression" };
    const nextSeen = new Set(seen);
    nextSeen.add(key);
    return evaluateSchemaExpression(decl.initializer, resolveIdentifier, nextSeen);
  }

  if (ts.isPropertyAccessExpression(expr) && ts.isIdentifier(expr.expression)) {
    const decl = await resolveIdentifier(expr.expression);
    if (
      decl
      && ts.isVariableDeclaration(decl)
      && isConstVariableDeclaration(decl)
      && decl.initializer
    ) {
      const init = unwrapExpression(decl.initializer);
      if (ts.isObjectLiteralExpression(init)) {
        const key = nodeVisitKey(decl);
        if (seen.has(key)) return { kind: "skipped", reason: "dynamic-expression" };
        const nextSeen = new Set(seen);
        nextSeen.add(key);
        for (const prop of init.properties) {
          if (ts.isPropertyAssignment(prop) && propertyNameOf(prop.name) === expr.name.text) {
            return evaluateSchemaExpression(prop.initializer, resolveIdentifier, nextSeen);
          }
          if (ts.isShorthandPropertyAssignment(prop) && ts.isIdentifier(prop.name) && prop.name.text === expr.name.text) {
            return evaluateSchemaExpression(prop.name, resolveIdentifier, nextSeen);
          }
        }
      }
    }
    return { kind: "skipped", reason: "unresolved-reference" };
  }

  if (ts.isCallExpression(expr)) {
    if (ts.isPropertyAccessExpression(expr.expression)) {
      return evaluateBuilderCall(expr.expression.name.text, expr.arguments, resolveIdentifier, seen);
    }
    if (ts.isIdentifier(expr.expression)) {
      return evaluateBuilderCall(expr.expression.text, expr.arguments, resolveIdentifier, seen);
    }
    return { kind: "skipped", reason: "dynamic-expression" };
  }

  if (ts.isObjectLiteralExpression(expr)) {
    const jsonVal = await evaluateStaticJsonValue(expr, resolveIdentifier, seen);
    if (!jsonVal.ok || !isPlainRecord(jsonVal.value)) {
      return { kind: "skipped", reason: "dynamic-expression" };
    }
    const keys = Object.keys(jsonVal.value);
    if (keys.length === 0) {
      return { kind: "skipped", reason: "opaque" };
    }
    if (!keys.some((key) => JSON_SCHEMA_KEYWORDS.has(key))) {
      return { kind: "skipped", reason: "dynamic-expression" };
    }
    return { kind: "resolved", schema: jsonVal.value as unknown as TSchema };
  }

  return { kind: "skipped", reason: "dynamic-expression" };
}

/**
 * Normalize a top-level route contract schema: if the root schema itself was
 * declared with `Type.Optional(...)` / `t.Optional(...)` / `t.MaybeEmpty(...)`,
 * wrap it in `Type.Union([schema, Type.Undefined()])` so static `Code()` checks
 * accept `undefined` at the route boundary identically to Elysia's optional body/query check.
 */
function finalizeRootRouteSchema(schema: TSchema): TSchema {
  if (Type.IsOptional(schema)) {
    return Type.Union([schema, Type.Undefined()]);
  }
  return schema;
}

/**
 * Reconstruct a pure JSON Schema / TypeBox `TSchema` from a TypeScript AST
 * declaration without executing user application modules.
 */
export async function extractStaticSchemaFromDeclaration(
  declaration: ts.Declaration | undefined,
  resolveIdentifier: StaticSchemaDeclarationResolver,
): Promise<ExtractedStaticRouteSchema> {
  if (!declaration) {
    return { kind: "skipped", reason: "unresolved-reference" };
  }
  if (!ts.isVariableDeclaration(declaration) || !isConstVariableDeclaration(declaration) || !declaration.initializer) {
    return { kind: "skipped", reason: "dynamic-expression" };
  }
  const seen = new Set<string>([nodeVisitKey(declaration)]);
  const extracted = await evaluateSchemaExpression(declaration.initializer, resolveIdentifier, seen);
  if (extracted.kind !== "resolved") return extracted;
  return {
    kind: "resolved",
    schema: finalizeRootRouteSchema(extracted.schema),
  };
}

/**
 * Synthesize TypeBox `TSchema` definitions directly from a compiled ZenStack
 * `DataCatalogDocument`, matching `generateModelSchemasFromCatalog` (`<Enum>Schema`
 * and `<Model>Schema`) so ZModel-backed routes compile static validators even
 * before `generated/models.schema.ts` is written to disk.
 */
export function extractCatalogRouteSchemas(
  catalog: DataCatalogDocument,
): ReadonlyMap<string, TSchema> {
  const result = new Map<string, TSchema>();
  const enumSchemas = new Map<string, TSchema>();

  for (const enumDef of [...catalog.enums].sort((a, b) => a.name.localeCompare(b.name))) {
    const schema = Type.Union(enumDef.values.map((v) => Type.Literal(v.value)));
    enumSchemas.set(enumDef.name, schema);
    result.set(`${enumDef.name}Schema`, schema);
  }

  for (const model of catalog.models.filter((m) => !m.ignored).sort((a, b) => a.name.localeCompare(b.name))) {
    const props: TProperties = {};
    let hasOpaqueColumn = false;
    for (const field of model.fields) {
      if (field.ignored || field.kind === "relation") continue;
      let base: TSchema | undefined;
      if (field.kind === "enum") {
        base = enumSchemas.get(field.typeName);
      } else if (field.kind === "unsupported" || field.typeName === "Json") {
        base = Type.Unknown();
      } else {
        switch (field.typeName) {
          case "Int":
            base = Type.Integer();
            break;
          case "Float":
            base = Type.Number();
            break;
          case "Boolean":
            base = Type.Boolean();
            break;
          case "String":
          case "BigInt":
          case "Decimal":
          case "DateTime":
          case "Bytes":
            base = Type.String();
            break;
          default:
            base = Type.Unknown();
            break;
        }
      }
      if (!base) {
        hasOpaqueColumn = true;
        break;
      }
      const arrayWrapped = field.array ? Type.Array(base) : base;
      props[field.name] = field.optional ? Type.Union([arrayWrapped, Type.Null()]) : arrayWrapped;
    }
    if (!hasOpaqueColumn) {
      result.set(`${model.name}Schema`, Type.Object(props, { additionalProperties: false }));
    }
  }

  return result;
}

function sanitizeIdentifierPart(raw: string): string {
  const joined = raw
    .split(/[^A-Za-z0-9]+/u)
    .filter((part) => part.length > 0)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join("");
  return joined.length > 0 ? joined : "Schema";
}

const UNSUPPORTED_STATIC_JSON_SCHEMA_KEYS = new Set<string>([
  "$ref",
  "$dynamicRef",
  "$recursiveRef",
  "dependencies",
  "dependentSchemas",
  "dependentRequired",
]);

function hasUnsupportedJsonSchemaKeywords(candidate: unknown, seen = new Set<object>()): boolean {
  if (!isPlainRecord(candidate)) {
    if (Array.isArray(candidate)) {
      if (seen.has(candidate)) return false;
      seen.add(candidate);
      return candidate.some((item) => hasUnsupportedJsonSchemaKeywords(item, seen));
    }
    return false;
  }
  if (seen.has(candidate)) return false;
  seen.add(candidate);
  for (const [key, value] of Object.entries(candidate)) {
    if (UNSUPPORTED_STATIC_JSON_SCHEMA_KEYS.has(key)) return true;
    if (hasUnsupportedJsonSchemaKeywords(value, seen)) return true;
  }
  return false;
}

function canCompileStaticTypeBoxSchema(schema: TSchema): boolean {
  if (hasUnsupportedJsonSchemaKeywords(schema)) return false;
  try {
    const emitted = Code({}, schema);
    for (const ext of emitted.External.variables) {
      if (ext instanceof RegExp) continue;
      if (typeof ext === "function") continue;
      if (ext === null || ext === undefined) continue;
      if (typeof ext === "string" || typeof ext === "number" || typeof ext === "boolean" || typeof ext === "bigint") {
        continue;
      }
      if (Array.isArray(ext) || isPlainRecord(ext)) continue;
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

export function routeSchemaGraphKey(importPath: string | undefined, symbol: string): string {
  return `${importPath ?? ""}:${symbol}`;
}

function normalizedResponsePairs(
  responses: Readonly<Record<string | number, string>> | undefined,
): Array<readonly [string, string]> {
  if (!responses) return [];
  const result: Array<readonly [string, string]> = [];
  for (const [selector, symbol] of Object.entries(responses)) {
    const family = /^([1-5])(?:xx|XX)$/u.exec(selector);
    const normalized = family ? `${family[1]}XX` : selector;
    result.push([normalized, symbol]);
  }
  return result;
}

/**
 * Collect and compile all statically resolvable route contract schemas across
 * `modules`, producing both inline `application.ts` validator helpers and optional
 * standalone `generated/validators.ts` source.
 */
export function collectCompiledRouteValidators(
  graph: Pick<ApplicationGraph, "routeSchemas">,
  modules: ApplicationGraph["modules"],
  options: {
    readonly generateRouteValidators?: boolean;
    readonly generateValidators?: boolean;
    readonly catalog?: DataCatalogDocument;
  } = {},
): CollectedCompiledRouteValidators {
  const enableInline = options.generateRouteValidators !== false;
  const enableModule = options.generateValidators === true;

  if (!enableInline && !enableModule) {
    return {
      inlineValidatorsBlock: "",
      validatorCount: 0,
      renderRouteValidatorsProperty: () => undefined,
    };
  }

  const catalogSchemas = options.catalog ? extractCatalogRouteSchemas(options.catalog) : undefined;
  const routeSchemas = graph.routeSchemas ?? {};

  const inlineNameBySchemaKey = new Map<string, string>();
  const inlineEntries: TypeBoxStaticValidatorEntry[] = [];
  const moduleEntries: TypeBoxStaticValidatorEntry[] = [];
  const usedInlineNames = new Set<string>();
  const usedModuleNames = new Set<string>();

  const uniqueName = (base: string, used: Set<string>): string => {
    let candidate = base;
    let suffix = 2;
    while (used.has(candidate)) {
      candidate = `${base}${suffix}`;
      suffix += 1;
    }
    used.add(candidate);
    return candidate;
  };

  const resolveSchemaForSymbol = (
    importPath: string | undefined,
    symbol: string,
  ): TSchema | undefined => {
    const exactKey = routeSchemaGraphKey(importPath, symbol);
    const fromGraph = routeSchemas[exactKey] ?? routeSchemas[routeSchemaGraphKey(undefined, symbol)];
    if (isPlainRecord(fromGraph)) {
      return fromGraph as TSchema;
    }
    if (catalogSchemas?.has(symbol)) {
      return catalogSchemas.get(symbol);
    }
    return undefined;
  };

  const registerSchemaValidator = (
    controller: ControllerNode,
    symbol: string,
  ): string | undefined => {
    const importPath = controller.schemaImports?.[symbol];
    const key = routeSchemaGraphKey(importPath, symbol);
    const existing = inlineNameBySchemaKey.get(key);
    if (existing !== undefined) {
      return existing.length > 0 ? existing : undefined;
    }

    const schema = resolveSchemaForSymbol(importPath, symbol);
    if (!schema || !canCompileStaticTypeBoxSchema(schema)) {
      inlineNameBySchemaKey.set(key, "");
      return undefined;
    }

    const pascal = sanitizeIdentifierPart(symbol);
    const inlineFnName = uniqueName(`__aotValidate_${pascal}`, usedInlineNames);
    const moduleFnName = uniqueName(`validate${pascal}`, usedModuleNames);

    inlineNameBySchemaKey.set(key, inlineFnName);
    if (enableInline) {
      inlineEntries.push({ exportName: inlineFnName, schema });
    }
    if (enableModule) {
      moduleEntries.push({ exportName: moduleFnName, schema });
    }
    return inlineFnName;
  };

  const routeFieldMaps = new WeakMap<RouteNode, string>();

  for (const mod of modules) {
    for (const controller of mod.controllers) {
      for (const route of controller.routes) {
        const responseEntries = normalizedResponsePairs(route.responses);
        const hasResponseMap = responseEntries.length > 0;
        const validatorProps: string[] = [];

        for (const field of ["body", "params", "query", "headers", "cookie", "response"] as const) {
          if (field === "response" && hasResponseMap) continue;
          if (field === "body" && route.parse === "none") continue;
          if (route.schemaKinds?.[field] === "opaque") continue;
          const symbol = route[field];
          if (!symbol) continue;
          const fnName = registerSchemaValidator(controller, symbol);
          if (fnName && enableInline) {
            validatorProps.push(`${field}: ${fnName}`);
          }
        }

        if (hasResponseMap) {
          const responseValProps: string[] = [];
          for (const [selector, symbol] of responseEntries) {
            const fnName = registerSchemaValidator(controller, symbol);
            if (fnName && enableInline) {
              responseValProps.push(`${JSON.stringify(selector)}: ${fnName}`);
            }
          }
          if (responseValProps.length > 0) {
            validatorProps.push(`responses: { ${responseValProps.join(", ")} }`);
          }
        }

        if (validatorProps.length > 0 && enableInline) {
          routeFieldMaps.set(route, `validators: { ${validatorProps.join(", ")} }`);
        }
      }
    }
  }

  let inlineValidatorsBlock = "";
  if (enableInline && inlineEntries.length > 0) {
    inlineValidatorsBlock = renderInlineTypeBoxValidatorsBlock(inlineEntries);
  }

  let validatorsModuleCode: string | undefined;
  if (enableModule) {
    validatorsModuleCode = renderTypeBoxValidatorsModule(moduleEntries, {
      registryExportName: "ROUTE_VALIDATORS",
      selfContained: true,
    });
  }

  return {
    inlineValidatorsBlock,
    ...(validatorsModuleCode === undefined ? {} : { validatorsModuleCode }),
    validatorCount: inlineEntries.length > 0 ? inlineEntries.length : moduleEntries.length,
    renderRouteValidatorsProperty: (_controller, route) => routeFieldMaps.get(route),
  };
}

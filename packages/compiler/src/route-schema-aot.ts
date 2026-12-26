/**
 * Hermetic compile-time route & job contract schema extraction, non-recursive `$ref`
 * expansion, static TypeBox `Code()` validator codegen, static HTTP `params`/`query`
 * coercing decoder codegen, single-pass response JSON serializer codegen, and AOT
 * coverage diagnostics for `@supacloud/compiler`.
 *
 * Security & Determinism Invariant:
 * - Never dynamically `import()`s or executes user application files during compilation.
 * - Reconstructs statically analyzable TypeBox (`Type.*`), Elysia (`t.*`, including
 *   `t.Numeric`, `t.IntegerString`, `t.BooleanString`, `t.ArrayString`, `t.ObjectString`,
 *   and `t.NumericEnum`), plain JSON Schema literals, non-recursive `$ref` / `$defs` /
 *   `definitions` / `Type.Ref`, cross-file `const` references, TypeScript `enum`s, and
 *   ZenStack ZModel `DataCatalogDocument` schemas directly from TypeScript AST.
 * - Skips opaque (`Any` / `Unknown`), cyclic recursive `$ref`, and arbitrary runtime
 *   callback codecs (`Transform`, `Codec`, `Refine`, `File`, etc.) cleanly so hosts
 *   preserve exact runtime semantics or fail closed when configured.
 */
import * as ts from "@supacloud/db/typescript";
import { Type, type TProperties, type TSchema } from "typebox";
import { Code } from "typebox/compile";
import { HasCodec } from "typebox/value";
import type { DataCatalogDocument } from "./data-catalog";
import {
  HTTP_COERCE_META_KEY,
  canCompileStaticHttpDecoder,
  hasHttpStringCoerceHint,
  renderInlineHttpDecodersBlock,
  type StaticHttpDecoderEntry,
  type StaticHttpDecoderKind,
} from "./http-decoder-aot";
import {
  buildCatalogFieldTrustPlan,
  canCompileStaticResponseSerializer,
  canonicalFieldTrustSignature,
  renderInlineResponseSerializersBlock,
  type FieldTrustPlan,
  type StaticResponseSerializerEntry,
} from "./response-serializer-aot";
import {
  renderInlineTypeBoxValidatorsBlock,
  renderTypeBoxValidatorsModule,
  type TypeBoxStaticValidatorEntry,
} from "./typebox-aot";
import type {
  ApplicationGraph,
  ControllerNode,
  JobNode,
  ModuleNode,
  RouteNode,
  RouteReturnProvenanceNode,
} from "./types";

export type StaticRouteSchemaSkipReason =
  | "opaque"
  | "codec-or-transform"
  | "dynamic-expression"
  | "unresolved-reference"
  | "unsupported-json-schema";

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

export type RouteContractBoundary = "body" | "params" | "query" | "headers" | "cookie" | "response" | "sse" | "ndjson";
export type JobContractBoundary = "input" | "output";

export interface CollectedCompiledRouteValidators {
  /** Self-contained, zero-import TypeScript block for embedding inside `application.ts`. */
  readonly inlineValidatorsBlock: string;
  /** Standalone `generated/validators.ts` source when `generateValidators` is enabled. */
  readonly validatorsModuleCode?: string;
  /** Number of unique statically compiled TypeBox `Code()` validators in this graph. */
  readonly validatorCount: number;
  /** Number of unique statically compiled HTTP `params`/`query` decoders in this graph. */
  readonly decoderCount: number;
  /** Number of unique statically compiled single-pass response JSON serializers in this graph. */
  readonly serializerCount: number;
  /** Render the `validators: { ... }` property snippet for a `CompiledRoute` literal, if any. */
  renderRouteValidatorsProperty(controller: ControllerNode, route: RouteNode): string | undefined;
  /** Render the `decoders: { ... }` property snippet for a `CompiledRoute` literal, if any. */
  renderRouteDecodersProperty(controller: ControllerNode, route: RouteNode): string | undefined;
  /** Render the `serializers: { ... }` property snippet for a `CompiledRoute` literal, if any. */
  renderRouteSerializersProperty(controller: ControllerNode, route: RouteNode): string | undefined;
  /** Render the `validators: { ... }` property snippet for a `CompiledJob` literal, if any. */
  renderJobValidatorsProperty(job: JobNode): string | undefined;
  /** Check whether a route boundary is 100% covered by static validators/decoders/serializers. */
  isRouteBoundaryStaticallyCovered(
    controller: ControllerNode,
    route: RouteNode,
    field: RouteContractBoundary,
  ): boolean;
  /** Classify coverage of an individual status selector inside `route.responses`. */
  classifyRouteResponseSelectorCoverage(
    controller: ControllerNode,
    route: RouteNode,
    selector: string,
    symbol: string,
  ): "static" | "opaque" | "runtime";
  /** Classify coverage of an individual event inside discriminated `route.sse`. */
  classifyRouteSseEventCoverage(
    controller: ControllerNode,
    route: RouteNode,
    eventName: string,
    symbol: string,
  ): "static" | "opaque" | "runtime";
  /** Check whether `route.params` is a pure zero-coercion string object schema covering every `:param` segment. */
  isPureZeroCoerceStringParams(controller: ControllerNode, route: RouteNode): boolean;
  /** Check whether a job boundary is 100% covered by static validators. */
  isJobBoundaryStaticallyCovered(job: JobNode, field: JobContractBoundary): boolean;
}

export type AotPipelineReason =
  | "request-scoped-controller"
  | "request-scoped-module"
  | "command-bound"
  | "effect-program"
  | "module-aspects"
  | "route-aspects"
  | "route-guards"
  | "route-resolvers";

export interface AotFallbackEntry {
  readonly boundary: string;
  readonly symbol: string;
  readonly reason: StaticRouteSchemaSkipReason;
}

export type ResponseSerializerTrustMode =
  | "strict"
  | "manual-trusted"
  | "catalog-auto-trusted";

export interface AotRouteCoverageEntry {
  readonly module: string;
  readonly controller: string;
  readonly method: RouteNode["method"];
  readonly path: string;
  readonly handler: string;
  readonly executionMode: "direct" | "pipeline";
  readonly pipelineReasons: readonly AotPipelineReason[];
  readonly staticValidators: readonly string[];
  readonly staticDecoders: readonly StaticHttpDecoderKind[];
  readonly staticSerializers: readonly string[];
  readonly serializerTrustMode?: ResponseSerializerTrustMode;
  /** Per-event serializer trust mode for discriminated `sse: { [eventName]: Schema }` routes. */
  readonly sseEventTrustModes?: Readonly<Record<string, ResponseSerializerTrustMode>>;
  readonly autoPromotedPaths?: readonly string[];
  readonly fallbacks: readonly AotFallbackEntry[];
}

export interface AotJobCoverageEntry {
  readonly module: string;
  readonly job: string;
  readonly className: string;
  readonly staticValidators: readonly JobContractBoundary[];
  readonly fallbacks: readonly AotFallbackEntry[];
}

export interface AotCoverageSummary {
  readonly totalRoutes: number;
  readonly directFastRoutes: number;
  readonly pipelineRoutes: number;
  readonly fullyStaticRoutes: number;
  readonly fallbackRoutes: number;
  readonly autoPromotedRoutes?: number;
  readonly manualTrustedRoutes?: number;
  readonly totalJobs: number;
  readonly fullyStaticJobs: number;
  readonly fallbackJobs: number;
}

export function routeReturnProvenanceKey(
  controller: Pick<ControllerNode, "file" | "className" | "path">,
  route: Pick<RouteNode, "method" | "path" | "handler">,
): string {
  return `${controller.file ?? ""}\0${controller.className}\0${controller.path}\0${route.method}\0${route.path}\0${route.handler}`;
}

export interface AotCoverageReport {
  readonly routes: readonly AotRouteCoverageEntry[];
  readonly jobs: readonly AotJobCoverageEntry[];
  readonly summary: AotCoverageSummary;
}

const CODEC_OR_TRANSFORM_METHODS = new Set<string>([
  "Transform",
  "Codec",
  "Decode",
  "Encode",
  "DecodeBuilder",
  "EncodeBuilder",
  "Refine",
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


const JSON_SCHEMA_KEYWORDS = new Set<string>([
  "$id",
  "$ref",
  "$defs",
  "definitions",
  "default",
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

const REF_PREFIXES: readonly string[] = [
  "#/$defs/",
  "#/definitions/",
  "#/components/schemas/",
];

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isTSchemaRecord(value: unknown): value is TSchema & Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isUnknownArray(value: unknown): value is readonly unknown[] {
  return Array.isArray(value);
}

function copySchemaSymbols(source: object, target: Record<string, unknown>): void {
  for (const sym of Object.getOwnPropertySymbols(source)) {
    const desc = Object.getOwnPropertyDescriptor(source, sym);
    if (desc) {
      Object.defineProperty(target, sym, desc);
    }
  }
}

function cloneSchemaWithOptions(
  schema: TSchema,
  options: Readonly<Record<string, unknown>>,
): TSchema {
  if (Object.keys(options).length === 0) return schema;
  const clone: TSchema & Record<string, unknown> = {};
  if (isTSchemaRecord(schema)) {
    Object.assign(clone, schema);
    copySchemaSymbols(schema, clone);
  }
  Object.assign(clone, options);
  if (Type.IsOptional(schema)) return Type.Optional(clone);
  return clone;
}

function stripHttpCoerceHints(candidate: unknown, seen: ReadonlySet<object> = new Set<object>()): unknown {
  if (isUnknownArray(candidate)) {
    return candidate.map((entry: unknown) => stripHttpCoerceHints(entry, seen));
  }
  if (!isPlainRecord(candidate) || seen.has(candidate)) {
    return candidate;
  }
  const nextSeen = new Set<object>(seen);
  nextSeen.add(candidate);
  const out: Record<string, unknown> = {};
  for (const [key, val] of Object.entries(candidate)) {
    if (key === HTTP_COERCE_META_KEY) continue;
    out[key] = stripHttpCoerceHints(val, nextSeen);
  }
  copySchemaSymbols(candidate, out);
  return out;
}

function unwrapExpression(expr: ts.Expression): ts.Expression {
  let current: ts.Expression = expr;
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

function isStaticJsonArray(value: StaticJsonValue): value is readonly StaticJsonValue[] {
  return Array.isArray(value);
}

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
        if (!spreadVal.ok || !isStaticJsonArray(spreadVal.value)) return { ok: false };
        items.push(...spreadVal.value);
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

async function parseSchemaDefsMap(
  rawExpr: ts.Expression,
  resolveIdentifier: StaticSchemaDeclarationResolver,
  seen: Set<string>,
): Promise<{ readonly ok: true; readonly defs: Record<string, TSchema> } | { readonly ok: false }> {
  const expr = unwrapExpression(rawExpr);
  if (ts.isIdentifier(expr)) {
    const decl = await resolveIdentifier(expr);
    if (!decl || !ts.isVariableDeclaration(decl) || !isConstVariableDeclaration(decl) || !decl.initializer) {
      return { ok: false };
    }
    const key = nodeVisitKey(decl);
    if (seen.has(key)) return { ok: false };
    const nextSeen = new Set(seen);
    nextSeen.add(key);
    return parseSchemaDefsMap(decl.initializer, resolveIdentifier, nextSeen);
  }
  if (!ts.isObjectLiteralExpression(expr)) return { ok: false };

  const defs: Record<string, TSchema> = {};
  for (const prop of expr.properties) {
    if (ts.isSpreadAssignment(prop)) {
      const spreadDefs = await parseSchemaDefsMap(prop.expression, resolveIdentifier, seen);
      if (!spreadDefs.ok) return { ok: false };
      Object.assign(defs, spreadDefs.defs);
      continue;
    }
    if (ts.isPropertyAssignment(prop)) {
      const name = propertyNameOf(prop.name);
      if (!name) return { ok: false };
      const evaluated = await evaluateSchemaExpression(prop.initializer, resolveIdentifier, seen);
      if (evaluated.kind !== "resolved") return { ok: false };
      defs[name] = evaluated.schema;
      continue;
    }
    if (ts.isShorthandPropertyAssignment(prop) && ts.isIdentifier(prop.name)) {
      const evaluated = await evaluateSchemaExpression(prop.name, resolveIdentifier, seen);
      if (evaluated.kind !== "resolved") return { ok: false };
      defs[prop.name.text] = evaluated.schema;
      continue;
    }
    return { ok: false };
  }
  return { ok: true, defs };
}

async function parseSchemaOptionsArg(
  rawExpr: ts.Expression | undefined,
  resolveIdentifier: StaticSchemaDeclarationResolver,
  seen: Set<string>,
): Promise<{ readonly ok: true; readonly options: Record<string, unknown> } | { readonly ok: false }> {
  if (rawExpr === undefined) return { ok: true, options: {} };
  const expr = unwrapExpression(rawExpr);

  if (ts.isObjectLiteralExpression(expr)) {
    const options: Record<string, unknown> = {};
    for (const prop of expr.properties) {
      if (ts.isSpreadAssignment(prop)) {
        const spreadOpts = await parseSchemaOptionsArg(prop.expression, resolveIdentifier, seen);
        if (!spreadOpts.ok) return { ok: false };
        Object.assign(options, spreadOpts.options);
        continue;
      }
      if (ts.isPropertyAssignment(prop)) {
        const name = propertyNameOf(prop.name);
        if (!name) return { ok: false };
        if (name === "$defs" || name === "definitions") {
          const defsParsed = await parseSchemaDefsMap(prop.initializer, resolveIdentifier, seen);
          if (!defsParsed.ok) return { ok: false };
          options[name] = defsParsed.defs;
          continue;
        }
        if (name === "additionalProperties" || name === "unevaluatedProperties") {
          const jsonVal = await evaluateStaticJsonValue(prop.initializer, resolveIdentifier, seen);
          if (jsonVal.ok) {
            options[name] = jsonVal.value;
            continue;
          }
          const schemaVal = await evaluateSchemaExpression(prop.initializer, resolveIdentifier, seen);
          if (schemaVal.kind !== "resolved") return { ok: false };
          options[name] = schemaVal.schema;
          continue;
        }
        if (name === "not" || name === "contains") {
          const schemaVal = await evaluateSchemaExpression(prop.initializer, resolveIdentifier, seen);
          if (schemaVal.kind !== "resolved") return { ok: false };
          options[name] = schemaVal.schema;
          continue;
        }
        const val = await evaluateStaticJsonValue(prop.initializer, resolveIdentifier, seen);
        if (!val.ok) return { ok: false };
        options[name] = val.value;
        continue;
      }
      if (ts.isShorthandPropertyAssignment(prop) && ts.isIdentifier(prop.name)) {
        const name = prop.name.text;
        if (name === "$defs" || name === "definitions") {
          const defsParsed = await parseSchemaDefsMap(prop.name, resolveIdentifier, seen);
          if (!defsParsed.ok) return { ok: false };
          options[name] = defsParsed.defs;
          continue;
        }
        const val = await evaluateStaticJsonValue(prop.name, resolveIdentifier, seen);
        if (!val.ok) return { ok: false };
        options[name] = val.value;
        continue;
      }
      return { ok: false };
    }
    return { ok: true, options };
  }

  const evaluated = await evaluateStaticJsonValue(expr, resolveIdentifier, seen);
  if (!evaluated.ok || !isPlainRecord(evaluated.value)) return { ok: false };
  return { ok: true, options: { ...evaluated.value } };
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
    const firstArg = expr.arguments[0];
    if (!firstArg) return undefined;
    const first = unwrapExpression(firstArg);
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
    if (baseSchema.kind !== "resolved" || !isTSchemaRecord(baseSchema.schema)) {
      return baseSchema.kind === "resolved" ? { kind: "skipped", reason: "dynamic-expression" } : baseSchema;
    }
    const rawProps = baseSchema.schema["properties"];
    const rawRequired = baseSchema.schema["required"];
    const requiredList = isUnknownArray(rawRequired)
      ? new Set(rawRequired.filter((k): k is string => typeof k === "string"))
      : new Set<string>();
    if (!isPlainRecord(rawProps)) return { kind: "skipped", reason: "dynamic-expression" };
    const extracted: TProperties = {};
    for (const [k, propVal] of Object.entries(rawProps)) {
      if (!isTSchemaRecord(propVal)) return { kind: "skipped", reason: "dynamic-expression" };
      extracted[k] = requiredList.has(k) ? propVal : Type.Optional(propVal);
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
    const firstArg = expr.arguments[0];
    if (method === "Literal" && firstArg) {
      const val = await evaluateStaticJsonValue(firstArg, resolveIdentifier, seen);
      return val.ok && typeof val.value === "string" ? [val.value] : undefined;
    }
    if (method === "Union" && firstArg) {
      const listExpr = unwrapExpression(firstArg);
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
    isStaticJsonArray(evaluated.value)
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
  const allObjects = members.every((member) =>
    isTSchemaRecord(member) && member["type"] === "object" && isPlainRecord(member["properties"]),
  );
  if (!allObjects) {
    return cloneSchemaWithOptions(Type.Intersect([...members]), options);
  }
  const mergedProps: TProperties = {};
  for (const member of members) {
    if (!isTSchemaRecord(member)) continue;
    const props = member["properties"];
    if (!isPlainRecord(props)) continue;
    const rawReq = member["required"];
    const req = new Set<string>(
      isUnknownArray(rawReq)
        ? rawReq.filter((k): k is string => typeof k === "string")
        : [],
    );
    for (const [key, propSchema] of Object.entries(props)) {
      if (!isTSchemaRecord(propSchema)) continue;
      mergedProps[key] = req.has(key) ? propSchema : Type.Optional(propSchema);
    }
  }
  return Type.Object(mergedProps, options);
}

async function resolveEnumOrConstLiterals(
  first: ts.Expression,
  resolveIdentifier: StaticSchemaDeclarationResolver,
  seen: Set<string>,
): Promise<
  | { readonly kind: "resolved"; readonly members: ReadonlyArray<string | number> }
  | { readonly kind: "skipped"; readonly reason: StaticRouteSchemaSkipReason }
> {
  const target = unwrapExpression(first);
  if (ts.isIdentifier(target)) {
    const decl = await resolveIdentifier(target);
    if (!decl) return { kind: "skipped", reason: "unresolved-reference" };
    if (ts.isEnumDeclaration(decl)) {
      const members = extractEnumMemberLiterals(decl);
      if (!members) return { kind: "skipped", reason: "dynamic-expression" };
      return { kind: "resolved", members };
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
  return { kind: "resolved", members: enumVals };
}

async function evaluateBuilderCall(
  methodName: string,
  args: readonly ts.Expression[],
  resolveIdentifier: StaticSchemaDeclarationResolver,
  seen: Set<string>,
): Promise<ExtractedStaticRouteSchema> {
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
    case "Numeric": {
      const opts = await parseSchemaOptionsArg(args[0], resolveIdentifier, seen);
      if (!opts.ok) return { kind: "skipped", reason: "dynamic-expression" };
      return {
        kind: "resolved",
        schema: Type.Number({ ...opts.options, [HTTP_COERCE_META_KEY]: "numeric" }),
      };
    }
    case "Integer": {
      const opts = await parseSchemaOptionsArg(args[0], resolveIdentifier, seen);
      if (!opts.ok) return { kind: "skipped", reason: "dynamic-expression" };
      return { kind: "resolved", schema: Type.Integer(opts.options) };
    }
    case "IntegerString": {
      const opts = await parseSchemaOptionsArg(args[0], resolveIdentifier, seen);
      if (!opts.ok) return { kind: "skipped", reason: "dynamic-expression" };
      return {
        kind: "resolved",
        schema: Type.Integer({ ...opts.options, [HTTP_COERCE_META_KEY]: "integer" }),
      };
    }
    case "Boolean": {
      const opts = await parseSchemaOptionsArg(args[0], resolveIdentifier, seen);
      if (!opts.ok) return { kind: "skipped", reason: "dynamic-expression" };
      return { kind: "resolved", schema: Type.Boolean(opts.options) };
    }
    case "BooleanString": {
      const opts = await parseSchemaOptionsArg(args[0], resolveIdentifier, seen);
      if (!opts.ok) return { kind: "skipped", reason: "dynamic-expression" };
      return {
        kind: "resolved",
        schema: Type.Boolean({ ...opts.options, [HTTP_COERCE_META_KEY]: "boolean" }),
      };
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
    case "Unknown": {
      const opts = await parseSchemaOptionsArg(args[0], resolveIdentifier, seen);
      if (!opts.ok) return { kind: "skipped", reason: "dynamic-expression" };
      return { kind: "resolved", schema: Type.Unknown(opts.options) };
    }
    case "Any": {
      const opts = await parseSchemaOptionsArg(args[0], resolveIdentifier, seen);
      if (!opts.ok) return { kind: "skipped", reason: "dynamic-expression" };
      return { kind: "resolved", schema: Type.Any(opts.options) };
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
      return { kind: "resolved", schema: cloneSchemaWithOptions(Type.Literal(literalVal.value), opts.options) };
    }
    case "Ref": {
      const first = args[0];
      if (!first) return { kind: "skipped", reason: "dynamic-expression" };
      const opts = await parseSchemaOptionsArg(args[1], resolveIdentifier, seen);
      if (!opts.ok) return { kind: "skipped", reason: "dynamic-expression" };
      const refJson = await evaluateStaticJsonValue(first, resolveIdentifier, seen);
      if (refJson.ok && typeof refJson.value === "string" && refJson.value.length > 0) {
        return { kind: "resolved", schema: Type.Ref(refJson.value, opts.options) };
      }
      const refSchema = await evaluateSchemaExpression(first, resolveIdentifier, seen);
      if (refSchema.kind !== "resolved") return refSchema;
      return { kind: "resolved", schema: cloneSchemaWithOptions(refSchema.schema, opts.options) };
    }
    case "RegExp": {
      const first = args[0];
      if (!first) return { kind: "skipped", reason: "dynamic-expression" };
      const regex = parseRegexSourceAndFlags(first);
      if (!regex || (regex.flags.length > 0 && regex.flags !== "u")) {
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
    case "ObjectString": {
      const first = args[0];
      if (!first) return { kind: "skipped", reason: "dynamic-expression" };
      const props = await resolveStaticObjectProperties(first, resolveIdentifier, seen);
      if (props.kind !== "resolved") return props;
      const opts = await parseSchemaOptionsArg(args[1], resolveIdentifier, seen);
      if (!opts.ok) return { kind: "skipped", reason: "dynamic-expression" };
      return {
        kind: "resolved",
        schema: Type.Object(props.properties, {
          ...opts.options,
          [HTTP_COERCE_META_KEY]: "json-object",
        }),
      };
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
    case "ArrayString": {
      const first = args[0];
      if (!first) {
        return {
          kind: "resolved",
          schema: Type.Array(Type.String(), { [HTTP_COERCE_META_KEY]: "array" }),
        };
      }
      const item = await evaluateSchemaExpression(first, resolveIdentifier, seen);
      if (item.kind !== "resolved") return item;
      const opts = await parseSchemaOptionsArg(args[1], resolveIdentifier, seen);
      if (!opts.ok) return { kind: "skipped", reason: "dynamic-expression" };
      return {
        kind: "resolved",
        schema: Type.Array(item.schema, { ...opts.options, [HTTP_COERCE_META_KEY]: "array" }),
      };
    }
    case "Tuple": {
      const first = args[0];
      if (!first) return { kind: "skipped", reason: "dynamic-expression" };
      const items = await resolveStaticSchemaArray(first, resolveIdentifier, seen);
      if (items.kind !== "resolved") return items;
      const opts = await parseSchemaOptionsArg(args[1], resolveIdentifier, seen);
      if (!opts.ok) return { kind: "skipped", reason: "dynamic-expression" };
      return { kind: "resolved", schema: cloneSchemaWithOptions(Type.Tuple(items.items), opts.options) };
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
      if (!values.ok || !isStaticJsonArray(values.value) || values.value.length === 0) {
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
      const notSchema: TSchema & Record<string, unknown> = {
        ...opts.options,
        not: inner.schema,
      };
      return {
        kind: "resolved",
        schema: notSchema,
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
      return { kind: "resolved", schema: cloneSchemaWithOptions(Type.Partial(inner.schema), opts.options) };
    }
    case "Required": {
      const first = args[0];
      if (!first) return { kind: "skipped", reason: "dynamic-expression" };
      const inner = await evaluateSchemaExpression(first, resolveIdentifier, seen);
      if (inner.kind !== "resolved") return inner;
      const opts = await parseSchemaOptionsArg(args[1], resolveIdentifier, seen);
      if (!opts.ok) return { kind: "skipped", reason: "dynamic-expression" };
      return { kind: "resolved", schema: cloneSchemaWithOptions(Type.Required(inner.schema), opts.options) };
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
      return { kind: "resolved", schema: cloneSchemaWithOptions(Type.Pick(inner.schema, keys), opts.options) };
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
      return { kind: "resolved", schema: cloneSchemaWithOptions(Type.Omit(inner.schema, keys), opts.options) };
    }
    case "Enum": {
      const first = args[0];
      if (!first) return { kind: "skipped", reason: "dynamic-expression" };
      const opts = await parseSchemaOptionsArg(args[1], resolveIdentifier, seen);
      if (!opts.ok) return { kind: "skipped", reason: "dynamic-expression" };
      const resolved = await resolveEnumOrConstLiterals(first, resolveIdentifier, seen);
      if (resolved.kind !== "resolved") return resolved;
      return {
        kind: "resolved",
        schema: Type.Union(resolved.members.map((m) => Type.Literal(m)), opts.options),
      };
    }
    case "NumericEnum": {
      const first = args[0];
      if (!first) return { kind: "skipped", reason: "dynamic-expression" };
      const opts = await parseSchemaOptionsArg(args[1], resolveIdentifier, seen);
      if (!opts.ok) return { kind: "skipped", reason: "dynamic-expression" };
      const resolved = await resolveEnumOrConstLiterals(first, resolveIdentifier, seen);
      if (resolved.kind !== "resolved") return resolved;
      return {
        kind: "resolved",
        schema: Type.Union(resolved.members.map((m) => Type.Literal(m)), {
          ...opts.options,
          [HTTP_COERCE_META_KEY]: "numeric",
        }),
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

  if (
    ts.isPropertyAccessExpression(expr)
    && ts.isPropertyAccessExpression(expr.expression)
    && expr.expression.name.text === "properties"
  ) {
    const props = await resolveStaticObjectProperties(expr.expression, resolveIdentifier, seen);
    if (props.kind !== "resolved") return props;
    const fieldName = expr.name.text;
    const propSchema = Object.hasOwn(props.properties, fieldName) ? props.properties[fieldName] : undefined;
    return isTSchemaRecord(propSchema)
      ? { kind: "resolved", schema: propSchema }
      : { kind: "skipped", reason: "dynamic-expression" };
  }

  if (
    ts.isElementAccessExpression(expr)
    && ts.isPropertyAccessExpression(expr.expression)
    && expr.expression.name.text === "properties"
    && expr.argumentExpression
  ) {
    const keyVal = await evaluateStaticJsonValue(expr.argumentExpression, resolveIdentifier, seen);
    if (!keyVal.ok || typeof keyVal.value !== "string") {
      return { kind: "skipped", reason: "dynamic-expression" };
    }
    const props = await resolveStaticObjectProperties(expr.expression, resolveIdentifier, seen);
    if (props.kind !== "resolved") return props;
    const propSchema = Object.hasOwn(props.properties, keyVal.value) ? props.properties[keyVal.value] : undefined;
    return isTSchemaRecord(propSchema)
      ? { kind: "resolved", schema: propSchema }
      : { kind: "skipped", reason: "dynamic-expression" };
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
    if (!jsonVal.ok || !isTSchemaRecord(jsonVal.value)) {
      return { kind: "skipped", reason: "dynamic-expression" };
    }
    const keys = Object.keys(jsonVal.value);
    if (keys.length === 0) {
      return { kind: "skipped", reason: "opaque" };
    }
    if (!keys.some((key) => JSON_SCHEMA_KEYWORDS.has(key))) {
      return { kind: "skipped", reason: "dynamic-expression" };
    }
    return { kind: "resolved", schema: jsonVal.value };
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
function isOpaqueRootSchema(schema: TSchema): boolean {
  const record = schema as Record<string, unknown>;
  const kind = record["~kind"];
  if (kind === "Any" || kind === "Unknown") return true;
  return Object.keys(record).length === 0;
}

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
  if (isOpaqueRootSchema(extracted.schema)) {
    return { kind: "skipped", reason: "opaque" };
  }
  return {
    kind: "resolved",
    schema: finalizeRootRouteSchema(extracted.schema),
  };
}

function registerDefsFromContainer(
  container: unknown,
  defs: Map<string, TSchema & Record<string, unknown>>,
): void {
  if (!isPlainRecord(container)) return;
  for (const [name, entry] of Object.entries(container)) {
    if (!isTSchemaRecord(entry)) continue;
    defs.set(name, entry);
    defs.set(`#/$defs/${name}`, entry);
    defs.set(`#/definitions/${name}`, entry);
    defs.set(`#/components/schemas/${name}`, entry);
    const entryId = entry["$id"];
    if (typeof entryId === "string" && entryId.length > 0) {
      defs.set(entryId, entry);
    }
  }
}

function lookupRefDefinition(
  refName: string,
  defs: ReadonlyMap<string, TSchema & Record<string, unknown>>,
): (TSchema & Record<string, unknown>) | undefined {
  const direct = defs.get(refName);
  if (direct) return direct;
  for (const prefix of REF_PREFIXES) {
    if (refName.startsWith(prefix)) {
      const shortName = refName.slice(prefix.length);
      const found = defs.get(shortName);
      if (found) return found;
    }
  }
  return undefined;
}

/**
 * Inline non-recursive `$ref` pointers against `$defs`, `definitions`, and
 * optional external `$id`/symbol schemas. Returns `undefined` if any `$ref`
 * is unresolved or participates in a recursive cycle.
 */
export function expandNonRecursiveJsonRefs(
  rootSchema: TSchema,
  externalSchemas?: ReadonlyMap<string, TSchema>,
): TSchema | undefined {
  if (!isTSchemaRecord(rootSchema)) return undefined;

  const defs = new Map<string, TSchema & Record<string, unknown>>();
  if (externalSchemas) {
    for (const [key, ext] of externalSchemas.entries()) {
      if (!isTSchemaRecord(ext)) continue;
      defs.set(key, ext);
      const extId = ext["$id"];
      if (typeof extId === "string" && extId.length > 0) {
        defs.set(extId, ext);
      }
    }
  }
  registerDefsFromContainer(rootSchema["$defs"], defs);
  registerDefsFromContainer(rootSchema["definitions"], defs);

  const initialRefs = new Set<string>(["#"]);
  const rootId = rootSchema["$id"];
  if (typeof rootId === "string" && rootId.length > 0) {
    initialRefs.add(rootId);
  }
  const initialObjects = new Set<object>([rootSchema]);

  const expandValue = (
    node: unknown,
    activeRefs: ReadonlySet<string>,
    activeObjects: ReadonlySet<object>,
    isRoot: boolean,
  ): { readonly ok: true; readonly value: unknown } | { readonly ok: false } => {
    if (isUnknownArray(node)) {
      const arr: unknown[] = [];
      for (const item of node) {
        const expandedItem = expandValue(item, activeRefs, activeObjects, false);
        if (!expandedItem.ok) return { ok: false };
        arr.push(expandedItem.value);
      }
      return { ok: true, value: arr };
    }
    if (!isPlainRecord(node)) {
      return { ok: true, value: node };
    }

    const refRaw = node["$ref"];
    if (typeof refRaw === "string") {
      if (refRaw === "#" || activeRefs.has(refRaw)) {
        return { ok: false };
      }
      const target = lookupRefDefinition(refRaw, defs);
      if (!target) {
        return { ok: false };
      }
      const targetId = typeof target["$id"] === "string" && target["$id"].length > 0
        ? target["$id"]
        : refRaw;
      if (activeRefs.has(targetId) || activeObjects.has(target)) {
        return { ok: false };
      }
      const nextRefs = new Set<string>(activeRefs);
      nextRefs.add(refRaw);
      nextRefs.add(targetId);
      const nextObjects = new Set<object>(activeObjects);
      nextObjects.add(target);

      const localDefsAdded = target["$defs"] !== undefined || target["definitions"] !== undefined;
      if (localDefsAdded) {
        registerDefsFromContainer(target["$defs"], defs);
        registerDefsFromContainer(target["definitions"], defs);
      }

      const expandedTarget = expandValue(target, nextRefs, nextObjects, false);
      if (!expandedTarget.ok || !isPlainRecord(expandedTarget.value)) {
        return { ok: false };
      }

      const merged: Record<string, unknown> = { ...expandedTarget.value };
      copySchemaSymbols(expandedTarget.value, merged);
      delete merged["$id"];
      delete merged["$defs"];
      delete merged["definitions"];
      for (const [k, v] of Object.entries(node)) {
        if (k === "$ref" || k === "$defs" || k === "definitions" || k === "~kind") continue;
        merged[k] = v;
      }
      copySchemaSymbols(node, merged);
      if (Type.IsOptional(node) && isTSchemaRecord(merged)) {
        return { ok: true, value: Type.Optional(merged) };
      }
      return { ok: true, value: merged };
    }

    const out: Record<string, unknown> = {};
    for (const [key, val] of Object.entries(node)) {
      if ((isRoot || key === "$defs" || key === "definitions") && (key === "$defs" || key === "definitions")) {
        continue;
      }
      const expandedChild = expandValue(val, activeRefs, activeObjects, false);
      if (!expandedChild.ok) return { ok: false };
      out[key] = expandedChild.value;
    }
    copySchemaSymbols(node, out);
    return { ok: true, value: out };
  };

  const expanded = expandValue(rootSchema, initialRefs, initialObjects, true);
  if (!expanded.ok || !isTSchemaRecord(expanded.value)) {
    return undefined;
  }
  return expanded.value;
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
    let hasOpaqueColumn: boolean = false;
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
    if (isUnknownArray(candidate)) {
      if (seen.has(candidate)) return false;
      seen.add(candidate);
      return candidate.some((item: unknown) => hasUnsupportedJsonSchemaKeywords(item, seen));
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
  if (hasHttpStringCoerceHint(schema)) return false;
  if (hasUnsupportedJsonSchemaKeywords(schema)) return false;
  const cleaned = stripHttpCoerceHints(schema);
  if (!isTSchemaRecord(cleaned)) return false;
  try {
    const emitted = Code({}, cleaned);
    for (const ext of emitted.External.variables) {
      if (ext instanceof RegExp) continue;
      if (typeof ext === "function") continue;
      if (ext === null || ext === undefined) continue;
      if (typeof ext === "string" || typeof ext === "number" || typeof ext === "boolean" || typeof ext === "bigint") {
        continue;
      }
      if (isUnknownArray(ext) || isPlainRecord(ext)) continue;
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

function buildExternalRefSchemaIndex(
  routeSchemas: Readonly<Record<string, Record<string, unknown>>>,
  catalogSchemas: ReadonlyMap<string, TSchema> | undefined,
): Map<string, TSchema> {
  const index = new Map<string, TSchema>();
  if (catalogSchemas) {
    for (const [symbol, schema] of catalogSchemas.entries()) {
      index.set(symbol, schema);
    }
  }
  for (const [graphKey, raw] of Object.entries(routeSchemas)) {
    if (!isTSchemaRecord(raw)) continue;
    const colon = graphKey.lastIndexOf(":");
    const symbol = colon >= 0 ? graphKey.slice(colon + 1) : graphKey;
    if (symbol.length > 0 && !index.has(symbol)) {
      index.set(symbol, raw);
    }
    const schemaId = raw["$id"];
    if (typeof schemaId === "string" && schemaId.length > 0) {
      index.set(schemaId, raw);
    }
  }
  return index;
}

/**
 * Determine which pipeline requirements (if any) prevent a route from running
 * on `bun-native`'s flat `directInvokerFast` fast path.
 */
export function classifyNativeRoutePipelineReasons(
  module: ModuleNode,
  controller: ControllerNode,
  route: RouteNode,
): AotPipelineReason[] {
  const reasons: AotPipelineReason[] = [];
  if (controller.scope !== "application") {
    reasons.push("request-scoped-controller");
  }
  if (
    module.providers.some((p) => p.scope === "request")
    || module.controllers.some((c) => c.scope === "request")
  ) {
    reasons.push("request-scoped-module");
  }
  if (route.command !== undefined) {
    reasons.push("command-bound");
  }
  if ((module.aspects?.length ?? 0) > 0) {
    reasons.push("module-aspects");
  }
  if ((route.aspects?.length ?? 0) > 0) {
    reasons.push("route-aspects");
  }
  if (
    (route.guards?.length ?? 0) > 0
    || (route.canMatch?.length ?? 0) > 0
    || (route.canDeactivate?.length ?? 0) > 0
  ) {
    reasons.push("route-guards");
  }
  if (route.resolvers !== undefined && Object.keys(route.resolvers).length > 0) {
    reasons.push("route-resolvers");
  }
  return reasons;
}

/**
 * Collect and compile all statically resolvable route & job contract schemas
 * across `modules`, producing inline `application.ts` TypeBox `Code()` validators,
 * coercing HTTP `params`/`query` decoders, single-pass response JSON serializers,
 * and optional standalone `generated/validators.ts` source.
 */
export function collectCompiledRouteValidators(
  graph: Pick<ApplicationGraph, "routeSchemas" | "routeSchemaSkips" | "routeReturnProvenance">,
  modules: ApplicationGraph["modules"],
  options: {
    readonly generateRouteValidators?: boolean;
    readonly generateRouteDecoders?: boolean;
    readonly generateResponseSerializers?: boolean;
    readonly generateValidators?: boolean;
    readonly catalog?: DataCatalogDocument;
  } = {},
): CollectedCompiledRouteValidators {
  const enableInlineValidators = options.generateRouteValidators !== false;
  const enableInlineDecoders = enableInlineValidators && options.generateRouteDecoders !== false;
  const enableInlineSerializers = enableInlineValidators && options.generateResponseSerializers !== false;
  const enableModule = options.generateValidators === true;

  if (!enableInlineValidators && !enableModule) {
    return {
      inlineValidatorsBlock: "",
      validatorCount: 0,
      decoderCount: 0,
      serializerCount: 0,
      renderRouteValidatorsProperty: () => undefined,
      renderRouteDecodersProperty: () => undefined,
      renderRouteSerializersProperty: () => undefined,
      renderJobValidatorsProperty: () => undefined,
      isRouteBoundaryStaticallyCovered: () => false,
      classifyRouteResponseSelectorCoverage: () => "runtime",
      classifyRouteSseEventCoverage: () => "runtime",
      isPureZeroCoerceStringParams: () => false,
      isJobBoundaryStaticallyCovered: () => false,
    };
  }

  const catalogSchemas = options.catalog ? extractCatalogRouteSchemas(options.catalog) : undefined;
  const routeSchemas = graph.routeSchemas ?? {};
  const routeSchemaSkips = graph.routeSchemaSkips ?? {};
  const routeReturnProvenance = graph.routeReturnProvenance ?? {};
  const externalRefIndex = buildExternalRefSchemaIndex(routeSchemas, catalogSchemas);

  const inlineNameBySchemaKey = new Map<string, string>();
  const decoderNameBySchemaKey = new Map<string, string>();
  const serializerNameBySchemaKey = new Map<string, string>();

  const inlineEntries: TypeBoxStaticValidatorEntry[] = [];
  const moduleEntries: TypeBoxStaticValidatorEntry[] = [];
  const decoderEntries: StaticHttpDecoderEntry[] = [];
  const serializerEntries: StaticResponseSerializerEntry[] = [];
  const usedInlineNames = new Set<string>();
  const usedModuleNames = new Set<string>();

  const uniqueName = (base: string, used: Set<string>): string => {
    let candidate: string = base;
    let suffix: number = 2;
    while (used.has(candidate)) {
      candidate = `${base}${suffix}`;
      suffix += 1;
    }
    used.add(candidate);
    return candidate;
  };

  const expandedCache = new Map<string, TSchema | null>();
  const resolveExpandedSchema = (
    importPath: string | undefined,
    symbol: string,
  ): TSchema | undefined => {
    const exactKey = routeSchemaGraphKey(importPath, symbol);
    const cached = expandedCache.get(exactKey);
    if (cached !== undefined) return cached ?? undefined;

    const fromGraph = routeSchemas[exactKey] ?? routeSchemas[routeSchemaGraphKey(undefined, symbol)];
    let raw: TSchema | undefined;
    if (isTSchemaRecord(fromGraph)) {
      raw = fromGraph;
    } else if (catalogSchemas?.has(symbol)) {
      raw = catalogSchemas.get(symbol);
    }
    if (!raw) {
      expandedCache.set(exactKey, null);
      return undefined;
    }
    const expanded = expandNonRecursiveJsonRefs(raw, externalRefIndex);
    expandedCache.set(exactKey, expanded ?? null);
    return expanded;
  };

  const registerSchemaValidator = (
    importPath: string | undefined,
    symbol: string,
  ): string | undefined => {
    const key = routeSchemaGraphKey(importPath, symbol);
    const existing = inlineNameBySchemaKey.get(key);
    if (existing !== undefined) {
      return existing.length > 0 ? existing : undefined;
    }

    const schema = resolveExpandedSchema(importPath, symbol);
    if (!schema || !canCompileStaticTypeBoxSchema(schema)) {
      inlineNameBySchemaKey.set(key, "");
      return undefined;
    }

    const pascal = sanitizeIdentifierPart(symbol);
    const inlineFnName = uniqueName(`__aotValidate_${pascal}`, usedInlineNames);
    const moduleFnName = uniqueName(`validate${pascal}`, usedModuleNames);

    inlineNameBySchemaKey.set(key, inlineFnName);
    if (enableInlineValidators) {
      inlineEntries.push({ exportName: inlineFnName, schema });
    }
    if (enableModule) {
      moduleEntries.push({ exportName: moduleFnName, schema });
    }
    return inlineFnName;
  };

  const registerHttpDecoder = (
    importPath: string | undefined,
    symbol: string,
    kind: StaticHttpDecoderKind,
  ): string | undefined => {
    if (!enableInlineDecoders) return undefined;
    const key = `${kind}:${routeSchemaGraphKey(importPath, symbol)}`;
    const existing = decoderNameBySchemaKey.get(key);
    if (existing !== undefined) {
      return existing.length > 0 ? existing : undefined;
    }
    const schema = resolveExpandedSchema(importPath, symbol);
    if (!schema || !canCompileStaticHttpDecoder(schema)) {
      decoderNameBySchemaKey.set(key, "");
      return undefined;
    }
    const pascal = sanitizeIdentifierPart(symbol);
    const prefix = kind === "params"
      ? "__aotDecodeParams_"
      : kind === "query"
        ? "__aotDecodeQuery_"
        : kind === "headers"
          ? "__aotDecodeHeaders_"
          : "__aotDecodeCookie_";
    const fnName = uniqueName(`${prefix}${pascal}`, usedInlineNames);
    decoderNameBySchemaKey.set(key, fnName);
    decoderEntries.push({ exportName: fnName, kind, schema });
    return fnName;
  };

  const registerResponseSerializer = (
    importPath: string | undefined,
    symbol: string,
    trusted: boolean = false,
    returnProvenance?: RouteReturnProvenanceNode,
  ): string | undefined => {
    if (!enableInlineSerializers) return undefined;
    const schema = resolveExpandedSchema(importPath, symbol);
    if (!schema || !canCompileStaticResponseSerializer(schema)) {
      return undefined;
    }
    const trustPlan: FieldTrustPlan | undefined =
      !trusted
      && options.catalog !== undefined
      && returnProvenance !== undefined
      && returnProvenance.kind !== "sse-events"
        ? buildCatalogFieldTrustPlan(schema, returnProvenance, options.catalog)
        : undefined;
    const trustSig = trustPlan && trustPlan.size > 0 ? canonicalFieldTrustSignature(trustPlan) : "";
    const modePrefix = trusted
      ? "trusted:"
      : (trustSig.length > 0 ? `auto:${trustSig}:` : "strict:");
    const key = `${modePrefix}${routeSchemaGraphKey(importPath, symbol)}`;
    const existing = serializerNameBySchemaKey.get(key);
    if (existing !== undefined) {
      return existing.length > 0 ? existing : undefined;
    }
    const pascal = sanitizeIdentifierPart(symbol);
    const prefix = trusted
      ? "__aotSerializeTrusted_"
      : (trustSig.length > 0 ? "__aotSerializeAuto_" : "__aotSerialize_");
    const fnName = uniqueName(`${prefix}${pascal}`, usedInlineNames);
    serializerNameBySchemaKey.set(key, fnName);
    serializerEntries.push({
      exportName: fnName,
      schema,
      ...(trusted ? { trusted: true } : {}),
      ...(trustPlan && trustSig.length > 0 ? { trustPlan } : {}),
    });
    return fnName;
  };

  const routeLookupKey = (controller: ControllerNode, route: RouteNode): string =>
    `${controller.file ?? ""}\0${controller.importPath ?? ""}\0${controller.className}\0${controller.path}\0${route.method}\0${route.path}\0${route.handler}`;
  const jobLookupKey = (job: JobNode): string =>
    `${job.className}\0${job.name}\0${job.serviceKey}\0${job.input ?? ""}\0${job.output ?? ""}`;

  const routeValidatorsMap = new Map<string, string>();
  const routeDecodersMap = new Map<string, string>();
  const routeSerializersMap = new Map<string, string>();
  const routeCoveredMap = new Map<string, Set<RouteContractBoundary>>();
  const routeResponseSelectorCoverageMap = new Map<string, Map<string, "static" | "opaque" | "runtime">>();
  const routeSseEventCoverageMap = new Map<string, Map<string, "static" | "opaque" | "runtime">>();
  const pureZeroCoerceParamsSet = new Set<string>();
  const jobValidatorsMap = new Map<string, string>();
  const jobCoveredMap = new Map<string, Set<JobContractBoundary>>();

  const isPureZeroCoerceParamsRoute = (controller: ControllerNode, route: RouteNode): boolean => {
    if (route.schemaKinds?.params === "opaque" || typeof route.params !== "string") return false;
    if (route.paramTransforms && Object.keys(route.paramTransforms).length > 0) return false;
    if (route.paramDefaults && Object.keys(route.paramDefaults).length > 0) return false;
    const fullPath = joinInspectionRoutePath(controller.path, route.path);
    const rawParts = fullPath.split("/").filter((part) => part.length > 0);
    const paramNames: string[] = [];
    for (const part of rawParts) {
      if (part === "*") return false;
      if (part.startsWith(":")) paramNames.push(part.slice(1));
    }
    if (paramNames.length === 0) return false;
    const importPath = controller.schemaImports?.[route.params];
    const schema = resolveExpandedSchema(importPath, route.params);
    if (!schema || !isPlainRecord(schema) || schema["type"] !== "object" || HasCodec(schema) || "~codec" in schema) {
      return false;
    }
    if (
      "allOf" in schema
      || "anyOf" in schema
      || "oneOf" in schema
      || "not" in schema
      || "$ref" in schema
      || "patternProperties" in schema
    ) {
      return false;
    }
    const addl = schema["additionalProperties"];
    if (addl !== undefined && typeof addl !== "boolean") return false;
    const props = schema["properties"];
    if (!isPlainRecord(props)) return false;
    let count = 0;
    for (const [key, prop] of Object.entries(props)) {
      if (!Object.prototype.hasOwnProperty.call(props, key)) continue;
      if (!isPlainRecord(prop) || prop["type"] !== "string") return false;
      if ("default" in prop || HTTP_COERCE_META_KEY in prop || "~codec" in prop) return false;
      count += 1;
    }
    if (count === 0) return false;
    return paramNames.every((paramName) => Object.prototype.hasOwnProperty.call(props, paramName));
  };

  for (const mod of modules) {
    for (const controller of mod.controllers) {
      for (const route of controller.routes) {
        const rKey = routeLookupKey(controller, route);
        const pKey = routeReturnProvenanceKey(controller, route);
        const returnProvenance = routeReturnProvenance[pKey];
        const isStreamingRoute = route.sse !== undefined || route.ndjson !== undefined;
        const unaryProvenance =
          !isStreamingRoute && returnProvenance?.kind !== "sse-events" ? returnProvenance : undefined;
        const singleStreamProvenance =
          isStreamingRoute && returnProvenance?.kind !== "sse-events" ? returnProvenance : undefined;
        const responseEntries = normalizedResponsePairs(route.responses);
        const hasResponseMap = responseEntries.length > 0;
        const isTrustedResponse: boolean = route.contract?.response === "trusted-json";
        const validatorProps: string[] = [];
        const decoderProps: string[] = [];
        const serializerProps: string[] = [];
        const covered = new Set<RouteContractBoundary>();

        for (const field of ["body", "params", "query", "headers", "cookie", "response"] as const) {
          if (field === "response" && hasResponseMap) continue;
          if (field === "body" && route.parse === "none") {
            covered.add("body");
            continue;
          }
          if (route.schemaKinds?.[field] === "opaque") {
            covered.add(field);
            continue;
          }
          const symbol = route[field];
          if (!symbol) continue;
          const importPath = controller.schemaImports?.[symbol];

          let fieldCovered: boolean = false;
          if (field === "params" || field === "query" || field === "headers" || field === "cookie") {
            const decName = registerHttpDecoder(importPath, symbol, field);
            if (decName) {
              decoderProps.push(`${field}: ${decName}`);
              fieldCovered = true;
            }
          }
          if (field === "response" && route.nativeResponse !== true) {
            const serName = registerResponseSerializer(
              importPath,
              symbol,
              isTrustedResponse,
              unaryProvenance,
            );
            if (serName) {
              serializerProps.push(`response: ${serName}`);
              fieldCovered = true;
            }
          }
          const valName = registerSchemaValidator(importPath, symbol);
          if (valName && enableInlineValidators) {
            validatorProps.push(`${field}: ${valName}`);
            fieldCovered = true;
          }
          if (fieldCovered) {
            covered.add(field);
          }
        }

        if (hasResponseMap) {
          const responseValProps: string[] = [];
          const responseSerProps: string[] = [];
          const selectorCoverage = new Map<string, "static" | "opaque" | "runtime">();
          let allResponsesCovered: boolean = true;
          for (const [selector, symbol] of responseEntries) {
            const importPath = controller.schemaImports?.[symbol];
            const skipKey = routeSchemaGraphKey(importPath, symbol);
            const skipReason = parseSkipReason(routeSchemaSkips[skipKey] ?? routeSchemaSkips[routeSchemaGraphKey(undefined, symbol)]);
            if (skipReason === "opaque") {
              selectorCoverage.set(selector, "opaque");
              continue;
            }
            const valName = registerSchemaValidator(importPath, symbol);
            if (valName && enableInlineValidators) {
              responseValProps.push(`${JSON.stringify(selector)}: ${valName}`);
            }
            const is2xxSelector = /^2(?:\d{2}|XX)$/u.test(selector);
            const serName = route.nativeResponse === true
              ? undefined
              : registerResponseSerializer(
                  importPath,
                  symbol,
                  isTrustedResponse,
                  is2xxSelector ? unaryProvenance : undefined,
                );
            if (serName) {
              responseSerProps.push(`${JSON.stringify(selector)}: ${serName}`);
            }
            if ((valName !== undefined && enableInlineValidators) || serName !== undefined) {
              selectorCoverage.set(selector, "static");
            } else {
              selectorCoverage.set(selector, "runtime");
              allResponsesCovered = false;
            }
          }
          routeResponseSelectorCoverageMap.set(rKey, selectorCoverage);
          if (responseValProps.length > 0) {
            validatorProps.push(`responses: { ${responseValProps.join(", ")} }`);
          }
          if (responseSerProps.length > 0) {
            serializerProps.push(`responses: { ${responseSerProps.join(", ")} }`);
          }
          if (allResponsesCovered) {
            covered.add("response");
          }
        }

        if (route.ndjson) {
          if (route.schemaKinds?.ndjson === "opaque") {
            covered.add("ndjson");
          } else {
            const importPath = controller.schemaImports?.[route.ndjson];
            const valName = registerSchemaValidator(importPath, route.ndjson);
            const serName = registerResponseSerializer(
              importPath,
              route.ndjson,
              isTrustedResponse,
              singleStreamProvenance,
            );
            if (valName && enableInlineValidators) {
              validatorProps.push(`ndjson: ${valName}`);
            }
            if (serName) {
              serializerProps.push(`ndjson: ${serName}`);
            }
            if ((valName !== undefined && enableInlineValidators) || serName !== undefined) {
              covered.add("ndjson");
            }
          }
        }

        if (typeof route.sse === "string") {
          if (route.schemaKinds?.sse === "opaque") {
            covered.add("sse");
          } else {
            const importPath = controller.schemaImports?.[route.sse];
            const valName = registerSchemaValidator(importPath, route.sse);
            const serName = registerResponseSerializer(
              importPath,
              route.sse,
              isTrustedResponse,
              singleStreamProvenance,
            );
            if (valName && enableInlineValidators) {
              validatorProps.push(`sse: ${valName}`);
            }
            if (serName) {
              serializerProps.push(`sse: ${serName}`);
            }
            if ((valName !== undefined && enableInlineValidators) || serName !== undefined) {
              covered.add("sse");
            }
          }
        } else if (route.sse) {
          const sseValProps: string[] = [];
          const sseSerProps: string[] = [];
          const eventCoverage = new Map<string, "static" | "opaque" | "runtime">();
          let allSseCovered = true;
          for (const [eventName, symbol] of Object.entries(route.sse).sort(([a], [b]) => a.localeCompare(b))) {
            const importPath = controller.schemaImports?.[symbol];
            const skipKey = routeSchemaGraphKey(importPath, symbol);
            const skipReason = parseSkipReason(routeSchemaSkips[skipKey] ?? routeSchemaSkips[routeSchemaGraphKey(undefined, symbol)]);
            if (skipReason === "opaque") {
              eventCoverage.set(eventName, "opaque");
              continue;
            }
            const eventProvenance =
              returnProvenance?.kind === "sse-events"
                ? returnProvenance.events[eventName]
                : undefined;
            const valName = registerSchemaValidator(importPath, symbol);
            const serName = registerResponseSerializer(
              importPath,
              symbol,
              isTrustedResponse,
              eventProvenance,
            );
            if (valName && enableInlineValidators) {
              sseValProps.push(`${JSON.stringify(eventName)}: ${valName}`);
            }
            if (serName) {
              sseSerProps.push(`${JSON.stringify(eventName)}: ${serName}`);
            }
            if ((valName !== undefined && enableInlineValidators) || serName !== undefined) {
              eventCoverage.set(eventName, "static");
            } else {
              eventCoverage.set(eventName, "runtime");
              allSseCovered = false;
            }
          }
          routeSseEventCoverageMap.set(rKey, eventCoverage);
          if (sseValProps.length > 0) {
            validatorProps.push(`sse: { ${sseValProps.join(", ")} }`);
          }
          if (sseSerProps.length > 0) {
            serializerProps.push(`sse: { ${sseSerProps.join(", ")} }`);
          }
          if (allSseCovered) {
            covered.add("sse");
          }
        }

        if (validatorProps.length > 0 && enableInlineValidators) {
          routeValidatorsMap.set(rKey, `validators: { ${validatorProps.join(", ")} }`);
        }
        if (decoderProps.length > 0) {
          routeDecodersMap.set(rKey, `decoders: { ${decoderProps.join(", ")} }`);
        }
        if (serializerProps.length > 0) {
          routeSerializersMap.set(rKey, `serializers: { ${serializerProps.join(", ")} }`);
        }
        if (isPureZeroCoerceParamsRoute(controller, route)) {
          pureZeroCoerceParamsSet.add(rKey);
        }
        routeCoveredMap.set(rKey, covered);
      }
    }

    for (const job of mod.jobs ?? []) {
      const jKey = jobLookupKey(job);
      const jobValProps: string[] = [];
      const covered = new Set<JobContractBoundary>();
      for (const boundary of ["input", "output"] as const) {
        if (job.schemaKinds?.[boundary] === "opaque") {
          covered.add(boundary);
          continue;
        }
        const symbol = job[boundary];
        if (!symbol) continue;
        const importPath = job.schemaImports?.[symbol];
        const fnName = registerSchemaValidator(importPath, symbol);
        if (fnName && enableInlineValidators) {
          jobValProps.push(`${boundary}: ${fnName}`);
          covered.add(boundary);
        }
      }
      if (jobValProps.length > 0 && enableInlineValidators) {
        jobValidatorsMap.set(jKey, `validators: { ${jobValProps.join(", ")} }`);
      }
      jobCoveredMap.set(jKey, covered);
    }
  }

  const inlineBlocks: string[] = [];
  if (enableInlineValidators && inlineEntries.length > 0) {
    inlineBlocks.push(renderInlineTypeBoxValidatorsBlock(inlineEntries));
  }
  if (enableInlineDecoders && decoderEntries.length > 0) {
    inlineBlocks.push(renderInlineHttpDecodersBlock(decoderEntries));
  }
  if (enableInlineSerializers && serializerEntries.length > 0) {
    inlineBlocks.push(renderInlineResponseSerializersBlock(serializerEntries));
  }
  const inlineValidatorsBlock = inlineBlocks.join("\n\n");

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
    decoderCount: decoderEntries.length,
    serializerCount: serializerEntries.length,
    renderRouteValidatorsProperty: (controller, route) => routeValidatorsMap.get(routeLookupKey(controller, route)),
    renderRouteDecodersProperty: (controller, route) => routeDecodersMap.get(routeLookupKey(controller, route)),
    renderRouteSerializersProperty: (controller, route) => routeSerializersMap.get(routeLookupKey(controller, route)),
    renderJobValidatorsProperty: (job) => jobValidatorsMap.get(jobLookupKey(job)),
    isRouteBoundaryStaticallyCovered: (controller, route, field) =>
      routeCoveredMap.get(routeLookupKey(controller, route))?.has(field) === true,
    classifyRouteResponseSelectorCoverage: (controller, route, selector, _symbol) =>
      routeResponseSelectorCoverageMap.get(routeLookupKey(controller, route))?.get(selector) ?? "runtime",
    classifyRouteSseEventCoverage: (controller, route, eventName, _symbol) =>
      routeSseEventCoverageMap.get(routeLookupKey(controller, route))?.get(eventName) ?? "runtime",
    isPureZeroCoerceStringParams: (controller, route) =>
      pureZeroCoerceParamsSet.has(routeLookupKey(controller, route)),
    isJobBoundaryStaticallyCovered: (job, field) =>
      jobCoveredMap.get(jobLookupKey(job))?.has(field) === true,
  };
}

function parseSkipReason(raw: string | undefined): StaticRouteSchemaSkipReason | undefined {
  if (
    raw === "opaque"
    || raw === "codec-or-transform"
    || raw === "dynamic-expression"
    || raw === "unresolved-reference"
    || raw === "unsupported-json-schema"
  ) {
    return raw;
  }
  return undefined;
}

function joinInspectionRoutePath(prefix: string, sub: string): string {
  const left = prefix.endsWith("/") ? prefix.slice(0, -1) : prefix;
  const right = sub === "/" ? "" : (sub.startsWith("/") ? sub : `/${sub}`);
  const joined = `${left}${right}`;
  return joined.length > 0 ? joined : "/";
}

/**
 * Compute per-route and per-job static AOT coverage, `directInvokerFast` vs
 * `pipeline` reasons, and schema fallback reasons across an `ApplicationGraph`.
 */
export function inspectAotCoverage(
  graph: Pick<ApplicationGraph, "modules" | "routeSchemas" | "routeSchemaSkips" | "routeReturnProvenance">,
  options: { readonly catalog?: DataCatalogDocument } = {},
): AotCoverageReport {
  const catalogSchemas = options.catalog ? extractCatalogRouteSchemas(options.catalog) : undefined;
  const routeSchemas = graph.routeSchemas ?? {};
  const routeSchemaSkips = graph.routeSchemaSkips ?? {};
  const routeReturnProvenance = graph.routeReturnProvenance ?? {};
  const externalRefIndex = buildExternalRefSchemaIndex(routeSchemas, catalogSchemas);

  const lookupExpandedForInspection = (
    importPath: string | undefined,
    symbol: string,
  ): TSchema | undefined => {
    const exactKey = routeSchemaGraphKey(importPath, symbol);
    const fromGraph = routeSchemas[exactKey] ?? routeSchemas[routeSchemaGraphKey(undefined, symbol)];
    const raw = isTSchemaRecord(fromGraph) ? fromGraph : catalogSchemas?.get(symbol);
    return raw ? expandNonRecursiveJsonRefs(raw, externalRefIndex) : undefined;
  };

  const classifySymbol = (
    importPath: string | undefined,
    symbol: string,
    mode: "validator" | "http-decoder" | "response-serializer",
  ): { readonly ok: true } | { readonly ok: false; readonly reason: StaticRouteSchemaSkipReason } => {
    const exactKey = routeSchemaGraphKey(importPath, symbol);
    const skip = parseSkipReason(routeSchemaSkips[exactKey] ?? routeSchemaSkips[routeSchemaGraphKey(undefined, symbol)]);
    const fromGraph = routeSchemas[exactKey] ?? routeSchemas[routeSchemaGraphKey(undefined, symbol)];
    let raw: TSchema | undefined;
    if (isTSchemaRecord(fromGraph)) {
      raw = fromGraph;
    } else if (catalogSchemas?.has(symbol)) {
      raw = catalogSchemas.get(symbol);
    }
    if (!raw) {
      return { ok: false, reason: skip ?? "unresolved-reference" };
    }
    const expanded = expandNonRecursiveJsonRefs(raw, externalRefIndex);
    if (!expanded) {
      return { ok: false, reason: "unsupported-json-schema" };
    }
    if (mode === "http-decoder") {
      if (canCompileStaticHttpDecoder(expanded)) return { ok: true };
      if (canCompileStaticTypeBoxSchema(expanded)) return { ok: true };
      return {
        ok: false,
        reason: hasHttpStringCoerceHint(expanded) ? "codec-or-transform" : "unsupported-json-schema",
      };
    }
    if (mode === "response-serializer") {
      return canCompileStaticResponseSerializer(expanded)
        ? { ok: true }
        : { ok: false, reason: "unsupported-json-schema" };
    }
    if (canCompileStaticTypeBoxSchema(expanded)) {
      return { ok: true };
    }
    return {
      ok: false,
      reason: hasHttpStringCoerceHint(expanded) ? "codec-or-transform" : "unsupported-json-schema",
    };
  };

  const routes: AotRouteCoverageEntry[] = [];
  const jobs: AotJobCoverageEntry[] = [];

  for (const mod of graph.modules) {
    for (const controller of mod.controllers) {
      for (const route of controller.routes) {
        const pipelineReasons = classifyNativeRoutePipelineReasons(mod, controller, route);
        const responseEntries = normalizedResponsePairs(route.responses);
        const hasResponseMap = responseEntries.length > 0;
        const isManualTrusted = route.contract?.response === "trusted-json";
        const returnProvenance = routeReturnProvenance[routeReturnProvenanceKey(controller, route)];
        const isStreamingRoute = route.sse !== undefined || route.ndjson !== undefined;
        const unaryProvenance =
          !isStreamingRoute && returnProvenance?.kind !== "sse-events" ? returnProvenance : undefined;
        const singleStreamProvenance =
          isStreamingRoute && returnProvenance?.kind !== "sse-events" ? returnProvenance : undefined;

        const staticValidators: string[] = [];
        const staticDecoders: StaticHttpDecoderKind[] = [];
        const staticSerializers: string[] = [];
        const autoPromotedPathSet = new Set<string>();
        const sseEventTrustModes: Record<string, ResponseSerializerTrustMode> = {};
        const fallbacks: AotFallbackEntry[] = [];

        const collectAutoPromotedPaths = (
          importPath: string | undefined,
          symbol: string,
          provNode: RouteReturnProvenanceNode | undefined,
          pathPrefix = "",
        ): number => {
          if (isManualTrusted || !options.catalog || !provNode || provNode.kind === "sse-events") return 0;
          const expanded = lookupExpandedForInspection(importPath, symbol);
          if (!expanded || !canCompileStaticResponseSerializer(expanded)) return 0;
          const plan = buildCatalogFieldTrustPlan(expanded, provNode, options.catalog);
          for (const p of plan.keys()) {
            if (pathPrefix.length > 0) {
              autoPromotedPathSet.add(p === "" ? pathPrefix : `${pathPrefix}${p}`);
            } else {
              autoPromotedPathSet.add(p === "" ? "/" : p);
            }
          }
          return plan.size;
        };

        for (const field of ["body", "params", "query", "headers", "cookie", "response"] as const) {
          if (field === "response" && hasResponseMap) continue;
          if (field === "body" && route.parse === "none") continue;
          if (route.schemaKinds?.[field] === "opaque") continue;
          const symbol = route[field];
          if (!symbol) continue;
          const importPath = controller.schemaImports?.[symbol];

          if (field === "params" || field === "query" || field === "headers" || field === "cookie") {
            const decCheck = classifySymbol(
              importPath,
              symbol,
              "http-decoder",
            );
            const raw = routeSchemas[routeSchemaGraphKey(importPath, symbol)] ?? catalogSchemas?.get(symbol);
            const expanded = isTSchemaRecord(raw) ? expandNonRecursiveJsonRefs(raw, externalRefIndex) : undefined;
            if (expanded && canCompileStaticHttpDecoder(expanded)) {
              staticDecoders.push(field);
            }
            const valCheck = classifySymbol(importPath, symbol, "validator");
            if (valCheck.ok) {
              staticValidators.push(field);
            }
            if (!decCheck.ok && !valCheck.ok) {
              fallbacks.push({ boundary: field, symbol, reason: decCheck.reason });
            }
            continue;
          }

          if (field === "response") {
            const valCheck = classifySymbol(importPath, symbol, "validator");
            if (valCheck.ok) staticValidators.push("response");
            const serCheck = route.nativeResponse === true
              ? { ok: false as const, reason: "unsupported-json-schema" as const }
              : classifySymbol(importPath, symbol, "response-serializer");
            if (serCheck.ok) {
              staticSerializers.push("response");
              collectAutoPromotedPaths(importPath, symbol, unaryProvenance);
            }
            if (!valCheck.ok && !serCheck.ok) {
              fallbacks.push({ boundary: "response", symbol, reason: valCheck.reason });
            }
            continue;
          }

          const valCheck = classifySymbol(importPath, symbol, "validator");
          if (valCheck.ok) {
            staticValidators.push(field);
          } else {
            fallbacks.push({ boundary: field, symbol, reason: valCheck.reason });
          }
        }

        if (hasResponseMap) {
          for (const [selector, symbol] of responseEntries) {
            const importPath = controller.schemaImports?.[symbol];
            const exactKey = routeSchemaGraphKey(importPath, symbol);
            const skipReason = parseSkipReason(routeSchemaSkips[exactKey]);
            if (skipReason === "opaque") continue;
            const valCheck = classifySymbol(importPath, symbol, "validator");
            if (valCheck.ok) staticValidators.push(`responses.${selector}`);
            const serCheck = route.nativeResponse === true
              ? { ok: false as const, reason: "unsupported-json-schema" as const }
              : classifySymbol(importPath, symbol, "response-serializer");
            if (serCheck.ok) {
              staticSerializers.push(`responses.${selector}`);
              if (/^2(?:\d{2}|XX)$/u.test(selector)) {
                collectAutoPromotedPaths(importPath, symbol, unaryProvenance);
              }
            }
            if (!valCheck.ok && !serCheck.ok) {
              // If the symbol was not recorded in routeSchemas and has no skipReason (because analyze skipped isOpaqueSchema), treat as opaque
              const hasRecorded = routeSchemas[exactKey] !== undefined || skipReason !== undefined || catalogSchemas?.has(symbol) === true;
              if (hasRecorded) {
                fallbacks.push({
                  boundary: `responses.${selector}`,
                  symbol,
                  reason: valCheck.reason,
                });
              }
            }
          }
        }

        if (route.ndjson && route.schemaKinds?.ndjson !== "opaque") {
          const importPath = controller.schemaImports?.[route.ndjson];
          const valCheck = classifySymbol(importPath, route.ndjson, "validator");
          if (valCheck.ok) staticValidators.push("ndjson");
          const serCheck = classifySymbol(importPath, route.ndjson, "response-serializer");
          if (serCheck.ok) {
            staticSerializers.push("ndjson");
            collectAutoPromotedPaths(importPath, route.ndjson, singleStreamProvenance);
          }
          if (!valCheck.ok && !serCheck.ok) {
            fallbacks.push({ boundary: "ndjson", symbol: route.ndjson, reason: valCheck.reason });
          }
        }
        if (typeof route.sse === "string" && route.schemaKinds?.sse !== "opaque") {
          const importPath = controller.schemaImports?.[route.sse];
          const valCheck = classifySymbol(importPath, route.sse, "validator");
          if (valCheck.ok) staticValidators.push("sse");
          const serCheck = classifySymbol(importPath, route.sse, "response-serializer");
          if (serCheck.ok) {
            staticSerializers.push("sse");
            collectAutoPromotedPaths(importPath, route.sse, singleStreamProvenance);
          }
          if (!valCheck.ok && !serCheck.ok) {
            fallbacks.push({ boundary: "sse", symbol: route.sse, reason: valCheck.reason });
          }
        } else if (route.sse && typeof route.sse === "object") {
          for (const [eventName, symbol] of Object.entries(route.sse).sort(([a], [b]) => a.localeCompare(b))) {
            const importPath = controller.schemaImports?.[symbol];
            const exactKey = routeSchemaGraphKey(importPath, symbol);
            const skipReason = parseSkipReason(routeSchemaSkips[exactKey]);
            if (skipReason === "opaque") continue;
            const valCheck = classifySymbol(importPath, symbol, "validator");
            if (valCheck.ok) staticValidators.push(`sse.${eventName}`);
            const serCheck = classifySymbol(importPath, symbol, "response-serializer");
            if (serCheck.ok) {
              staticSerializers.push(`sse.${eventName}`);
              const eventProv =
                returnProvenance?.kind === "sse-events"
                  ? returnProvenance.events[eventName]
                  : undefined;
              const promotedCount = collectAutoPromotedPaths(
                importPath,
                symbol,
                eventProv,
                `/sse.${eventName}`,
              );
              sseEventTrustModes[eventName] = isManualTrusted
                ? "manual-trusted"
                : promotedCount > 0
                  ? "catalog-auto-trusted"
                  : "strict";
            }
            if (!valCheck.ok && !serCheck.ok) {
              fallbacks.push({ boundary: `sse.${eventName}`, symbol, reason: valCheck.reason });
            }
          }
        }

        const autoPromotedPaths = [...autoPromotedPathSet].sort();
        const serializerTrustMode: ResponseSerializerTrustMode | undefined =
          staticSerializers.length === 0
            ? undefined
            : isManualTrusted
              ? "manual-trusted"
              : autoPromotedPaths.length > 0
                ? "catalog-auto-trusted"
                : "strict";

        routes.push({
          module: mod.name,
          controller: controller.className,
          method: route.method,
          path: joinInspectionRoutePath(controller.path, route.path),
          handler: route.handler,
          executionMode: pipelineReasons.length === 0 ? "direct" : "pipeline",
          pipelineReasons,
          staticValidators,
          staticDecoders,
          staticSerializers,
          ...(serializerTrustMode !== undefined ? { serializerTrustMode } : {}),
          ...(Object.keys(sseEventTrustModes).length > 0 ? { sseEventTrustModes } : {}),
          ...(autoPromotedPaths.length > 0 ? { autoPromotedPaths } : {}),
          fallbacks,
        });
      }
    }

    for (const job of mod.jobs ?? []) {
      const staticValidators: JobContractBoundary[] = [];
      const fallbacks: AotFallbackEntry[] = [];
      for (const boundary of ["input", "output"] as const) {
        if (job.schemaKinds?.[boundary] === "opaque") continue;
        const symbol = job[boundary];
        if (!symbol) continue;
        const importPath = job.schemaImports?.[symbol];
        const check = classifySymbol(importPath, symbol, "validator");
        if (check.ok) {
          staticValidators.push(boundary);
        } else {
          fallbacks.push({ boundary, symbol, reason: check.reason });
        }
      }
      jobs.push({
        module: mod.name,
        job: job.name,
        className: job.className,
        staticValidators,
        fallbacks,
      });
    }
  }

  const directFastRoutes = routes.filter((r) => r.executionMode === "direct").length;
  const fallbackRoutes = routes.filter((r) => r.fallbacks.length > 0).length;
  const autoPromotedRoutes = routes.filter((r) => r.serializerTrustMode === "catalog-auto-trusted").length;
  const manualTrustedRoutes = routes.filter((r) => r.serializerTrustMode === "manual-trusted").length;
  const fallbackJobs = jobs.filter((j) => j.fallbacks.length > 0).length;

  return {
    routes,
    jobs,
    summary: {
      totalRoutes: routes.length,
      directFastRoutes,
      pipelineRoutes: routes.length - directFastRoutes,
      fullyStaticRoutes: routes.length - fallbackRoutes,
      fallbackRoutes,
      autoPromotedRoutes,
      manualTrustedRoutes,
      totalJobs: jobs.length,
      fullyStaticJobs: jobs.length - fallbackJobs,
      fallbackJobs,
    },
  };
}

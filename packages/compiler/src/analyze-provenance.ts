import * as ts from "@supacloud/db/typescript";
import type {
  ModuleNode,
  ProvenanceFieldDescriptor,
  ProvenanceNestedProperty,
  ProvenanceScalarDomain,
  RouteReturnProvenanceNode,
} from "./types";
import { routeReturnProvenanceKey } from "./route-schema-aot";
import { type AnalysisContext, propertyName } from "./analyze-helpers";

export type RouteStreamProvenanceMode =
  | "unary"
  | "ndjson"
  | "sse-single"
  | "sse-map";

const NON_PLAIN_RETURN_OBJECT_SYMBOLS = new Set<string>([
  "Date",
  "RegExp",
  "Map",
  "WeakMap",
  "Set",
  "WeakSet",
  "Promise",
  "Response",
  "Request",
  "Headers",
  "ReadableStream",
  "WritableStream",
  "TransformStream",
  "ArrayBuffer",
  "SharedArrayBuffer",
  "DataView",
  "Uint8Array",
  "Int8Array",
  "Uint8ClampedArray",
  "Int16Array",
  "Uint16Array",
  "Int32Array",
  "Uint32Array",
  "Float32Array",
  "Float64Array",
  "BigInt64Array",
  "BigUint64Array",
  "Error",
  "URL",
  "URLSearchParams",
  "Blob",
  "File",
  "FormData",
]);

const STREAM_WRAPPER_SYMBOLS = new Set<string>([
  "AsyncGenerator",
  "AsyncIterable",
  "AsyncIterableIterator",
  "ReadableStream",
  "Generator",
  "Iterable",
  "IterableIterator",
]);

const ITERATOR_RESULT_SYMBOLS = new Set<string>([
  "AsyncIterator",
  "AsyncGenerator",
  "AsyncIterableIterator",
  "Iterator",
  "Generator",
  "IterableIterator",
]);

const CATALOG_ROW_UTILITY_ALIASES = new Set<string>([
  "Pick",
  "Omit",
  "Readonly",
  "Required",
  "Partial",
]);

const ZENSTACK_MODEL_RESULT_ALIASES = new Set<string>([
  "ModelResult",
  "$ModelResult",
  "SimplifiedPlainResult",
  "$Result",
  "DefaultModelResult",
]);

function isTypeReference(type: ts.Type): type is ts.TypeReference {
  return type.isTypeReference();
}

async function typeArgumentsOf(type: ts.Type, ctx: AnalysisContext): Promise<readonly ts.Type[]> {
  const argumentsFromChecker = isTypeReference(type)
    ? await ctx.checker.getTypeArguments(type)
    : [];
  if (argumentsFromChecker.length > 0) return argumentsFromChecker;
  return await type.getAliasTypeArguments();
}

function stringLiteralTypeValue(type: ts.Type): string | undefined {
  return (type.flags & ts.TypeFlags.StringLiteral) !== 0
    ? (type as ts.StringLiteralType).value
    : undefined;
}

async function effectTypeArgumentsOf(
  type: ts.Type | undefined,
  ctx: AnalysisContext,
): Promise<readonly [ts.Type, ts.Type, ts.Type] | undefined> {
  if (!type) return undefined;
  const reference = isTypeReference(type) ? type : undefined;
  const target = (await reference?.getTarget()) ?? type;
  const symbol = (await target.getAliasSymbol()) ?? (await target.getSymbol());
  const text = await ctx.checker.typeToString(type, undefined, ts.TypeFormatFlags.NoTruncation);
  if (symbol?.name !== "Effect" && !/^(?:Effect\.)?Effect</.test(text)) return undefined;
  const args = await typeArgumentsOf(type, ctx);
  return args.length >= 3 ? [args[0]!, args[1]!, args[2]!] : undefined;
}

export function collectModuleRouteReturnProvenance(
  module: ModuleNode,
  allProvenance: ReadonlyMap<string, RouteReturnProvenanceNode>,
): Record<string, RouteReturnProvenanceNode> {
  const owned: Record<string, RouteReturnProvenanceNode> = {};
  for (const controller of module.controllers) {
    for (const route of controller.routes) {
      const key = routeReturnProvenanceKey(controller, route);
      const entry = allProvenance.get(key);
      if (entry !== undefined) {
        owned[key] = entry;
      }
    }
  }
  return owned;
}

async function isNamedSymbolType(type: ts.Type, expectedName: string): Promise<boolean> {
  const aliasSym = await type.getAliasSymbol();
  if (aliasSym?.name === expectedName) return true;
  const sym = await type.getSymbol();
  if (sym?.name === expectedName) return true;
  if (isTypeReference(type)) {
    const target = await type.getTarget();
    const targetSym = (await target.getAliasSymbol()) ?? (await target.getSymbol());
    if (targetSym?.name === expectedName) return true;
  }
  return false;
}

async function unwrapIteratorReturnChunk(
  iteratorType: ts.Type,
  location: ts.Node,
  ctx: AnalysisContext,
): Promise<ts.Type | undefined> {
  const aliasSym = await iteratorType.getAliasSymbol();
  if (aliasSym && ITERATOR_RESULT_SYMBOLS.has(aliasSym.name)) {
    const aliasArgs = await iteratorType.getAliasTypeArguments();
    if (aliasArgs.length > 0) return aliasArgs[0];
  }
  const sym = await iteratorType.getSymbol();
  if (sym && ITERATOR_RESULT_SYMBOLS.has(sym.name)) {
    const args = await typeArgumentsOf(iteratorType, ctx);
    if (args.length > 0) return args[0];
  }
  if (isTypeReference(iteratorType)) {
    const target = await iteratorType.getTarget();
    const targetSym = (await target.getAliasSymbol()) ?? (await target.getSymbol());
    if (targetSym && ITERATOR_RESULT_SYMBOLS.has(targetSym.name)) {
      const args = await typeArgumentsOf(iteratorType, ctx);
      if (args.length > 0) return args[0];
    }
  }
  const apparentIter = await ctx.checker.getApparentType(iteratorType);
  const nextProp = await ctx.checker.getPropertyOfType(apparentIter, "next");
  if (!nextProp) return undefined;
  const nextType = await ctx.checker.getTypeOfSymbolAtLocation(nextProp, location);
  const nextSigs = await ctx.checker.getSignaturesOfType(nextType, ts.SignatureKind.Call);
  const firstSig = nextSigs[0];
  if (!firstSig) return undefined;
  const nextReturn = await firstSig.getReturnType();
  const awaitedResult = (await ctx.checker.getAwaitedType(nextReturn)) ?? nextReturn;
  const yieldBranches = awaitedResult.isUnionType()
    ? await awaitedResult.getTypes()
    : [awaitedResult];
  for (const branch of yieldBranches) {
    const doneProp = await ctx.checker.getPropertyOfType(branch, "done");
    if (doneProp) {
      const doneType = await ctx.checker.getTypeOfSymbolAtLocation(doneProp, location);
      if ((doneType.flags & ts.TypeFlags.BooleanLiteral) !== 0) {
        const doneText = (await ctx.checker.typeToString(doneType)).trim();
        if (doneText === "true") continue;
      }
    }
    const valueProp = await ctx.checker.getPropertyOfType(branch, "value");
    if (valueProp) {
      return ctx.checker.getTypeOfSymbolAtLocation(valueProp, location);
    }
  }
  return undefined;
}

async function unwrapStreamChunkType(
  type: ts.Type,
  location: ts.Node,
  ctx: AnalysisContext,
): Promise<ts.Type | undefined> {
  if (
    (type.flags & (
      ts.TypeFlags.String
      | ts.TypeFlags.StringLiteral
      | ts.TypeFlags.TemplateLiteral
      | ts.TypeFlags.Any
      | ts.TypeFlags.Unknown
      | ts.TypeFlags.Never
    )) !== 0
  ) {
    return undefined;
  }
  const aliasSym = await type.getAliasSymbol();
  if (aliasSym && STREAM_WRAPPER_SYMBOLS.has(aliasSym.name)) {
    const aliasArgs = await type.getAliasTypeArguments();
    if (aliasArgs.length > 0) return aliasArgs[0];
  }
  const sym = await type.getSymbol();
  if (sym && STREAM_WRAPPER_SYMBOLS.has(sym.name)) {
    const args = await typeArgumentsOf(type, ctx);
    if (args.length > 0) return args[0];
  }
  if (isTypeReference(type)) {
    const target = await type.getTarget();
    const targetSym = (await target.getAliasSymbol()) ?? (await target.getSymbol());
    if (targetSym && STREAM_WRAPPER_SYMBOLS.has(targetSym.name)) {
      const args = await typeArgumentsOf(type, ctx);
      if (args.length > 0) return args[0];
    }
  }
  const arrayElem = await unwrapArrayElementType(type, ctx);
  if (arrayElem !== undefined) {
    return arrayElem;
  }
  if (sym && NON_PLAIN_RETURN_OBJECT_SYMBOLS.has(sym.name)) {
    return undefined;
  }
  const apparent = await ctx.checker.getApparentType(type);
  const props = await ctx.checker.getPropertiesOfType(apparent);
  const iterSymbol =
    props.find((p) => p.name.startsWith("__@asyncIterator@"))
    ?? props.find((p) => p.name.startsWith("__@iterator@"));
  if (iterSymbol) {
    const methodType = await ctx.checker.getTypeOfSymbolAtLocation(iterSymbol, location);
    const sigs = await ctx.checker.getSignaturesOfType(methodType, ts.SignatureKind.Call);
    const firstSig = sigs[0];
    if (firstSig) {
      const iterReturn = await firstSig.getReturnType();
      return unwrapIteratorReturnChunk(iterReturn, location, ctx);
    }
  }
  return undefined;
}

async function unwrapThenableStreamChunk(
  chunk: ts.Type,
  ctx: AnalysisContext,
): Promise<ts.Type> {
  if (chunk.isUnionType()) {
    return chunk;
  }
  const apparent = await ctx.checker.getApparentType(chunk);
  const thenProp = await ctx.checker.getPropertyOfType(apparent, "then");
  if (!thenProp) {
    return chunk;
  }
  return (await ctx.checker.getAwaitedType(chunk)) ?? chunk;
}

async function extractSingleSseChunkProvenance(
  chunkType: ts.Type,
  location: ts.Node,
  ctx: AnalysisContext,
): Promise<RouteReturnProvenanceNode | undefined> {
  if ((chunkType.flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown)) !== 0) {
    return undefined;
  }
  const rawParts = chunkType.isUnionType() ? await chunkType.getTypes() : [chunkType];
  const nonNullish = rawParts.filter(
    (p) => (p.flags & (ts.TypeFlags.Null | ts.TypeFlags.Undefined | ts.TypeFlags.Never)) === 0,
  );
  if (nonNullish.length === 0) return undefined;

  const nodes: RouteReturnProvenanceNode[] = [];
  for (const rawBranch of nonNullish) {
    const branch = await unwrapThenableStreamChunk(rawBranch, ctx);
    let payloadType = branch;
    if (await isNamedSymbolType(branch, "SseEventPacket")) {
      const apparent = await ctx.checker.getApparentType(branch);
      const dataProp = await ctx.checker.getPropertyOfType(apparent, "data");
      if (!dataProp) return undefined;
      payloadType = await ctx.checker.getTypeOfSymbolAtLocation(dataProp, location);
    }
    const node = await extractProvenanceNode(payloadType, location, ctx, 0);
    if (!node) return undefined;
    nodes.push(node);
  }
  return nodes.length === 1 ? nodes[0] : mergeProvenanceNodes(nodes);
}

async function extractStringLiteralSet(type: ts.Type): Promise<readonly string[] | undefined> {
  if ((type.flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown)) !== 0) {
    return undefined;
  }
  const single = stringLiteralTypeValue(type);
  if (single !== undefined) return [single];
  if (!type.isUnionType()) return undefined;
  const values: string[] = [];
  for (const part of await type.getTypes()) {
    if ((part.flags & ts.TypeFlags.Never) !== 0) continue;
    const lit = stringLiteralTypeValue(part);
    if (lit === undefined) return undefined;
    values.push(lit);
  }
  return values.length > 0 ? values : undefined;
}

async function extractDiscriminatedSseProvenance(
  chunkTypes: readonly ts.Type[],
  location: ts.Node,
  ctx: AnalysisContext,
): Promise<RouteReturnProvenanceNode | undefined> {
  const packetBranches: ts.Type[] = [];
  for (const chunkType of chunkTypes) {
    if ((chunkType.flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown)) !== 0) {
      return undefined;
    }
    const parts = chunkType.isUnionType() ? await chunkType.getTypes() : [chunkType];
    for (const part of parts) {
      if ((part.flags & (ts.TypeFlags.Null | ts.TypeFlags.Undefined | ts.TypeFlags.Never)) !== 0) {
        continue;
      }
      packetBranches.push(await unwrapThenableStreamChunk(part, ctx));
    }
  }
  if (packetBranches.length === 0) return undefined;

  const byEvent = new Map<string, RouteReturnProvenanceNode[]>();
  const taintedEvents = new Set<string>();

  for (const pkt of packetBranches) {
    if ((pkt.flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown)) !== 0) {
      return undefined;
    }
    const apparent = await ctx.checker.getApparentType(pkt);
    const eventProp = await ctx.checker.getPropertyOfType(apparent, "event");
    const dataProp = await ctx.checker.getPropertyOfType(apparent, "data");
    if (!eventProp || !dataProp) {
      return undefined;
    }
    const eventType = await ctx.checker.getTypeOfSymbolAtLocation(eventProp, location);
    const eventNames = await extractStringLiteralSet(eventType);
    if (!eventNames || eventNames.length === 0) {
      // A non-literal `event: string` packet could target any event at runtime; fail closed.
      return undefined;
    }
    const dataType = await ctx.checker.getTypeOfSymbolAtLocation(dataProp, location);
    const dataNode = await extractProvenanceNode(dataType, location, ctx, 0);
    for (const evName of eventNames) {
      if (taintedEvents.has(evName)) continue;
      if (!dataNode) {
        taintedEvents.add(evName);
        byEvent.delete(evName);
        continue;
      }
      const list = byEvent.get(evName) ?? [];
      list.push(dataNode);
      byEvent.set(evName, list);
    }
  }

  const events: Record<string, RouteReturnProvenanceNode> = {};
  for (const [evName, nodes] of byEvent.entries()) {
    if (taintedEvents.has(evName) || nodes.length === 0) continue;
    const merged = nodes.length === 1 ? nodes[0] : mergeProvenanceNodes(nodes);
    if (merged !== undefined) {
      events[evName] = merged;
    }
  }
  return Object.keys(events).length > 0 ? { kind: "sse-events", events } : undefined;
}

export async function extractRouteReturnProvenance(
  rawReturnType: ts.Type,
  location: ts.Node,
  streamMode: RouteStreamProvenanceMode,
  ctx: AnalysisContext,
): Promise<RouteReturnProvenanceNode | undefined> {
  let current = rawReturnType;
  for (let step = 0; step < 4; step += 1) {
    const effectArgs = await effectTypeArgumentsOf(current, ctx);
    if (effectArgs) {
      current = effectArgs[0];
      continue;
    }
    const awaited = await ctx.checker.getAwaitedType(current);
    if (awaited && awaited !== current) {
      current = awaited;
      continue;
    }
    break;
  }

  if (streamMode === "unary") {
    return extractProvenanceNode(current, location, ctx, 0);
  }

  if ((current.flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown | ts.TypeFlags.Never)) !== 0) {
    return undefined;
  }

  const rawBranches = current.isUnionType() ? await current.getTypes() : [current];
  const streamBranches: ts.Type[] = [];
  for (const part of rawBranches) {
    if ((part.flags & (ts.TypeFlags.Null | ts.TypeFlags.Undefined | ts.TypeFlags.Never)) !== 0) {
      continue;
    }
    // Pre-flight early `Response` branches (`if (deny) return Response.json(..., { status: 403 })`)
    // short-circuit before stream framing begins and never reach the chunk serializer.
    if (await isNamedSymbolType(part, "Response")) {
      continue;
    }
    streamBranches.push(part);
  }
  if (streamBranches.length === 0) return undefined;

  const unwrappedChunks: ts.Type[] = [];
  for (const branch of streamBranches) {
    const chunk = await unwrapStreamChunkType(branch, location, ctx);
    if (!chunk) return undefined;
    const awaitedChunk = await unwrapThenableStreamChunk(chunk, ctx);
    if ((awaitedChunk.flags & ts.TypeFlags.Never) !== 0) continue;
    unwrappedChunks.push(awaitedChunk);
  }
  if (unwrappedChunks.length === 0) return undefined;

  if (streamMode === "sse-map") {
    return extractDiscriminatedSseProvenance(unwrappedChunks, location, ctx);
  }

  const branchNodes: RouteReturnProvenanceNode[] = [];
  for (const chunk of unwrappedChunks) {
    const node = streamMode === "sse-single"
      ? await extractSingleSseChunkProvenance(chunk, location, ctx)
      : await extractProvenanceNode(chunk, location, ctx, 0);
    if (!node) return undefined;
    branchNodes.push(node);
  }
  return branchNodes.length === 1 ? branchNodes[0] : mergeProvenanceNodes(branchNodes);
}

function extractRowSuffixModelName(symbolName: string | undefined): string | undefined {
  if (!symbolName) return undefined;
  if (symbolName.length > 3 && symbolName.endsWith("Row")) {
    const candidate = symbolName.slice(0, -3);
    return /^[A-Za-z_][A-Za-z0-9_]*$/u.test(candidate) ? candidate : undefined;
  }
  if (symbolName.length > 10 && symbolName.endsWith("GetPayload")) {
    const candidate = symbolName.slice(0, -10);
    return /^[A-Za-z_][A-Za-z0-9_]*$/u.test(candidate) ? candidate : undefined;
  }
  return undefined;
}

interface DetectedCatalogRowIdentity {
  readonly modelName?: string;
  readonly dbSchema?: string;
  readonly dbTable?: string;
  readonly keyDomain: "field" | "column";
}

function sameCatalogRowIdentity(a: DetectedCatalogRowIdentity, b: DetectedCatalogRowIdentity): boolean {
  return (
    a.keyDomain === b.keyDomain
    && a.modelName === b.modelName
    && a.dbSchema === b.dbSchema
    && a.dbTable === b.dbTable
  );
}

function isPropertySignatureNode(
  node: ts.Node | undefined,
): node is ts.Node & { readonly name: ts.PropertyName } {
  return Boolean(node && node.kind === ts.SyntaxKind.PropertySignature && "name" in node);
}

function extractSupabaseTablesRowIdentity(
  decl: ts.Declaration,
): DetectedCatalogRowIdentity | undefined {
  const propSig = decl.parent;
  if (!isPropertySignatureNode(propSig) || propertyName(propSig.name) !== "Row") {
    return undefined;
  }
  const rowTypeLiteral = propSig.parent;
  const tablePropSig = rowTypeLiteral?.parent;
  if (!isPropertySignatureNode(tablePropSig)) {
    return undefined;
  }
  const tableName = propertyName(tablePropSig.name);
  const tablesLiteral = tablePropSig.parent;
  const tablesPropSig = tablesLiteral?.parent;
  if (!isPropertySignatureNode(tablesPropSig) || propertyName(tablesPropSig.name) !== "Tables") {
    return undefined;
  }
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/u.test(tableName)) {
    return undefined;
  }
  const schemaLiteral = tablesPropSig.parent;
  const schemaPropSig = schemaLiteral?.parent;
  const schemaName = isPropertySignatureNode(schemaPropSig)
    ? propertyName(schemaPropSig.name)
    : "public";
  return {
    dbSchema: /^[A-Za-z_][A-Za-z0-9_]*$/u.test(schemaName) ? schemaName : "public",
    dbTable: tableName,
    keyDomain: "column",
  };
}

async function detectCatalogRowIdentity(
  type: ts.Type,
  location: ts.Node,
  ctx: AnalysisContext,
  depth = 0,
): Promise<DetectedCatalogRowIdentity | undefined> {
  if (depth > 4) return undefined;
  const apparent = await ctx.checker.getApparentType(type);
  const brandProp = await ctx.checker.getPropertyOfType(apparent, "__supacloudCatalogModel");
  if (brandProp) {
    const brandType = await ctx.checker.getTypeOfSymbolAtLocation(brandProp, location);
    const literalBrand = stringLiteralTypeValue(brandType);
    if (literalBrand) {
      return { modelName: literalBrand, keyDomain: "field" };
    }
  }

  const aliasSymbol = await type.getAliasSymbol();
  if (aliasSymbol) {
    const fromAlias = extractRowSuffixModelName(aliasSymbol.name);
    if (fromAlias) return { modelName: fromAlias, keyDomain: "field" };
    if (ZENSTACK_MODEL_RESULT_ALIASES.has(aliasSymbol.name)) {
      const aliasArgs = await type.getAliasTypeArguments();
      const modelLiteral = aliasArgs[1] ? stringLiteralTypeValue(aliasArgs[1]) : undefined;
      if (modelLiteral && /^[A-Za-z_][A-Za-z0-9_]*$/u.test(modelLiteral)) {
        return { modelName: modelLiteral, keyDomain: "field" };
      }
    }
    if (CATALOG_ROW_UTILITY_ALIASES.has(aliasSymbol.name)) {
      const aliasArgs = await type.getAliasTypeArguments();
      if (aliasArgs[0]) {
        const inner = await detectCatalogRowIdentity(aliasArgs[0], location, ctx, depth + 1);
        if (inner) return inner;
      }
    }
  }

  if (type.isIntersectionType()) {
    let unified: DetectedCatalogRowIdentity | undefined;
    for (const member of await type.getTypes()) {
      const detected = await detectCatalogRowIdentity(member, location, ctx, depth + 1);
      if (!detected) continue;
      if (!unified) {
        unified = detected;
      } else if (!sameCatalogRowIdentity(unified, detected)) {
        return undefined;
      }
    }
    if (unified) return unified;
  }

  const symbol = await type.getSymbol();
  if (symbol) {
    const fromSym = extractRowSuffixModelName(symbol.name);
    if (fromSym) return { modelName: fromSym, keyDomain: "field" };
    const decls = await ts.declarationsOf(symbol);
    let inheritedIdentity: DetectedCatalogRowIdentity | undefined;
    let hasConflictingHeritage = false;
    for (const decl of decls) {
      const fromTables = extractSupabaseTablesRowIdentity(decl);
      if (fromTables) return fromTables;
      if (ts.isInterfaceDeclaration(decl) && decl.heritageClauses) {
        for (const clause of decl.heritageClauses) {
          for (const expr of clause.types) {
            const baseType = await ctx.checker.getTypeAtLocation(expr);
            const fromBase = await detectCatalogRowIdentity(baseType, location, ctx, depth + 1);
            if (!fromBase) continue;
            if (!inheritedIdentity) {
              inheritedIdentity = fromBase;
            } else if (!sameCatalogRowIdentity(inheritedIdentity, fromBase)) {
              hasConflictingHeritage = true;
            }
          }
        }
      }
    }
    if (inheritedIdentity && !hasConflictingHeritage) {
      return inheritedIdentity;
    }
  }

  if (isTypeReference(type)) {
    const target = await type.getTarget();
    const targetSym = (await target.getAliasSymbol()) ?? (await target.getSymbol());
    const fromTarget = extractRowSuffixModelName(targetSym?.name);
    if (fromTarget) return { modelName: fromTarget, keyDomain: "field" };
  }

  return undefined;
}

async function isZeroLengthTupleType(
  type: ts.Type,
  ctx: AnalysisContext,
): Promise<boolean> {
  if (!(await ctx.checker.isTupleType(type))) return false;
  const args = await typeArgumentsOf(type, ctx);
  return args.length === 0;
}

async function unwrapArrayElementType(
  type: ts.Type,
  ctx: AnalysisContext,
): Promise<ts.Type | undefined> {
  if (await ctx.checker.isArrayType(type)) {
    const args = await typeArgumentsOf(type, ctx);
    return args[0] ?? (await ctx.checker.getIndexTypeOfType(type, ts.IndexKind.Number));
  }
  const sym = (await type.getAliasSymbol()) ?? (await type.getSymbol());
  if (sym && (sym.name === "Array" || sym.name === "ReadonlyArray")) {
    const args = await typeArgumentsOf(type, ctx);
    return args[0] ?? (await ctx.checker.getIndexTypeOfType(type, ts.IndexKind.Number));
  }
  if (isTypeReference(type)) {
    const target = await type.getTarget();
    const targetSym = (await target.getAliasSymbol()) ?? (await target.getSymbol());
    if (targetSym && (targetSym.name === "Array" || targetSym.name === "ReadonlyArray")) {
      const args = await typeArgumentsOf(type, ctx);
      return args[0] ?? (await ctx.checker.getIndexTypeOfType(type, ts.IndexKind.Number));
    }
  }
  return undefined;
}

async function classifyLeafScalarDomain(
  type: ts.Type,
  ctx: AnalysisContext,
): Promise<ProvenanceScalarDomain> {
  if ((type.flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown | ts.TypeFlags.Never)) !== 0) {
    return "unknown";
  }
  if ((type.flags & (ts.TypeFlags.String | ts.TypeFlags.StringLiteral | ts.TypeFlags.TemplateLiteral)) !== 0) {
    return "string";
  }
  if ((type.flags & (ts.TypeFlags.Number | ts.TypeFlags.NumberLiteral)) !== 0) {
    return "number";
  }
  if ((type.flags & (ts.TypeFlags.Boolean | ts.TypeFlags.BooleanLiteral)) !== 0) {
    return "boolean";
  }
  const sym = (await type.getSymbol()) ?? (await type.getAliasSymbol());
  if (sym?.name === "Date") {
    return "date";
  }
  const text = (await ctx.checker.typeToString(type)).trim();
  if (text === "Date") {
    return "date";
  }
  return "unknown";
}

function mergeScalarDomains(domains: ReadonlySet<ProvenanceScalarDomain>): ProvenanceScalarDomain {
  if (domains.size === 0 || domains.has("unknown")) return "unknown";
  if (domains.size === 1) {
    return [...domains][0]!;
  }
  if (domains.size === 2 && domains.has("string") && domains.has("date")) {
    return "string-or-date";
  }
  return "unknown";
}

async function classifyProvenanceField(
  rawPropType: ts.Type,
  optionalFlag: boolean,
  ctx: AnalysisContext,
): Promise<ProvenanceFieldDescriptor> {
  if ((rawPropType.flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown)) !== 0) {
    return { domain: "unknown", array: false, nullable: false, optional: optionalFlag };
  }
  let optional = optionalFlag;
  let nullable = false;
  const nonNullParts: ts.Type[] = [];
  const candidateParts = rawPropType.isUnionType() ? await rawPropType.getTypes() : [rawPropType];
  for (const part of candidateParts) {
    if ((part.flags & ts.TypeFlags.Undefined) !== 0) {
      optional = true;
    } else if ((part.flags & ts.TypeFlags.Null) !== 0) {
      nullable = true;
    } else {
      nonNullParts.push(part);
    }
  }

  if (nonNullParts.length === 0) {
    return { domain: "unknown", array: false, nullable, optional };
  }

  if (nonNullParts.length === 1) {
    const single = nonNullParts[0]!;
    if (await isZeroLengthTupleType(single, ctx)) {
      return { domain: "unknown", array: true, nullable, optional };
    }
    const arrElem = await unwrapArrayElementType(single, ctx);
    if (arrElem !== undefined) {
      let elemParts: ts.Type[] = [arrElem];
      if (arrElem.isUnionType()) {
        elemParts = (await arrElem.getTypes()).filter(
          (p) => (p.flags & (ts.TypeFlags.Null | ts.TypeFlags.Undefined)) === 0,
        );
      }
      const domains = new Set<ProvenanceScalarDomain>();
      for (const ep of elemParts) {
        domains.add(await classifyLeafScalarDomain(ep, ctx));
      }
      const domain = mergeScalarDomains(domains);
      return { domain, array: true, nullable, optional };
    }
    const domain = await classifyLeafScalarDomain(single, ctx);
    return { domain, array: false, nullable, optional };
  }

  const domains = new Set<ProvenanceScalarDomain>();
  for (const part of nonNullParts) {
    if ((await unwrapArrayElementType(part, ctx)) !== undefined) {
      return { domain: "unknown", array: false, nullable, optional };
    }
    domains.add(await classifyLeafScalarDomain(part, ctx));
  }
  return {
    domain: mergeScalarDomains(domains),
    array: false,
    nullable,
    optional,
  };
}

function mergeProvenanceNodes(
  nodes: readonly RouteReturnProvenanceNode[],
): RouteReturnProvenanceNode | undefined {
  if (nodes.length === 0) return undefined;
  const first = nodes[0]!;
  if (nodes.length === 1) return first;
  if (nodes.some((n) => n.kind === "sse-events")) return undefined;
  const anyNullable = nodes.some(
    (n) => n.kind !== "sse-events" && Boolean(n.nullable),
  );

  if (first.kind === "array" || first.kind === "empty-array") {
    const elements: RouteReturnProvenanceNode[] = [];
    for (const node of nodes) {
      if (node.kind === "empty-array") continue;
      if (node.kind !== "array") return undefined;
      elements.push(node.element);
    }
    if (elements.length === 0) {
      return {
        kind: "empty-array",
        ...(anyNullable ? { nullable: true } : {}),
      };
    }
    const mergedElement = mergeProvenanceNodes(elements);
    if (!mergedElement) return undefined;
    return {
      kind: "array",
      element: mergedElement,
      ...(anyNullable ? { nullable: true } : {}),
    };
  }

  if (first.kind === "catalog-row") {
    const rowNodes: Array<Extract<RouteReturnProvenanceNode, { readonly kind: "catalog-row" }>> = [];
    for (const node of nodes) {
      if (
        node.kind !== "catalog-row"
        || node.keyDomain !== first.keyDomain
        || node.modelName !== first.modelName
        || node.dbSchema !== first.dbSchema
        || node.dbTable !== first.dbTable
      ) {
        return undefined;
      }
      rowNodes.push(node);
    }

    const allKeys = new Set<string>();
    for (const row of rowNodes) {
      for (const k of Object.keys(row.fields)) allKeys.add(k);
      for (const k of Object.keys(row.relations ?? {})) allKeys.add(k);
    }

    const mergedFields: Record<string, ProvenanceFieldDescriptor> = {};
    const mergedRelations: Record<string, ProvenanceNestedProperty> = {};
    for (const key of allKeys) {
      const optional = rowNodes.some((row) => {
        const f = row.fields[key];
        const r = row.relations?.[key];
        if (!f && !r) return true;
        return Boolean(f?.optional) || Boolean(r?.optional);
      });
      const nullable = rowNodes.some(
        (row) => Boolean(row.fields[key]?.nullable) || Boolean(row.relations?.[key]?.nullable),
      );

      const anyHasRelation = rowNodes.some((row) => row.relations?.[key] !== undefined);
      if (anyHasRelation) {
        const relCandidates: RouteReturnProvenanceNode[] = [];
        for (const row of rowNodes) {
          const rel = row.relations?.[key];
          if (rel) {
            relCandidates.push(rel.node);
          } else {
            const f = row.fields[key];
            if (f && (f.domain !== "unknown" || f.array)) {
              return undefined;
            }
          }
        }
        const mergedRel = mergeProvenanceNodes(relCandidates);
        if (!mergedRel) return undefined;
        mergedRelations[key] = { node: mergedRel, nullable, optional };
        mergedFields[key] = {
          domain: "unknown",
          array: mergedRel.kind === "array" || mergedRel.kind === "empty-array",
          nullable,
          optional,
        };
        continue;
      }

      const domains = new Set<ProvenanceScalarDomain>();
      let sawArray: boolean | undefined;
      for (const row of rowNodes) {
        const f = row.fields[key];
        if (!f) continue;
        const isPureNullish = f.domain === "unknown" && !f.array && (f.nullable || f.optional);
        if (isPureNullish) continue;
        if (sawArray === undefined) sawArray = f.array;
        else if (sawArray !== f.array) return undefined;
        domains.add(f.domain);
      }
      mergedFields[key] = {
        domain: domains.size === 0 ? "unknown" : mergeScalarDomains(domains),
        array: sawArray ?? false,
        nullable,
        optional,
      };
    }

    return {
      kind: "catalog-row",
      ...(first.modelName !== undefined ? { modelName: first.modelName } : {}),
      ...(first.dbSchema !== undefined ? { dbSchema: first.dbSchema } : {}),
      ...(first.dbTable !== undefined ? { dbTable: first.dbTable } : {}),
      keyDomain: first.keyDomain,
      fields: mergedFields,
      ...(Object.keys(mergedRelations).length > 0 ? { relations: mergedRelations } : {}),
      ...(anyNullable ? { nullable: true } : {}),
    };
  }

  if (first.kind === "object") {
    const objNodes: Array<Extract<RouteReturnProvenanceNode, { readonly kind: "object" }>> = [];
    for (const node of nodes) {
      if (node.kind !== "object") return undefined;
      objNodes.push(node);
    }
    const allKeys = new Set<string>();
    for (const obj of objNodes) {
      for (const k of Object.keys(obj.fields ?? {})) allKeys.add(k);
      for (const k of Object.keys(obj.properties)) allKeys.add(k);
    }
    const mergedProps: Record<string, RouteReturnProvenanceNode> = {};
    const mergedMeta: Record<string, { readonly nullable: boolean; readonly optional: boolean }> = {};
    const mergedScalarFields: Record<string, ProvenanceFieldDescriptor> = {};
    for (const key of allKeys) {
      const optional = objNodes.some((obj) => {
        const f = obj.fields?.[key];
        const p = obj.properties[key];
        const m = obj.propertyMeta?.[key];
        if (!f && !p) return true;
        return Boolean(f?.optional) || Boolean(m?.optional);
      });
      const nullable = objNodes.some((obj) => {
        const f = obj.fields?.[key];
        const p = obj.properties[key];
        const m = obj.propertyMeta?.[key];
        return Boolean(f?.nullable) || Boolean(m?.nullable) || Boolean(p && p.kind !== "sse-events" && p.nullable);
      });
      const anyHasChildProp = objNodes.some((obj) => obj.properties[key] !== undefined);
      if (anyHasChildProp) {
        const childNodes: RouteReturnProvenanceNode[] = [];
        for (const obj of objNodes) {
          const p = obj.properties[key];
          if (p) {
            childNodes.push(p);
          } else {
            const f = obj.fields?.[key];
            if (f && (f.domain !== "unknown" || f.array)) return undefined;
          }
        }
        const mergedChild = mergeProvenanceNodes(childNodes);
        if (!mergedChild) return undefined;
        mergedProps[key] = mergedChild;
        mergedMeta[key] = { nullable, optional };
        continue;
      }
      const domains = new Set<ProvenanceScalarDomain>();
      let sawArray: boolean | undefined;
      for (const obj of objNodes) {
        const f = obj.fields?.[key];
        if (!f) continue;
        const isPureNullish = f.domain === "unknown" && !f.array && (f.nullable || f.optional);
        if (isPureNullish) continue;
        if (sawArray === undefined) sawArray = f.array;
        else if (sawArray !== f.array) return undefined;
        domains.add(f.domain);
      }
      mergedScalarFields[key] = {
        domain: domains.size === 0 ? "unknown" : mergeScalarDomains(domains),
        array: sawArray ?? false,
        nullable,
        optional,
      };
    }
    return {
      kind: "object",
      properties: mergedProps,
      ...(Object.keys(mergedScalarFields).length > 0 ? { fields: mergedScalarFields } : {}),
      ...(Object.keys(mergedMeta).length > 0 ? { propertyMeta: mergedMeta } : {}),
      ...(anyNullable ? { nullable: true } : {}),
    };
  }

  return undefined;
}

async function extractProvenanceNode(
  rawType: ts.Type,
  location: ts.Node,
  ctx: AnalysisContext,
  depth: number,
): Promise<RouteReturnProvenanceNode | undefined> {
  if (depth > 6) return undefined;
  if ((rawType.flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown | ts.TypeFlags.Never)) !== 0) {
    return undefined;
  }

  let target = rawType;
  let isNullable = false;
  if (target.isUnionType()) {
    const parts = await target.getTypes();
    isNullable = parts.some((part) => (part.flags & ts.TypeFlags.Null) !== 0);
    const nonNullish = parts.filter(
      (part) => (part.flags & (ts.TypeFlags.Null | ts.TypeFlags.Undefined)) === 0,
    );
    if (nonNullish.length === 0) return undefined;
    if (nonNullish.length > 1) {
      const branchProvenances: RouteReturnProvenanceNode[] = [];
      for (const branch of nonNullish) {
        const branchProv = await extractProvenanceNode(branch, location, ctx, depth + 1);
        if (!branchProv || branchProv.kind === "sse-events") return undefined;
        branchProvenances.push(branchProv);
      }
      const merged = mergeProvenanceNodes(branchProvenances);
      if (!merged || merged.kind === "sse-events") return undefined;
      return isNullable && !merged.nullable ? { ...merged, nullable: true } : merged;
    }
    target = nonNullish[0]!;
  }

  if (await isZeroLengthTupleType(target, ctx)) {
    return {
      kind: "empty-array",
      ...(isNullable ? { nullable: true } : {}),
    };
  }

  const arrayElem = await unwrapArrayElementType(target, ctx);
  if (arrayElem !== undefined) {
    if ((arrayElem.flags & ts.TypeFlags.Never) !== 0) {
      return {
        kind: "empty-array",
        ...(isNullable ? { nullable: true } : {}),
      };
    }
    const elementNode = await extractProvenanceNode(arrayElem, location, ctx, depth + 1);
    return elementNode
      ? {
          kind: "array",
          element: elementNode,
          ...(isNullable ? { nullable: true } : {}),
        }
      : undefined;
  }

  if (
    (target.flags & (
      ts.TypeFlags.String
      | ts.TypeFlags.StringLiteral
      | ts.TypeFlags.Number
      | ts.TypeFlags.NumberLiteral
      | ts.TypeFlags.Boolean
      | ts.TypeFlags.BooleanLiteral
      | ts.TypeFlags.BigInt
      | ts.TypeFlags.BigIntLiteral
      | ts.TypeFlags.ESSymbol
      | ts.TypeFlags.Void
      | ts.TypeFlags.Undefined
      | ts.TypeFlags.Null
    )) !== 0
  ) {
    return undefined;
  }

  const sym = (await target.getSymbol()) ?? (await target.getAliasSymbol());
  if (sym && NON_PLAIN_RETURN_OBJECT_SYMBOLS.has(sym.name)) {
    return undefined;
  }
  const callSigs = await ctx.checker.getSignaturesOfType(target, ts.SignatureKind.Call);
  if (callSigs.length > 0) {
    return undefined;
  }

  const apparent = await ctx.checker.getApparentType(target);
  const apparentSym = await apparent.getSymbol();
  if (apparentSym && (apparentSym.name === "Array" || apparentSym.name === "ReadonlyArray")) {
    return undefined;
  }
  const props = await ctx.checker.getPropertiesOfType(apparent);
  if (props.length === 0) return undefined;

  const catalogIdentity = await detectCatalogRowIdentity(target, location, ctx);
  if (catalogIdentity !== undefined) {
    const fields: Record<string, ProvenanceFieldDescriptor> = {};
    const relations: Record<string, ProvenanceNestedProperty> = {};
    for (const prop of props) {
      if (prop.name === "__supacloudCatalogModel") continue;
      const propType = await ctx.checker.getTypeOfSymbolAtLocation(prop, location);
      const isOptional = (prop.flags & ts.SymbolFlags.Optional) !== 0;
      const classified = await classifyProvenanceField(propType, isOptional, ctx);
      fields[prop.name] = classified;
      if (classified.domain === "unknown") {
        const nestedNode = await extractProvenanceNode(propType, location, ctx, depth + 1);
        if (nestedNode !== undefined) {
          relations[prop.name] = {
            node: nestedNode,
            nullable: classified.nullable,
            optional: classified.optional,
          };
        }
      }
    }
    return {
      kind: "catalog-row",
      ...(catalogIdentity.modelName !== undefined ? { modelName: catalogIdentity.modelName } : {}),
      ...(catalogIdentity.dbSchema !== undefined ? { dbSchema: catalogIdentity.dbSchema } : {}),
      ...(catalogIdentity.dbTable !== undefined ? { dbTable: catalogIdentity.dbTable } : {}),
      keyDomain: catalogIdentity.keyDomain,
      fields,
      ...(Object.keys(relations).length > 0 ? { relations } : {}),
      ...(isNullable ? { nullable: true } : {}),
    };
  }

  const childProperties: Record<string, RouteReturnProvenanceNode> = {};
  const propertyMeta: Record<string, { readonly nullable: boolean; readonly optional: boolean }> = {};
  const scalarFields: Record<string, ProvenanceFieldDescriptor> = {};
  for (const prop of props) {
    if (prop.name === "__supacloudCatalogModel") continue;
    const propType = await ctx.checker.getTypeOfSymbolAtLocation(prop, location);
    const isOptional = (prop.flags & ts.SymbolFlags.Optional) !== 0;
    const classified = await classifyProvenanceField(propType, isOptional, ctx);
    if (classified.domain !== "unknown") {
      scalarFields[prop.name] = classified;
      continue;
    }
    const child = await extractProvenanceNode(propType, location, ctx, depth + 1);
    if (child !== undefined) {
      childProperties[prop.name] = child;
      propertyMeta[prop.name] = {
        nullable: classified.nullable,
        optional: classified.optional,
      };
    } else {
      scalarFields[prop.name] = classified;
    }
  }
  if (Object.keys(childProperties).length === 0 && Object.keys(scalarFields).length === 0) {
    return undefined;
  }
  return {
    kind: "object",
    properties: childProperties,
    ...(Object.keys(scalarFields).length > 0 ? { fields: scalarFields } : {}),
    ...(Object.keys(propertyMeta).length > 0 ? { propertyMeta } : {}),
    ...(isNullable ? { nullable: true } : {}),
  };
}

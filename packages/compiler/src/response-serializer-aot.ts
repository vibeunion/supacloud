/**
 * Zero-eval static single-pass JSON response serializer + validator codegen
 * for `@supacloud/compiler`, `@supacloud/host`, and `@supacloud/elysia`.
 *
 * Eliminates the dual-pass overhead of running a TypeBox response validator
 * followed by `JSON.stringify(output)` (and `Value.Clean(structuredClone)` when
 * `normalize: true` strips undeclared columns) by emitting specialized TypeScript
 * functions (`(value: unknown, normalize?: boolean) => string | undefined`) that
 * validate types, numeric bounds, string lengths/formats/patterns, union branches,
 * tuples, records, `allOf`, defaults, and `additionalProperties: false` while
 * building the serialized JSON string in a single pass.
 *
 * Also supports compiler-proved field-level trust auto-promotion (`FieldTrustPlan`)
 * backed by `DataCatalogDocument` + static TypeScript return-type provenance:
 * eliding only checks mathematically subsumed by PostgreSQL column invariants,
 * accepting native `Date` instances on `DateTime` columns, projecting declared DTO
 * fields in O(K) when `normalize` is enabled, and retaining all residual TypeBox
 * constraints on non-subsumed or computed fields.
 */
import type { TSchema } from "typebox";
import type { DataCatalogDocument } from "./data-catalog";
import type { ProvenanceFieldDescriptor, RouteReturnProvenanceNode } from "./types";

export interface ObjectRowTrustDescriptor {
  readonly kind: "catalog-row";
  readonly model: string;
  /** Non-optional catalog properties statically guaranteed on the return type. */
  readonly guaranteedOwnKeys: ReadonlySet<string>;
}

export interface ScalarFieldTrustDescriptor {
  readonly kind: "catalog-scalar";
  readonly model: string;
  readonly field: string;
  /** Accept JS `Date` instances (`BunPostgresDialect`) and format as ISO string/date. */
  readonly dateEncoding?: "date-time" | "date";
  /** Elide redundant string format check already enforced by PostgreSQL column type. */
  readonly elideFormat?: "uuid" | "date" | "date-time";
  /** Elide `minLength` when PostgreSQL column minimum length subsumes the schema bound. */
  readonly elideMinLength?: boolean;
  /** Elide `maxLength` when PostgreSQL `@db.VarChar(N)` / `@db.Uuid` / enum length subsumes it. */
  readonly elideMaxLength?: boolean;
  /** Skip JSON string character-by-character escaping when DB domain is pure JSON-safe ASCII. */
  readonly guaranteedJsonSafeAscii?: boolean;
  /** Elide runtime enum membership check when catalog enum domain is a subset of schema literals. */
  readonly elideEnumCheck?: boolean;
  /** Elide `minimum` check when PostgreSQL `INT4` lower bound (-2147483648) subsumes it. */
  readonly elideMinBound?: boolean;
  /** Elide `maximum` check when PostgreSQL `INT4` upper bound (2147483647) subsumes it. */
  readonly elideMaxBound?: boolean;
}

export type FieldTrustDescriptor = ObjectRowTrustDescriptor | ScalarFieldTrustDescriptor;

export type FieldTrustPlan = ReadonlyMap<string, FieldTrustDescriptor>;

export interface StaticResponseSerializerEntry {
  readonly exportName: string;
  readonly schema: TSchema;
  /**
   * Manual trusted single-pass projection mode (`contract: { response: "trusted-json" }`):
   * skips redundant runtime regex/format/length/bounds/uniqueness checks and
   * `Object.keys()` extra-key scans, projecting declared schema fields in a single
   * flat pass while still guarding `Number.isFinite` and JSON string escaping.
   */
  readonly trusted?: boolean;
  /**
   * Compiler-proved per-path trust plan derived from `DataCatalogDocument` and
   * controller return-type provenance when `trusted` is not manually forced.
   */
  readonly trustPlan?: FieldTrustPlan;
}

export interface CompiledStaticResponseSerializer {
  readonly exportName: string;
  readonly code: string;
}

const PG_INT4_MIN = -2_147_483_648;
const PG_INT4_MAX = 2_147_483_647;

const UNSUPPORTED_SERIALIZER_KEYWORDS = new Set<string>([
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
  "x-supacloud-http-coerce",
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

/**
 * Conservative pattern whitelist: matches `^[charclass]+$` (or `*` / `{n,m}`) where the
 * character class only contains JSON-safe ASCII characters (no quotes, backslashes or
 * control characters), so matched strings never require JSON escaping.
 */
const SAFE_REGEX_CHARCLASS_PATTERN = /^\^\[[A-Za-z0-9._:/@+-]+\](?:\+|\*|\{\d+(?:,\d*)?\})\$$/;

const SAFE_ENUM_ASCII_VALUE = /^[A-Za-z0-9._:/@+-]*$/u;

export function escapeTrustPathSegment(segment: string): string {
  return segment.replaceAll("~", "~0").replaceAll("/", "~1");
}

export function appendTrustPath(base: string, segment: string): string {
  return `${base}/${escapeTrustPathSegment(segment)}`;
}

/**
 * Deterministic signature of a `FieldTrustPlan`, used to deduplicate generated
 * `__aotSerializeAuto_*` functions across routes without conflating trusted and
 * untrusted routes that share the same response DTO schema.
 */
export function canonicalFieldTrustSignature(plan: FieldTrustPlan): string {
  if (plan.size === 0) return "";
  const entries = [...plan.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([path, desc]) => {
      if (desc.kind === "catalog-row") {
        return [
          path,
          {
            kind: desc.kind,
            model: desc.model,
            guaranteedOwnKeys: [...desc.guaranteedOwnKeys].sort(),
          },
        ] as const;
      }
      return [path, desc] as const;
    });
  return JSON.stringify(entries);
}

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

function isJsonPrimitive(value: unknown): value is string | number | boolean | null {
  if (value === null || typeof value === "string" || typeof value === "boolean") return true;
  if (typeof value === "number") return Number.isFinite(value);
  return false;
}

function isJsonSerializableValue(value: unknown): boolean {
  if (isJsonPrimitive(value)) return true;
  if (isUnknownArray(value)) return value.every((item: unknown) => isJsonSerializableValue(item));
  if (isPlainRecord(value)) return Object.values(value).every((v: unknown) => isJsonSerializableValue(v));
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

function isOpaqueSchemaNode(schema: Record<string, unknown>): boolean {
  const kind = schema["~kind"];
  if (kind === "Any" || kind === "Unknown") return true;
  return Object.keys(schema).length === 0;
}

function mergeSerializerAllOfObject(schema: Record<string, unknown>): Record<string, unknown> | undefined {
  const allOf = schema["allOf"];
  if (!isUnknownArray(allOf) || allOf.length === 0) return undefined;
  const mergedProps: Record<string, unknown> = {};
  const mergedRequired = new Set<string>();
  let strictAdditional = schema["additionalProperties"] === false;
  for (const rawMember of allOf) {
    if (!isPlainRecord(rawMember)) return undefined;
    const member = isUnknownArray(rawMember["allOf"]) ? mergeSerializerAllOfObject(rawMember) : rawMember;
    if (!member || member["type"] !== "object" || !isPlainRecord(member["properties"])) return undefined;
    if (member["additionalProperties"] === false) strictAdditional = true;
    if (member["additionalProperties"] !== undefined && typeof member["additionalProperties"] !== "boolean") {
      return undefined;
    }
    for (const [k, v] of Object.entries(member["properties"])) mergedProps[k] = v;
    if (isUnknownArray(member["required"])) {
      for (const reqKey of member["required"]) {
        if (typeof reqKey === "string") mergedRequired.add(reqKey);
      }
    }
  }
  if (isPlainRecord(schema["properties"])) {
    for (const [k, v] of Object.entries(schema["properties"])) mergedProps[k] = v;
  }
  if (isUnknownArray(schema["required"])) {
    for (const reqKey of schema["required"]) {
      if (typeof reqKey === "string") mergedRequired.add(reqKey);
    }
  }
  return {
    type: "object",
    properties: mergedProps,
    ...(mergedRequired.size > 0 ? { required: [...mergedRequired] } : {}),
    ...(strictAdditional ? { additionalProperties: false } : {}),
  };
}

type CatalogModel = DataCatalogDocument["models"][number];
type CatalogField = CatalogModel["fields"][number];

function normalizeTrustSchemaNode(raw: Record<string, unknown>): Record<string, unknown> {
  return isUnknownArray(raw["allOf"])
    ? (mergeSerializerAllOfObject(raw) ?? raw)
    : raw;
}

export function unwrapTwoBranchNullableSchema(raw: Record<string, unknown>): Record<string, unknown> {
  const normalized = normalizeTrustSchemaNode(raw);
  if (!isUnknownArray(normalized["anyOf"])) return normalized;
  const branches = normalized["anyOf"].filter((b: unknown): b is Record<string, unknown> => isPlainRecord(b));
  if (branches.length !== 2) return normalized;
  const first = branches[0]!;
  const second = branches[1]!;
  const firstIsNull = first["type"] === "null";
  const secondIsNull = second["type"] === "null";
  if (firstIsNull === secondIsNull) return normalized;
  return normalizeTrustSchemaNode(firstIsNull ? second : first);
}

function extractStringEnumLiteralSet(schema: Record<string, unknown>): ReadonlySet<string> | undefined {
  if (
    isUnknownArray(schema["enum"])
    && schema["enum"].length > 0
    && schema["enum"].every((v: unknown): v is string => typeof v === "string")
  ) {
    return new Set<string>(schema["enum"]);
  }
  if (isUnknownArray(schema["anyOf"])) {
    const branches = schema["anyOf"].filter((b: unknown): b is Record<string, unknown> => isPlainRecord(b));
    if (
      branches.length > 0
      && branches.every((b) => typeof b["const"] === "string")
    ) {
      return new Set<string>(branches.map((b) => String(b["const"])));
    }
  }
  return undefined;
}

function isProvenanceCompatibleWithCatalogField(
  tsField: ProvenanceFieldDescriptor,
  catField: CatalogField,
): boolean {
  if (tsField.array !== catField.array) return false;
  if (catField.typeName === "Json") return true;
  if (
    catField.kind === "enum"
    || catField.typeName === "String"
    || catField.typeName === "BigInt"
    || catField.typeName === "Decimal"
    || catField.typeName === "Bytes"
  ) {
    return tsField.domain === "string";
  }
  if (catField.typeName === "DateTime") {
    return (
      tsField.domain === "string"
      || tsField.domain === "date"
      || tsField.domain === "string-or-date"
    );
  }
  if (catField.typeName === "Int" || catField.typeName === "Float") {
    return tsField.domain === "number";
  }
  if (catField.typeName === "Boolean") {
    return tsField.domain === "boolean";
  }
  return false;
}

function deriveScalarFieldTrust(
  modelName: string,
  catField: CatalogField,
  leafSchema: Record<string, unknown>,
  catalog: DataCatalogDocument,
): ScalarFieldTrustDescriptor | undefined {
  if (catField.kind === "enum") {
    const enumDef = catalog.enums.find((e) => e.name === catField.typeName);
    if (!enumDef || enumDef.values.length === 0) return undefined;
    const safeAscii = enumDef.values.every((v) => SAFE_ENUM_ASCII_VALUE.test(v.value));
    const schemaLiterals = extractStringEnumLiteralSet(leafSchema);
    if (schemaLiterals !== undefined) {
      const allCovered = enumDef.values.every((v) => schemaLiterals.has(v.value));
      if (!allCovered && !safeAscii) return undefined;
      return {
        kind: "catalog-scalar",
        model: modelName,
        field: catField.name,
        ...(allCovered ? { elideEnumCheck: true } : {}),
        ...(safeAscii ? { guaranteedJsonSafeAscii: true } : {}),
      };
    }
    if (leafSchema["type"] === "string") {
      const lengths = enumDef.values.map((v) => v.value.length);
      const minEnumLen = Math.min(...lengths);
      const maxEnumLen = Math.max(...lengths);
      const elideMinLength = typeof leafSchema["minLength"] === "number" && minEnumLen >= leafSchema["minLength"];
      const elideMaxLength = typeof leafSchema["maxLength"] === "number" && maxEnumLen <= leafSchema["maxLength"];
      if (!safeAscii && !elideMinLength && !elideMaxLength) return undefined;
      return {
        kind: "catalog-scalar",
        model: modelName,
        field: catField.name,
        ...(safeAscii ? { guaranteedJsonSafeAscii: true } : {}),
        ...(elideMinLength ? { elideMinLength: true } : {}),
        ...(elideMaxLength ? { elideMaxLength: true } : {}),
      };
    }
    return undefined;
  }

  if (catField.typeName === "DateTime") {
    if (leafSchema["type"] !== "string") return undefined;
    if (catField.nativeDbType === "date" && (leafSchema["format"] === "date" || leafSchema["format"] === undefined)) {
      return {
        kind: "catalog-scalar",
        model: modelName,
        field: catField.name,
        dateEncoding: "date",
        ...(leafSchema["format"] === "date" ? { elideFormat: "date" } : {}),
        guaranteedJsonSafeAscii: true,
      };
    }
    return {
      kind: "catalog-scalar",
      model: modelName,
      field: catField.name,
      dateEncoding: "date-time",
      ...(leafSchema["format"] === "date-time" ? { elideFormat: "date-time" } : {}),
    };
  }

  if (catField.typeName === "String") {
    if (leafSchema["type"] !== "string") return undefined;
    if (catField.nativeDbType === "uuid") {
      const elideFormat = leafSchema["format"] === "uuid" ? ("uuid" as const) : undefined;
      const elideMinLength = typeof leafSchema["minLength"] === "number" && leafSchema["minLength"] <= 36;
      const elideMaxLength = typeof leafSchema["maxLength"] === "number" && leafSchema["maxLength"] >= 36;
      return {
        kind: "catalog-scalar",
        model: modelName,
        field: catField.name,
        ...(elideFormat ? { elideFormat } : {}),
        ...(elideMinLength ? { elideMinLength: true } : {}),
        ...(elideMaxLength ? { elideMaxLength: true } : {}),
        guaranteedJsonSafeAscii: true,
      };
    }
    if (catField.maxChars !== undefined) {
      const elideMaxLength = typeof leafSchema["maxLength"] === "number" && catField.maxChars <= leafSchema["maxLength"];
      if (elideMaxLength) {
        return {
          kind: "catalog-scalar",
          model: modelName,
          field: catField.name,
          elideMaxLength: true,
        };
      }
    }
    return undefined;
  }

  if (catField.typeName === "Int") {
    if (leafSchema["type"] !== "integer" && leafSchema["type"] !== "number") return undefined;
    const elideMinBound = typeof leafSchema["minimum"] === "number" && leafSchema["minimum"] <= PG_INT4_MIN;
    const elideMaxBound = typeof leafSchema["maximum"] === "number" && leafSchema["maximum"] >= PG_INT4_MAX;
    if (!elideMinBound && !elideMaxBound) return undefined;
    return {
      kind: "catalog-scalar",
      model: modelName,
      field: catField.name,
      ...(elideMinBound ? { elideMinBound: true } : {}),
      ...(elideMaxBound ? { elideMaxBound: true } : {}),
    };
  }

  if (catField.typeName === "BigInt" || catField.typeName === "Decimal") {
    if (leafSchema["type"] !== "string") return undefined;
    return {
      kind: "catalog-scalar",
      model: modelName,
      field: catField.name,
      guaranteedJsonSafeAscii: true,
    };
  }

  return undefined;
}

/**
 * Derive a sound per-path `FieldTrustPlan` by intersecting a route's expanded
 * response `TSchema` with its static TypeScript return-type provenance and the
 * compiled ZenStack `DataCatalogDocument`.
 */
export function buildCatalogFieldTrustPlan(
  rawSchema: TSchema,
  provenance: RouteReturnProvenanceNode | undefined,
  catalog: DataCatalogDocument | undefined,
): FieldTrustPlan {
  const plan = new Map<string, FieldTrustDescriptor>();
  if (!provenance || !catalog || !isPlainRecord(rawSchema)) {
    return plan;
  }

  const activeModels = catalog.models.filter((m) => !m.ignored);
  const activeModelByName = new Map<string, CatalogModel>(activeModels.map((m) => [m.name, m]));

  const resolveCatalogModel = (
    identity: { readonly modelName?: string; readonly dbSchema?: string; readonly dbTable?: string },
  ): CatalogModel | undefined => {
    if (identity.modelName !== undefined) {
      return activeModelByName.get(identity.modelName);
    }
    if (identity.dbSchema !== undefined && identity.dbTable !== undefined) {
      return activeModels.find((m) => m.schema === identity.dbSchema && m.table === identity.dbTable);
    }
    return undefined;
  };

  const promoteCatalogModelProjection = (
    rawNodeSchema: Record<string, unknown>,
    catalogModel: CatalogModel,
    keyDomain: "field" | "column",
    rowFields: Readonly<Record<string, ProvenanceFieldDescriptor>>,
    nestedRelations: Readonly<
      Record<string, { readonly node: RouteReturnProvenanceNode; readonly nullable: boolean; readonly optional: boolean }>
    >,
    strictStructuralProjection: boolean,
    path: string,
    depth: number,
    outPlan: Map<string, FieldTrustDescriptor>,
  ): boolean => {
    if (depth > 8) return false;
    const nodeSchema = unwrapTwoBranchNullableSchema(rawNodeSchema);
    if (nodeSchema["type"] !== "object" || !isPlainRecord(nodeSchema["properties"])) {
      return false;
    }

    if (
      strictStructuralProjection
      && Object.keys(rowFields).length === 0
      && Object.keys(nestedRelations).length === 0
    ) {
      return false;
    }

    const catalogFieldByKey = new Map<string, CatalogField>();
    const catalogRelationByKey = new Map<string, CatalogField>();
    for (const field of catalogModel.fields) {
      if (field.ignored || field.kind === "unsupported") continue;
      if (field.kind === "relation") {
        if (activeModelByName.has(field.typeName)) {
          catalogRelationByKey.set(field.name, field);
          if (keyDomain === "column") {
            catalogRelationByKey.set(field.column, field);
          }
        }
        continue;
      }
      const key = keyDomain === "column" ? field.column : field.name;
      catalogFieldByKey.set(key, field);
    }

    // 1. Validate scalar fields: fail closed on any type domain conflict or scalar-on-relation contradiction.
    for (const [key, tsField] of Object.entries(rowFields)) {
      if (nestedRelations[key] !== undefined) {
        const catScalar = catalogFieldByKey.get(key);
        if (catScalar && catScalar.typeName !== "Json") {
          return false;
        }
        continue;
      }
      const catField = catalogFieldByKey.get(key);
      if (catField) {
        if (!isProvenanceCompatibleWithCatalogField(tsField, catField)) {
          return false;
        }
        continue;
      }
      if (catalogRelationByKey.has(key)) {
        return false;
      }
      if (strictStructuralProjection) {
        return false;
      }
    }

    // 2. Validate nested relation descriptors: fail closed on cardinality or model-identity mismatches.
    for (const [relKey, relEntry] of Object.entries(nestedRelations)) {
      const catScalar = catalogFieldByKey.get(relKey);
      if (catScalar) {
        if (catScalar.typeName !== "Json") return false;
        continue;
      }
      const relField = catalogRelationByKey.get(relKey);
      if (!relField) {
        if (strictStructuralProjection) return false;
        continue;
      }
      if (relField.array && relEntry.node.kind !== "array" && relEntry.node.kind !== "empty-array") {
        return false;
      }
      if (!relField.array && (relEntry.node.kind === "array" || relEntry.node.kind === "empty-array")) {
        return false;
      }
      if (relEntry.node.kind === "empty-array") {
        continue;
      }
      const targetNode = relField.array && relEntry.node.kind === "array"
        ? relEntry.node.element
        : relEntry.node;
      if (targetNode.kind === "catalog-row") {
        const resolvedTarget = resolveCatalogModel(targetNode);
        if (!resolvedTarget || resolvedTarget.name !== relField.typeName) {
          return false;
        }
      }
    }

    const stagedEntries = new Map<string, FieldTrustDescriptor>();
    const guaranteedOwnKeys = new Set<string>();
    for (const [key, tsField] of Object.entries(rowFields)) {
      if (!tsField.optional && catalogFieldByKey.has(key) && nestedRelations[key] === undefined) {
        guaranteedOwnKeys.add(key);
      }
    }

    const schemaProps = nodeSchema["properties"];
    for (const [propName, rawPropSchema] of Object.entries(schemaProps)) {
      if (!isPlainRecord(rawPropSchema)) continue;
      const propPath = appendTrustPath(path, propName);
      const unwrappedProp = unwrapTwoBranchNullableSchema(rawPropSchema);

      const catField = catalogFieldByKey.get(propName);
      const tsField = rowFields[propName];
      if (catField && tsField && nestedRelations[propName] === undefined) {
        if (catField.array) {
          if (
            unwrappedProp["type"] === "array"
            && !isUnknownArray(unwrappedProp["prefixItems"])
            && !isUnknownArray(unwrappedProp["items"])
            && isPlainRecord(unwrappedProp["items"])
          ) {
            const itemSchema = unwrapTwoBranchNullableSchema(unwrappedProp["items"]);
            const scalarDesc = deriveScalarFieldTrust(catalogModel.name, catField, itemSchema, catalog);
            if (scalarDesc) {
              stagedEntries.set(`${propPath}/*`, scalarDesc);
            }
          }
        } else {
          const scalarDesc = deriveScalarFieldTrust(catalogModel.name, catField, unwrappedProp, catalog);
          if (scalarDesc) {
            stagedEntries.set(propPath, scalarDesc);
          }
        }
        continue;
      }

      const relField = catalogRelationByKey.get(propName);
      const relEntry = nestedRelations[propName];
      if (!relField || !relEntry) continue;
      const targetModel = activeModelByName.get(relField.typeName);
      if (!targetModel) continue;

      if (!relField.array) {
        if (unwrappedProp["type"] !== "object" || !isPlainRecord(unwrappedProp["properties"])) {
          continue;
        }
        const childStaged = new Map<string, FieldTrustDescriptor>();
        const ok = promoteRelationTargetNode(
          unwrappedProp,
          relEntry.node,
          targetModel,
          propPath,
          depth + 1,
          childStaged,
        );
        if (ok) {
          for (const [k, v] of childStaged.entries()) stagedEntries.set(k, v);
          if (!relEntry.optional) guaranteedOwnKeys.add(propName);
        }
      } else if (
        relEntry.node.kind === "empty-array"
        && unwrappedProp["type"] === "array"
      ) {
        if (!relEntry.optional) guaranteedOwnKeys.add(propName);
      } else if (
        relEntry.node.kind === "array"
        && unwrappedProp["type"] === "array"
        && !isUnknownArray(unwrappedProp["prefixItems"])
        && !isUnknownArray(unwrappedProp["items"])
        && isPlainRecord(unwrappedProp["items"])
      ) {
        const itemSchema = unwrapTwoBranchNullableSchema(unwrappedProp["items"]);
        if (itemSchema["type"] !== "object" || !isPlainRecord(itemSchema["properties"])) {
          continue;
        }
        const childStaged = new Map<string, FieldTrustDescriptor>();
        const ok = promoteRelationTargetNode(
          itemSchema,
          relEntry.node.element,
          targetModel,
          `${propPath}/*`,
          depth + 1,
          childStaged,
        );
        if (ok) {
          for (const [k, v] of childStaged.entries()) stagedEntries.set(k, v);
          if (!relEntry.optional) guaranteedOwnKeys.add(propName);
        }
      }
    }

    outPlan.set(path, {
      kind: "catalog-row",
      model: catalogModel.name,
      guaranteedOwnKeys,
    });
    for (const [k, v] of stagedEntries.entries()) {
      outPlan.set(k, v);
    }
    return true;
  };

  const promoteRelationTargetNode = (
    targetSchema: Record<string, unknown>,
    targetProv: RouteReturnProvenanceNode,
    expectedModel: CatalogModel,
    targetPath: string,
    depth: number,
    outPlan: Map<string, FieldTrustDescriptor>,
  ): boolean => {
    if (targetProv.kind === "catalog-row") {
      const resolved = resolveCatalogModel(targetProv);
      if (!resolved || resolved.name !== expectedModel.name) {
        return false;
      }
      return promoteCatalogModelProjection(
        targetSchema,
        expectedModel,
        targetProv.keyDomain,
        targetProv.fields,
        targetProv.relations ?? {},
        false,
        targetPath,
        depth,
        outPlan,
      );
    }
    if (targetProv.kind === "object") {
      const structuralRelations: Record<
        string,
        { readonly node: RouteReturnProvenanceNode; readonly nullable: boolean; readonly optional: boolean }
      > = {};
      for (const [propKey, childNode] of Object.entries(targetProv.properties)) {
        const meta = targetProv.propertyMeta?.[propKey];
        structuralRelations[propKey] = {
          node: childNode,
          nullable: meta?.nullable ?? Boolean(childNode.kind !== "sse-events" && childNode.nullable),
          optional: meta?.optional ?? false,
        };
      }
      return promoteCatalogModelProjection(
        targetSchema,
        expectedModel,
        "field",
        targetProv.fields ?? {},
        structuralRelations,
        true,
        targetPath,
        depth,
        outPlan,
      );
    }
    return false;
  };

  const visit = (
    rawNodeSchema: Record<string, unknown>,
    prov: RouteReturnProvenanceNode,
    path: string,
    depth: number,
  ): void => {
    if (depth > 8) return;
    const nodeSchema = unwrapTwoBranchNullableSchema(rawNodeSchema);

    if (prov.kind === "array") {
      if (
        nodeSchema["type"] === "array"
        && !isUnknownArray(nodeSchema["prefixItems"])
        && !isUnknownArray(nodeSchema["items"])
        && isPlainRecord(nodeSchema["items"])
      ) {
        visit(nodeSchema["items"], prov.element, `${path}/*`, depth + 1);
      }
      return;
    }

    if (prov.kind === "object") {
      if (nodeSchema["type"] === "object" && isPlainRecord(nodeSchema["properties"])) {
        const props = nodeSchema["properties"];
        for (const [propName, propProv] of Object.entries(prov.properties)) {
          const propSchema = props[propName];
          if (isPlainRecord(propSchema)) {
            visit(propSchema, propProv, appendTrustPath(path, propName), depth + 1);
          }
        }
      }
      return;
    }

    if (prov.kind === "catalog-row") {
      const catalogModel = resolveCatalogModel(prov);
      if (!catalogModel) return;
      promoteCatalogModelProjection(
        nodeSchema,
        catalogModel,
        prov.keyDomain,
        prov.fields,
        prov.relations ?? {},
        false,
        path,
        depth,
        plan,
      );
    }
  };

  visit(rawSchema, provenance, "", 0);
  return plan;
}

export function canCompileStaticResponseSerializer(
  candidate: unknown,
  seen: ReadonlySet<object> = new Set<object>(),
  allowOpaque: boolean = false,
): boolean {
  if (!isPlainRecord(candidate)) return false;
  if (seen.has(candidate)) return false;
  if (hasRuntimeCodec(candidate)) return false;
  if (isOpaqueSchemaNode(candidate)) return allowOpaque;

  for (const key of Object.keys(candidate)) {
    if (UNSUPPORTED_SERIALIZER_KEYWORDS.has(key)) return false;
  }
  if (candidate["default"] !== undefined && !isJsonSerializableValue(candidate["default"])) {
    return false;
  }
  if (typeof candidate["format"] === "string" && !SUPPORTED_STRING_FORMATS.has(candidate["format"])) {
    return false;
  }

  const nextSeen = new Set<object>(seen);
  nextSeen.add(candidate);

  if (isUnknownArray(candidate["allOf"])) {
    const merged = mergeSerializerAllOfObject(candidate);
    return merged !== undefined && canCompileStaticResponseSerializer(merged, nextSeen, allowOpaque);
  }

  if ("const" in candidate) {
    return isJsonPrimitive(candidate["const"]);
  }

  if (isUnknownArray(candidate["enum"])) {
    const vals = candidate["enum"];
    return vals.length > 0 && vals.every((v: unknown) => isJsonPrimitive(v));
  }

  if (isUnknownArray(candidate["anyOf"])) {
    const branches = candidate["anyOf"];
    if (branches.length === 0) return false;
    return branches.every((b: unknown) => {
      if (!isPlainRecord(b)) return false;
      if (b["~kind"] === "Undefined" || b["type"] === "undefined") return false;
      return canCompileStaticResponseSerializer(b, nextSeen, allowOpaque);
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
      if (isPlainRecord(items) && !canCompileStaticResponseSerializer(items, nextSeen, true)) return false;
      return prefixItems.every((el: unknown) => canCompileStaticResponseSerializer(el, nextSeen, true));
    }
    const items = candidate["items"];
    if (isUnknownArray(items)) {
      return items.length > 0 && items.every((el: unknown) => canCompileStaticResponseSerializer(el, nextSeen, true));
    }
    return isPlainRecord(items) && canCompileStaticResponseSerializer(items, nextSeen, true);
  }
  if (t === "object") {
    if (typeof candidate["minProperties"] === "number" || typeof candidate["maxProperties"] === "number") {
      return false;
    }
    const catchAllPattern = extractCatchAllPatternRecord(candidate);
    if (catchAllPattern === null) return false;
    if (catchAllPattern !== undefined && !canCompileStaticResponseSerializer(catchAllPattern, nextSeen, true)) {
      return false;
    }
    const addl = candidate["additionalProperties"];
    if (addl !== undefined && typeof addl !== "boolean") {
      if (!isPlainRecord(addl) || !canCompileStaticResponseSerializer(addl, nextSeen, true)) {
        return false;
      }
    }
    const props = candidate["properties"];
    if (props === undefined) {
      return isPlainRecord(addl) || catchAllPattern !== undefined;
    }
    if (!isPlainRecord(props)) return false;
    for (const propSchema of Object.values(props)) {
      if (!canCompileStaticResponseSerializer(propSchema, nextSeen, true)) return false;
    }
    return true;
  }

  return false;
}

interface SerializerHelperFlags {
  usesJsonStr: boolean;
  usesIsRecord: boolean;
  usesOwnKeyCount: boolean;
  usesFormatUuid: boolean;
  usesFormatEmail: boolean;
  usesFormatUri: boolean;
  usesFormatDate: boolean;
  usesFormatDateTime: boolean;
  usesFormatIpv4: boolean;
  regexDecls: Map<string, string>;
  setDecls: Map<string, string>;
}

function registerSerializerRegex(flags: SerializerHelperFlags, pattern: string): string {
  const existing = flags.regexDecls.get(pattern);
  if (existing) return existing;
  const name = `__scSerRe${String(flags.regexDecls.size)}`;
  flags.regexDecls.set(pattern, name);
  return name;
}

function registerSerializerKeySet(flags: SerializerHelperFlags, keys: readonly string[]): string {
  const signature = JSON.stringify(keys);
  const existing = flags.setDecls.get(signature);
  if (existing) return existing;
  const name = `__scSerSet${String(flags.setDecls.size)}`;
  flags.setDecls.set(signature, name);
  return name;
}

function isGuaranteedJsonSafeStringSchema(schema: Record<string, unknown>): boolean {
  const format = schema["format"];
  if (format === "uuid" || format === "date" || format === "ipv4") {
    return true;
  }
  const pattern = schema["pattern"];
  if (typeof pattern === "string" && SAFE_REGEX_CHARCLASS_PATTERN.test(pattern)) {
    return true;
  }
  return false;
}

function renderStringValidationExpr(
  varName: string,
  schema: Record<string, unknown>,
  flags: SerializerHelperFlags,
  scalarTrust?: ScalarFieldTrustDescriptor,
): string {
  const conds: string[] = [];
  if (typeof schema["minLength"] === "number" && !scalarTrust?.elideMinLength) {
    conds.push(`${varName}.length >= ${String(schema["minLength"])}`);
  }
  if (typeof schema["maxLength"] === "number" && !scalarTrust?.elideMaxLength) {
    conds.push(`${varName}.length <= ${String(schema["maxLength"])}`);
  }
  if (typeof schema["pattern"] === "string") {
    const reName = registerSerializerRegex(flags, schema["pattern"]);
    conds.push(`${reName}.test(${varName})`);
  }
  const format = schema["format"];
  if (typeof format === "string" && scalarTrust?.elideFormat !== format) {
    if (format === "uuid") {
      flags.usesFormatUuid = true;
      conds.push(`__scSerUuid.test(${varName})`);
    } else if (format === "email") {
      flags.usesFormatEmail = true;
      conds.push(`__scSerEmail.test(${varName})`);
    } else if (format === "uri" || format === "url") {
      flags.usesFormatUri = true;
      conds.push(`__scSerIsUri(${varName})`);
    } else if (format === "date") {
      flags.usesFormatDate = true;
      conds.push(`__scSerDate.test(${varName})`);
    } else if (format === "date-time") {
      flags.usesFormatDateTime = true;
      conds.push(`__scSerIsDateTime(${varName})`);
    } else if (format === "ipv4") {
      flags.usesFormatIpv4 = true;
      conds.push(`__scSerIpv4.test(${varName})`);
    }
  }
  return conds.length > 0 ? conds.join(" && ") : "true";
}

function renderNumberValidationExpr(
  varName: string,
  schema: Record<string, unknown>,
  isInteger: boolean,
  scalarTrust?: ScalarFieldTrustDescriptor,
): string {
  const conds: string[] = [
    isInteger ? `Number.isInteger(${varName})` : `Number.isFinite(${varName})`,
  ];
  if (typeof schema["minimum"] === "number" && !scalarTrust?.elideMinBound) {
    conds.push(`${varName} >= ${String(schema["minimum"])}`);
  }
  if (typeof schema["maximum"] === "number" && !scalarTrust?.elideMaxBound) {
    conds.push(`${varName} <= ${String(schema["maximum"])}`);
  }
  if (typeof schema["exclusiveMinimum"] === "number") {
    conds.push(`${varName} > ${String(schema["exclusiveMinimum"])}`);
  }
  if (typeof schema["exclusiveMaximum"] === "number") {
    conds.push(`${varName} < ${String(schema["exclusiveMaximum"])}`);
  }
  if (typeof schema["multipleOf"] === "number" && schema["multipleOf"] > 0) {
    conds.push(`(${varName} % ${String(schema["multipleOf"])}) === 0`);
  }
  return conds.join(" && ");
}

function renderNodeSerializerLines(
  inputExpr: string,
  outJsonVar: string,
  rawSchema: Record<string, unknown>,
  uid: string,
  flags: SerializerHelperFlags,
  trustPlan?: FieldTrustPlan,
  path: string = "",
): string[] {
  const schema = isUnknownArray(rawSchema["allOf"])
    ? (mergeSerializerAllOfObject(rawSchema) ?? rawSchema)
    : rawSchema;
  const lines: string[] = [];
  const trust = trustPlan?.get(path);
  const scalarTrust = trust?.kind === "catalog-scalar" ? trust : undefined;
  const rowTrust = trust?.kind === "catalog-row" ? trust : undefined;

  if (isOpaqueSchemaNode(schema)) {
    lines.push(`const ${uid}_opq: string | undefined = JSON.stringify(${inputExpr});`);
    lines.push(`if (${uid}_opq !== undefined) { ${outJsonVar} = ${uid}_opq; }`);
    return lines;
  }

  if ("const" in schema) {
    const c = schema["const"];
    const preSerialized = JSON.stringify(JSON.stringify(c));
    lines.push(
      `if (${inputExpr} === ${JSON.stringify(c)}) { ${outJsonVar} = ${preSerialized}; }`,
    );
    return lines;
  }

  if (isUnknownArray(schema["enum"])) {
    const vals = schema["enum"];
    if (
      scalarTrust?.elideEnumCheck
      && vals.every((v: unknown): v is string => typeof v === "string")
    ) {
      const zeroEscape = scalarTrust.guaranteedJsonSafeAscii === true
        || vals.every((v: string) => SAFE_ENUM_ASCII_VALUE.test(v));
      if (!zeroEscape) {
        flags.usesJsonStr = true;
      }
      const sVar = `${uid}_es`;
      const encodeExpr = zeroEscape ? `'"' + ${sVar} + '"'` : `__scSerJsonStr(${sVar})`;
      lines.push(`if (typeof ${inputExpr} === "string") {`);
      lines.push(`  const ${sVar}: string = ${inputExpr};`);
      lines.push(`  ${outJsonVar} = ${encodeExpr};`);
      lines.push(`}`);
      return lines;
    }
    const branches: string[] = [];
    for (let idx: number = 0; idx < vals.length; idx += 1) {
      const v: unknown = vals[idx];
      branches.push(
        `${inputExpr} === ${JSON.stringify(v)} ? ${JSON.stringify(JSON.stringify(v))}`,
      );
    }
    lines.push(`const ${uid}_enum: string | undefined = ${branches.join(" : ")} : undefined;`);
    lines.push(`if (${uid}_enum !== undefined) { ${outJsonVar} = ${uid}_enum; }`);
    return lines;
  }

  if (isUnknownArray(schema["anyOf"])) {
    const branches = schema["anyOf"].filter((b: unknown): b is Record<string, unknown> => isPlainRecord(b));
    if (branches.length === 2) {
      const firstBranch = branches[0]!;
      const secondBranch = branches[1]!;
      const firstIsNull = firstBranch["type"] === "null";
      const secondIsNull = secondBranch["type"] === "null";
      if (firstIsNull !== secondIsNull) {
        const nonNullBranch = firstIsNull ? secondBranch : firstBranch;
        lines.push(`if (${inputExpr} === null) {`);
        lines.push(`  ${outJsonVar} = "null";`);
        lines.push(`} else {`);
        for (const sub of renderNodeSerializerLines(
          inputExpr,
          outJsonVar,
          nonNullBranch,
          `${uid}_nn`,
          flags,
          trustPlan,
          path,
        )) {
          lines.push(`  ${sub}`);
        }
        lines.push(`}`);
        return lines;
      }
    }
    if (
      scalarTrust?.elideEnumCheck
      && branches.length > 0
      && branches.every((b) => typeof b["const"] === "string")
    ) {
      const zeroEscape = scalarTrust.guaranteedJsonSafeAscii === true
        || branches.every((b) => SAFE_ENUM_ASCII_VALUE.test(String(b["const"])));
      if (!zeroEscape) {
        flags.usesJsonStr = true;
      }
      const sVar = `${uid}_es`;
      const encodeExpr = zeroEscape ? `'"' + ${sVar} + '"'` : `__scSerJsonStr(${sVar})`;
      lines.push(`if (typeof ${inputExpr} === "string") {`);
      lines.push(`  const ${sVar}: string = ${inputExpr};`);
      lines.push(`  ${outJsonVar} = ${encodeExpr};`);
      lines.push(`}`);
      return lines;
    }
    for (let idx: number = 0; idx < branches.length; idx += 1) {
      const branch = branches[idx];
      if (!branch) continue;
      const branchLines = renderNodeSerializerLines(
        inputExpr,
        outJsonVar,
        branch,
        `${uid}_u${String(idx)}`,
        flags,
      );
      if (idx === 0) {
        lines.push(...branchLines);
      } else {
        lines.push(`if (${outJsonVar} === undefined) {`);
        for (const sub of branchLines) lines.push(`  ${sub}`);
        lines.push(`}`);
      }
    }
    return lines;
  }

  const t = schema["type"];
  if (t === "null") {
    lines.push(`if (${inputExpr} === null) { ${outJsonVar} = "null"; }`);
    return lines;
  }

  if (t === "boolean") {
    lines.push(
      `if (typeof ${inputExpr} === "boolean") { ${outJsonVar} = ${inputExpr} ? "true" : "false"; }`,
    );
    return lines;
  }

  if (t === "integer" || t === "number") {
    const nVar = `${uid}_n`;
    const checkExpr = renderNumberValidationExpr(nVar, schema, t === "integer", scalarTrust);
    lines.push(`if (typeof ${inputExpr} === "number") {`);
    lines.push(`  const ${nVar}: number = ${inputExpr};`);
    lines.push(`  if (${checkExpr}) { ${outJsonVar} = String(${nVar}); }`);
    lines.push(`}`);
    return lines;
  }

  if (t === "string") {
    const sVar = `${uid}_s`;
    const checkExpr = renderStringValidationExpr(sVar, schema, flags, scalarTrust);
    const zeroEscape = scalarTrust?.guaranteedJsonSafeAscii === true
      || (checkExpr !== "true" && isGuaranteedJsonSafeStringSchema(schema));
    if (!zeroEscape) {
      flags.usesJsonStr = true;
    }
    const encodeExpr = zeroEscape ? `'"' + ${sVar} + '"'` : `__scSerJsonStr(${sVar})`;
    lines.push(`if (typeof ${inputExpr} === "string") {`);
    lines.push(`  const ${sVar}: string = ${inputExpr};`);
    if (checkExpr === "true") {
      lines.push(`  ${outJsonVar} = ${encodeExpr};`);
    } else {
      lines.push(`  if (${checkExpr}) { ${outJsonVar} = ${encodeExpr}; }`);
    }
    if (scalarTrust?.dateEncoding !== undefined) {
      const msVar = `${uid}_ms`;
      const isoVar = `${uid}_iso`;
      const isoExpr = scalarTrust.dateEncoding === "date"
        ? `${inputExpr}.toISOString().slice(0, 10)`
        : `${inputExpr}.toISOString()`;
      const dateCheckExpr = renderStringValidationExpr(isoVar, schema, flags, {
        ...scalarTrust,
        elideFormat: scalarTrust.dateEncoding,
      });
      lines.push(`} else if (${inputExpr} instanceof Date) {`);
      lines.push(`  const ${msVar}: number = ${inputExpr}.getTime();`);
      lines.push(`  if (Number.isFinite(${msVar})) {`);
      lines.push(`    const ${isoVar}: string = ${isoExpr};`);
      if (dateCheckExpr === "true") {
        lines.push(`    ${outJsonVar} = '"' + ${isoVar} + '"';`);
      } else {
        lines.push(`    if (${dateCheckExpr}) { ${outJsonVar} = '"' + ${isoVar} + '"'; }`);
      }
      lines.push(`  }`);
    }
    lines.push(`}`);
    return lines;
  }

  if (t === "array") {
    const arrVar = `${uid}_arr`;
    const tupleSchemas = isUnknownArray(schema["prefixItems"])
      ? schema["prefixItems"].filter((el: unknown): el is Record<string, unknown> => isPlainRecord(el))
      : (isUnknownArray(schema["items"])
        ? schema["items"].filter((el: unknown): el is Record<string, unknown> => isPlainRecord(el))
        : undefined);

    if (tupleSchemas !== undefined) {
      const disallowExtra = schema["items"] === false || schema["additionalItems"] === false;
      lines.push(`if (Array.isArray(${inputExpr})) {`);
      lines.push(`  const ${arrVar}: readonly unknown[] = ${inputExpr};`);
      lines.push(`  if (${arrVar}.length >= ${String(tupleSchemas.length)}${disallowExtra ? ` && ${arrVar}.length <= ${String(tupleSchemas.length)}` : ""}) {`);
      lines.push(`    let ${uid}_buf: string = "[";`);
      lines.push(`    let ${uid}_ok: boolean = true;`);
      for (let tIdx: number = 0; tIdx < tupleSchemas.length; tIdx += 1) {
        const tSchema = tupleSchemas[tIdx];
        if (!tSchema) continue;
        const tUid = `${uid}_tup${String(tIdx)}`;
        lines.push(`    if (${uid}_ok) {`);
        lines.push(`      let ${tUid}_json: string | undefined = undefined;`);
        for (const sub of renderNodeSerializerLines(
          `${arrVar}[${String(tIdx)}]`,
          `${tUid}_json`,
          tSchema,
          tUid,
          flags,
          trustPlan,
          `${path}/${String(tIdx)}`,
        )) {
          lines.push(`      ${sub}`);
        }
        lines.push(`      if (${tUid}_json === undefined) { ${uid}_ok = false; } else {`);
        lines.push(`        ${uid}_buf += ${tIdx > 0 ? '"," + ' : ""}${tUid}_json;`);
        lines.push(`      }`);
        lines.push(`    }`);
      }
      lines.push(`    if (${uid}_ok) { ${outJsonVar} = ${uid}_buf + "]"; }`);
      lines.push(`  }`);
      lines.push(`}`);
      return lines;
    }

    const itemSchema = isPlainRecord(schema["items"]) ? schema["items"] : {};
    lines.push(`if (Array.isArray(${inputExpr})) {`);
    lines.push(`  const ${arrVar}: readonly unknown[] = ${inputExpr};`);
    const bounds: string[] = [];
    if (typeof schema["minItems"] === "number") bounds.push(`${arrVar}.length >= ${String(schema["minItems"])}`);
    if (typeof schema["maxItems"] === "number") bounds.push(`${arrVar}.length <= ${String(schema["maxItems"])}`);
    const boundCond = bounds.length > 0 ? bounds.join(" && ") : "true";
    if (boundCond !== "true") {
      lines.push(`  if (${boundCond}) {`);
    }
    const pad = boundCond !== "true" ? "    " : "  ";
    lines.push(`${pad}let ${uid}_buf: string = "[";`);
    lines.push(`${pad}let ${uid}_ok: boolean = true;`);
    if (schema["uniqueItems"] === true) {
      lines.push(`${pad}const ${uid}_seen = new Set<string>();`);
    }
    lines.push(`${pad}for (let ${uid}_i: number = 0; ${uid}_i < ${arrVar}.length; ${uid}_i += 1) {`);
    lines.push(`${pad}  const ${uid}_el: unknown = ${arrVar}[${uid}_i];`);
    lines.push(`${pad}  let ${uid}_elJson: string | undefined = undefined;`);
    for (const sub of renderNodeSerializerLines(
      `${uid}_el`,
      `${uid}_elJson`,
      itemSchema,
      `${uid}_it`,
      flags,
      trustPlan,
      `${path}/*`,
    )) {
      lines.push(`${pad}  ${sub}`);
    }
    lines.push(`${pad}  if (${uid}_elJson === undefined) { ${uid}_ok = false; break; }`);
    if (schema["uniqueItems"] === true) {
      lines.push(`${pad}  if (${uid}_seen.has(${uid}_elJson)) { ${uid}_ok = false; break; }`);
      lines.push(`${pad}  ${uid}_seen.add(${uid}_elJson);`);
    }
    lines.push(`${pad}  if (${uid}_i > 0) { ${uid}_buf += ","; }`);
    lines.push(`${pad}  ${uid}_buf += ${uid}_elJson;`);
    lines.push(`${pad}}`);
    lines.push(`${pad}if (${uid}_ok) { ${outJsonVar} = ${uid}_buf + "]"; }`);
    if (boundCond !== "true") {
      lines.push(`  }`);
    }
    lines.push(`}`);
    return lines;
  }

  if (t === "object") {
    flags.usesIsRecord = true;
    const objVar = `${uid}_obj`;
    const props = isPlainRecord(schema["properties"]) ? schema["properties"] : {};
    const propEntries = Object.entries(props).filter(
      (entry): entry is [string, Record<string, unknown>] => isPlainRecord(entry[1]),
    );
    const reqArr = schema["required"];
    const requiredSet = new Set<string>(
      isUnknownArray(reqArr) ? reqArr.filter((k: unknown): k is string => typeof k === "string") : [],
    );
    const addl = schema["additionalProperties"];
    const catchAllPattern = extractCatchAllPatternRecord(schema);
    const strictAdditional = addl === false && !catchAllPattern;
    const recordValueSchema = isPlainRecord(addl) ? addl : (catchAllPattern ?? undefined);
    const passthroughAdditional = addl === true;

    const propInfo = propEntries.map(([propName, rawPropSchema]) => {
      const hasDefault = rawPropSchema["default"] !== undefined;
      const isRequired = requiredSet.has(propName) && rawPropSchema["~kind"] !== "Optional";
      return {
        propName,
        rawPropSchema,
        hasDefault,
        isRequired,
        alwaysEmitted: hasDefault || isRequired,
      };
    });

    type CommaState = "empty" | "maybe" | "nonempty";
    const statesBefore: CommaState[] = [];
    let commaState: CommaState = "empty";
    for (const info of propInfo) {
      statesBefore.push(commaState);
      if (info.alwaysEmitted) {
        commaState = "nonempty";
      } else if (commaState === "empty") {
        commaState = "maybe";
      }
    }
    const hasExtraKeyLoop = !strictAdditional;
    const extraLoopReadsComma = hasExtraKeyLoop && (commaState === "maybe" || commaState === "empty");
    let needsCommaVar = extraLoopReadsComma;
    for (let idx = 0; idx < propInfo.length; idx += 1) {
      if (statesBefore[idx] === "maybe") needsCommaVar = true;
    }

    const canUseCatalogRopeFastPath =
      rowTrust !== undefined
      && strictAdditional
      && propEntries.length > 0
      && propEntries.every(
        ([propName, propSchema]) =>
          requiredSet.has(propName)
          && propSchema["~kind"] !== "Optional"
          && propSchema["default"] === undefined
          && rowTrust.guaranteedOwnKeys.has(propName),
      );

    lines.push(`if (__scSerIsRecord(${inputExpr})) {`);
    lines.push(`  const ${objVar}: Record<string, unknown> = ${inputExpr};`);

    if (canUseCatalogRopeFastPath) {
      lines.push(`  let ${uid}_ok: boolean = true;`);
      const ropeParts: string[] = [];
      for (let idx: number = 0; idx < propEntries.length; idx += 1) {
        const entry = propEntries[idx];
        if (!entry) continue;
        const [propName, rawPropSchema] = entry;
        const pUid = `${uid}_p${String(idx)}`;
        const keyLit = JSON.stringify(propName);
        const propPath = appendTrustPath(path, propName);
        const prefixLit = idx === 0
          ? JSON.stringify(`{${JSON.stringify(propName)}:`)
          : JSON.stringify(`,${JSON.stringify(propName)}:`);
        lines.push(`  let ${pUid}_json: string | undefined = undefined;`);
        const pad = idx === 0 ? "  " : "    ";
        if (idx > 0) {
          lines.push(`  if (${uid}_ok) {`);
        }
        lines.push(`${pad}const ${pUid}_val: unknown = ${objVar}[${keyLit}];`);
        lines.push(`${pad}if (${pUid}_val === undefined) {`);
        lines.push(`${pad}  ${uid}_ok = false;`);
        lines.push(`${pad}} else {`);
        for (const sub of renderNodeSerializerLines(
          `${pUid}_val`,
          `${pUid}_json`,
          rawPropSchema,
          pUid,
          flags,
          trustPlan,
          propPath,
        )) {
          lines.push(`${pad}  ${sub}`);
        }
        lines.push(`${pad}  if (${pUid}_json === undefined) { ${uid}_ok = false; }`);
        lines.push(`${pad}}`);
        if (idx > 0) {
          lines.push(`  }`);
        }
        ropeParts.push(`${prefixLit} + (${pUid}_json ?? "")`);
      }
      flags.usesOwnKeyCount = true;
      lines.push(
        `  if (${uid}_ok && !normalize && __scSerOwnKeyCount(${objVar}) !== ${String(propEntries.length)}) { ${uid}_ok = false; }`,
      );
      lines.push(`  if (${uid}_ok) { ${outJsonVar} = ${ropeParts.join(" + ")} + "}"; }`);
      lines.push(`}`);
      return lines;
    }

    lines.push(`  let ${uid}_buf: string = "{";`);
    if (needsCommaVar) {
      lines.push(`  let ${uid}_comma: boolean = false;`);
    }
    lines.push(`  let ${uid}_ok: boolean = true;`);
    if (strictAdditional) {
      lines.push(`  let ${uid}_knownKeys: number = 0;`);
    }

    for (let idx = 0; idx < propInfo.length; idx += 1) {
      const info = propInfo[idx];
      if (!info) continue;
      const { propName, rawPropSchema, hasDefault, isRequired, alwaysEmitted } = info;
      const pUid = `${uid}_p${String(idx)}`;
      const keyLit = JSON.stringify(propName);
      const propPath = appendTrustPath(path, propName);
      const encodedKeyColon = JSON.stringify(`${JSON.stringify(propName)}:`);
      const encodedCommaKeyColon = JSON.stringify(`,${JSON.stringify(propName)}:`);
      const before = statesBefore[idx] ?? "empty";
      const separator = before === "empty"
        ? encodedKeyColon
        : before === "nonempty"
          ? encodedCommaKeyColon
          : `(${uid}_comma ? ${encodedCommaKeyColon} : ${encodedKeyColon})`;
      const stateAfter: CommaState = alwaysEmitted
        ? "nonempty"
        : before === "nonempty" ? "nonempty" : "maybe";
      const futureRead = (idx + 1 < propInfo.length && statesBefore[idx + 1] === "maybe")
        || (extraLoopReadsComma && idx === propInfo.length - 1);
      const markComma = needsCommaVar && stateAfter === "maybe" && futureRead;
      const canElideHasOwn = rowTrust?.guaranteedOwnKeys.has(propName) === true && !strictAdditional;

      const body: string[] = [];
      if (canElideHasOwn) {
        body.push(`const ${pUid}_val: unknown = ${objVar}[${keyLit}];`);
      } else {
        body.push(`const ${pUid}_own: boolean = Object.prototype.hasOwnProperty.call(${objVar}, ${keyLit});`);
        if (strictAdditional) {
          body.push(`if (${pUid}_own) { ${uid}_knownKeys += 1; }`);
        }
        body.push(`const ${pUid}_val: unknown = ${pUid}_own ? ${objVar}[${keyLit}] : undefined;`);
      }
      body.push(`if (${pUid}_val === undefined) {`);
      if (hasDefault) {
        const preSerializedDefault = JSON.stringify(JSON.stringify(rawPropSchema["default"]));
        body.push(`  ${uid}_buf += ${separator} + ${preSerializedDefault};`);
        if (markComma) body.push(`  ${uid}_comma = true;`);
      } else if (isRequired) {
        body.push(`  ${uid}_ok = false;`);
      }
      body.push(`} else {`);
      body.push(`  let ${pUid}_json: string | undefined = undefined;`);
      for (const sub of renderNodeSerializerLines(
        `${pUid}_val`,
        `${pUid}_json`,
        rawPropSchema,
        pUid,
        flags,
        trustPlan,
        propPath,
      )) {
        body.push(`  ${sub}`);
      }
      body.push(`  if (${pUid}_json === undefined) { ${uid}_ok = false; } else {`);
      body.push(`    ${uid}_buf += ${separator} + ${pUid}_json;`);
      if (markComma) body.push(`    ${uid}_comma = true;`);
      body.push(`  }`);
      body.push(`}`);
      if (idx === 0) {
        for (const line of body) lines.push(`  ${line}`);
      } else {
        lines.push(`  if (${uid}_ok) {`);
        for (const line of body) lines.push(`    ${line}`);
        lines.push(`  }`);
      }
    }

    const extraSeparator = extraLoopReadsComma ? `(${uid}_comma ? "," : "")` : `","`;
    if (strictAdditional) {
      flags.usesOwnKeyCount = true;
      lines.push(`  if (${uid}_ok && !normalize && __scSerOwnKeyCount(${objVar}) !== ${uid}_knownKeys) { ${uid}_ok = false; }`);
    } else if (recordValueSchema) {
      flags.usesJsonStr = true;
      const setIdent = registerSerializerKeySet(flags, propEntries.map(([k]) => k));
      lines.push(`  if (${uid}_ok) {`);
      lines.push(`    for (const ${uid}_ek in ${objVar}) {`);
      lines.push(`      if (Object.hasOwn(${objVar}, ${uid}_ek) && !${setIdent}.has(${uid}_ek)) {`);
      lines.push(`        const ${uid}_ev: unknown = ${objVar}[${uid}_ek];`);
      lines.push(`        if (${uid}_ev !== undefined) {`);
      lines.push(`          let ${uid}_es: string | undefined = undefined;`);
      for (const sub of renderNodeSerializerLines(`${uid}_ev`, `${uid}_es`, recordValueSchema, `${uid}_rv`, flags)) {
        lines.push(`          ${sub}`);
      }
      lines.push(`          if (${uid}_es === undefined) { ${uid}_ok = false; break; }`);
      lines.push(`          ${uid}_buf += ${extraSeparator} + __scSerJsonStr(${uid}_ek) + ":" + ${uid}_es;`);
      if (extraLoopReadsComma) lines.push(`          ${uid}_comma = true;`);
      lines.push(`        }`);
      lines.push(`      }`);
      lines.push(`    }`);
      lines.push(`  }`);
    } else {
      flags.usesJsonStr = true;
      const setIdent = registerSerializerKeySet(flags, propEntries.map(([k]) => k));
      const condExpr = passthroughAdditional ? `${uid}_ok` : `${uid}_ok && !normalize`;
      lines.push(`  if (${condExpr}) {`);
      lines.push(`    for (const ${uid}_ek in ${objVar}) {`);
      lines.push(`      if (Object.hasOwn(${objVar}, ${uid}_ek) && !${setIdent}.has(${uid}_ek)) {`);
      lines.push(`        const ${uid}_ev: unknown = ${objVar}[${uid}_ek];`);
      lines.push(`        if (${uid}_ev !== undefined) {`);
      lines.push(`          const ${uid}_es: string | undefined = JSON.stringify(${uid}_ev);`);
      lines.push(`          if (${uid}_es !== undefined) {`);
      lines.push(`            ${uid}_buf += ${extraSeparator} + __scSerJsonStr(${uid}_ek) + ":" + ${uid}_es;`);
      if (extraLoopReadsComma) lines.push(`            ${uid}_comma = true;`);
      lines.push(`          }`);
      lines.push(`        }`);
      lines.push(`      }`);
      lines.push(`    }`);
      lines.push(`  }`);
    }

    lines.push(`  if (${uid}_ok) { ${outJsonVar} = ${uid}_buf + "}"; }`);
    lines.push(`}`);
    return lines;
  }

  return lines;
}

function renderTrustedNodeSerializerLines(
  inputExpr: string,
  outJsonVar: string,
  rawSchema: Record<string, unknown>,
  uid: string,
  flags: SerializerHelperFlags,
): string[] {
  const schema = isUnknownArray(rawSchema["allOf"])
    ? (mergeSerializerAllOfObject(rawSchema) ?? rawSchema)
    : rawSchema;
  const lines: string[] = [];

  if (isOpaqueSchemaNode(schema)) {
    lines.push(`const ${uid}_opq: string | undefined = JSON.stringify(${inputExpr});`);
    lines.push(`if (${uid}_opq !== undefined) { ${outJsonVar} = ${uid}_opq; }`);
    return lines;
  }

  if ("const" in schema) {
    const c: unknown = schema["const"];
    const preSerialized: string = JSON.stringify(JSON.stringify(c));
    lines.push(
      `if (${inputExpr} === ${JSON.stringify(c)}) { ${outJsonVar} = ${preSerialized}; }`,
    );
    return lines;
  }

  if (isUnknownArray(schema["enum"])) {
    const vals: readonly unknown[] = schema["enum"];
    if (vals.every((v: unknown): v is string => typeof v === "string")) {
      const zeroEscape: boolean = vals.every((v: string) => SAFE_ENUM_ASCII_VALUE.test(v));
      if (!zeroEscape) {
        flags.usesJsonStr = true;
      }
      const sVar: string = `${uid}_es`;
      const encodeExpr: string = zeroEscape ? `'"' + ${sVar} + '"'` : `__scSerJsonStr(${sVar})`;
      lines.push(`if (typeof ${inputExpr} === "string") {`);
      lines.push(`  const ${sVar}: string = ${inputExpr};`);
      lines.push(`  ${outJsonVar} = ${encodeExpr};`);
      lines.push(`}`);
      return lines;
    }
    if (vals.every((v: unknown): v is number => typeof v === "number")) {
      const nVar: string = `${uid}_en`;
      lines.push(`if (typeof ${inputExpr} === "number") {`);
      lines.push(`  const ${nVar}: number = ${inputExpr};`);
      lines.push(`  if (Number.isFinite(${nVar})) { ${outJsonVar} = String(${nVar}); }`);
      lines.push(`}`);
      return lines;
    }
    return renderNodeSerializerLines(inputExpr, outJsonVar, schema, uid, flags);
  }

  if (isUnknownArray(schema["anyOf"])) {
    const branches = schema["anyOf"].filter((b: unknown): b is Record<string, unknown> => isPlainRecord(b));
    if (branches.length === 2) {
      const firstBranch = branches[0];
      const secondBranch = branches[1];
      const firstIsNull: boolean = firstBranch?.["type"] === "null";
      const secondIsNull: boolean = secondBranch?.["type"] === "null";
      if (firstBranch && secondBranch && firstIsNull !== secondIsNull) {
        const nonNullBranch: Record<string, unknown> = firstIsNull ? secondBranch : firstBranch;
        lines.push(`if (${inputExpr} === null) {`);
        lines.push(`  ${outJsonVar} = "null";`);
        lines.push(`} else {`);
        for (const sub of renderTrustedNodeSerializerLines(
          inputExpr,
          outJsonVar,
          nonNullBranch,
          `${uid}_nn`,
          flags,
        )) {
          lines.push(`  ${sub}`);
        }
        lines.push(`}`);
        return lines;
      }
    }
    if (
      branches.length > 0
      && branches.every((b) => typeof b["const"] === "string")
    ) {
      const zeroEscape: boolean = branches.every((b) => SAFE_ENUM_ASCII_VALUE.test(String(b["const"])));
      if (!zeroEscape) {
        flags.usesJsonStr = true;
      }
      const sVar: string = `${uid}_es`;
      const encodeExpr: string = zeroEscape ? `'"' + ${sVar} + '"'` : `__scSerJsonStr(${sVar})`;
      lines.push(`if (typeof ${inputExpr} === "string") {`);
      lines.push(`  const ${sVar}: string = ${inputExpr};`);
      lines.push(`  ${outJsonVar} = ${encodeExpr};`);
      lines.push(`}`);
      return lines;
    }
    return renderNodeSerializerLines(inputExpr, outJsonVar, schema, uid, flags);
  }

  const t: unknown = schema["type"];
  if (t === "null") {
    lines.push(`if (${inputExpr} === null) { ${outJsonVar} = "null"; }`);
    return lines;
  }

  if (t === "boolean") {
    lines.push(
      `if (typeof ${inputExpr} === "boolean") { ${outJsonVar} = ${inputExpr} ? "true" : "false"; }`,
    );
    return lines;
  }

  if (t === "integer" || t === "number") {
    const nVar: string = `${uid}_n`;
    lines.push(`if (typeof ${inputExpr} === "number") {`);
    lines.push(`  const ${nVar}: number = ${inputExpr};`);
    lines.push(`  if (Number.isFinite(${nVar})) { ${outJsonVar} = String(${nVar}); }`);
    lines.push(`}`);
    return lines;
  }

  if (t === "string") {
    const sVar: string = `${uid}_s`;
    const zeroEscape: boolean = isGuaranteedJsonSafeStringSchema(schema);
    if (!zeroEscape) {
      flags.usesJsonStr = true;
    }
    const encodeExpr: string = zeroEscape ? `'"' + ${sVar} + '"'` : `__scSerJsonStr(${sVar})`;
    lines.push(`if (typeof ${inputExpr} === "string") {`);
    lines.push(`  const ${sVar}: string = ${inputExpr};`);
    lines.push(`  ${outJsonVar} = ${encodeExpr};`);
    lines.push(`}`);
    return lines;
  }

  if (t === "array") {
    const arrVar: string = `${uid}_arr`;
    const tupleSchemas = isUnknownArray(schema["prefixItems"])
      ? schema["prefixItems"].filter((el: unknown): el is Record<string, unknown> => isPlainRecord(el))
      : (isUnknownArray(schema["items"])
        ? schema["items"].filter((el: unknown): el is Record<string, unknown> => isPlainRecord(el))
        : undefined);

    if (tupleSchemas !== undefined) {
      lines.push(`if (Array.isArray(${inputExpr})) {`);
      lines.push(`  const ${arrVar}: readonly unknown[] = ${inputExpr};`);
      lines.push(`  if (${arrVar}.length >= ${String(tupleSchemas.length)}) {`);
      lines.push(`    let ${uid}_ok: boolean = true;`);
      const tupleParts: string[] = [];
      for (let tIdx: number = 0; tIdx < tupleSchemas.length; tIdx += 1) {
        const tSchema = tupleSchemas[tIdx];
        if (!tSchema) continue;
        const tUid: string = `${uid}_tup${String(tIdx)}`;
        lines.push(`    let ${tUid}_json: string | undefined = undefined;`);
        lines.push(`    if (${uid}_ok) {`);
        for (const sub of renderTrustedNodeSerializerLines(`${arrVar}[${String(tIdx)}]`, `${tUid}_json`, tSchema, tUid, flags)) {
          lines.push(`      ${sub}`);
        }
        lines.push(`      if (${tUid}_json === undefined) { ${uid}_ok = false; }`);
        lines.push(`    }`);
        tupleParts.push(`${tIdx === 0 ? '"["' : '","'} + (${tUid}_json ?? "")`);
      }
      if (tupleParts.length === 0) {
        lines.push(`    if (${uid}_ok) { ${outJsonVar} = "[]"; }`);
      } else {
        lines.push(`    if (${uid}_ok) { ${outJsonVar} = ${tupleParts.join(" + ")} + "]"; }`);
      }
      lines.push(`  }`);
      lines.push(`}`);
      return lines;
    }

    const itemSchema: Record<string, unknown> = isPlainRecord(schema["items"]) ? schema["items"] : {};
    lines.push(`if (Array.isArray(${inputExpr})) {`);
    lines.push(`  const ${arrVar}: readonly unknown[] = ${inputExpr};`);
    lines.push(`  let ${uid}_buf: string = "[";`);
    lines.push(`  let ${uid}_ok: boolean = true;`);
    lines.push(`  for (let ${uid}_i: number = 0; ${uid}_i < ${arrVar}.length; ${uid}_i += 1) {`);
    lines.push(`    const ${uid}_el: unknown = ${arrVar}[${uid}_i];`);
    lines.push(`    let ${uid}_elJson: string | undefined = undefined;`);
    for (const sub of renderTrustedNodeSerializerLines(
      `${uid}_el`,
      `${uid}_elJson`,
      itemSchema,
      `${uid}_it`,
      flags,
    )) {
      lines.push(`    ${sub}`);
    }
    lines.push(`    if (${uid}_elJson === undefined) { ${uid}_ok = false; break; }`);
    lines.push(`    if (${uid}_i > 0) { ${uid}_buf += ","; }`);
    lines.push(`    ${uid}_buf += ${uid}_elJson;`);
    lines.push(`  }`);
    lines.push(`  if (${uid}_ok) { ${outJsonVar} = ${uid}_buf + "]"; }`);
    lines.push(`}`);
    return lines;
  }

  if (t === "object") {
    flags.usesIsRecord = true;
    const objVar: string = `${uid}_obj`;
    const props: Record<string, unknown> = isPlainRecord(schema["properties"]) ? schema["properties"] : {};
    const propEntries = Object.entries(props).filter(
      (entry): entry is [string, Record<string, unknown>] => isPlainRecord(entry[1]),
    );
    const reqArr: unknown = schema["required"];
    const requiredSet = new Set<string>(
      isUnknownArray(reqArr) ? reqArr.filter((k: unknown): k is string => typeof k === "string") : [],
    );
    const addl: unknown = schema["additionalProperties"];
    const catchAllPattern = extractCatchAllPatternRecord(schema);
    const recordValueSchema: Record<string, unknown> | undefined =
      isPlainRecord(addl) ? addl : (catchAllPattern ?? undefined);
    const passthroughAdditional: boolean = addl === true;

    const allRequiredNoDefaults: boolean =
      propEntries.length > 0
      && recordValueSchema === undefined
      && !passthroughAdditional
      && propEntries.every(
        ([propName, propSchema]) =>
          requiredSet.has(propName)
          && propSchema["~kind"] !== "Optional"
          && propSchema["default"] === undefined,
      );

    lines.push(`if (__scSerIsRecord(${inputExpr})) {`);
    lines.push(`  const ${objVar}: Record<string, unknown> = ${inputExpr};`);

    if (allRequiredNoDefaults) {
      lines.push(`  let ${uid}_ok: boolean = true;`);
      const ropeParts: string[] = [];
      for (let idx: number = 0; idx < propEntries.length; idx += 1) {
        const entry = propEntries[idx];
        if (!entry) continue;
        const [propName, rawPropSchema] = entry;
        const pUid: string = `${uid}_p${String(idx)}`;
        const keyLit: string = JSON.stringify(propName);
        const prefixLit: string = idx === 0
          ? JSON.stringify(`{${JSON.stringify(propName)}:`)
          : JSON.stringify(`,${JSON.stringify(propName)}:`);
        lines.push(`  let ${pUid}_json: string | undefined = undefined;`);
        if (idx === 0) {
          lines.push(`  const ${pUid}_val: unknown = ${objVar}[${keyLit}];`);
          for (const sub of renderTrustedNodeSerializerLines(`${pUid}_val`, `${pUid}_json`, rawPropSchema, pUid, flags)) {
            lines.push(`  ${sub}`);
          }
          lines.push(`  if (${pUid}_json === undefined) { ${uid}_ok = false; }`);
        } else {
          lines.push(`  if (${uid}_ok) {`);
          lines.push(`    const ${pUid}_val: unknown = ${objVar}[${keyLit}];`);
          for (const sub of renderTrustedNodeSerializerLines(`${pUid}_val`, `${pUid}_json`, rawPropSchema, pUid, flags)) {
            lines.push(`    ${sub}`);
          }
          lines.push(`    if (${pUid}_json === undefined) { ${uid}_ok = false; }`);
          lines.push(`  }`);
        }
        ropeParts.push(`${prefixLit} + (${pUid}_json ?? "")`);
      }
      lines.push(`  if (${uid}_ok) { ${outJsonVar} = ${ropeParts.join(" + ")} + "}"; }`);
      lines.push(`}`);
      return lines;
    }

    lines.push(`  let ${uid}_buf: string = "{";`);
    lines.push(`  let ${uid}_comma: boolean = false;`);
    lines.push(`  let ${uid}_ok: boolean = true;`);

    for (let idx: number = 0; idx < propEntries.length; idx += 1) {
      const entry = propEntries[idx];
      if (!entry) continue;
      const [propName, rawPropSchema] = entry;
      const pUid: string = `${uid}_p${String(idx)}`;
      const keyLit: string = JSON.stringify(propName);
      const encodedKeyColon: string = JSON.stringify(`${JSON.stringify(propName)}:`);
      const encodedCommaKeyColon: string = JSON.stringify(`,${JSON.stringify(propName)}:`);
      const hasDefault: boolean = rawPropSchema["default"] !== undefined;
      const isRequired: boolean = requiredSet.has(propName) && rawPropSchema["~kind"] !== "Optional";

      lines.push(`  if (${uid}_ok) {`);
      lines.push(`    const ${pUid}_val: unknown = ${objVar}[${keyLit}];`);
      lines.push(`    if (${pUid}_val === undefined) {`);
      if (hasDefault) {
        const preSerializedDefault: string = JSON.stringify(JSON.stringify(rawPropSchema["default"]));
        lines.push(
          `      ${uid}_buf += (${uid}_comma ? ${encodedCommaKeyColon} : ${encodedKeyColon}) + ${preSerializedDefault};`,
        );
        lines.push(`      ${uid}_comma = true;`);
      } else if (isRequired) {
        lines.push(`      ${uid}_ok = false;`);
      }
      lines.push(`    } else {`);
      lines.push(`      let ${pUid}_json: string | undefined = undefined;`);
      for (const sub of renderTrustedNodeSerializerLines(
        `${pUid}_val`,
        `${pUid}_json`,
        rawPropSchema,
        pUid,
        flags,
      )) {
        lines.push(`      ${sub}`);
      }
      lines.push(`      if (${pUid}_json === undefined) { ${uid}_ok = false; } else {`);
      lines.push(
        `        ${uid}_buf += (${uid}_comma ? ${encodedCommaKeyColon} : ${encodedKeyColon}) + ${pUid}_json;`,
      );
      lines.push(`        ${uid}_comma = true;`);
      lines.push(`      }`);
      lines.push(`    }`);
      lines.push(`  }`);
    }

    if (recordValueSchema) {
      flags.usesJsonStr = true;
      const setIdent: string = registerSerializerKeySet(flags, propEntries.map(([k]) => k));
      lines.push(`  if (${uid}_ok) {`);
      lines.push(`    for (const ${uid}_ek in ${objVar}) {`);
      lines.push(`      if (Object.hasOwn(${objVar}, ${uid}_ek) && !${setIdent}.has(${uid}_ek)) {`);
      lines.push(`        const ${uid}_ev: unknown = ${objVar}[${uid}_ek];`);
      lines.push(`        if (${uid}_ev !== undefined) {`);
      lines.push(`          let ${uid}_es: string | undefined = undefined;`);
      for (const sub of renderTrustedNodeSerializerLines(`${uid}_ev`, `${uid}_es`, recordValueSchema, `${uid}_rv`, flags)) {
        lines.push(`          ${sub}`);
      }
      lines.push(`          if (${uid}_es === undefined) { ${uid}_ok = false; break; }`);
      lines.push(`          ${uid}_buf += (${uid}_comma ? "," : "") + __scSerJsonStr(${uid}_ek) + ":" + ${uid}_es;`);
      lines.push(`          ${uid}_comma = true;`);
      lines.push(`        }`);
      lines.push(`      }`);
      lines.push(`    }`);
      lines.push(`  }`);
    } else if (passthroughAdditional) {
      flags.usesJsonStr = true;
      const setIdent: string = registerSerializerKeySet(flags, propEntries.map(([k]) => k));
      lines.push(`  if (${uid}_ok) {`);
      lines.push(`    for (const ${uid}_ek in ${objVar}) {`);
      lines.push(`      if (Object.hasOwn(${objVar}, ${uid}_ek) && !${setIdent}.has(${uid}_ek)) {`);
      lines.push(`        const ${uid}_ev: unknown = ${objVar}[${uid}_ek];`);
      lines.push(`        if (${uid}_ev !== undefined) {`);
      lines.push(`          const ${uid}_es: string | undefined = JSON.stringify(${uid}_ev);`);
      lines.push(`          if (${uid}_es !== undefined) {`);
      lines.push(`            ${uid}_buf += (${uid}_comma ? "," : "") + __scSerJsonStr(${uid}_ek) + ":" + ${uid}_es;`);
      lines.push(`            ${uid}_comma = true;`);
      lines.push(`          }`);
      lines.push(`        }`);
      lines.push(`      }`);
      lines.push(`    }`);
      lines.push(`  }`);
    }

    lines.push(`  if (${uid}_ok) { ${outJsonVar} = ${uid}_buf + "}"; }`);
    lines.push(`}`);
    return lines;
  }

  return lines;
}

function assembleSerializersBlock(
  entries: readonly StaticResponseSerializerEntry[],
  options: { readonly exportFunctions: boolean; readonly includeHeader: boolean },
): string {
  const flags: SerializerHelperFlags = {
    usesJsonStr: false,
    usesIsRecord: false,
    usesOwnKeyCount: false,
    usesFormatUuid: false,
    usesFormatEmail: false,
    usesFormatUri: false,
    usesFormatDate: false,
    usesFormatDateTime: false,
    usesFormatIpv4: false,
    regexDecls: new Map<string, string>(),
    setDecls: new Map<string, string>(),
  };

  const fnKeyword = options.exportFunctions ? "export function" : "function";
  const fnBlocks: string[] = [];

  for (const entry of entries) {
    assertValidIdentifier(entry.exportName, "Response serializer exportName");
    if (!isPlainRecord(entry.schema) || !canCompileStaticResponseSerializer(entry.schema)) {
      throw new Error(`Schema for "${entry.exportName}" cannot be compiled as a static single-pass response serializer`);
    }

    const isTrusted: boolean = entry.trusted === true;
    const bodyLines = isTrusted
      ? renderTrustedNodeSerializerLines("value", "outJson", entry.schema, "r", flags)
      : renderNodeSerializerLines("value", "outJson", entry.schema, "r", flags, entry.trustPlan, "");
    const usesNormalizeParam: boolean = !isTrusted && bodyLines.some((line) => /\bnormalize\b/.test(line));
    const paramSig: string = usesNormalizeParam
      ? "value: unknown, normalize: boolean = false"
      : "value: unknown, _normalize: boolean = false";
    fnBlocks.push(
      [
        `${fnKeyword} ${entry.exportName}(${paramSig}): string | undefined {`,
        `  let outJson: string | undefined = undefined;`,
        ...bodyLines.map((l) => `  ${l}`),
        `  return outJson;`,
        `}`,
      ].join("\n"),
    );
  }

  const helpers: string[] = [];
  if (options.includeHeader) {
    helpers.push("// AUTO-GENERATED BY @supacloud/compiler (static single-pass response serializers) — DO NOT EDIT");
  }
  if (flags.usesIsRecord) {
    helpers.push(
      `function __scSerIsRecord(v: unknown): v is Record<string, unknown> {\n  return typeof v === "object" && v !== null && !Array.isArray(v);\n}`,
    );
  }
  if (flags.usesOwnKeyCount) {
    helpers.push(
      `function __scSerOwnKeyCount(v: Record<string, unknown>): number {\n  let n: number = 0;\n  for (const k in v) {\n    if (Object.hasOwn(v, k)) n += 1;\n  }\n  return n;\n}`,
    );
  }
  if (flags.usesJsonStr) {
    helpers.push(
      [
        `function __scSerJsonStr(s: string): string {`,
        `  const len: number = s.length;`,
        `  if (len > 48) return JSON.stringify(s);`,
        `  for (let i: number = 0; i < len; i += 1) {`,
        `    const c: number = s.charCodeAt(i);`,
        `    if (c === 34 || c === 92 || c < 32) return JSON.stringify(s);`,
        `  }`,
        `  return '"' + s + '"';`,
        `}`,
      ].join("\n"),
    );
  }
  if (flags.usesFormatUuid) {
    helpers.push(
      `const __scSerUuid: RegExp = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;`,
    );
  }
  if (flags.usesFormatEmail) {
    helpers.push(`const __scSerEmail: RegExp = /^[^\\s@]+@[^\\s@]+\\.[^\\s@]+$/u;`);
  }
  if (flags.usesFormatUri) {
    helpers.push(
      `function __scSerIsUri(s: string): boolean {\n  try { const u = new URL(s); return u.protocol.length > 1; } catch { return false; }\n}`,
    );
  }
  if (flags.usesFormatDate) {
    helpers.push(`const __scSerDate: RegExp = /^\\d{4}-\\d{2}-\\d{2}$/u;`);
  }
  if (flags.usesFormatDateTime) {
    helpers.push(
      `function __scSerIsDateTime(s: string): boolean {\n  return !Number.isNaN(Date.parse(s)) && s.includes("T");\n}`,
    );
  }
  if (flags.usesFormatIpv4) {
    helpers.push(
      `const __scSerIpv4: RegExp = /^(?:(?:25[0-5]|2[0-4]\\d|1\\d\\d|[1-9]?\\d)\\.){3}(?:25[0-5]|2[0-4]\\d|1\\d\\d|[1-9]?\\d)$/u;`,
    );
  }
  for (const [pattern, reName] of flags.regexDecls.entries()) {
    helpers.push(`const ${reName}: RegExp = new RegExp(${JSON.stringify(pattern)}, "u");`);
  }
  for (const [keysJson, setName] of flags.setDecls.entries()) {
    helpers.push(`const ${setName}: ReadonlySet<string> = new Set<string>(${keysJson});`);
  }

  return [...helpers, ...fnBlocks].join("\n\n") + "\n";
}

/**
 * Compile a single TypeBox / JSON Schema contract into a standalone, zero-eval,
 * strict-TypeScript single-pass JSON serializer module.
 */
export function compileStaticResponseSerializer(
  schema: TSchema,
  options: {
    readonly exportName?: string;
    readonly trusted?: boolean;
    readonly trustPlan?: FieldTrustPlan;
  } = {},
): CompiledStaticResponseSerializer {
  const exportName = options.exportName ?? "SerializeResponse";
  const code = assembleSerializersBlock(
    [
      {
        exportName,
        schema,
        ...(options.trusted !== undefined ? { trusted: options.trusted } : {}),
        ...(options.trustPlan !== undefined ? { trustPlan: options.trustPlan } : {}),
      },
    ],
    {
      exportFunctions: true,
      includeHeader: true,
    },
  );
  return { exportName, code };
}

/**
 * Render an import-free inline block of non-exported `__aotSerialize_*` functions
 * for embedding inside compiler-generated `application.ts`.
 */
export function renderInlineResponseSerializersBlock(
  entries: readonly StaticResponseSerializerEntry[],
): string {
  if (entries.length === 0) return "";
  return assembleSerializersBlock(entries, {
    exportFunctions: false,
    includeHeader: false,
  }).trimEnd();
}

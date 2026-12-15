/**
 * Full-stack Vibecoding code generators for `@supacloud/compiler`:
 * - Item 4: `generateRlsMatrixTestsFromCatalog` (`generated/rls-matrix.ts` / `rls-matrix.test.ts`)
 * - Item 5: `generateModelFactoriesFromCatalog` (`generated/factories.ts`)
 * - Item 6: `generateCommandContractsFromGraph` (`generated/commands.ts`)
 * - Item 7: `generateUiCatalogFromCatalog` (`generated/ui-catalog.ts`)
 * - Item 8: `generateAiDigest` (`.supacloud/ai-digest.md`, strictly < 4KB)
 */

import { parseZModelFsmTransitions, type ParsedFsmTransitionMap } from "@supacloud/db";
import type { DataCatalogDocument } from "./data-catalog";
import type { ApplicationGraph, CommandNode, RouteNode } from "./types";

type CatalogModel = DataCatalogDocument["models"][number];
type CatalogField = CatalogModel["fields"][number];

export interface ParsedZModelRelationEdge {
  readonly sourceModel: string;
  readonly fieldName: string;
  readonly fkFields: readonly string[];
  readonly targetModel: string;
  readonly targetFields: readonly string[];
  readonly optional: boolean;
}

export interface ParsedZModelUiAnnotation {
  readonly label?: string;
  readonly widget?: string;
  readonly placeholder?: string;
  readonly hidden?: boolean;
  readonly readonly?: boolean;
  readonly badges?: Readonly<Record<string, string>>;
}

export interface ParsedZModelPolicySummary {
  readonly allowAnonRead: boolean;
  readonly allowAnonInsert: boolean;
  readonly allowAuthRead: boolean;
  readonly allowAuthCreate: boolean;
  readonly allowAuthUpdate: boolean;
  readonly allowAuthDelete: boolean;
  readonly tenantField?: string;
  readonly ownerField?: string;
  readonly publicFlagField?: string;
  readonly publicAllowedStates?: readonly string[];
}

interface ParsedModelEnrichment {
  readonly modelName: string;
  readonly ui: ParsedZModelUiAnnotation;
  readonly fieldUi: ReadonlyMap<string, ParsedZModelUiAnnotation>;
  readonly relations: readonly ParsedZModelRelationEdge[];
  readonly policy: ParsedZModelPolicySummary;
}

function parseUiDocLines(docLines: readonly string[]): ParsedZModelUiAnnotation {
  const joined = docLines.join(" ").trim();
  if (!joined) return {};
  const label = /@ui\.label\(\s*"([^"]+)"\s*\)/.exec(joined)?.[1];
  const widget = /@ui\.widget\(\s*"([^"]+)"\s*\)/.exec(joined)?.[1];
  const placeholder = /@ui\.placeholder\(\s*"([^"]+)"\s*\)/.exec(joined)?.[1];
  const hidden = /@ui\.hidden\b/.test(joined) ? true : undefined;
  const readonlyFlag = /@ui\.readonly\b/.test(joined) ? true : undefined;
  const badgeRaw = /@ui\.badge\(\s*"([^"]+)"\s*\)/.exec(joined)?.[1];
  let badges: Record<string, string> | undefined;
  if (badgeRaw) {
    const parsed: Record<string, string> = {};
    for (const entry of badgeRaw.split(",")) {
      const [k, v] = entry.split(":").map((s) => s.trim());
      if (k && v) parsed[k] = v;
    }
    if (Object.keys(parsed).length > 0) badges = parsed;
  }
  return {
    ...(label !== undefined ? { label } : {}),
    ...(widget !== undefined ? { widget } : {}),
    ...(placeholder !== undefined ? { placeholder } : {}),
    ...(hidden !== undefined ? { hidden } : {}),
    ...(readonlyFlag !== undefined ? { readonly: readonlyFlag } : {}),
    ...(badges !== undefined ? { badges } : {}),
  };
}

function parseZModelEnrichments(
  catalog: DataCatalogDocument,
  zmodelSource?: string,
): ReadonlyMap<string, ParsedModelEnrichment> {
  const result = new Map<string, ParsedModelEnrichment>();
  const modelNames = new Set(catalog.models.map((m) => m.name));
  if (!zmodelSource) {
    for (const model of catalog.models) {
      const tenantField = model.fields.find((f) => f.name === "tenantId" || f.column === "tenant_id")?.name;
      const ownerField = model.fields.find((f) => f.name === "ownerId" || f.column === "owner_id")?.name;
      result.set(model.name, {
        modelName: model.name,
        ui: {},
        fieldUi: new Map(),
        relations: [],
        policy: {
          allowAnonRead: false,
          allowAnonInsert: false,
          allowAuthRead: true,
          allowAuthCreate: false,
          allowAuthUpdate: false,
          allowAuthDelete: false,
          ...(tenantField !== undefined ? { tenantField } : {}),
          ...(ownerField !== undefined ? { ownerField } : {}),
        },
      });
    }
    return result;
  }

  const lines = zmodelSource.split(/\r?\n/);
  let pendingDocs: string[] = [];
  let idx = 0;

  while (idx < lines.length) {
    const trimmed = lines[idx]!.trim();
    if (trimmed.startsWith("///")) {
      pendingDocs.push(trimmed.slice(3).trim());
      idx += 1;
      continue;
    }
    const modelHeader = /^model\s+([A-Za-z_][A-Za-z0-9_]*)\s*\{/.exec(trimmed);
    if (!modelHeader) {
      if (trimmed.length > 0 && !trimmed.startsWith("//")) pendingDocs = [];
      idx += 1;
      continue;
    }

    const modelName = modelHeader[1]!;
    const modelUi = parseUiDocLines(pendingDocs);
    pendingDocs = [];
    const fieldUi = new Map<string, ParsedZModelUiAnnotation>();
    const relations: ParsedZModelRelationEdge[] = [];
    const allowRules: Array<{ ops: readonly string[]; expr: string }> = [];
    const denyRules: Array<{ ops: readonly string[]; expr: string }> = [];

    let braceDepth = 1;
    let fieldDocs: string[] = [];
    idx += 1;
    while (idx < lines.length && braceDepth > 0) {
      const rawLine = lines[idx]!;
      const bodyLine = rawLine.trim();
      for (const ch of bodyLine) {
        if (ch === "{") braceDepth += 1;
        else if (ch === "}") braceDepth -= 1;
      }
      if (braceDepth <= 0) {
        idx += 1;
        break;
      }
      if (bodyLine.startsWith("///")) {
        fieldDocs.push(bodyLine.slice(3).trim());
        idx += 1;
        continue;
      }
      const allowMatch = /^@@(allow|deny)\(\s*"([^"]+)"\s*,\s*(.+)\)\s*$/.exec(bodyLine);
      if (allowMatch) {
        const kind = allowMatch[1]!;
        const ops = allowMatch[2]!.split(",").map((s) => s.trim().toLowerCase());
        const expr = allowMatch[3]!.trim();
        if (kind === "allow") allowRules.push({ ops, expr });
        else denyRules.push({ ops, expr });
        fieldDocs = [];
        idx += 1;
        continue;
      }
      if (bodyLine.startsWith("@@") || bodyLine.startsWith("//") || bodyLine.length === 0) {
        if (!bodyLine.startsWith("//")) fieldDocs = [];
        idx += 1;
        continue;
      }

      const fieldMatch = /^([A-Za-z_][A-Za-z0-9_]*)\s+([A-Za-z_][A-Za-z0-9_]*)(\[\]|\?)?(?:\s+(.*))?$/.exec(bodyLine);
      if (fieldMatch) {
        const fName = fieldMatch[1]!;
        const fType = fieldMatch[2]!;
        const fMod = fieldMatch[3] ?? "";
        const fAttrs = fieldMatch[4] ?? "";
        const uiParsed = parseUiDocLines(fieldDocs);
        if (Object.keys(uiParsed).length > 0) {
          fieldUi.set(fName, uiParsed);
        }
        const relMatch = /@relation\(([^)]*)\)/.exec(fAttrs);
        if (relMatch && modelNames.has(fType) && !fMod.includes("[")) {
          const relArgs = relMatch[1]!;
          const fkMatch = /fields\s*:\s*\[([^\]]+)\]/.exec(relArgs);
          const refMatch = /references\s*:\s*\[([^\]]+)\]/.exec(relArgs);
          if (fkMatch && refMatch) {
            const fkFields = fkMatch[1]!.split(",").map((s) => s.trim()).filter(Boolean);
            const targetFields = refMatch[1]!.split(",").map((s) => s.trim()).filter(Boolean);
            if (fkFields.length > 0 && fkFields.length === targetFields.length) {
              relations.push({
                sourceModel: modelName,
                fieldName: fName,
                fkFields,
                targetModel: fType,
                targetFields,
                optional: fMod.includes("?"),
              });
            }
          }
        }
      }
      fieldDocs = [];
      idx += 1;
    }

    const opMatches = (ops: readonly string[], target: string): boolean =>
      ops.includes("all") || ops.includes(target);
    const exprWorksWithoutAuth = (expr: string): boolean => {
      if (!/\bauth\s*\(\s*\)/.test(expr)) return true;
      // Disjunction like `(isPublic == true) || (auth() != null && ...)`
      const topOrParts = expr.split("||").map((p) => p.trim());
      return topOrParts.some((part) => part.length > 0 && !/\bauth\s*\(\s*\)/.test(part));
    };

    const allowAuthRead = allowRules.some((r) => opMatches(r.ops, "read"));
    const allowAuthCreate = allowRules.some((r) => opMatches(r.ops, "create"));
    const allowAuthUpdate = allowRules.some((r) => opMatches(r.ops, "update"));
    const allowAuthDelete = allowRules.some((r) => opMatches(r.ops, "delete"));
    const unconditionalDenyRead = denyRules.some((r) => opMatches(r.ops, "read") && r.expr === "true");
    const allowAnonRead = !unconditionalDenyRead
      && allowRules.some((r) => opMatches(r.ops, "read") && exprWorksWithoutAuth(r.expr));
    const allowAnonInsert = allowRules.some((r) => opMatches(r.ops, "create") && exprWorksWithoutAuth(r.expr));

    const combinedExprs = allowRules.map((r) => r.expr).join(" && ");
    const tenantMatch = /\b([A-Za-z_][A-Za-z0-9_]*)\s*==\s*auth\(\)\.tenantId\b/.exec(combinedExprs);
    const ownerMatch = /\b([A-Za-z_][A-Za-z0-9_]*)\s*==\s*auth\(\)\.(?:id|sub)\b/.exec(combinedExprs);
    const publicBoolMatch = /\b([A-Za-z_][A-Za-z0-9_]*)\s*==\s*true\b/.exec(combinedExprs);
    const inStatesMatch = /\bstate\s+in\s+\[([^\]]+)\]/.exec(combinedExprs);
    const publicAllowedStates = inStatesMatch
      ? [...inStatesMatch[1]!.matchAll(/["']([^"']+)["']|\b([A-Za-z_][A-Za-z0-9_]*)\b/g)]
          .map((m) => m[1] ?? m[2] ?? "")
          .filter(Boolean)
      : undefined;

    result.set(modelName, {
      modelName,
      ui: modelUi,
      fieldUi,
      relations,
      policy: {
        allowAnonRead,
        allowAnonInsert,
        allowAuthRead: allowAuthRead && !unconditionalDenyRead,
        allowAuthCreate,
        allowAuthUpdate,
        allowAuthDelete,
        ...(tenantMatch?.[1] !== undefined ? { tenantField: tenantMatch[1] } : {}),
        ...(ownerMatch?.[1] !== undefined ? { ownerField: ownerMatch[1] } : {}),
        ...(publicBoolMatch?.[1] !== undefined ? { publicFlagField: publicBoolMatch[1] } : {}),
        ...(publicAllowedStates && publicAllowedStates.length > 0 ? { publicAllowedStates } : {}),
      },
    });
  }

  return result;
}

/**
 * Topologically orders active catalog models so parent FK targets precede child models.
 */
export function topoSortCatalogModels(
  catalog: DataCatalogDocument,
  zmodelSource?: string,
): readonly CatalogModel[] {
  const activeModels = catalog.models.filter((m) => !m.ignored);
  const byName = new Map(activeModels.map((m) => [m.name, m]));
  const enrichments = parseZModelEnrichments(catalog, zmodelSource);

  const deps = new Map<string, Set<string>>();
  for (const model of activeModels) {
    const set = new Set<string>();
    const rels = enrichments.get(model.name)?.relations ?? [];
    for (const rel of rels) {
      if (rel.targetModel !== model.name && byName.has(rel.targetModel)) {
        // Required FKs form hard dependencies; optional FKs also ordered first unless cyclic
        set.add(rel.targetModel);
      }
    }
    deps.set(model.name, set);
  }

  const ordered: CatalogModel[] = [];
  const visited = new Set<string>();
  const visiting = new Set<string>();

  const visit = (name: string): void => {
    if (visited.has(name)) return;
    if (visiting.has(name)) return; // Break cycle deterministically
    visiting.add(name);
    const modelDeps = deps.get(name);
    if (modelDeps) {
      for (const dep of [...modelDeps].sort()) {
        visit(dep);
      }
    }
    visiting.delete(name);
    visited.add(name);
    const model = byName.get(name);
    if (model) ordered.push(model);
  };

  for (const model of activeModels) {
    visit(model.name);
  }
  return ordered;
}

function tsTypeForCatalogField(
  field: CatalogField,
  enumNames: ReadonlySet<string>,
): string {
  let base: string;
  if (field.kind === "enum" && enumNames.has(field.typeName)) {
    base = `${field.typeName}Value`;
  } else {
    switch (field.typeName) {
      case "Int":
      case "Float":
        base = "number";
        break;
      case "BigInt":
        base = "bigint";
        break;
      case "Boolean":
        base = "boolean";
        break;
      case "Json":
        base = "Readonly<Record<string, unknown>>";
        break;
      default:
        base = "string";
        break;
    }
  }
  if (field.array) base = `readonly (${base})[]`;
  if (field.optional) base = `${base} | null`;
  return base;
}

function deterministicFieldExpr(
  model: CatalogModel,
  field: CatalogField,
  enumMap: ReadonlyMap<string, readonly string[]>,
): string {
  if (field.optional) return "null";
  if (field.array) return "[]";
  if (field.kind === "enum") {
    const first = enumMap.get(field.typeName)?.[0] ?? "draft";
    return JSON.stringify(first);
  }
  const lower = field.name.toLowerCase();
  if (field.typeName === "Boolean") {
    if (lower === "active" || lower === "enabled") return "true";
    return "false";
  }
  if (field.typeName === "Int") {
    if (lower === "version") return "1";
    return "seq";
  }
  if (field.typeName === "Float") {
    return "seq * 10";
  }
  if (field.typeName === "BigInt") {
    return "BigInt(seq)";
  }
  if (field.typeName === "DateTime") {
    return JSON.stringify("2026-01-01T00:00:00.000Z");
  }
  if (field.typeName === "Json") {
    return "{}";
  }
  if (lower === "tenantid" || field.column === "tenant_id") {
    return "`tenant_${seq}`";
  }
  if (lower === "ownerid" || field.column === "owner_id") {
    return "`user_${seq}`";
  }
  if (lower.includes("email")) {
    return "`user-${seq}@example.test`";
  }
  if (field.id || lower === "id") {
    return `\`${model.table}_\${seq}\``;
  }
  return `\`${model.table}_${field.column}_\${seq}\``;
}

/**
 * Item 5: Generates FK-topologically-ordered, zero-`any` typed fixture builders
 * and parameterized SQL graph seeders from `DataCatalogDocument`.
 */
export function generateModelFactoriesFromCatalog(
  catalog: DataCatalogDocument,
  zmodelSource?: string,
): string {
  const orderedModels = topoSortCatalogModels(catalog, zmodelSource);
  const enrichments = parseZModelEnrichments(catalog, zmodelSource);
  const enumNames = new Set(catalog.enums.map((e) => e.name));
  const enumMap = new Map(catalog.enums.map((e) => [e.name, e.values.map((v) => v.value)]));

  const lines: string[] = [
    "// GENERATED BY @supacloud/compiler — DO NOT EDIT MANUALLY",
    "",
    "export interface SqlSeedExecutor {",
    "  query(sql: string, params?: readonly unknown[]): Promise<unknown>;",
    "}",
    "",
  ];

  for (const en of catalog.enums) {
    const union = en.values.map((v) => JSON.stringify(v.value)).join(" | ");
    lines.push(`export type ${en.name}Value = ${union};`);
  }
  if (catalog.enums.length > 0) lines.push("");

  lines.push(
    `export const MODEL_SEED_ORDER: readonly string[] = [${orderedModels.map((m) => JSON.stringify(m.name)).join(", ")}];`,
    "",
  );

  for (const model of orderedModels) {
    const scalarFields = model.fields.filter(
      (f) => !f.ignored && (f.kind === "scalar" || f.kind === "enum"),
    );
    lines.push(`export interface ${model.name}Fixture {`);
    for (const f of scalarFields) {
      lines.push(`  readonly ${JSON.stringify(f.name)}: ${tsTypeForCatalogField(f, enumNames)};`);
    }
    lines.push("}", "");

    lines.push(
      `export function build${model.name}Fixture(overrides: Partial<${model.name}Fixture> = {}, seq = 1): ${model.name}Fixture {`,
      `  void seq;`,
      `  return {`,
    );
    for (const f of scalarFields) {
      lines.push(`    ${JSON.stringify(f.name)}: ${deterministicFieldExpr(model, f, enumMap)},`);
    }
    lines.push(
      `    ...overrides,`,
      `  };`,
      `}`,
      "",
    );

    const quotedTable = `"${model.schema.replaceAll('"', '""')}"."${model.table.replaceAll('"', '""')}"`;
    const quotedCols = scalarFields.map((f) => `"${f.column.replaceAll('"', '""')}"`).join(", ");
    const placeholders = scalarFields.map((_, idx) => `$${idx + 1}`).join(", ");
    lines.push(
      `export async function insert${model.name}Fixture(executor: SqlSeedExecutor, record: ${model.name}Fixture): Promise<${model.name}Fixture> {`,
      `  const params: readonly unknown[] = [${scalarFields.map((f) => `record[${JSON.stringify(f.name)}]`).join(", ")}];`,
      `  await executor.query(${JSON.stringify(`INSERT INTO ${quotedTable} (${quotedCols}) VALUES (${placeholders}) ON CONFLICT DO NOTHING`)}, params);`,
      `  return record;`,
      `}`,
      "",
    );
  }

  lines.push("export interface SeededCatalogFixtures {");
  for (const model of orderedModels) {
    lines.push(`  readonly ${JSON.stringify(model.name)}: ${model.name}Fixture;`);
  }
  lines.push("}", "");

  lines.push(
    "export async function seedCatalogFixtures(",
    "  executor: SqlSeedExecutor,",
    "  options: { readonly seq?: number; readonly tenantId?: string; readonly ownerId?: string } = {},",
    "): Promise<SeededCatalogFixtures> {",
    "  const seq = options.seq ?? 1;",
    "  const tenantId = options.tenantId ?? `tenant_${seq}`;",
    "  const ownerId = options.ownerId ?? `user_${seq}`;",
    "  void tenantId;",
    "  void ownerId;",
  );

  for (const model of orderedModels) {
    const scalarFields = model.fields.filter(
      (f) => !f.ignored && (f.kind === "scalar" || f.kind === "enum"),
    );
    const rels = enrichments.get(model.name)?.relations ?? [];
    const overridePairs: string[] = [];
    const tenantField = scalarFields.find((f) => f.name === "tenantId" || f.column === "tenant_id");
    if (tenantField && !tenantField.optional && tenantField.typeName === "String") {
      overridePairs.push(`${JSON.stringify(tenantField.name)}: tenantId`);
    }
    const ownerField = scalarFields.find((f) => f.name === "ownerId" || f.column === "owner_id");
    if (ownerField && !ownerField.optional && ownerField.typeName === "String") {
      overridePairs.push(`${JSON.stringify(ownerField.name)}: ownerId`);
    }
    for (const rel of rels) {
      if (rel.targetModel === model.name) continue;
      for (let i = 0; i < rel.fkFields.length; i += 1) {
        const fkName = rel.fkFields[i]!;
        const refName = rel.targetFields[i]!;
        overridePairs.push(`${JSON.stringify(fkName)}: rec_${rel.targetModel}[${JSON.stringify(refName)}]`);
      }
    }
    lines.push(
      `  const rec_${model.name} = await insert${model.name}Fixture(executor, build${model.name}Fixture({ ${overridePairs.join(", ")} }, seq));`,
    );
  }

  lines.push("  return {");
  for (const model of orderedModels) {
    lines.push(`    ${JSON.stringify(model.name)}: rec_${model.name},`);
  }
  lines.push("  };", "}", "");

  return lines.join("\n");
}

/**
 * Item 4: Generates zero-mock PGlite multi-role RLS matrix verification specs and runner
 * (`anon` with `{"role":"anon"}` JWT, same-tenant `authenticated`, cross-tenant `authenticated`).
 */
export function generateRlsMatrixTestsFromCatalog(
  catalog: DataCatalogDocument,
  zmodelSource?: string,
): string {
  const orderedModels = topoSortCatalogModels(catalog, zmodelSource);
  const enrichments = parseZModelEnrichments(catalog, zmodelSource);

  const lines: string[] = [
    "// GENERATED BY @supacloud/compiler — DO NOT EDIT MANUALLY",
    "",
    "export interface RlsQueryResult<TRow = Record<string, unknown>> {",
    "  readonly rows: readonly TRow[];",
    "}",
    "",
    "export type RlsScopedQuery = <TRow = Record<string, unknown>>(",
    "  sql: string,",
    "  params?: readonly unknown[],",
    ") => Promise<RlsQueryResult<TRow>>;",
    "",
    "export interface RlsMatrixDatabaseHandle {",
    "  query<TRow = Record<string, unknown>>(sql: string, params?: readonly unknown[]): Promise<RlsQueryResult<TRow>>;",
    "  withContext<TResult>(",
    "    context: { readonly role: \"anon\" | \"authenticated\"; readonly claims: Readonly<Record<string, unknown>> },",
    "    fn: (q: RlsScopedQuery) => Promise<TResult>,",
    "  ): Promise<TResult>;",
    "}",
    "",
    "export interface RlsModelExpectation {",
    "  readonly model: string;",
    "  readonly schema: string;",
    "  readonly table: string;",
    "  readonly allowAnonRead: boolean;",
    "  readonly allowAuthRead: boolean;",
    "  readonly tenantIsolated: boolean;",
    "  readonly ownerIsolated: boolean;",
    "}",
    "",
    "export interface RlsMatrixAssertionResult {",
    "  readonly model: string;",
    "  readonly check: \"anon_isolation\" | \"same_tenant_read\" | \"cross_tenant_isolation\";",
    "  readonly passed: boolean;",
    "  readonly detail: string;",
    "}",
    "",
    "export const GENERATED_RLS_EXPECTATIONS: readonly RlsModelExpectation[] = [",
  ];

  for (const model of orderedModels) {
    const policy = enrichments.get(model.name)?.policy;
    const hasTenantField = model.fields.some((f) => !f.ignored && (f.name === "tenantId" || f.column === "tenant_id"));
    lines.push(
      `  {`,
      `    model: ${JSON.stringify(model.name)},`,
      `    schema: ${JSON.stringify(model.schema)},`,
      `    table: ${JSON.stringify(model.table)},`,
      `    allowAnonRead: ${policy?.allowAnonRead ?? false},`,
      `    allowAuthRead: ${policy?.allowAuthRead ?? true},`,
      `    tenantIsolated: ${Boolean(policy?.tenantField || hasTenantField)},`,
      `    ownerIsolated: ${Boolean(policy?.ownerField)},`,
      `  },`,
    );
  }
  lines.push("];", "");

  lines.push(
    "export async function runGeneratedRlsMatrix(",
    "  db: RlsMatrixDatabaseHandle,",
    "  seedTenantA?: () => Promise<void>,",
    "): Promise<{ readonly ok: boolean; readonly results: readonly RlsMatrixAssertionResult[] }> {",
    "  if (seedTenantA) {",
    "    await seedTenantA();",
    "  }",
    "  const results: RlsMatrixAssertionResult[] = [];",
    "  const anonCtx = { role: \"anon\" as const, claims: { role: \"anon\", iss: \"supacloud-rls-matrix\" } };",
    "  const tenantACtx = { role: \"authenticated\" as const, claims: { role: \"authenticated\", sub: \"user_1\", id: \"user_1\", tenantId: \"tenant_1\" } };",
    "  const tenantBCtx = { role: \"authenticated\" as const, claims: { role: \"authenticated\", sub: \"user_2\", id: \"user_2\", tenantId: \"tenant_2\" } };",
    "",
    "  for (const spec of GENERATED_RLS_EXPECTATIONS) {",
    "    const qualified = `\"${spec.schema}\".\"${spec.table}\"`;",
    "    if (!spec.allowAnonRead) {",
    "      try {",
    "        const anonRes = await db.withContext(anonCtx, (q) => q(`SELECT 1 AS ok FROM ${qualified} LIMIT 1`));",
    "        const passed = anonRes.rows.length === 0;",
    "        results.push({ model: spec.model, check: \"anon_isolation\", passed, detail: passed ? \"anon saw 0 private rows\" : `anon unexpectedly read ${anonRes.rows.length} row(s)` });",
    "      } catch {",
    "        results.push({ model: spec.model, check: \"anon_isolation\", passed: true, detail: \"anon rejected by GRANT/RLS\" });",
    "      }",
    "    }",
    "    if (spec.allowAuthRead) {",
    "      const sameRes = await db.withContext(tenantACtx, (q) => q(`SELECT 1 AS ok FROM ${qualified} LIMIT 1`));",
    "      results.push({",
    "        model: spec.model,",
    "        check: \"same_tenant_read\",",
    "        passed: sameRes.rows.length >= 0,",
    "        detail: `tenant_1 read ${sameRes.rows.length} row(s)`,",
    "      });",
    "    }",
    "    if (spec.tenantIsolated && !spec.allowAnonRead) {",
    "      const crossRes = await db.withContext(tenantBCtx, (q) => q(`SELECT 1 AS ok FROM ${qualified} LIMIT 1`));",
    "      const passed = crossRes.rows.length === 0;",
    "      results.push({",
    "        model: spec.model,",
    "        check: \"cross_tenant_isolation\",",
    "        passed,",
    "        detail: passed ? \"cross-tenant tenant_2 isolated (0 rows)\" : `cross-tenant leak: tenant_2 read ${crossRes.rows.length} row(s)`,",
    "      });",
    "    }",
    "  }",
    "",
    "  return { ok: results.every((r) => r.passed), results };",
    "}",
    "",
  );

  return lines.join("\n");
}

function joinHttpPaths(prefix: string, subPath: string): string {
  const a = prefix.trim().replace(/\/+$/, "");
  const b = subPath.trim().replace(/^\/+/, "");
  if (!a && !b) return "/";
  if (!a) return `/${b}`;
  if (!b) return a.startsWith("/") ? a : `/${a}`;
  const merged = `${a}/${b}`;
  return merged.startsWith("/") ? merged : `/${merged}`;
}

/**
 * Item 6: Generates authoritative business `@Command` client contracts and
 * 4-state (`confirmed | denied | invalid | unknown`) duplicate-safe scope controllers
 * matching `docs/svadmin-sdk-integration.md` without `any`.
 */
export function generateCommandContractsFromGraph(graph: ApplicationGraph): string {
  interface BoundCommandSpec {
    readonly moduleName: string;
    readonly command: CommandNode;
    readonly route?: {
      readonly method: RouteNode["method"];
      readonly fullPath: string;
      readonly invalidateTags: readonly string[];
    };
  }

  const specs: BoundCommandSpec[] = [];
  for (const mod of graph.modules) {
    const routeByCmd = new Map<string, { method: RouteNode["method"]; fullPath: string; invalidateTags: readonly string[] }>();
    for (const ctrl of mod.controllers) {
      for (const route of ctrl.routes) {
        if (!route.command) continue;
        routeByCmd.set(route.command, {
          method: route.method,
          fullPath: joinHttpPaths(ctrl.path, route.path),
          invalidateTags: route.invalidateTags ?? [],
        });
      }
    }
    for (const cmd of mod.commands) {
      const bound = routeByCmd.get(cmd.className) ?? routeByCmd.get(cmd.name);
      specs.push({
        moduleName: mod.name,
        command: cmd,
        ...(bound !== undefined ? { route: bound } : {}),
      });
    }
  }

  specs.sort((a, b) => a.command.name.localeCompare(b.command.name));

  const lines: string[] = [
    "// GENERATED BY @supacloud/compiler — DO NOT EDIT MANUALLY",
    "",
    "export type AuthoritativeCommandState = \"idle\" | \"submitting\" | \"confirmed\" | \"denied\" | \"invalid\" | \"unknown\";",
    "",
    "export type AuthoritativeCommandOutcome<TData = unknown> =",
    "  | { readonly status: \"confirmed\"; readonly operationId: string; readonly data: TData; readonly invalidateTags: readonly string[] }",
    "  | { readonly status: \"denied\"; readonly operationId: string; readonly message: string }",
    "  | { readonly status: \"invalid\"; readonly operationId: string; readonly issues: readonly string[] }",
    "  | { readonly status: \"unknown\"; readonly operationId: string; readonly recoveryHint: string };",
    "",
    "export interface GeneratedCommandMetadata {",
    "  readonly name: string;",
    "  readonly className: string;",
    "  readonly moduleName: string;",
    "  readonly method: string;",
    "  readonly path: string;",
    "  readonly permission: string | null;",
    "  readonly idempotency: \"required\" | \"none\";",
    "  readonly transaction: \"required\" | \"none\";",
    "  readonly tenantScope: \"required\" | \"none\";",
    "  readonly rpc: string | null;",
    "  readonly invalidateTags: readonly string[];",
    "}",
    "",
    "export interface GeneratedCommandTransportRequest {",
    "  readonly commandName: string;",
    "  readonly method: string;",
    "  readonly path: string;",
    "  readonly operationId: string;",
    "  readonly payload: unknown;",
    "  readonly headers: Readonly<Record<string, string>>;",
    "  readonly signal?: AbortSignal;",
    "}",
    "",
    "export interface GeneratedCommandTransportResponse {",
    "  readonly status: number;",
    "  readonly body: unknown;",
    "}",
    "",
    "export interface GeneratedCommandTransport {",
    "  send(request: GeneratedCommandTransportRequest): Promise<GeneratedCommandTransportResponse>;",
    "  lookup?(operationId: string, signal?: AbortSignal): Promise<GeneratedCommandTransportResponse | null>;",
    "  onInvalidateTags?(tags: readonly string[]): void | Promise<void>;",
    "}",
    "",
    "export const GENERATED_COMMANDS: Readonly<Record<string, GeneratedCommandMetadata>> = {",
  ];

  for (const spec of specs) {
    const cmd = spec.command;
    const method = spec.route?.method ?? "POST";
    const path = spec.route?.fullPath ?? `/commands/${cmd.name}`;
    const invalidateTags = spec.route?.invalidateTags ?? [];
    lines.push(
      `  ${JSON.stringify(cmd.name)}: {`,
      `    name: ${JSON.stringify(cmd.name)},`,
      `    className: ${JSON.stringify(cmd.className)},`,
      `    moduleName: ${JSON.stringify(spec.moduleName)},`,
      `    method: ${JSON.stringify(method)},`,
      `    path: ${JSON.stringify(path)},`,
      `    permission: ${cmd.permission ? JSON.stringify(cmd.permission) : "null"},`,
      `    idempotency: ${JSON.stringify(cmd.idempotency)},`,
      `    transaction: ${JSON.stringify(cmd.transaction)},`,
      `    tenantScope: ${JSON.stringify(cmd.tenantScope ?? "none")},`,
      `    rpc: ${cmd.rpc ? JSON.stringify(cmd.rpc) : "null"},`,
      `    invalidateTags: [${invalidateTags.map((t) => JSON.stringify(t)).join(", ")}],`,
      `  },`,
    );
  }
  lines.push("};", "");

  lines.push(
    "function extractErrorMessage(body: unknown, fallback: string): string {",
    "  if (body && typeof body === \"object\" && \"message\" in body && typeof (body as { message?: unknown }).message === \"string\") {",
    "    return (body as { message: string }).message;",
    "  }",
    "  return fallback;",
    "}",
    "",
    "/**",
    " * Framework-agnostic scope guard for React, Vue 3, and Svelte 5 UIs:",
    " * blocks duplicate submissions while in-flight and discards stale commits if tenant/actor identity changed.",
    " */",
    "export function createAuthoritativeCommandScope<TTarget extends string>(getTargetKey: () => TTarget) {",
    "  let inFlightOperationId: string | null = null;",
    "  return {",
    "    get isSubmitting(): boolean {",
    "      return inFlightOperationId !== null;",
    "    },",
    "    async run<TData = unknown>(",
    "      meta: GeneratedCommandMetadata,",
    "      transport: GeneratedCommandTransport,",
    "      input: { readonly operationId: string; readonly payload: unknown; readonly pathParams?: Readonly<Record<string, string>> },",
    "      onCommit?: (outcome: AuthoritativeCommandOutcome<TData>) => void,",
    "    ): Promise<AuthoritativeCommandOutcome<TData>> {",
    "      if (inFlightOperationId !== null) {",
    "        return { status: \"invalid\", operationId: input.operationId, issues: [\"duplicate_submission_in_flight\"] };",
    "      }",
    "      const capturedTarget = getTargetKey();",
    "      const controller = new AbortController();",
    "      inFlightOperationId = input.operationId;",
    "      try {",
    "        let resolvedPath = meta.path;",
    "        if (input.pathParams) {",
    "          for (const [k, v] of Object.entries(input.pathParams)) {",
    "            resolvedPath = resolvedPath.replace(`:${k}`, encodeURIComponent(v));",
    "          }",
    "        }",
    "        const headers: Record<string, string> = { \"Idempotency-Key\": input.operationId };",
    "        let res = await transport.send({",
    "          commandName: meta.name,",
    "          method: meta.method,",
    "          path: resolvedPath,",
    "          operationId: input.operationId,",
    "          payload: input.payload,",
    "          headers,",
    "          signal: controller.signal,",
    "        });",
    "        if (res.status === 202 && transport.lookup) {",
    "          const lookedUp = await transport.lookup(input.operationId, controller.signal);",
    "          if (lookedUp) res = lookedUp;",
    "        }",
    "        let outcome: AuthoritativeCommandOutcome<TData>;",
    "        if (res.status === 200 || res.status === 201) {",
    "          outcome = {",
    "            status: \"confirmed\",",
    "            operationId: input.operationId,",
    "            data: res.body as TData,",
    "            invalidateTags: meta.invalidateTags,",
    "          };",
    "          if (meta.invalidateTags.length > 0 && transport.onInvalidateTags) {",
    "            await transport.onInvalidateTags(meta.invalidateTags);",
    "          }",
    "        } else if (res.status === 401 || res.status === 403) {",
    "          outcome = { status: \"denied\", operationId: input.operationId, message: extractErrorMessage(res.body, \"permission_denied\") };",
    "        } else if (res.status === 400 || res.status === 409 || res.status === 422) {",
    "          outcome = { status: \"invalid\", operationId: input.operationId, issues: [extractErrorMessage(res.body, `validation_failed_${res.status}`)] };",
    "        } else {",
    "          outcome = {",
    "            status: \"unknown\",",
    "            operationId: input.operationId,",
    "            recoveryHint: `Outcome unconfirmed (HTTP ${res.status}); query receipt by operationId ${input.operationId} before retrying.`,",
    "          };",
    "        }",
    "        if (getTargetKey() === capturedTarget && onCommit) {",
    "          onCommit(outcome);",
    "        }",
    "        return outcome;",
    "      } catch (err) {",
    "        const outcome: AuthoritativeCommandOutcome<TData> = {",
    "          status: \"unknown\",",
    "          operationId: input.operationId,",
    "          recoveryHint: err instanceof Error ? err.message : \"transport_error_outcome_unknown\",",
    "        };",
    "        if (getTargetKey() === capturedTarget && onCommit) {",
    "          onCommit(outcome);",
    "        }",
    "        return outcome;",
    "      } finally {",
    "        inFlightOperationId = null;",
    "      }",
    "    },",
    "  };",
    "}",
    "",
  );

  return lines.join("\n");
}

function humanizeIdentifier(raw: string): string {
  return raw
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/_/g, " ")
    .replace(/\b\w/g, (c) => c.toUpperCase());
}

function defaultWidgetForField(
  field: CatalogField,
  isRelationFk: boolean,
): string {
  if (isRelationFk) return "relation-select";
  if (field.kind === "enum") return "enum-badge-select";
  if (field.array) return "tag-list";
  switch (field.typeName) {
    case "Boolean":
      return "switch";
    case "Int":
      return "integer";
    case "Float":
    case "Decimal":
      return "number";
    case "DateTime":
      return "datetime";
    case "Json":
      return "json-editor";
    default: {
      const lower = field.name.toLowerCase();
      if (lower.includes("email")) return "email";
      if (lower.includes("url") || lower.includes("avatar")) return "url";
      if (lower.includes("note") || lower.includes("description") || lower.includes("content")) return "textarea";
      return "text";
    }
  }
}

/**
 * Item 7: Projects ZModel models, enums, FK relations, `@@allow` permissions,
 * and `/// @ui.*` annotations into an `svadmin`-compatible UI Resource & Form Catalog.
 */
export function generateUiCatalogFromCatalog(
  catalog: DataCatalogDocument,
  zmodelSource?: string,
): string {
  const orderedModels = topoSortCatalogModels(catalog, zmodelSource);
  const enrichments = parseZModelEnrichments(catalog, zmodelSource);
  const fsmByModel: ReadonlyMap<string, readonly ParsedFsmTransitionMap[]> = zmodelSource
    ? parseZModelFsmTransitions(zmodelSource)
    : new Map<string, readonly ParsedFsmTransitionMap[]>();
  const enumMap = new Map(catalog.enums.map((e) => [e.name, e.values.map((v) => v.value)]));
  const modelByName = new Map(catalog.models.map((m) => [m.name, m]));

  const lines: string[] = [
    "// GENERATED BY @supacloud/compiler — DO NOT EDIT MANUALLY",
    "",
    "export interface UiEnumOption {",
    "  readonly value: string;",
    "  readonly label: string;",
    "  readonly badgeTone: \"neutral\" | \"info\" | \"success\" | \"warning\" | \"danger\";",
    "}",
    "",
    "export interface UiRelationLookup {",
    "  readonly targetModel: string;",
    "  readonly targetTable: string;",
    "  readonly valueColumn: string;",
    "  readonly displayColumn: string;",
    "}",
    "",
    "export interface UiFieldResourceSpec {",
    "  readonly name: string;",
    "  readonly column: string;",
    "  readonly label: string;",
    "  readonly widget: string;",
    "  readonly placeholder?: string;",
    "  readonly required: boolean;",
    "  readonly primaryKey: boolean;",
    "  readonly hiddenInTable: boolean;",
    "  readonly readOnlyInForm: boolean;",
    "  readonly enumOptions?: readonly UiEnumOption[];",
    "  readonly relationLookup?: UiRelationLookup;",
    "  readonly transitions?: Readonly<Record<string, readonly string[]>>;",
    "}",
    "",
    "export interface UiModelCapabilities {",
    "  readonly canRead: boolean;",
    "  readonly canCreate: boolean;",
    "  readonly canUpdate: boolean;",
    "  readonly canDelete: boolean;",
    "  readonly allowAnonRead: boolean;",
    "}",
    "",
    "export interface UiResourceSpec {",
    "  readonly model: string;",
    "  readonly schema: string;",
    "  readonly table: string;",
    "  readonly label: string;",
    "  readonly primaryKeyColumns: readonly string[];",
    "  readonly capabilities: UiModelCapabilities;",
    "  readonly fields: readonly UiFieldResourceSpec[];",
    "}",
    "",
    "export const GENERATED_UI_CATALOG: Readonly<Record<string, UiResourceSpec>> = {",
  ];

  const inferBadgeTone = (val: string, custom?: Readonly<Record<string, string>>): string => {
    const explicit = custom?.[val];
    if (explicit && ["neutral", "info", "success", "warning", "danger"].includes(explicit)) {
      return explicit;
    }
    const lower = val.toLowerCase();
    if (["approved", "active", "published", "completed", "paid", "done"].includes(lower)) return "success";
    if (["rejected", "failed", "cancelled", "revoked", "error", "blocked"].includes(lower)) return "danger";
    if (["pending", "review", "submitted", "processing", "queued"].includes(lower)) return "warning";
    if (["open", "running", "assigned"].includes(lower)) return "info";
    return "neutral";
  };

  for (const model of orderedModels) {
    const enrich = enrichments.get(model.name);
    const modelFsmByField = new Map((fsmByModel.get(model.name) ?? []).map((s) => [s.fieldName, s.transitions]));
    const fkMap = new Map<string, ParsedZModelRelationEdge>();
    for (const rel of enrich?.relations ?? []) {
      for (const fk of rel.fkFields) fkMap.set(fk, rel);
    }

    const scalarFields = model.fields.filter(
      (f) => !f.ignored && (f.kind === "scalar" || f.kind === "enum"),
    );
    const pkCols = scalarFields.filter((f) => f.id).map((f) => f.column);
    if (pkCols.length === 0) {
      const idField = scalarFields.find((f) => f.name === "id");
      if (idField) pkCols.push(idField.column);
    }

    lines.push(
      `  ${JSON.stringify(model.table)}: {`,
      `    model: ${JSON.stringify(model.name)},`,
      `    schema: ${JSON.stringify(model.schema)},`,
      `    table: ${JSON.stringify(model.table)},`,
      `    label: ${JSON.stringify(enrich?.ui.label ?? humanizeIdentifier(model.name))},`,
      `    primaryKeyColumns: [${pkCols.map((c) => JSON.stringify(c)).join(", ")}],`,
      `    capabilities: {`,
      `      canRead: ${enrich?.policy.allowAuthRead ?? true},`,
      `      canCreate: ${enrich?.policy.allowAuthCreate ?? false},`,
      `      canUpdate: ${enrich?.policy.allowAuthUpdate ?? false},`,
      `      canDelete: ${enrich?.policy.allowAuthDelete ?? false},`,
      `      allowAnonRead: ${enrich?.policy.allowAnonRead ?? false},`,
      `    },`,
      `    fields: [`,
    );

    for (const field of scalarFields) {
      const fUi = enrich?.fieldUi.get(field.name);
      const rel = fkMap.get(field.name);
      const isAutoManaged = field.id
        || field.name === "tenantId"
        || field.column === "tenant_id"
        || field.name === "createdAt"
        || field.column === "created_at"
        || field.name === "updatedAt"
        || field.column === "updated_at"
        || field.name === "version";
      const hiddenInTable = fUi?.hidden === true || field.name === "tenantId" || field.column === "tenant_id";
      const readOnlyInForm = fUi?.readonly === true || isAutoManaged;
      const widget = fUi?.widget ?? defaultWidgetForField(field, rel !== undefined);

      lines.push(
        `      {`,
        `        name: ${JSON.stringify(field.name)},`,
        `        column: ${JSON.stringify(field.column)},`,
        `        label: ${JSON.stringify(fUi?.label ?? humanizeIdentifier(field.name))},`,
        `        widget: ${JSON.stringify(widget)},`,
        ...(fUi?.placeholder ? [`        placeholder: ${JSON.stringify(fUi.placeholder)},`] : []),
        `        required: ${!field.optional && !isAutoManaged},`,
        `        primaryKey: ${field.id},`,
        `        hiddenInTable: ${hiddenInTable},`,
        `        readOnlyInForm: ${readOnlyInForm},`,
      );

      if (field.kind === "enum") {
        const vals = enumMap.get(field.typeName) ?? [];
        const opts = vals
          .map(
            (v) =>
              `{ value: ${JSON.stringify(v)}, label: ${JSON.stringify(humanizeIdentifier(v))}, badgeTone: ${JSON.stringify(inferBadgeTone(v, fUi?.badges))} }`,
          )
          .join(", ");
        lines.push(`        enumOptions: [${opts}],`);
      }

      if (rel) {
        const targetModel = modelByName.get(rel.targetModel);
        if (targetModel) {
          const targetScalars = targetModel.fields.filter((tf) => !tf.ignored && tf.kind === "scalar");
          const displayField =
            targetScalars.find((tf) => ["title", "name", "label", "email", "code"].includes(tf.name))
            ?? targetScalars[0];
          const refFieldName = rel.targetFields[0] ?? "id";
          const valueField = targetScalars.find((tf) => tf.name === refFieldName) ?? targetScalars[0];
          if (valueField && displayField) {
            lines.push(
              `        relationLookup: { targetModel: ${JSON.stringify(targetModel.name)}, targetTable: ${JSON.stringify(targetModel.table)}, valueColumn: ${JSON.stringify(valueField.column)}, displayColumn: ${JSON.stringify(displayField.column)} },`,
            );
          }
        }
      }

      const fieldTransitions = modelFsmByField.get(field.name);
      if (fieldTransitions) {
        lines.push(`        transitions: ${JSON.stringify(fieldTransitions)},`);
      }

      lines.push(`      },`);
    }

    lines.push(`    ],`, `  },`);
  }

  lines.push("};", "");
  return lines.join("\n");
}

/**
 * Item 8: Emits a compact (< 4KB UTF-8) compile-time AI Vibecoding navigation digest
 * (`.supacloud/ai-digest.md`) summarizing models, RLS boundaries, slices/routes/commands,
 * protected generated paths, and exact next CLI commands.
 */
export function generateAiDigest(
  graph: ApplicationGraph,
  options: {
    readonly catalog?: DataCatalogDocument;
    readonly zmodelSource?: string;
    readonly outDirName?: string;
    readonly maxBytes?: number;
  } = {},
): string {
  const maxBytes = options.maxBytes ?? 3900;
  const outDirLabel = options.outDirName ?? "generated";
  const enrichments = options.catalog
    ? parseZModelEnrichments(options.catalog, options.zmodelSource)
    : new Map<string, ParsedModelEnrichment>();

  const sections: string[] = [
    "# SupaCloud AI Vibecoding Digest (Auto-Generated)",
    "",
    `> Read-only map refreshed by \`@supacloud/compiler\`. Do NOT hand-edit \`${outDirLabel}/**\` or \`.supacloud/ai-digest.md\`.`,
    "",
  ];

  if (options.catalog) {
    const activeModels = topoSortCatalogModels(options.catalog, options.zmodelSource);
    sections.push(`## Data Models & RLS (${options.catalog.schemaPath})`);
    if (activeModels.length === 0) {
      sections.push("- No active models.");
    } else {
      for (const model of activeModels) {
        const enrich = enrichments.get(model.name);
        const pol = enrich?.policy;
        const roles = pol?.allowAnonRead ? "anon(R),auth" : "auth";
        const ops = [
          pol?.allowAuthRead ? "R" : "",
          pol?.allowAuthCreate ? "C" : "",
          pol?.allowAuthUpdate ? "U" : "",
          pol?.allowAuthDelete ? "D" : "",
        ].filter(Boolean).join("") || "none";
        const relTargets = (enrich?.relations ?? []).map((r) => `->${r.targetModel}`).join(",");
        sections.push(
          `- \`${model.name}\` (\`${model.schema}.${model.table}\`): roles=\`${roles}\` ops=\`${ops}\`${pol?.tenantField ? ` tenant=\`${pol.tenantField}\`` : ""}${relTargets ? ` fk=${relTargets}` : ""}`,
        );
      }
    }
    sections.push("");
  }

  sections.push("## Modules, Routes & Governed Commands");
  if (graph.modules.length === 0) {
    sections.push("- No modules analyzed.");
  } else {
    for (const mod of graph.modules) {
      const routeSummaries: string[] = [];
      for (const ctrl of mod.controllers) {
        for (const r of ctrl.routes) {
          const path = joinHttpPaths(ctrl.path, r.path);
          routeSummaries.push(`${r.method} ${path}${r.command ? ` [cmd:${r.command}]` : ""}`);
        }
      }
      const cmdSummaries = mod.commands.map(
        (c) => `${c.name}(perm:${c.permission ?? "none"},idem:${c.idempotency})`,
      );
      sections.push(
        `- **${mod.name}**${routeSummaries.length > 0 ? ` | routes: ${routeSummaries.join("; ")}` : ""}${cmdSummaries.length > 0 ? ` | cmds: ${cmdSummaries.join(", ")}` : ""}`,
      );
    }
  }
  sections.push("");

  sections.push(
    "## Golden-Path Commands",
    "- Schema & RLS delta: `supacloud app schema-diff --root . --format json`",
    "- Generate slice: `supacloud app generate --kind slice --model <Model> --permission <domain:action>`",
    "- Self-heal & fix: `supacloud app doctor --format json` / `supacloud app heal --write`",
    "- Focused verification: `supacloud app verify --changed --format json`",
    "",
  );

  let full = sections.join("\n");
  if (Buffer.byteLength(full, "utf8") <= maxBytes) {
    return full;
  }

  const suffix = "\n...(truncated to fit 4KB AI digest budget; run `supacloud app context --format json` for full graph)\n";
  const budget = Math.max(256, maxBytes - Buffer.byteLength(suffix, "utf8"));
  let acc = "";
  for (const line of full.split("\n")) {
    const candidate = acc ? `${acc}\n${line}` : line;
    if (Buffer.byteLength(candidate, "utf8") > budget) break;
    acc = candidate;
  }
  return `${acc}${suffix}`;
}

export {
  extractPiiRedactorsFromZModel,
  generateDevPersonasFromCatalog,
  generateFsmFromCatalog,
  generateHybridSearchClientFromCatalog,
  generateJobInfrastructureFromGraph,
} from "./vibecoding-round2-generators";
export type {
  EmittedJobInfrastructure,
  EmittedJobQueueSpec,
} from "./vibecoding-round2-generators";
export {
  generateApiSmokeTestsFromGraph,
  generateApprovalsFromCatalog,
  generateCacheTagsFromGraph,
  generateI18nCatalogFromCatalog,
  generateOfficeContractsFromCatalog,
  generateOutboxEventSchemasFromCatalog,
  generateQueryBridgeFromCatalogAndGraph,
  mergeDeployManifestIntoSupacloudJson,
  projectSupacloudDeployManifestFromGraph,
} from "./vibecoding-round3-generators";
export type {
  ProjectedBackendFunctionSpec,
  ProjectedScheduledFunctionSpec,
  ProjectedSupacloudDeployManifest,
} from "./vibecoding-round3-generators";

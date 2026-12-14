import { existsSync } from "node:fs";
import { readFile, rm, writeFile } from "node:fs/promises";
import { join, relative, resolve } from "node:path";
import {
    compileDataCatalog,
    emitCatalogGrants,
    extractPredicateColumnsFromRlsExpr,
    generateModelSchemasFromCatalog,
    generateTypedCommandTxFromCatalog,
    type DataCatalogDocument,
} from "@supacloud/compiler";
import {
    type FrontendFramework,
    type SliceIncomingRelationSpec,
    type SliceOutgoingRelationSpec,
    type SliceUiFieldSpec,
    UI_PRIMITIVES_SOURCE,
    buildSliceUiFile,
    buildSliceUiTestFile,
    detectProjectFrontendFramework,
    resolveFrontendFramework,
} from "./app-frontend-templates";

export const DEFAULT_SLICE_OPERATIONS = ["list", "detail", "create", "approve"] as const;
export const SLICE_OPERATIONS = ["list", "detail", "create", "update", "delete", "approve"] as const;
export type SliceOperation = (typeof SLICE_OPERATIONS)[number];

export interface ModelForeignKeySpec {
    readonly columns: readonly string[];
    readonly refSchema: string;
    readonly refTable: string;
    readonly refColumns: readonly string[];
}

export interface SliceGeneratorInput {
    readonly root: string;
    readonly zmodelPath?: string;
    readonly model: string;
    readonly name?: string;
    readonly dir?: string;
    readonly outDir?: string;
    readonly permission: string;
    readonly readPermission?: string;
    readonly rpc?: string;
    readonly ops?: readonly SliceOperation[];
    readonly frontend?: FrontendFramework;
    readonly storageBucket?: string;
    readonly withRelations?: boolean;
    readonly simpleReads?: boolean;
    readonly compact?: boolean;
}

export interface SliceScaffoldWrite {
    readonly path: string;
    readonly content: string;
    readonly overwrite?: boolean;
}

export interface SliceScaffoldResult {
    readonly slug: string;
    readonly className: string;
    readonly modelName: string;
    readonly modelSchema: string;
    readonly modelTable: string;
    readonly modulePath: string;
    readonly moduleSymbol: string;
    readonly files: readonly SliceScaffoldWrite[];
    readonly migrationCandidatePath: string;
    readonly frontendPanelPath?: string;
    readonly ops: readonly SliceOperation[];
    readonly modelFields: readonly string[];
    readonly storageBucket?: string;
}

type CatalogModel = DataCatalogDocument["models"][number];
type CatalogField = CatalogModel["fields"][number];

export const SYSTEM_CREATE_EXCLUDED = new Set([
    "tenantId",
    "tenant_id",
    "ownerId",
    "owner_id",
    "state",
    "status",
    "version",
    "createdAt",
    "created_at",
    "updatedAt",
    "updated_at",
    "deletedAt",
    "deleted_at",
]);

export function pascalCase(value: string): string {
    return value
        .split(/[^A-Za-z0-9]+/)
        .filter(Boolean)
        .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
        .join("");
}

export function camelCase(value: string): string {
    const p = pascalCase(value);
    return p ? p.charAt(0).toLowerCase() + p.slice(1) : "";
}

export function upperSnake(value: string): string {
    return value
        .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
        .replace(/[^A-Za-z0-9]+/g, "_")
        .replace(/^_+|_+$/g, "")
        .toUpperCase();
}

export function pluralizeModelSlug(modelName: string): string {
    const kebab = modelName
        .replace(/([a-z0-9])([A-Z])/g, "$1-$2")
        .replace(/[^A-Za-z0-9]+/g, "-")
        .replace(/^-+|-+$/g, "")
        .toLowerCase();
    if (!kebab) return "items";
    if (kebab.endsWith("y") && !/[aeiou]y$/.test(kebab)) {
        return `${kebab.slice(0, -1)}ies`;
    }
    if (/(s|x|z|ch|sh)$/.test(kebab)) {
        return `${kebab}es`;
    }
    return `${kebab}s`;
}

export function parseSliceOperations(raw?: string): SliceOperation[] {
    if (raw === undefined || raw.trim() === "") {
        return [...DEFAULT_SLICE_OPERATIONS];
    }
    const allowed = new Set<string>(SLICE_OPERATIONS);
    const parsed: SliceOperation[] = [];
    for (const entry of raw.split(",")) {
        const op = entry.trim();
        if (!op) continue;
        if (!allowed.has(op)) {
            throw new Error(
                `Invalid slice operation ${JSON.stringify(op)}; expected comma-separated subset of: ${SLICE_OPERATIONS.join(", ")}`,
            );
        }
        const typed = op as SliceOperation;
        if (!parsed.includes(typed)) parsed.push(typed);
    }
    if (parsed.length === 0) {
        throw new Error(`--ops must select at least one operation (${SLICE_OPERATIONS.join(", ")})`);
    }
    return parsed;
}

export function safeRelativeInsideRoot(root: string, relPath: string, label: string): { abs: string; rel: string } {
    const normalizedRoot = resolve(root);
    const abs = resolve(normalizedRoot, relPath);
    const rel = relative(normalizedRoot, abs).replaceAll("\\", "/");
    if (!rel || rel === ".." || rel.startsWith("../") || rel.startsWith("/")) {
        throw new Error(`${label} must stay inside the project root: ${relPath}`);
    }
    return { abs, rel };
}

export function sqlTypeForField(field: CatalogField): string {
    if (field.kind === "enum") return "text";
    switch (field.typeName) {
        case "Int":
            return "integer";
        case "BigInt":
            return "bigint";
        case "Float":
            return "double precision";
        case "Decimal":
            return "numeric";
        case "Boolean":
            return "boolean";
        case "DateTime":
            return "timestamptz";
        case "Json":
            return "jsonb";
        case "Bytes":
            return "bytea";
        default:
            return "text";
    }
}

export function defaultLiteralForField(field: CatalogField, enumValues: ReadonlyMap<string, readonly string[]>): string {
    if (field.optional) return "null";
    if (field.array) return "[]";
    if (field.kind === "enum") {
        const first = enumValues.get(field.typeName)?.[0] ?? "draft";
        return JSON.stringify(first);
    }
    switch (field.typeName) {
        case "Int":
        case "Float":
            return "1";
        case "Boolean":
            return "false";
        case "Json":
            return "{}";
        case "DateTime":
            return JSON.stringify("2026-01-01T00:00:00.000Z");
        case "Decimal":
            return JSON.stringify("100.00");
        case "BigInt":
            return JSON.stringify("1");
        case "Bytes":
            return JSON.stringify("AQID");
        default:
            return JSON.stringify(`sample-${field.name}`);
    }
}

export function extractCompoundIdFields(zmodelSource: string, modelName: string): readonly string[] {
    const escaped = modelName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const match = new RegExp(`(?:^|\\n)\\s*model\\s+${escaped}\\s*\\{`).exec(zmodelSource);
    if (!match) return [];
    const openIdx = match.index + match[0].length - 1;
    const span = findBalancedSpan(zmodelSource, openIdx, "{", "}");
    if (!span) return [];
    const body = zmodelSource.slice(span.start + 1, span.end);
    const idMatch = /@@id\s*\(\s*\[([^\]]+)\]/.exec(body);
    if (!idMatch?.[1]) return [];
    return idMatch[1]
        .split(",")
        .map((entry) => entry.trim().replace(/[:\s].*$/, ""))
        .filter((entry) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(entry));
}

export function defaultSqlExprForField(field: CatalogField, enumValues: ReadonlyMap<string, readonly string[]>): string {
    if (field.optional) return "";
    if (field.name === "createdAt" || field.name === "created_at" || field.name === "updatedAt" || field.name === "updated_at") {
        if (field.typeName === "DateTime" && !field.array) return " default now()";
    }
    if (field.name === "version" && field.typeName === "Int" && !field.array) {
        return " default 1";
    }
    if ((field.name === "state" || field.name === "status") && !field.array) {
        const draft = field.kind === "enum"
            ? (enumValues.get(field.typeName)?.[0] ?? "draft")
            : "draft";
        return ` default '${draft.replaceAll("'", "''")}'`;
    }
    return "";
}

export function extractModelForeignKeys(
    zmodelSource: string,
    catalog: DataCatalogDocument,
    modelName: string,
): readonly ModelForeignKeySpec[] {
    const model = catalog.models.find((m) => !m.ignored && m.name === modelName);
    if (!model) return [];
    const escaped = modelName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const match = new RegExp(`(?:^|\\n)\\s*model\\s+${escaped}\\s*\\{`).exec(zmodelSource);
    if (!match) return [];
    const openIdx = match.index + match[0].length - 1;
    const span = findBalancedSpan(zmodelSource, openIdx, "{", "}");
    if (!span) return [];
    const body = zmodelSource.slice(span.start + 1, span.end);

    const modelByName = new Map(catalog.models.filter((m) => !m.ignored).map((m) => [m.name, m]));
    const ownColByField = new Map(
        model.fields.filter((f) => !f.ignored && f.kind !== "relation").map((f) => [f.name, f.column]),
    );

    const results: ModelForeignKeySpec[] = [];
    const seen = new Set<string>();
    const relLineRegex = /^\s*([A-Za-z_][A-Za-z0-9_]*)\s+([A-Za-z_][A-Za-z0-9_]*)[^\n]*@relation\s*\(([^)]*)\)/gm;
    for (const lineMatch of body.matchAll(relLineRegex)) {
        const targetModelName = lineMatch[2]!;
        const args = lineMatch[3] ?? "";
        const targetModel = modelByName.get(targetModelName);
        if (!targetModel) continue;
        const fieldsMatch = /\bfields\s*:\s*\[([^\]]+)\]/.exec(args);
        const refsMatch = /\breferences\s*:\s*\[([^\]]+)\]/.exec(args);
        if (!fieldsMatch?.[1] || !refsMatch?.[1]) continue;

        const targetColByField = new Map(
            targetModel.fields.filter((f) => !f.ignored && f.kind !== "relation").map((f) => [f.name, f.column]),
        );
        const fkCols = fieldsMatch[1]
            .split(",")
            .map((entry) => ownColByField.get(entry.trim()))
            .filter((col): col is string => Boolean(col));
        const refCols = refsMatch[1]
            .split(",")
            .map((entry) => targetColByField.get(entry.trim()))
            .filter((col): col is string => Boolean(col));
        if (fkCols.length === 0 || fkCols.length !== refCols.length) continue;

        const refSchema = targetModel.schema || "public";
        const key = `${fkCols.join(",")}->${refSchema}.${targetModel.table}(${refCols.join(",")})`;
        if (seen.has(key)) continue;
        seen.add(key);
        results.push({
            columns: fkCols,
            refSchema,
            refTable: targetModel.table,
            refColumns: refCols,
        });
    }
    return results;
}

export interface SliceModelRelations {
    readonly outgoing: readonly (SliceOutgoingRelationSpec & { readonly fieldTypeName: string })[];
    readonly incoming: readonly SliceIncomingRelationSpec[];
}

function pickModelLabelField(model: DataCatalogDocument["models"][number]): string {
    const scalarFields = model.fields.filter((f) => !f.ignored && f.kind !== "relation");
    const preferred = scalarFields.find(
        (f) => f.typeName === "String" && !f.id && !["id", "tenantId", "ownerId"].includes(f.name),
    );
    if (preferred) return preferred.column;
    const idField = scalarFields.find((f) => f.id) ?? scalarFields.find((f) => f.name === "id") ?? scalarFields[0];
    return idField?.column ?? "id";
}

function extractRawFkPairs(
    zmodelSource: string,
    catalog: DataCatalogDocument,
    modelName: string,
): Array<{
    readonly fkFieldName: string;
    readonly fkColumn: string;
    readonly fkFieldTypeName: string;
    readonly targetModel: DataCatalogDocument["models"][number];
    readonly refColumn: string;
}> {
    const model = catalog.models.find((m) => !m.ignored && m.name === modelName);
    if (!model) return [];
    const escaped = modelName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const match = new RegExp(`(?:^|\\n)\\s*model\\s+${escaped}\\s*\\{`).exec(zmodelSource);
    if (!match) return [];
    const openIdx = match.index + match[0].length - 1;
    const span = findBalancedSpan(zmodelSource, openIdx, "{", "}");
    if (!span) return [];
    const body = zmodelSource.slice(span.start + 1, span.end);

    const modelByName = new Map(catalog.models.filter((m) => !m.ignored).map((m) => [m.name, m]));
    const ownFieldByName = new Map(
        model.fields.filter((f) => !f.ignored && f.kind !== "relation").map((f) => [f.name, f]),
    );

    const pairs: Array<{
        readonly fkFieldName: string;
        readonly fkColumn: string;
        readonly fkFieldTypeName: string;
        readonly targetModel: DataCatalogDocument["models"][number];
        readonly refColumn: string;
    }> = [];
    const relLineRegex = /^\s*([A-Za-z_][A-Za-z0-9_]*)\s+([A-Za-z_][A-Za-z0-9_]*)[^\n]*@relation\s*\(([^)]*)\)/gm;
    for (const lineMatch of body.matchAll(relLineRegex)) {
        const targetModelName = lineMatch[2]!;
        const args = lineMatch[3] ?? "";
        const targetModel = modelByName.get(targetModelName);
        if (!targetModel) continue;
        const fieldsMatch = /\bfields\s*:\s*\[([^\]]+)\]/.exec(args);
        const refsMatch = /\breferences\s*:\s*\[([^\]]+)\]/.exec(args);
        if (!fieldsMatch?.[1] || !refsMatch?.[1]) continue;

        const ownParts = fieldsMatch[1].split(",").map((s) => s.trim()).filter(Boolean);
        const refParts = refsMatch[1].split(",").map((s) => s.trim()).filter(Boolean);
        if (ownParts.length !== 1 || refParts.length !== 1) continue;

        const ownField = ownFieldByName.get(ownParts[0]!);
        const targetField = targetModel.fields.find((f) => !f.ignored && f.kind !== "relation" && f.name === refParts[0]);
        if (!ownField || !targetField) continue;

        pairs.push({
            fkFieldName: ownField.name,
            fkColumn: ownField.column,
            fkFieldTypeName: ownField.typeName,
            targetModel,
            refColumn: targetField.column,
        });
    }
    return pairs;
}

export function extractModelRelations(
    zmodelSource: string,
    catalog: DataCatalogDocument,
    modelName: string,
): SliceModelRelations {
    const outgoingRaw = extractRawFkPairs(zmodelSource, catalog, modelName);
    const outgoing: Array<SliceOutgoingRelationSpec & { readonly fieldTypeName: string }> = outgoingRaw.map((pair) => ({
        fieldName: pair.fkFieldName,
        columnName: pair.fkColumn,
        fieldTypeName: pair.fkFieldTypeName,
        targetModel: pair.targetModel.name,
        targetTable: pair.targetModel.table,
        targetSchema: pair.targetModel.schema || "public",
        targetColumn: pair.refColumn,
        labelField: pickModelLabelField(pair.targetModel),
    }));

    const incoming: SliceIncomingRelationSpec[] = [];
    for (const other of catalog.models) {
        if (other.ignored || other.name === modelName) continue;
        for (const pair of extractRawFkPairs(zmodelSource, catalog, other.name)) {
            if (pair.targetModel.name !== modelName) continue;
            incoming.push({
                childModel: other.name,
                childTable: other.table,
                childSchema: other.schema || "public",
                fkColumn: pair.fkColumn,
                fkFieldName: pair.fkFieldName,
                labelField: pickModelLabelField(other),
            });
        }
    }

    return { outgoing, incoming };
}

export function buildStorageBucketRlsSql(bucketName: string): string {
    const safeLiteral = bucketName.replaceAll("'", "''");
    return [
        `-- Private Storage bucket (${bucketName}) with tenant/owner folder RLS`,
        `insert into storage.buckets (id, name, public)`,
        `values ('${safeLiteral}', '${safeLiteral}', false)`,
        `on conflict (id) do update set public = false;`,
        `alter table storage.objects enable row level security;`,
        `drop policy if exists "${bucketName}_tenant_select" on storage.objects;`,
        `create policy "${bucketName}_tenant_select" on storage.objects for select to authenticated using (`,
        `  bucket_id = '${safeLiteral}'`,
        `  and (storage.foldername(name))[1] = coalesce(auth.jwt() ->> 'tenant_id', auth.jwt() -> 'app_metadata' ->> 'tenant_id', auth.uid()::text)`,
        `);`,
        `drop policy if exists "${bucketName}_tenant_insert" on storage.objects;`,
        `create policy "${bucketName}_tenant_insert" on storage.objects for insert to authenticated with check (`,
        `  bucket_id = '${safeLiteral}'`,
        `  and (storage.foldername(name))[1] = coalesce(auth.jwt() ->> 'tenant_id', auth.jwt() -> 'app_metadata' ->> 'tenant_id', auth.uid()::text)`,
        `);`,
        `drop policy if exists "${bucketName}_tenant_delete" on storage.objects;`,
        `create policy "${bucketName}_tenant_delete" on storage.objects for delete to authenticated using (`,
        `  bucket_id = '${safeLiteral}'`,
        `  and (storage.foldername(name))[1] = coalesce(auth.jwt() ->> 'tenant_id', auth.jwt() -> 'app_metadata' ->> 'tenant_id', auth.uid()::text)`,
        `);`,
    ].join("\n");
}

export function statementTargetsQualifiedTable(stmt: string, qualifiedTarget: string): boolean {
    const escaped = qualifiedTarget.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const alterRe = new RegExp(`^\\s*ALTER\\s+TABLE\\s+(?:ONLY\\s+)?${escaped}(?=\\s|;|$)`, "i");
    if (alterRe.test(stmt)) return true;
    const policyRe = new RegExp(`^\\s*(?:CREATE|DROP)\\s+POLICY\\s+(?:IF\\s+EXISTS\\s+)?(?:"[^"]+"|[A-Za-z_][A-Za-z0-9_]*)\\s+ON\\s+${escaped}(?=\\s|;|$)`, "i");
    if (policyRe.test(stmt)) return true;
    const aclRe = new RegExp(`^\\s*(?:GRANT|REVOKE)\\s+[\\s\\S]+?\\s+ON\\s+(?:TABLE\\s+)?${escaped}\\s+(?:TO|FROM)\\b`, "i");
    return aclRe.test(stmt);
}

function extractUsingExprFromPolicyStmt(stmt: string): string | undefined {
    if (!/^\s*CREATE\s+POLICY\b/i.test(stmt)) return undefined;
    const match = /\bUSING\s*\(/i.exec(stmt);
    if (!match) return undefined;
    const openIdx = match.index + match[0].length - 1;
    let depth = 0;
    let quote: "'" | '"' | undefined;
    for (let i = openIdx; i < stmt.length; i += 1) {
        const ch = stmt[i]!;
        if (quote) {
            if (ch === quote && stmt[i + 1] === quote) {
                i += 1;
                continue;
            }
            if (ch === quote) quote = undefined;
            continue;
        }
        if (ch === "'" || ch === '"') {
            quote = ch;
            continue;
        }
        if (ch === "(") depth += 1;
        else if (ch === ")") {
            depth -= 1;
            if (depth === 0) return stmt.slice(openIdx + 1, i).trim();
        }
    }
    return undefined;
}

export function buildMigrationCandidateSql(
    model: CatalogModel,
    grantsStatements: readonly string[],
    compoundIdFields: readonly string[],
    enumValues: ReadonlyMap<string, readonly string[]>,
    options?: {
        readonly foreignKeys?: readonly ModelForeignKeySpec[];
        readonly storageBucket?: string;
        readonly emitRlsIndexes?: boolean;
    },
): string {
    const schema = model.schema || "public";
    const table = model.table;
    const scalarFields = model.fields.filter((f) => !f.ignored && f.kind !== "relation");
    const colByField = new Map(scalarFields.map((f) => [f.name, f.column]));
    const compoundIdColumns = compoundIdFields
        .map((f) => colByField.get(f))
        .filter((col): col is string => Boolean(col));

    const colLines = scalarFields.map((field) => {
        const baseSql = sqlTypeForField(field);
        const sqlType = field.array ? `${baseSql}[]` : baseSql;
        const nullable = field.optional ? "" : " not null";
        const defaultClause = defaultSqlExprForField(field, enumValues);
        const pk = compoundIdColumns.length === 0
            && (field.id || (model.identity === "none" && field.name === "id"))
            ? " primary key"
            : "";
        return `  "${field.column}" ${sqlType}${nullable}${defaultClause}${pk}`;
    });
    if (compoundIdColumns.length > 0) {
        colLines.push(`  primary key (${compoundIdColumns.map((col) => `"${col}"`).join(", ")})`);
    }
    for (const fk of options?.foreignKeys ?? []) {
        const fkCols = fk.columns.map((c) => `"${c}"`).join(", ");
        const refCols = fk.refColumns.map((c) => `"${c}"`).join(", ");
        colLines.push(`  foreign key (${fkCols}) references "${fk.refSchema}"."${fk.refTable}" (${refCols})`);
    }

    const qualifiedTarget = `"${schema}"."${table}"`;
    const scopedGrants = grantsStatements.filter((stmt) => statementTargetsQualifiedTable(stmt, qualifiedTarget));
    const hasEnableRls = scopedGrants.some((stmt) => /\benable\s+row\s+level\s+security\b/i.test(stmt));
    const hasForceRls = scopedGrants.some((stmt) => /\bforce\s+row\s+level\s+security\b/i.test(stmt));
    const hasTenantCol = scalarFields.some((f) => f.column === "tenant_id");

    const indexLines: string[] = [];
    const alreadyIndexed = new Set<string>();
    for (const field of scalarFields) {
        const isSinglePk = compoundIdColumns.length === 0
            && (field.id || (model.identity === "none" && field.name === "id"));
        if (isSinglePk || field.unique) {
            alreadyIndexed.add(field.column.toLowerCase());
        }
    }
    if (compoundIdColumns.length > 0) {
        alreadyIndexed.add(compoundIdColumns[0]!.toLowerCase());
    }
    if (hasTenantCol) {
        alreadyIndexed.add("tenant_id");
        indexLines.push(`create index if not exists "idx_${table}_tenant_id" on ${qualifiedTarget} ("tenant_id");`);
    }
    if (options?.emitRlsIndexes) {
        const knownCols = new Set(scalarFields.map((f) => f.column.toLowerCase()));
        const colCasing = new Map(scalarFields.map((f) => [f.column.toLowerCase(), f.column]));
        for (const stmt of scopedGrants) {
            const usingExpr = extractUsingExprFromPolicyStmt(stmt);
            if (!usingExpr) continue;
            for (const col of extractPredicateColumnsFromRlsExpr(usingExpr, table, knownCols)) {
                const lower = col.toLowerCase();
                if (alreadyIndexed.has(lower)) continue;
                alreadyIndexed.add(lower);
                const actualCol = colCasing.get(lower) ?? col;
                indexLines.push(`create index if not exists "idx_${table}_${actualCol}" on ${qualifiedTarget} ("${actualCol}");`);
            }
        }
    }

    const headerLines: string[] = [
        `-- REVIEW REQUIRED: verify DDL and RLS policies, then move into supabase/migrations/ before applying.`,
        `-- Derived from ZenStack model ${model.name} (${schema}.${table}).`,
        "",
        `create table if not exists ${qualifiedTarget} (`,
        colLines.join(",\n"),
        `);`,
        "",
    ];
    if (indexLines.length > 0) {
        headerLines.push(...indexLines, "");
    }
    if (!hasEnableRls) headerLines.push(`alter table ${qualifiedTarget} enable row level security;`);
    if (!hasForceRls) headerLines.push(`alter table ${qualifiedTarget} force row level security;`);
    if (scopedGrants.length > 0) {
        headerLines.push("", ...scopedGrants);
    } else {
        headerLines.push("", "-- No @@allow policies declared on this model; table remains fail-closed until policies are added.");
    }
    if (options?.storageBucket) {
        headerLines.push("", buildStorageBucketRlsSql(options.storageBucket));
    }
    return `${headerLines.join("\n")}\n`;
}

function findBalancedSpan(
    source: string,
    openIndex: number,
    openChar: "{" | "[",
    closeChar: "}" | "]",
): { readonly start: number; readonly end: number } | null {
    if (source[openIndex] !== openChar) return null;
    let depth = 0;
    let quote: "'" | '"' | "`" | null = null;
    let lineComment = false;
    let blockComment = false;
    for (let i = openIndex; i < source.length; i += 1) {
        const ch = source[i]!;
        const next = source[i + 1];
        if (lineComment) {
            if (ch === "\n") lineComment = false;
            continue;
        }
        if (blockComment) {
            if (ch === "*" && next === "/") {
                blockComment = false;
                i += 1;
            }
            continue;
        }
        if (quote) {
            if (ch === "\\") {
                i += 1;
                continue;
            }
            if (ch === quote) quote = null;
            continue;
        }
        if (ch === "/" && next === "/") {
            lineComment = true;
            i += 1;
            continue;
        }
        if (ch === "/" && next === "*") {
            blockComment = true;
            i += 1;
            continue;
        }
        if (ch === "'" || ch === '"' || ch === "`") {
            quote = ch;
            continue;
        }
        if (ch === openChar) depth += 1;
        else if (ch === closeChar) {
            depth -= 1;
            if (depth === 0) return { start: openIndex, end: i };
        }
    }
    return null;
}

function skipWhitespaceAndComments(source: string, start: number): number {
    let i = start;
    while (i < source.length) {
        const ch = source[i]!;
        const next = source[i + 1];
        if (ch === " " || ch === "\t" || ch === "\n" || ch === "\r") {
            i += 1;
            continue;
        }
        if (ch === "/" && next === "/") {
            const nl = source.indexOf("\n", i + 2);
            i = nl === -1 ? source.length : nl + 1;
            continue;
        }
        if (ch === "/" && next === "*") {
            const end = source.indexOf("*/", i + 2);
            i = end === -1 ? source.length : end + 2;
            continue;
        }
        break;
    }
    return i;
}

/**
 * Safely registers an RPC capability inside an existing literal
 * `commandCapabilities: { ... rpc: { ... } }` object (or array) in `supacloud.config.ts`.
 * Returns null if the capability is already registered or the config is dynamic.
 */
export function syncSliceRpcCapability(configSource: string, rpc: string): string | null {
    const capMatch = /\bcommandCapabilities\s*:\s*\{/.exec(configSource);
    if (!capMatch) return null;
    const capOpen = capMatch.index + capMatch[0].length - 1;
    const capSpan = findBalancedSpan(configSource, capOpen, "{", "}");
    if (!capSpan) return null;

    const capInnerStart = capSpan.start + 1;
    const capBody = configSource.slice(capInnerStart, capSpan.end);
    const rpcKeyPattern = /\brpc\s*:/g;
    let containerStart = -1;
    let containerOpenChar: "{" | "[" | null = null;
    for (const match of capBody.matchAll(rpcKeyPattern)) {
        const absAfterColon = capInnerStart + (match.index ?? 0) + match[0].length;
        const valIdx = skipWhitespaceAndComments(configSource, absAfterColon);
        const ch = configSource[valIdx];
        if (ch === "{" || ch === "[") {
            containerStart = valIdx;
            containerOpenChar = ch;
            break;
        }
    }
    if (containerStart === -1 || !containerOpenChar) {
        const capInside = configSource.slice(capSpan.start + 1, capSpan.end);
        const trimmedCap = capInside.trimEnd();
        const comma = trimmedCap.trim().length > 0 && !trimmedCap.endsWith(",") ? "," : "";
        const inserted = `\n    rpc: {\n      ${JSON.stringify(rpc)}: { boundary: "database", transaction: true, idempotency: true, audit: true },\n    },\n  `;
        return configSource.slice(0, capSpan.start + 1)
            + (trimmedCap.trim().length === 0 ? inserted : `${trimmedCap}${comma}${inserted}`)
            + configSource.slice(capSpan.end);
    }

    const closeChar = containerOpenChar === "{" ? "}" : "]";
    const rpcSpan = findBalancedSpan(configSource, containerStart, containerOpenChar, closeChar);
    if (!rpcSpan) return null;

    const inside = configSource.slice(rpcSpan.start + 1, rpcSpan.end);
    const escaped = rpc.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

    if (containerOpenChar === "{") {
        if (new RegExp(`(?:^|[,{\\s])(?:["']${escaped}["']|${escaped})\\s*:`).test(inside)) {
            return null;
        }
        const entry = `${JSON.stringify(rpc)}: { boundary: "database", transaction: true, idempotency: true, audit: true }`;
        const trimmed = inside.trim();
        const updatedInside = trimmed.length === 0
            ? ` ${entry} `
            : `\n      ${trimmed.replace(/,\s*$/, "")},\n      ${entry},\n    `;
        return configSource.slice(0, rpcSpan.start + 1) + updatedInside + configSource.slice(rpcSpan.end);
    }

    if (new RegExp(`["']${escaped}["']`).test(inside)) {
        return null;
    }
    const trimmed = inside.trim();
    const updatedInside = trimmed.length === 0
        ? JSON.stringify(rpc)
        : `${trimmed.replace(/,\s*$/, "")}, ${JSON.stringify(rpc)}`;
    return configSource.slice(0, rpcSpan.start + 1) + updatedInside + configSource.slice(rpcSpan.end);
}

/**
 * Safely updates `supacloud.config.ts` with `zmodel`, `generateFeatureManifest: true`,
 * and (when provided) `commandCapabilities.rpc[rpc]` for a generated slice.
 * Returns null if already synchronized or the config is dynamic.
 */
export function syncSliceSupacloudConfig(
    configSource: string,
    options: { readonly zmodelPath: string; readonly rpc?: string },
): string | null {
    const rpcEntryLines = options.rpc
        ? [
            `    rpc: {`,
            `      ${JSON.stringify(options.rpc)}: { boundary: "database", transaction: true, idempotency: true, audit: true },`,
            `    },`,
        ]
        : [];
    const capabilitiesBlock = [
        `commandCapabilities: {`,
        `    requirePersistentAdapters: true,`,
        `    permission: true,`,
        `    audit: true,`,
        `    idempotency: true,`,
        `    transaction: true,`,
        ...rpcEntryLines,
        `  },`,
    ].join("\n");

    const bareCall = /(defineSupacloudConfig\s*\(\s*(?:\{\s*\})?\s*\))/;
    if (bareCall.test(configSource)) {
        const fields = [
            `  zmodel: ${JSON.stringify(options.zmodelPath)},`,
            `  generateFeatureManifest: true,`,
            ...capabilitiesBlock.split("\n").map((line) => `  ${line}`),
        ];
        const next = configSource.replace(bareCall, `defineSupacloudConfig({\n${fields.join("\n")}\n})`);
        return next === configSource ? null : next;
    }

    let next = configSource;
    const objectConfigHead = /((?:defineSupacloudConfig\s*\(\s*|export\s+default\s+)\{)/;
    const headMatch = objectConfigHead.exec(next);
    if (!headMatch) {
        return null;
    }

    const insertions: string[] = [];
    if (!/\bzmodel\s*:/.test(next)) {
        insertions.push(`  zmodel: ${JSON.stringify(options.zmodelPath)},`);
    }
    if (!/\bgenerateFeatureManifest\s*:/.test(next)) {
        insertions.push(`  generateFeatureManifest: true,`);
    }
    if (!/\bcommandCapabilities\s*:/.test(next)) {
        insertions.push(...capabilitiesBlock.split("\n").map((line) => `  ${line}`));
    }
    if (insertions.length > 0) {
        next = next.replace(objectConfigHead, `$1\n${insertions.join("\n")}`);
    }

    const capMatch = /\bcommandCapabilities\s*:\s*\{/.exec(next);
    if (capMatch) {
        const capOpen = capMatch.index + capMatch[0].length - 1;
        const capSpan = findBalancedSpan(next, capOpen, "{", "}");
        if (capSpan) {
            const capInside = next.slice(capSpan.start + 1, capSpan.end);
            let topLevelInside = "";
            let braceDepth = 0;
            for (let i = 0; i < capInside.length; i++) {
                const ch = capInside[i]!;
                if (ch === "{" || ch === "[") {
                    braceDepth++;
                    continue;
                }
                if (ch === "}" || ch === "]") {
                    braceDepth = Math.max(0, braceDepth - 1);
                    continue;
                }
                if (braceDepth === 0) topLevelInside += ch;
            }
            const missingFlags: string[] = [];
            for (const flag of ["requirePersistentAdapters", "permission", "audit", "idempotency", "transaction"] as const) {
                if (!new RegExp(`\\b${flag}\\s*:`).test(topLevelInside)) {
                    missingFlags.push(`    ${flag}: true,`);
                }
            }
            if (missingFlags.length > 0) {
                next = `${next.slice(0, capSpan.start + 1)}\n${missingFlags.join("\n")}${capInside}${next.slice(capSpan.end)}`;
            }
        }
        if (options.rpc) {
            const updatedRpc = syncSliceRpcCapability(next, options.rpc);
            if (updatedRpc !== null) {
                next = updatedRpc;
            }
        }
    }

    return next === configSource ? null : next;
}

/**
 * Adds `<schema>.<table>` to `supabase/db/modules.ts` `owns.tables` array
 * if not already registered. Returns null when already present or unrecognized.
 */
export function syncSliceDbModulesContent(source: string, schema: string, table: string): string | null {
    const qualified = `${schema || "public"}.${table}`;
    const literal = JSON.stringify(qualified);
    const match = /(\btables\s*:\s*)\[([^\]]*)\](\s+as\s+string\[\])?/.exec(source);
    if (!match) return null;
    const rawItems = match[2] ?? "";
    const existing = rawItems
        .split(",")
        .map((item) => item.trim())
        .filter(Boolean)
        .map((item) => item.replace(/^["'`]|["'`]$/g, ""));
    if (existing.includes(qualified)) return null;
    const nextItems = [...rawItems.split(",").map((item) => item.trim()).filter(Boolean), literal];
    const replacement = `${match[1]}[${nextItems.join(", ")}]`;
    return `${source.slice(0, match.index)}${replacement}${source.slice(match.index + match[0].length)}`;
}

export async function buildSliceScaffold(input: SliceGeneratorInput): Promise<SliceScaffoldResult> {
    const root = resolve(input.root);
    const modelName = input.model.trim();
    if (!/^[A-Za-z][A-Za-z0-9_]*$/.test(modelName)) {
        throw new Error(`--model must be a valid ZModel model identifier: ${JSON.stringify(input.model)}`);
    }
    const permission = input.permission.trim();
    if (!permission) {
        throw new Error("--permission is required for slice generation; permissions are never inferred");
    }
    const zmodelRelInput = input.zmodelPath?.trim() || "zenstack/schema.zmodel";
    const zmodel = safeRelativeInsideRoot(root, zmodelRelInput, "--zmodel");
    if (!existsSync(zmodel.abs)) {
        throw new Error(`ZenStack schema not found: ${zmodel.rel}`);
    }

    const dir = (input.dir?.trim() || "src/features").replaceAll("\\", "/").replace(/\/+$/, "");
    const outDir = (input.outDir?.trim() || "generated").replaceAll("\\", "/").replace(/\/+$/, "");
    const slug = (input.name?.trim() || pluralizeModelSlug(modelName)).trim();
    if (!/^[A-Za-z][A-Za-z0-9_-]*$/.test(slug)) {
        throw new Error(`Invalid slice name: ${JSON.stringify(slug)}`);
    }

    const ops: readonly SliceOperation[] = input.ops && input.ops.length > 0
        ? [...new Set(input.ops)]
        : [...DEFAULT_SLICE_OPERATIONS];
    const storageBucket = input.storageBucket?.trim() || undefined;
    if (storageBucket && !/^[a-z0-9][a-z0-9_-]{1,62}$/.test(storageBucket)) {
        throw new Error(`Invalid --storage-bucket name: ${JSON.stringify(input.storageBucket)}`);
    }
    let simpleReads = input.simpleReads;
    if (simpleReads === undefined) {
        const cfgPath = join(root, "supacloud.config.ts");
        if (existsSync(cfgPath)) {
            const cfgText = await readFile(cfgPath, "utf8");
            simpleReads = /\bgovernance\s*:\s*["']starter["']/.test(cfgText)
                || /\brequireRouteEffects\s*:\s*false\b/.test(cfgText);
        } else {
            simpleReads = false;
        }
    }

    const source = await readFile(zmodel.abs, "utf8");
    const catalog = await compileDataCatalog({
        source,
        schemaPath: zmodel.rel,
        restExecution: "postrust",
    });
    const modelDef = catalog.models.find((m) => !m.ignored && m.name === modelName);
    if (!modelDef) {
        const available = catalog.models.filter((m) => !m.ignored).map((m) => m.name);
        throw new Error(
            `Model ${JSON.stringify(modelName)} not found (or @ignore) in ${zmodel.rel}. Available models: ${available.join(", ") || "(none)"}`,
        );
    }

    const grants = await emitCatalogGrants(source, { role: "authenticated", forceRls: true });
    const compoundIdFields = extractCompoundIdFields(source, modelDef.name);
    const foreignKeys = extractModelForeignKeys(source, catalog, modelDef.name);
    const relations = extractModelRelations(source, catalog, modelDef.name);
    const outgoingRelations = relations.outgoing.filter(
        (rel) => !SYSTEM_CREATE_EXCLUDED.has(rel.fieldName),
    );
    const enumValues = new Map<string, readonly string[]>(
        catalog.enums.map((e) => [e.name, e.values.map((v) => v.value)]),
    );

    const scalarFields = modelDef.fields.filter((f) => !f.ignored && f.kind !== "relation");
    if (scalarFields.length === 0) {
        throw new Error(`Model ${modelName} has no scalar columns to project`);
    }

    const fieldNames = scalarFields.map((f) => f.name);
    const hasField = (name: string) => fieldNames.includes(name);
    const hasTenantId = hasField("tenantId");
    const hasOwnerId = hasField("ownerId");
    const stateField = scalarFields.find((f) => f.name === "state")
        ?? scalarFields.find((f) => f.name === "status");
    const stateFieldName = stateField?.name;
    const hasState = stateField !== undefined;
    const hasVersion = hasField("version");
    const idFieldDef = scalarFields.find((f) => f.id) ?? scalarFields.find((f) => f.name === "id") ?? scalarFields[0]!;
    const idField = idFieldDef.name;
    const idIsInt = idFieldDef.typeName === "Int";

    const createPickFields = scalarFields
        .filter((f) => !SYSTEM_CREATE_EXCLUDED.has(f.name))
        .map((f) => f.name);
    if (createPickFields.length === 0) {
        createPickFields.push(idField);
    }
    const updatePickFields = createPickFields.filter((name) => name !== idField);

    const className = pascalCase(slug);
    const modelCamel = camelCase(modelDef.name);
    const portToken = upperSnake(slug);

    const sliceDirAbs = resolve(root, dir, slug);
    const generatedDirAbs = resolve(root, outDir);
    let genImportBase = relative(sliceDirAbs, generatedDirAbs).replaceAll("\\", "/");
    if (!genImportBase.startsWith(".")) genImportBase = `./${genImportBase}`;

    const hasCreate = ops.includes("create");
    const hasUpdate = ops.includes("update");
    const hasDelete = ops.includes("delete");
    const hasApprove = ops.includes("approve");
    const hasList = ops.includes("list");
    const hasDetail = ops.includes("detail");
    const hasMutations = hasCreate || hasUpdate || hasDelete || hasApprove;

    // 1. <slug>.contracts.ts
    const contractLines: string[] = [
        `import { Type, type Static } from "typebox";`,
        `import { ${modelDef.name}Schema } from "${genImportBase}/models.schema";`,
        "",
        `export const ${modelDef.name}Summary = Type.Pick(`,
        `  ${modelDef.name}Schema,`,
        `  [${fieldNames.map((n) => JSON.stringify(n)).join(", ")}],`,
        `  { additionalProperties: false },`,
        `);`,
        `export type ${modelDef.name}Summary = Static<typeof ${modelDef.name}Summary>;`,
        "",
        `export const ${className}Params = Type.Object({`,
        idIsInt
            ? `  id: Type.String({ minLength: 1, maxLength: 32, pattern: "^[1-9][0-9]*$" }),`
            : `  id: Type.String({ minLength: 1, maxLength: 128 }),`,
        `}, { additionalProperties: false });`,
        `export type ${className}Params = Static<typeof ${className}Params>;`,
    ];

    if (hasList) {
        const filterPropLines = outgoingRelations.map(
            (rel) => `  ${rel.fieldName}: Type.Optional(Type.String({ minLength: 1, maxLength: 128 })),`,
        );
        contractLines.push(
            "",
            `export const ${className}ListResponse = Type.Array(${modelDef.name}Summary);`,
            `export type ${className}ListResponse = Static<typeof ${className}ListResponse>;`,
            "",
            `export const ${className}ListQuery = Type.Object({`,
            `  q: Type.Optional(Type.String({ minLength: 1, maxLength: 128 })),`,
            `  sortBy: Type.Optional(Type.String({ minLength: 1, maxLength: 64 })),`,
            `  sortDir: Type.Optional(Type.Union([Type.Literal("asc"), Type.Literal("desc")])),`,
            `  limit: Type.Optional(Type.String({ pattern: "^[1-9][0-9]{0,2}$" })),`,
            `  offset: Type.Optional(Type.String({ pattern: "^[0-9]{1,7}$" })),`,
            ...filterPropLines,
            `}, { additionalProperties: false });`,
            `export type ${className}ListQuery = Static<typeof ${className}ListQuery>;`,
        );
    }
    if (hasDetail) {
        contractLines.push(
            "",
            `export const ${className}DetailResponse = Type.Union([${modelDef.name}Summary, Type.Null()]);`,
            `export type ${className}DetailResponse = Static<typeof ${className}DetailResponse>;`,
        );
    }
    if (hasCreate) {
        contractLines.push(
            "",
            `export const ${modelDef.name}CreateInput = Type.Pick(`,
            `  ${modelDef.name}Schema,`,
            `  [${createPickFields.map((n) => JSON.stringify(n)).join(", ")}],`,
            `  { additionalProperties: false },`,
            `);`,
            `export type ${modelDef.name}CreateInput = Static<typeof ${modelDef.name}CreateInput>;`,
        );
    }
    if (hasUpdate) {
        const updatePropLines = updatePickFields.map(
            (name) => `  ${name}: Type.Optional(${modelDef.name}Schema.properties.${name}),`,
        );
        const versionPropLines = hasVersion ? [`  expectedVersion: Type.Optional(Type.Integer({ minimum: 1 })),`] : [];
        contractLines.push(
            "",
            `export const ${modelDef.name}UpdateBody = Type.Object({`,
            ...updatePropLines,
            ...versionPropLines,
            `}, { additionalProperties: false });`,
            `export type ${modelDef.name}UpdateBody = Static<typeof ${modelDef.name}UpdateBody>;`,
            "",
            `export const ${modelDef.name}UpdateInput = Type.Object({`,
            idIsInt ? `  id: Type.Integer({ minimum: 1 }),` : `  id: Type.String({ minLength: 1, maxLength: 128 }),`,
            ...updatePropLines,
            ...versionPropLines,
            `}, { additionalProperties: false });`,
            `export type ${modelDef.name}UpdateInput = Static<typeof ${modelDef.name}UpdateInput>;`,
        );
    }
    if (hasDelete) {
        contractLines.push(
            "",
            `export const ${modelDef.name}DeleteInput = Type.Object({`,
            idIsInt ? `  id: Type.Integer({ minimum: 1 }),` : `  id: Type.String({ minLength: 1, maxLength: 128 }),`,
            `}, { additionalProperties: false });`,
            `export type ${modelDef.name}DeleteInput = Static<typeof ${modelDef.name}DeleteInput>;`,
        );
    }
    if (hasApprove) {
        const versionFieldLine = hasVersion ? `\n  expectedVersion: Type.Integer({ minimum: 1 }),` : "";
        contractLines.push(
            "",
            `export const ${modelDef.name}ApproveBody = Type.Object({${versionFieldLine}`,
            `}, { additionalProperties: false });`,
            `export type ${modelDef.name}ApproveBody = Static<typeof ${modelDef.name}ApproveBody>;`,
            "",
            `export const ${modelDef.name}ApproveInput = Type.Object({`,
            idIsInt ? `  id: Type.Integer({ minimum: 1 }),${versionFieldLine}` : `  id: Type.String({ minLength: 1, maxLength: 128 }),${versionFieldLine}`,
            `}, { additionalProperties: false });`,
            `export type ${modelDef.name}ApproveInput = Static<typeof ${modelDef.name}ApproveInput>;`,
        );
    }
    if (hasMutations) {
        contractLines.push(
            "",
            `export const ${className}KeyHeaders = Type.Object({`,
            `  "idempotency-key": Type.String({ minLength: 1, maxLength: 512 }),`,
            `});`,
            "",
            `export const ${modelDef.name}Decision = Type.Object({`,
            `  outcome: Type.Union([Type.Literal("applied"), Type.Literal("conflict")]),`,
            `  item: Type.Union([${modelDef.name}Summary, Type.Null()]),`,
            `}, { additionalProperties: false });`,
            `export type ${modelDef.name}Decision = Static<typeof ${modelDef.name}Decision>;`,
            "",
            `export const ${modelDef.name}Receipt = Type.Object({`,
            `  tenantId: Type.String(),`,
            `  actorId: Type.String(),`,
            `  command: Type.String(),`,
            `  operationId: Type.String({ minLength: 1 }),`,
            `  dispatchKey: Type.String(),`,
            `  status: Type.Literal("confirmed"),`,
            `  audit: Type.Literal("complete"),`,
            `  result: ${modelDef.name}Decision,`,
            `}, { additionalProperties: false });`,
            `export type ${modelDef.name}Receipt = Static<typeof ${modelDef.name}Receipt>;`,
        );
    }

    const portMethods: string[] = [];
    if (hasList) {
        portMethods.push(
            `  list(context: unknown, filter?: ${className}ListQuery): Promise<${className}ListResponse>;`,
        );
    }
    if (hasDetail) portMethods.push(`  detail(context: unknown, id: ${idIsInt ? "number" : "string"}): Promise<${className}DetailResponse>;`);
    if (hasCreate) portMethods.push(`  create(context: unknown, idempotencyKey: string, input: ${modelDef.name}CreateInput): Promise<${modelDef.name}Receipt>;`);
    if (hasUpdate) portMethods.push(`  update(context: unknown, idempotencyKey: string, input: ${modelDef.name}UpdateInput): Promise<${modelDef.name}Receipt>;`);
    if (hasDelete) portMethods.push(`  remove(context: unknown, idempotencyKey: string, input: ${modelDef.name}DeleteInput): Promise<${modelDef.name}Receipt>;`);
    if (hasApprove) portMethods.push(`  approve(context: unknown, idempotencyKey: string, input: ${modelDef.name}ApproveInput): Promise<${modelDef.name}Receipt>;`);

    contractLines.push(
        "",
        `export interface ${className}Port {`,
        ...portMethods,
        `}`,
        "",
    );

    // 2. <slug>.commands.ts
    const commandLines: string[] = [];
    const commandClassNames: string[] = [];
    const commandImportLines: string[] = [];
    const contractImports: string[] = [`${modelDef.name}Decision`];
    if (hasMutations) {
        if (hasCreate) contractImports.push(`${modelDef.name}CreateInput`);
        if (hasUpdate) contractImports.push(`${modelDef.name}UpdateInput`);
        if (hasDelete) contractImports.push(`${modelDef.name}DeleteInput`);
        if (hasApprove) contractImports.push(`${modelDef.name}ApproveInput`);

        commandImportLines.push(
            `import { Command, type ModelCommandPrincipal } from "@supacloud/app/core";`,
            `import { DecoratedModelCommand, type ModelCommandExecutionContext } from "@supacloud/commands";`,
            `import type { GeneratedModelDb } from "${genImportBase}/tx";`,
            `import { ${contractImports.join(", ")} } from "./${slug}.contracts";`,
        );
        commandLines.push(
            ...commandImportLines,
            "",
        );

        const rpcOption = input.rpc ? `\n  rpc: ${JSON.stringify(input.rpc)},` : "";

        if (hasCreate) {
            commandClassNames.push(`Create${modelDef.name}`);
            const dataFields: string[] = ["...input"];
            if (hasTenantId) dataFields.push("tenantId: ctx.principal.tenantId");
            if (hasOwnerId) dataFields.push("ownerId: ctx.principal.id");
            if (stateField && stateFieldName) {
                const draftLiteral = stateField.kind === "enum"
                    ? JSON.stringify(enumValues.get(stateField.typeName)?.[0] ?? "draft")
                    : JSON.stringify("draft");
                dataFields.push(`${stateFieldName}: ${draftLiteral}`);
            }
            if (hasVersion) dataFields.push("version: 1");

            const whereClause = hasTenantId
                ? `{ tenantId: ctx.principal.tenantId, ${idField}: input.${idField} }`
                : `{ ${idField}: input.${idField} }`;

            commandLines.push(
                `@Command({`,
                `  name: ${JSON.stringify(`${slug}.create`)},`,
                `  permission: ${JSON.stringify(permission)},${rpcOption}`,
                `  transaction: "required",`,
                `  idempotency: "required",`,
                `  audit: ${JSON.stringify(`${slug}.create.decided`)},`,
                `})`,
                `export class Create${modelDef.name} extends DecoratedModelCommand<`,
                `  typeof ${modelDef.name}CreateInput,`,
                `  typeof ${modelDef.name}Decision,`,
                `  GeneratedModelDb`,
                `> {`,
                `  readonly input = ${modelDef.name}CreateInput;`,
                `  readonly result = ${modelDef.name}Decision;`,
                "",
                `  protected override auditDetails(input: ${modelDef.name}CreateInput, result: ${modelDef.name}Decision) {`,
                `    return { id: input.${idField}, outcome: result.outcome };`,
                `  }`,
                "",
                `  async run(`,
                `    ctx: ModelCommandExecutionContext<GeneratedModelDb, ModelCommandPrincipal>,`,
                `    input: ${modelDef.name}CreateInput,`,
                `  ): Promise<${modelDef.name}Decision> {`,
                `    const created = await ctx.db.${modelCamel}.createMany({`,
                `      data: [{ ${dataFields.join(", ")} }],`,
                `      skipDuplicates: true,`,
                `    });`,
                `    if (created.count !== 1) return { outcome: "conflict", item: null };`,
                `    const item = await ctx.db.${modelCamel}.findFirst({ where: ${whereClause} });`,
                `    return item ? { outcome: "applied", item } : { outcome: "conflict", item: null };`,
                `  }`,
                `}`,
                "",
            );
        }

        if (hasUpdate) {
            commandClassNames.push(`Update${modelDef.name}`);
            const whereParts: string[] = [];
            if (hasTenantId) whereParts.push("tenantId: ctx.principal.tenantId");
            whereParts.push(`${idField}: input.id`);
            if (hasVersion) whereParts.push(`...(expectedVersion !== undefined ? { version: expectedVersion } : {})`);

            const findWhere = hasTenantId
                ? `{ tenantId: ctx.principal.tenantId, ${idField}: input.id }`
                : `{ ${idField}: input.id }`;
            const destructureExpr = hasVersion
                ? `const { id: _id, expectedVersion, ...fields } = input;`
                : `const { id: _id, ...fields } = input;`;
            const dataExpr = hasVersion
                ? `const updateData = { ...definedFields, version: { increment: 1 } };`
                : `const updateData = { ...definedFields };`;

            commandLines.push(
                `@Command({`,
                `  name: ${JSON.stringify(`${slug}.update`)},`,
                `  permission: ${JSON.stringify(permission)},${rpcOption}`,
                `  transaction: "required",`,
                `  idempotency: "required",`,
                `  audit: ${JSON.stringify(`${slug}.update.decided`)},`,
                `})`,
                `export class Update${modelDef.name} extends DecoratedModelCommand<`,
                `  typeof ${modelDef.name}UpdateInput,`,
                `  typeof ${modelDef.name}Decision,`,
                `  GeneratedModelDb`,
                `> {`,
                `  readonly input = ${modelDef.name}UpdateInput;`,
                `  readonly result = ${modelDef.name}Decision;`,
                "",
                `  protected override auditDetails(input: ${modelDef.name}UpdateInput, result: ${modelDef.name}Decision) {`,
                `    return { id: input.id, outcome: result.outcome };`,
                `  }`,
                "",
                `  async run(`,
                `    ctx: ModelCommandExecutionContext<GeneratedModelDb, ModelCommandPrincipal>,`,
                `    input: ${modelDef.name}UpdateInput,`,
                `  ): Promise<${modelDef.name}Decision> {`,
                `    ${destructureExpr}`,
                `    const definedFields = Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== undefined));`,
                `    if (Object.keys(definedFields).length === 0) return { outcome: "conflict", item: null };`,
                `    ${dataExpr}`,
                `    const updated = await ctx.db.${modelCamel}.updateMany({`,
                `      where: { ${whereParts.join(", ")} },`,
                `      data: updateData,`,
                `    });`,
                `    if (updated.count !== 1) return { outcome: "conflict", item: null };`,
                `    const item = await ctx.db.${modelCamel}.findFirst({ where: ${findWhere} });`,
                `    return item ? { outcome: "applied", item } : { outcome: "conflict", item: null };`,
                `  }`,
                `}`,
                "",
            );
        }

        if (hasDelete) {
            commandClassNames.push(`Delete${modelDef.name}`);
            const whereClause = hasTenantId
                ? `{ tenantId: ctx.principal.tenantId, ${idField}: input.id }`
                : `{ ${idField}: input.id }`;

            commandLines.push(
                `@Command({`,
                `  name: ${JSON.stringify(`${slug}.delete`)},`,
                `  permission: ${JSON.stringify(permission)},${rpcOption}`,
                `  transaction: "required",`,
                `  idempotency: "required",`,
                `  audit: ${JSON.stringify(`${slug}.delete.decided`)},`,
                `})`,
                `export class Delete${modelDef.name} extends DecoratedModelCommand<`,
                `  typeof ${modelDef.name}DeleteInput,`,
                `  typeof ${modelDef.name}Decision,`,
                `  GeneratedModelDb`,
                `> {`,
                `  readonly input = ${modelDef.name}DeleteInput;`,
                `  readonly result = ${modelDef.name}Decision;`,
                "",
                `  protected override auditDetails(input: ${modelDef.name}DeleteInput, result: ${modelDef.name}Decision) {`,
                `    return { id: input.id, outcome: result.outcome };`,
                `  }`,
                "",
                `  async run(`,
                `    ctx: ModelCommandExecutionContext<GeneratedModelDb, ModelCommandPrincipal>,`,
                `    input: ${modelDef.name}DeleteInput,`,
                `  ): Promise<${modelDef.name}Decision> {`,
                `    const existing = await ctx.db.${modelCamel}.findFirst({ where: ${whereClause} });`,
                `    if (!existing) return { outcome: "conflict", item: null };`,
                `    const deleted = await ctx.db.${modelCamel}.deleteMany({ where: ${whereClause} });`,
                `    if (deleted.count !== 1) return { outcome: "conflict", item: null };`,
                `    return { outcome: "applied", item: existing };`,
                `  }`,
                `}`,
                "",
            );
        }

        if (hasApprove) {
            commandClassNames.push(`Approve${modelDef.name}`);
            const whereParts: string[] = [];
            if (hasTenantId) whereParts.push("tenantId: ctx.principal.tenantId");
            whereParts.push(`${idField}: input.id`);
            if (stateField && stateFieldName) {
                const draftLiteral = stateField.kind === "enum"
                    ? JSON.stringify(enumValues.get(stateField.typeName)?.[0] ?? "draft")
                    : JSON.stringify("draft");
                whereParts.push(`${stateFieldName}: ${draftLiteral}`);
            }
            if (hasVersion) whereParts.push("version: input.expectedVersion");

            const updateParts: string[] = [];
            if (stateField && stateFieldName) {
                const enumList = stateField.kind === "enum" ? enumValues.get(stateField.typeName) : undefined;
                const approvedLiteral = enumList
                    ? JSON.stringify(enumList.find((v) => v === "approved") ?? enumList[1] ?? enumList[0] ?? "approved")
                    : JSON.stringify("approved");
                updateParts.push(`${stateFieldName}: ${approvedLiteral}`);
            }
            if (hasVersion) updateParts.push("version: { increment: 1 }");
            if (updateParts.length === 0) updateParts.push(`${idField}: input.id`);

            const findWhere = hasTenantId
                ? `{ tenantId: ctx.principal.tenantId, ${idField}: input.id }`
                : `{ ${idField}: input.id }`;

            commandLines.push(
                `@Command({`,
                `  name: ${JSON.stringify(`${slug}.approve`)},`,
                `  permission: ${JSON.stringify(permission)},${rpcOption}`,
                `  transaction: "required",`,
                `  idempotency: "required",`,
                `  audit: ${JSON.stringify(`${slug}.approve.decided`)},`,
                `})`,
                `export class Approve${modelDef.name} extends DecoratedModelCommand<`,
                `  typeof ${modelDef.name}ApproveInput,`,
                `  typeof ${modelDef.name}Decision,`,
                `  GeneratedModelDb`,
                `> {`,
                `  readonly input = ${modelDef.name}ApproveInput;`,
                `  readonly result = ${modelDef.name}Decision;`,
                "",
                `  protected override auditDetails(input: ${modelDef.name}ApproveInput, result: ${modelDef.name}Decision) {`,
                `    return { id: input.id, outcome: result.outcome };`,
                `  }`,
                "",
                `  async run(`,
                `    ctx: ModelCommandExecutionContext<GeneratedModelDb, ModelCommandPrincipal>,`,
                `    input: ${modelDef.name}ApproveInput,`,
                `  ): Promise<${modelDef.name}Decision> {`,
                `    const updated = await ctx.db.${modelCamel}.updateMany({`,
                `      where: { ${whereParts.join(", ")} },`,
                `      data: { ${updateParts.join(", ")} },`,
                `    });`,
                `    if (updated.count !== 1) return { outcome: "conflict", item: null };`,
                `    const item = await ctx.db.${modelCamel}.findFirst({ where: ${findWhere} });`,
                `    return item ? { outcome: "applied", item } : { outcome: "conflict", item: null };`,
                `  }`,
                `}`,
                "",
            );
        }
    } else {
        commandLines.push(`export const ${upperSnake(slug)}_READ_ONLY = true as const;`, "");
    }

    // 3. <slug>.module.ts
    const needsEffect = hasMutations || !simpleReads;
    const appCoreImports = new Set<string>([
        "Controller",
        "Inject",
        "Injectable",
        "InjectionToken",
        "Module",
        "REQUEST_CONTEXT",
        ...(needsEffect
            ? ["STANDARD_GOVERNANCE_ERRORS", "mapGovernanceError", "type StandardGovernanceError"]
            : []),
    ]);
    if (hasList || hasDetail) appCoreImports.add("Get");
    if (hasList) appCoreImports.add("Query");
    if (hasDetail || hasUpdate || hasDelete || hasApprove) appCoreImports.add("Param");
    if (hasCreate || hasApprove) appCoreImports.add("Post");
    if (hasUpdate) appCoreImports.add("Patch");
    if (hasDelete) appCoreImports.add("Delete");
    if (hasCreate || hasUpdate || hasApprove) appCoreImports.add("Body");
    if (hasMutations) appCoreImports.add("Headers");

    const moduleContractImports: string[] = [`type ${className}Port`];
    if (hasList) {
        moduleContractImports.push(`${className}ListResponse`, `${className}ListQuery`);
    }
    if (hasDetail) moduleContractImports.push(`${className}Params`, `${className}DetailResponse`);
    if ((hasUpdate || hasDelete || hasApprove) && !moduleContractImports.includes(`${className}Params`)) {
        moduleContractImports.push(`${className}Params`);
    }
    if (hasCreate) moduleContractImports.push(`${modelDef.name}CreateInput`);
    if (hasUpdate) moduleContractImports.push(`${modelDef.name}UpdateBody`);
    if (hasApprove) moduleContractImports.push(`${modelDef.name}ApproveBody`);
    if (hasMutations) moduleContractImports.push(`${className}KeyHeaders`, `${modelDef.name}Receipt`);

    const readPerm = input.readPermission?.trim();
    const readPermLine = readPerm ? [`    permission: ${JSON.stringify(readPerm)},`] : [];
    const routeMethods: string[] = [];
    if (hasList) {
        routeMethods.push(
            `  @Get("/", {`,
            ...readPermLine,
            `    tags: [${JSON.stringify(`${slug}.list`)}],`,
            `    responses: { 200: ${className}ListResponse },`,
            simpleReads
                ? `    effect: false,`
                : `    effect: { required: true, dependencies: [], errors: STANDARD_GOVERNANCE_ERRORS, retry: "none" },`,
            `  })`,
            simpleReads
                ? `  list(): Promise<${className}ListResponse> {`
                : `  list(): Effect.Effect<${className}ListResponse, StandardGovernanceError, never> {`,
            simpleReads
                ? `    return this.port.list(this.context);`
                : `    return Effect.tryPromise({ try: () => this.port.list(this.context), catch: mapGovernanceError });`,
            `  }`,
            "",
            `  @Get("/query", {`,
            ...readPermLine,
            `    tags: [${JSON.stringify(`${slug}.list`)}],`,
            `    query: ${className}ListQuery,`,
            `    responses: { 200: ${className}ListResponse },`,
            simpleReads
                ? `    effect: false,`
                : `    effect: { required: true, dependencies: [], errors: STANDARD_GOVERNANCE_ERRORS, retry: "none" },`,
            `  })`,
            simpleReads
                ? `  query(@Query() query: ${className}ListQuery): Promise<${className}ListResponse> {`
                : `  query(@Query() query: ${className}ListQuery): Effect.Effect<${className}ListResponse, StandardGovernanceError, never> {`,
            simpleReads
                ? `    return this.port.list(this.context, query);`
                : `    return Effect.tryPromise({ try: () => this.port.list(this.context, query), catch: mapGovernanceError });`,
            `  }`,
        );
        if (outgoingRelations.length > 0) {
            routeMethods.push(
                "",
                `  @Get("/filter", {`,
                ...readPermLine,
                `    tags: [${JSON.stringify(`${slug}.list`)}],`,
                `    query: ${className}ListQuery,`,
                `    responses: { 200: ${className}ListResponse },`,
                simpleReads
                    ? `    effect: false,`
                    : `    effect: { required: true, dependencies: [], errors: STANDARD_GOVERNANCE_ERRORS, retry: "none" },`,
                `  })`,
                simpleReads
                    ? `  filter(@Query() query: ${className}ListQuery): Promise<${className}ListResponse> {`
                    : `  filter(@Query() query: ${className}ListQuery): Effect.Effect<${className}ListResponse, StandardGovernanceError, never> {`,
                simpleReads
                    ? `    return this.port.list(this.context, query);`
                    : `    return Effect.tryPromise({ try: () => this.port.list(this.context, query), catch: mapGovernanceError });`,
                `  }`,
            );
        }
    }
    if (hasDetail) {
        if (routeMethods.length > 0) routeMethods.push("");
        const detailArg = idIsInt ? "Number(id)" : "id";
        routeMethods.push(
            `  @Get("/:id", {`,
            ...readPermLine,
            `    tags: [${JSON.stringify(`${slug}.detail`)}],`,
            `    params: ${className}Params,`,
            `    responses: { 200: ${className}DetailResponse },`,
            simpleReads
                ? `    effect: false,`
                : `    effect: { required: true, dependencies: [], errors: STANDARD_GOVERNANCE_ERRORS, retry: "none" },`,
            `  })`,
            simpleReads
                ? `  detail(@Param("id") id: string): Promise<${className}DetailResponse> {`
                : `  detail(@Param("id") id: string): Effect.Effect<${className}DetailResponse, StandardGovernanceError, never> {`,
            simpleReads
                ? `    return this.port.detail(this.context, ${detailArg});`
                : `    return Effect.tryPromise({ try: () => this.port.detail(this.context, ${detailArg}), catch: mapGovernanceError });`,
            `  }`,
        );
    }
    if (hasCreate) {
        if (routeMethods.length > 0) routeMethods.push("");
        routeMethods.push(
            `  @Post("/", {`,
            `    permission: ${JSON.stringify(permission)},`,
            `    body: ${modelDef.name}CreateInput,`,
            `    headers: ${className}KeyHeaders,`,
            `    idempotency: "required",`,
            `    invalidateTags: [${JSON.stringify(`${slug}.list`)}, ${JSON.stringify(`${slug}.detail`)}],`,
            `    responses: { 200: ${modelDef.name}Receipt },`,
            `    effect: { required: true, dependencies: [], errors: STANDARD_GOVERNANCE_ERRORS, retry: "none" },`,
            `  })`,
            `  create(`,
            `    @Body() input: ${modelDef.name}CreateInput,`,
            `    @Headers("idempotency-key") key: string,`,
            `  ): Effect.Effect<${modelDef.name}Receipt, StandardGovernanceError, never> {`,
            `    return Effect.tryPromise({ try: () => this.port.create(this.context, key, input), catch: mapGovernanceError });`,
            `  }`,
        );
    }
    if (hasUpdate) {
        if (routeMethods.length > 0) routeMethods.push("");
        const idAssignExpr = idIsInt ? "id: Number(id)" : "id";
        routeMethods.push(
            `  @Patch("/:id", {`,
            `    permission: ${JSON.stringify(permission)},`,
            `    params: ${className}Params,`,
            `    body: ${modelDef.name}UpdateBody,`,
            `    headers: ${className}KeyHeaders,`,
            `    idempotency: "required",`,
            `    invalidateTags: [${JSON.stringify(`${slug}.list`)}, ${JSON.stringify(`${slug}.detail`)}],`,
            `    responses: { 200: ${modelDef.name}Receipt },`,
            `    effect: { required: true, dependencies: [], errors: STANDARD_GOVERNANCE_ERRORS, retry: "none" },`,
            `  })`,
            `  update(`,
            `    @Param("id") id: string,`,
            `    @Body() body: ${modelDef.name}UpdateBody,`,
            `    @Headers("idempotency-key") key: string,`,
            `  ): Effect.Effect<${modelDef.name}Receipt, StandardGovernanceError, never> {`,
            `    return Effect.tryPromise({`,
            `      try: () => this.port.update(this.context, key, { ...body, ${idAssignExpr} }),`,
            `      catch: mapGovernanceError,`,
            `    });`,
            `  }`,
        );
    }
    if (hasDelete) {
        if (routeMethods.length > 0) routeMethods.push("");
        const idExpr = idIsInt ? "{ id: Number(id) }" : "{ id }";
        routeMethods.push(
            `  @Delete("/:id", {`,
            `    permission: ${JSON.stringify(permission)},`,
            `    params: ${className}Params,`,
            `    headers: ${className}KeyHeaders,`,
            `    idempotency: "required",`,
            `    invalidateTags: [${JSON.stringify(`${slug}.list`)}, ${JSON.stringify(`${slug}.detail`)}],`,
            `    responses: { 200: ${modelDef.name}Receipt },`,
            `    effect: { required: true, dependencies: [], errors: STANDARD_GOVERNANCE_ERRORS, retry: "none" },`,
            `  })`,
            `  remove(`,
            `    @Param("id") id: string,`,
            `    @Headers("idempotency-key") key: string,`,
            `  ): Effect.Effect<${modelDef.name}Receipt, StandardGovernanceError, never> {`,
            `    return Effect.tryPromise({`,
            `      try: () => this.port.remove(this.context, key, ${idExpr}),`,
            `      catch: mapGovernanceError,`,
            `    });`,
            `  }`,
        );
    }
    if (hasApprove) {
        if (routeMethods.length > 0) routeMethods.push("");
        const idExpr = idIsInt ? "id: Number(id)" : "id";
        const approveArg = hasVersion ? `{ ${idExpr}, expectedVersion: body.expectedVersion }` : `{ ${idExpr} }`;
        routeMethods.push(
            `  @Post("/:id/approve", {`,
            `    permission: ${JSON.stringify(permission)},`,
            `    params: ${className}Params,`,
            `    body: ${modelDef.name}ApproveBody,`,
            `    headers: ${className}KeyHeaders,`,
            `    idempotency: "required",`,
            `    invalidateTags: [${JSON.stringify(`${slug}.list`)}, ${JSON.stringify(`${slug}.detail`)}],`,
            `    responses: { 200: ${modelDef.name}Receipt },`,
            `    effect: { required: true, dependencies: [], errors: STANDARD_GOVERNANCE_ERRORS, retry: "none" },`,
            `  })`,
            `  approve(`,
            `    @Param("id") id: string,`,
            `    @Body() body: ${modelDef.name}ApproveBody,`,
            `    @Headers("idempotency-key") key: string,`,
            `  ): Effect.Effect<${modelDef.name}Receipt, StandardGovernanceError, never> {`,
            `    return Effect.tryPromise({`,
            `      try: () => this.port.approve(this.context, key, ${approveArg}),`,
            `      catch: mapGovernanceError,`,
            `    });`,
            `  }`,
        );
    }

    const compact = input.compact === true;
    const moduleBodyLines: string[] = [
        `export const ${portToken} = new InjectionToken<${className}Port>(${JSON.stringify(`${slug}.port`)});`,
        `export const ${portToken}_PORT = ${portToken};`,
        "",
        `@Injectable({ scope: "request" })`,
        `@Controller(${JSON.stringify(`/${slug}`)})`,
        `export class ${className}Controller {`,
        `  constructor(`,
        `    @Inject(${portToken}) private readonly port: ${className}Port,`,
        `    @Inject(REQUEST_CONTEXT) private readonly context: unknown,`,
        `  ) {}`,
        "",
        ...routeMethods,
        `}`,
        "",
        `@Module({`,
        `  name: ${JSON.stringify(slug)},`,
        `  tags: ["type:feature"],`,
        `  controllers: [${className}Controller],`,
        ...(commandClassNames.length > 0 ? [`  commands: [${commandClassNames.join(", ")}],`] : []),
        `})`,
        `export class ${className}Module {}`,
        "",
    ];

    const moduleLines: string[] = [
        ...(needsEffect ? [`import { Effect } from "effect";`] : []),
        `import {`,
        `  ${[...appCoreImports].join(", ")},`,
        `} from "@supacloud/app/core";`,
        ...(commandClassNames.length > 0
            ? [`import { ${commandClassNames.join(", ")} } from "./${slug}.commands";`]
            : []),
        `import { ${moduleContractImports.join(", ")} } from "./${slug}.contracts";`,
        "",
        ...moduleBodyLines,
    ];

    // 4. <slug>.test.ts
    const sampleIdLiteral = idIsInt ? "1" : JSON.stringify("item-1");
    const sampleRowEntries = scalarFields.map((field) => {
        if (field.name === idField) return `${JSON.stringify(field.name)}: ${sampleIdLiteral}`;
        if (field.name === "tenantId") return `"tenantId": "tenant-1"`;
        if (field.name === "ownerId") return `"ownerId": "user-1"`;
        if (stateFieldName && field.name === stateFieldName) {
            const draft = field.kind === "enum"
                ? JSON.stringify(enumValues.get(field.typeName)?.[0] ?? "draft")
                : JSON.stringify("draft");
            return `${JSON.stringify(stateFieldName)}: ${draft}`;
        }
        if (field.name === "version") return `"version": 1`;
        return `${JSON.stringify(field.name)}: ${defaultLiteralForField(field, enumValues)}`;
    });

    const sampleCreateInputEntries = createPickFields.map((name) => {
        const field = scalarFields.find((f) => f.name === name)!;
        if (name === idField) return `${JSON.stringify(name)}: ${sampleIdLiteral}`;
        return `${JSON.stringify(name)}: ${defaultLiteralForField(field, enumValues)}`;
    });

    const testLines: string[] = [
        `// Swap createInMemoryModelCommandStore() for createLiteDevHost() from @supacloud/elysia to run against live Lite PostgreSQL.`,
        `import { describe, expect, test } from "bun:test";`,
        `import { mapGovernanceError, type ModelCommandPrincipal } from "@supacloud/app/core";`,
    ];

    if (hasMutations) {
        testLines.push(
            `import { createInMemoryModelCommandStore } from "@supacloud/commands";`,
            `import type { GeneratedCommandTx, ${modelDef.name}Row } from "${genImportBase}/tx";`,
            `import { ${commandClassNames.join(", ")} } from "./${slug}.${compact ? "feature" : "commands"}";`,
            "",
            `const SAMPLE_DEFAULTS: ${modelDef.name}Row = { ${sampleRowEntries.join(", ")} };`,
            "",
            `describe(${JSON.stringify(`${slug} slice`)}, () => {`,
            `  const identity = { tenantId: "tenant-1", actorId: "user-1" };`,
            `  const allowed: ModelCommandPrincipal = { id: "user-1", tenantId: "tenant-1", permissions: [${JSON.stringify(permission)}] };`,
            `  const denied: ModelCommandPrincipal = { id: "user-1", tenantId: "tenant-1", permissions: [] };`,
        );

        if (hasCreate) {
            testLines.push(
                "",
                `  test("Create${modelDef.name} enforces permissions and idempotent replay", async () => {`,
                `    const { store } = createInMemoryModelCommandStore<GeneratedCommandTx, ${modelDef.name}Row>({`,
                `      model: ${JSON.stringify(modelCamel)},`,
                `      defaults: SAMPLE_DEFAULTS,`,
                `      idField: ${JSON.stringify(idField)},`,
                `    });`,
                `    const cmd = new Create${modelDef.name}(store, allowed);`,
                `    const first = await cmd.execute(identity, "create-1", { ${sampleCreateInputEntries.join(", ")} });`,
                `    expect(first.status).toBe("confirmed");`,
                `    if (first.status !== "confirmed") throw new Error("Expected confirmed receipt");`,
                `    expect(first.result.outcome).toBe("applied");`,
                `    const replay = await cmd.execute(identity, "create-1", { ${sampleCreateInputEntries.join(", ")} });`,
                `    expect(replay).toEqual(first);`,
                `    const unauth = new Create${modelDef.name}(store, denied);`,
                `    await expect(unauth.execute(identity, "create-2", { ${sampleCreateInputEntries.join(", ")} })).rejects.toMatchObject({ code: "COMMAND_REJECTED" });`,
                `  });`,
            );
        }

        if (hasUpdate && updatePickFields.length > 0) {
            const firstUpdateField = updatePickFields[0]!;
            const firstFieldDef = scalarFields.find((f) => f.name === firstUpdateField)!;
            const patchLiteral = `${JSON.stringify(firstUpdateField)}: ${defaultLiteralForField(firstFieldDef, enumValues)}`;
            const updateInputExpr = hasVersion
                ? `{ id: ${sampleIdLiteral}, ${patchLiteral}, expectedVersion: 1 }`
                : `{ id: ${sampleIdLiteral}, ${patchLiteral} }`;
            testLines.push(
                "",
                `  test("Update${modelDef.name} updates fields and handles version/missing conflict", async () => {`,
                `    const { store } = createInMemoryModelCommandStore<GeneratedCommandTx, ${modelDef.name}Row>({`,
                `      model: ${JSON.stringify(modelCamel)},`,
                `      defaults: SAMPLE_DEFAULTS,`,
                `      initialRows: [SAMPLE_DEFAULTS],`,
                `      idField: ${JSON.stringify(idField)},`,
                `    });`,
                `    const cmd = new Update${modelDef.name}(store, allowed);`,
                `    const receipt = await cmd.execute(identity, "update-1", ${updateInputExpr});`,
                `    expect(receipt.status).toBe("confirmed");`,
                `    if (receipt.status !== "confirmed") throw new Error("Expected confirmed receipt");`,
                `    expect(receipt.result.outcome).toBe("applied");`,
                `    const unauth = new Update${modelDef.name}(store, denied);`,
                `    await expect(unauth.execute(identity, "update-2", ${updateInputExpr})).rejects.toMatchObject({ code: "COMMAND_REJECTED" });`,
                `  });`,
            );
        }

        if (hasDelete) {
            const deleteInputExpr = `{ id: ${sampleIdLiteral} }`;
            testLines.push(
                "",
                `  test("Delete${modelDef.name} removes existing row and detects missing row", async () => {`,
                `    const { store } = createInMemoryModelCommandStore<GeneratedCommandTx, ${modelDef.name}Row>({`,
                `      model: ${JSON.stringify(modelCamel)},`,
                `      defaults: SAMPLE_DEFAULTS,`,
                `      initialRows: [SAMPLE_DEFAULTS],`,
                `      idField: ${JSON.stringify(idField)},`,
                `    });`,
                `    const cmd = new Delete${modelDef.name}(store, allowed);`,
                `    const receipt = await cmd.execute(identity, "delete-1", ${deleteInputExpr});`,
                `    expect(receipt.status).toBe("confirmed");`,
                `    if (receipt.status !== "confirmed") throw new Error("Expected confirmed receipt");`,
                `    expect(receipt.result.outcome).toBe("applied");`,
                `    const missing = await cmd.execute(identity, "delete-2", ${deleteInputExpr});`,
                `    expect(missing.status).toBe("confirmed");`,
                `    if (missing.status !== "confirmed") throw new Error("Expected confirmed receipt");`,
                `    expect(missing.result.outcome).toBe("conflict");`,
                `  });`,
            );
        }

        if (hasApprove) {
            const approveInputExpr = hasVersion
                ? `{ id: ${sampleIdLiteral}, expectedVersion: 1 }`
                : `{ id: ${sampleIdLiteral} }`;
            testLines.push(
                "",
                `  test("Approve${modelDef.name} applies transition and detects conflict", async () => {`,
                `    const { store } = createInMemoryModelCommandStore<GeneratedCommandTx, ${modelDef.name}Row>({`,
                `      model: ${JSON.stringify(modelCamel)},`,
                `      defaults: SAMPLE_DEFAULTS,`,
                `      initialRows: [SAMPLE_DEFAULTS],`,
                `      idField: ${JSON.stringify(idField)},`,
                `    });`,
                `    const cmd = new Approve${modelDef.name}(store, allowed);`,
                `    const receipt = await cmd.execute(identity, "approve-1", ${approveInputExpr});`,
                `    expect(receipt.status).toBe("confirmed");`,
                `    if (receipt.status !== "confirmed") throw new Error("Expected confirmed receipt");`,
                `    expect(receipt.result.outcome).toBe("applied");`,
                ...(hasVersion || hasState
                    ? [
                        `    const conflict = await cmd.execute(identity, "approve-2", ${approveInputExpr});`,
                        `    expect(conflict.status).toBe("confirmed");`,
                        `    if (conflict.status !== "confirmed") throw new Error("Expected confirmed receipt");`,
                        `    expect(conflict.result.outcome).toBe("conflict");`,
                    ]
                    : []),
                `    const unauth = new Approve${modelDef.name}(store, denied);`,
                `    await expect(unauth.execute(identity, "approve-3", ${approveInputExpr})).rejects.toMatchObject({ code: "COMMAND_REJECTED" });`,
                `  });`,
            );
        }

        testLines.push(
            "",
            `  test("mapGovernanceError fails closed on unknown errors", () => {`,
            `    expect(mapGovernanceError(new Error("boom"))).toEqual({ _tag: "COMMAND_UNAVAILABLE" });`,
            `    expect(mapGovernanceError({ code: "PERMISSION_DENIED" })).toEqual({ _tag: "PERMISSION_DENIED" });`,
            `  });`,
            `});`,
            "",
        );
    } else {
        testLines.push(
            "",
            `describe(${JSON.stringify(`${slug} slice`)}, () => {`,
            `  test("mapGovernanceError fails closed on unknown errors", () => {`,
            `    expect(mapGovernanceError(new Error("boom"))).toEqual({ _tag: "COMMAND_UNAVAILABLE" });`,
            `    expect(mapGovernanceError({ code: "PERMISSION_DENIED" })).toEqual({ _tag: "PERMISSION_DENIED" });`,
            `  });`,
            `});`,
            "",
        );
    }

    const migrationCandidatePath = `db/migration-candidates/${slug}.sql`;
    const modulePath = compact ? `${dir}/${slug}/${slug}.feature.ts` : `${dir}/${slug}/${slug}.module.ts`;
    const moduleSymbol = `${className}Module`;

    const buildCompactFeatureContent = (): string => {
        const coreCombined = new Set<string>([...appCoreImports]);
        if (hasMutations) {
            coreCombined.add("Command");
            coreCombined.add("type ModelCommandPrincipal");
        }
        const combinedContracts = [...new Set([
            ...(hasMutations ? contractImports : []),
            ...moduleContractImports,
        ])];
        const cmdBodyLines = hasMutations
            ? commandLines.slice(commandImportLines.length + 1)
            : commandLines;
        return [
            ...(needsEffect ? [`import { Effect } from "effect";`] : []),
            `import {`,
            `  ${[...coreCombined].join(", ")},`,
            `} from "@supacloud/app/core";`,
            ...(hasMutations ? [
                `import { DecoratedModelCommand, type ModelCommandExecutionContext } from "@supacloud/commands";`,
                `import type { GeneratedModelDb } from "${genImportBase}/tx";`,
            ] : []),
            `import { ${combinedContracts.join(", ")} } from "./${slug}.contracts";`,
            "",
            `// --- supacloud:compact-slice:commands ---`,
            ...cmdBodyLines,
            `// --- supacloud:compact-slice:module ---`,
            ...moduleBodyLines,
        ].join("\n");
    };

    const featureFiles: SliceScaffoldWrite[] = compact
        ? [
            { path: `${dir}/${slug}/${slug}.contracts.ts`, content: contractLines.join("\n") },
            { path: modulePath, content: buildCompactFeatureContent() },
            { path: `${dir}/${slug}/${slug}.test.ts`, content: testLines.join("\n") },
        ]
        : [
            { path: `${dir}/${slug}/${slug}.contracts.ts`, content: contractLines.join("\n") },
            { path: `${dir}/${slug}/${slug}.commands.ts`, content: commandLines.join("\n") },
            { path: modulePath, content: moduleLines.join("\n") },
            { path: `${dir}/${slug}/${slug}.test.ts`, content: testLines.join("\n") },
        ];

    const files: SliceScaffoldWrite[] = [
        {
            path: `${outDir}/models.schema.ts`,
            content: generateModelSchemasFromCatalog(catalog),
            overwrite: true,
        },
        {
            path: `${outDir}/tx.ts`,
            content: generateTypedCommandTxFromCatalog(catalog),
            overwrite: true,
        },
        ...featureFiles,
        {
            path: migrationCandidatePath,
            content: buildMigrationCandidateSql(modelDef, grants.statements, compoundIdFields, enumValues, {
                foreignKeys,
                ...(storageBucket ? { storageBucket } : {}),
                emitRlsIndexes: true,
            }),
        },
    ];

    const resolvedFrontend = input.frontend !== undefined
        ? resolveFrontendFramework(input.frontend)
        : detectProjectFrontendFramework(root);
    let frontendPanelPath: string | undefined;
    if (resolvedFrontend !== "none") {
        const toUiFieldSpec = (name: string): SliceUiFieldSpec => {
            const field = scalarFields.find((f) => f.name === name)!;
            const enumOptions = field.kind === "enum" ? enumValues.get(field.typeName) : undefined;
            return {
                name: field.name,
                typeName: field.typeName,
                optional: field.optional,
                array: field.array,
                ...(enumOptions ? { enumOptions } : {}),
            };
        };
        const uiCreateFields: SliceUiFieldSpec[] = createPickFields.map(toUiFieldSpec);
        const uiEditFields: SliceUiFieldSpec[] = updatePickFields.map(toUiFieldSpec);
        const displayFieldNames = [
            ...new Set([...createPickFields, ...(stateFieldName ? [stateFieldName] : [])]),
        ].filter((name) => name !== idField);
        const uiDisplayFields: SliceUiFieldSpec[] = displayFieldNames.map(toUiFieldSpec);
        const sortableFields = scalarFields
            .filter((f) => !f.array && f.typeName !== "Json" && f.typeName !== "Bytes")
            .map((f) => f.name);
        const uiSpec = {
            framework: resolvedFrontend,
            slug,
            controllerKey: camelCase(className),
            className,
            modelName: modelDef.name,
            modelSchema: modelDef.schema || "public",
            modelTable: modelDef.table,
            ops,
            createFields: uiCreateFields,
            ...(uiEditFields.length > 0 ? { editableFields: uiEditFields } : {}),
            ...(uiDisplayFields.length > 0 ? { displayFields: uiDisplayFields } : {}),
            ...(sortableFields.length > 0 ? { sortableFields } : {}),
            hasVersion,
            idIsInt,
            ...(storageBucket ? { storageBucket } : {}),
            ...(outgoingRelations.length > 0 || (input.withRelations && relations.incoming.length > 0)
                ? {
                    relations: {
                        outgoing: outgoingRelations.map(({ fieldTypeName: _ft, ...rest }) => rest),
                        incoming: input.withRelations ? relations.incoming : [],
                    },
                }
                : {}),
        };
        const uiFile = buildSliceUiFile(uiSpec);
        const uiTestFile = buildSliceUiTestFile(uiSpec);
        frontendPanelPath = uiFile.path;
        if (!existsSync(join(root, "web/src/lib/ui-primitives.ts"))) {
            files.push({
                path: "web/src/lib/ui-primitives.ts",
                content: UI_PRIMITIVES_SOURCE,
            });
        }
        files.push(
            {
                path: uiFile.path,
                content: uiFile.content,
            },
            {
                path: uiTestFile.path,
                content: uiTestFile.content,
            },
        );
    }

    return {
        slug,
        className,
        modelName: modelDef.name,
        modelSchema: modelDef.schema || "public",
        modelTable: modelDef.table,
        modulePath,
        moduleSymbol,
        files,
        migrationCandidatePath,
        ...(frontendPanelPath ? { frontendPanelPath } : {}),
        ops,
        modelFields: fieldNames,
        ...(storageBucket ? { storageBucket } : {}),
    };
}

function filterImportsForBody(importHeader: string, body: string): string[] {
    const lines: string[] = [];
    const importRegex = /import\s+(type\s+)?\{([^}]*)\}\s+from\s+["']([^"']+)["']\s*;/g;
    let match: RegExpExecArray | null;
    while ((match = importRegex.exec(importHeader)) !== null) {
        const isTypeImport = Boolean(match[1]);
        const rawSpecifiers = (match[2] ?? "")
            .split(",")
            .map((s) => s.trim())
            .filter(Boolean);
        const source = match[3]!;
        const kept = rawSpecifiers.filter((spec) => {
            const cleaned = spec.replace(/^type\s+/, "").trim();
            const localName = cleaned.includes(" as ")
                ? cleaned.split(/\s+as\s+/).pop()!.trim()
                : cleaned;
            return localName ? new RegExp(`\\b${localName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`).test(body) : false;
        });
        if (kept.length === 0) continue;
        const prefix = isTypeImport ? "import type" : "import";
        lines.push(`${prefix} { ${kept.join(", ")} } from ${JSON.stringify(source)};`);
    }
    return lines;
}

/**
 * Splits a single-file compact starter slice (`<slug>.feature.ts`) back into
 * standard separated `<slug>.commands.ts` and `<slug>.module.ts` files cleanly.
 */
export async function splitCompactSlice(input: {
    readonly root: string;
    readonly target: string;
    readonly dryRun?: boolean;
}): Promise<{
    readonly ok: boolean;
    readonly slug: string;
    readonly created: readonly string[];
    readonly updated: readonly string[];
    readonly removed: readonly string[];
}> {
    const root = resolve(input.root);
    const slug = input.target
        .trim()
        .replace(/^src\/features\//, "")
        .replace(/\/.*$/, "")
        .replace(/\.feature\.ts$/, "");
    if (!slug) {
        throw new Error("app split requires --target <feature-slug>");
    }

    const featureRel = `src/features/${slug}/${slug}.feature.ts`;
    const featureAbs = join(root, featureRel);
    if (!existsSync(featureAbs)) {
        throw new Error(`Compact slice file not found: ${featureRel}`);
    }

    const source = await readFile(featureAbs, "utf8");
    const cmdMarker = "// --- supacloud:compact-slice:commands ---";
    const modMarker = "// --- supacloud:compact-slice:module ---";
    const cmdIdx = source.indexOf(cmdMarker);
    const modIdx = source.indexOf(modMarker);
    if (cmdIdx === -1 || modIdx === -1 || modIdx <= cmdIdx) {
        throw new Error(`File "${featureRel}" does not contain valid compact-slice markers for splitting`);
    }

    const importHeader = source.slice(0, cmdIdx);
    const commandsBody = source.slice(cmdIdx + cmdMarker.length, modIdx).trim();
    const moduleBody = source.slice(modIdx + modMarker.length).trim();

    const cmdImports = filterImportsForBody(importHeader, commandsBody);
    const modImports = filterImportsForBody(importHeader, moduleBody);
    const exportedCmds = [...commandsBody.matchAll(/export\s+class\s+([A-Za-z_$][A-Za-z0-9_$]*)/g)].map((m) => m[1]!);

    const commandsRel = `src/features/${slug}/${slug}.commands.ts`;
    const moduleRel = `src/features/${slug}/${slug}.module.ts`;
    const commandsContent = `${cmdImports.join("\n")}\n\n${commandsBody}\n`;
    const moduleImportCmdLine = exportedCmds.length > 0
        ? [`import { ${exportedCmds.join(", ")} } from "./${slug}.commands";`]
        : [];
    const moduleContent = `${[...modImports, ...moduleImportCmdLine].join("\n")}\n\n${moduleBody}\n`;

    const updated: string[] = [];
    const appModuleRel = "src/app.module.ts";
    const appModuleAbs = join(root, appModuleRel);
    let nextAppModule: string | undefined;
    if (existsSync(appModuleAbs)) {
        const prev = await readFile(appModuleAbs, "utf8");
        const next = prev.replaceAll(`./features/${slug}/${slug}.feature`, `./features/${slug}/${slug}.module`);
        if (next !== prev) {
            nextAppModule = next;
            updated.push(appModuleRel);
        }
    }

    const testRel = `src/features/${slug}/${slug}.test.ts`;
    const testAbs = join(root, testRel);
    let nextTestContent: string | undefined;
    if (existsSync(testAbs)) {
        const prev = await readFile(testAbs, "utf8");
        const next = prev.replaceAll(`./${slug}.feature`, `./${slug}.commands`);
        if (next !== prev) {
            nextTestContent = next;
            updated.push(testRel);
        }
    }

    if (input.dryRun !== true) {
        await writeFile(join(root, commandsRel), commandsContent, "utf8");
        await writeFile(join(root, moduleRel), moduleContent, "utf8");
        if (nextAppModule !== undefined) await writeFile(appModuleAbs, nextAppModule, "utf8");
        if (nextTestContent !== undefined) await writeFile(testAbs, nextTestContent, "utf8");
        await rm(featureAbs, { force: true });
    }

    return {
        ok: true,
        slug,
        created: [commandsRel, moduleRel],
        updated,
        removed: [featureRel],
    };
}

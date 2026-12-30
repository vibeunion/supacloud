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
